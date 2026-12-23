import {
  ArrowLeftOutlined,
  CloseOutlined,
  DeleteOutlined,
  FileTextOutlined,
  FilterOutlined,
  MoreOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type {
  KnowledgeEntry,
  KnowledgeEntryDetail,
  KnowledgeLibraryStatus,
  KnowledgeListOptions,
  KnowledgeListResult,
  KnowledgeOverview,
} from '@disco/core/types';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Checkbox,
  Dropdown,
  Empty,
  Flex,
  Input,
  List,
  Modal,
  Pagination,
  Segmented,
  Select,
  Skeleton,
  Space,
  Tag,
  Typography,
  theme,
} from 'antd';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { dropView, dropViews, viewScope, writeView } from '../../utils/viewCache';
import { EditionReader } from './KnowledgeEdition';
import { KnowledgeEntryDrawer } from './KnowledgeEntryDrawer';
import { KnowledgeImportActions } from './KnowledgeImportActions';
import { EmptyKnowledgeDirectory, KnowledgeCuration, KnowledgeProgress } from './KnowledgeProgress';
import { KnowledgeWiki } from './KnowledgeWiki';
import { knowledgeApi } from './knowledgeApi';
import {
  entryOrganization,
  entrySnippetText,
  errorMessage,
  formatDate,
  GENERATION_LABELS,
  hasSummaryFailure,
  INDEX_LABELS,
  LEVEL_LABELS,
  MATERIAL_LABELS,
  PARSE_LABELS,
  PROCESSING_DESCRIPTIONS,
  PROCESSING_LABELS,
  SOURCE_LABELS,
} from './knowledgePresentation';
import { useKnowledgeReader } from './useKnowledgeReader';
import { ReadingContext, type WikiRoute } from './useReadingState';
import {
  articleIds,
  directoryKey,
  invalidateWikiEntry,
  isMissing,
  readProgress,
  readWiki,
  rememberEdition,
  rememberProgress,
  restrictHits,
  resultsKey,
} from './wikiCache';
import { wikiPath } from './wikiPath';

type PageProps = {
  accountMenu?: ReactNode;
  mobile?: boolean;
  entryId?: string | null;
  route?: WikiRoute;
  onGoHome: () => void;
};

export function KnowledgePage(props: PageProps) {
  return <KnowledgeWorkspace {...props} initialView="wiki" />;
}

// Internal library tools are deliberately separate from the public encyclopedia route.
export function KnowledgeMaterials(props: PageProps) {
  return <KnowledgeWorkspace {...props} initialView="sources" />;
}

