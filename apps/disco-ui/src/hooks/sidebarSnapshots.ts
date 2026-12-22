import type { Agent, DiscoClient, Session } from '@disco-live/client';
import { discoStore } from '../store/discoStore';
import { dropView, peekView, readView, viewScope, writeView } from '../utils/viewCache';

// Socket.IO emits disconnect before rejecting pending calls. Invalidate them
// synchronously and refresh once the replacement socket has authenticated.
// 'connect' is too early, and in-place token rotation needs no refresh.
export function watchSidebarConnection(
  client: DiscoClient,
  invalidate: () => void,
  refresh: () => void
) {
  let waiting = client.io?.connected === false;
  const disconnect = () => {
    waiting = true;
    invalidate();
  };
  const authenticated = () => {
    if (!waiting || client.io?.connected === false) return;
    waiting = false;
    refresh();
  };
  client.io?.on('disconnect', disconnect);
  client.on?.('authenticated', authenticated);
  if (!waiting) refresh();
  return () => {
    client.io?.off('disconnect', disconnect);
    client.off?.('authenticated', authenticated);
  };
}

const key = 'sidebar:sessions';
const restored = new WeakSet<Session>();

/** A preview may be read immediately, but must not trigger automatic writes. */
export function isSessionPreview(session: Session) {
  return restored.has(session);
}

// Disk can finish between starting the network request and receiving its
// result. A restored row is part of the baseline, never a newer live event.
export function includeSessionPreviews(
  baseline: Map<string, Session>,
  current: Map<string, Session>
) {
  if (baseline === current) return baseline;
  let result = baseline;
  for (const [id, session] of current) {
    if (!restored.has(session) || baseline.get(id) === session) continue;
    if (result === baseline) result = new Map(baseline);
    result.set(id, session);
  }
  return result;
}

// Keep the sidebar and the selected conversation shell. Session records may also
// contain an MCP token, arbitrary runtime context and private filesystem paths.
function sessionPreview(session: Session): Session {
  return {
    session_id: session.session_id,
    created_by: session.created_by,
    agent_id: session.agent_id,
    agentic_tool: session.agentic_tool,
    agentic_tool_preset_id: session.agentic_tool_preset_id,
    title: session.title,
    description: session.title ? undefined : session.description?.slice(0, 201),
    status: session.status,
    ready_for_prompt: session.ready_for_prompt,
    created_at: session.created_at,
    last_updated: session.last_updated,
    archived: false,
    is_scheduled: session.is_scheduled,
    scheduled_run_at: session.scheduled_run_at,
    model_config: session.agentic_tool === 'codex' ? session.model_config : undefined,
    permission_config: session.permission_config,
    genealogy: session.genealogy ?? { children: [] },
    tasks: [],
    contextFiles: [],
    unix_username: null,
    url: null,
  };
}

export function visibleAgents(agents: Agent[], owner: string) {
  return agents.filter(
    (a) =>
      a?.created_by === owner &&
      !a.archived &&
      typeof a.agent_id === 'string' &&
      typeof a.display_name === 'string'
  );
}

/** Start independently of socket setup. Network responses never wait for disk. */
export function watchSidebarSessions(owner: string, onRestore: () => void) {
  const scope = viewScope();
  if (!scope) return;
  let watching = true;
  let hydrating = false;
  let receivedLiveData = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = () => watching && viewScope() === scope;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!current()) return;
    const list = Array.from(discoStore.getState().sessionById.values())
      .filter((s) => s.created_by === owner && !s.archived)
      .map(sessionPreview);
    void writeView(key, list);
  };
  const unsubscribe = discoStore.subscribe((next, previous) => {
    if (!current() || hydrating || next.sessionById === previous.sessionById) return;
    receivedLiveData = true;
    let deleted = false;
    for (const [id, old] of previous.sessionById) {
      if (old.archived || old.created_by !== owner) continue;
      const session = next.sessionById.get(id);
      if (!session || session.archived) {
        void dropView(`chat:${id}`);
        deleted = true;
      }
    }
    if (deleted) flush();
    else timer ??= setTimeout(flush, 120);
  });
  const pageHide = () => {
    if (timer !== undefined) flush();
  };
  window.addEventListener('pagehide', pageHide);
  const restore = (list?: Session[]) => {
    if (
      !current() ||
      receivedLiveData ||
      !Array.isArray(list) ||
      discoStore.getState().sessionById.size
    )
      return;
    const sessions = new Map<string, Session>();
    for (const entry of list) {
      if (entry?.created_by !== owner || entry.archived || typeof entry.session_id !== 'string')
        continue;
      const session = sessionPreview(entry);
      restored.add(session);
      sessions.set(session.session_id, session);
    }
    if (!sessions.size && list.length) return;
    hydrating = true;
    discoStore.getState().setMap('sessionById', sessions);
    hydrating = false;
    onRestore();
  };
  const cached = peekView<Session[]>(key);
  if (cached) restore(cached);
  else void readView<Session[]>(key).then(restore);
  return () => {
    pageHide();
    watching = false;
    clearTimeout(timer);
    unsubscribe();
    window.removeEventListener('pagehide', pageHide);
  };
}
