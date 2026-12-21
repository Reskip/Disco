import type { EffortLevel } from '@disco-live/client';

/** Product default: the second-highest level supported by the active tool. */
export function getPreferredReasoningEffort(
  levels: readonly EffortLevel[] | undefined,
  fallback?: EffortLevel
): EffortLevel | undefined {
  const fixed = levels?.filter((level) => level !== 'persistent');
  if (!fixed?.length) return fallback === 'persistent' ? undefined : fallback;
  return fixed[Math.max(0, fixed.length - 2)];
}