function KnowledgeWorkspace({
  accountMenu,
  mobile = false,
  entryId,
  route,
  onGoHome,
  initialView,
}: PageProps & { initialView: 'wiki' | 'sources' }) {
  const { token } = theme.useToken();
  const { modal, message } = AntApp.useApp();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [view, setView] = useState<'wiki' | 'notes' | 'sources'>(initialView);
  const wiki = view === 'wiki';
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [material, setMaterial] = useState<'all' | 'conversation' | 'document' | 'image' | 'file'>(
    'all'
  );
  const [reviewState, setReviewState] = useState<'all' | 'draft' | 'reviewed'>('all');
  const [processing, setProcessing] = useState<'all' | keyof typeof PROCESSING_LABELS>('all');
  const [topic, setTopic] = useState('all');
  const [includeHistory, setIncludeHistory] = useState(false);
  const [overview, setOverview] = useState<KnowledgeOverview | null>(null);
  const liveDirectory = useRef<KnowledgeOverview | null>(null);
  const [selection, setSelection] = useState<Map<string, string>>(new Map());
  const [organizeMode, setOrganizeMode] = useState<'manual' | 'automatic' | null>(null);
  const [organizeTitle, setOrganizeTitle] = useState('');
  const [organizeTopic, setOrganizeTopic] = useState('');
  const [organizing, setOrganizing] = useState(false);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<KnowledgeListResult | null>(null);
  const [status, setStatus] = useState<KnowledgeLibraryStatus | null>(null);
  const [initialProgress] = useState(() => (wiki ? readProgress() : undefined));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // An upstream deletion can withdraw several published pages. A saved article
  // can also change its title and search matches without changing its body.
  const invalidateCatalog = (scope: object | undefined, saved?: KnowledgeEntryDetail) => {
    if (scope !== viewScope()) return;
    liveDirectory.current = null;
    if (!saved?.entry.edition) {
      void dropViews('wiki:');
      return;
    }
    void dropView(directoryKey);
    void dropViews('wiki:search:');
    rememberEdition(saved);
  };

  const {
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
  } = useKnowledgeReader({
    entryId,
    route,
    wiki,
    overview,
    liveDirectory,
    filters: {
      search,
      offset,
      view,
      source,
      material,
      reviewState,
      processing,
      topic,
      includeHistory,
    },
    restoreFilters(prior) {
      if (!prior) {
        setView('wiki');
        setSearch('');
        setQuery('');
        setOffset(0);
        return;
      }
      setSource(prior.source);
      setMaterial(prior.material);
      setReviewState(prior.reviewState);
      setProcessing(prior.processing);
      setTopic(prior.topic);
      setIncludeHistory(prior.includeHistory);
      setView(prior.view);
      setSearch(prior.search);
      setQuery(prior.search.trim());
      setOffset(prior.offset);
    },
    onSaved(scope, saved) {
      invalidateCatalog(scope, saved);
      setRevision((value) => value + 1);
    },
  });
  useEffect(() => {
    if (query === search.trim()) return;
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search, query]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A completed mutation invalidates the list and status together.
  useLayoutEffect(() => {
    const controller = new AbortController();
    const scope = viewScope();
    const current = () => !controller.signal.aborted && scope === viewScope();
    let pending = false;
    let pollMs = 15_000;
    let displayed = wiki ? liveDirectory.current : null;
    let hits: KnowledgeListResult | undefined;
    const applyCached = () => {
      if (!current() || !displayed || (query && !hits)) return;
      setResult(query && hits ? restrictHits(hits, displayed) : { entries: [], total: 0 });
      setLoading(false);
    };
    setLoading(true);
    const cancelDirectory =
      wiki && !displayed
        ? readWiki<KnowledgeOverview>(directoryKey, (saved) => {
            if (!current()) return;
            displayed = saved;
            setOverview(saved);
            applyCached();
          })
        : undefined;
    const cancelHits =
      wiki && query
        ? readWiki<KnowledgeListResult>(resultsKey(query, offset), (saved) => {
            hits = saved;
            applyCached();
          })
        : undefined;
    if (!cancelDirectory && displayed && !query) applyCached();
    const cancelReads = () => {
      cancelDirectory?.();
      cancelHits?.();
    };
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      const filters: KnowledgeListOptions = {
        ...(wiki
          ? { kind: 'note', edition: 'wiki', sort: 'curated' }
          : view === 'notes'
            ? {
                kind: 'note',
                sort: 'curated',
                ...(processing === 'all' ? { noteType: 'personal' } : {}),
                ...(reviewState !== 'all' ? { reviewState } : {}),
              }
            : {
                level: 'source',
                ...(material !== 'all' ? { materialType: material } : {}),
                includeHistory,
              }),
        ...(topic !== 'all' ? { topic } : {}),
        ...(processing !== 'all' ? { processing } : {}),
      };
      try {
        const catalog = await knowledgeApi.catalog(
          query,
          source,
          offset,
          controller.signal,
          filters
        );
        if (!current()) return;
        cancelReads();
        const list = { entries: catalog.entries, total: catalog.total };
        if (wiki) {
          // The directory is complete even on a filtered page. Use the server's
          // current membership to retire deleted or unpublished articles.
          if (displayed) {
            const next = articleIds(catalog.overview);
            for (const id of articleIds(displayed)) {
              if (!next.has(id)) invalidateWikiEntry(id);
            }
          }
          const changed = JSON.stringify(displayed) !== JSON.stringify(catalog.overview);
          if (changed) {
            void writeView(directoryKey, catalog.overview);
          }
          displayed = liveDirectory.current = changed
            ? catalog.overview
            : (displayed ?? catalog.overview);
          if (query && JSON.stringify(hits) !== JSON.stringify(list)) {
            hits = list;
            void writeView(resultsKey(query, offset), list);
          }
        }
        setResult(list);
        setStatus(catalog.status);
        setOverview(displayed ?? catalog.overview);
        const summary = catalog.status.processing?.summary;
        if (wiki) rememberProgress(summary);
        const busy = summary?.batch
          ? summary.batch.state === 'running' || summary.batch.state === 'checking'
          : summary && (summary.pending || summary.active || summary.failed);
        pollMs = wiki && busy ? 5000 : 15_000;
        setError(null);
      } catch (cause) {
        if (!current()) return;
        if (wiki && isMissing(cause)) {
          cancelReads();
          void dropViews('wiki:');
          displayed = liveDirectory.current = null;

          discardDetail();
          setStatus(null);
          setOverview(null);
          setResult(null);
        }
        setError(errorMessage(cause));
      } finally {
        if (current()) setLoading(false);
        pending = false;
      }
    };
    let interval: number | undefined;
    const poll = async () => {
      await refresh();
      if (!controller.signal.aborted) interval = window.setTimeout(() => void poll(), pollMs);
    };
    void poll();
    const onVisible = () => void refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelReads();
      controller.abort();
      window.clearTimeout(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [
    query,
    source,
    offset,
    revision,
    view,
    wiki,
    material,
    reviewState,
    processing,
    topic,
    includeHistory,

    discardDetail,
  ]);

  const removeEntry = (entry: KnowledgeEntry) => {
    const scope = viewScope();
    modal.confirm({
      title: `从知识库删除“${entry.title}”？`,
      content: (
        <Space orientation="vertical">
          <Typography.Text>
            将删除这份知识库归档及其检索索引。原会话和原始资料不受影响。
          </Typography.Text>
          <Typography.Text>后续自动同步不会重新导入这份记录。</Typography.Text>
          {entry.edition?.kind !== 'article' && (
            <Typography.Text>
              依赖它的自动词条会先撤下。人工维护的内容保留，核对前不再自动引用。
            </Typography.Text>
          )}
          {entry.humanEdited && (
            <Typography.Text type="warning">这份资料包含人工编辑的内容。</Typography.Text>
          )}
        </Space>
      ),
      okText: '删除知识库记录',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setDeletingId(entry.id);
        try {
          await knowledgeApi.remove(entry.id);
          invalidateCatalog(scope);
          setSelection((previous) => {
            const next = new Map(previous);
            next.delete(entry.id);
            return next;
          });

          if (detail?.entry.id === entry.id) discardDetail();
          setOffset(0);
          setRevision((value) => value + 1);
          void message.success('已从知识库删除');
        } catch (cause) {
          void message.error(errorMessage(cause));
          throw cause;
        } finally {
          setDeletingId(null);
        }
      },
    });
  };

  const hasActiveFilters = Boolean(
    query ||
      source !== 'all' ||
      topic !== 'all' ||
      processing !== 'all' ||
      (view === 'notes' ? reviewState !== 'all' : material !== 'all' || includeHistory)
  );
  const clearFilters = () => {
    setSearch('');
    setQuery('');
    setSource('all');
    setTopic('all');
    setMaterial('all');
    setReviewState('all');
    setProcessing('all');
    setIncludeHistory(false);
    setOffset(0);
  };
  const showIndex = () => {
    if (selectedId || search || query || offset) history.push();
    closeDetail();
    clearFilters();
  };
  const changeView = (value: 'notes' | 'sources' | 'wiki') => {
    if (value === 'wiki' && history.back()) return;
    if (wiki) history.push();
    clearFilters();
    closeDetail();
    setFiltersOpen(false);
    setShowTools(false);
    setView(value);
    setResult(null);
    setRevision((v) => v + 1);
  };
  const showProcessing = (
    nextView: 'notes' | 'sources',
    nextProcessing: keyof typeof PROCESSING_LABELS
  ) => {
    if (wiki) history.push();
    clearFilters();
    closeDetail();
    setView(nextView);
    setProcessing(nextProcessing);
    setResult(null);
    setRevision((value) => value + 1);
  };
  const startOrganizing = (mode: 'manual' | 'automatic') => {
    setOrganizeTitle('');
    setOrganizeTopic(topic === 'all' ? '' : topic);
    setOrganizeMode(mode);
  };
  const organize = async () => {
    if (!organizeMode || !selection.size || organizing) return;
    setOrganizing(true);
    try {
      const mode = organizeMode;
      const saved = await knowledgeApi.organize({
        entryIds: [...selection.keys()],
        title: organizeTitle.trim() || undefined,
        topic: organizeTopic.trim() || undefined,
        mode,
      });
      setOrganizeMode(null);
      setSelection(new Map());
      setView('notes');
      setOffset(0);
      setResult(null);
      setSource('all');
      setTopic('all');

      setReviewState('all');
      setProcessing('all');
      setSearch('');
      setQuery('');
      setRevision((value) => value + 1);
      if (mode === 'manual') {
        startDraft(topic, saved);
      } else {
        openEntry(saved.entry.id);
        void message.success('已加入后台整理队列，完成后可在我的笔记中审阅');
      }
    } catch (cause) {
      void message.error(errorMessage(cause));
    } finally {
      setOrganizing(false);
    }
  };
  const visibleEntries = result?.entries ?? [];

  const ready = !!status || !!error || (wiki && !!overview);
  const selectedVisibleCount = visibleEntries.filter((entry) => selection.has(entry.id)).length;
  const filterStyle = {
    minWidth: 130,
    flex: mobile ? '1 1 130px' : undefined,
    fontSize: mobile ? 16 : undefined,
  };

  const inline =
    wiki &&
    selectedId &&
    !creating &&
    detail?.entry.id === selectedId &&
    !detail.entry.needsReview &&
    !!detail.entry.edition &&
    !detail.page?.hasMore &&
    !detail.page?.offset;
  const fromWiki = wiki && selectedId && !creating;
  const previous = readingHistory.at(-1);
  const inlineReader = fromWiki ? (
    <div className="kw-reading">
      <Flex className="kw-breadcrumb" justify="space-between">
        <Button
          size="small"
          type="link"
          style={{
            paddingInline: 0,
            maxWidth: '80%',
            whiteSpace: 'normal',
            textAlign: 'left',
            height: 'auto',
          }}
          icon={<ArrowLeftOutlined />}
          onClick={previous ? returnToPreviousEntry : returnToList}
        >
          {previous ? previous.title : query ? '搜索结果' : '知识目录'}
        </Button>
        {inline && detail && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'edit', label: '编辑', onClick: () => void startEditing() },
                ...(detail.entry.organization?.state === 'draft'
                  ? [
                      {
                        key: 'confirm',
                        label: '确认并人工维护',
                        onClick: () => void confirmReviewed(),
                      },
                    ]
                  : []),
                {
                  key: 'download',
                  label: '下载 Markdown',
                  onClick: () =>
                    void knowledgeApi
                      .downloadMarkdown(detail.entry.id, detail.entry.title)
                      .catch((cause) => message.error(errorMessage(cause))),
                },
                {
                  key: 'delete',
                  label: '删除知识库记录',
                  danger: true,
                  onClick: () => removeEntry(detail.entry),
                },
              ],
            }}
          >
            <Button
              size="small"
              type="text"
              aria-label="更多操作"
              icon={<MoreOutlined />}
              disabled={saving || fullLoading}
            />
          </Dropdown>
        )}
      </Flex>
      {detailError && <Alert type="error" title={detailError} />}
      {readingNotice && <Alert type="info" title={readingNotice} />}
      {inline && detail ? (
        <ReadingContext.Provider
          value={{
            values: history.page.values,
            paragraph: (i) => history.push(detail.entry.id, i),
          }}
        >
          <EditionReader
            directory={overview?.directory}
            key={detail.entry.id + detail.contentHash + history.page.id}
            detail={detail}
            open={openSource}
            match={
              route &&
              (history.page.position.top != null ||
                (history.page.position.paragraph != null &&
                  history.page.position.paragraph !== readingMatch?.paragraph))
                ? undefined
                : readingMatch
            }
          />
        </ReadingContext.Provider>
      ) : (
        !detailError &&
        (detail?.entry.id === selectedId ? (
          <Alert type="warning" title="此词条暂不可用。" />
        ) : (
          <Skeleton active />
        ))
      )}
    </div>
  ) : null;
  return (
    <>
      {wiki ? (
        <KnowledgeWiki
          readerId={inline && selectedId ? selectedId : undefined}
          activeId={
            detail?.entry.id === selectedId && detail?.entry.edition?.kind === 'case'
              ? readingHistory.at(-1)?.id
              : (selectedId ?? undefined)
          }
          position={route ? history.page.position : undefined}
          mobile={mobile}
          items={overview?.directory ?? []}
          domainIcons={overview?.domainIcons}
          showIndex={showIndex}
          emptyState={status && <EmptyKnowledgeDirectory status={status} />}
          progress={
            <KnowledgeCuration
              status={status}
              cached={initialProgress}
              mobile={mobile}
              stale={!!error}
            />
          }
          notice={
            error ? <Alert type="warning" title={error} /> : !ready ? <Skeleton active /> : null
          }
          search={search}
          setSearch={(s) => {
            if (selectedId || (!search && s)) history.push();
            if (selectedId) closeDetail();
            setSearch(s);
          }}
          query={query}
          result={result}
          loading={loading}
          offset={offset}
          setOffset={(n) => {
            history.push();
            setOffset(n);
          }}
          open={openEntry}
          openFromTree={(id) => {
            clearFilters();
            openEntry(id);
          }}
          reader={inlineReader}
          goHome={onGoHome}
          accountMenu={accountMenu}
        />
      ) : (
        <div style={{ height: '100%', overflowY: 'auto' }}>
          <main
            style={{
              maxWidth: 1024,
              margin: '0 auto',
              padding: mobile ? token.padding : token.paddingXL,
            }}
          >
            <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
              <Flex align="center" gap={token.marginSM} wrap justify="space-between">
                <Button
                  type="text"
                  aria-label="返回百科"
                  icon={<ArrowLeftOutlined />}
                  onClick={() => changeView('wiki')}
                >
                  返回百科
                </Button>
                <Space>
                  <Button onClick={() => setShowTools((v) => !v)} aria-expanded={showTools}>
                    导入与导出
                  </Button>
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    aria-label="新建笔记"
                    onClick={() => startDraft(topic)}
                  >
                    {mobile ? '新建' : '新建笔记'}
                  </Button>
                </Space>
              </Flex>
              {showTools && (
                <KnowledgeImportActions
                  onChanged={() => setRevision((value) => value + 1)}
                  onViewSources={() => {
                    changeView('sources');
                  }}
                />
              )}
              <Flex wrap gap={token.marginSM} align="center">
                <Segmented
                  aria-label="资料视图"
                  value={view}
                  onChange={changeView}
                  options={[
                    {
                      value: 'sources',
                      label: '原始资料' + (overview ? ' ' + overview.counts.source : ''),
                    },
                    { value: 'notes', label: '我的笔记' },
                  ]}
                />
                <Input
                  value={search}
                  allowClear
                  prefix={<SearchOutlined />}
                  placeholder={view === 'sources' ? '搜索原始资料' : '搜索我的笔记'}
                  aria-label="搜索知识库"
                  onChange={(e) => setSearch(e.target.value)}
                  style={{ flex: '1 1 180px', fontSize: mobile ? 16 : undefined }}
                />
                <Button
                  icon={<FilterOutlined />}
                  aria-expanded={filtersOpen}
                  aria-label="筛选"
                  onClick={() => setFiltersOpen((v) => !v)}
                >
                  筛选
                </Button>
                {hasActiveFilters && (
                  <Button size="small" type="link" onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
              </Flex>
              {filtersOpen && (
                <>
                  {status && (
                    <KnowledgeProgress
                      status={status}
                      mobile={mobile}
                      issues={overview?.issues}
                      onShowProcessing={showProcessing}
                    />
                  )}
                  <Flex wrap gap={token.marginSM} align="center">
                    <Select
                      aria-label="知识主题"
                      value={topic}
                      onChange={(value) => {
                        setTopic(value);
                        setOffset(0);
                      }}
                      style={filterStyle}
                      showSearch
                      optionFilterProp="label"
                      options={[
                        { value: 'all', label: '全部主题' },
                        ...(
                          (view === 'notes' ? overview?.noteTopics : undefined) ??
                          overview?.topics ??
                          []
                        ).map((item) => ({
                          value: item.topic,
                          label: `${item.topic} (${item.count})`,
                        })),
                      ]}
                    />
                    <Select
                      aria-label="资料来源"
                      value={source}
                      onChange={(value) => {
                        setSource(value);
                        setOffset(0);
                      }}
                      style={filterStyle}
                      options={[
                        { value: 'all', label: '全部来源' },
                        ...Object.entries(SOURCE_LABELS).map(([value, label]) => ({
                          value,
                          label,
                        })),
                      ]}
                    />
                    {view === 'notes' ? (
                      <Select
                        aria-label="审阅状态"
                        value={reviewState}
                        onChange={(value) => {
                          setReviewState(value);
                          setOffset(0);
                        }}
                        style={filterStyle}
                        options={[
                          { value: 'all', label: '全部状态' },
                          { value: 'draft', label: '待审阅' },
                          { value: 'reviewed', label: '已确认' },
                        ]}
                      />
                    ) : (
                      <Select
                        aria-label="资料类型"
                        value={material}
                        onChange={(value) => {
                          setMaterial(value);
                          setOffset(0);
                        }}
                        style={filterStyle}
                        options={[
                          { value: 'all', label: '全部类型' },
                          ...(['conversation', 'document', 'image', 'file'] as const).map(
                            (value) => ({
                              value,
                              label: MATERIAL_LABELS[value],
                            })
                          ),
                        ]}
                      />
                    )}
                    <Select
                      aria-label="处理状态"
                      popupMatchSelectWidth={mobile ? 220 : undefined}
                      value={processing}
                      onChange={(value) => {
                        setProcessing(value);
                        setOffset(0);
                      }}
                      style={filterStyle}
                      options={[
                        { value: 'all', label: '全部处理状态' },
                        ...Object.entries(PROCESSING_LABELS)
                          .filter(
                            ([value]) =>
                              view === 'sources' ||
                              value === 'index_error' ||
                              value === 'summary_error'
                          )
                          .map(([value, label]) => ({ value, label })),
                      ]}
                    />
                  </Flex>
                  {view === 'sources' && (
                    <Checkbox
                      checked={includeHistory}
                      onChange={(event) => {
                        setIncludeHistory(event.target.checked);
                        setOffset(0);
                      }}
                    >
                      包含修复前的历史副本
                    </Checkbox>
                  )}
                </>
              )}
              {processing !== 'all' && (
                <Typography.Text type="secondary">
                  {PROCESSING_DESCRIPTIONS[processing]}
                </Typography.Text>
              )}
              {error && (
                <Alert type="warning" showIcon title={error} description="连接恢复后会自动重试。" />
              )}
              <Card styles={{ body: { padding: '0 16px' } }}>
                <Flex
                  wrap
                  justify="space-between"
                  align="center"
                  gap={token.marginSM}
                  style={{ paddingBlock: token.paddingSM }}
                >
                  <Space>
                    <Checkbox
                      aria-label="选择本页资料"
                      disabled={!visibleEntries.length}
                      checked={
                        Boolean(visibleEntries.length) &&
                        selectedVisibleCount === visibleEntries.length
                      }
                      indeterminate={
                        selectedVisibleCount > 0 && selectedVisibleCount < visibleEntries.length
                      }
                      onChange={(event) =>
                        setSelection((previous) => {
                          const next = new Map(previous);
                          for (const entry of visibleEntries) {
                            if (event.target.checked) next.set(entry.id, entry.title);
                            else next.delete(entry.id);
                          }
                          return next;
                        })
                      }
                    />
                    <Typography.Text type="secondary">
                      {selection.size ? `已选 ${selection.size} 份` : `共 ${result?.total ?? 0} 份`}
                    </Typography.Text>
                    {!!selection.size && (
                      <Button type="link" onClick={() => setSelection(new Map())}>
                        清空选择
                      </Button>
                    )}
                  </Space>
                  {!!selection.size && (
                    <Space wrap>
                      <Button disabled={!selection.size} onClick={() => startOrganizing('manual')}>
                        人工整理
                      </Button>
                      <Button
                        disabled={!selection.size}
                        onClick={() => startOrganizing('automatic')}
                      >
                        自动整理所选
                      </Button>
                    </Space>
                  )}
                </Flex>
                {loading && !result ? (
                  <Skeleton
                    active
                    paragraph={{ rows: 6 }}
                    style={{ paddingBlock: token.paddingLG }}
                  />
                ) : (
                  <List
                    loading={loading}
                    dataSource={result?.entries ?? []}
                    locale={{
                      emptyText: error ? (
                        <Empty description="资料暂时无法加载" />
                      ) : (
                        <Empty
                          description={
                            hasActiveFilters
                              ? '没有找到匹配的资料'
                              : view === 'notes'
                                ? '这里会显示你新建的笔记和主动整理的草稿。'
                                : '历史会话将在后台同步，也可以增加本地资料。'
                          }
                        >
                          <Space wrap>
                            {view === 'notes' && (
                              <Button onClick={() => changeView('sources')}>查看原始资料</Button>
                            )}
                          </Space>
                        </Empty>
                      ),
                    }}
                    renderItem={(entry) => {
                      const metadata = entryOrganization(entry);
                      const snippet = entrySnippetText(entry);
                      const preview = query
                        ? snippet || metadata.summary
                        : metadata.summary || snippet;
                      return (
                        <List.Item>
                          <Flex
                            style={{ width: '100%', minWidth: 0 }}
                            gap={token.marginSM}
                            align="flex-start"
                          >
                            <Checkbox
                              aria-label={`选择 ${entry.title}`}
                              checked={selection.has(entry.id)}
                              style={{ marginTop: token.marginXS }}
                              onChange={(event) =>
                                setSelection((previous) => {
                                  const next = new Map(previous);
                                  if (event.target.checked) next.set(entry.id, entry.title);
                                  else next.delete(entry.id);
                                  return next;
                                })
                              }
                            />
                            {!mobile && (
                              <FileTextOutlined
                                style={{
                                  color: token.colorTextSecondary,
                                  fontSize: token.fontSizeLG,
                                }}
                              />
                            )}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <Button
                                type="link"
                                onClick={() =>
                                  openEntry(
                                    entry.id,
                                    query ? entry.searchMatch : undefined,
                                    Boolean(entry.edition)
                                  )
                                }
                                style={{
                                  padding: 0,
                                  maxWidth: '100%',
                                  height: 'auto',
                                  whiteSpace: 'normal',
                                  textAlign: 'left',
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                {entry.title || '未命名资料'}
                              </Button>
                              {preview && (
                                <Typography.Paragraph
                                  type="secondary"
                                  ellipsis={{ rows: 2 }}
                                  style={{ marginBottom: 0, whiteSpace: 'pre-wrap' }}
                                >
                                  {preview}
                                </Typography.Paragraph>
                              )}
                              <Flex
                                wrap
                                align="center"
                                gap={token.marginXS}
                                style={{ marginTop: token.marginXS }}
                              >
                                <Tag>
                                  {entry.edition
                                    ? wikiPath(entry.edition).join(' / ')
                                    : metadata.topic}
                                </Tag>
                                {entry.needsReview && <Tag color="warning">来源变动，待核对</Tag>}
                                <Typography.Text type="secondary">
                                  {entry.edition
                                    ? entry.edition.kind === 'case'
                                      ? '案例'
                                      : '词条'
                                    : entry.kind === 'note'
                                      ? metadata.level !== 'knowledge' &&
                                        entry.summaryMode === 'structured_overview'
                                        ? '资料概览'
                                        : LEVEL_LABELS[metadata.level]
                                      : MATERIAL_LABELS[entry.materialType ?? entry.kind]}
                                </Typography.Text>
                                <Typography.Text type="secondary">
                                  {entry.edition
                                    ? (entry.sourceReferences?.length ?? 0) + ' 份来源'
                                    : SOURCE_LABELS[entry.source]}
                                </Typography.Text>
                                <Typography.Text type="secondary">
                                  {formatDate(entry.updatedAt)}
                                </Typography.Text>
                                {entry.kind === 'note' && (
                                  <Tag>{metadata.state === 'reviewed' ? '已确认' : '待审阅'}</Tag>
                                )}
                                {entry.humanEdited && <Tag>人工维护</Tag>}
                                {entry.historical && <Tag>历史副本</Tag>}
                                {entry.generation && entry.generation.state !== 'complete' && (
                                  <Tag
                                    color={
                                      entry.generation.state === 'failed' ? 'warning' : 'processing'
                                    }
                                  >
                                    {GENERATION_LABELS[entry.generation.state]}
                                  </Tag>
                                )}
                                {entry.kind !== 'note' && hasSummaryFailure(entry) && (
                                  <Typography.Text type="warning">
                                    {entry.summaryMessage} · 后台重试
                                  </Typography.Text>
                                )}
                                <Tag color={entry.indexStatus === 'error' ? 'error' : undefined}>
                                  {entry.indexStatus === 'indexed' &&
                                  (entry.parseStatus === 'unsupported' ||
                                    entry.parseStatus === 'error')
                                    ? '仅文件信息可检索'
                                    : INDEX_LABELS[entry.indexStatus]}
                                </Tag>
                                {entry.parseStatus && entry.parseStatus !== 'parsed' && (
                                  <Tag
                                    color={entry.parseStatus === 'error' ? 'warning' : undefined}
                                  >
                                    {PARSE_LABELS[entry.parseStatus]}
                                  </Tag>
                                )}
                              </Flex>
                            </div>
                            <Button
                              type="text"
                              danger
                              icon={<DeleteOutlined />}
                              aria-label={`删除 ${entry.title}`}
                              loading={deletingId === entry.id}
                              onClick={() => removeEntry(entry)}
                            />
                          </Flex>
                        </List.Item>
                      );
                    }}
                  />
                )}
              </Card>
              {(result?.total ?? 0) > 20 && (
                <Pagination
                  current={Math.floor(offset / 20) + 1}
                  total={result?.total ?? 0}
                  pageSize={20}
                  showSizeChanger={false}
                  size={mobile ? 'small' : undefined}
                  onChange={(page) => setOffset((page - 1) * 20)}
                />
              )}
            </Space>
          </main>
        </div>
      )}
      <KnowledgeEntryDrawer
        open={editing || (!wiki && (creating || Boolean(selectedId)))}
        mobile={mobile}
        editing={editing}
        saving={saving}
        title={title}
        markdown={markdown}
        organization={organization}
        topics={overview?.topics.map((item) => item.topic) ?? []}
        detail={wiki && detail ? { ...detail, sources: undefined } : detail}
        detailLoading={detailLoading}
        fullLoading={fullLoading}
        detailError={detailError}
        closeDetail={
          wiki && previous && !editing && !saving
            ? returnToPreviousEntry
            : wiki && inline && editing && !dirty && !saving
              ? cancelEditing
              : wiki && !editing && !saving
                ? returnToList
                : closeDetail
        }
        startEditing={startEditing}
        loadDetailPage={loadDetailPage}
        previousPageOffset={previousPageOffset}
        readingNotice={readingNotice}
        readingMatch={readingMatch}
        searchLocated={Boolean(
          readingMatch &&
            detail?.contentHash === readingMatch.contentHash &&
            (detail.page?.offset ?? 0) <= readingMatch.offset &&
            readingMatch.offset < (detail.page?.offset ?? 0) + detail.markdown.length
        )}
        readFromStart={() => void loadDetailPage(0, true)}
        setTitle={setTitle}
        setMarkdown={setMarkdown}
        setOrganization={setOrganization}
        save={save}
        confirmReviewed={confirmReviewed}
        openEntry={openSource}
        previousEntryTitle={readingHistory.at(-1)?.title}
        returnToPreviousEntry={returnToPreviousEntry}
        removeEntry={removeEntry}
      />
      <Modal
        open={Boolean(organizeMode)}
        title={organizeMode === 'manual' ? '创建人工整理笔记' : '自动整理所选资料'}
        onCancel={() => {
          if (!organizing) setOrganizeMode(null);
        }}
        onOk={() => void organize()}
        confirmLoading={organizing}
        okButtonProps={{ disabled: !selection.size || organizing }}
        okText={organizeMode === 'manual' ? '创建并编辑' : '加入整理队列'}
        cancelText="取消"
        maskClosable={!organizing}
      >
        <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
          <Typography.Paragraph style={{ margin: 0 }}>
            {organizeMode === 'manual'
              ? '根据所选资料建立带来源引用的笔记，接下来由你填写要点和结论。'
              : '后台提取共识、结论和未解决事项，生成待审阅草稿。原始资料保持完整，人工维护的笔记不会被覆盖。'}
          </Typography.Paragraph>
          <Typography.Text type="secondary">已选 {selection.size} 份来源</Typography.Text>
          <List
            size="small"
            bordered
            dataSource={[...selection.entries()]}
            locale={{ emptyText: '已清空选择。关闭此窗口后，可重新选择来源。' }}
            style={{ width: '100%', maxHeight: token.controlHeight * 7, overflowY: 'auto' }}
            renderItem={([id, sourceTitle]) => (
              <List.Item>
                <Flex
                  align="center"
                  justify="space-between"
                  gap={token.marginSM}
                  style={{ width: '100%' }}
                >
                  <Typography.Text style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    {sourceTitle}
                  </Typography.Text>
                  <Button
                    type="text"
                    icon={<CloseOutlined />}
                    aria-label={`移除来源 ${sourceTitle}`}
                    disabled={organizing}
                    onClick={() =>
                      setSelection((previous) => {
                        const next = new Map(previous);
                        next.delete(id);
                        return next;
                      })
                    }
                  />
                </Flex>
              </List.Item>
            )}
          />
          <Input
            aria-label="整理笔记标题"
            placeholder="笔记标题（可选）"
            value={organizeTitle}
            onChange={(event) => setOrganizeTitle(event.target.value)}
            disabled={organizing}
            style={{ fontSize: mobile ? 16 : undefined }}
          />
          <Input
            aria-label="整理笔记主题"
            placeholder="归入主题，例如产品设计（可选）"
            value={organizeTopic}
            onChange={(event) => setOrganizeTopic(event.target.value)}
            disabled={organizing}
            style={{ fontSize: mobile ? 16 : undefined }}
          />
        </Space>
      </Modal>
    </>
  );
}
