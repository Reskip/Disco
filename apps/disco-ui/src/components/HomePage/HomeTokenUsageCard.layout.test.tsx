import type { LeaderboardEntry } from '@disco-live/client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { HomeTokenUsageCard } from './HomeTokenUsageCard';
import { theme } from 'antd';

function entry(overrides: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    totalTokens: 1_000_000,
    totalInputTokens: 800_000,
    totalOutputTokens: 200_000,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalCost: 0,
    taskCount: 1,
    sessionCount: 1,
    totalDurationMs: 100,
    ...overrides,
  };
}

function makeClient(activity: LeaderboardEntry[] = [], extraModels: LeaderboardEntry[] = []) {
  const allTimeModels = [
    entry({ model: 'gpt-5.6-sol' }),
    entry({ model: 'gpt-5.6-luna', totalTokens: 250_000, totalInputTokens: 200_000 }),
    entry({ model: '', totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 }),
    ...extraModels,
  ];
  const find = vi.fn(async ({ query }: { query: Record<string, unknown> }) => {
    if (query.bucket === '30s') return { data: activity };
    if (query.groupBy === 'model') {
      return { data: query.startDate ? [entry({ model: 'period-only-model' })] : allTimeModels };
    }
    if (query.groupBy === 'user,model') {
      return {
        data: [
          entry({
            userId: 'user-1',
            userName: '用户一',
            model: 'gpt-5.6-sol',
          }),
        ],
      };
    }
    if (query.groupBy === '' && !query.bucket) {
      return { data: [entry({ userId: 'user-1' })] };
    }
    return { data: [] };
  });
  return { service: () => ({ find }) } as never;
}

