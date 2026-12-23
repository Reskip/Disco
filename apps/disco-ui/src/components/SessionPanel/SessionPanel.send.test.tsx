import type { DiscoClient, Session } from '@disco-live/client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import type React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppActionsProvider } from '../../contexts/AppActionsContext';
import { ConnectionProvider } from '../../contexts/ConnectionContext';
import { discoStore } from '../../store/discoStore';
import type { UploadFilesToSessionResult } from '../FileUpload/upload';
import { clearComposerAttachmentDrafts } from './composerAttachmentStore';
import SessionPanel from './SessionPanel';

const uploadMockState = vi.hoisted(() => ({
  uploadFilesToSession: vi.fn(),
}));
const reactiveMockState = vi.hoisted(() => ({
  state: { tasks: [] as any[], messagesByTask: new Map<string, any[]>() },
}));

vi.mock('../FileUpload/upload', () => ({
  uploadFilesToSession: uploadMockState.uploadFilesToSession,
}));

vi.mock('./SessionPanelContent', () => ({
  SessionPanelContent: ({
    pendingComposerSubmission,
    footerSlot,
  }: {
    pendingComposerSubmission?: any;
    footerSlot?: React.ReactNode;
  }) => (
    <>
      {pendingComposerSubmission ? (
        <div data-testid="pending-composer-submission">
          <span>{pendingComposerSubmission.text}</span>
          <span>
            {pendingComposerSubmission.activity === 'attachments' ? '准备附件' : '发送中'}
          </span>
          {pendingComposerSubmission.attachments.map((attachment: any) => (
            <img key={attachment.id} src={attachment.previewUrl} alt={attachment.file.name} />
          ))}
        </div>
      ) : null}
      {footerSlot}
    </>
  ),
}));

