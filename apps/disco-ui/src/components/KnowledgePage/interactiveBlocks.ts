import type { KnowledgeInteractiveBlock } from '@disco/core/types';
export type Block = KnowledgeInteractiveBlock;
export type Of<K extends Block['kind']> = Extract<Block, { kind: K }>;
export type Asset = Of<'crop'>['original'];
export type Props<T = Block> = { block: T; stateKey: string };
export type Box = [number, number, number, number];
export const n = (value: number, digits = 2) =>
  value.toLocaleString('zh-CN', { maximumFractionDigits: digits, minimumFractionDigits: digits });
export const pct = (part: number, total: number) => `${(100 * part) / total}%`;
export const positive = (x: number) => Number.isFinite(x) && x > 0;
export const count = (x: number) => Number.isSafeInteger(x) && x >= 0;
export const nonEmpty = (t: unknown) => typeof t === 'string' && !!t.trim();
export const asset = (a?: Asset) =>
  nonEmpty(a?.id) && nonEmpty(a?.attachmentId) && nonEmpty(a?.caption);
export const ratioText = (w: number, h: number) => {
  let a = w,
    b = h;
  while (b !== 0) [a, b] = [b, a % b];
  return `${w / a}∶${h / a}`;
};

// Underlying source files can become unavailable between opening a page and reading it.
// Reject stale or incomplete blocks without affecting the rest of the article.
export function valid(b: Block) {
  if (b?.version !== 1 || (b.caption !== undefined && typeof b.caption !== 'string')) return false;
  switch (b.kind) {
    case 'compare':
      return (
        asset(b.before) &&
        asset(b.after) &&
        Array.isArray(b.size) &&
        b.size.length === 2 &&
        b.size.every(positive)
      );
    case 'crop': {
      if (
        !asset(b.original) ||
        !Array.isArray(b.origin) ||
        b.origin.length !== 2 ||
        !Array.isArray(b.extent) ||
        b.extent.length !== 4 ||
        !b.origin.every(count) ||
        !b.extent.every(count)
      )
        return false;
      const [x, y, r, d] = b.extent;
      return x < r && y < d && r <= b.origin[0] && d <= b.origin[1];
    }
    case 'bandwidth':
      return (
        positive(b.intensity) && positive(b.bandwidth) && positive(2 * b.bandwidth * b.intensity)
      );
    case 'explain':
      return (
        (b.mode === 'compare' || b.mode === 'steps') &&
        nonEmpty(b.title) &&
        Array.isArray(b.items) &&
        b.items.length >= 2 &&
        b.items.length <= 5 &&
        b.items.every(
          (item) => nonEmpty(item?.label) && nonEmpty(item?.detail) && nonEmpty(item?.effect)
        ) &&
        new Set(b.items.map((item) => item.label.trim())).size === b.items.length
      );
    case 'budget':
      return (
        Number.isFinite(b.total) &&
        b.total >= 0 &&
        [b.title, b.unit, b.partLabel, b.restLabel].every(nonEmpty) &&
        b.partLabel.trim() !== b.restLabel.trim()
      );
    case 'roofline':
      return (
        Array.isArray(b.examples) &&
        b.examples.length > 0 &&
        b.examples.every(
          (x) => nonEmpty(x?.label) && positive(x.intensity) && positive(x.intensity * b.max)
        ) &&
        [b.min, b.max, b.step, b.peak, b.bandwidth].every(positive) &&
        b.min < b.max &&
        b.min <= b.bandwidth &&
        b.bandwidth <= b.max
      );
    case 'gaps':
      return (
        positive(b.pauseSeconds) &&
        Array.isArray(b.gaps) &&
        b.gaps.length > 0 &&
        b.gaps.every(
          (g) =>
            g &&
            count(g.gap) &&
            positive(g.duration) &&
            Number.isFinite(g.km) &&
            g.km >= 0 &&
            Number.isFinite((g.km * 3600) / g.duration) &&
            count(g.added) &&
            Array.isArray(g.times) &&
            g.times.length === 2 &&
            g.times.every(nonEmpty)
        ) &&
        new Set(b.gaps.map((g) => g.gap)).size === b.gaps.length
      );
    case 'coverage':
      return (
        count(b.before) &&
        count(b.total) &&
        b.total > 0 &&
        b.total >= b.before &&
        Array.isArray(b.edges) &&
        b.edges.length >= 2 &&
        b.edges.every(nonEmpty) &&
        Array.isArray(b.covered) &&
        b.covered.every((i) => count(i) && i < b.edges.length - 1) &&
        (b.tunnel === undefined || (count(b.tunnel) && b.tunnel < b.edges.length - 1))
      );
    case 'table':
      return (
        Array.isArray(b.columns) &&
        b.columns.length > 0 &&
        b.columns.every(nonEmpty) &&
        Array.isArray(b.rows) &&
        b.rows.length > 0 &&
        b.rows.every(
          (row) =>
            Array.isArray(row) &&
            row.length === b.columns.length &&
            row.every((v) => typeof v === 'string')
        )
      );
    default:
      return false;
  }
}
