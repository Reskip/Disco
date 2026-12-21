import { defaultHomeTiles, homeRows, homeWidths } from '@disco/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/authenticatedFetch';
import { clearViewOwner, setViewOwner } from '../../utils/viewCache';
import {
  blankCard,
  homeAPI,
  homeSnapshot,
  mergePublishedWidget,
  place,
  resize,
  restoreSnapshot,
  snapSize,
  tileGrid,
  tileRows,
  withoutTile,
  workspace,
} from './homeLayout';
import { tilePlacement } from './tilePlacement';

vi.mock('../../utils/authenticatedFetch', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => {
  vi.clearAllMocks();
  clearViewOwner();
});
describe('desktop layout', () => {
  it('restores a display-only snapshot before the private widget definition arrives', () => {
    const card = {
      ...blankCard([]),
      view: { value: 370 },
      render: 'return { value: data.kcal };',
      run: 'return data;',
      plans: [{ key: 'sync', name: 'Sync', cron: '0 0 * * *' }],
    };
    const tiles = [{ id: card.id, width: 6 }];
    const saved = { widgets: [card], tiles, datasets: ['private'], revision: 'live' };
    const snapshot = homeSnapshot(saved);
    expect(Object.keys(snapshot)).toEqual(['tiles', 'widgets']);
    expect(Object.keys(snapshot.widgets[0])).toEqual(['id', 'name', 'view', 'error']);
    const legacy = { ...snapshot, revision: 'stale', datasets: ['old'] };
    for (const data of [legacy, snapshot]) {
      const result = restoreSnapshot(data);
      expect(result.widgets[0].view?.value).toBe(370);
      expect(result.widgets[0].plans.length).toBe(0);
      expect(result.widgets[0].messages).toEqual([]);
      expect(result.widgets[0].run).toBe('');
      expect(result.revision).toBe('');
      expect(result.datasets).toEqual([]);
    }
    expect(card.plans).toHaveLength(1);
  });
  it('remembers the type of a scene, without storing code, props or private records', () => {
    const scene = {
      ...blankCard([]),
      ui: 'private',
      view: { props: { secret: 'private' } },
      run: 'private',
    };
    const desktop = {
      widgets: [scene],
      tiles: [{ id: scene.id, width: 6 }],
      datasets: ['private'],
      revision: 'live',
    };
    const snapshot = homeSnapshot(desktop);
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect(restoreSnapshot(snapshot).widgets[0]).toMatchObject({
      cachedScene: true,
      render: '',
      messages: [],
    });
  });
  it('keeps manual draft edits separate from the library version', () => {
    const original = { ...blankCard([]), name: 'original' };
    const saved = { widgets: [original], tiles: defaultHomeTiles(), revision: 'v1', datasets: [] };
    const draft = workspace({
      ...saved,
      tiles: saved.tiles.slice(1),
      widgets: [{ ...original, name: 'renamed' }],
    });
    const added = blankCard([]);
    const updated = { ...saved, revision: 'v2', widgets: [original, added] };
    const result = mergePublishedWidget(updated, draft, added.id);
    expect(result.tiles).toEqual(draft.tiles);
    expect(result.widgets.map((w) => w.name)).toEqual(['renamed', added.name]);
    expect(result.revision).toBe('v2');
    expect(updated.tiles).toEqual(defaultHomeTiles());
    expect(updated.widgets[0].name).toBe('original');
  });
  it('keeps all eight initial tiles in order and respects manual sizes', () => {
    const tiles = defaultHomeTiles();
    expect(tiles.map((t) => t.width)).toEqual([4, 4, 4, 8, 4, 12, 6, 6]);
    const moved = place(tiles, 'today', 1);
    expect(moved.slice(0, 2)).toEqual([tiles[1], tiles[0]]);
    const single = [tiles[3]];
    expect(place(single, 'history', 0)[0].width).toBe(8);
    const result = resize(tiles, 'today', 12, 3);
    expect(result[0]).toMatchObject({ width: 12, height: 3 });
    expect(result.slice(1)).toEqual(tiles.slice(1));
    expect(place(result, 'today', 5)[5]).toEqual(result[0]);
    const w = blankCard([]);
    expect(place(tiles, w.id, 2).filter((t) => t.id !== w.id)).toEqual(tiles);
  });
  it('snaps both axes and preserves desktop widths when stacked', () => {
    const [today, , , , , quota] = defaultHomeTiles();
    expect(homeRows(quota)).toBe(1);
    expect(homeWidths('today')).toEqual([4, 6, 8, 12]);
    expect(homeWidths('quota')).toEqual([6, 8, 12]);
    expect(snapSize(quota, 3.8, -1)).toEqual({ width: 6, height: 1 });
    expect(snapSize(today, 7.6, 3.65)).toEqual({ width: 8, height: 4 });
    expect(snapSize(today, 11, 0)).toEqual({ width: 12, height: 2 });
    expect(snapSize(today, 11, 3.1, true)).toEqual({ width: 4, height: 3 });
  });
  const grid = { width: 1200, gap: 12, stacked: false };
  const band = (top: number, height = 240) => ({ top, height });
  const rowsOf = (tiles: ReturnType<typeof defaultHomeTiles>) =>
    tileRows(tiles).map((row) => row.map((tile) => tile.id).join(' '));
  it('keeps 8+4 on the second row even when the first row can absorb the wide card', () => {
    const [t, , , history, models, quota] = defaultHomeTiles();
    const today = { ...t, height: 3 };
    const initial = [models, today, history, quota];
    const point = tilePlacement(
      initial,
      'models',
      [band(2), band(2, 180), band(254), band(506, 60)],
      grid,
      240
    );
    expect(point(0, 2)).toBe(initial);
    const projected = point(593, 158);
    expect(rowsOf(projected)).toEqual(['today', 'history models', 'quota']);
    expect(projected[1]).toEqual({ ...history, rowStart: true });
    expect(point(1000, 254)).toBe(projected);
    expect(point(408, 254)).toBe(projected);
    expect(rowsOf(point(340, 254))).toEqual(['today', 'models history', 'quota']);
    expect(rowsOf(point(900, 254))).toEqual(rowsOf(projected));
    expect(rowsOf(JSON.parse(JSON.stringify(projected)))).toEqual(rowsOf(projected));
    expect(rowsOf(withoutTile(projected, 'history'))).toEqual(['today', 'models', 'quota']);
    expect(rowsOf(resize(projected, 'history', 6, 5))).toEqual(rowsOf(projected));
    expect(initial).toEqual([models, today, history, quota]);
  });
  it('replays taking the wide card down and then dropping the small one next to it', () => {
    const [today, , , history, models, quota] = defaultHomeTiles();
    const first = tilePlacement(
      [history, models, today, quota],
      'history',
      [band(2), band(2), band(254, 120), band(386, 60)],
      grid,
      240
    )(-30, 228);
    expect(rowsOf(first)).toEqual(['models', 'history today', 'quota']);
    const second = tilePlacement(
      first,
      'models',
      [band(2), band(254), band(254, 120), band(506, 60)],
      grid,
      240
    );
    expect(rowsOf(second(670, 242))).toEqual(['today', 'history models', 'quota']);
    expect(rowsOf(second(-40, 242))).toEqual(['today', 'models history', 'quota']);
    expect(second(0, 10)).toBe(first);
  });
  it('snaps at the nearest slot with hysteresis and accepts the shelf at either edge', () => {
    const items = defaultHomeTiles().slice(0, 3);
    const point = tilePlacement(
      items,
      'today',
      items.map(() => band(2, 120)),
      grid,
      120
    );
    expect(point(194, 2)).toBe(items);
    const next = point(214, 2);
    expect(rowsOf(next)).toEqual(['week today all']);
    expect(point(198, 2)).toBe(next);
    expect(point(-200, 2)).toEqual(items);
    const shelf = tilePlacement(
      items.slice(0, 2),
      'models',
      [band(2, 120), band(2, 120)],
      grid,
      240
    );
    expect(rowsOf(shelf(1500, 10))).toEqual(['today week models']);
    expect(rowsOf(shelf(-50, 10))).toEqual(['models today week']);
    expect(rowsOf(shelf(200, 242))).toEqual(['today week', 'models']);
    expect(tilePlacement([], 'today', [], grid, 120)(0, 0)).toEqual([items[0]]);
  });
  it('preserves breaks and widths when reordering on a narrow screen', () => {
    const [t, , , history, models] = defaultHomeTiles();
    const items = [t, { ...history, rowStart: true }, models];
    const stacked = tilePlacement(
      items,
      'models',
      [band(0, 120), band(132), band(384)],
      { ...grid, stacked: true },
      240
    );
    expect(stacked(0, 0)).toEqual([models, { ...t, rowStart: true }, history]);
    expect(stacked(400, 386)).toEqual(items);
  });
  it('packs below the shorter neighbour on either side with matching bottom edges', () => {
    const [, , , history, models, quota, users, activity] = defaultHomeTiles();
    const high = { ...models, height: 5 };
    for (const reverse of [false, true]) {
      const pair = reverse ? [high, history] : [history, high];
      const original = [...pair, { ...quota, width: 8 }, users, activity];
      const layout = tileGrid(original);
      const h = layout.cells[reverse ? 1 : 0],
        m = layout.cells[reverse ? 0 : 1],
        q = layout.cells[2];
      expect(q.column).toBe(h.column);
      expect(q.y).toBe(h.y + h.height + 12);
      expect(q.y + q.height).toBe(m.y + m.height);
      expect(layout.cells[3].y).toBe(q.y + q.height + 12);
      expect(layout.cells[4].y).toBe(layout.cells[3].y);
      expect(tileGrid(JSON.parse(JSON.stringify(original)))).toEqual(layout);
      const full = tileGrid(resize(original, 'quota', 12));
      expect(full.cells[2].y).toBe(312);
      expect(full.cells[2].column).toBe(1);
      const short = tileGrid(resize(original, 'models', 4, 4));
      expect(short.cells[2].y).toBe(252);
      expect(short.cells[3].y).toBe(324);
    }
  });
  it('takes an available partial row when dragging from below without displacing either neighbour', () => {
    const [, , , history, models, quota, users, activity] = defaultHomeTiles();
    const items = [history, { ...models, height: 5 }, users, activity, { ...quota, width: 8 }];
    const point = tilePlacement(
      items,
      'quota',
      [band(2), band(2, 300), band(314, 360), band(314, 360), band(686, 60)],
      grid,
      60
    );
    const proposed = point(0, 249);
    expect(rowsOf(proposed)).toEqual(['history models', 'quota', 'users activity']);
    expect(tileGrid(proposed).cells[2]).toMatchObject({ y: 252, column: 1, height: 60 });
    expect(point(20, 256)).toBe(proposed);
    expect(point(10, 687)).toBe(items);
  });
  it('keeps an explicit break and stacks with no overlap over uneven tracks', () => {
    const [t, w, a, h, m, q, u, v] = defaultHomeTiles();
    const items = [
      { ...t, height: 3 },
      { ...w, height: 4 },
      { ...a, height: 12 },
      h,
      { ...q, width: 8 },
      m,
      u,
      v,
    ];
    const { cells } = tileGrid(items);
    for (const [i, cell] of cells.entries()) {
      expect(cell.height).toBeGreaterThanOrEqual(homeRows(items[i]) * 60);
      for (let j = 0; j < i; j++) {
        const other = cells[j];
        if (
          other.column + items[j].width <= cell.column ||
          cell.column + items[i].width <= other.column
        )
          continue;
        expect(cell.y).toBeGreaterThanOrEqual(other.y + other.height + 12);
      }
    }
    expect(
      tileGrid([
        { ...t, height: 2 },
        { ...w, rowStart: true },
      ]).cells[1]
    ).toMatchObject({ column: 1, y: 132 });
  });
  it('binds requests to tenant and account and discards responses from a former login', async () => {
    setViewOwner('daemon', 'tenant-a', 'one');
    const api = vi.mocked(authenticatedFetch);
    const desktop = { tiles: defaultHomeTiles(), widgets: [], revision: '', datasets: [] };
    api.mockResolvedValue(new Response(JSON.stringify(desktop)));
    await expect(homeAPI.save('two', workspace(desktop))).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
    const loading = homeAPI.read('one');
    expect(api.mock.calls[0][1]?.headers).toMatchObject({
      'X-Disco-Widget-Owner': 'one',
      'X-Disco-Widget-Tenant': 'tenant-a',
    });
    setViewOwner('daemon', 'tenant-b', 'one');
    await expect(loading).rejects.toThrow('账号已变化');
  });
});
