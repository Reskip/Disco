import type { VoiceSummarySource } from '@disco/core/types';

/** Keep the same temporal boundaries as the isolated voice summary bridge. */
export function summaryPeriods(sources: readonly VoiceSummarySource[]): Map<string, number> {
  const periods = new Map<string, number>();
  let period = -1;
  let first = Number.NEGATIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const source of [...sources].sort(
    (a, b) =>
      Date.parse(a.absoluteStartAt) - Date.parse(b.absoluteStartAt) || a.id.localeCompare(b.id)
  )) {
    const start = Date.parse(source.absoluteStartAt);
    if (start - last > 300_000 || start - first >= 1800_000) {
      period++;
      first = start;
    }
    last = Math.max(last, start + (source.endSeconds - source.startSeconds) * 1000);
    periods.set(source.id, period);
  }
  return periods;
}
