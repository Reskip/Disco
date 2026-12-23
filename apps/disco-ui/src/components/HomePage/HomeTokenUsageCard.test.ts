import type { LeaderboardEntry } from '@disco-live/client';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildHourlyTokenSeries,
  buildMinuteTokenSeries,
  buildThirtySecondTokenSeries,
  resampleTokenSeries,
  smoothActivitySeries,
} from './usage/activity';
import {
  buildDailyTokenCells,
  heatmapMonthLabels,
  tokenIntensityLevel,
  weeksForHeatmapWidth,
} from './usage/heatmap';
import { discardLegacyUsage, loadUsageRows, usageKey } from './usage/tokenCache';
import {
  aggregateTokenUsage,
  aggregateTokenUsageInWindow,
  aggregateUserLeaderboard,
  estimateUserLeaderboardCostsCny,
} from './usage/tokenData';
import { rankingFlipKeyframes } from './usage/UserRanking';

beforeEach(() => {
  window.localStorage.clear();
});

describe('smoothActivitySeries', () => {
  it('rounds a burst without shifting it or extending tails across idle periods', () => {
    const raw = [0, 0, 0, 0, 160, 0, 0, 0, 0];
    expect(smoothActivitySeries(raw)).toEqual([0, 0, 10, 40, 60, 40, 10, 0, 0]);
    expect(raw[4]).toBe(160);
  });

  it('keeps a constant rate at both ends and scales linearly', () => {
    expect(smoothActivitySeries([])).toEqual([]);
    expect(smoothActivitySeries([30])).toEqual([30]);
    expect(smoothActivitySeries([30, 30, 30, 30])).toEqual([30, 30, 30, 30]);
    const raw = [12, 8, 0, 2, 4, 5, 6];
    const smooth = smoothActivitySeries(raw);
    smoothActivitySeries(raw.map((v) => 10 * v)).forEach((v, i) => {
      expect(v).toBeCloseTo(smooth[i] * 10);
    });
  });
});

describe('aggregateTokenUsage', () => {
  it('sums workspace and per-user token metrics without dropping zero rows', () => {
    const rows: LeaderboardEntry[] = [
      {
        userId: 'alice',
        totalTokens: 150,
        totalInputTokens: 100,
        totalOutputTokens: 50,
        totalCacheReadTokens: 40,
        totalCacheCreationTokens: 0,
        totalCost: 0,
        taskCount: 2,
        sessionCount: 1,
        totalDurationMs: 1000,
      },
      {
        userId: 'bob',
        totalTokens: 25,
        totalInputTokens: 20,
        totalOutputTokens: 5,
        totalCacheReadTokens: 5,
        totalCacheCreationTokens: 2,
        totalCost: 0,
        taskCount: 1,
        sessionCount: 1,
        totalDurationMs: 200,
      },
    ];

    expect(aggregateTokenUsage(rows)).toEqual({
      totalTokens: 175,
      inputTokens: 120,
      outputTokens: 55,
      cacheTokens: 47,
      taskCount: 3,
    });
  });
});

describe('user leaderboard ranges and pricing', () => {
  const row = (
    userId: string,
    model: string,
    totalInputTokens: number,
    totalOutputTokens: number
  ): LeaderboardEntry => ({
    userId,
    userName: userId,
    model,
    totalTokens: totalInputTokens + totalOutputTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalCost: 0,
    taskCount: 1,
    sessionCount: 1,
    totalDurationMs: 0,
  });

  it('collapses model rows into one ranked row per user', () => {
    const aggregated = aggregateUserLeaderboard([
      row('alice', 'gpt-5.6-sol', 100, 20),
      row('alice', 'gpt-5.6-luna', 30, 5),
      row('bob', 'gpt-5.6-sol', 50, 10),
    ]);

    expect(aggregated.map(({ userId, totalTokens }) => ({ userId, totalTokens }))).toEqual([
      { userId: 'alice', totalTokens: 155 },
      { userId: 'bob', totalTokens: 60 },
    ]);
  });

  it('keeps cost estimates isolated per user', () => {
    const costs = estimateUserLeaderboardCostsCny([
      row('alice', 'gpt-5.6-sol', 1_000_000, 0),
      row('bob', 'gpt-5.6-sol', 0, 1_000_000),
    ]);

    expect(costs.get('alice')).toBeGreaterThan(0);
    expect(costs.get('bob')).toBeGreaterThan(costs.get('alice') ?? 0);
  });

  it('moves a reordered row from its previous visual position without changing layout', () => {
    expect(rankingFlipKeyframes(68)).toEqual([
      { transform: 'translateY(68px)', opacity: 0.82 },
      { transform: 'translateY(0)', opacity: 1 },
    ]);
    expect(rankingFlipKeyframes(0)).toEqual([]);
  });
});

