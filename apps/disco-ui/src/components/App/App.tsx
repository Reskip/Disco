import { MenuOutlined } from '@ant-design/icons';
import type {
  Agent,
  CreateMCPServerInput,
  CreateUserInput,
  DiscoClient,
  PermissionMode,
  PermissionScope,
  Session,
  SessionPromptResult,
  SpawnConfig,
  UpdateUserInput,
  User,
} from '@disco-live/client';
import { PermissionScope as Scope } from '@disco-live/client';
import { Button, Layout, Spin, theme, Upload } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AppActionsProvider } from '../../contexts/AppActionsContext';
import { isSessionPreview } from '../../hooks/sidebarSnapshots';
import { useAppNavigation } from '../../hooks/useAppNavigation';
import { MOBILE_WORKSPACE_QUERY, useMediaQuery } from '../../hooks/useMediaQuery';
import { useSidebarAgents } from '../../hooks/useSidebarAgents';
import { sessionCreated } from '../../store/discoRealtimeActions';
import { discoStore, useDiscoStore } from '../../store/discoStore';
import { makeSessionMcpServerIdsSelector, selectUserById } from '../../store/selectors';
import type { NewSessionConfig } from '../../types/sessionCreation';
import { applyStoredDisplayScale } from '../../utils/displayScale';
import { useThemedMessage } from '../../utils/message';
import { resolveQuickStartMcpServerIds } from '../../utils/resolveQuickStartMcpServerIds';
import { viewScope } from '../../utils/viewCache';
import { getUserDefaultConfigurationSource } from '../AgenticToolConfigurationPicker/useAgenticConfigurationSources';
import { HomePage } from '../HomePage';
import { CREATE_WIDGET_TITLE, request as widgetRequest } from '../HomePage/homeLayout';
import { StudioDock } from '../HomePage/StudioDock';
import { KnowledgePage } from '../KnowledgePage/KnowledgePage';
import { PassageReader } from '../KnowledgePage/PassageReader';
import { SessionPanel } from '../SessionPanel';
import { ToolIcon } from '../ToolIcon';
import { VoicePage } from '../VoicePage/VoicePage';
import {
  WorkspaceAgentEditModal,
  WorkspaceSessionSearchModal,
  WorkspaceSettingsModal,
  WorkspaceSidebar,
  type WorkspaceTeammateCreateInput,
} from '../WorkspaceShell';
import { WorkspaceAccount } from '../WorkspaceShell/WorkspaceAccount';
import { BackgroundModelDialog } from './BackgroundModelDialog';
import './WorkspaceApp.css';

export interface AppProps {
  client: DiscoClient | null;
  user?: User | null;
  connected?: boolean;
  connecting?: boolean;
  workspaceLoading?: boolean;
  sidebarRestored?: boolean;
  openSettingsTab?: string | null;
  onSettingsClose?: () => void;
  openUserSettings?: boolean;
  initialUserSettingsTab?: string;
  onUserSettingsClose?: () => void;
  onRestartOnboarding?: () => void | Promise<void>;
  openNewBranchModal?: boolean;
  onNewBranchModalClose?: () => void;
  suppressLeftPanel?: boolean;
  topBanner?: React.ReactNode;
  onCreateSession?: (config: NewSessionConfig) => Promise<string | null>;
  onForkSession?: (sessionId: string, prompt: string) => Promise<void>;
  onBtwForkSession?: (sessionId: string, prompt: string) => Promise<void>;
  onSpawnSession?: (sessionId: string, config: string | Partial<SpawnConfig>) => Promise<void>;
  onSendPrompt?: (
    sessionId: string,
    prompt: string,
    permissionMode?: PermissionMode,
    options?: { steer?: boolean; widgetPlanId?: string }
  ) =>
    | boolean
    | SessionPromptResult
    | undefined
    | Promise<boolean | SessionPromptResult | undefined>;
  onUpdateSession?: (sessionId: string, updates: Partial<Session>) => void | Promise<void>;
  onDeleteSession?: (sessionId: string) => void | Promise<void>;
  onCreateUser?: (data: CreateUserInput) => void;
  onUpdateUser?: (userId: string, updates: UpdateUserInput) => void | Promise<void>;
  onDeleteUser?: (userId: string) => void;
  onCreateMCPServer?: (data: CreateMCPServerInput) => void;
  onDeleteMCPServer?: (mcpServerId: string) => void;
  onUpdateSessionMcpServers?: (sessionId: string, mcpServerIds: string[]) => void;
  onUpdateSessionEnvSelections?: (sessionId: string, envVarNames: string[]) => void;
  onLogout?: () => void;
  onRetryConnection?: () => void;
  instanceLabel?: string;
  instanceDescription?: string;
  uploadPolicy?: import('@disco/core/types').UploadIngressPolicy;
}

