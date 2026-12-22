import type { DiscoClient, EffortLevel, Session } from '@disco-live/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App, ConfigProvider } from 'antd';
import type React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { SimpleSessionFooter } from './SimpleSessionFooter';

const liveCatalog = {
  source: 'dynamic',
  default: 'gpt-6.1-sol',
  models: [
    {
      id: 'gpt-6.1-sol',
      displayName: 'GPT-6.1-Sol',
      supportedReasoningEfforts: ['medium', 'max', 'ultra'],
      defaultReasoningEffort: 'max',
    },
    {
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      supportedReasoningEfforts: ['high', 'max', 'ultra', 'persistent'],
      defaultReasoningEffort: 'max',
    },
    {
      id: 'small',
      displayName: 'Small',
      supportedReasoningEfforts: ['medium', 'high'],
      defaultReasoningEffort: 'medium',
    },
    { id: 'hidden', displayName: 'Hidden', hidden: true },
  ],
};
const makeClient = (find = vi.fn().mockResolvedValue(liveCatalog)) =>
  ({ service: () => ({ find }) }) as unknown as DiscoClient;

const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ConfigProvider>
    <App>
      <LocaleProvider>{children}</LocaleProvider>
    </App>
  </ConfigProvider>
);

const session = {
  session_id: 'session-1',
  branch_id: 'branch-1',
  agentic_tool: 'codex',
  created_by: 'user-1',
  status: 'idle',
} as unknown as Session & { agentic_tool: 'codex' };

const baseProps = {
  session,
  currentUserId: 'user-1',
  client: null,
  toolCaps: {
    reasoningEffortLevels: ['low', 'medium', 'high'] as EffortLevel[],
    defaultReasoningEffort: 'medium' as EffortLevel,
  },
  tokenBreakdown: {
    total: 238_416,
    input: 200_000,
    output: 38_416,
    cacheRead: 0,
    cacheCreation: 0,
    cost: 0,
  },
  effortLevel: 'high' as EffortLevel,
  serviceTier: 'default' as const,
  isRunning: false,
  isStopping: false,
  stopRequestInFlight: false,
  hasInput: true,
  connectionDisabled: false,
  promptInputSlot: <div data-testid="prompt-input" />,
  onModelConfigChange: vi.fn(),
  onAttachFiles: vi.fn(),
  onSendPrompt: vi.fn(),
  onStop: vi.fn(),
};

function mockMobileMediaQuery() {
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
}

afterEach(() => vi.restoreAllMocks());

