import type {
  KnowledgeEntry,
  KnowledgeEntryDetail,
  KnowledgeOrganization,
  KnowledgeOverview,
} from '@disco/core/types';
import { App as AntApp } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { viewScope } from '../../utils/viewCache';
import { knowledgeApi } from './knowledgeApi';
import { entryOrganization, errorMessage, hasSummaryFailure } from './knowledgePresentation';
import { useWikiHistory, type WikiRoute } from './useReadingState';
import {
  articleIds,
  articleKey,
  invalidateWikiEntry,
  isMissing,
  readWiki,
  rememberEdition,
  visibleEdition,
} from './wikiCache';

function isBeingOrganized(entry: KnowledgeEntry) {
  return Boolean(
    entry.summaryProgress ||
      hasSummaryFailure(entry) ||
      (entry.generation && ['queued', 'running', 'failed'].includes(entry.generation.state))
  );
}

function boundedReadingDetail(value: KnowledgeEntryDetail): KnowledgeEntryDetail {
  if (value.entry.edition || value.markdown.length <= 40_000 || value.page) return value;
  // Mutation responses contain the full saved document. Keep reading just as
  // bounded as a normal paginated request, including after an edit or review.
  const boundary = /[\uD800-\uDBFF]/u.test(value.markdown[39_999]) ? 39_999 : 40_000;
  return {
    ...value,
    markdown: value.markdown.slice(0, boundary),
    page: { offset: 0, totalChars: value.markdown.length, nextOffset: boundary, hasMore: true },
  };
}

type ReadingLocation = {
  offset: number;
  contentHash?: string;
  searchMatch?: KnowledgeEntry['searchMatch'];
  previousOffsets?: Array<[number, number]>;
};

type ReaderOptions<Filters extends { search: string }> = {
  entryId?: string | null;
  route?: WikiRoute;
  wiki: boolean;
  overview: KnowledgeOverview | null;
  liveDirectory: { current: KnowledgeOverview | null };
  filters: Filters;
  restoreFilters: (prior?: Filters) => void;
  onSaved: (scope: object | undefined, saved: KnowledgeEntryDetail) => void;
};