const EMPTY_STRING_ARRAY: string[] = Object.freeze([] as string[]) as string[];
const MOBILE_HISTORY_STATE_KEY = '__discoMobileLayer';
type MobileLayer = 'sidebar' | 'settings' | 'agent';

function isMobileWorkspaceLayout(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MOBILE_WORKSPACE_QUERY).matches;
}

export const App: React.FC<AppProps> = ({
  client,
  user,
  connected = false,
  workspaceLoading = false,
  sidebarRestored = false,
  openSettingsTab,
  onSettingsClose,
  openUserSettings,
  initialUserSettingsTab,
  onUserSettingsClose,
  topBanner,
  onCreateSession,
  onForkSession,
  onBtwForkSession,
  onSpawnSession,
  onSendPrompt,
  onUpdateSession,
  onDeleteSession,
  onCreateUser,
  onUpdateUser,
  onDeleteUser,
  onLogout,
  uploadPolicy,
}) => {
  const { token } = theme.useToken();
  const { showError, showInfo, showSuccess } = useThemedMessage();
  const navigation = useAppNavigation();
  const location = useLocation();
  const navigate = useNavigate();
  const readingPassage =
    /^\/(?:knowledge|s\/[^/]+)\/?$/iu.test(location.pathname) &&
    new URLSearchParams(location.search).has('passage');
  const knowledgeRoute = readingPassage || /^\/knowledge\/?$/iu.test(location.pathname);
  const voiceRoute = /^\/voice\/?$/iu.test(location.pathname);
  const mobileLayout = useMediaQuery(MOBILE_WORKSPACE_QUERY);
  const mobileArchiveRoute =
    mobileLayout && !knowledgeRoute && /^\/(?:knowledge|voice)(?:\/|$)/iu.test(location.pathname);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<string | null>(null);
  const [archivedPreviewSessionId, setArchivedPreviewSessionId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [editingOwner, setEditingOwner] = useState<string>();
  const [shelfHost, setShelfHost] = useState<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const hadMobileLayer = useRef(false);
  useLayoutEffect(() => {
    const hasLayer = mobileLayout && (mobileSidebarOpen || settingsOpen || searchOpen);
    if (mobileLayout && hadMobileLayer.current && !hasLayer) {
      menuRef.current?.focus({ preventScroll: true });
    }
    hadMobileLayer.current = hasLayer;
    if (!mobileLayout && mobileSidebarOpen) setMobileSidebarOpen(false);
  }, [mobileLayout, mobileSidebarOpen, settingsOpen, searchOpen]);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const agents = useSidebarAgents(
    client,
    user?.must_change_password ? undefined : user?.user_id,
    showError
  );
  const userById = useDiscoStore(selectUserById);
  const sessionRouteFragment = useMemo(() => {
    const match = location.pathname.match(/^\/s\/([^/]+)\/?$/i);
    return match?.[1] ? match[1].replace(/-/g, '').toLowerCase() : null;
  }, [location.pathname]);
  const routedSession = useDiscoStore(
    useMemo(
      () => (state) => {
        if (!sessionRouteFragment) return null;
        return (
          Array.from(state.sessionById.values()).find((session) =>
            session.session_id.replace(/-/g, '').toLowerCase().startsWith(sessionRouteFragment)
          ) ?? null
        );
      },
      [sessionRouteFragment]
    )
  );
  const selectedSession = readingPassage || routedSession?.archived ? null : routedSession;
  const binding = selectedSession?.custom_context?.homeWidgetId;
  const studioId =
    typeof binding === 'string' &&
    /^w-[a-f0-9]{32}$/.test(binding) &&
    !selectedSession?.agent_id &&
    selectedSession?.created_by === user?.user_id
      ? binding
      : '';
  const [previewHost, setPreviewHost] = useState<HTMLDivElement | null>(null);
  const [previewChoice, setPreviewChoice] = useState<{ sid: string; open: boolean }>();
  const [openingStudio, setOpeningStudio] = useState<{ title: string; draft?: Session }>();
  const startingSession =
    !sessionRouteFragment && openingStudio?.draft?.created_by === user?.user_id
      ? openingStudio?.draft
      : undefined;
  const panelSession = selectedSession ?? startingSession;
  const openingRequest = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: route and account changes invalidate pending navigation and manual panel choices.
  useLayoutEffect(() => {
    // A slow creation must never take the user back from another conversation.
    openingRequest.current++;
    setOpeningStudio(undefined);
    setPreviewChoice(undefined);
  }, [location.key, user?.user_id]);

  const [authorization, setAuthorization] = useState<{
    sid: string;
    url: string;
    enter: (value: string) => boolean;
  }>();
  const activeSid = selectedSession?.session_id;
  const [canSplit, setCanSplit] = useState(false);
  const previewOpen =
    !!(studioId || startingSession) &&
    (previewChoice && previewChoice.sid === activeSid
      ? previewChoice.open
      : canSplit && !mobileLayout);
  const hidePreview = useCallback(() => {
    if (activeSid) setPreviewChoice({ sid: activeSid, open: false });
  }, [activeSid]);
  const authorize = useCallback(
    (value?: { url: string; enter: (value: string) => boolean }) => {
      setAuthorization(value && activeSid ? { ...value, sid: activeSid } : undefined);
    },
    [activeSid]
  );
  const archivedRouteSession = !readingPassage && routedSession?.archived ? routedSession : null;
  const effectiveSelectedSessionId = selectedSession?.session_id ?? null;
  const selectedAgent = selectedSession?.agent_id
    ? (agents.find((agent) => agent.agent_id === selectedSession.agent_id) ?? null)
    : null;
  const editingAgent = agents.find((agent) => agent.agent_id === editingAgentId) ?? null;
  const selectedSessionMcpServerIds =
    useDiscoStore(
      useMemo(
        () => makeSessionMcpServerIdsSelector(effectiveSelectedSessionId),
        [effectiveSelectedSessionId]
      )
    ) ?? EMPTY_STRING_ARRAY;
  const readPatchInFlightRef = useRef(new Set<string>());
  const mobileLayerRef = useRef({
    sidebar: mobileSidebarOpen,
    settings: settingsOpen,
    agent: Boolean(editingAgentId),
  });

  useEffect(() => {
    mobileLayerRef.current = {
      sidebar: mobileSidebarOpen,
      settings: settingsOpen,
      agent: Boolean(editingAgentId),
    };
  }, [editingAgentId, mobileSidebarOpen, settingsOpen]);

  const markMobileLayer = useCallback((layer: MobileLayer) => {
    if (!isMobileWorkspaceLayout()) return;
    const currentState = (window.history.state ?? {}) as Record<string, unknown>;
    const nextState = { ...currentState, [MOBILE_HISTORY_STATE_KEY]: layer };
    if (currentState[MOBILE_HISTORY_STATE_KEY]) {
      window.history.replaceState(nextState, '', window.location.href);
    } else {
      window.history.pushState(nextState, '', window.location.href);
    }
  }, []);

  const clearMobileLayerMarker = useCallback(() => {
    if (!isMobileWorkspaceLayout()) return;
    const currentState = (window.history.state ?? {}) as Record<string, unknown>;
    if (!currentState[MOBILE_HISTORY_STATE_KEY]) return;
    const nextState = { ...currentState };
    delete nextState[MOBILE_HISTORY_STATE_KEY];
    window.history.replaceState(nextState, '', window.location.href);
  }, []);

  const dismissMobileLayer = useCallback((layer: MobileLayer) => {
    if (!isMobileWorkspaceLayout()) return;
    const currentState = (window.history.state ?? {}) as Record<string, unknown>;
    if (currentState[MOBILE_HISTORY_STATE_KEY] === layer) {
      window.history.back();
    }
  }, []);

  useEffect(() => {
    applyStoredDisplayScale(user?.user_id ?? null);
  }, [user?.user_id]);

  useEffect(() => {
    if (mobileArchiveRoute) navigation.goHome({ replace: true });
  }, [mobileArchiveRoute, navigation]);

  useEffect(() => {
    if (!mobileLayout) return;
    setEditingAgentId(null);
  }, [mobileLayout]);

  useEffect(() => {
    if (!archivedRouteSession) return;
    navigation.goHome();
    if (mobileLayout) {
      showInfo('请在桌面端管理已归档会话');
      return;
    }
    setArchivedPreviewSessionId(archivedRouteSession.session_id);
    setSettingsInitialTab('archives');
    setSettingsOpen(true);
  }, [archivedRouteSession, mobileLayout, navigation, showInfo]);

  useEffect(() => {
    if (!client || !selectedSession || isSessionPreview(selectedSession)) return;

    const markVisibleConversationRead = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;

      if (selectedSession.ready_for_prompt) {
        const key = `session:${selectedSession.session_id}`;
        if (!readPatchInFlightRef.current.has(key)) {
          readPatchInFlightRef.current.add(key);
          void client
            .service('sessions')
            .patch(selectedSession.session_id, { ready_for_prompt: false })
            .catch(() => {
              readPatchInFlightRef.current.delete(key);
            });
        }
      } else {
        readPatchInFlightRef.current.delete(`session:${selectedSession.session_id}`);
      }
    };

    markVisibleConversationRead();
    window.addEventListener('focus', markVisibleConversationRead);
    document.addEventListener('visibilitychange', markVisibleConversationRead);
    return () => {
      window.removeEventListener('focus', markVisibleConversationRead);
      document.removeEventListener('visibilitychange', markVisibleConversationRead);
    };
  }, [client, selectedSession]);

  useEffect(() => {
    if (openSettingsTab || openUserSettings) {
      mobileLayerRef.current = { sidebar: false, settings: true, agent: false };
      setMobileSidebarOpen(false);
      setSettingsInitialTab(openSettingsTab || initialUserSettingsTab || 'profile');
      setSettingsOpen(true);
      markMobileLayer('settings');
    }
  }, [initialUserSettingsTab, markMobileLayer, openSettingsTab, openUserSettings]);

  const closeSettings = useCallback(() => {
    mobileLayerRef.current.settings = false;
    setSettingsOpen(false);
    onSettingsClose?.();
    onUserSettingsClose?.();
    dismissMobileLayer('settings');
  }, [dismissMobileLayer, onSettingsClose, onUserSettingsClose]);

  const openKnowledge = useCallback(() => {
    mobileLayerRef.current = { sidebar: false, settings: false, agent: false };
    setMobileSidebarOpen(false);
    setSettingsOpen(false);
    onSettingsClose?.();
    onUserSettingsClose?.();
    clearMobileLayerMarker();
    navigate('/knowledge');
  }, [clearMobileLayerMarker, navigate, onSettingsClose, onUserSettingsClose]);

  const openSettings = useCallback(() => {
    mobileLayerRef.current = { sidebar: false, settings: true, agent: false };
    setMobileSidebarOpen(false);
    setSettingsInitialTab('profile');
    setArchivedPreviewSessionId(null);
    setSettingsOpen(true);
    markMobileLayer('settings');
  }, [markMobileLayer]);

  const openAgentEditor = useCallback(
    (agentId: string) => {
      if (mobileLayout) return;
      mobileLayerRef.current = { sidebar: false, settings: false, agent: true };
      setMobileSidebarOpen(false);
      setEditingAgentId(agentId);
      markMobileLayer('agent');
    },
    [markMobileLayer, mobileLayout]
  );

  const openArchivedSessionManager = useCallback((sessionId: string) => {
    setSearchOpen(false);
    setMobileSidebarOpen(false);
    setArchivedPreviewSessionId(sessionId);
    setSettingsInitialTab('archives');
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    if (mobileLayout) return;
    const openSearchShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'k') {
        if (
          event.isComposing ||
          Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
            (node) => node.getClientRects().length
          )
        )
          return;
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', openSearchShortcut);
    return () => window.removeEventListener('keydown', openSearchShortcut);
  }, [mobileLayout]);

  const closeAgentEditor = useCallback(() => {
    mobileLayerRef.current.agent = false;
    setEditingAgentId(null);
    dismissMobileLayer('agent');
  }, [dismissMobileLayer]);

  const closeMobileSidebar = useCallback(() => {
    mobileLayerRef.current.sidebar = false;
    setMobileSidebarOpen(false);
    dismissMobileLayer('sidebar');
  }, [dismissMobileLayer]);

  useEffect(() => {
    const handleMobileBack = () => {
      if (!isMobileWorkspaceLayout()) return;
      const current = mobileLayerRef.current;
      if (searchOpen) {
        setSearchOpen(false);
        if (current.sidebar) markMobileLayer('sidebar');
        return;
      }
      if (current.agent) {
        setEditingAgentId(null);
        return;
      }
      if (current.settings) {
        setSettingsOpen(false);
        onSettingsClose?.();
        onUserSettingsClose?.();
        return;
      }
      if (current.sidebar) setMobileSidebarOpen(false);
    };
    window.addEventListener('popstate', handleMobileBack);
    return () => window.removeEventListener('popstate', handleMobileBack);
  }, [onSettingsClose, onUserSettingsClose, searchOpen, markMobileLayer]);

  const selectAndNavigate = useCallback(
    (sessionId: string) => {
      navigation.goToSession(sessionId);
    },
    [navigation]
  );

  const createConversation = useCallback(
    async (agentId: string | null) => {
      const sessionId = await onCreateSession?.({
        agent_id: agentId,
        agent: 'codex',
        agenticToolPresetId: getUserDefaultConfigurationSource(user, 'codex'),
        mcpServerIds: resolveQuickStartMcpServerIds(user),
      });
      if (sessionId) selectAndNavigate(sessionId);
      return sessionId;
    },
    [onCreateSession, selectAndNavigate, user]
  );

  const nameDraft = useCallback(
    (name: string) => {
      if (
        studioId &&
        (selectedSession?.title === CREATE_WIDGET_TITLE ||
          selectedSession?.title === '编辑控件 · 自定义显示') &&
        name &&
        name !== '自定义显示'
      ) {
        void Promise.resolve(
          onUpdateSession?.(selectedSession.session_id, { title: '编辑控件 · ' + name })
        ).catch(() => {});
      }
    },
    [studioId, selectedSession?.session_id, selectedSession?.title, onUpdateSession]
  );
  const openStudio = async (id: string, name: string, fresh = false) => {
    if (!client || !user) throw new Error('请先连接服务');
    const scope = viewScope(user.user_id);
    if (!scope) throw new Error('请重新登录');
    const generation = ++openingRequest.current;
    const current = () => generation === openingRequest.current && scope === viewScope();
    // First paint uses the ordinary composer, even when provisioning the workspace
    // takes seconds. This local shell never enters the store or receives a client.
    const now = new Date().toISOString();
    const customContext = fresh
      ? { homeWidgetId: id, homeWidgetIntro: 'v1' }
      : { homeWidgetId: id };
    const title = fresh ? CREATE_WIDGET_TITLE : '编辑控件 · ' + name;
    setOpeningStudio({
      title,
      draft: fresh
        ? {
            session_id: crypto.randomUUID() as Session['session_id'],
            created_by: user.user_id,
            agentic_tool: 'codex',
            title,
            custom_context: customContext,
            status: 'idle',
            created_at: now,
            last_updated: now,
            archived: false,
            ready_for_prompt: false,
            is_scheduled: false,
            unix_username: null,
            url: null,
            contextFiles: [],
            genealogy: { children: [] },
            tasks: [],
          }
        : undefined,
    });
    setMobileSidebarOpen(false);
    try {
      // Newly minted widget IDs have no previous conversation to look up.
      const cached =
        !fresh &&
        Array.from(discoStore.getState().sessionById.values()).find(
          (s) =>
            s.created_by === user.user_id &&
            !s.archived &&
            !s.agent_id &&
            !isSessionPreview(s) &&
            s.custom_context?.homeWidgetId === id
        );
      let sid: string | undefined = cached ? cached.session_id : undefined;
      if (!fresh && !sid) {
        const { session: existing } = await widgetRequest<{
          session: { sid: string; archived: boolean } | null;
        }>(user.user_id, '/studio?id=' + encodeURIComponent(id));
        if (!current()) return;
        sid = existing?.sid;
        if (sid) {
          if (existing?.archived) await client.service(`sessions/${sid}/unarchive`).create({});
          if (!current()) return;
          const session = await client.service('sessions').get(sid);
          if (!current()) return;
          if (
            session.created_by !== user.user_id ||
            session.agent_id ||
            session.custom_context?.homeWidgetId !== id
          )
            throw new Error('请重新打开控件');
          sessionCreated(session);
        }
      }
      if (!sid) {
        sid =
          (await onCreateSession?.({
            agent_id: null,
            agent: 'codex',
            title,
            customContext,
            agenticToolPresetId: getUserDefaultConfigurationSource(user, 'codex'),
          })) ?? undefined;
      }
      if (!current()) return;
      if (!sid) throw new Error('无法打开控件会话');
      selectAndNavigate(sid);
    } catch (e) {
      if (!current()) return;
      setOpeningStudio(undefined);
      throw e;
    }
  };
  const startConversation = useCallback(
    async (agentId: string | null) => {
      if (creatingConversation) return;
      setCreatingConversation(true);
      try {
        if (agentId && !agents.some((agent) => agent.agent_id === agentId)) {
          throw new Error('找不到这个智能体');
        }
        if (!(await createConversation(agentId))) throw new Error('无法创建对话');
      } catch (error) {
        showError(error instanceof Error ? error.message : String(error));
      } finally {
        setCreatingConversation(false);
      }
    },
    [agents, createConversation, creatingConversation, showError]
  );

  const createTeammate = useCallback(
    async (input: WorkspaceTeammateCreateInput) => {
      if (!client) throw new Error('本地服务尚未连接');
      const created = (await client.service('agents').create({
        display_name: input.displayName,
        description: input.description,
        emoji: input.emoji,
        avatar_url: input.avatarUrl,
      })) as Agent;
      const sessionId = await createConversation(created.agent_id);
      if (!sessionId) throw new Error('智能体已创建，但对话启动失败');
    },
    [client, createConversation]
  );

  const handleSessionClick = useCallback(
    (sessionId: string) => {
      const { sessionById } = discoStore.getState();
      const session = sessionById.get(sessionId);
      if (client && session?.ready_for_prompt && !isSessionPreview(session)) {
        client
          .service('sessions')
          .patch(sessionId, { ready_for_prompt: false })
          .catch(() => {});
      }
      selectAndNavigate(sessionId);
    },
    [client, selectAndNavigate]
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      await onUpdateSession?.(sessionId, { title });
    },
    [onUpdateSession]
  );

  const deleteSessionFromSidebar = useCallback(
    async (sessionId: string) => {
      await onDeleteSession?.(sessionId);
      if (effectiveSelectedSessionId === sessionId) {
        navigation.goHome();
      }
    },
    [effectiveSelectedSessionId, navigation, onDeleteSession]
  );

  const archiveSessionFromSidebar = useCallback(
    async (sessionId: string) => {
      if (!client) throw new Error('本地服务尚未连接');
      try {
        await client.service(`sessions/${sessionId}/archive`).create({ includeChildren: false });
        if (effectiveSelectedSessionId === sessionId) navigation.goHome();
        showSuccess('对话已归档');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showError(`归档失败：${message}`);
        throw error;
      }
    },
    [client, effectiveSelectedSessionId, navigation, showError, showSuccess]
  );

  const deleteAgentFromSidebar = useCallback(
    async (agentId: string, confirmation: string) => {
      if (!client) throw new Error('本地服务尚未连接');
      const selectedBelongsToAgent = selectedSession?.agent_id === agentId;
      await client.service('agents').remove(agentId, { query: { confirmation } });
      if (selectedBelongsToAgent) navigation.goHome();
    },
    [client, navigation, selectedSession?.agent_id]
  );

  const handlePermissionDecision = useCallback(
    async (
      sessionId: string,
      requestId: string,
      taskId: string,
      allow: boolean,
      scope: PermissionScope
    ) => {
      if (!client) return;
      try {
        await client.service(`sessions/${sessionId}/permission-decision`).create({
          requestId,
          taskId,
          allow,
          reason: allow ? 'Approved by user' : 'Denied by user',
          remember: scope !== Scope.ONCE,
          scope,
        });
      } catch (error) {
        console.error('Failed to send permission decision:', error);
      }
    },
    [client]
  );

  const appActions = useMemo(
    () => ({
      onSendPrompt,
      onFork: onForkSession,
      onBtwFork: onBtwForkSession,
      onSubsession: onSpawnSession,
      onUpdateSession,
      onDeleteSession,
      onPermissionDecision: handlePermissionDecision,
      onOpenSettings: openSettings,
      onSessionClick: handleSessionClick,
    }),
    [
      handlePermissionDecision,
      handleSessionClick,
      onBtwForkSession,
      onDeleteSession,
      onForkSession,
      onSendPrompt,
      onSpawnSession,
      onUpdateSession,
      openSettings,
    ]
  );

  const homeOwner = viewScope(user?.user_id)?.owner ?? user?.user_id;
  const handleEditHome = useCallback(
    (editing: boolean) => setEditingOwner(editing ? homeOwner : undefined),
    [homeOwner]
  );
  const enterHomeEditor = useCallback(() => {
    setMobileSidebarOpen(false);
    navigation.goHome();
    handleEditHome(true);
  }, [navigation.goHome, handleEditHome]);
  const homeEditing =
    !!user?.user_id &&
    editingOwner === homeOwner &&
    !openingStudio &&
    !sessionRouteFragment &&
    !knowledgeRoute &&
    !voiceRoute;
  return (
    <AppActionsProvider value={appActions}>
      {connected && client && user?.role === 'superadmin' && !user.must_change_password && (
        <BackgroundModelDialog key={user.user_id} client={client} />
      )}
      <Layout
        className="disco-workspace-app"
        style={{ width: '100%', height: '100%', background: token.colorBgBase }}
      >
        {!knowledgeRoute && (
          <WorkspaceSidebar
            homeEditing={homeEditing}
            mobileOpen={mobileLayout && mobileSidebarOpen}
            onCloseMobile={closeMobileSidebar}
            mobile={mobileLayout}
            currentUser={user}
            agents={agents}
            selectedSessionId={effectiveSelectedSessionId}
            loading={workspaceLoading && !sidebarRestored}
            creating={creatingConversation}
            connected={connected}
            onGoHome={() => {
              setMobileSidebarOpen(false);
              clearMobileLayerMarker();
              navigation.goHome();
            }}
            onSelectSession={(sessionId) => {
              setMobileSidebarOpen(false);
              clearMobileLayerMarker();
              handleSessionClick(sessionId);
            }}
            onNewStandalone={() => {
              setMobileSidebarOpen(false);
              clearMobileLayerMarker();
              return startConversation(null);
            }}
            onTalkToAgent={(agentId) => {
              setMobileSidebarOpen(false);
              clearMobileLayerMarker();
              return startConversation(agentId);
            }}
            onRenameSession={renameSession}
            onDeleteSession={deleteSessionFromSidebar}
            onArchiveSession={archiveSessionFromSidebar}
            onEditAgent={openAgentEditor}
            onOpenSettings={openSettings}
            onOpenSearch={() => setSearchOpen(true)}
            onLogout={onLogout}
          />
        )}
        {homeEditing && !mobileLayout && (
          <div
            className="disco-sidebar-rail"
            ref={setShelfHost}
            style={{ flex: 'none', minHeight: 0 }}
          />
        )}
        {!knowledgeRoute && mobileLayout && mobileSidebarOpen && (
          <button
            type="button"
            className="disco-workspace-sidebar-backdrop"
            aria-hidden="true"
            tabIndex={-1}
            onClick={closeMobileSidebar}
          />
        )}
        <main
          inert={!knowledgeRoute && mobileLayout && mobileSidebarOpen}
          className="disco-workspace-main"
          style={{ background: token.colorBgContainer }}
        >
          {!knowledgeRoute && !homeEditing && (
            <Button
              className="disco-workspace-mobile-menu"
              data-home-guide="navigation"
              type="text"
              shape="circle"
              size="large"
              ref={menuRef}
              aria-expanded={mobileLayout && mobileSidebarOpen}
              aria-controls="workspace-navigation"
              aria-label="打开导航栏"
              icon={<MenuOutlined />}
              onClick={() => {
                mobileLayerRef.current = { sidebar: true, settings: false, agent: false };
                setMobileSidebarOpen(true);
                markMobileLayer('sidebar');
              }}
            />
          )}
          {topBanner}
          {openingStudio && !panelSession && !sessionRouteFragment && (
            <div className="disco-workspace-session-route-shell" aria-busy="true">
              <div className="disco-session-header studio-opening">
                <ToolIcon tool="codex" size={26} />
                <strong>{openingStudio.title}</strong>
                <Spin size="small" />
              </div>
            </div>
          )}
          {panelSession && (
            <div
              className={studioId || startingSession ? 'widget-studio' : 'disco-chat-host'}
              style={{ height: '100%', minWidth: 0 }}
            >
              <SessionPanel
                previewOpen={studioId ? previewOpen : undefined}
                onTogglePreview={
                  studioId
                    ? () => setPreviewChoice({ sid: panelSession.session_id, open: !previewOpen })
                    : undefined
                }
                widgetAuthorization={
                  studioId && authorization?.sid === activeSid ? authorization : undefined
                }
                starting={!!startingSession}
                client={startingSession ? null : client}
                session={panelSession}
                agent={selectedAgent}
                currentUserId={user?.user_id}
                sessionMcpServerIds={selectedSessionMcpServerIds}
                open
                onClose={() => {
                  if (startingSession) {
                    openingRequest.current++;
                    setOpeningStudio(undefined);
                  } else navigation.goHome();
                }}
                uploadPolicy={uploadPolicy}
              />
              {(studioId || startingSession) && (
                <StudioDock
                  onSplitChange={setCanSplit}
                  open={previewOpen}
                  setHost={setPreviewHost}
                  onClose={hidePreview}
                  starting={!!startingSession}
                />
              )}
            </div>
          )}
          {!readingPassage && sessionRouteFragment && !routedSession && (
            <div className="disco-workspace-session-route-shell">
              <div className="disco-workspace-session-route-header" aria-hidden="true">
                <span />
              </div>
              <div className="disco-workspace-session-route-state" role="status" aria-live="polite">
                {workspaceLoading ? (
                  <>
                    <Spin size="large" />
                    <span>正在加载对话…</span>
                  </>
                ) : (
                  <>
                    <span>没有找到这段对话，可能已被删除。</span>
                    <Button type="text" onClick={() => navigation.goHome()}>
                      返回主页
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
          {readingPassage ? (
            <PassageReader key={String(user?.user_id) + location.key} />
          ) : (
            knowledgeRoute && (
              <KnowledgePage
                key={user?.user_id}
                accountMenu={
                  <WorkspaceAccount
                    currentUser={user}
                    mobile={mobileLayout}
                    onOpenSettings={openSettings}
                    onLogout={onLogout}
                  />
                }
                mobile={mobileLayout}
                entryId={new URLSearchParams(location.search).get('entry')}
                route={{
                  key: location.state?.wikiVisit ?? location.key,
                  hash: location.hash,
                  push: (wikiVisit, id, hash) =>
                    navigate(
                      {
                        pathname: '/knowledge',
                        search: id ? `?entry=${encodeURIComponent(id)}` : '',
                        hash,
                      },
                      { state: { wikiVisit } }
                    ),
                  back: () => navigate(-1),
                }}
                onGoHome={navigation.goHome}
              />
            )
          )}
          {voiceRoute && !mobileLayout && (
            <VoicePage key={user?.user_id} mobile={mobileLayout} onGoHome={navigation.goHome} />
          )}
          <div
            hidden={
              Boolean(openingStudio || sessionRouteFragment) ||
              knowledgeRoute ||
              (!mobileLayout && voiceRoute)
            }
            aria-hidden={
              Boolean(openingStudio || sessionRouteFragment) ||
              knowledgeRoute ||
              (!mobileLayout && voiceRoute)
            }
            style={{ minWidth: 0, height: '100%' }}
          >
            <HomePage
              key={homeOwner}
              guideAvailable={
                location.pathname === '/' &&
                !openingStudio &&
                !panelSession &&
                !mobileSidebarOpen &&
                !editingAgentId &&
                !settingsOpen &&
                !searchOpen
              }
              editingHome={homeEditing}
              shelfHost={shelfHost}
              openStudio={openStudio}
              studio={
                studioId && previewHost && selectedSession
                  ? {
                      id: studioId,
                      host: previewHost,
                      sid: selectedSession.session_id,
                      status: selectedSession.status,
                      authorize,
                      nameDraft,
                      close: hidePreview,
                    }
                  : undefined
              }
              onPublished={enterHomeEditor}
              onEditHome={handleEditHome}
              client={client}
              connected={connected}
              currentUser={user}
              creating={creatingConversation}
              onSessionClick={handleSessionClick}
              onNewSession={() => startConversation(null)}
              onCreateTeammate={mobileLayout ? undefined : createTeammate}
              mobileMinimal={mobileLayout}
              onOpenKnowledge={openKnowledge}
            />
          </div>
        </main>
        <Upload style={{ display: 'none' }} openFileDialogOnClick={false} showUploadList={false} />
        <WorkspaceSessionSearchModal
          open={searchOpen}
          client={client}
          onClose={() => setSearchOpen(false)}
          onOpenSession={(sessionId) => {
            setSearchOpen(false);
            setMobileSidebarOpen(false);
            clearMobileLayerMarker();
            handleSessionClick(sessionId);
          }}
          onOpenArchivedSession={openArchivedSessionManager}
        />
        <WorkspaceSettingsModal
          open={settingsOpen}
          currentUser={user}
          users={Array.from(userById.values())}
          client={client}
          initialTab={settingsInitialTab}
          initialArchivedSessionId={archivedPreviewSessionId}
          onClose={closeSettings}
          onCreateUser={onCreateUser}
          onUpdateUser={onUpdateUser}
          onDeleteUser={onDeleteUser}
          onLogout={onLogout}
          onOpenKnowledge={mobileLayout ? undefined : openKnowledge}
        />
        {!mobileLayout && (
          <WorkspaceAgentEditModal
            open={Boolean(editingAgentId)}
            client={client}
            agent={editingAgent}
            onDeleteAgent={deleteAgentFromSidebar}
            onClose={closeAgentEditor}
          />
        )}
      </Layout>
    </AppActionsProvider>
  );
};
