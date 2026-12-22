import { type HomeTile, homeRows } from '@disco/core/types';
import { columns, HOME_GAP, newTile, packRows, place, tileGrid, tileRows } from './homeLayout';

type Band = { top: number; height: number };
type Grid = { width: number; gap: number; stacked: boolean };
type Slot = { row: number; index: number; stack?: boolean };

// All coordinates are board-relative CSS pixels in the same scale as the
// floating card. Compare against stable rows, never an animating neighbour.
function nearest(values: number[], x: number, prior: number | undefined, tolerance: number) {
  let best = 0;
  const distance = (i: number) => Math.abs(values[i] - x) - (i === prior ? tolerance : 0);
  for (let i = 1; i < values.length; i++) if (distance(i) < distance(best)) best = i;
  return best;
}

export function tilePlacement(
  tiles: HomeTile[],
  id: string,
  boxes: Band[],
  grid: Grid,
  height: number
) {
  const { width, gap, stacked } = grid;
  const held = tiles.find((t) => t.id === id) ?? newTile(id);
  const rows = stacked ? tiles.map((t) => [t]) : tileRows(tiles);
  const source = rows.findIndex((row) => row.includes(held));
  let prior: Slot | undefined =
    source < 0 ? undefined : { row: source, index: rows[source].indexOf(held) };
  const byId = new Map(tiles.map((t, i) => [t.id, boxes[i]]));
  const bands = rows.map((row) => ({
    top: byId.get(row[0].id)!.top,
    height: Math.max(...row.map((t) => byId.get(t.id)!.height)),
  }));
  const unit = (width + gap) / 12;
  const tolerance = Math.max(4, Math.min(gap * 1.25, unit * 0.2));

  // A tall neighbour must not own the space below a short card. Find the
  // legal drop zones against the unmodified board, using the same geometry
  // for the outline, drop, resize and saved layout.
  const stacks = stacked
    ? []
    : rows.flatMap((row, i) => {
        if (i === source || row.length < 2 || !row.some((t) => homeRows(t) !== homeRows(row[0])))
          return [];
        const prefix = rows.slice(0, i + 1).flat();
        const grid = tileGrid(packRows([...rows.slice(0, i + 1), [held]])).cells;
        const position = grid[prefix.length];
        const offset = (position.y - grid[prefix.length - row.length].y) * (gap / HOME_GAP);
        if (offset >= bands[i].height) return [];
        return [{ row: i, left: (position.column - 1) * unit, top: bands[i].top + offset }];
      });

  function target(left: number, top: number): Slot {
    const last = bands.at(-1);
    if (!last) return { row: 0, index: 0 };
    // Compare the leading edge for oversized cards. A short card can sit
    // anywhere inside a tall row before crossing into the next one.
    for (const slot of stacks) {
      const pad = prior?.stack && prior.row === slot.row ? tolerance : 0;
      if (
        Math.abs(left - slot.left) <= unit + pad &&
        Math.abs(top - slot.top) <= Math.max(24, Math.min(height / 2 + gap, unit * 0.8)) + pad
      )
        return { row: slot.row, index: 0, stack: true };
    }
    const y = top + height / 2;
    const anchors = bands.map((b) => b.top + Math.max(height, b.height) / 2);
    const bottom = last.top + last.height + gap;
    if (source !== rows.length - 1 || rows[source]?.length > 1 || source < 0)
      anchors.push(bottom + height / 2);
    const row = nearest(anchors, y, prior?.row, tolerance);
    if (stacked || row >= rows.length) return { row, index: 0 };

    const positions = [0];
    let used = 0;
    for (const item of rows[row]) {
      if (item === held) continue;
      used += item.width;
      if (used + held.width > 12) break;
      positions.push(used * unit);
    }
    const index = nearest(positions, left, prior?.row === row ? prior.index : undefined, tolerance);
    return { row, index };
  }

  function arrange({ row, index, stack }: Slot) {
    if (stacked) return place(tiles, id, row);
    if (source === row && rows[row].indexOf(held) === index) return tiles;
    const next = rows.map((items) => items.filter((t) => t !== held));
    if (stack) {
      next.splice(row + 1, 0, [held]);
      return packRows(next);
    }
    next[row] ??= [];
    const dest = next[row];
    // Use free space first. If the row is full, move only the neighbours
    // required to accommodate this card. Reuse the vacated slot if possible.
    // Prefer a close fit over evicting a wide neighbour and shifting a
    // whole row. Ties favour the closest occupied slot.
    const overflow = columns(dest) + held.width - 12;
    let displaced: HomeTile[] = [];
    if (overflow > 0) {
      let best = Infinity,
        start = index,
        count = 0;
      for (let i = index; i < dest.length; i++) {
        let used = 0;
        for (let end = i; end < dest.length; end++) {
          used += dest[end].width;
          if (used < overflow) continue;
          if (used < best) {
            best = used;
            start = i;
            count = end - i + 1;
          }
          break;
        }
      }
      displaced = dest.splice(start, count);
    }
    dest.splice(index, 0, held);
    if (displaced.length) {
      if (source >= 0 && columns(next[source]) + columns(displaced) <= 12)
        next[source].splice(rows[source].indexOf(held), 0, ...displaced);
      else next.splice(row + 1, 0, displaced);
    }
    return packRows(next);
  }

  let layout = tiles;
  return (left: number, top: number) => {
    const slot = target(left, top);
    if (prior?.row !== slot.row || prior.index !== slot.index || prior.stack !== slot.stack) {
      layout = arrange(slot);
      prior = slot;
    }
    return layout;
  };
}
