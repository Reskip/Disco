import { describe, expect, it } from 'vitest';
import { formatTokenCount, formatTokenRate } from './formatTokenCount';

describe('formatTokenRate', () => {
  it.each([
    [0, '0.0 TPS'],
    [30, '30.0 TPS'],
    [999.94, '999.9 TPS'],
    [999.95, '1.0K TPS'],
    [1_000, '1.0K TPS'],
    [238_416, '238.4K TPS'],
    [999_950, '1.0M TPS'],
    [1_250_000, '1.3M TPS'],
    [999_950_000, '1.0B TPS'],
    [2_000_000_000, '2.0B TPS'],
    [1_000_000_000_000, '1000.0B TPS'],
  ] as const)('formats %s tokens per second as %s', (rate, expected) => {
    expect(formatTokenRate(rate)).toBe(expected);
  });
});

describe('formatTokenCount', () => {
  it('uses K/M/B suffixes and trims unnecessary zeroes', () => {
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1_000)).toBe('1K');
    expect(formatTokenCount(54_302)).toBe('54.3K');
    expect(formatTokenCount(238_416)).toBe('238K');
    expect(formatTokenCount(1_250_000)).toBe('1.3M');
    expect(formatTokenCount(2_000_000_000)).toBe('2B');
  });

  it('renders invalid or negative input safely', () => {
    expect(formatTokenCount(Number.NaN)).toBe('0');
    expect(formatTokenCount(-12)).toBe('0');
  });
});
