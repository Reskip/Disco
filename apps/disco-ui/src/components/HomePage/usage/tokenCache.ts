import type { DiscoClient, LeaderboardEntry, LeaderboardQuery } from '@disco-live/client';
import { HOUR_MS } from './activity';
import { HISTORY_MAX_WEEKS, historyStart } from './heatmap';
import { startOfLocalDay, startOfLocalWeek, type TokenDashboardData } from './tokenData';

function usageTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function usageKey(now: Date) {
  return `home:usage:v9:${usageTimeZone()}:${startOfLocalDay(now).getTime()}`;
}

export function discardLegacyUsage(userId: string) {
  try {
    for (let version = 1; version <= 7; version++) {
      window.localStorage.removeItem(`disco:token-dashboard:v${version}:${userId}`);
    }
  } catch {
    /* storage may be disabled */
  }
}

// One response per distinct grouping and period, even when today is Monday.
// A partial page is never published as a total.
export async function loadUsageRows(
  client: DiscoClient,
  userId: string,
  now: Date,
  tiles: string,
  current: () => boolean
): Promise<TokenDashboardData | undefined> {
  const visible = new Set(tiles.split(','));
  const requests = new Map<string, Promise<LeaderboardEntry[]>>();
  const rows: TokenDashboardData = {};
  const jobs: Promise<void>[] = [];
  async function pages(query: LeaderboardQuery) {
    const service = client.service('leaderboard');
    const entries: LeaderboardEntry[] = [];
    while (current()) {
      const page = await service.find({
        query: entries.length ? { ...query, offset: entries.length } : query,
      });
      entries.push(...page.data);
      if (page.total == null || entries.length >= page.total) return entries;
      if (!page.data.length) throw new Error('Missing leaderboard page');
    }
    return entries;
  }
  function request(key: keyof TokenDashboardData, query: LeaderboardQuery) {
    const id = JSON.stringify(query);
    const task = requests.get(id) ?? pages(query);
    requests.set(id, task);
    jobs.push(
      task.then((data) => {
        rows[key] = data;
      })
    );
  }
  const periods = {
    today: { startDate: startOfLocalDay(now).toISOString() },
    week: { startDate: startOfLocalWeek(now).toISOString() },
    all: {},
  };
  for (const period of ['today', 'week', 'all'] as const) {
    if (visible.has(period) || (period === 'all' && visible.has('models'))) {
      request(`${period}Models`, {
        groupBy: 'model',
        userId,
        ...periods[period],
        sortBy: 'tokens',
        sortOrder: 'desc',
        limit: 1000,
      });
    }
    if (visible.has('users')) {
      request(period === 'all' ? 'userModels' : `${period}UserModels`, {
        groupBy: 'user,model',
        ...periods[period],
        sortBy: 'tokens',
        sortOrder: 'desc',
        limit: 10_000,
      });
    }
  }
  const timeline = {
    groupBy: '',
    userId,
    timeSource: 'samples',
    sortBy: 'tokens',
    sortOrder: 'asc',
  } as const;
  if (visible.has('history')) {
    request('daily', {
      ...timeline,
      bucket: 'day',
      timeZone: usageTimeZone(),
      startDate: historyStart(now, HISTORY_MAX_WEEKS).toISOString(),
      limit: HISTORY_MAX_WEEKS * 7 + 7,
    });
  }
  if (visible.has('activity')) {
    request('activity', {
      ...timeline,
      bucket: '30s',
      startDate: new Date(+now - 24 * HOUR_MS).toISOString(),
      limit: 3000,
    });
  }
  if (!jobs.length) return;
  const results = await Promise.allSettled(jobs);
  if (!current()) return;
  if (results.every((r) => r.status === 'rejected')) throw new Error('Leaderboard unavailable');
  return rows;
}
