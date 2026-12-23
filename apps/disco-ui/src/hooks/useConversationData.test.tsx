import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoStore } from '../store/discoStore';
import * as views from '../utils/viewCache';
import { isSessionPreview } from './sidebarSnapshots';
import { SESSION_STATUS_REFRESH_MS, useConversationData } from './useConversationData';
import { useSidebarAgents } from './useSidebarAgents';

type Listener = (payload: unknown) => void;

function makeClient(
  seed: Record<string, unknown[]> = {},
  findAllOverrides: Record<string, Promise<unknown[]>> = {},
  getOverrides: Record<string, Promise<unknown>> = {}
) {
  const requestedServices: string[] = [];
  const listeners = new Map<string, Map<string, Listener[]>>();
  const ioListeners = new Map<string, Listener[]>();
  const connection = { connected: true };
  const authListeners = new Set<Listener>();

  const service = (name: string) => {
    requestedServices.push(name);
    return {
      find: vi.fn(() => Promise.resolve({ data: seed[name] ?? [] })),
      findAll: vi.fn(() => findAllOverrides[name] ?? Promise.resolve(seed[name] ?? [])),
      get: vi.fn(
        (id: string) =>
          getOverrides[name] ??
          Promise.resolve(
            seed[`${name}:get`]?.[0] ??
              seed[name]?.find((value) => (value as { session_id?: string }).session_id === id) ??
              null
          )
      ),
      on: (event: string, listener: Listener) => {
        const serviceListeners = listeners.get(name) ?? new Map<string, Listener[]>();
        serviceListeners.set(event, [...(serviceListeners.get(event) ?? []), listener]);
        listeners.set(name, serviceListeners);
      },
      removeListener: (event: string, listener: Listener) => {
        const serviceListeners = listeners.get(name);
        if (!serviceListeners) return;
        serviceListeners.set(
          event,
          (serviceListeners.get(event) ?? []).filter((candidate) => candidate !== listener)
        );
      },
    };
  };

  return {
    client: {
      service,
      on: (event: string, listener: Listener) => {
        if (event === 'authenticated') authListeners.add(listener);
      },
      off: (event: string, listener: Listener) => {
        if (event === 'authenticated') authListeners.delete(listener);
      },
      io: {
        get connected() {
          return connection.connected;
        },
        on: (event: string, listener: Listener) =>
          ioListeners.set(event, [...(ioListeners.get(event) ?? []), listener]),
        off: (event: string, listener: Listener) =>
          ioListeners.set(
            event,
            (ioListeners.get(event) ?? []).filter((candidate) => candidate !== listener)
          ),
      },
    } as never,
    requestedServices,
    connection,
    authenticate: () => {
      for (const listener of authListeners) listener(undefined);
    },
    emitIo: (event: string) => {
      for (const listener of ioListeners.get(event) ?? []) listener(undefined);
    },
    emitService: (name: string, event: string, value: unknown) => {
      for (const listener of listeners.get(name)?.get(event) ?? []) listener(value);
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const runningSession = {
  session_id: 's-1',
  status: 'running',
  ready_for_prompt: false,
  archived: false,
  created_at: '2026-09-11T00:00:00.000Z',
  updated_at: '2026-09-11T00:00:00.000Z',
};
const completedSession = {
  ...runningSession,
  status: 'idle',
  ready_for_prompt: true,
  updated_at: '2026-09-11T00:00:10.000Z',
};

async function waitForLoad(result: {
  current: ReturnType<typeof useConversationData>;
}): Promise<void> {
  await waitFor(() => {
    expect(result.current.loading).toBe(false);
    expect(result.current.initialSyncComplete).toBe(true);
  });
}

describe('useConversationData', () => {
  beforeEach(() => {
    discoStore.getState().reset();
  });

  afterEach(() => {
    views.clearViewOwner();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('restores authenticated sidebar rows before a socket exists and skips execution secrets', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const session = {
      ...completedSession,
      created_by: 'me',
      title: '历史会话',
      mcp_token: 'private',
      custom_context: { secret: true },
    };
    const { client } = makeClient({
      sessions: [
        session,
        { ...session, session_id: 'other', created_by: 'other' },
        { ...session, session_id: 'hidden', archived: true },
      ],
    });
    const first = renderHook(() => useConversationData(client, { userId: 'me' }));
    await waitForLoad(first.result);
    first.unmount();
    const stored = views.peekView<unknown[]>('sidebar:sessions');
    expect(stored).toHaveLength(1);
    expect(stored?.[0]).not.toHaveProperty('mcp_token');
    expect(stored?.[0]).not.toHaveProperty('custom_context');
    discoStore.getState().reset();
    const { result } = renderHook(() =>
      useConversationData(null, { userId: 'me', directSessionId: 's-1' })
    );
    expect(result.current.restoredFromCache).toBe(true);
    expect(result.current.initialSyncComplete).toBe(false);
    const restored = discoStore.getState().sessionById.get('s-1')!;
    expect(restored.title).toBe('历史会话');
    expect(isSessionPreview(restored)).toBe(true);
  });

  it('replaces a delayed disk preview with current data and keeps older rows until the full response', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const current = { ...completedSession, created_by: 'me', title: '最新' };
    const old = { ...current, session_id: 's-old' };
    const users = deferred<unknown[]>(),
      all = deferred<unknown[]>(),
      disk = deferred<unknown[]>();
    vi.spyOn(views, 'readView').mockReturnValueOnce(disk.promise);
    const { client } = makeClient(
      { sessions: [current] },
      { users: users.promise, sessions: all.promise, 'mcp-servers': new Promise(() => {}) }
    );
    const { result } = renderHook(() => useConversationData(client, { userId: 'me' }));
    await act(async () => disk.resolve([{ ...current, title: '已缓存' }, old]));
    expect(discoStore.getState().sessionById.get('s-1')?.title).toBe('已缓存');
    expect(result.current.restoredFromCache).toBe(true);
    await act(async () => users.resolve([]));
    await waitForLoad(result);
    expect(discoStore.getState().sessionById.get('s-1')?.title).toBe('最新');
    expect(discoStore.getState().sessionById.has('s-old')).toBe(true);
    await views.writeView('chat:s-old', { cached: true });
    await act(async () => all.resolve([current]));
    await waitFor(() => expect(discoStore.getState().sessionById.has('s-old')).toBe(false));
    expect(views.peekView('chat:s-old')).toBeUndefined();
  });

  it('a removed or archived row cannot restore its conversation from disk', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const first = { ...runningSession, created_by: 'me' };
    const second = { ...first, session_id: 's-2' };
    await views.writeView('sidebar:sessions', [first, second]);
    await views.writeView('chat:s-1', true);
    await views.writeView('chat:s-2', true);
    const { client, emitService } = makeClient(
      { sessions: [first, second] },
      { users: new Promise(() => {}) }
    );
    renderHook(() => useConversationData(client, { userId: 'me' }));
    act(() => {
      emitService('sessions', 'removed', first);
      emitService('sessions', 'patched', { ...second, archived: true });
    });
    expect(views.peekView('sidebar:sessions')).toEqual([]);
    expect(views.peekView('chat:s-1')).toBeUndefined();
    expect(views.peekView('chat:s-2')).toBeUndefined();
  });

  it('does not bring back a deleted session in either response of an in-flight startup', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const first = { ...runningSession, created_by: 'me' };
    const users = deferred<unknown[]>();
    const { client, emitService, requestedServices } = makeClient(
      { sessions: [first] },
      { users: users.promise }
    );
    await views.writeView('chat:s-1', true);
    const { result } = renderHook(() => useConversationData(client, { userId: 'me' }));
    act(() => emitService('sessions', 'removed', first));
    await act(async () => users.resolve([]));
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    expect(discoStore.getState().sessionById.has('s-1')).toBe(false);
    expect(views.peekView('chat:s-1')).toBeUndefined();
  });

  it('evicts a cached deep link on an authoritative 404 even when the full list is still pending', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    const row = { ...runningSession, session_id: id, created_by: 'me' };
    await views.writeView('sidebar:sessions', [row]);
    await views.writeView(`chat:${id}`, true);
    const { client } = makeClient(
      {},
      { sessions: new Promise(() => {}) },
      {
        sessions: Promise.reject({ code: 404 }),
      }
    );
    const { result } = renderHook(() =>
      useConversationData(client, { userId: 'me', directSessionId: '0123456789abcdef01234567' })
    );
    expect(discoStore.getState().sessionById.has(id)).toBe(true);
    await waitForLoad(result);
    expect(discoStore.getState().sessionById.has(id)).toBe(false);
    expect(views.peekView(`chat:${id}`)).toBeUndefined();
  });

  it('ignores responses from a previous authenticated generation', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const users = deferred<unknown[]>();
    const { client } = makeClient(
      { sessions: [{ ...completedSession, created_by: 'me' }] },
      { users: users.promise }
    );
    renderHook(() => useConversationData(client, { userId: 'me' }));
    views.setViewOwner('daemon', 'tenant', 'other');
    await act(async () => users.resolve([]));
    expect(discoStore.getState().sessionById.size).toBe(0);
    expect(views.peekView('sidebar:sessions')).toBeUndefined();
  });

  it('shows cached agents during refresh, reconciles live changes, and removes archived agents', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const agent = {
      agent_id: 'a',
      created_by: 'me',
      display_name: '已缓存',
      workspace_path: 'private',
    };
    const removed = { ...agent, agent_id: 'b' };
    const another = { ...agent, agent_id: 'c', created_by: 'other' };
    const agents = deferred<unknown[]>();
    const { client, emitService } = makeClient({}, { agents: agents.promise });
    await views.writeView('sidebar:agents', [agent, removed, another]);
    const showError = vi.fn();
    const { result } = renderHook(() => useSidebarAgents(client, 'me', showError));
    expect(result.current.map((a) => a.agent_id)).toEqual(['a', 'b']);
    act(() => {
      emitService('agents', 'patched', { ...agent, display_name: '新名称' });
      emitService('agents', 'removed', removed);
    });
    await act(async () => agents.resolve([agent, removed, another]));
    expect(result.current.map((a) => a.display_name)).toEqual(['新名称']);
    expect(views.peekView('sidebar:agents')).toMatchObject([
      { display_name: '新名称', workspace_path: '' },
    ]);
    act(() => emitService('agents', 'patched', { ...agent, archived: true }));
    expect(views.peekView('sidebar:agents')).toEqual([]);
  });

  it('keeps the sidebar across a wake and reloads only once after authentication', async () => {
    views.setViewOwner('daemon', 'tenant', 'me');
    const agent = { agent_id: 'a', created_by: 'me', display_name: '缓存' };
    await views.writeView('sidebar:agents', [agent]);
    const first = deferred<unknown[]>();
    const next = deferred<unknown[]>();
    const find = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
    const overrides = {
      get agents() {
        return find();
      },
    };
    const { client, emitIo, authenticate } = makeClient({}, overrides);
    const showError = vi.fn();
    const { result, unmount } = renderHook(() => useSidebarAgents(client, 'me', showError));
    await act(async () => {
      emitIo('disconnect');
      first.reject(new Error('socket has been disconnected'));
    });
    expect(showError).not.toHaveBeenCalled();
    act(() => emitIo('connect'));
    expect(result.current[0]?.display_name).toBe('缓存');
    expect(find).toHaveBeenCalledTimes(1);
    await act(async () => {
      authenticate();
      authenticate();
      next.resolve([{ ...agent, display_name: '更新' }]);
    });
    expect(find).toHaveBeenCalledTimes(2);
    expect(result.current[0]?.display_name).toBe('更新');
    unmount();
    emitIo('disconnect');
    authenticate();
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('waits offline, rejects stale results and surfaces current agent service errors', async () => {
    const stale = deferred<unknown[]>();
    const failure = deferred<unknown[]>();
    const overrides = { agents: stale.promise };
    const { client, emitIo, authenticate, connection } = makeClient({}, overrides);
    connection.connected = false;
    const showError = vi.fn();
    const { result } = renderHook(() => useSidebarAgents(client, 'me', showError));
    await act(async () => {
      connection.connected = true;
      authenticate();
      emitIo('disconnect');
      stale.resolve([{ agent_id: 'old', created_by: 'me' }]);
    });
    expect(result.current).toEqual([]);
    overrides.agents = failure.promise;
    await act(async () => {
      authenticate();
      failure.reject(new Error('权限不足'));
    });
    expect(showError).toHaveBeenCalledExactlyOnceWith('加载智能体失败：权限不足');
  });

  it('cold-loads only current conversation services', async () => {
    const session = {
      session_id: 's-1',
      status: 'idle',
      archived: false,
      created_at: '2026-08-29T00:00:00.000Z',
      updated_at: '2026-08-29T00:00:00.000Z',
    };
    const { client, requestedServices } = makeClient({ sessions: [session] });

    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);

    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));

    expect(new Set(requestedServices)).toEqual(
      new Set(['sessions', 'users', 'mcp-servers', 'session-mcp-servers', 'agentic-tool-settings'])
    );
    expect(requestedServices).not.toEqual(
      expect.arrayContaining([
        'repos',
        'branches',
        'boards',
        'board-objects',
        'card-types',
        'cards',
        'artifacts',
        'board-comments',
      ])
    );
    expect(discoStore.getState().sessionById.get('s-1')).toMatchObject(session);
  });

  it('merges tool settings without overwriting newer live rows', async () => {
    const pending = deferred<unknown[]>();
    const { client, requestedServices, emitService } = makeClient(
      {},
      {
        'agentic-tool-settings': pending.promise,
      }
    );
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    await waitFor(() =>
      expect(
        requestedServices.filter((name) => name === 'agentic-tool-settings').length
      ).toBeGreaterThan(1)
    );
    act(() => emitService('agentic-tool-settings', 'patched', { tool: 'codex', enabled: false }));
    await act(async () => pending.resolve([{ tool: 'codex', enabled: true }]));
    const settings = discoStore.getState().agenticToolSettingsByName;
    expect(settings.get('codex')).toMatchObject({ enabled: false });
  });

  it('drops a late settings response after logout', async () => {
    const pending = deferred<unknown[]>();
    const { client, requestedServices } = makeClient(
      {},
      {
        'agentic-tool-settings': pending.promise,
      }
    );
    const { result, unmount } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    await waitFor(() =>
      expect(
        requestedServices.filter((name) => name === 'agentic-tool-settings').length
      ).toBeGreaterThan(1)
    );
    unmount();
    discoStore.getState().resetMaps();
    await act(async () => pending.resolve([{ tool: 'codex', enabled: true }]));
    expect(discoStore.getState().agenticToolSettingsByName.size).toBe(0);
  });

  it('rejects a settings event from the previous account before listener teardown', async () => {
    views.setViewOwner('daemon', 'tenant', 'first');
    const { client, emitService } = makeClient();
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    views.setViewOwner('daemon', 'tenant', 'second');
    act(() => {
      discoStore.getState().resetMaps();
      emitService('agentic-tool-settings', 'created', { tool: 'codex', enabled: true });
    });
    expect(discoStore.getState().agenticToolSettingsByName.size).toBe(0);
  });

  it('does not hold the first usable frame on secondary settings collections', async () => {
    const never = new Promise<unknown[]>(() => {});
    const { client } = makeClient(
      {
        sessions: [
          {
            session_id: 's-fast',
            status: 'idle',
            archived: false,
            created_at: '2026-09-06T00:00:00.000Z',
            updated_at: '2026-09-06T00:00:00.000Z',
          },
        ],
      },
      {
        'mcp-servers': never,
        'session-mcp-servers': never,
        'agentic-tool-settings': never,
      }
    );

    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);

    expect(discoStore.getState().sessionById.has('s-fast')).toBe(true);
  });

  it('uses the same current-service snapshot on reconnect', async () => {
    const { client, requestedServices, emitIo, authenticate } = makeClient();
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    requestedServices.length = 0;

    await act(async () => authenticate());
    expect(requestedServices).toEqual([]);
    await act(async () => {
      emitIo('disconnect');
      emitIo('connect');
    });
    expect(requestedServices).toEqual([]);
    await act(async () => authenticate());
    await waitFor(() => expect(requestedServices).toContain('sessions'));

    expect(new Set(requestedServices)).toEqual(
      new Set(['sessions', 'users', 'mcp-servers', 'session-mcp-servers', 'agentic-tool-settings'])
    );
  });

  it('keeps a completion received while the initial snapshot is in flight', async () => {
    const users = deferred<unknown[]>();
    const background = deferred<unknown[]>();
    const { client, emitService } = makeClient(
      { sessions: [runningSession] },
      { users: users.promise, sessions: background.promise }
    );
    const { result } = renderHook(() => useConversationData(client));
    act(() => emitService('sessions', 'patched', completedSession));
    await act(async () => users.resolve([]));
    await waitForLoad(result);
    expect(discoStore.getState().sessionById.get('s-1')).toEqual(completedSession);
  });

  it('keeps live completions, creations, and removals over a delayed background snapshot', async () => {
    const settings = deferred<unknown[]>();
    const removedSession = { ...runningSession, session_id: 's-removed' };
    const createdSession = { ...completedSession, session_id: 's-new' };
    const { client, requestedServices, emitService } = makeClient(
      { sessions: [runningSession, removedSession] },
      { 'mcp-servers': settings.promise }
    );
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('mcp-servers'));
    act(() => {
      emitService('sessions', 'patched', completedSession);
      emitService('sessions', 'removed', removedSession);
      emitService('sessions', 'created', createdSession);
    });
    await act(async () => settings.resolve([]));
    expect(discoStore.getState().sessionById.get('s-1')).toEqual(completedSession);
    expect(discoStore.getState().sessionById.has('s-removed')).toBe(false);
    expect(discoStore.getState().sessionById.get('s-new')).toEqual(createdSession);
  });

  it('switches between loaded sessions without refetching the workspace', async () => {
    const { client, requestedServices } = makeClient({
      sessions: [runningSession, { ...completedSession, session_id: 's-2' }],
    });
    const { result, rerender } = renderHook(
      ({ id }) => useConversationData(client, { directSessionId: id }),
      { initialProps: { id: 's-1' } }
    );
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    requestedServices.length = 0;
    rerender({ id: 's-2' });
    await act(async () => {});
    expect(requestedServices).toEqual([]);
  });

  it('recovers a missed completion when the window regains focus', async () => {
    const seed = { sessions: [runningSession] };
    const { client, requestedServices } = makeClient(seed);
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    seed.sessions = [completedSession];
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() =>
      expect(discoStore.getState().sessionById.get('s-1')).toEqual(completedSession)
    );
  });

  it('periodically reconciles active sessions and pauses requests while hidden', async () => {
    vi.useFakeTimers();
    const seed = { sessions: [runningSession] };
    const { client, requestedServices } = makeClient(seed);
    const { unmount } = renderHook(() => useConversationData(client));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    seed.sessions = [completedSession];
    requestedServices.length = 0;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_STATUS_REFRESH_MS);
    });
    expect(requestedServices).toEqual([]);
    expect(discoStore.getState().sessionById.get('s-1')).toEqual(runningSession);
    visibility.mockReturnValue('visible');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_STATUS_REFRESH_MS);
    });
    expect(discoStore.getState().sessionById.get('s-1')).toEqual(completedSession);
    requestedServices.length = 0;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_STATUS_REFRESH_MS);
    });
    expect(requestedServices).toEqual([]);
    unmount();
  });

  it('does not let a recovery response overwrite a newer run', async () => {
    const responses: Record<string, Promise<unknown>> = {};
    const { client, requestedServices, emitService } = makeClient(
      { sessions: [runningSession] },
      {},
      responses
    );
    const { result } = renderHook(() => useConversationData(client));
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    const response = deferred<unknown>();
    responses.sessions = response.promise;
    act(() => window.dispatchEvent(new Event('focus')));
    const newRun = {
      ...runningSession,
      tasks: ['new-task'],
      last_updated: '2026-09-11T00:00:20.000Z',
    };
    act(() => emitService('sessions', 'patched', newRun));
    await act(async () => response.resolve(completedSession));
    expect(discoStore.getState().sessionById.get('s-1')).toEqual(newRun);
  });

  it('discards a recovery response after the account is disabled', async () => {
    const responses: Record<string, Promise<unknown>> = {};
    const { client, requestedServices } = makeClient({ sessions: [runningSession] }, {}, responses);
    const { result, rerender } = renderHook(
      ({ enabled }) => useConversationData(client, { enabled }),
      { initialProps: { enabled: true } }
    );
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    const response = deferred<unknown>();
    responses.sessions = response.promise;
    act(() => window.dispatchEvent(new Event('focus')));
    rerender({ enabled: false });
    discoStore.getState().reset();
    await act(async () => response.resolve(completedSession));
    expect(discoStore.getState().sessionById.size).toBe(0);
  });

  it('loads an uncached deep link without reloading other collections', async () => {
    const linkedSession = { ...completedSession, session_id: 's-linked' };
    const { client, requestedServices } = makeClient({
      sessions: [runningSession],
      'sessions:get': [linkedSession],
    });
    const { result, rerender } = renderHook(
      ({ id }) => useConversationData(client, { directSessionId: id }),
      { initialProps: { id: 's-1' } }
    );
    await waitForLoad(result);
    await waitFor(() => expect(requestedServices).toContain('agentic-tool-settings'));
    requestedServices.length = 0;
    rerender({ id: 's-linked' });
    await waitFor(() =>
      expect(discoStore.getState().sessionById.get('s-linked')).toEqual(linkedSession)
    );
    expect(requestedServices).toEqual(['sessions']);
  });
});
