import {
  HOME_MAX_ROWS,
  HOME_ROW_PX,
  HOME_WIDGETS,
  type HomeBuiltin,
  type HomeDesktop,
  type HomeTile,
  type HomeWidget,
  type HomeWidgetDefinition,
  type HomeWidgetView,
  homeRows,
  homeWidths,
  minHomeRows,
} from '@disco/core/types';
import { getDaemonUrl } from '../../config/daemon';
import { authenticatedFetch } from '../../utils/authenticatedFetch';
import { viewScope } from '../../utils/viewCache';

export const CREATE_WIDGET_TITLE = '创建新控件';

// Only the user dragging a grip can change a tile's dimensions.
export function snapSize(tile: HomeTile, columns: number, rows: number, stacked = false) {
  const widths = homeWidths(tile.id);
  const width = stacked
    ? tile.width
    : widths.reduce((a, b) => (Math.abs(a - columns) <= Math.abs(b - columns) ? a : b));
  const height = Math.max(minHomeRows(tile.id), Math.min(HOME_MAX_ROWS, Math.round(rows)));
  return { width, height };
}
export const builtin = (id: string): id is HomeBuiltin => Object.hasOwn(HOME_WIDGETS, id);
export const tileName = (id: string, widgets: HomeWidget[]) =>
  builtin(id) ? HOME_WIDGETS[id][0] : (widgets.find((w) => w.id === id)?.name ?? '自定义显示');
export const newTile = (id: string): HomeTile => ({
  id,
  width: builtin(id) ? HOME_WIDGETS[id][1] : 6,
});
// Preserve the rows the user arranged, including gaps at the right.
// A legacy layout without explicit breaks wraps exactly like the CSS grid.
export const columns = (row: HomeTile[]) => row.reduce((sum, tile) => sum + tile.width, 0);
export function tileRows(tiles: HomeTile[]) {
  const rows: HomeTile[][] = [];
  for (const tile of tiles) {
    const last = rows.at(-1);
    if (!last || tile.rowStart || columns(last) + tile.width > 12) rows.push([tile]);
    else last.push(tile);
  }
  return rows;
}
export const HOME_GAP = 12;

// Lay out each saved group on a 12-column skyline. A shorter stack can
// receive the next group on either side, without moving it above earlier
// groups or placing it in an intentionally empty column.
export function tileGrid(tiles: HomeTile[]) {
  const bottom = Array<number>(12).fill(0);
  const cells: { column: number; top: number; end: number }[] = [];
  let floor = 0;
  for (const row of tileRows(tiles)) {
    const width = columns(row);
    let column = 0;
    let top = Math.max(floor, ...bottom.slice(0, width));
    for (let x = 1; x + width <= 12; x++) {
      const strip = bottom.slice(x, x + width);
      const y = Math.max(...strip);
      if (y < top && Math.min(...strip) >= floor) {
        column = x;
        top = y;
      }
    }
    floor = top + Math.min(...row.map(homeRows));
    for (const item of row) {
      const end = top + homeRows(item);
      cells.push({ column: column + 1, top, end });
      bottom.fill(end, column, column + item.width);
      column += item.width;
    }
  }
  // Resolve boundaries in ascending order. Two stacked cards need room
  // for a gutter. Grow only cards that span that same boundary.
  const tracks: string[] = [];
  const indices = new Map<number, number>();
  const lines = [0];
  indices.set(0, 1);
  let last = 0;
  const ends = [...new Set(cells.map((cell) => cell.end))].sort((a, b) => a - b);
  for (const end of ends) {
    const minimums = cells
      .filter((cell) => cell.end === end)
      .map(({ top }) => lines[top] + (end - top) * HOME_ROW_PX + HOME_GAP);
    const next = Math.max(lines[last] + (end - last) * HOME_ROW_PX, ...minimums);
    tracks.push(`${next - lines[last] - HOME_GAP}px`);
    lines[end] = next;
    indices.set(end, indices.size + 1);
    last = end;
  }
  return {
    tracks: tracks.join(' '),
    cells: cells.map(({ column, top, end }) => ({
      column,
      row: `${indices.get(top)} / ${indices.get(end)}`,
      y: lines[top],
      height: lines[end] - lines[top] - HOME_GAP,
    })),
  };
}
function withBreak(tile: HomeTile, start: boolean) {
  if (!!tile.rowStart === start) return tile;
  const { rowStart: _, ...rest } = tile;
  return start ? { ...rest, rowStart: true } : rest;
}
export function packRows(rows: HomeTile[][]) {
  const result: HomeTile[] = [];
  let used = 0;
  for (const row of rows) {
    for (const [index, tile] of row.entries()) {
      const wraps = used + tile.width > 12;
      result.push(withBreak(tile, !index && !!used && !wraps));
      used = (!index || wraps ? 0 : used) + tile.width;
    }
  }
  return result;
}
export const withoutTile = (tiles: HomeTile[], id: string) =>
  packRows(tileRows(tiles).map((row) => row.filter((tile) => tile.id !== id)));

