import type { DiscoClient, Session, Task } from '@disco-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppActionsProvider } from '../../contexts/AppActionsContext';
import { SessionPanelContent } from './SessionPanelContent';

vi.mock('../ConversationView', () => ({
  ConversationView: ({
    onReadingHistoryChange,
  }: {
    onReadingHistoryChange: (value: boolean) => void;
  }) => (
    <div data-testid="conversation">
      <button type="button" onClick={() => onReadingHistoryChange(true)}>
        阅读历史
      </button>
      <button type="button" onClick={() => onReadingHistoryChange(false)}>
        已到底部
      </button>
    </div>
  ),
}));

const QUEUED_TASK = {
  task_id: 'task-queued-1',
  session_id: 'session-1',
  status: 'queued',
  full_prompt: '补充：完成当前步骤后检查所有回归测试',
} as Task;

const SESSION = {
  session_id: 'session-1',
  branch_id: 'branch-1',
  agentic_tool: 'codex',
  status: 'running',
} as Session;

function renderQueue({
  onEdit = vi.fn(async () => {}),
  task = QUEUED_TASK,
  tasks = [task],
  session = SESSION,
  scrollToBottom = null as (() => void) | null,
} = {}) {
  const steer = vi.fn(async () => ({ result: { steered: true } }));
  const remove = vi.fn(async () => QUEUED_TASK);
  const patch = vi.fn(async () => ({}));
  const client = {
    service: vi.fn((name: string) => {
      if (name === '/sessions/session-1/tasks/queue-steer') return { create: steer };
      if (name === 'tasks') return { remove };
      return { patch };
    }),
  } as unknown as DiscoClient;

  function Harness() {
    const [queuedTasks, setQueuedTasks] = React.useState<Task[]>(tasks);
    return (
      <AntApp>
        <AppActionsProvider value={{}}>
          <SessionPanelContent
            client={client}
            session={session}
            currentUserId="user-1"
            scrollToBottom={scrollToBottom}
            scrollToTop={null}
            setScrollToBottom={vi.fn()}
            setScrollToTop={vi.fn()}
            queuedTasks={queuedTasks}
            setQueuedTasks={setQueuedTasks}
            onEditQueuedTask={onEdit}
            spawnModalOpen={false}
            setSpawnModalOpen={vi.fn()}
            onSpawnModalConfirm={vi.fn()}
            inputValueRef={{ current: '' }}
            isOpen
            footerSlot={<div data-testid="floating-composer">输入框</div>}
          />
        </AppActionsProvider>
      </AntApp>
    );
  }

  const { unmount } = render(<Harness />);
  return { client, steer, remove, onEdit, patch, unmount };
}

afterEach(() => vi.restoreAllMocks());

describe('SessionPanelContent queued prompt controls', () => {
  it('reserves the overlay height and exposes an icon-only jump button while reading history', () => {
    const scrollToBottom = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.classList.contains('disco-session-overlay') ? 173 : 0;
    });
    const { unmount } = renderQueue({ scrollToBottom });
    const panel = screen.getByTestId('conversation').parentElement!;
    const overlay = screen.getByTestId('floating-composer').closest('.disco-session-overlay');
    expect(overlay).toContainElement(screen.getByRole('button', { name: '排队消息' }));
    expect(panel.style.getPropertyValue('--disco-session-bottom-inset')).toBe('173px');
    expect(screen.queryByRole('button', { name: '回到最新' })).toBeNull();
    fireEvent.click(screen.getByText('阅读历史'));
    const jump = screen.getByRole('button', { name: '回到最新' });
    expect(jump).not.toHaveTextContent('回到最新');
    fireEvent.click(jump);
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('已到底部'));
    expect(screen.queryByRole('button', { name: '回到最新' })).toBeNull();
    unmount();
    expect(panel.style.getPropertyValue('--disco-session-bottom-inset')).toBe('');
  });

  const answerTask = {
    ...QUEUED_TASK,
    task_id: 'answer-task' as never,
    metadata: { system_authored: true, widget_id: 'question-1' as never },
    full_prompt:
      '[Disco] 用户已回答本次问题，请依据以下回答继续原任务。回答只针对对应问题，不是对其他操作的授权。\n' +
      JSON.stringify([{ question: '怎样处理？', selected: ['保留原文件'], answer: '' }]),
  };
  it('does not present an internal question continuation as a queued user message', () => {
    renderQueue({ task: answerTask });
    expect(screen.queryByRole('region', { name: '排队消息' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '改为补充本轮' })).not.toBeInTheDocument();
    expect(answerTask.full_prompt).toContain('不是对其他操作的授权');
  });
  it('counts and manages only ordinary queued messages when answers share the durable queue', async () => {
    const { steer } = renderQueue({ tasks: [answerTask, QUEUED_TASK] });
    expect(screen.getByRole('button', { name: '排队消息' })).toHaveTextContent('排队消息1');
    expect(screen.queryByText(/怎样处理/u)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '改为补充本轮' }));
    await waitFor(() =>
      expect(steer).toHaveBeenCalledExactlyOnceWith({ taskId: QUEUED_TASK.task_id })
    );
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '排队消息' })).not.toBeInTheDocument()
    );
  });
  it.each([
    { ...SESSION, status: 'failed' as const },
    { ...SESSION, status: 'idle' as const, ready_for_prompt: false },
  ])('keeps recovery available when the saved answer is paused ($status)', async (session) => {
    const { patch } = renderQueue({ task: answerTask, session });
    expect(screen.getByText('回答已保存，当前任务已暂停')).toBeVisible();
    expect(screen.queryByRole('region', { name: '排队消息' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续任务' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(SESSION.session_id, { ready_for_prompt: true })
    );
  });
  it('keeps an ordinary pasted protocol message in the queue', () => {
    renderQueue({ task: { ...answerTask, metadata: { source: 'disco' } } });
    expect(screen.getByRole('region', { name: '排队消息' })).toHaveTextContent('[Disco]');
  });
  it('标题不重复消息预览，并始终提供追加、编辑和删除', async () => {
    const onEdit = vi.fn(async () => {});
    renderQueue({ onEdit });

    const header = screen.getByRole('button', { name: '排队消息' });
    expect(header).toHaveTextContent('排队消息1');
    expect(header).not.toHaveTextContent(QUEUED_TASK.full_prompt);
    expect(screen.getByRole('button', { name: '改为补充本轮' })).toBeVisible();
    expect(screen.getByRole('button', { name: '编辑排队消息' })).toBeVisible();
    expect(screen.getByRole('button', { name: '删除排队消息' })).toBeVisible();
    expect(
      screen.getByTestId('floating-composer').closest('.disco-session-floating-dock')
    ).toBeNull();
    expect(
      screen.getByTestId('floating-composer').closest('.disco-session-composer-anchor')
    ).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith(QUEUED_TASK));
  });

  it('追加走后端队列转换接口并从队列移除', async () => {
    const { steer } = renderQueue();

    fireEvent.click(screen.getByRole('button', { name: '改为补充本轮' }));

    await waitFor(() => expect(steer).toHaveBeenCalledWith({ taskId: QUEUED_TASK.task_id }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '排队消息' })).toBeNull());
  });

  it('手机上可以把排队消息改为补充本轮', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('max-width: 600px'),
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(() => false),
        }) as MediaQueryList
    );

    renderQueue();

    expect(screen.getByRole('button', { name: '改为补充本轮' })).toBeVisible();
    expect(screen.getByRole('button', { name: '编辑排队消息' })).toBeVisible();
    expect(screen.getByRole('button', { name: '删除排队消息' })).toBeVisible();
  });
});
