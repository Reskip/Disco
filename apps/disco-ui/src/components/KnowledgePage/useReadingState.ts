import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';

export type WikiRoute = {
  key: string;
  hash: string;
  push: (key: string, id?: string, hash?: string) => void;
  back: () => void;
};

export interface ReadingPosition {
  top?: number;
  paragraph?: number;
  delta?: number;
}

function newPage(hash?: string) {
  const position: ReadingPosition = {};
  if (hash && /^#p[1-9]\d*$/u.test(hash)) position.paragraph = Number(hash.slice(2)) - 1;
  // getRandomValues also works for local HTTP previews on phones.
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  return { id, values: new Map<string, unknown>(), position };
}

// Only a random key and the public route go into browser history. The actual
// snapshots live in this mounted account's tab, never in localStorage or the URL.
export function useWikiHistory<T>(
  route: WikiRoute | undefined,
  snapshot: T,
  restore: (s?: T) => void
) {
  const key = route?.key ?? '';
  const visits = useRef(
    new Map<string, { data: T; page: ReturnType<typeof newPage>; parent?: string }>()
  );
  const [page, setPage] = useState(() => newPage(route?.hash));
  const current = useRef(key);
  const observed = useRef(key);
  // Router transitions can coalesce PUSH + POP into a single render when a
  // reader goes back immediately. Remember the actual destination of POP.
  const popped = useRef<string | undefined>(undefined);
  const [, notifyPop] = useState(0);
  useLayoutEffect(() => {
    const onPop = (event: PopStateEvent) => {
      popped.current = event.state?.usr?.wikiVisit ?? event.state?.key ?? 'default';
      notifyPop((n) => n + 1);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useLayoutEffect(() => {
    if (!route) return;
    const store = visits.current;
    const pop = popped.current === key;
    if (pop) popped.current = undefined;
    if ((pop || observed.current !== key) && current.current !== key) {
      observed.current = key;
      current.current = key;
      const prior = store.get(key);
      if (prior) {
        setPage(prior.page);
        restore(prior.data);
        return;
      }
      const next = newPage(route.hash);
      setPage(next);
      store.set(key, { page: next, data: snapshot });
      restore();
      return;
    }
    if (key === current.current) observed.current = key;
    store.set(current.current, { ...store.get(current.current), page, data: snapshot });
  });

  const push = (id?: string, paragraph?: number) => {
    if (!route) return;
    const hash = paragraph !== undefined ? `#p${paragraph + 1}` : '';
    const next = newPage(hash);
    if (paragraph !== undefined) next.values = new Map(page.values);
    const visit = next.id;
    const store = visits.current;
    store.set(visit, { data: snapshot, page: next, parent: current.current });
    if (store.size > 100) store.delete(store.keys().next().value!);
    current.current = visit;
    setPage(next);
    popped.current = undefined;
    route.push(visit, id, hash);
  };
  const back = (matches?: (prior: T) => boolean) => {
    const parent = visits.current.get(current.current)?.parent;
    const visit = parent ? visits.current.get(parent) : undefined;
    if (!route || !visit || (matches && !matches(visit.data))) return false;
    route.back();
    return true;
  };
  return { page, push, back };
}

export const ReadingContext = createContext<{
  values: Map<string, unknown>;
  paragraph: (index: number) => void;
} | null>(null);

/** Keep controls in this tab's reading history, never in an account-independent storage key. */
export function useReadingState<T>(key: string, initial: T | (() => T)) {
  const values = useContext(ReadingContext)?.values;
  const [value, setValue] = useState<T>(() => {
    if (values?.has(key)) return values.get(key) as T;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  useLayoutEffect(() => {
    values?.set(key, value);
  }, [values, key, value]);
  return [value, setValue] as const;
}

export function useParagraphLink() {
  return useContext(ReadingContext)?.paragraph ?? (() => {});
}
