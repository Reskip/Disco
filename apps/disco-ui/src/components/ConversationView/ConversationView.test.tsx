import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TaskStatus = {
  COMPLETED: 'completed',
  QUEUED: 'queued',
} as const;

const MessageRole = {
  ASSISTANT: 'assistant',
} as const;
const { observeQuestionWidgets } = vi.hoisted(() => ({ observeQuestionWidgets: vi.fn() }));

vi.mock('@disco-live/client', () => ({
  TaskStatus: {
    COMPLETED: 'completed',
    QUEUED: 'queued',
  },
  MessageRole: {
    ASSISTANT: 'assistant',
  },
  shortId: () => 'short-id',
}));

// jsdom has no layout or paint cycle. Mock the library's live lock state to
// test our pre-paint positioning, resize integration, public scroll controls,
// and expand policy independently of its requestAnimationFrame scheduling.
//
// `mockState` is a mutable object mirroring the library's live `state`: the
// real hook mutates `state.escapedFromLock`/`state.isAtBottom` synchronously,
// so tests flip these fields to drive the expand logic deterministically.
let mockState: {
  escapedFromLock: boolean;
  isAtBottom: boolean;
  scrollTop: number;
  calculatedTargetScrollTop: number;
};
const mockScrollToBottom = vi.fn();
const mockStopScroll = vi.fn();
type CallbackRef = ((el: HTMLElement | null) => void) & { current: HTMLElement | null };

function makeCallbackRef(): CallbackRef {
  const ref = ((el: HTMLElement | null) => {
    ref.current = el;
  }) as CallbackRef;
  ref.current = null;
  return ref;
}

let mockScrollRef: CallbackRef;
let mockContentRef: CallbackRef;
let resizeCallbacks: Array<() => void>;
let transcriptHeight: number;
let viewportHeight: number;

vi.mock('use-stick-to-bottom', () => ({
  useStickToBottom: () => ({
    scrollRef: mockScrollRef,
    contentRef: mockContentRef,
    scrollToBottom: mockScrollToBottom,
    stopScroll: mockStopScroll,
    state: mockState,
    isAtBottom: mockState.isAtBottom,
    isNearBottom: mockState.isAtBottom,
  }),
}));

import { useSharedReactiveSession } from '../../hooks/useSharedReactiveSession';
import * as cache from '../../utils/viewCache';
import { ConversationView } from './ConversationView';

vi.mock('../../hooks/useSharedReactiveSession', () => ({
  useSharedReactiveSession: vi.fn(),
}));

vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));

vi.mock('../TaskBlock', () => ({
  TaskBlock: ({
    task,
    isExpanded,
    onExpandChange,
    taskMessagesLoaded,
    taskMessages,
    questionWidgets,
  }: any) => {
    observeQuestionWidgets(task.task_id, questionWidgets);
    return (
      <section data-testid={`task-${task.task_id}`} data-expanded={String(isExpanded)}>
        <h2>{task.full_prompt}</h2>
        {taskMessages.map((m: any) =>
          typeof m.content === 'string' ? <p key={m.message_id}>{m.content}</p> : null
        )}
        <button type="button" onClick={() => onExpandChange(task.task_id, !isExpanded)}>
          toggle {task.task_id}
        </button>
        {taskMessagesLoaded ? <div>messages loaded for {task.task_id}</div> : null}
      </section>
    );
  },
}));

const mockUseSharedReactiveSession = vi.mocked(useSharedReactiveSession);

function makeTask(id: string, prompt: string): any {
  return {
    task_id: id,
    session_id: 'session-1',
    full_prompt: prompt,
    status: TaskStatus.COMPLETED,
    created_at: `2026-05-31T00:00:0${id.slice(-1)}.000Z`,
    updated_at: `2026-05-31T00:00:0${id.slice(-1)}.000Z`,
    created_by: 'user-1',
    message_range: null,
    normalized_sdk_response: null,
    computed_context_window: 0,
    git_state: {},
  } as any;
}