vi.mock('../../hooks/useSharedReactiveSession', () => ({
  useSharedReactiveSession: (
    _client: unknown,
    _sid: unknown,
    options: {
      reactiveOptions: { taskHydration: string; messageView?: string };
    }
  ) => ({
    handle: null,
    state:
      options.reactiveOptions.taskHydration === 'eager' &&
      options.reactiveOptions.messageView === 'conversation'
        ? reactiveMockState.state
        : { ...reactiveMockState.state, messagesByTask: new Map() },
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    session_id: 'session-1',
    branch_id: 'branch-1',
    agentic_tool: 'codex',
    status: 'completed',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  } as Session;
}

function makeClient(): DiscoClient {
  const taskEvents = {
    on: vi.fn(),
    off: vi.fn(),
  };
  return {
    service: vi.fn((name: string) => {
      if (name === 'tasks') return taskEvents;
      return { find: vi.fn().mockResolvedValue({ data: [] }) };
    }),
  } as unknown as DiscoClient;
}

function renderSessionPanel({
  onSendPrompt = vi.fn(),
  onFork = vi.fn(),
  onBtwFork = vi.fn(),
  session = makeSession(),
  onUpdateSession = vi.fn(),
  connected = true,
  starting = false,
}: {
  onSendPrompt?: (
    sessionId: string,
    prompt: string,
    permissionMode?: string,
    options?: { steer?: boolean }
  ) => boolean | undefined | Promise<boolean | undefined>;
  onFork?: (sessionId: string, prompt: string) => Promise<void>;
  onBtwFork?: (sessionId: string, prompt: string) => Promise<void>;
  session?: Session;
  onUpdateSession?: (id: string, updates: Partial<Session>) => Promise<void>;
  connected?: boolean;
  starting?: boolean;
} = {}) {
  const renderTree = (nextSession: Session) => (
    <App>
      <ConnectionProvider
        value={{
          connected,
          connecting: false,
          outOfSync: false,
          capturedSha: null,
          currentSha: null,
        }}
      >
        <AppActionsProvider value={{ onSendPrompt, onFork, onBtwFork, onUpdateSession }}>
          <SessionPanel
            starting={starting && nextSession === session}
            client={starting && nextSession === session ? null : makeClient()}
            session={nextSession}
            open
            onClose={vi.fn()}
          />
        </AppActionsProvider>
      </ConnectionProvider>
    </App>
  );
  const renderResult = render(renderTree(session));
  return {
    onSendPrompt,
    onFork,
    onBtwFork,
    rerenderSession: (nextSession: Session) => renderResult.rerender(renderTree(nextSession)),
    ...renderResult,
  };
}

describe('SessionPanel composer send', () => {
  afterEach(() => act(() => clearComposerAttachmentDrafts()));
  beforeEach(() => {
    clearComposerAttachmentDrafts();
    discoStore.getState().reset();
    uploadMockState.uploadFilesToSession.mockReset();
    reactiveMockState.state = { tasks: [], messagesByTask: new Map() };
    uploadMockState.uploadFilesToSession.mockImplementation(
      async ({ files }: { files: File[] }) => ({
        success: true,
        files: files.map((file, index) => ({
          filename: file.name,
          ref: `upl_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          size: file.size,
          mimeType: file.type,
          createdAt: new Date().toISOString(),
          expiresAt: null,
        })),
      })
    );
    localStorage.clear();
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:preview'),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: vi.fn(),
      configurable: true,
    });
  });

  it('重开控件会话后，从聊天内容取到最新方案，普通回复带上所见方案的标识', async () => {
    reactiveMockState.state.messagesByTask.set('first', [
      {
        type: 'assistant',
        role: 'assistant',
        session_id: 'session-1',
        message_id: 'plan-1',
        index: 5,
        metadata: { widget_plan: { name: '阅读' } },
      },
    ]);
    const onSendPrompt = vi.fn().mockResolvedValue(true);
    renderSessionPanel({
      onSendPrompt,
      session: makeSession({ custom_context: { homeWidgetId: 'w-test' } }),
    });
    const input = screen.getByPlaceholderText('随心输入');
    fireEvent.change(input, { target: { value: 'OK' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSendPrompt).toHaveBeenCalled());
    expect(onSendPrompt.mock.calls[0][3]).toEqual({ widgetPlanId: 'plan-1' });
  });

  it('新控件等待创建时即可输入，原地绑定同一账号和控件，禁止提前发送', () => {
    const binding = { created_by: 'owner', custom_context: { homeWidgetId: 'w-test' } };
    const { rerenderSession, onSendPrompt } = renderSessionPanel({
      starting: true,
      session: makeSession(binding),
    });
    const input = screen.getByPlaceholderText('随心输入');
    input.focus();
    fireEvent.change(input, { target: { value: '按周一开始' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByLabelText('发送', { selector: 'button' })).toBeDisabled();
    expect(onSendPrompt).not.toHaveBeenCalled();
    rerenderSession(makeSession({ ...binding, session_id: 'real' as Session['session_id'] }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue('按周一开始');
    expect(localStorage.getItem('disco-draft-session-1')).toBeNull();
    expect(localStorage.getItem('disco-draft-real')).toBe('按周一开始');
    expect(screen.getByLabelText('发送', { selector: 'button' })).toBeEnabled();
  });

  it.each([
    ['other', 'w-test'],
    ['owner', 'w-other'],
  ])('创建途中切换账号或会话不转移文字 %s %s', (owner, widget) => {
    const { rerenderSession } = renderSessionPanel({
      starting: true,
      session: makeSession({ created_by: 'owner', custom_context: { homeWidgetId: 'w-test' } }),
    });
    fireEvent.change(screen.getByPlaceholderText('随心输入'), { target: { value: '不应转移' } });
    rerenderSession(
      makeSession({
        session_id: 'other' as Session['session_id'],
        created_by: owner,
        custom_context: { homeWidgetId: widget },
      })
    );
    expect(screen.getByPlaceholderText('随心输入')).toHaveValue('');
    expect(localStorage.getItem('disco-draft-session-1')).toBeNull();
    expect(localStorage.getItem('disco-draft-other')).toBeNull();
  });

  it('连续两次发送都补充给原任务，发送后恢复方形停止键', async () => {
    const onSendPrompt = vi.fn().mockResolvedValue(true);
    renderSessionPanel({ onSendPrompt, session: makeSession({ status: 'running' }) });
    const textarea = screen.getByPlaceholderText('随心输入');
    expect(screen.queryByText(/排队|按队列/)).toBeNull();
    for (const [i, text] of ['先运行测试', '同时检查移动端'].entries()) {
      fireEvent.change(textarea, { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: '补充本轮' }));
      await waitFor(() =>
        expect(onSendPrompt).toHaveBeenNthCalledWith(i + 1, 'session-1', text, expect.any(String), {
          steer: true,
        })
      );
      await waitFor(() => expect(screen.getByRole('button', { name: '停止' })).toBeEnabled());
    }
    expect(onSendPrompt).toHaveBeenCalledTimes(2);
  });

  it('uses one atomic patch scoped to the current session and preserves other options', async () => {
    const onUpdateSession = vi.fn().mockResolvedValue(undefined);
    renderSessionPanel({
      onUpdateSession,
      session: makeSession({
        model_config: {
          mode: 'alias',
          model: 'gpt-6.3-astra',
          effort: 'max',
          serviceTier: 'default',
          updated_at: 'now',
        },
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: '响应速度，普通' }));
    expect(onUpdateSession).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '快速' }, { timeout: 3000 }));
    await waitFor(() =>
      expect(onUpdateSession).toHaveBeenCalledExactlyOnceWith('session-1', {
        model_config: expect.objectContaining({
          model: 'gpt-6.3-astra',
          effort: 'max',
          serviceTier: 'fast',
        }),
      })
    );
  });

  it('keeps the draft and holds back Enter and send until the new setting is saved', async () => {
    const saved = deferred<void>();
    const onSendPrompt = vi.fn();
    renderSessionPanel({ onSendPrompt, onUpdateSession: () => saved.promise });
    const input = screen.getByPlaceholderText('随心输入');
    fireEvent.change(input, { target: { value: '新配置' } });
    fireEvent.click(screen.getByTestId('speed-chip'));
    fireEvent.click(await screen.findByRole('button', { name: '快速' }, { timeout: 3000 }));
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSendPrompt).not.toHaveBeenCalled();
    await act(async () => saved.resolve());
    expect(input).toHaveValue('新配置');
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  });

  it('steers directly with Enter, ignores IME, repeats and Shift, and protects later edits', async () => {
    const admission = deferred<boolean>();
    const onSendPrompt = vi.fn(() => admission.promise);
    renderSessionPanel({ onSendPrompt, session: makeSession({ status: 'running' }) });
    const field = screen.getByPlaceholderText('随心输入');
    fireEvent.change(field, { target: { value: '本轮约束' } });
    for (const props of [
      { shiftKey: true },
      { repeat: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      fireEvent.keyDown(field, { key: 'Enter', ...props });
    }
    expect(onSendPrompt).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() =>
      expect(onSendPrompt).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        '本轮约束',
        expect.any(String),
        { steer: true }
      )
    );
    expect(localStorage.getItem('disco-draft-session-1')).toBe('本轮约束');
    fireEvent.change(field, { target: { value: '新草稿' } });
    await act(async () => admission.resolve(true));
    expect(field).toHaveValue('新草稿');
    expect(screen.getByRole('button', { name: '补充本轮' })).toBeEnabled();
  });

  it('keeps the draft while disconnected', async () => {
    const { onSendPrompt, unmount } = renderSessionPanel({ connected: false });
    const field = screen.getByPlaceholderText('随心输入');
    fireEvent.change(field, { target: { value: '离线草稿' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(document.querySelector('button[aria-label="发送"]')).toBeDisabled();
    unmount();
    expect(onSendPrompt).not.toHaveBeenCalled();
    expect(localStorage.getItem('disco-draft-session-1')).toBe('离线草稿');
  });

  it('keeps mobile Enter for newlines and supports direct steering', async () => {
    const media = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query.includes('max-width: 600px'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        }) as unknown as MediaQueryList
    );
    try {
      const { onSendPrompt } = renderSessionPanel({ session: makeSession({ status: 'running' }) });
      const field = screen.getByPlaceholderText('随心输入');
      fireEvent.change(field, { target: { value: '手机补充' } });
      expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
      expect(onSendPrompt).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '补充本轮' }));
      await waitFor(() =>
        expect(onSendPrompt).toHaveBeenCalledExactlyOnceWith(
          'session-1',
          '手机补充',
          expect.any(String),
          { steer: true }
        )
      );
    } finally {
      media.mockRestore();
    }
  });

  it('accepts send during upload, freezes that message, and preserves later draft text', async () => {
    const upload = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession.mockReturnValue(upload.promise);
    const onSendPrompt = vi.fn();
    const { container } = renderSessionPanel({ onSendPrompt });

    const dropZone = screen.getByLabelText('当前对话文件拖放区域');
    const sendStartFile = new File(['image'], 'chart.png', { type: 'image/png' });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [sendStartFile],
      },
    });

    const textarea = screen.getByPlaceholderText(/随心输入/i);
    fireEvent.change(textarea, { target: { value: 'Compare this chart' } });

    await waitFor(() => expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1));
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ destination: expect.anything() })
    );
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledWith(
      expect.objectContaining({ files: [sendStartFile], notifyAgent: false })
    );

    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);
    expect(sendButton).not.toBeDisabled();
    fireEvent.click(sendButton as HTMLButtonElement);

    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(screen.getByText('Compare this chart')).toBeInTheDocument();
    expect(screen.getByText('准备附件')).toBeInTheDocument();
    expect(screen.getByAltText('chart.png')).toBeInTheDocument();
    expect(onSendPrompt).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: 'This belongs to the next message' } });

    upload.resolve({
      success: true,
      files: [
        {
          filename: 'chart.png',
          ref: 'upl_00000000-0000-4000-8000-000000000001',
          size: 5,
          mimeType: 'image/png',
        },
      ],
    });

    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    expect(onSendPrompt).toHaveBeenCalledWith(
      'session-1',
      'Attached files:\n- [chart.png](https://disco.live/_uploads/upl_00000000-0000-4000-8000-000000000001) (image/png, 5 B)\n\nCompare this chart',
      expect.any(String)
    );
    expect(textarea).toHaveValue('This belongs to the next message');
  });

  it('keeps an old preupload and restores its attachment without mixing the new composer', async () => {
    const upload = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession.mockReturnValue(upload.promise);
    const onSendPrompt = vi.fn();
    const { rerenderSession } = renderSessionPanel({ onSendPrompt });

    const dropZone = screen.getByLabelText('当前对话文件拖放区域');
    const sendStartFile = new File(['old image'], 'old-session-chart.png', {
      type: 'image/png',
    });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [sendStartFile],
      },
    });

    const textarea = screen.getByPlaceholderText(/随心输入/i);
    fireEvent.change(textarea, { target: { value: 'Old session prompt snapshot' } });

    await waitFor(() => expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1));
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', files: [sendStartFile] })
    );

    rerenderSession(makeSession({ session_id: 'session-2' }));
    expect(uploadMockState.uploadFilesToSession.mock.calls[0][0].signal.aborted).toBe(false);
    await waitFor(() => expect(textarea).toHaveValue(''));
    fireEvent.change(textarea, { target: { value: 'New session prompt must stay local' } });

    upload.resolve({
      success: true,
      files: [
        {
          filename: 'old-session-chart.png',
          ref: 'upl_00000000-0000-4000-8000-000000000002',
          size: 9,
          mimeType: 'image/png',
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onSendPrompt).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('New session prompt must stay local');
    expect(screen.queryByLabelText('预览 old-session-chart.png')).not.toBeInTheDocument();
    rerenderSession(makeSession());
    await waitFor(() =>
      expect(screen.getByLabelText('预览 old-session-chart.png')).toBeInTheDocument()
    );
    expect(textarea).toHaveValue('Old session prompt snapshot');
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1);
  });

  it('shows an immediate local message and waits for upload before starting the agent', async () => {
    const upload = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession.mockReturnValue(upload.promise);
    const onSendPrompt = vi.fn();
    const { container } = renderSessionPanel({ onSendPrompt });

    const dropZone = screen.getByLabelText('当前对话文件拖放区域');
    const file = new File(['rapid image'], 'rapid-chart.png', { type: 'image/png' });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [file],
      },
    });

    const textarea = screen.getByPlaceholderText(/随心输入/i);
    fireEvent.change(textarea, { target: { value: 'Summarize this rapid chart' } });

    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);

    fireEvent.click(sendButton as HTMLButtonElement);

    await waitFor(() => expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1));
    expect(sendButton).toBeDisabled();
    expect(onSendPrompt).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('');
    expect(screen.getByText('Summarize this rapid chart')).toBeInTheDocument();
    expect(screen.getByAltText('rapid-chart.png')).toBeInTheDocument();
    expect(screen.getByText('准备附件')).toBeInTheDocument();

    upload.resolve({
      success: true,
      files: [
        {
          filename: 'rapid-chart.png',
          ref: 'upl_00000000-0000-4000-8000-000000000003',
          size: 11,
          mimeType: 'image/png',
        },
      ],
    });

    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    expect(onSendPrompt).toHaveBeenCalledWith(
      'session-1',
      'Attached files:\n- [rapid-chart.png](https://disco.live/_uploads/upl_00000000-0000-4000-8000-000000000003) (image/png, 11 B)\n\nSummarize this rapid chart',
      expect.any(String)
    );
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ destination: expect.anything() })
    );
    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledWith(
      expect.objectContaining({ files: [file], notifyAgent: false })
    );
    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(screen.queryByLabelText('预览 rapid-chart.png')).not.toBeInTheDocument();
  });

  it('finishes sends in their original conversations without clearing another pending send', async () => {
    const first = deferred<UploadFilesToSessionResult>();
    const second = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onSendPrompt = vi.fn().mockResolvedValue(true);
    const { container, rerenderSession } = renderSessionPanel({ onSendPrompt });
    const startSend = (name: string, text: string) => {
      fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
        dataTransfer: { types: ['Files'], files: [new File(['x'], name)] },
      });
      fireEvent.change(screen.getByPlaceholderText(/随心输入/i), { target: { value: text } });
      fireEvent.click(container.querySelector('button.ant-btn-primary') as HTMLButtonElement);
    };
    const uploaded = (filename: string): UploadFilesToSessionResult => ({
      success: true,
      files: [
        {
          filename,
          ref: `upl_${filename}`,
          size: 1,
          mimeType: 'text/plain',
          createdAt: new Date().toISOString(),
          expiresAt: null,
        },
      ],
    });
    startSend('first.txt', '原会话的请求');
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), {
      target: { value: '原会话的新草稿' },
    });
    rerenderSession(makeSession({ session_id: 'session-2' }));
    startSend('second.txt', '新会话的请求');
    expect(screen.getByTestId('pending-composer-submission')).toHaveTextContent('新会话的请求');
    await act(async () => first.resolve(uploaded('first.txt')));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    expect(onSendPrompt.mock.calls[0][0]).toBe('session-1');
    expect(onSendPrompt.mock.calls[0][1]).toContain('原会话的请求');
    expect(screen.getByTestId('pending-composer-submission')).toHaveTextContent('新会话的请求');
    await act(async () => second.resolve(uploaded('second.txt')));
    expect(onSendPrompt).toHaveBeenCalledTimes(2);
    expect(onSendPrompt.mock.calls[1][0]).toBe('session-2');
    rerenderSession(makeSession());
    expect(screen.queryByLabelText('预览 first.txt')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/随心输入/i)).toHaveValue('原会话的新草稿');
  });

  it('continues a send after unmount and prevents a duplicate send after remount', async () => {
    const upload = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession.mockReturnValue(upload.promise);
    const onSendPrompt = vi.fn().mockResolvedValue(true);
    const first = renderSessionPanel({ onSendPrompt });
    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: { types: ['Files'], files: [new File(['x'], 'background.txt')] },
    });
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), { target: { value: '后台发送' } });
    fireEvent.click(first.container.querySelector('button.ant-btn-primary') as HTMLButtonElement);
    first.unmount();
    const second = renderSessionPanel({ onSendPrompt });
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), { target: { value: '保留新草稿' } });
    fireEvent.click(second.container.querySelector('button.ant-btn-primary') as HTMLButtonElement);
    expect(onSendPrompt).not.toHaveBeenCalled();
    await act(async () =>
      upload.resolve({
        success: true,
        files: [
          {
            filename: 'background.txt',
            ref: 'upl_background',
            size: 1,
            mimeType: 'text/plain',
            createdAt: new Date().toISOString(),
            expiresAt: null,
          },
        ],
      })
    );
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    expect(onSendPrompt.mock.calls[0][1]).toContain('后台发送');
    expect(onSendPrompt.mock.calls[0][1]).not.toContain('保留新草稿');
    expect(screen.queryByLabelText('预览 background.txt')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/随心输入/i)).toHaveValue('保留新草稿');
  });

  it('keeps the new conversation draft when switching during prompt admission', async () => {
    const admission = deferred<boolean>();
    const onSendPrompt = vi.fn().mockReturnValue(admission.promise);
    const { container, rerenderSession } = renderSessionPanel({ onSendPrompt });
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), { target: { value: '旧请求' } });
    fireEvent.click(container.querySelector('button.ant-btn-primary') as HTMLButtonElement);
    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    rerenderSession(makeSession({ session_id: 'session-2' }));
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), { target: { value: '保留新会话' } });
    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: { types: ['Files'], files: [new File(['x'], 'keep.txt')] },
    });
    await waitFor(() => expect(screen.getByLabelText('预览 keep.txt')).toBeInTheDocument());
    await act(async () => admission.resolve(true));
    expect(screen.getByPlaceholderText(/随心输入/i)).toHaveValue('保留新会话');
    expect(screen.getByLabelText('预览 keep.txt')).toBeInTheDocument();
  });

  it('removes the optimistic attachment state as soon as the admitted task is visible', async () => {
    uploadMockState.uploadFilesToSession.mockResolvedValue({
      success: true,
      files: [
        {
          filename: 'single-state.png',
          ref: 'upl_00000000-0000-4000-8000-000000000006',
          size: 5,
          mimeType: 'image/png',
        },
      ],
    });
    const onSendPrompt = vi.fn().mockImplementation(async () => {
      reactiveMockState.state = {
        tasks: [{ task_id: 'task-visible', status: 'running', metadata: {} }],
        messagesByTask: new Map(),
      };
      return { taskId: 'task-visible', messageId: 'message-later' };
    });
    const { container } = renderSessionPanel({ onSendPrompt });

    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['image'], 'single-state.png', { type: 'image/png' })],
      },
    });
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), {
      target: { value: '只显示一次这条消息' },
    });
    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);
    await waitFor(() => expect(sendButton).not.toBeDisabled());
    fireEvent.click(sendButton as HTMLButtonElement);

    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId('pending-composer-submission')).not.toBeInTheDocument()
    );
  });

  it('removes the attachment spinner when realtime wins the prompt-response race', async () => {
    uploadMockState.uploadFilesToSession.mockResolvedValue({
      success: true,
      files: [
        {
          filename: 'race.png',
          ref: 'upl_00000000-0000-4000-8000-000000000007',
          size: 5,
          mimeType: 'image/png',
        },
      ],
    });
    const response = deferred<any>();
    const onSendPrompt = vi.fn().mockReturnValue(response.promise);
    const session = makeSession();
    const { container, rerenderSession } = renderSessionPanel({ onSendPrompt, session });

    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['image'], 'race.png', { type: 'image/png' })],
      },
    });
    fireEvent.change(screen.getByPlaceholderText(/随心输入/i), {
      target: { value: '不应出现双重转圈' },
    });
    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);
    await waitFor(() => expect(sendButton).not.toBeDisabled());
    fireEvent.click(sendButton as HTMLButtonElement);

    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('pending-composer-submission')).toBeInTheDocument();

    reactiveMockState.state = {
      tasks: [{ task_id: 'task-from-realtime', status: 'running', metadata: {} }],
      messagesByTask: new Map(),
    };
    rerenderSession(session);

    await waitFor(() =>
      expect(screen.queryByTestId('pending-composer-submission')).not.toBeInTheDocument()
    );
    response.resolve({ taskId: 'task-from-realtime', messageId: 'message-from-http' });
  });

  it('keeps send available while upload is active but still locks attachment mutation', async () => {
    localStorage.setItem('disco-footer-prefs', JSON.stringify({ pinnedItems: ['upload'] }));
    const upload = deferred<UploadFilesToSessionResult>();
    uploadMockState.uploadFilesToSession.mockReturnValue(upload.promise);
    const onSendPrompt = vi.fn();
    const { container } = renderSessionPanel({ onSendPrompt });

    const dropZone = screen.getByLabelText('当前对话文件拖放区域');
    const file = new File(['chart'], 'uploading-chart.png', { type: 'image/png' });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [file],
      },
    });

    const textarea = screen.getByPlaceholderText(/随心输入/i);
    fireEvent.change(textarea, { target: { value: 'Summarize this while upload locks actions' } });

    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);

    await waitFor(() => expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(sendButton).not.toBeDisabled();
      expect(screen.getByTestId('upload-bar-btn')).toBeDisabled();
    });

    upload.resolve({
      success: true,
      files: [
        {
          filename: 'uploading-chart.png',
          ref: 'upl_00000000-0000-4000-8000-000000000004',
          size: 5,
          mimeType: 'image/png',
        },
      ],
    });

    await waitFor(() => expect(sendButton).not.toBeDisabled());
    fireEvent.click(sendButton as HTMLButtonElement);
    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
  });

  it('preserves prompt and uploaded attachments when prompt submission fails after upload', async () => {
    uploadMockState.uploadFilesToSession.mockResolvedValue({
      success: true,
      files: [
        {
          filename: 'preserve-chart.png',
          ref: 'upl_00000000-0000-4000-8000-000000000005',
          size: 12,
          mimeType: 'image/png',
        },
      ],
    });
    const onSendPrompt = vi.fn().mockResolvedValue(false);
    const { container } = renderSessionPanel({ onSendPrompt });

    const dropZone = screen.getByLabelText('当前对话文件拖放区域');
    const file = new File(['preserve image'], 'preserve-chart.png', { type: 'image/png' });
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [file],
      },
    });

    const textarea = screen.getByPlaceholderText(/随心输入/i);
    fireEvent.change(textarea, { target: { value: 'Keep this prompt if submit fails' } });

    const sendButton = container.querySelector('button.ant-btn-primary');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);
    await waitFor(() => expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sendButton).not.toBeDisabled());
    fireEvent.click(sendButton as HTMLButtonElement);

    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledTimes(1));
    expect(onSendPrompt).toHaveBeenCalledWith(
      'session-1',
      'Attached files:\n- [preserve-chart.png](https://disco.live/_uploads/upl_00000000-0000-4000-8000-000000000005) (image/png, 12 B)\n\nKeep this prompt if submit fails',
      expect.any(String)
    );
    expect(textarea).toHaveValue('Keep this prompt if submit fails');
    expect(screen.getByLabelText('预览 preserve-chart.png')).toBeInTheDocument();
  });

  it('does not expose fork, spawn, or side-question controls', () => {
    const onFork = vi.fn().mockResolvedValue(undefined);
    const onBtwFork = vi.fn().mockResolvedValue(undefined);
    renderSessionPanel({ onFork, onBtwFork });

    expect(screen.queryByLabelText('Fork session')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Spawn subsession')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Ask side question via BTW fork')).not.toBeInTheDocument();
    expect(onFork).not.toHaveBeenCalled();
    expect(onBtwFork).not.toHaveBeenCalled();
  });

  it('accepts arbitrary file types before upload/send', async () => {
    const onSendPrompt = vi.fn();
    renderSessionPanel({ onSendPrompt });

    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['<script>'], 'unsafe.html', { type: 'text/html' })],
      },
    });

    await waitFor(() => expect(screen.getByLabelText('预览 unsafe.html')).toBeInTheDocument());

    expect(uploadMockState.uploadFilesToSession).toHaveBeenCalledTimes(1);
    expect(onSendPrompt).not.toHaveBeenCalled();
    expect(screen.queryByText(/不支持的文件类型/)).not.toBeInTheDocument();
  });

  it('shows a visible cap error and rejects an incoming batch over 10 files', async () => {
    const onSendPrompt = vi.fn();
    renderSessionPanel({ onSendPrompt });

    const files = Array.from(
      { length: 11 },
      (_, index) =>
        new File(['x'], `pending-${String(index).padStart(2, '0')}.txt`, { type: 'text/plain' })
    );
    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: {
        types: ['Files'],
        files,
      },
    });

    await waitFor(() => {
      expect(
        screen.getAllByText(/pending-00.txt: 最多可添加 10 个待上传文件（另有 10 个）/).length
      ).toBeGreaterThan(0);
    });

    expect(screen.queryByLabelText('预览 pending-00.txt')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('预览 pending-09.txt')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('预览 pending-10.txt')).not.toBeInTheDocument();
    expect(uploadMockState.uploadFilesToSession).not.toHaveBeenCalled();
    expect(onSendPrompt).not.toHaveBeenCalled();
  });

  it('prioritizes the visible cap error for mixed invalid and over-cap batches', async () => {
    const onSendPrompt = vi.fn();
    renderSessionPanel({ onSendPrompt });

    const files = [
      new File(['<svg />'], 'bad.svg', { type: 'image/svg+xml' }),
      ...Array.from(
        { length: 11 },
        (_, index) =>
          new File(['x'], `pending-${String(index).padStart(2, '0')}.txt`, {
            type: 'text/plain',
          })
      ),
    ];
    fireEvent.drop(screen.getByLabelText('当前对话文件拖放区域'), {
      dataTransfer: {
        types: ['Files'],
        files,
      },
    });

    await waitFor(() => {
      expect(
        screen.getAllByText(/bad.svg: 最多可添加 10 个待上传文件（另有 11 个）/).length
      ).toBeGreaterThan(0);
    });

    expect(screen.queryByText(/bad.svg: 不支持的文件类型/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('预览 pending-00.txt')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('预览 pending-10.txt')).not.toBeInTheDocument();
    expect(uploadMockState.uploadFilesToSession).not.toHaveBeenCalled();
    expect(onSendPrompt).not.toHaveBeenCalled();
  });
});
