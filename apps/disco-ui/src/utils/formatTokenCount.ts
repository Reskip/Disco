const TOKEN_UNITS = [
  { threshold: 1_000_000_000, suffix: 'B' },
  { threshold: 1_000_000, suffix: 'M' },
  { threshold: 1_000, suffix: 'K' },
] as const;

const rateFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  useGrouping: false,
});

export function formatTokenRate(tokensPerSecond: number): string {
  const rate = Number.isFinite(tokensPerSecond) ? Math.max(0, tokensPerSecond) : 0;
  // At one decimal place 999.95K rolls over to 1.0M, and likewise for K and B.
  const unit = TOKEN_UNITS.find(({ threshold }) => rate >= 999.95 * (threshold / 1_000));
  return `${rateFormatter.format(rate / (unit?.threshold ?? 1))}${unit?.suffix ?? ''} TPS`;
}

/** Format token counts with stable K/M/B suffixes while keeping small values exact. */
export function formatTokenCount(value: number, maximumFractionDigits = 1): string {
  const safeValue = Number.isFinite(value) ? Math.max(0, value) : 0;
  const unit = TOKEN_UNITS.find(({ threshold }) => safeValue >= threshold);
  if (!unit) return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(safeValue);

  const scaled = safeValue / unit.threshold;
  const digits =
    scaled >= 100 ? 0 : scaled >= 10 ? Math.min(1, maximumFractionDigits) : maximumFractionDigits;
  return `${new Intl.NumberFormat('en-US', {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  }).format(scaled)}${unit.suffix}`;
}
