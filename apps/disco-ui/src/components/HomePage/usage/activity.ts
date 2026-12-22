import type { LeaderboardEntry } from '@disco-live/client';

export const HOUR_MS = 60 * 60 * 1000;
export const THIRTY_SECONDS_MS = 30_000;
function buildTokenSeries(
  entries: LeaderboardEntry[],
  points: number,
  stepMs: number,
  now = new Date()
): number[] {
  const totalsByPoint = new Map<number, number>();
  for (const entry of entries) {
    if (!entry.bucket) continue;
    const parsed = new Date(entry.bucket);
    if (Number.isNaN(parsed.getTime())) continue;
    const point = Math.floor(parsed.getTime() / stepMs) * stepMs;
    totalsByPoint.set(point, (totalsByPoint.get(point) ?? 0) + entry.totalTokens);
  }
  const currentPoint = Math.floor(now.getTime() / stepMs) * stepMs;
  return Array.from({ length: points }, (_, index) => {
    const point = currentPoint - (points - 1 - index) * stepMs;
    return totalsByPoint.get(point) ?? 0;
  });
}

export function buildHourlyTokenSeries(
  entries: LeaderboardEntry[],
  hours = 24,
  now = new Date()
): number[] {
  return buildTokenSeries(entries, hours, HOUR_MS, now);
}

export function buildMinuteTokenSeries(
  entries: LeaderboardEntry[],
  minutes = 60,
  now = new Date()
): number[] {
  return buildTokenSeries(entries, minutes, 60_000, now);
}

export function buildThirtySecondTokenSeries(
  entries: LeaderboardEntry[],
  intervals = 120,
  now = new Date()
): number[] {
  return buildTokenSeries(entries, intervals, THIRTY_SECONDS_MS, now);
}

export function resampleTokenSeries(values: number[], targetPoints: number): number[] {
  if (targetPoints <= 0 || values.length === 0) return [];
  if (values.length <= targetPoints) return [...values];
  const bucketSize = values.length / targetPoints;
  return Array.from({ length: targetPoints }, (_, targetIndex) => {
    const start = Math.floor(targetIndex * bucketSize);
    const end = Math.max(start + 1, Math.floor((targetIndex + 1) * bucketSize));
    return values.slice(start, end).reduce((sum, value) => sum + value, 0);
  });
}

// Symmetric five-sample Gaussian (σ ≈ 1 bucket). Renormalize the ends
// against available samples rather than adding idle time outside the hour.
export function smoothActivitySeries(values: readonly number[]): number[] {
  const weights = [1, 4, 6, 4, 1];
  return values.map((_, i) => {
    let sum = 0;
    let weight = 0;
    for (let j = 0; j < weights.length; j++) {
      const sample = values[i + j - 2];
      if (sample === undefined) continue;
      sum += sample * weights[j];
      weight += weights[j];
    }
    return sum / weight;
  });
}
