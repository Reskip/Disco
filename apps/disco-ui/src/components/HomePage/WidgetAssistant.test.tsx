import type { HomeWidgetStudio } from '@disco/core/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blankCard, request, workspace } from './homeLayout';
import { ChatRebuildNotice, WidgetPlanSummary } from './WidgetAssistant';
import { WidgetStudioPane } from './WidgetStudioPane';

vi.mock('./homeLayout', async (load) => ({
  ...(await load<typeof import('./homeLayout')>()),
  request: vi.fn(),
}));
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const plan = {
  key: 'sync',
  name: '同步步数',
  cron: '0 9 * * *',
  request: { url: 'https://example.org/steps', method: 'GET' as const },
};
function open(options: { secret?: boolean; previous?: boolean } = {}) {
  const card = {
    ...blankCard([]),
    name: '最近记录',
    render: 'return {value:42}',
    plans: options.secret ? [plan] : [],
    view: { value: 42 },
  };
  const current: HomeWidgetStudio = {
    id: card.id,
    revision: 'a'.repeat(64),
    widget: card,
    box: { width: 546, height: 240 },
    previous: options.previous ? 'b'.repeat(64) : undefined,
    authorize: options.secret ? 'sync' : undefined,
  };
  vi.mocked(request).mockImplementation(async (_user, url) =>
    url.includes('/display')
      ? { ok: true }
      : url.includes('version=')
        ? {
            ...current,
            previous: undefined,
            revision: current.previous,
            widget: { ...card, name: '原来的记录' },
          }
        : current
  );
  const authorize = vi.fn();
  const nameDraft = vi.fn();
  const publish = vi.fn();
  const studio = {
    sid: '0123456789abcdef',
    id: card.id,
    status: 'idle',
    host: document.body,
    authorize,
    nameDraft,
  };
  const draft = workspace({
    revision: 'saved',
    datasets: [],
    widgets: [],
    tiles: [{ id: 'today', width: 4 }],
  });
  render(
    <WidgetStudioPane
      studio={studio}
      user="one"
      workspace={draft}
      width={1108}
      busy={false}
      error=""
      publish={publish}
    />
  );
  return { publish, authorize, card, nameDraft, draft };
}
describe('ordinary conversation widget studio', () => {
  it('publishes to the personal library without placing a tile', async () => {
    const { publish, card, nameDraft, draft } = open();
    await screen.findByText('最近记录');
    await waitFor(() => expect(nameDraft).toHaveBeenCalledWith(card.name));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByText('深色'));
    expect(publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('发布到控件库'));
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        tiles: draft.tiles,
        widgets: [card],
      })
    );
    expect(draft.widgets).toHaveLength(0);
  });
  it('returns to the newest version without writing anything to the dashboard', async () => {
    const { publish } = open({ previous: true });
    fireEvent.click(await screen.findByText('上一版'));
    await screen.findByText('原来的记录');
    fireEvent.click(screen.getByText('返回最新版'));
    await screen.findByText('最近记录');
    expect(publish).not.toHaveBeenCalled();
  });
  it.each(['token_1234', '取消'])(
    'uses only the normal composer to authorize or pause (%s)',
    async (value) => {
      const { publish, card, authorize } = open({ secret: true });
      await waitFor(() =>
        expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ url: plan.request.url }))
      );
      const { enter } = authorize.mock.calls[0][0];
      act(() => {
        enter(value);
      });
      expect(JSON.stringify(vi.mocked(request).mock.calls)).not.toContain('token_1234');
      fireEvent.click(screen.getByText('发布到控件库'));
      const candidate = publish.mock.calls[0][0];
      expect(candidate.credentials).toEqual(value === '取消' ? {} : { [card.id + ':sync']: value });
      expect(candidate.widgets[0].messages).toHaveLength(0);
      if (value === '取消') expect(candidate.widgets[0].plans[0].paused).toBe(true);
    }
  );
});

describe('WidgetPlanSummary', () => {
  it('shows scope and token estimate before accepting a single history replay', async () => {
    const layout = await import('./homeLayout');
    const confirm = vi.spyOn(layout.homeAPI, 'confirmRebuild').mockResolvedValue({ ok: true });
    const done = vi.fn();
    const card = {
      ...blankCard([]),
      name: '记录',
      plans: [
        {
          key: 'sync',
          name: '更新',
          cron: '0 * * * *',
          prompt: 'private-instructions',
          source: { kind: 'account' as const, from: 'chats' as const, timezone: 'UTC', days: 7 },
        },
      ],
      rebuild: { action: 'sync', token: 'one-use', count: 30, low: 1800, high: 5200 },
    };
    render(<ChatRebuildNotice user="owner" card={card} done={done} />);
    fireEvent.click(screen.getByText('查看范围与用量'));
    expect(await screen.findByText(/近 7 天/)).toBeTruthy();
    expect(screen.getByText(/1,800–5,200 Token/)).toBeTruthy();
    expect(screen.queryByText(/private-instructions/)).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('确认重新整理'));
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledWith('owner', card.id, 'sync', 'one-use');
    confirm.mockRestore();
  });

  it('summarizes access and frequency without exposing the prompt or query', () => {
    const task = {
      key: 'analyze',
      name: '从所有会话获取记录',
      cron: '*/30 * * * *',
      prompt: '输出 JSON ' + '内部指令'.repeat(800),
      source: {
        kind: 'account' as const,
        from: 'chats' as const,
        timezone: 'Asia/Shanghai',
        days: 1,
        title: '指定会话名称',
        terms: Array.from({ length: 32 }, (_, i) => '检索词' + i),
      },
    };
    const card = { ...blankCard([]), name: '今日记录', plans: [task] };
    const { container, rerender } = render(<WidgetPlanSummary card={card} plan={task} />);
    expect(container).toHaveTextContent('今日记录');
    expect(container).toHaveTextContent('每 30 分钟，每天 48 次');
    expect(container).toHaveTextContent('模型分析我今天的聊天记录');
    expect(container).not.toHaveTextContent(
      /JSON|内部指令|检索词|指定会话名称|从所有会话|后台用量/
    );
    rerender(<WidgetPlanSummary card={card} plan={{ ...task, paused: true }} />);
    expect(container).toHaveTextContent('已暂停');
    expect(container).not.toHaveTextContent('每天 48 次');
    rerender(
      <WidgetPlanSummary
        card={card}
        plan={{ ...plan, agent: true, request: undefined, prompt: task.prompt }}
      />
    );
    expect(container).toHaveTextContent('普通会话权限');
    expect(container).not.toHaveTextContent('内部指令');
    rerender(
      <WidgetPlanSummary
        card={card}
        plan={{
          ...plan,
          request: {
            url: 'https://example.org/steps?hidden=private',
            method: 'POST',
            body: 'payload',
          },
        }}
      />
    );
    expect(container).toHaveTextContent('向 example.org 发送请求数据');
    expect(container).not.toHaveTextContent(/hidden|private|payload|steps/);
  });
});