describe('SimpleSessionFooter', () => {
  const config = { mode: 'alias', model: 'gpt-6.1-sol', effort: 'max' } as const;
  it.each([false, true])(
    'offers three independent inline controls without navigating (mobile %s)',
    async (mobile) => {
      if (mobile) mockMobileMediaQuery();
      const apply = vi.fn();
      const push = vi.spyOn(window.history, 'pushState');
      const find = vi.fn().mockResolvedValue(liveCatalog);
      render(
        <SimpleSessionFooter
          {...baseProps}
          client={makeClient(find)}
          modelConfig={config}
          onModelConfigChange={apply}
        />,
        { wrapper: Wrapper }
      );
      const group = within(screen.getByRole('group', { name: '本次对话设置' }));
      expect(group.getAllByRole('button')).toHaveLength(3);
      expect(group.getByRole('button', { name: '选择模型，GPT-6.1 Sol' })).toHaveTextContent(
        'GPT-6.1 Sol'
      );
      const depth = group.getByRole('button', { name: '思考深度，MAX' });
      expect(depth).toHaveTextContent('MAX');
      expect(screen.getByTestId('session-controls').querySelector('canvas')).toBeNull();
      expect(group.getByRole('button', { name: '响应速度，普通' })).toBeEnabled();
      expect(screen.getByTestId('session-controls')).not.toHaveTextContent('Token');
      fireEvent.click(depth);
      const ultra = await screen.findByRole('button', { name: 'ULTRA' });
      expect(screen.getByRole('button', { name: 'MAX' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('button', { name: '持续' })).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(push).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      fireEvent.click(ultra);
      expect(screen.getByTestId('session-controls').querySelector('canvas')).toBeNull();
      expect(depth).toHaveAccessibleName('思考深度，ULTRA');
      await waitFor(() => expect(depth).toHaveAttribute('aria-expanded', 'false'));
      expect(apply).toHaveBeenCalledExactlyOnceWith({
        ...config,
        effort: 'ultra',
        serviceTier: 'default',
      });
      expect(find).toHaveBeenCalledTimes(1);
    }
  );

  it('restores MAX on save failure and leaves ULTRA when the next model cannot use it', async () => {
    const apply = vi.fn().mockRejectedValueOnce(new Error('更新失败')).mockResolvedValue(undefined);
    const props = { ...baseProps, client: makeClient(), onModelConfigChange: apply };
    const { rerender } = render(<SimpleSessionFooter {...props} modelConfig={config} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(screen.getByTestId('effort-chip'));
    fireEvent.click(await screen.findByRole('button', { name: 'ULTRA' }));
    expect(screen.getByTestId('effort-chip')).toHaveTextContent('ULTRA');
    expect(await screen.findByRole('alert')).toHaveTextContent('更新失败');
    expect(screen.getByTestId('effort-chip')).toHaveTextContent('MAX');
    fireEvent.click(await screen.findByRole('button', { name: 'ULTRA' }));
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '本次对话设置' })).toHaveAttribute(
        'aria-busy',
        'false'
      )
    );
    rerender(<SimpleSessionFooter {...props} modelConfig={{ ...config, effort: 'ultra' }} />);
    expect(screen.getByTestId('effort-chip')).toHaveTextContent('ULTRA');
    fireEvent.click(screen.getByTestId('model-chip'));
    fireEvent.click(await screen.findByRole('button', { name: 'Small' }));
    expect(screen.getByTestId('effort-chip')).not.toHaveTextContent('ULTRA');
  });

  it.each([
    ['GPT-6.3 Astra', 'gpt-6.3-astra', 'max'],
    ['Small', 'small', 'medium'],
  ])('choosing %s keeps compatible depth or uses the new default', async (name, model, effort) => {
    const apply = vi.fn();
    render(
      <SimpleSessionFooter
        {...baseProps}
        client={makeClient()}
        serviceTier="fast"
        modelConfig={config}
        onModelConfigChange={apply}
      />,
      { wrapper: Wrapper }
    );
    fireEvent.click(screen.getByTestId('model-chip'));
    const option = await screen.findByRole('button', { name });
    expect(screen.queryByRole('button', { name: 'Hidden' })).toBeNull();
    expect(screen.queryByRole('button', { name: '快速' })).toBeNull();
    fireEvent.click(option);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith({
        mode: 'alias',
        model,
        effort,
        serviceTier: 'fast',
      })
    );
  });

  it.each([
    ['model', 'GPT-6.3 Astra', 'GPT-6.1 Sol'],
    ['effort', 'ULTRA', 'MAX'],
    ['speed', '快速', '普通'],
  ])(
    'shows the new %s immediately without a loader while saving',
    async (field, next, original) => {
      let finish!: () => void;
      const save = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const apply = vi.fn(() => save);
      const props = {
        ...baseProps,
        modelConfig: config,
        client: makeClient(),
        onModelConfigChange: apply,
      };
      const { rerender } = render(<SimpleSessionFooter {...props} />, { wrapper: Wrapper });
      const group = screen.getByRole('group', { name: '本次对话设置' });
      const chip = screen.getByTestId(`${field}-chip`);
      fireEvent.click(chip);
      fireEvent.click(await screen.findByRole('button', { name: next }));
      expect(chip).toHaveTextContent(next);
      expect(chip).toHaveAttribute('aria-expanded', 'false');
      expect(group).toHaveAttribute('aria-busy', 'true');
      expect(group.querySelector('.anticon-loading')).toBeNull();
      expect(screen.queryByText('正在保存…')).toBeNull();
      fireEvent.click(chip);
      expect(chip).toHaveAttribute('aria-expanded', 'false');
      expect(apply).toHaveBeenCalledTimes(1);
      finish();
      await waitFor(() => expect(group).toHaveAttribute('aria-busy', 'false'));
      expect(chip).toHaveTextContent(next);
      rerender(
        <SimpleSessionFooter
          {...props}
          session={{ ...session, model_config: { ...config, updated_at: '2026-12-14T01:00:00Z' } }}
        />
      );
      expect(chip).toHaveTextContent(original);
    }
  );

  it('requires a new choice for an old persistent conversation and caps Astra at ULTRA', async () => {
    const apply = vi.fn();
    const legacy = { ...config, model: 'gpt-6.3-astra', effort: 'persistent' } as const;
    render(
      <SimpleSessionFooter
        {...baseProps}
        client={makeClient()}
        modelConfig={legacy}
        onModelConfigChange={apply}
      />,
      { wrapper: Wrapper }
    );
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('重新选择思考深度');
    fireEvent.click(screen.getByRole('button', { name: '思考深度，需重选' }));
    const ultra = await screen.findByRole('button', { name: 'ULTRA' });
    expect(screen.queryByRole('button', { name: /持续|persistent/i })).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(ultra);
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      ...legacy,
      serviceTier: 'default',
      effort: 'ultra',
    });
  });

  it('waits for the catalog and leaves a custom pinned model untouched on speed changes', async () => {
    let resolve!: (catalog: typeof liveCatalog) => void;
    const client = makeClient(
      vi.fn(
        () =>
          new Promise<typeof liveCatalog>((r) => {
            resolve = r;
          })
      )
    );
    const apply = vi.fn();
    const pinned = { mode: 'exact', model: 'my-build', effort: 'high' } as const;
    render(
      <SimpleSessionFooter
        {...baseProps}
        client={client}
        modelConfig={pinned}
        onModelConfigChange={apply}
      />,
      { wrapper: Wrapper }
    );
    fireEvent.click(screen.getByTestId('model-chip'));
    await waitFor(() => expect(screen.getByText('正在获取模型列表…')).toBeVisible());
    expect(screen.queryByRole('button', { name: 'GPT-6.3 Astra' })).toBeNull();
    resolve(liveCatalog);
    await screen.findByRole('button', { name: 'Small' });
    const speed = screen.getByTestId('speed-chip');
    speed.focus();
    fireEvent.click(speed);
    await waitFor(() => expect(screen.getByRole('button', { name: '普通' })).toHaveFocus());
    expect(screen.getByTestId('model-chip')).toHaveAttribute('aria-expanded', 'false');
    expect(speed).toHaveAttribute(
      'aria-controls',
      screen.getByRole('group', { name: '响应速度' }).id
    );
    fireEvent.click(await screen.findByRole('button', { name: '快速' }));
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith({ ...pinned, serviceTier: 'fast' })
    );
  });

  it('supports keyboard navigation, Escape and reselecting the same choice without a write', async () => {
    const apply = vi.fn();
    render(<SimpleSessionFooter {...baseProps} onModelConfigChange={apply} />, {
      wrapper: Wrapper,
    });
    const speed = screen.getByTestId('speed-chip');
    speed.focus();
    fireEvent.click(speed);
    const standard = await screen.findByRole('button', { name: '普通' });
    await waitFor(() => expect(standard).toHaveFocus());
    fireEvent.keyDown(standard, { key: 'ArrowDown' });
    const fast = screen.getByRole('button', { name: '快速' });
    expect(fast).toHaveFocus();
    fireEvent.keyDown(fast, { key: 'Escape' });
    await waitFor(() => expect(speed).toHaveAttribute('aria-expanded', 'false'));
    expect(speed).toHaveFocus();
    fireEvent.click(speed);
    fireEvent.click(await screen.findByRole('button', { name: '普通' }));
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps the original speed and allows retry if saving failed', async () => {
    const apply = vi.fn().mockRejectedValueOnce(new Error('更新失败')).mockResolvedValue(undefined);
    render(<SimpleSessionFooter {...baseProps} onModelConfigChange={apply} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(screen.getByTestId('speed-chip'));
    const fast = await screen.findByRole('button', { name: '快速' });
    fireEvent.click(fast);
    expect(await screen.findByRole('alert')).toHaveTextContent('更新失败');
    expect(screen.getByTestId('speed-chip')).toHaveTextContent('普通');
    fireEvent.click(await screen.findByRole('button', { name: '快速' }));
    await waitFor(() =>
      expect(screen.getByTestId('speed-chip')).toHaveAttribute('aria-expanded', 'false')
    );
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite a session changed while the menu was open', async () => {
    const apply = vi.fn();
    const props = { ...baseProps, onModelConfigChange: apply };
    const { rerender } = render(<SimpleSessionFooter {...props} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('speed-chip'));
    await screen.findByRole('button', { name: '快速' });
    rerender(<SimpleSessionFooter {...props} modelConfig={config} />);
    await waitFor(() => expect(screen.getByText(/已在别处更改/)).toBeVisible());
    expect(screen.queryByRole('button', { name: '快速' })).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps options read-only when managed or offline (managed %s)',
    async (managed) => {
      mockMobileMediaQuery();
      const apply = vi.fn();
      render(
        <SimpleSessionFooter
          {...baseProps}
          onModelConfigChange={apply}
          connectionDisabled={!managed}
          session={managed ? { ...session, agentic_tool_preset_id: 'preset1' as never } : session}
        />,
        { wrapper: Wrapper }
      );
      fireEvent.click(screen.getByTestId('model-chip'));
      await waitFor(() =>
        expect(screen.getByText(managed ? /由预设管理.*只读/ : /连接已断开/)).toBeVisible()
      );
      const menu = within(screen.getByRole('group', { name: '选择模型' }));
      expect(menu.queryByRole('button')).toBeNull();
      expect(apply).not.toHaveBeenCalled();
    }
  );

  it('uses a single action slot for stop and follow-up on mobile', () => {
    mockMobileMediaQuery();
    const onSendPrompt = vi.fn();
    const onStop = vi.fn();
    const props = { ...baseProps, isRunning: true, onSendPrompt, onStop };
    const { rerender } = render(<SimpleSessionFooter {...props} hasInput={false} />, {
      wrapper: Wrapper,
    });
    const stop = screen.getByRole('button', { name: '停止' });
    expect(stop.querySelector('.disco-composer-stop')).not.toBeNull();
    expect(screen.queryByText(/排队|队列|补充/)).toBeNull();
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    rerender(<SimpleSessionFooter {...props} hasInput />);
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '补充本轮' }));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    rerender(<SimpleSessionFooter {...props} isStopping />);
    expect(screen.getByRole('button', { name: '重试停止' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '补充本轮' })).toBeNull();
  });
  it('never enqueues a draft on providers without in-turn updates', () => {
    render(
      <SimpleSessionFooter
        {...baseProps}
        isRunning
        session={{ ...session, agentic_tool: 'claude-code' }}
      />,
      { wrapper: Wrapper }
    );
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /发送|排队|补充/ })).toBeNull();
  });
  it('上传期间保留发送按钮，并明确提示会等待附件就绪', () => {
    const { container } = render(
      <SimpleSessionFooter
        {...baseProps}
        composerAttachmentUploading
        composerAttachmentUploadProgress={42}
      />,
      { wrapper: Wrapper }
    );

    const send = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(send).not.toBeNull();
    expect(send).toBeEnabled();
    expect(send?.querySelector('.anticon-send')).toBeInTheDocument();
  });
});