describe('HomeTokenUsageCard layout', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('anchors each pair of usage and cost values to the bottom on shared baselines', async () => {
    const { container } = render(
      <LocaleProvider>
        <HomeTokenUsageCard client={makeClient()} connected currentUserId="metrics" />
      </LocaleProvider>
    );
    await screen.findByText('gpt-5.6-sol');
    const cards = container.querySelectorAll('.disco-usage-metric');
    expect(cards).toHaveLength(3);
    for (const metric of cards) {
      expect(metric).toHaveStyle({ display: 'flex', flexDirection: 'column' });
      const values = metric.lastElementChild!;
      expect(values).toHaveStyle({ marginTop: 'auto', display: 'grid', alignItems: 'baseline' });
      expect(values.children).toHaveLength(4);
      expect(values.children[2]).toHaveTextContent('Token');
    }
  });

  it('refreshes silently on reconnect and ignores a slower response from the previous connection', async () => {
    const page = (client: never, connected = true) => (
      <LocaleProvider>
        <HomeTokenUsageCard client={client} connected={connected} currentUserId="background" />
      </LocaleProvider>
    );
    const pending = () => {
      let respond!: (response: unknown) => void;
      const result = new Promise((resolve) => {
        respond = resolve;
      });
      const find = vi.fn(() => result);
      const client = { service: () => ({ find }) } as never;
      return { client, find, finish: (model: string) => respond({ data: [entry({ model })] }) };
    };
    const slow = pending();
    const next = pending();
    const { rerender } = render(page(makeClient()));
    const models = within(screen.getByTestId('token-model-card'));
    await models.findByText('gpt-5.6-sol');
    expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();
    rerender(page(slow.client));
    expect(slow.find).toHaveBeenCalled();
    rerender(page(next.client, false));
    expect(models.getByText('gpt-5.6-sol')).toBeVisible();
    rerender(page(next.client));
    expect(models.getByText('gpt-5.6-sol')).toBeVisible();
    await act(async () => next.finish('latest-model'));
    expect(models.getByText('latest-model')).toBeVisible();
    await act(async () => slow.finish('older-model'));
    expect(models.getByText('latest-model')).toBeVisible();
    expect(models.queryByText('older-model')).toBeNull();
  });

  it('shows average TPS for each 30-second or 10-minute sample only while inspecting it', async () => {
    const now = new Date(2026, 11, 13, 21, 42, 43);
    vi.setSystemTime(now);
    const bucket = (offset: number, totalTokens: number) =>
      entry({
        bucket: new Date(now.getTime() - 13_000 - offset * 30_000).toISOString(),
        totalTokens,
      });
    const activity = [
      bucket(0, 123_456),
      { ...bucket(0, 3003), knowledgeTokens: 3000 },
      bucket(1, 900),
      bucket(19, 100),
      bucket(20, 8_000),
      bucket(2879, 4_321),
    ];
    render(
      <LocaleProvider>
        <HomeTokenUsageCard client={makeClient(activity)} connected currentUserId="waveform-user" />
      </LocaleProvider>
    );
    await screen.findByText('gpt-5.6-sol');
    const card = within(screen.getByTestId('token-realtime-card'));
    const slider = card.getByRole('slider');
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 50, width: 520 } as DOMRect);
    const hover = (clientX: number) =>
      fireEvent.pointerMove(slider, { pointerType: 'mouse', clientX });
    const leave = () => fireEvent.pointerLeave(slider, { pointerType: 'mouse' });
    const expectIdle = () => {
      expect(card.queryByRole('tooltip')).not.toBeInTheDocument();
      expect(card.queryByRole('status')).not.toBeInTheDocument();
      expect(card.queryByText(/采样|刷新|≈|后台任务|对话/)).not.toBeInTheDocument();
    };

    expectIdle();
    const chart = card.getByRole('img');
    expect(chart.querySelector('path[data-series="knowledge"]')).toBeNull();
    expect(slider).toHaveAttribute('max', '119');
    hover(569);
    expect(card.getByRole('tooltip')).toHaveTextContent('21:42:30');
    expect(card.getByRole('tooltip')).toHaveTextContent('4.1K TPS');
    expect(slider).toHaveAttribute('aria-valuetext', '21:42:30 · 对话 4.1K TPS');
    expect(card.getByRole('tooltip')).not.toHaveTextContent('后台任务');
    expect(chart.querySelector('circle')).toBeNull();
    hover(556);
    expect(card.getByRole('tooltip')).toHaveTextContent('30.0 TPS');
    leave();
    expectIdle();

    fireEvent.click(card.getByText('24 小时'));
    expectIdle();
    expect(slider).toHaveAttribute('max', '143');
    const direct = chart.querySelector('path[data-series="conversation"]');
    const knowledge = chart.querySelector('path[data-series="knowledge"]');
    expect(knowledge).toBeInTheDocument();
    const y = (line: Element | null, index: number) =>
      Number(line?.getAttribute('d')?.split(' C ').at(index)?.split(' ').at(-1));
    // From the same 10-minute bucket: 3,000 background vs. 124,459 dialogue.
    expect(y(direct, -1)).toBeCloseTo(10);
    expect((164 - y(knowledge, -1)) / (164 - y(direct, -1))).toBeCloseTo(3000 / 124459, 7);
    expect(y(knowledge, -2)).toBe(164);
    expect(164 - y(direct, -2)).toBeCloseTo((154 * 8000) / 124459, 6);
    expect(knowledge).not.toHaveAttribute('stroke-dasharray');
    const shared = theme.getDesignToken();
    expect(direct).toHaveAttribute('stroke', shared.colorPrimary);
    expect(knowledge).toHaveAttribute('stroke', shared.colorTextSecondary);
    expect(knowledge?.getAttribute('stroke')).not.toBe(direct?.getAttribute('stroke'));
    hover(560);
    expect(card.getByRole('tooltip')).toHaveTextContent('21:33:00');
    expect(card.getByRole('tooltip')).toHaveTextContent('对话');
    expect(card.getByRole('tooltip')).toHaveTextContent('后台任务');
    expect(card.getByRole('tooltip')).toHaveTextContent('207.4 TPS');
    expect(card.getByRole('tooltip')).toHaveTextContent('5.0 TPS');
    const tooltip = card.getByRole('tooltip');
    expect(tooltip).toHaveStyle({ display: 'grid' });
    expect(tooltip.firstElementChild).toHaveStyle({ gridRow: '1 / 3' });
    expect(tooltip.querySelectorAll('strong')).toHaveLength(2);
    expect(tooltip.querySelectorAll('strong')[0]).toHaveTextContent('对话 207.4 TPS');
    expect(tooltip.querySelectorAll('strong')[1]).toHaveTextContent('后台任务 5.0 TPS');
    hover(310);
    expect(card.getByRole('tooltip')).toHaveTextContent('0.0 TPS');
    hover(51);
    expect(card.getByRole('tooltip')).toHaveTextContent('7.2 TPS');
    leave();
    expectIdle();
    fireEvent.focus(slider);
    expectIdle();
    fireEvent.change(slider, { target: { value: '142' } });
    expect(card.getByRole('tooltip')).toHaveTextContent('13.3 TPS');
    expect(slider).toHaveAttribute('aria-valuetext', '21:23:00 · 对话 13.3 TPS · 后台任务 0.0 TPS');
    fireEvent.keyDown(slider, { key: 'Escape' });
    expectIdle();
    hover(560);
    fireEvent.click(card.getByText('1 小时'));
    expectIdle();
    expect(chart.querySelector('path[data-series="knowledge"]')).toBeNull();
    expect(slider.getAttribute('aria-valuetext')).not.toContain('后台任务');
  });

  it('previews four models by usage and scrolls the full ranking only when expanded', async () => {
    const extraModels = [
      entry({ model: 'fifth', totalTokens: 80_000 }),
      entry({ model: 'first', totalTokens: 5_000_000 }),
      entry({ model: 'fourth', totalTokens: 150_000 }),
      entry({ model: 'sixth', totalTokens: 10_000 }),
      entry({ model: 'unused', totalTokens: 0 }),
    ];
    render(
      <LocaleProvider>
        <HomeTokenUsageCard
          client={makeClient([], extraModels)}
          connected
          currentUserId="model-list"
        />
      </LocaleProvider>
    );
    const card = within(await screen.findByTestId('token-model-card'));
    const expand = await card.findByRole('button', { name: '显示全部' });
    const list = card.getByRole('region', { name: '按模型统计' });
    const models = () =>
      within(list)
        .getAllByTestId('token-model-row')
        .map((row) => row.dataset.modelKey);
    const preview = ['first', 'gpt-5.6-sol', 'gpt-5.6-luna', 'fourth'];
    expect(models()).toEqual(preview);
    expect(expand).toHaveAttribute('aria-controls', list.id);
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(list.style.overflowY).toBe('');
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue({ height: 163 } as DOMRect);
    fireEvent.click(expand);
    expect(models()).toEqual([...preview, 'fifth', 'sixth']);
    expect(list.style.overflowY).toBe('auto');
    expect(list.style.maxHeight).toBe('163px');
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    list.scrollTop = 50;
    fireEvent.click(card.getByRole('button', { name: '收起' }));
    expect(list.scrollTop).toBe(0);
    expect(models()).toEqual(preview);
    expect(list.style.overflowY).toBe('');
    expect(list.style.maxHeight).toBe('');
  });

  it('places the all-time model ranking beside history and user ranking before realtime', async () => {
    render(
      <LocaleProvider>
        <HomeTokenUsageCard client={makeClient()} connected currentUserId="user-1" />
      </LocaleProvider>
    );

    await waitFor(() => expect(screen.getByText('gpt-5.6-sol')).toBeInTheDocument());

    expect(screen.getByText('按模型统计')).toBeInTheDocument();
    const modelRows = screen.getAllByTestId('token-model-row');
    expect(modelRows).toHaveLength(2);
    expect(modelRows[0]).toHaveAttribute('data-model-key', 'gpt-5.6-sol');
    expect(modelRows[1]).toHaveAttribute('data-model-key', 'gpt-5.6-luna');
    expect(screen.getAllByTestId('token-model-bar-fill')).toHaveLength(2);
    expect(screen.queryByText('period-only-model')).not.toBeInTheDocument();

    const history = screen.getByTestId('token-history-card');
    const models = screen.getByTestId('token-model-card');
    expect(within(history).queryByText(/周每日 Token 用量/)).not.toBeInTheDocument();
    expect(within(models).queryByRole('button', { name: '显示全部' })).not.toBeInTheDocument();
    expect(within(models).queryByText('按 Token 用量排序')).not.toBeInTheDocument();
    expect(history.parentElement).not.toBe(models.parentElement);
    expect(history.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const realtime = screen.getByTestId('token-realtime-card');
    const users = screen.getByTestId('token-user-ranking-card');
    const days = screen.getAllByTestId('token-heat-cell');
    const latest = days[days.length - 1];
    const idle = () => {
      expect(within(history).queryByRole('tooltip')).toBeNull();
      expect(history.querySelector('[aria-pressed]')).toBeNull();
      expect(days.some((day) => day.style.boxShadow)).toBe(false);
    };
    idle();
    expect(latest).toHaveAttribute('tabindex', '0');
    fireEvent.pointerEnter(days[4], { pointerType: 'mouse' });
    expect(within(history).getByRole('tooltip').textContent).toBe(
      days[4].getAttribute('aria-label')
    );
    expect(days[4].style.boxShadow).toContain('inset');
    fireEvent.pointerLeave(days[4], { pointerType: 'mouse' });
    idle();
    fireEvent.pointerEnter(latest);
    fireEvent.click(latest);
    fireEvent.pointerLeave(within(history).getByRole('group'));
    idle();
    fireEvent.keyDown(latest, { key: 'ArrowLeft' });
    expect(days.at(-8)).toHaveFocus();
    fireEvent.keyDown(days[7], { key: 'ArrowDown' });
    expect(days[8]).toHaveFocus();
    fireEvent.keyDown(days[8], { key: 'Escape' });
    idle();
    fireEvent.pointerEnter(days[0], { pointerType: 'touch' });
    fireEvent.pointerCancel(days[0]);
    idle();
    const slider = within(realtime).getByRole('slider');
    const initialValue = slider.getAttribute('aria-valuetext');
    fireEvent.change(slider, { target: { value: '0' } });
    expect(slider.getAttribute('aria-valuetext')).not.toBe(initialValue);
    expect(users.compareDocumentPosition(realtime) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