function makeMessage(taskId: string): any {
  return {
    message_id: `message-${taskId}`,
    session_id: 'session-1',
    task_id: taskId,
    role: MessageRole.ASSISTANT,
    content: 'done',
    index: 1,
    timestamp: '2026-05-31T00:00:00.000Z',
  } as any;
}

function makeState(overrides: Record<string, unknown>): any {
  return {
    sessionId: 'session-1',
    session: null,
    tasks: [],
    messagesByTask: new Map(),
    queuedTasks: [],
    streamingMessages: new Map(),
    toolsByTask: new Map(),
    loadedTaskIds: new Set(),
    connected: true,
    loading: false,
    error: null,
    terminal: false,
    lastSyncedAt: null,
    ...overrides,
  };
}

describe('ConversationView auto-scroll integration', () => {
  beforeEach(() => {
    observeQuestionWidgets.mockClear();
    transcriptHeight = 1600;
    viewportHeight = 600;
    mockState = {
      escapedFromLock: false,
      isAtBottom: true,
      get scrollTop() {
        return mockScrollRef.current?.scrollTop ?? 0;
      },
      set scrollTop(value) {
        if (mockScrollRef.current) mockScrollRef.current.scrollTop = value;
      },
      get calculatedTargetScrollTop() {
        return transcriptHeight - viewportHeight - 1;
      },
    };
    mockScrollToBottom.mockClear();
    mockStopScroll.mockClear();
    mockScrollRef = makeCallbackRef();
    mockContentRef = makeCallbackRef();
    resizeCallbacks = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resizeCallbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    mockUseSharedReactiveSession.mockReset();
    vi.restoreAllMocks();
    cache.clearViewOwner();
    vi.unstubAllGlobals();
  });

  it('keeps one local greeting through provisioning and replies, scoped to the new studio', () => {
    let state = makeState({ loading: true });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const chat = (session: string, openingMessage?: string) => (
      <ConversationView client={null} sessionId={session as any} openingMessage={openingMessage} />
    );
    const message = '你好，我是 **Disco 控件助手**。';
    const { rerender } = render(chat('temporary', message));
    expect(screen.getByTestId('conversation-opening')).toHaveTextContent('Disco 控件助手');
    expect(screen.queryByLabelText('正在加载对话')).toBeNull();
    rerender(chat('session-1', message));
    state = makeState({ tasks: [makeTask('task-1', '第二个')] });
    rerender(chat('session-1', message + ' '));
    expect(screen.getAllByTestId('conversation-opening')).toHaveLength(1);
    expect(screen.getByText('第二个')).toBeVisible();
    rerender(chat('session-2'));
    expect(screen.queryByTestId('conversation-opening')).toBeNull();
  });

  it('shows settled history before the socket is ready and lets a fresh sync replace it without scrolling again', () => {
    cache.setViewOwner('local', 'tenant', 'user-1');
    const task = makeTask('task-1', 'prompt');
    const synced = (content: string) =>
      makeState({
        session: { session_id: 'session-1', created_by: 'user-1' },
        tasks: [task],
        messagesByTask: new Map([
          ['task-1', [{ ...makeMessage('task-1'), type: 'assistant', content }]],
        ]),
        loadedTaskIds: new Set(['task-1']),
      });
    let state = synced('seen earlier');
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const panel = (model: string) => (
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel={model}
        currentUserId="user-1"
      />
    );
    render(panel('first')).unmount();
    state = null;
    mockScrollToBottom.mockClear();
    const { rerender } = render(panel('cached'));
    expect(screen.getByText('seen earlier')).toBeVisible();
    expect(screen.queryByLabelText('正在加载对话')).toBeNull();
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
    mockState.isAtBottom = false;
    mockState.escapedFromLock = true;
    state = makeState({ loading: true });
    rerender(panel('connecting'));
    expect(screen.getByText('seen earlier')).toBeVisible();
    state = synced('updated');
    rerender(panel('synced'));
    expect(screen.queryByText('seen earlier')).toBeNull();
    expect(screen.getByText('updated')).toBeVisible();
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('conversation-scroll-container').style.overflowAnchor).toBe('auto');
    state = makeState({ session: state.session });
    rerender(panel('empty'));
    expect(cache.peekView('chat:session-1')).toBeUndefined();
    expect(screen.queryByText('updated')).toBeNull();
  });

  it('does not display a late cache read after switching sessions or after server denial', async () => {
    cache.setViewOwner('local', 'tenant', 'user-1');
    let resolve!: (v: unknown) => void;
    const late = new Promise<unknown>((done) => {
      resolve = done;
    });
    vi.spyOn(cache, 'readView').mockReturnValueOnce(late);
    const saved = {
      owner: 'user-1',
      turns: [{ task: makeTask('task-1', 'private'), messages: [makeMessage('task-1')] }],
    };
    let state = makeState({ loading: true });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const panel = (id: string, owner = 'user-1') => (
      <ConversationView client={null} sessionId={id as any} currentUserId={owner} />
    );
    const { rerender } = render(panel('session-1'));
    state = makeState({ sessionId: 'session-2', loading: true });
    rerender(panel('session-2'));
    await act(async () => {
      resolve(saved);
      await late;
    });
    expect(screen.queryByText('private')).toBeNull();
    await cache.writeView('chat:session-1', saved);
    state = makeState({ loading: true });
    rerender(panel('session-1', 'user-2'));
    expect(screen.queryByText('private')).toBeNull();
    rerender(panel('session-1'));
    expect(screen.getByText('private')).toBeVisible();
    state = makeState({ terminal: true, error: 'gone' });
    rerender(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        currentUserId="user-1"
        sessionModel="gone"
      />
    );
    expect(screen.queryByText('private')).toBeNull();
    expect(cache.peekView('chat:session-1')).toBeUndefined();
  });

  it('hydrates from disk while loading and leaves a readable transcript on a transient failure', async () => {
    cache.setViewOwner('local', 'tenant', 'user-1');
    vi.spyOn(cache, 'readView').mockResolvedValueOnce({
      owner: 'user-1',
      turns: [{ task: makeTask('task-1', 'from disk'), messages: [makeMessage('task-1')] }],
    });
    let state = makeState({ loading: true });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const panel = (model: string) => (
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel={model}
        currentUserId="user-1"
      />
    );
    const { rerender } = render(panel('waiting'));
    expect(await screen.findByText('from disk')).toBeVisible();
    const scroll = screen.getByTestId('conversation-scroll-container');
    expect(scroll.querySelector('.disco-conversation-transcript')).toHaveAttribute('inert');
    state = makeState({ error: 'temporary disconnect' });
    rerender(panel('disconnected'));
    expect(screen.getByText('from disk')).toBeVisible();
    expect(screen.getByText('对话更新失败')).toBeVisible();
    state = makeState({
      session: { session_id: 'session-1', created_by: 'user-1' },
      tasks: [makeTask('task-2', 'online')],
    });
    rerender(panel('back'));
    expect(screen.getByText('online')).toBeVisible();
    expect(screen.queryByText('from disk')).toBeNull();
    expect(scroll.querySelector('.disco-conversation-transcript')).not.toHaveAttribute('inert');
  });

  it('stores only the conversation projection without live jobs or hidden payloads', () => {
    cache.setViewOwner('local', 'tenant', 'user-1');
    const task = {
      ...makeTask('task-1', 'hidden header'),
      raw_sdk_response: 'hidden sdk',
      permission_request: { tool_input: 'hidden permission' },
    };
    const other = { ...makeTask('task-2', 'hidden queue'), status: 'queued' };
    const running = { ...makeTask('task-3', 'hidden live'), status: 'running' };
    const message = makeMessage('task-1');
    const state = makeState({
      session: { session_id: 'session-1', created_by: 'user-1', mcp_token: 'hidden token' },
      tasks: [task, other, running],
      loadedTaskIds: new Set(['task-1']),
      messagesByTask: new Map([
        [
          'task-1',
          [
            {
              ...message,
              type: 'assistant',
              content: [
                { type: 'text', text: 'hello' },
                { type: 'file_citation', upload_ref: 'upl_example' },
                { type: 'tool_use', name: 'Read', input: { details: 'hidden args' } },
                { type: 'tool_result', content: 'hidden tool output' },
              ],
              metadata: { secret: 'hidden metadata' },
            },
            {
              ...message,
              message_id: 'pending',
              type: 'permission_request',
              content: 'hidden request',
            },
          ],
        ],
        [
          'task-3',
          [{ ...message, task_id: 'task-3', content: 'hidden running', type: 'assistant' }],
        ],
      ]),
    });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    render(
      <ConversationView client={null} sessionId={'session-1' as any} currentUserId="user-1" />
    );
    const output = JSON.stringify(cache.peekView('chat:session-1'));
    expect(output).toContain('hello');
    expect(output).toContain('upl_example');
    expect(output).toContain('Read');
    expect(output).not.toContain('hidden');
  });

  it('offers the latest-message shortcut only while reading previous content', () => {
    const state = makeState({ loading: false, tasks: [makeTask('task-1', 'first task')] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const onReadingHistoryChange = vi.fn();
    const { rerender } = render(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel="first"
        onReadingHistoryChange={onReadingHistoryChange}
      />
    );
    expect(onReadingHistoryChange).toHaveBeenLastCalledWith(false);
    mockState.isAtBottom = false;
    rerender(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel="next"
        onReadingHistoryChange={onReadingHistoryChange}
      />
    );
    expect(onReadingHistoryChange).toHaveBeenLastCalledWith(true);
  });

  it('exposes a working scrollToBottom and scrollToTop via onScrollRef', () => {
    const tasks = [makeTask('task-1', 'first task'), makeTask('task-2', 'latest task')];
    const state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    let exposedScrollToBottom: (() => void) | null = null;
    let exposedScrollToTop: (() => void) | null = null;
    const onScrollRef = (scrollToBottom: () => void, scrollToTop: () => void) => {
      exposedScrollToBottom = scrollToBottom;
      exposedScrollToTop = scrollToTop;
    };

    render(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel="loaded"
        onScrollRef={onScrollRef}
      />
    );

    expect(exposedScrollToBottom).toBeTypeOf('function');
    expect(exposedScrollToTop).toBeTypeOf('function');

    // The mount effect already engaged the bottom lock once; clear so we only
    // assert the explicit button-driven call below.
    mockScrollToBottom.mockClear();
    act(() => exposedScrollToBottom?.());
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
    expect(mockScrollToBottom).toHaveBeenCalledWith({ animation: 'instant' });

    // scrollToTop drives the real scroll container to the top.
    const scroller = screen.getByTestId('conversation-scroll-container');
    scroller.scrollTop = 500;
    act(() => exposedScrollToTop?.());
    expect(scroller.scrollTop).toBe(0);
  });

  it('scrolls to the bottom on initial open (active + session present)', () => {
    const tasks = [makeTask('task-1', 'latest task')];
    const state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    render(<ConversationView client={null} sessionId={'session-1' as any} sessionModel="loaded" />);

    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
    expect(mockScrollToBottom).toHaveBeenCalledWith({ animation: 'instant' });
  });

  it('re-engages the bottom lock when the session switches', () => {
    let state = makeState({
      sessionId: 'session-1',
      loading: false,
      tasks: [makeTask('task-1', 'a')],
    });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="one" />
    );
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
    expect(mockScrollToBottom).toHaveBeenCalledWith({ animation: 'instant' });

    mockScrollToBottom.mockClear();
    state = makeState({ sessionId: 'session-2', loading: false, tasks: [makeTask('task-2', 'b')] });
    rerender(<ConversationView client={null} sessionId={'session-2' as any} sessionModel="two" />);

    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('does not scroll to the bottom while the view is inactive', () => {
    const state = makeState({ loading: false, tasks: [makeTask('task-1', 'a')] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    render(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel="inactive"
        isActive={false}
      />
    );

    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('lands at the bottom only once content arrives after loading', () => {
    // Cold open: still loading with no tasks → ConversationView renders <Spin/>
    // and the scroll container is unmounted, so the landing effect must NOT fire
    // (firing here would be a no-op that never re-runs).
    let state = makeState({ loading: true, tasks: [] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="loading" />
    );
    expect(mockScrollToBottom).not.toHaveBeenCalled();

    // Content arrives → the container mounts and the landing fires exactly once.
    state = makeState({ loading: false, tasks: [makeTask('task-1', 'first task')] });
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="loaded" />
    );
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('clears the escape lock when the exposed scrollToBottom is invoked', () => {
    // An explicit go-to-bottom intent (FAB / send) must clear a prior scroll-up's
    // escape so the library can re-pin to streamed content.
    const tasks = [makeTask('task-1', 'first task')];
    const state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    let exposedScrollToBottom: (() => void) | null = null;
    const onScrollRef = (scrollToBottom: () => void) => {
      exposedScrollToBottom = scrollToBottom;
    };

    render(
      <ConversationView
        client={null}
        sessionId={'session-1' as any}
        sessionModel="loaded"
        onScrollRef={onScrollRef}
      />
    );

    // Escape AFTER the mount landing (which also clears it) so the assertion
    // proves the exposed call — not the landing — did the clearing.
    mockScrollToBottom.mockClear();
    mockState.escapedFromLock = true;
    act(() => exposedScrollToBottom?.());

    expect(mockState.escapedFromLock).toBe(false);
    expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('positions the loaded transcript before the first animation frame', () => {
    const state = makeState({ tasks: [makeTask('task-1', 'latest')] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    render(<ConversationView client={null} sessionId={'session-1' as any} />);
    expect(screen.getByTestId('conversation-scroll-container').scrollTop).toBe(999);
  });

  it('corrects late content and viewport resizes before the observer callback returns', () => {
    const state = makeState({ tasks: [makeTask('task-1', 'latest')] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    render(<ConversationView client={null} sessionId={'session-1' as any} />);
    const scroller = screen.getByTestId('conversation-scroll-container');
    transcriptHeight += 360;
    act(() => {
      for (const callback of resizeCallbacks) callback();
    });
    expect(scroller.scrollTop).toBe(1359);
    viewportHeight -= 80;
    act(() => {
      for (const callback of resizeCallbacks) callback();
    });
    expect(scroller.scrollTop).toBe(1439);
  });

  it('leaves a manually scrolled transcript in place through late content growth', () => {
    const state = makeState({ tasks: [makeTask('task-1', 'latest')] });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    render(<ConversationView client={null} sessionId={'session-1' as any} />);
    const scroller = screen.getByTestId('conversation-scroll-container');
    scroller.scrollTop = 250;
    mockState.escapedFromLock = true;
    mockState.isAtBottom = false;
    transcriptHeight += 360;
    act(() => {
      for (const callback of resizeCallbacks) callback();
    });
    expect(scroller.scrollTop).toBe(250);
  });

  it('collapses older tasks and focuses the new one when the user is at bottom', () => {
    mockState.escapedFromLock = false;
    let tasks = [makeTask('task-1', 'first task')];
    let state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="one-task" />
    );
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');

    tasks = [makeTask('task-1', 'first task'), makeTask('task-2', 'new task')];
    state = makeState({ loading: false, tasks });
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="two-tasks" />
    );

    // At bottom → only the latest task stays expanded.
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'false');
    expect(screen.getByTestId('task-task-2')).toHaveAttribute('data-expanded', 'true');
  });

  it('keeps older tasks expanded when the user has scrolled away', () => {
    let tasks = [makeTask('task-1', 'first task')];
    let state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="one-task" />
    );
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');

    // The user scrolls up after the view has landed — escape the bottom lock
    // only now, so the mount landing (which clears it) doesn't clobber the setup.
    mockState.escapedFromLock = true;

    tasks = [makeTask('task-1', 'first task'), makeTask('task-2', 'new task')];
    state = makeState({ loading: false, tasks });
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="two-tasks" />
    );

    // Scrolled away → new task is expanded but the old one is preserved.
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByTestId('task-task-2')).toHaveAttribute('data-expanded', 'true');
  });

  // Behavior 2 regression: a user who deliberately scrolled up (escaped the
  // bottom lock) must NOT be yanked back when a new task arrives. The expand
  // logic reads the SYNCHRONOUS `state.escapedFromLock`, so even if the
  // returned/async `isAtBottom` were still stale-true, the escaped flag wins:
  // older tasks stay expanded and no auto-scroll fires.
  it('does not collapse expanded tasks or scroll when an escaped user gets a new task', () => {
    // The async/near-bottom value still reads true — exactly the race the
    // synchronous read defends against.
    mockState.isAtBottom = true;

    let tasks = [makeTask('task-1', 'first task'), makeTask('task-2', 'second task')];
    let state = makeState({ loading: false, tasks });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="two-tasks" />
    );

    // Expand an older task to simulate what the user is reading, then clear the
    // mount-time scroll so we only assert on the new-task arrival below.
    fireEvent.click(screen.getByRole('button', { name: 'toggle task-1' }));
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');
    mockScrollToBottom.mockClear();

    // The user scrolls up after landing — escape only now so the mount landing
    // (which clears the escape) doesn't clobber the setup.
    mockState.escapedFromLock = true;

    tasks = [
      makeTask('task-1', 'first task'),
      makeTask('task-2', 'second task'),
      makeTask('task-3', 'new task'),
    ];
    state = makeState({ loading: false, tasks });
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="three-tasks" />
    );

    // Escaped → the new task expands but nothing the user was reading collapses,
    // and there is NO yank back to the bottom.
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByTestId('task-task-3')).toHaveAttribute('data-expanded', 'true');
    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('toggles task expansion on user click without forcing a scroll', () => {
    const tasks = [makeTask('task-1', 'first task'), makeTask('task-2', 'latest task')];
    const state = makeState({ loading: false, tasks, loadedTaskIds: new Set(['task-2']) });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    render(<ConversationView client={null} sessionId={'session-1' as any} sessionModel="loaded" />);

    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'false');
    mockScrollToBottom.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'toggle task-1' }));
    expect(screen.getByTestId('task-task-1')).toHaveAttribute('data-expanded', 'true');
    // Manual expand/collapse must not trigger an auto-scroll.
    expect(mockScrollToBottom).not.toHaveBeenCalled();
  });

  it('renders streaming task messages without throwing', () => {
    const tasks = [makeTask('task-1', 'latest task')];
    const state = makeState({
      loading: false,
      tasks,
      loadedTaskIds: new Set(['task-1']),
      streamingMessages: new Map([['stream-1', makeMessage('task-1')]]),
    });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));

    render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="streaming" />
    );

    expect(screen.getByTestId('task-task-1')).toBeInTheDocument();
  });

  it('shares earlier question cards without changing their array on ordinary message patches', () => {
    const card = {
      ...makeMessage('task-1'),
      type: 'widget_request',
      metadata: { widget: { widget_type: 'questions', status: 'pending' } },
    };
    let state = makeState({
      tasks: [makeTask('task-1', 'question'), makeTask('task-2', 'answer')],
      messagesByTask: new Map([['task-1', [card]]]),
    });
    mockUseSharedReactiveSession.mockImplementation(() => ({ handle: null, state }));
    const { rerender } = render(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="initial" />
    );
    const shared = observeQuestionWidgets.mock.calls.at(-1)![1];
    expect(observeQuestionWidgets).toHaveBeenLastCalledWith('task-2', [card]);
    state = {
      ...state,
      messagesByTask: new Map([
        ['task-1', [card]],
        ['task-2', [makeMessage('task-2')]],
      ]),
    };
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="patched" />
    );
    expect(observeQuestionWidgets.mock.calls.at(-1)![1]).toBe(shared);

    const submitted = {
      ...card,
      metadata: { widget: { widget_type: 'questions', status: 'submitted' } },
    };
    state = { ...state, messagesByTask: new Map([['task-1', [submitted]]]) };
    rerender(
      <ConversationView client={null} sessionId={'session-1' as any} sessionModel="submitted" />
    );
    expect(observeQuestionWidgets).toHaveBeenLastCalledWith('task-2', [submitted]);
    expect(observeQuestionWidgets.mock.calls.at(-1)![1]).not.toBe(shared);
  });
});
