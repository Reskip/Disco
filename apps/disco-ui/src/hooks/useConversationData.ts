import type {
  DiscoClient,
  MCPServer,
  Session,
  SessionMCPServer,
  TenantAgenticToolSettings,
  User,
} from '@disco-live/client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buildById, buildSessionMcpMap, reconcileSessionSnapshot } from '../store/discoMaps';
import * as realtime from '../store/discoRealtimeActions';
import { discoStore } from '../store/discoStore';
import { createInitialLoadDebugTimer, isInitialLoadDebugEnabled } from '../utils/initialLoadDebug';
import { TOKENS_REFRESHED_EVENT } from '../utils/singleFlightRefresh';
import { dropView, viewScope } from '../utils/viewCache';
import { includeSessionPreviews, isSessionPreview, watchSidebarSessions } from './sidebarSnapshots';

export type LoadingStage = 'idle' | 'fetching' | 'indexing';

export interface LoadItem {
  key: 'sessions' | 'users';
  label: string;
  done: boolean;
  count: number;
}

const INITIAL_SESSION_LIMIT = 80;
export const SESSION_STATUS_REFRESH_MS = 15_000;

function containsSession(sessions: Iterable<Session>, id: string): boolean {
  const normalizedId = id.replace(/-/g, '');
  return Array.from(sessions).some((session) =>
    session.session_id.replace(/-/g, '').startsWith(normalizedId)
  );
}

async function findInitialSessions(client: DiscoClient): Promise<Session[]> {
  const result = await client.service('sessions').find({
    query: {
      $sort: { updated_at: -1 },
      $limit: INITIAL_SESSION_LIMIT,
    },
  });
  return Array.isArray(result) ? result : result.data;
}

interface ConversationDataResult {
  initialLoadItems: LoadItem[];
  initialLoadComplete: boolean;
  initialSyncComplete: boolean;
  restoredFromCache: boolean;
  loadingStage: LoadingStage;
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
}

function removeListener<T>(
  service: ReturnType<DiscoClient['service']>,
  event: 'created' | 'updated' | 'patched' | 'removed',
  handler: (data: T) => void
): void {
  service.removeListener(event, handler as (data: unknown) => void);
}

/**
 * Runtime data driver for the conversation product.
 *
 * The old canvas driver loaded unrelated collections before the chat shell
 * could render. This hook intentionally owns only the
 * entities used by current Session, settings and MCP surfaces.
 */
