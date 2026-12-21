import type { LeaderboardEntry } from '@disco-live/client';
import type { DailyTokenCell } from './tokenData';
import { DAY_MS } from './tokenData';

export const HISTORY_MAX_WEEKS = 52;
const HISTORY_MIN_WEEKS = 8;
export const HEATMAP_CELL_SIZE = 12;
export const HEATMAP_CELL_GAP = 3;
function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcStartOfDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function mondayOfUtcWeek(date: Date): Date {
  const result = utcStartOfDay(date);
  const day = result.getUTCDay();
  result.setUTCDate(result.getUTCDate() - (day === 0 ? 6 : day - 1));
  return result;
}

export function tokenIntensityLevel(value: number, maximum: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maximum <= 0) return 0;
  const ratio = Math.sqrt(value / maximum);
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

export function buildDailyTokenCells(
  entries: LeaderboardEntry[],
  weeks = HISTORY_MAX_WEEKS,
  now = new Date()
): DailyTokenCell[] {
  const totalsByDay = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.bucket) continue;
    const parsed = new Date(entry.bucket);
    if (Number.isNaN(parsed.getTime())) continue;
    const key = utcDateKey(parsed);
    totalsByDay.set(key, (totalsByDay.get(key) ?? 0) + entry.totalTokens);
  }

  const start = mondayOfUtcWeek(now);
  start.setUTCDate(start.getUTCDate() - (weeks - 1) * 7);
  const today = utcStartOfDay(now).getTime();
  const maximum = Math.max(0, ...totalsByDay.values());

  return Array.from({ length: weeks * 7 }, (_, index) => {
    const date = new Date(start.getTime() + index * DAY_MS);
    const tokens = totalsByDay.get(utcDateKey(date)) ?? 0;
    return {
      date,
      dateKey: utcDateKey(date),
      tokens,
      level: tokenIntensityLevel(tokens, maximum),
      future: date.getTime() > today,
    };
  });
}

export function weeksForHeatmapWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 20;
  const stride = HEATMAP_CELL_SIZE + HEATMAP_CELL_GAP;
  return Math.max(
    HISTORY_MIN_WEEKS,
    Math.min(HISTORY_MAX_WEEKS, Math.floor((width + HEATMAP_CELL_GAP) / stride))
  );
}

/** Center each label over the weeks containing its visible days, including partial months. */
export function heatmapMonthLabels(days: DailyTokenCell[], gridWidth: number) {
  const starts = days.flatMap(({ date }, index) =>
    index === 0 || date.getUTCDate() === 1 ? [index] : []
  );
  if (!starts.length) return [];
  const stride = HEATMAP_CELL_SIZE + HEATMAP_CELL_GAP;
  const width = Math.min(36, gridWidth / starts.length);
  let nextLeft = 0;
  return starts.map((start, index) => {
    const lastDay = (starts[index + 1] ?? days.length) - 1;
    const middleWeek = (Math.floor(start / 7) + Math.floor(lastDay / 7)) / 2;
    const center = middleWeek * stride + HEATMAP_CELL_SIZE / 2;
    // Reserve a slot for every subsequent month, even on the first day of a month.
    const rightLimit = gridWidth - (starts.length - index) * width;
    const left = Math.min(rightLimit, Math.max(nextLeft, center - width / 2));
    nextLeft = left + width;
    return { date: days[start].date, left, width };
  });
}
