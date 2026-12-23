import type { LeaderboardEntry } from '@disco-live/client';
import { type DailyTokenCell, startOfLocalWeek } from './tokenData';

export const HISTORY_MAX_WEEKS = 52;
const HISTORY_MIN_WEEKS = 8;
export const HEATMAP_CELL_SIZE = 12;
export const HEATMAP_CELL_GAP = 3;

export function historyStart(now: Date, weeks: number): Date {
  const start = startOfLocalWeek(now);
  start.setDate(start.getDate() - (weeks - 1) * 7);
  return start;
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
    // A calendar key has no offset. Do not parse it as a UTC instant in western zones.
    const key = entry.bucket.slice(0, 10);
    totalsByDay.set(key, (totalsByDay.get(key) ?? 0) + entry.totalTokens);
  }

  const start = historyStart(now, weeks);
  const calendar = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const today = calendar.format(now);
  const maximum = Math.max(0, ...totalsByDay.values());

  return Array.from({ length: weeks * 7 }, (_, index) => {
    // Advance calendar dates, not fixed 24-hour intervals across DST.
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const dateKey = calendar.format(date);
    const tokens = totalsByDay.get(dateKey) ?? 0;
    return {
      date,
      dateKey,
      tokens,
      level: tokenIntensityLevel(tokens, maximum),
      future: dateKey > today,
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
    index === 0 || date.getDate() === 1 ? [index] : []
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