export function useConversationData(
  client: DiscoClient | null,
  options?: { enabled?: boolean; directSessionId?: string | null; userId?: string }
): ConversationDataResult {
  const enabled = options?.enabled !== false;
  const owner = enabled ? options?.userId : undefined;
  const scope = viewScope();
  const [restoredScope, setRestoredScope] = useState<object>();
  const restoredFromCache = Boolean(owner && scope && scope === restoredScope);
  useLayoutEffect(() => {
    setRestoredScope(undefined);
    if (owner && scope) return watchSidebarSessions(owner, () => setRestoredScope(scope));
  }, [owner, scope]);
  const directSessionId = options?.directSessionId ?? null;
  const directSessionIdRef = useRef(directSessionId);
  directSessionIdRef.current = directSessionId;
  const [loading, setLoading] = useState(false);
  const [loadingStage, setLoadingStage] = useState<LoadingStage>('idle');
  const [error, setError] = useState<string | null>(null);
  const [initialSyncComplete, setInitialSyncComplete] = useState(false);
  const [counts, setCounts] = useState({ sessions: 0, users: 0 });
  const refreshGeneration = useRef(0);
  const removedDuringSync = useRef(new Set<string>());
  const backgroundTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refetch = useCallback(async () => {
    if (!client || !enabled || scope !== viewScope()) return;
    removedDuringSync.current.clear();
    const generation = ++refreshGeneration.current;
    const stale = () => generation !== refreshGeneration.current || scope !== viewScope();
    if (backgroundTimer.current) clearTimeout(backgroundTimer.current);
    setLoading(true);
    setLoadingStage('fetching');
    setError(null);
    const debugTimer = isInitialLoadDebugEnabled()
      ? createInitialLoadDebugTimer([
          { key: 'sessions', label: '首屏会话' },
          { key: 'users', label: '用户' },
        ])
      : null;
    debugTimer?.markStage('fetching');
    debugTimer?.startFetchPhase();
    try {
      const sessionBaseline = discoStore.getState().sessionById;
      const sessionPromise = findInitialSessions(client);
      const userPromise = client.service('users').findAll() as Promise<User[]>;
      const [sessions, users] = await Promise.all([
        debugTimer ? debugTimer.track('sessions', sessionPromise) : sessionPromise,
        debugTimer ? debugTimer.track('users', userPromise) : userPromise,
      ]);
      debugTimer?.endFetchPhase();
      if (stale()) return;

      const requestedSessionId = directSessionIdRef.current;
      if (requestedSessionId && !containsSession(sessions, requestedSessionId)) {
        try {
          const session = await client.service('sessions').get(requestedSessionId);
          if (session) sessions.push(session as Session);
        } catch (error) {
          // The normal route surface renders a not-found state after the live
          // snapshot; a missing deep link must not fail the entire workspace.
          const code = (error as { code?: number })?.code;
          if (!stale() && (code === 403 || code === 404)) {
            const normalized = requestedSessionId.replace(/-/g, '').toLowerCase();
            const missing = Array.from(discoStore.getState().sessionById.values()).find((s) =>
              s.session_id.replace(/-/g, '').toLowerCase().startsWith(normalized)
            );
            if (
              missing &&
              (sessionBaseline.get(missing.session_id) === missing || isSessionPreview(missing))
            )
              realtime.sessionRemoved(missing);
          }
        }
      }
      if (stale()) return;

      setLoadingStage('indexing');
      debugTimer?.markStage('indexing');
      debugTimer?.startIndexing();
      discoStore.getState().applyMaps((previous) => ({
        ...previous,
        sessionById: reconcileSessionSnapshot(
          sessions.filter((s) => !removedDuringSync.current.has(s.session_id)),
          previous.sessionById,
          includeSessionPreviews(sessionBaseline, previous.sessionById)
        ),
        userById: buildById(users, 'user_id', previous.userById),
      }));
      setCounts({ sessions: sessions.length, users: users.length });
      setInitialSyncComplete(true);
      debugTimer?.endIndexing();
      debugTimer?.markStage('ready');
      debugTimer?.finish('success');

      // Yield one paint before hydrating collections that are not needed to
      // show Home, the sidebar, or the most recent conversations. This keeps
      // the first usable frame independent of a user's total session count.
      backgroundTimer.current = setTimeout(() => {
        backgroundTimer.current = null;
        const backgroundSessionBaseline = discoStore.getState().sessionById;
        // Only a full response can evict rows outside the initial window.
        // Don't wait for MCP/settings before reconciling the sidebar.
        void client
          .service('sessions')
          .findAll({
            query: { $sort: { updated_at: -1 } },
          })
          .then((allSessions: Session[]) => {
            if (stale()) return;
            discoStore.getState().setMap('sessionById', (current) =>
              reconcileSessionSnapshot(
                allSessions.filter((s) => !removedDuringSync.current.has(s.session_id)),
                current,
                backgroundSessionBaseline,
                true
              )
            );
            setCounts((previous) => ({ ...previous, sessions: allSessions.length }));
          })
          .catch(() => {
            // Keep the partial snapshot and cached tail through temporary outages.
          });
        const toolBaseline = discoStore.getState().agenticToolSettingsByName;
        void Promise.allSettled([
          client.service('mcp-servers').findAll() as Promise<MCPServer[]>,
          client.service('session-mcp-servers').findAll() as Promise<SessionMCPServer[]>,
          client.service('agentic-tool-settings').findAll() as Promise<TenantAgenticToolSettings[]>,
        ]).then(([mcpServers, sessionMcpServers, toolSettings]) => {
          if (stale()) return;
          discoStore.getState().applyMaps((previous) => ({
            ...previous,
            ...(mcpServers.status === 'fulfilled'
              ? {
                  mcpServerById: buildById(
                    mcpServers.value,
                    'mcp_server_id',
                    previous.mcpServerById
                  ),
                }
              : {}),
            ...(sessionMcpServers.status === 'fulfilled'
              ? { sessionMcpServerIds: buildSessionMcpMap(sessionMcpServers.value) }
              : {}),
          }));
          if (toolSettings.status === 'fulfilled') {
            // A settings event can arrive between findAll and the last secondary response.
            const current = discoStore.getState();
            const merged = new Map(toolSettings.value.map((row) => [row.tool, row]));
            for (const [tool, row] of current.agenticToolSettingsByName) {
              if (toolBaseline.get(tool) !== row) merged.set(tool, row);
            }
            current.setAgenticToolSettings([...merged.values()]);
          }
          if (mcpServers.status === 'fulfilled') {
            discoStore.getState().markHydrated('mcpServersHydrated');
          }
        });
      }, 0);
    } catch (reason) {
      debugTimer?.endFetchPhase();
      debugTimer?.finish('error', reason);
      if (stale()) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!stale()) {
        setLoading(false);
        setLoadingStage('idle');
      }
    }
  }, [client, enabled, scope]);

  // Route changes reuse the workspace snapshot and its realtime subscriptions.
  // Only a deep link outside that snapshot needs another request.
  useEffect(() => {
    if (!client || !enabled || !initialSyncComplete || !directSessionId) return;
    const baseline = discoStore.getState().sessionById;
    if (containsSession(baseline.values(), directSessionId)) return;
    let disposed = false;
    const generation = refreshGeneration.current;
    void client
      .service('sessions')
      .get(directSessionId)
      .then((session: Session) => {
        if (
          disposed ||
          scope !== viewScope() ||
          generation !== refreshGeneration.current ||
          !session ||
          removedDuringSync.current.has(session.session_id)
        )
          return;
        discoStore
          .getState()
          .setMap('sessionById', (current) =>
            reconcileSessionSnapshot([session], current, baseline)
          );
      })
      .catch(() => {
        // The route surface owns missing / inaccessible session presentation.
      });
    return () => {
      disposed = true;
    };
  }, [client, directSessionId, enabled, initialSyncComplete, scope]);

  // A missed completion notification must not leave a spinner indefinitely.
  // Reconcile only known active sessions, using durable server status (never
  // infer completion from reply text, elapsed time, or the absence of chunks).
  useEffect(() => {
    if (!client || !enabled || !initialSyncComplete) return;
    let disposed = false;
    let inFlight = false;
    const refreshActiveSessions = async () => {
      if (disposed || inFlight || document.visibilityState === 'hidden') return;
      const baseline = discoStore.getState().sessionById;
      const ids = Array.from(baseline.values())
        .filter((session) =>
          ['running', 'stopping', 'awaiting_permission', 'awaiting_input'].includes(session.status)
        )
        .map((session) => session.session_id);
      if (ids.length === 0) return;
      inFlight = true;
      try {
        // Use the existing get endpoint: the Session query schema does not
        // accept an ID $in filter. Bound concurrency even with many active tabs.
        for (let index = 0; index < ids.length && !disposed; index += 4) {
          const batch = ids.slice(index, index + 4);
          const results = await Promise.allSettled(
            batch.map((id) => client.service('sessions').get(id))
          );
          if (disposed || scope !== viewScope()) return;
          const sessions = results.flatMap((result) =>
            result.status === 'fulfilled' ? [result.value as Session] : []
          );
          discoStore.getState().setMap('sessionById', (current) =>
            reconcileSessionSnapshot(
              sessions.filter((session) => batch.includes(session.session_id)),
              current,
              baseline
            )
          );
        }
      } catch {
        // Keep the last known state during outages; focus / the next tick retries.
      } finally {
        inFlight = false;
      }
    };
    const refresh = () => {
      void refreshActiveSessions();
    };
    const timer = window.setInterval(refresh, SESSION_STATUS_REFRESH_MS);
    window.addEventListener('focus', refresh);
    window.addEventListener(TOKENS_REFRESHED_EVENT, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(TOKENS_REFRESHED_EVENT, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, enabled, initialSyncComplete, scope]);

  useEffect(() => {
    if (!client || !enabled) {
      refreshGeneration.current += 1;
      if (backgroundTimer.current) {
        clearTimeout(backgroundTimer.current);
        backgroundTimer.current = null;
      }
      setLoading(false);
      setInitialSyncComplete(false);
      return;
    }

    const sessions = client.service('sessions');
    const users = client.service('users');
    const mcpServers = client.service('mcp-servers');
    const sessionMcpServers = client.service('session-mcp-servers');
    const toolSettings = client.service('agentic-tool-settings');

    const upsert = (session: Session) => {
      if (scope !== viewScope()) return;
      removedDuringSync.current.delete(session.session_id);
      realtime.sessionCreated(session);
    };
    const remove = (session: Session) => {
      if (scope !== viewScope()) return;
      const id = session.session_id;
      removedDuringSync.current.add(id);
      if (!discoStore.getState().sessionById.has(id)) {
        // A deletion can arrive before the local snapshot has been read.
        void dropView('sidebar:sessions');
        void dropView(`chat:${id}`);
      }
      realtime.sessionRemoved(session);
    };
    sessions.on('created', upsert);
    sessions.on('patched', upsert);
    sessions.on('updated', upsert);
    sessions.on('removed', remove);
    users.on('created', realtime.userCreated);
    users.on('patched', realtime.userPatched);
    users.on('updated', realtime.userPatched);
    users.on('removed', realtime.userRemoved);
    mcpServers.on('created', realtime.mcpServerCreated);
    mcpServers.on('patched', realtime.mcpServerPatched);
    mcpServers.on('updated', realtime.mcpServerPatched);
    mcpServers.on('removed', realtime.mcpServerRemoved);
    sessionMcpServers.on('created', realtime.sessionMcpCreated);
    sessionMcpServers.on('removed', realtime.sessionMcpRemoved);
    const updateToolSetting = (setting: TenantAgenticToolSettings) => {
      if (scope === viewScope()) discoStore.getState().upsertAgenticToolSetting(setting);
    };
    toolSettings.on('created', updateToolSetting);
    toolSettings.on('patched', updateToolSetting);
    // A transport connection precedes JWT validation. Refresh once per
    // authenticated reconnect, never on an in-place token rotation.
    let disconnected = false;
    const markDisconnected = () => {
      disconnected = true;
    };
    const onAuthenticated = () => {
      if (!disconnected) return;
      disconnected = false;
      void refetch();
    };
    client.io.on('disconnect', markDisconnected);
    client.on('authenticated', onAuthenticated);
    void refetch();

    return () => {
      refreshGeneration.current += 1;
      if (backgroundTimer.current) {
        clearTimeout(backgroundTimer.current);
        backgroundTimer.current = null;
      }
      removeListener(sessions, 'created', upsert);
      removeListener(sessions, 'patched', upsert);
      removeListener(sessions, 'updated', upsert);
      removeListener(sessions, 'removed', remove);
      removeListener(users, 'created', realtime.userCreated);
      removeListener(users, 'patched', realtime.userPatched);
      removeListener(users, 'updated', realtime.userPatched);
      removeListener(users, 'removed', realtime.userRemoved);
      removeListener(mcpServers, 'created', realtime.mcpServerCreated);
      removeListener(mcpServers, 'patched', realtime.mcpServerPatched);
      removeListener(mcpServers, 'updated', realtime.mcpServerPatched);
      removeListener(mcpServers, 'removed', realtime.mcpServerRemoved);
      removeListener(sessionMcpServers, 'created', realtime.sessionMcpCreated);
      removeListener(sessionMcpServers, 'removed', realtime.sessionMcpRemoved);
      removeListener(toolSettings, 'created', updateToolSetting);
      removeListener(toolSettings, 'patched', updateToolSetting);
      client.io.off('disconnect', markDisconnected);
      client.off('authenticated', onAuthenticated);
    };
  }, [client, enabled, refetch, scope]);

  const initialLoadItems = useMemo<LoadItem[]>(
    () => [
      { key: 'sessions', label: '会话', done: initialSyncComplete, count: counts.sessions },
      { key: 'users', label: '用户', done: initialSyncComplete, count: counts.users },
    ],
    [counts, initialSyncComplete]
  );

  return {
    initialLoadItems,
    initialLoadComplete: initialSyncComplete || restoredFromCache,
    initialSyncComplete,
    restoredFromCache,
    loadingStage,
    loading,
    error,
    refetch,
  };
}
