import type { LeaderboardEntry, TokenPricingPreferences } from '@disco-live/client';
import { estimateEntriesCostCny } from '../../../utils/tokenPricing';

export const DAY_MS = 24 * 60 * 60 * 1000;
interface TokenTotals {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  taskCount: number;
}

export interface DailyTokenCell {
  date: Date;
  dateKey: string;
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

export type TokenDashboardData = Partial<
  Record<
    | 'userModels'
    | 'todayUserModels'
    | 'weekUserModels'
    | 'allModels'
    | 'todayModels'
    | 'weekModels'
    | 'daily'
    | 'activity',
    LeaderboardEntry[]
  >
>;
export const EMPTY_DATA: TokenDashboardData = {};

export function aggregateTokenUsage(entries: LeaderboardEntry[]): TokenTotals {
  return entries.reduce<TokenTotals>(
    (totals, entry) => ({
      totalTokens: totals.totalTokens + entry.totalTokens,
      inputTokens: totals.inputTokens + entry.totalInputTokens,
      outputTokens: totals.outputTokens + entry.totalOutputTokens,
      cacheTokens:
        totals.cacheTokens +
        (entry.totalCacheReadTokens ?? 0) +
        (entry.totalCacheCreationTokens ?? 0),
      taskCount: totals.taskCount + entry.taskCount,
    }),
    { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, taskCount: 0 }
  );
}

/**
 * Aggregate only the sampled rows that belong to the visible realtime window.
 * The waveform and the three counters deliberately share this boundary so a
 * 1h/1d toggle never mixes a short chart with all-time totals.
 */
export function aggregateTokenUsageInWindow(
  entries: LeaderboardEntry[],
  durationMs: number,
  now = new Date()
): TokenTotals {
  const end = now.getTime();
  const start = end - durationMs;
  return aggregateTokenUsage(
    entries.filter((entry) => {
      if (!entry.bucket) return false;
      const timestamp = new Date(entry.bucket).getTime();
      return Number.isFinite(timestamp) && timestamp >= start && timestamp <= end;
    })
  );
}

export function leaderboardUserKey(entry: LeaderboardEntry): string {
  return entry.userId || entry.userUsername || entry.userName || 'unknown';
}

/** Collapse user+model rows into the user rows rendered by the ranking. */
export function aggregateUserLeaderboard(entries: LeaderboardEntry[]): LeaderboardEntry[] {
  const byUser = new Map<string, LeaderboardEntry>();
  for (const entry of entries) {
    const key = leaderboardUserKey(entry);
    const current = byUser.get(key);
    if (!current) {
      byUser.set(key, { ...entry, model: undefined });
      continue;
    }
    current.totalTokens += entry.totalTokens;
    current.totalInputTokens += entry.totalInputTokens;
    current.totalOutputTokens += entry.totalOutputTokens;
    current.totalCacheReadTokens += entry.totalCacheReadTokens;
    current.totalCacheCreationTokens += entry.totalCacheCreationTokens;
    current.totalCost += entry.totalCost;
    current.taskCount += entry.taskCount;
    current.sessionCount += entry.sessionCount;
    current.totalDurationMs += entry.totalDurationMs;
  }
  return Array.from(byUser.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

/** Estimate each user's cost from its model-specific rows. */
export function estimateUserLeaderboardCostsCny(
  entries: LeaderboardEntry[],
  preferences?: TokenPricingPreferences
): ReadonlyMap<string, number> {
  const rowsByUser = new Map<string, LeaderboardEntry[]>();
  for (const entry of entries) {
    const key = leaderboardUserKey(entry);
    const rows = rowsByUser.get(key);
    if (rows) rows.push(entry);
    else rowsByUser.set(key, [entry]);
  }

  return new Map(
    Array.from(rowsByUser, ([key, rows]) => [key, estimateEntriesCostCny(rows, preferences)])
  );
}

export function startOfLocalDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function startOfLocalWeek(now: Date): Date {
  const start = startOfLocalDay(now);
  const day = start.getDay();
  start.setDate(start.getDate() - (day === 0 ? 6 : day - 1));
  return start;
}
