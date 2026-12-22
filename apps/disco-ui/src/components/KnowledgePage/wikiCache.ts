import type {
  KnowledgeEntryDetail,
  KnowledgeLibraryStatus,
  KnowledgeListResult,
  KnowledgeOverview,
} from '@disco/core/types';
import {
  dropView,
  dropViews,
  peekHeader,
  peekView,
  readView,
  saveHeader,
  viewScope,
  writeView,
} from '../../utils/viewCache';

// Store the directory once, independently of search pagination and the live worker state.
export const directoryKey = 'wiki:directory';
type Summary = NonNullable<KnowledgeLibraryStatus['processing']>['summary'];
export type ProgressSnapshot = Pick<Summary, 'state' | 'batch' | 'queueReason'>;

export function readProgress() {
  return peekHeader<ProgressSnapshot>('wiki:progress');
}

// The header must be available before the first paint, even on a deep link.
// Keep private conversation titles and diagnostics out of localStorage.
export function rememberProgress(summary?: Summary) {
  if (!summary) return void dropView('wiki:progress');
  const { state, queueReason, batch } = summary;
  const snapshot: ProgressSnapshot = {
    state,
    queueReason,
    batch: batch && { ...batch, current: undefined, next: undefined },
  };
  saveHeader('wiki:progress', snapshot, Date.now() + 60 * 60_000);
}
export const articleKey = (id: string) => 'wiki:entry:' + id;
export const caseTitleKey = (id: string) => 'wiki:case-title:' + id;
export const resultsKey = (query: string, offset: number) =>
  'wiki:search:' + JSON.stringify([query, offset]);

/** Use RAM before paint, or race IndexedDB against the request. A server response always wins. */
export function readWiki<T>(key: string, apply: (value: T) => void) {
  const scope = viewScope();
  let pending = true;
  const cached = peekView<T>(key);
  if (cached !== undefined) apply(cached);
  else if (scope) {
    void readView<T>(key).then((value) => {
      if (pending && scope === viewScope() && value !== undefined) apply(value);
    });
  }
  return () => {
    pending = false;
  };
}

export function visibleEdition(detail: KnowledgeEntryDetail, id: string, allowCase: boolean) {
  const entry = detail.entry;
  return (
    entry?.id === id &&
    entry.kind === 'note' &&
    !entry.needsReview &&
    !entry.historical &&
    (entry.edition?.kind === 'article' || (allowCase && entry.edition?.kind === 'case'))
  );
}

export function articleIds(overview: KnowledgeOverview) {
  const ids = new Set<string>();
  for (const row of overview.directory ?? []) {
    for (const link of row.links ?? [])
      if (link.kind === 'article') {
        ids.add(link.id);
        for (const c of link.chapters ?? []) ids.add(c.id);
      }
  }
  return ids;
}

export function restrictHits(result: KnowledgeListResult, overview: KnowledgeOverview) {
  const ids = articleIds(overview);
  return { entries: result.entries.filter((e) => ids.has(e.id)), total: result.total };
}

export function isMissing(error: unknown) {
  return [401, 403, 404, 410].includes(Number((error as { status?: number })?.status));
}

export function invalidateWikiEntry(id: string) {
  void dropView(articleKey(id));
  void dropView(caseTitleKey(id));
  void dropViews('wiki:search:');
}

export function rememberEdition(value: KnowledgeEntryDetail) {
  const id = value.entry.id;
  if (visibleEdition(value, id, true) && !value.page?.hasMore && !value.page?.offset) {
    void writeView(articleKey(id), value);
    if (value.entry.edition?.kind === 'case') void writeView(caseTitleKey(id), value.entry.title);
  } else invalidateWikiEntry(id);
}