export function place(tiles: HomeTile[], id: string, index: number) {
  const next = tiles.filter((t) => t.id !== id);
  const original = tiles.find((t) => t.id === id);
  next.splice(Math.max(0, index), 0, original ?? newTile(id));
  // A keyboard or single-column move changes the order. Explicit breaks
  // belong to positions in that order, never to the moving card.
  return original ? next.map((t, i) => withBreak(t, !!tiles[i].rowStart)) : next;
}
export function resize(tiles: HomeTile[], id: string, width: number, height?: number) {
  return packRows(
    tileRows(tiles).map((row) =>
      row.map((t) => {
        if (t.id !== id) return t;
        const size = snapSize(t, width, height ?? homeRows(t));
        if (size.width === t.width && size.height === homeRows(t)) return t;
        return { id, ...size };
      })
    )
  );
}
export function blankCard(widgets: HomeWidget[]): HomeWidget {
  let name = '自定义显示',
    n = 1;
  while (widgets.some((w) => w.name === name)) name = '自定义显示 ' + ++n;
  const id =
    'w-' +
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
      x.toString(16).padStart(2, '0')
    ).join('');
  return {
    id,
    name,
    dataset: '个人数据-' + id.slice(2, 12),
    messages: [],
    render: '',
    run: '',
    plans: [],
  };
}

// A display snapshot contains no editor state. Older v1 snapshots also
// contained revisions and dataset names. Ignore those on restoration.
export type HomeSnapshot = {
  tiles: HomeTile[];
  widgets: (Pick<HomeWidget, 'id' | 'name' | 'view' | 'error'> & { scene?: boolean })[];
};
export function homeSnapshot(desktop: HomeDesktop): HomeSnapshot {
  return {
    tiles: desktop.tiles,
    widgets: desktop.widgets.map(({ id, name, view, error, ui }) => ({
      id,
      name,
      ...(ui && view?.props !== undefined ? { scene: true } : {}),
      view: ui ? undefined : view,
      error,
    })),
  };
}
export function restoreSnapshot(snapshot: HomeSnapshot): HomeDesktop {
  return {
    tiles: snapshot.tiles,
    widgets: snapshot.widgets.map(({ id, name, view, error, scene }) => ({
      ...(scene ? { cachedScene: true } : {}),
      id,
      name,
      view,
      error,
      dataset: '',
      render: '',
      run: '',
      plans: [],
      messages: [],
    })),
    revision: '',
    datasets: [],
  };
}

export type Workspace = HomeDesktop & {
  studio?: { id: string; sid: string; revision: string; expected: string };
  imports: Record<string, unknown>;
  importBases: Record<string, string>;
  awaiting: Record<string, string>;
  credentials: Record<string, string>;
};
export const workspace = (desktop: HomeDesktop): Workspace => ({
  ...desktop,
  imports: {},
  importBases: {},
  awaiting: {},
  credentials: {},
});
// Publishing one widget must not implicitly commit or discard the layout
// that was being edited when the user opened the widget conversation.
export function mergePublishedWidget(saved: HomeDesktop, draft: Workspace, id: string): Workspace {
  const published = saved.widgets.find((w) => w.id === id);
  const priorIds = new Set(draft.widgets.map((w) => w.id));
  const widgets = draft.widgets.map((w) => (published && w.id === id ? published : w));
  if (published && !priorIds.has(id)) widgets.push(published);
  return {
    ...draft,
    widgets,
    revision: saved.revision,
    scheduleRevision: saved.scheduleRevision,
    datasets: saved.datasets,
  };
}

export const source = ({
  name,
  render,
  ui,
  run,
  plans,
  dataset,
  source,
}: HomeWidgetDefinition): HomeWidgetDefinition => ({
  name,
  render,
  ui,
  run,
  plans,
  dataset,
  source,
});
const spec = (w: HomeWidget) => ({ ...source(w), id: w.id, messages: w.messages });
export async function request<T>(
  user: string,
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  signal?: AbortSignal
): Promise<T> {
  const scope = viewScope(user);
  if (!scope) throw new Error('请重新登录');
  const response = await authenticatedFetch(
    getDaemonUrl().replace(/\/$/u, '') + '/home-widgets' + path,
    {
      method,
      signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Disco-Widget-Owner': user,
        'X-Disco-Widget-Tenant': encodeURIComponent(scope.tenant || 'default'),
      },
      body: body ? JSON.stringify(body) : undefined,
    }
  );
  const result = await response.json().catch(() => null);
  if (scope !== viewScope()) throw new Error('账号已变化');
  if (!response.ok || !result)
    throw Object.assign(new Error(result?.message ?? '暂时无法连接主页服务'), {
      status: response.status,
    });
  return result;
}
export const homeAPI = {
  read: (user: string, snapshot = false, display?: { width: number; dark: boolean }) => {
    const params =
      snapshot && display
        ? '&width=' + display.width + '&mode=' + (display.dark ? 'dark' : 'light')
        : '';
    return request<HomeDesktop & { initialFrames?: Record<string, string> }>(
      user,
      snapshot ? '?snapshot=1' + params : ''
    );
  },
  save: (user: string, d: Workspace) =>
    request<HomeDesktop>(
      user,
      '',
      {
        revision: d.revision,
        scheduleRevision: d.scheduleRevision,
        tiles: d.tiles,
        studio: d.studio,
        widgets: d.widgets.map(spec),
        imports: d.imports,
        importBases: d.importBases,
        credentials: d.credentials,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      },
      'PUT'
    ),
  confirmRebuild: (user: string, id: string, action: string, token: string) =>
    request<{ ok: boolean }>(user, '/confirm-rebuild', { id, action, token }),
  preview: (user: string, w: HomeWidget, data?: unknown) =>
    request<HomeWidgetView>(user, '/preview', { card: spec(w), data }),
};
