import { HOME_ROW_PX, type HomeTile, homeRows } from '@disco/core/types';
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { newTile, resize, snapSize } from './homeLayout';
import { tilePlacement } from './tilePlacement';

type Projection = { id: string; tiles: HomeTile[]; resize: boolean };
export function useTileDrag(tiles: HomeTile[], onDrop: (tiles: HomeTile[], id: string) => void) {
  const grid = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const cancel = useRef<(() => void) | null>(null);
  const [preview, setPreview] = useState<Projection>();
  const reposition = useRef<() => void>(() => {});
  const positions = useRef(new Map<string, { x: number; y: number }>());
  const transitions = useRef(new Map<string, Animation>());
  const moving = useRef(false);
  const projected = preview?.tiles ?? tiles;
  // CSS grid does the wrapping. Animate only the displaced cards, so hit
  // testing and the outline stay on the final grid even during a quick drag.
  useLayoutEffect(() => {
    const board = grid.current;
    if (!board) return;
    if (!projected.length) positions.current.clear();
    const previous = positions.current;
    const next = new Map<string, { x: number; y: number }>();
    const animate =
      moving.current && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    for (const node of board.querySelectorAll<HTMLElement>('[data-tile]')) {
      const key = node.dataset.tile;
      if (!key) continue;
      const x = node.offsetLeft,
        y = node.offsetTop;
      next.set(key, { x, y });
      const before = previous.get(key);
      const running = transitions.current.get(key);
      if (!animate || node.hasAttribute('data-slot') || !before || !node.animate) {
        running?.cancel();
        transitions.current.delete(key);
        continue;
      }
      if (before.x === x && before.y === y) continue;
      // Begin at the visible position when a second reflow interrupts the first.
      const progress = running?.effect?.getComputedTiming().progress;
      const current = progress != null ? getComputedStyle(node).transform : 'none';
      const matrix = current === 'none' ? null : new DOMMatrixReadOnly(current);
      running?.cancel();
      const dx = before.x - x + (matrix?.m41 ?? 0),
        dy = before.y - y + (matrix?.m42 ?? 0);
      const a = node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0,0)' }],
        { duration: 155, easing: 'cubic-bezier(.2,.7,.25,1)' }
      );
      transitions.current.set(key, a);
      a.onfinish = () => {
        if (transitions.current.get(key) === a) transitions.current.delete(key);
      };
    }
    for (const [key, a] of transitions.current)
      if (!next.has(key)) {
        a.cancel();
        transitions.current.delete(key);
      }
    positions.current = next;
    moving.current = !!preview;
  }, [projected, preview]);
  useLayoutEffect(() => {
    if (!preview || preview.resize) return;
    // Keep the existing face mounted. A cloned iframe loses its private
    // channel, rendered contents and interactive state.
    const face = ghost.current;
    reposition.current();
    return () => {
      if (!face) return;
      for (const key of ['left', 'top', 'width', 'height']) face.style.removeProperty(key);
    };
  }, [preview]);
  useEffect(() => () => cancel.current?.(), []);
  function start(e: ReactPointerEvent, id: string, mode: 'card' | 'shelf' | 'resize') {
    const board = grid.current;
    if (!board || e.button !== 0 || !e.isPrimary || cancel.current) return;
    if (e.pointerType === 'touch' && !(e.target as Element).closest('[data-grip]')) return;
    const panel = board.closest<HTMLElement>('.ant-layout-content');
    if (!panel) return;
    const resizing = mode === 'resize';
    const target = e.currentTarget as HTMLElement;
    const rect = board.getBoundingClientRect();
    const stacked =
      board.classList.contains('phone') ||
      getComputedStyle(board).getPropertyValue('--home-stacked').trim() === '1';
    const boxes = Array.from(board.querySelectorAll<HTMLElement>('[data-tile]'), (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left - rect.left, top: r.top - rect.top, width: r.width, height: r.height };
    });
    const from = tiles.findIndex((t) => t.id === id);
    const w = boxes[from]?.width ?? 0;
    const offset = boxes[from];
    const anchorX = offset ? (e.clientX - rect.left - offset.left) / w : 0.42;
    const anchorY = offset ? (e.clientY - rect.top - offset.top) / offset.height : 0.25;
    const x0 = e.clientX,
      y0 = e.clientY,
      pointer = e.pointerId;
    let x = x0,
      y = y0,
      active = false,
      frame = 0,
      valid = false;
    let proposed = tiles;
    let last: HomeTile[] | undefined;
    const zoom = rect.width / board.offsetWidth || 1;
    const style = getComputedStyle(board);
    const gap = parseFloat(style.columnGap) * zoom;
    const padding = parseFloat(style.paddingLeft) * zoom;
    const contentWidth = rect.width - padding - parseFloat(style.paddingRight) * zoom;
    const startScroll = panel.scrollTop;
    const original = tiles[from];
    const minHeight = board.style.minHeight;
    const held = original ?? newTile(id);
    const cardWidth =
      w || (stacked ? contentWidth : ((contentWidth + gap) * held.width) / 12 - gap);
    const cardHeight = offset?.height ?? homeRows(held) * HOME_ROW_PX * zoom;
    const projectAt = tilePlacement(
      tiles,
      id,
      boxes,
      { width: contentWidth, gap, stacked },
      cardHeight
    );
    const left = (r: DOMRect) =>
      Math.max(
        r.left + padding,
        Math.min(x - anchorX * cardWidth, r.left + padding + contentWidth - cardWidth)
      );
    const top = () => y - anchorY * cardHeight;
    let overBoard = mode !== 'shelf';
    function position() {
      const copy = ghost.current;
      if (!copy || !board || resizing) return;
      Object.assign(copy.style, {
        width: cardWidth / zoom + 'px',
        height: cardHeight / zoom + 'px',
        left: left(board.getBoundingClientRect()) / zoom + 'px',
        top: top() / zoom + 'px',
      });
    }
    function project() {
      if (!board || !panel) return;
      const r = board.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      const limit =
        board.ownerDocument.querySelector('.home-tools')?.getBoundingClientRect().bottom ??
        bounds.top;
      // The entire workspace gutter is a drop target. A shelf drag only
      // starts projecting when it actually enters the workspace.
      if (x >= bounds.left && x <= bounds.right) overBoard = true;
      valid =
        resizing ||
        (overBoard &&
          x >= bounds.left - 12 &&
          x <= bounds.right + 12 &&
          y >= limit - 8 &&
          y <= bounds.bottom + 8);
      if (resizing && original) {
        const columns = (12 * (w + x - x0 + gap)) / (contentWidth + gap);
        const rows =
          homeRows(original) + ((y - y0) / zoom + panel.scrollTop - startScroll) / HOME_ROW_PX;
        const size = snapSize(original, columns, rows, stacked);
        proposed = resize(tiles, id, size.width, size.height);
      } else if (valid) {
        proposed = projectAt(left(r) - r.left - padding, top() - r.top);
      } else proposed = tiles;
      const key = valid ? proposed : undefined;
      if (key !== last && (!resizing || JSON.stringify(key) !== JSON.stringify(last))) {
        last = key;
        setPreview(valid ? { id, tiles: proposed, resize: resizing } : undefined);
      }
      position();
    }
    function tick() {
      if (!panel || !active) return;
      const bounds = panel.getBoundingClientRect();
      if (valid && (y > bounds.bottom - 56 || y < bounds.top + 104)) {
        const old = panel.scrollTop;
        panel.scrollTop += y > bounds.bottom - 56 ? 12 : -12;
        if (old !== panel.scrollTop) project();
      }
      frame = requestAnimationFrame(tick);
    }
    function move(ev: PointerEvent) {
      if (ev.pointerId !== pointer || !board) return;
      x = ev.clientX;
      y = ev.clientY;
      if (!active) {
        if (Math.hypot(x - x0, y - y0) < 6) return;
        active = true;
        try {
          target.setPointerCapture(pointer);
        } catch {
          /* window listeners still track the drag */
        }
        board.style.minHeight = rect.height / zoom + 'px';
        moving.current = true;
        reposition.current = position;
        frame = requestAnimationFrame(tick);
      }
      ev.preventDefault();
      project();
    }
    const stopClick = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    function finish(ev?: PointerEvent) {
      if (ev && ev.pointerId !== pointer) return;
      if (ev?.type === 'pointerup' && active) {
        x = ev.clientX;
        y = ev.clientY;
        project();
      }
      if (active) {
        window.addEventListener('click', stopClick, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', stopClick, true), 0);
      }
      cancelAnimationFrame(frame);
      if (board) board.style.minHeight = minHeight;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', cancelWithEscape, true);
      window.removeEventListener('blur', abort);
      cancel.current = null;
      reposition.current = () => {};
      setPreview(undefined);
      if (
        ev?.type === 'pointerup' &&
        active &&
        valid &&
        JSON.stringify(proposed) !== JSON.stringify(tiles)
      )
        onDrop(proposed, id);
    }
    function abort() {
      finish();
    }
    function cancelWithEscape(ev: KeyboardEvent) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        abort();
      }
    }
    cancel.current = abort;
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', cancelWithEscape, true);
    window.addEventListener('blur', abort);
  }
  return { start, grid, ghost, preview, projected };
}