describe('token dashboard time series', () => {
  const entry = (bucket: string, totalTokens: number): LeaderboardEntry => ({
    bucket,
    totalTokens,
    totalInputTokens: totalTokens,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    totalCost: 0,
    taskCount: 1,
    sessionCount: 1,
    totalDurationMs: 0,
  });

  it('renders each local calendar day once across midnight and DST changes', () => {
    const cells = buildDailyTokenCells([entry('2026-12-23', 42)], 52, new Date(2026, 11, 23, 3, 4));
    expect(cells.filter((day) => !day.future).at(-1)).toMatchObject({
      dateKey: '2026-12-23',
      tokens: 42,
    });
    expect(new Set(cells.map((day) => day.dateKey)).size).toBe(52 * 7);
  });

  it('builds a Monday-aligned contribution grid and fills missing days', () => {
    const now = new Date(2026, 7, 23, 12);
    const cells = buildDailyTokenCells(
      [entry('2026-08-17T00:00:00.000Z', 100), entry('2026-08-23T00:00:00.000Z', 400)],
      2,
      now
    );

    expect(cells).toHaveLength(14);
    expect(cells[0].dateKey).toBe('2026-08-10');
    expect(cells[7]).toMatchObject({ dateKey: '2026-08-17', tokens: 100 });
    expect(cells[13]).toMatchObject({ dateKey: '2026-08-23', tokens: 400, level: 4 });
  });

  it('marks the remainder of the current week as future so it can stay visually empty', () => {
    const monday = new Date(2026, 7, 24, 12);
    const cells = buildDailyTokenCells([], 2, monday);

    expect(cells.slice(-7).map((cell) => cell.future)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('fills a fixed 24-hour waveform and aggregates duplicate buckets', () => {
    const now = new Date('2026-08-23T12:42:00.000Z');
    const values = buildHourlyTokenSeries(
      [
        entry('2026-08-23T11:00:00.000Z', 10),
        entry('2026-08-23T11:00:00.000Z', 15),
        entry('2026-08-23T12:00:00.000Z', 7),
      ],
      24,
      now
    );

    expect(values).toHaveLength(24);
    expect(values.at(-2)).toBe(25);
    expect(values.at(-1)).toBe(7);
  });

  it('builds the default one-hour waveform from minute buckets', () => {
    const now = new Date('2026-08-23T12:42:30.000Z');
    const values = buildMinuteTokenSeries(
      [entry('2026-08-23T12:41:00.000Z', 4), entry('2026-08-23T12:42:00.000Z', 9)],
      60,
      now
    );

    expect(values).toHaveLength(60);
    expect(values.at(-2)).toBe(4);
    expect(values.at(-1)).toBe(9);
  });

  it('uses 120 thirty-second buckets for the default one-hour view', () => {
    const now = new Date('2026-08-23T12:42:45.000Z');
    const values = buildThirtySecondTokenSeries(
      [entry('2026-08-23T12:42:00.000Z', 3), entry('2026-08-23T12:42:30.000Z', 8)],
      120,
      now
    );

    expect(values).toHaveLength(120);
    expect(values.at(-2)).toBe(3);
    expect(values.at(-1)).toBe(8);
  });

  it('keeps realtime counters on the same 1h/1d boundary as the waveform', () => {
    const now = new Date('2026-08-23T12:00:00.000Z');
    const recent = entry('2026-08-23T11:30:00.000Z', 30);
    recent.totalInputTokens = 20;
    recent.totalOutputTokens = 10;
    recent.totalCacheReadTokens = 7;
    const older = entry('2026-08-23T06:00:00.000Z', 70);
    older.totalInputTokens = 50;
    older.totalOutputTokens = 20;
    older.totalCacheCreationTokens = 9;

    expect(aggregateTokenUsageInWindow([recent, older], 60 * 60 * 1000, now)).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
      cacheTokens: 7,
    });
    expect(aggregateTokenUsageInWindow([recent, older], 24 * 60 * 60 * 1000, now)).toMatchObject({
      inputTokens: 70,
      outputTokens: 30,
      cacheTokens: 16,
    });
  });

  it('reduces a full day to a render-efficient curve without dropping usage', () => {
    const raw = Array.from({ length: 2880 }, (_, index) => (index % 20 === 0 ? 5 : 0));
    const sampled = resampleTokenSeries(raw, 144);

    expect(sampled).toHaveLength(144);
    expect(sampled.reduce((sum, value) => sum + value, 0)).toBe(
      raw.reduce((sum, value) => sum + value, 0)
    );
  });

  it('uses four non-zero intensity bands', () => {
    expect([0, 1, 25, 50, 100].map((value) => tokenIntensityLevel(value, 100))).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  it('adapts the visible history to the available width', () => {
    expect(weeksForHeatmapWidth(120)).toBe(8);
    expect(weeksForHeatmapWidth(600)).toBe(40);
    expect(weeksForHeatmapWidth(2000)).toBe(52);
  });

  it('centers month names on their visible weeks and includes the month before its first Monday', () => {
    const days = buildDailyTokenCells([], 44, new Date(2026, 11, 13, 12));
    const labels = heatmapMonthLabels(days, 657);
    expect(labels.map(({ date }) => date.getMonth() + 1)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    const december = labels[10];
    expect(december.date.getDate()).toBe(1);
    expect(december.left + december.width).toBeLessThanOrEqual(657);
    const january = buildDailyTokenCells([], 8, new Date(2027, 0, 1, 12));
    const firstDay = heatmapMonthLabels(
      january.filter((cell) => !cell.future),
      117
    );
    expect(firstDay.map(({ date }) => date.getMonth() + 1)).toEqual([11, 12, 1]);
    expect(firstDay[0].left).toBeGreaterThanOrEqual(0);
    expect(firstDay[1].left + firstDay[1].width).toBeLessThanOrEqual(firstDay[2].left);
    expect(firstDay[2].left + firstDay[2].width).toBeLessThanOrEqual(117);
  });
});

describe('dashboard request plan', () => {
  const monday = new Date(2026, 11, 21, 16);
  const tuesday = new Date(2026, 11, 22, 16);
  const query = (
    find: (params: { query: Record<string, unknown> }) => Promise<unknown>,
    tiles: string,
    date = monday
  ) => loadUsageRows({ service: () => ({ find }) } as never, 'owner', date, tiles, () => true);

  it('requests local weeks just after midnight', async () => {
    const now = new Date(2026, 11, 23, 3, 4);
    const calls: Record<string, unknown>[] = [];
    await query(
      async ({ query }) => {
        calls.push(query);
        return { data: [] };
      },
      'history',
      now
    );
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(calls).toMatchObject([
      {
        bucket: 'day',
        timeZone: zone,
        startDate: new Date(2026, 11, 21 - 51 * 7).toISOString(),
      },
    ]);
    expect(usageKey(now)).toContain(zone);
  });
  it('only queries visible tiles and sums complete pages once per distinct period', async () => {
    const calls: Record<string, unknown>[] = [];
    async function find({ query }: { query: Record<string, unknown> }) {
      calls.push(query);
      return { total: 2, data: [{ totalTokens: query.offset ? 4 : 8 }] };
    }
    expect(await query(find, 'quota,custom')).toBeUndefined();
    const data = await query(find, 'today,week');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ userId: 'owner', groupBy: 'model' });
    expect(calls[1].offset).toBe(1);
    expect(data?.weekModels).toBe(data?.todayModels);
    expect(data?.todayModels?.map((row) => row.totalTokens)).toEqual([8, 4]);
  });
  it('refreshes every ranking range together, shares activity and isolates failed groups', async () => {
    const calls: Record<string, unknown>[] = [];
    const data = await query(
      async ({ query }) => {
        calls.push(query);
        if (query.bucket === 'day') throw Error('offline');
        return { data: [] };
      },
      'today,week,all,models,history,activity,users',
      tuesday
    );
    expect(calls).toHaveLength(8);
    expect(calls.filter((c) => c.groupBy === 'user,model')).toHaveLength(3);
    expect(calls.filter((c) => c.bucket === '30s')).toHaveLength(1);
    expect(data?.daily).toBeUndefined();
    expect(data?.weekUserModels).toEqual([]);
    expect(data?.todayUserModels).toEqual([]);
    expect(data?.userModels).toEqual([]);
    expect(usageKey(monday)).not.toBe(usageKey(tuesday));
  });
  it('reuses Monday totals and avoids ranking queries without a ranking card', async () => {
    const calls: Record<string, unknown>[] = [];
    const find = async ({ query }: { query: Record<string, unknown> }) => {
      calls.push(query);
      return { data: [] };
    };
    await query(find, 'activity');
    expect(calls.some((q) => q.groupBy === 'user,model')).toBe(false);
    const data = await query(find, 'users');
    expect(calls.filter((q) => q.groupBy === 'user,model')).toHaveLength(2);
    expect(data?.todayUserModels).toBe(data?.weekUserModels);
    expect(data?.userModels).toEqual([]);
  });
  it('discards old unscoped storage for the signing-in user', () => {
    const key = 'disco:token-dashboard:v7:user-a';
    window.localStorage.setItem(key, '{}');
    discardLegacyUsage('user-a');
    expect(window.localStorage.getItem(key)).toBeNull();
  });
});
