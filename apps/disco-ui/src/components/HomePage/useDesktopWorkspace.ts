import { defaultHomeTiles, type HomeDesktop, type HomeTile } from '@disco/core/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { dropViews, peekView, readView, viewScope, writeView } from '../../utils/viewCache';
import {
  type HomeSnapshot,
  homeAPI,
  homeSnapshot,
  mergePublishedWidget,
  restoreSnapshot,
  type Workspace,
  workspace,
} from './homeLayout';
import type { HomePageProps } from './types';
import { useTileDrag } from './useTileDrag';
export const baseHome: HomeDesktop = {
  revision: '',
  tiles: defaultHomeTiles(),
  widgets: [],
  datasets: [],
};
const cacheKey = 'home:desktop:1';

export function useDesktopWorkspace(
  page: HomePageProps,
  add: (id: string, tiles?: HomeTile[]) => void
) {
  const { client, connected, editingHome: editing } = page;
  const user = page.currentUser?.user_id ?? '';
  const scope = user ? viewScope(user) : undefined;
  const [saved, setSaved] = useState<HomeDesktop>(() => {
    const cache = scope && peekView<HomeSnapshot>(cacheKey);
    return cache ? restoreSnapshot(cache) : baseHome;
  });
  const previous = useRef(saved);
  const [draft, setDraft] = useState<Workspace>();
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const dark = useOptionalTheme()?.isDark ?? true;
  const history = useRef<{ undo: Workspace[]; redo: Workspace[] }>({ undo: [], redo: [] });

  const revision = useRef(0);
  const paused = (editing || !!page.studio) && ready;
  const hydrated = useRef(false);
  const refreshedAt = useRef(0);
  const d = draft ?? workspace(saved);
  const drag = useTileDrag(d.tiles, (tiles, id) => add(id, tiles));
  const gridRef = drag.grid;
  const editingReady = !!editing && ready && !busy;
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(workspace(saved));
  const apply = useCallback((data: HomeDesktop) => {
    hydrated.current = true;
    refreshedAt.current = Date.now();
    for (const old of previous.current.widgets) {
      if (
        !data.tiles.some((tile) => tile.id === old.id) ||
        !data.widgets.some((w) => w.id === old.id && w.ui)
      ) {
        void dropViews('home:scene:1:' + old.id + ':');
      }
    }
    previous.current = data;
    setSaved(data);
    setReady(true);
    setProblem('');
    // Cache just layout and last rendered output. Never persist source, model transcripts or tokens in the browser.
    void writeView(cacheKey, homeSnapshot(data));
  }, []);
  useEffect(() => {
    if (!scope || hydrated.current) return;
    let active = true;
    void readView<HomeSnapshot>(cacheKey).then((snapshot) => {
      if (snapshot && active && !hydrated.current && scope === viewScope()) {
        previous.current = restoreSnapshot(snapshot);
        setSaved(previous.current);
      }
    });
    return () => {
      active = false;
    };
  }, [scope]);
  useEffect(() => {
    if (!scope || !connected || !client || paused) return;
    let live = true,
      updated = false,
      loading = false;
    const load = async () => {
      if (loading || document.hidden) return;
      const generation = revision.current;
      loading = true;
      try {
        // On a cold visit use the server's last saved display before any
        // potentially expensive account queries. A warm visit already has it.
        const cold = attempt === 0 && !hydrated.current && !peekView(cacheKey);
        const width = (gridRef.current?.clientWidth ?? 0) - 4;
        const data = await homeAPI.read(
          user,
          cold,
          cold && width >= 220 ? { width, dark } : undefined
        );
        const valid = () => live && generation === revision.current && scope === viewScope();
        if (!valid()) return;
        if (cold && data.initialFrames) {
          for (const card of data.widgets) {
            const html = data.initialFrames[card.id];
            if (card.ui && html) Object.assign(card, { firstFrame: { html, dark } });
          }
        }
        const refresh =
          cold && data.widgets.some((w) => w.source && data.tiles.some((t) => t.id === w.id));
        if (refresh) {
          if (!peekView(cacheKey)) setSaved(data);
          const current = await homeAPI.read(user).catch(() => data);
          if (!valid()) return;
          apply(current);
        } else apply(data);
        updated = true;
      } catch (e) {
        if (live && !updated) setProblem((e as Error).message);
      } finally {
        loading = false;
      }
    };
    // Returning from a short edit should keep the current scene and poll
    // on its existing schedule, without fetching the entire desktop again.
    const remaining = refreshedAt.current + 60000 - Date.now();
    let timer = 0;
    const resume = window.setTimeout(
      () => {
        void load();
        timer = window.setInterval(load, 60000);
      },
      Math.max(0, Math.min(60000, remaining))
    );
    document.addEventListener('visibilitychange', load);
    return () => {
      live = false;
      window.clearTimeout(resume);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [scope, user, connected, client, paused, attempt, apply, dark, gridRef]);
  function change(next: Workspace) {
    if (JSON.stringify(next) === JSON.stringify(d)) return;
    history.current = { undo: [...history.current.undo.slice(-39), d], redo: [] };
    setDraft(next);
    setProblem('');
  }
  function travel(direction: 'undo' | 'redo') {
    if (busy) return;
    const h = history.current;
    const next = h[direction].pop();
    if (!next) return;
    h[direction === 'undo' ? 'redo' : 'undo'].push(d);
    setDraft(next);
    setProblem('');
    if (!next.tiles.some((t) => t.id === selected)) setSelected('');
  }
  function clear() {
    revision.current++;
    setDraft(undefined);
    setSelected('');
    setProblem('');
    history.current = { undo: [], redo: [] };
  }

  function refresh(reset = false) {
    refreshedAt.current = 0;
    if (reset) setReady(false);
    setAttempt((value) => value + 1);
  }
  async function persist(layout: Workspace, publishedId?: string) {
    setBusy(true);
    setProblem('');
    try {
      const next = await homeAPI.save(user, layout);
      clear();
      apply(next);
      if (publishedId) {
        if (draft) setDraft(mergePublishedWidget(next, draft, publishedId));
        setSelected(publishedId);
      }
      return true;
    } catch (e) {
      setProblem((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return {
    d,
    saved,
    ready,
    selected,
    setSelected,
    busy,
    setBusy,
    problem,
    setProblem,
    editingReady,
    dirty,
    change,
    travel,
    canUndo: !!history.current.undo.length,
    canRedo: !!history.current.redo.length,
    clear,
    drag,
    persist,
    refresh,
  };
}