export function useKnowledgeReader<Filters extends { search: string }>({
  entryId,
  route,
  wiki,
  overview,
  liveDirectory,
  filters,
  restoreFilters,
  onSaved,
}: ReaderOptions<Filters>) {
  const { modal, message } = AntApp.useApp();
  const [selectedId, setSelectedId] = useState<string | null>(entryId || null);
  const [readingHistory, setReadingHistory] = useState<
    Array<{ id: string; title: string; location: ReadingLocation }>
  >([]);
  const initialLocationRef = useRef<{ id: string; location: ReadingLocation } | null>(null);
  const [readingMatch, setReadingMatch] = useState<KnowledgeEntry['searchMatch']>();
  const [readingNotice, setReadingNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<KnowledgeEntryDetail | null>(null);
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const [detailLoading, setDetailLoading] = useState(false);
  const [fullLoading, setFullLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [organization, setOrganization] = useState<KnowledgeOrganization>({
    topic: '未分类',
    level: 'knowledge',
    state: 'reviewed',
  });
  const [saving, setSaving] = useState(false);
  const detailRequestRef = useRef(0);
  const previousPageOffsetsRef = useRef(new Map<number, number>());
  const editingRef = useRef(editing);
  editingRef.current = editing || fullLoading;
  const dirty =
    editing &&
    (!detail
      ? Boolean(title || markdown)
      : title !== detail.entry.title ||
        markdown !== detail.markdown ||
        JSON.stringify(organization) !== JSON.stringify(entryOrganization(detail.entry)));

  const history = useWikiHistory(
    route,
    {
      selectedId,
      readingHistory,

      filters,
      reading: initialLocationRef.current,
    },
    (prior) => {
      if (editingRef.current || saving) return;
      if (!prior) {
        initialLocationRef.current = null;
        setSelectedId(entryId || null);

        restoreFilters();
        setReadingHistory([]);
        if (selectedId !== entryId) setDetail(null);
        return;
      }
      initialLocationRef.current = prior.reading;

      restoreFilters(prior.filters);
      setCreating(false);
      setReadingHistory(prior.readingHistory);
      setSelectedId(prior.selectedId);
      if (!prior.selectedId || prior.selectedId !== selectedId) setDetail(null);
    }
  );
  const routed = Boolean(route);
  useEffect(() => {
    if (routed) return;
    initialLocationRef.current = null;
    setSelectedId(entryId || null);
    setCreating(false);
    setReadingHistory([]);
  }, [entryId, routed]);

  // Validate old bookmarks before requesting any document body. Related cases
  // are reachable only via links in an article, never through a raw URL.
  const rootArticle = readingHistory[0]?.id ?? selectedId;
  const canOpenEntry =
    !wiki ||
    !rootArticle ||
    (overview &&
      (articleIds(overview).has(rootArticle) || overview.unlistedArticleIds?.includes(rootArticle)))
      ? true
      : liveDirectory.current
        ? false
        : undefined;
  useLayoutEffect(() => {
    if (!selectedId || canOpenEntry === undefined) return;
    if (!canOpenEntry) {
      setSelectedId(null);
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    const controller = new AbortController();
    const requestId = ++detailRequestRef.current;
    const scope = viewScope();
    const current = () =>
      !controller.signal.aborted && requestId === detailRequestRef.current && scope === viewScope();
    const location =
      initialLocationRef.current?.id === selectedId
        ? initialLocationRef.current.location
        : undefined;
    previousPageOffsetsRef.current = new Map(location?.previousOffsets);
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    setEditing(false);
    setFullLoading(false);
    setReadingMatch(location?.searchMatch);
    setReadingNotice(null);
    const display = (value: KnowledgeEntryDetail) => {
      setDetail((prior) =>
        prior?.entry.id === value.entry.id && JSON.stringify(prior) === JSON.stringify(value)
          ? prior
          : value
      );
      setTitle(value.entry.title);
      setMarkdown(value.markdown);
      setOrganization(entryOrganization(value.entry));
      setDetailLoading(false);
    };
    const key = articleKey(selectedId);
    const allowCase = !!location && rootArticle !== selectedId;
    const cancelRead = wiki
      ? readWiki<KnowledgeEntryDetail>(key, (value) => {
          if (
            current() &&
            visibleEdition(value, selectedId, allowCase) &&
            !value.page?.hasMore &&
            !value.page?.offset &&
            (!location?.contentHash || location.contentHash === value.contentHash)
          )
            display(value);
        })
      : undefined;
    const load = async () => {
      try {
        let value: KnowledgeEntryDetail;
        let changed = false;
        try {
          value = await knowledgeApi.detail(selectedId, controller.signal, {
            offset: location?.offset ?? 0,
            limit: 40_000,
            ...(location?.contentHash ? { contentHash: location.contentHash } : {}),
          });
        } catch (cause) {
          if (
            !location?.contentHash ||
            !(cause instanceof Error) ||
            !('status' in cause) ||
            cause.status !== 409 ||
            controller.signal.aborted
          ) {
            throw cause;
          }
          value = await knowledgeApi.detail(selectedId, controller.signal, {
            offset: 0,
            limit: 40_000,
          });
          changed = true;
        }
        if (!current()) return;
        // Edition ranges span the complete article. A partial response cannot
        // be used as the basis for citations, search anchors or figures.
        if (value.entry.edition && (value.page?.hasMore || value.page?.offset)) {
          const full = await knowledgeApi.detail(selectedId, controller.signal);
          if (!current()) return;
          if (value.contentHash !== full.contentHash) changed = true;
          value = full;
        }
        cancelRead?.();
        if (wiki && !visibleEdition(value, selectedId, allowCase)) {
          invalidateWikiEntry(selectedId);
          setSelectedId(null);
          setDetail(null);
          setDetailLoading(false);
          return;
        }
        if (changed) {
          previousPageOffsetsRef.current.clear();
          setReadingMatch(undefined);
          setReadingNotice('这份资料已有更新，已从头打开最新版本。');
        }
        if (wiki) rememberEdition(value);
        display(value);
      } catch (cause) {
        if (!current()) return;
        if (wiki && isMissing(cause)) {
          cancelRead?.();
          invalidateWikiEntry(selectedId);
          setDetail(null);
        }
        setDetailError(errorMessage(cause));
        setDetailLoading(false);
      }
    };
    void load();
    return () => {
      cancelRead?.();
      controller.abort();
    };
  }, [selectedId, rootArticle, canOpenEntry, wiki]);

  const generatingId =
    !editing && detail && isBeingOrganized(detail.entry) ? detail.entry.id : null;
  const generatingPageOffset = detail?.page?.offset ?? 0;
  // Bind the visibility listener to the committed page before a tab switch can
  // send an immediate refresh with the previous paragraph offset.
  useLayoutEffect(() => {
    if (!generatingId) return;
    const controller = new AbortController();
    let pending = false;
    let finished = false;
    const refresh = async () => {
      if (finished || pending || editingRef.current || document.visibilityState === 'hidden')
        return;
      pending = true;
      const requestId = detailRequestRef.current;
      try {
        const value = await knowledgeApi.detail(generatingId, controller.signal, {
          offset: generatingPageOffset,
          limit: 40_000,
        });
        if (
          controller.signal.aborted ||
          editingRef.current ||
          requestId !== detailRequestRef.current
        )
          return;
        const previous = detailRef.current;
        if (previous?.entry.id !== generatingId) return;
        // A visibility event can arrive before React tears down this effect.
        finished = !isBeingOrganized(value.entry);
        if (previous.contentHash !== value.contentHash) {
          previousPageOffsetsRef.current.clear();
          setReadingMatch(undefined);
          setReadingNotice('资料正文已更新，当前显示最新内容。');
          initialLocationRef.current = {
            id: value.entry.id,
            location: { offset: value.page?.offset ?? 0, contentHash: value.contentHash },
          };
        }
        setDetail(value);
        setTitle(value.entry.title);
        setMarkdown(value.markdown);
        setOrganization(entryOrganization(value.entry));
      } catch {
        /* Retain the last readable draft if the connection drops. */
      } finally {
        pending = false;
      }
    };
    const interval = window.setInterval(() => void refresh(), 5_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [generatingId, generatingPageOffset]);

  const discardDetail = useCallback(() => {
    ++detailRequestRef.current;
    setSelectedId(null);
    setCreating(false);
    setEditing(false);
    setFullLoading(false);
    setDetail(null);
    setDetailError(null);
    setReadingHistory([]);
    setReadingMatch(undefined);
    setReadingNotice(null);
    initialLocationRef.current = null;
    setDetailLoading(false);
  }, []);
  const closeDetail = useCallback(() => {
    if (saving) return;

    if (dirty) {
      modal.confirm({
        title: '放弃尚未保存的修改？',
        content: '关闭后，本次编辑的草稿不会保存。',
        okText: '放弃修改',
        cancelText: '继续编辑',
        onOk: discardDetail,
      });
    } else discardDetail();
  }, [dirty, modal, saving, discardDetail]);

  const startEditing = async () => {
    if (!detail || fullLoading || detailLoading) return;
    const requestId = ++detailRequestRef.current;
    editingRef.current = true;
    setFullLoading(true);
    setDetailError(null);
    try {
      const complete = await knowledgeApi.detail(detail.entry.id);
      if (requestId !== detailRequestRef.current) return;
      if (complete.page?.hasMore || (complete.page?.offset ?? 0) > 0) {
        throw new Error('未能加载完整原文，暂时无法编辑。请重试或下载完整原文。');
      }
      setDetail(complete);
      setTitle(complete.entry.title);
      setMarkdown(complete.markdown);
      setOrganization(entryOrganization(complete.entry));
      setEditing(true);
    } catch (cause) {
      if (requestId === detailRequestRef.current) setDetailError(errorMessage(cause));
    } finally {
      if (requestId === detailRequestRef.current) setFullLoading(false);
    }
  };

  const loadDetailPage = async (pageOffset: number, fromStart = false) => {
    if (!detail || detailLoading || fullLoading) return;
    const requestId = ++detailRequestRef.current;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const value = await knowledgeApi.detail(detail.entry.id, undefined, {
        offset: pageOffset,
        limit: 40_000,
        contentHash: detail.contentHash,
      });
      if (requestId !== detailRequestRef.current) return;
      if (value.page && value.page.offset > (detail.page?.offset ?? 0)) {
        previousPageOffsetsRef.current.set(value.page.offset, detail.page?.offset ?? 0);
      }
      setDetail(value);
      if (fromStart) {
        setReadingMatch(undefined);
        setReadingNotice(null);
      }
    } catch (cause) {
      if (requestId === detailRequestRef.current) setDetailError(errorMessage(cause));
    } finally {
      if (requestId === detailRequestRef.current) setDetailLoading(false);
    }
  };

  const save = async () => {
    if (!title.trim() || saving || (!creating && !detail)) return;
    if (detail?.page?.hasMore || (detail?.page?.offset ?? 0) > 0) {
      setDetailError('原文尚未完整加载，无法保存。请重新打开编辑。');
      return;
    }
    setSaving(true);
    setDetailError(null);
    const scope = viewScope();
    try {
      const metadata = { ...organization, topic: organization.topic.trim() || '未分类' };
      const saved = !detail
        ? await knowledgeApi.create(title.trim(), markdown, metadata)
        : await knowledgeApi.save(
            detail!.entry.id,
            title.trim(),
            markdown,
            detail!.entry.updatedAt,
            metadata
          );
      onSaved(scope, saved);
      setDetail(boundedReadingDetail(saved));
      setTitle(saved.entry.title);
      setMarkdown(saved.markdown);
      setOrganization(entryOrganization(saved.entry));
      setEditing(false);

      // Keep a newly created note in this drawer without a second detail request.
      void message.success('已保存，人工修改不会被自动总结覆盖');
    } catch (cause) {
      setDetailError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const confirmReviewed = async () => {
    if (!detail || saving || detailLoading || fullLoading) return;
    setSaving(true);
    setDetailError(null);
    const scope = viewScope();
    try {
      const complete = await knowledgeApi.detail(detail.entry.id);
      if (complete.page?.hasMore || (complete.page?.offset ?? 0) > 0) {
        throw new Error('未能加载完整原文，暂时无法确认。请重试。');
      }
      if (complete.contentHash !== detail.contentHash) {
        throw new Error('这份资料已有新修改，请重新打开并阅读最新内容后再确认。');
      }
      const saved = await knowledgeApi.save(
        complete.entry.id,
        complete.entry.title,
        complete.markdown,
        complete.entry.updatedAt,
        { ...entryOrganization(complete.entry), state: 'reviewed' }
      );
      onSaved(scope, saved);
      setDetail(boundedReadingDetail(saved));
      setOrganization(entryOrganization(saved.entry));

      void message.success('已确认，由你维护，自动整理不会覆盖');
    } catch (cause) {
      setDetailError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };
  const openEntry = (id: string, match?: KnowledgeEntry['searchMatch'], fromStart = false) => {
    if (wiki) history.push(id, match?.paragraph);
    initialLocationRef.current = {
      id,
      location:
        match && Number.isFinite(match.offset) && match.offset >= 0 && match.contentHash
          ? {
              offset: fromStart ? 0 : match.offset,
              contentHash: match.contentHash,
              searchMatch: match,
            }
          : { offset: 0 },
    };
    setCreating(false);
    setReadingHistory([]);
    setSelectedId(id);
  };
  const openSource = (id: string, match?: KnowledgeEntry['searchMatch']) => {
    if (!detail || editingRef.current || saving || id === detail.entry.id) return;
    if (wiki) history.push(id);
    setReadingHistory((history) => [
      ...history,
      {
        id: detail.entry.id,
        title: detail.entry.title,
        location: {
          offset: detail.page?.offset ?? 0,
          contentHash: detail.contentHash,
          searchMatch: readingMatch,
          previousOffsets: [...previousPageOffsetsRef.current],
        },
      },
    ]);
    initialLocationRef.current = {
      id,
      location: match
        ? { offset: match.offset, contentHash: match.contentHash, searchMatch: match }
        : { offset: 0 },
    };
    setCreating(false);
    setSelectedId(id);
  };
  const returnToPreviousEntry = () => {
    const previous = readingHistory.at(-1);
    if (!previous || editingRef.current || saving) return;
    if (wiki && history.back()) return;
    setReadingHistory((history) => history.slice(0, -1));
    initialLocationRef.current = { id: previous.id, location: previous.location };
    setCreating(false);
    setSelectedId(previous.id);
  };
  const returnToList = () => {
    // A sidebar selection can start inside a different article or a filtered
    // search. The in-page link must lead to the list its label describes.
    if (
      history.back(
        (prior) => !prior.selectedId && prior.filters.search.trim() === filters.search.trim()
      )
    )
      return;
    if (route && entryId) history.push();
    closeDetail();
  };

  function startDraft(topic: string, template?: KnowledgeEntryDetail) {
    ++detailRequestRef.current;
    setSelectedId(null);
    setCreating(true);
    setDetailLoading(false);
    setFullLoading(false);
    setDetailError(null);
    setDetail(template ?? null);
    setTitle(template?.entry.title ?? '');
    setMarkdown(template?.markdown ?? '');
    // Only user-authored templates and new notes default to reviewed on save.
    setOrganization(
      template
        ? { ...entryOrganization(template.entry), state: 'reviewed' }
        : { topic: topic === 'all' ? '未分类' : topic, level: 'knowledge', state: 'reviewed' }
    );
    setEditing(true);
  }
  function cancelEditing() {
    setEditing(false);
    setDetailError(null);
  }
  const previousPageOffset =
    previousPageOffsetsRef.current.get(detail?.page?.offset ?? 0) ??
    Math.max(0, (detail?.page?.offset ?? 0) - 40_000);

  return {
    history,
    selectedId,
    readingHistory,
    readingMatch,
    readingNotice,
    detail,
    creating,
    editing,
    dirty,
    saving,
    detailLoading,
    fullLoading,
    detailError,
    title,
    setTitle,
    markdown,
    setMarkdown,
    organization,
    setOrganization,
    startEditing,
    loadDetailPage,
    save,
    confirmReviewed,
    closeDetail,
    openEntry,
    openSource,
    returnToPreviousEntry,
    returnToList,
    startDraft,
    cancelEditing,
    previousPageOffset,
    discardDetail,
  };
}
