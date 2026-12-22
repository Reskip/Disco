import { ArrowLeftOutlined, MenuOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import type {
  KnowledgeDirectoryItem,
  KnowledgeEntry,
  KnowledgeListResult,
} from '@disco/core/types';
import {
  iconDomain,
  isKnowledgeIcon,
  type KnowledgeOverview,
  knowledgeIconExamples,
} from '@disco/core/types';
import { Drawer, Input, type InputRef, Pagination, Skeleton, theme } from 'antd';
import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { WorkspaceBrandRow } from '../WorkspaceShell/WorkspaceBrandRow';
import { CitationHost } from './PassageReader';
import type { ReadingPosition } from './useReadingState';
import {
  compactBranch,
  type WikiBranch,
  type WikiLink,
  wikiBoard,
  wikiDirectory,
  wikiPath,
} from './wikiPath';
import './KnowledgeWiki.css';

type Open = (id: string, match?: KnowledgeEntry['searchMatch'], fromStart?: boolean) => void;

const symbols = new Map([
  [
    '知识百科',
    'M12 5Q7 2 2 4V20Q7 18 12 21Q17 18 22 20V4Q17 2 12 5V21 M5.5 9H8.5M15.5 9H18.5M5.5 13H8.5M15.5 13H18.5',
  ],
  ['词条', 'M6 3H14L19 8V21H5V3ZM14 3V8H19M8 12H16M8 16H14'],
]);
function SymbolIcon({ name, path }: { name: string; path?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="kw-symbol"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={path ?? symbols.get(name) ?? 'M2 7L12 2 22 7 12 12ZM2 12L12 17 22 12M2 17L12 22 22 17'}
      />
    </svg>
  );
}

function Directory({
  directory,
  activeId,
  searching,
  mobile,
  goHome,
  accountMenu,
  showIndex,
  read,
  visible,
}: {
  directory: ReturnType<typeof wikiDirectory>;
  activeId?: string;
  searching: boolean;
  mobile: boolean;
  visible: boolean;
  goHome: () => void;
  accountMenu?: ReactNode;
  showIndex: () => void;
  read: (id: string) => void;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const active = activeId ? directory.entries.get(activeId) : undefined;
  const pathKey = JSON.stringify(active?.path ?? []);
  const [expanded, setExpanded] = useState(() => new Set([JSON.stringify(['计算机科学'])]));
  const reveal = useRef(false);

  // Reopen ancestors on navigation, but never undo a manual collapse on status polls.
  useLayoutEffect(() => {
    const path: string[] = JSON.parse(pathKey);
    if (!path.length || !activeId) return;
    reveal.current = true;
    setExpanded((prev) => {
      const next = new Set(prev);
      for (let i = 1; i <= path.length; i++) next.add(JSON.stringify(path.slice(0, i)));
      return next;
    });
  }, [pathKey, activeId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The selected row mounts only after its ancestors expand.
  useLayoutEffect(() => {
    const box = pane.current;
    if (!box || !visible || !reveal.current) return;
    const row = box.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row) return;
    const bounds = box.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    if (target.top < bounds.top) box.scrollTop += target.top - bounds.top;
    else if (target.bottom > bounds.bottom) box.scrollTop += target.bottom - bounds.bottom;
    reveal.current = false;
  }, [expanded, visible]);
  function leaf(entry: WikiLink, level: number) {
    return (
      <button
        key={entry.id}
        type="button"
        className="kw-leaf"
        aria-current={entry.id === activeId ? 'page' : undefined}
        style={{ paddingInlineStart: level ? 37 + Math.min(6, level) * 17 : 12 }}
        onClick={() => read(entry.id)}
      >
        {!level && <SymbolIcon name="词条" />}
        {entry.title}
      </button>
    );
  }
  function branch(value: WikiBranch, level: number): ReactNode {
    const node = compactBranch(value);
    if ('id' in node) return leaf(node, level);
    const key = JSON.stringify(node.path);
    const open = expanded.has(key);
    const contains = active && node.path.every((name, index) => active.path[index] === name);
    return (
      <div key={key}>
        <button
          type="button"
          className="kw-branch"
          aria-expanded={open}
          data-contains={contains || undefined}
          style={{ paddingInlineStart: 12 + Math.min(6, level) * 17 }}
          onClick={() => {
            setExpanded((prev) => {
              const next = new Set(prev);
              if (open) next.delete(key);
              else next.add(key);
              return next;
            });
          }}
        >
          <RightOutlined aria-hidden rotate={open ? 90 : 0} />
          {node.name}
        </button>
        {open && (
          <>
            {[...node.children.values()].map((child) => branch(child, level + 1))}
            {node.links.map((entry) => leaf(entry, level + 1))}
          </>
        )}
      </div>
    );
  }
  return (
    <nav className="kw-nav disco-sidebar-rail" aria-label="百科导航">
      <div className="disco-workspace-sidebar-header kw-index">
        <WorkspaceBrandRow mobile={mobile} onGoHome={goHome} />
        <button
          type="button"
          className="kw-home"
          aria-current={!activeId && !searching ? 'page' : undefined}
          onClick={showIndex}
        >
          <SymbolIcon name="知识百科" />
          知识百科
        </button>
      </div>
      <div className="kw-domains" ref={pane}>
        {[...directory.roots.values()].map((node) => branch(node, 0))}
      </div>
      {accountMenu}
    </nav>
  );
}

function Board({
  links,
  read,
  icons,
}: {
  links: Iterable<WikiLink>;
  read: (entry: WikiLink) => void;
  icons: KnowledgeOverview['domainIcons'];
}) {
  const paths = useMemo(() => {
    const map = new Map([...knowledgeIconExamples].map(([name, path]) => [iconDomain(name), path]));
    for (const row of icons ?? []) {
      if (typeof row?.domain !== 'string' || !isKnowledgeIcon(row.path)) continue;
      const key = iconDomain(row.domain);
      if (!map.has(key)) map.set(key, row.path);
    }
    return map;
  }, [icons]);
  return (
    <div className="kw-board">
      {wikiBoard(links).map((group) => (
        <section key={group.name} className="kw-domain">
          <h2>
            <SymbolIcon name={group.name} path={paths.get(iconDomain(group.name))} />
            {group.name}
          </h2>
          {[...group.topics].map(([topic, entries]) => {
            const showTopic = group.count > 1 && !!topic;
            return (
              <div className={showTopic ? 'kw-terms' : 'kw-solo'} key={topic}>
                {showTopic && <span className="kw-category">{topic}</span>}
                <div className="kw-titles">
                  {entries.map((entry) => (
                    <button type="button" key={entry.id} onClick={() => read(entry)}>
                      {entry.title}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

export function KnowledgeWiki({
  activeId,
  mobile,
  items,
  domainIcons,
  openFromTree,
  showIndex,
  progress,
  search,
  setSearch,
  query,
  result,
  loading,
  offset,
  setOffset,
  open,
  reader,
  readerId,
  position,
  goHome,
  accountMenu,
  notice,
  emptyState,
}: {
  activeId?: string;
  mobile: boolean;
  items: KnowledgeDirectoryItem[];
  domainIcons?: KnowledgeOverview['domainIcons'];
  showIndex: () => void;
  progress: ReactNode;
  search: string;
  setSearch: (s: string) => void;
  query: string;
  result: KnowledgeListResult | null;
  loading: boolean;
  offset: number;
  setOffset: (v: number) => void;
  open: Open;
  openFromTree: (id: string) => void;
  reader?: ReactNode;
  readerId?: string;
  position?: ReadingPosition;
  goHome: () => void;
  accountMenu?: ReactNode;
  notice?: ReactNode;
  emptyState?: ReactNode;
}) {
  const { token: t } = theme.useToken();
  const primary = useOptionalTheme()?.getCurrentThemeConfig().token?.colorPrimary ?? t.colorPrimary;
  const [menu, setMenu] = useState(false);
  const [citationHost, setCitationHost] = useState<HTMLDivElement | null>(null);
  const [finder, setFinder] = useState(false);
  const input = useRef<InputRef>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const directory = useMemo(() => wikiDirectory(items), [items]);
  const hits: WikiLink[] = [];
  for (const entry of result?.entries ?? []) {
    if (entry.edition?.kind !== 'article') continue;
    const path =
      directory.entries.get(directory.parents.get(entry.id) ?? entry.id)?.path ??
      wikiPath(entry.edition);
    hits.push({ id: entry.id, title: entry.title, path, match: entry.searchMatch });
  }
  const container = useRef<HTMLElement>(null);
  const list = useRef<ReadingPosition>({});
  const reading = reader ? (readerId ?? 'loading') : null;
  const pending = loading || search.trim() !== query;
  const ready = reading ? Boolean(readerId) : !pending;
  const saved = position ?? (reading ? undefined : list.current);
  const remember = () => {
    const root = container.current;
    if (!saved || !root || !ready) return;
    if (reading && !root.querySelector('article')) return;
    saved.top = root.scrollTop;
    if (!reading) return;
    const top = root.getBoundingClientRect().top;
    const first = Array.from(root.querySelectorAll<HTMLElement>('[data-kw-paragraph]')).find(
      (el) => el.getBoundingClientRect().bottom > top
    );
    saved.paragraph = first ? Number(first.dataset.kwParagraph) : undefined;
    saved.delta = first ? first.getBoundingClientRect().top - top : undefined;
  };
  // Wait for the target's body and late image measurements. Stop adjusting
  // as soon as the user takes over scrolling.
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const snapshot = { ...saved };
    const restore = () => {
      if (snapshot.paragraph !== undefined) {
        const el = root.querySelector<HTMLElement>(`[data-kw-paragraph="${snapshot.paragraph}"]`);
        if (el) {
          root.scrollTop +=
            el.getBoundingClientRect().top -
            root.getBoundingClientRect().top -
            (snapshot.delta ?? 20);
          return;
        }
      }
      root.scrollTop = snapshot.top ?? 0;
    };
    restore();
    if (!ready || !reading || (snapshot.top === undefined && snapshot.paragraph === undefined))
      return;
    const target = root.querySelector<HTMLElement>('article');
    if (!target || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(restore);
    observer.observe(target);
    const stop = () => observer.disconnect();
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    for (const event of events) root.addEventListener(event, stop, { passive: true });
    return () => {
      stop();
      for (const event of events) root.removeEventListener(event, stop);
    };
  }, [reading, saved, ready]);

  useLayoutEffect(() => {
    if (finder) input.current?.focus();
  }, [finder]);
  useLayoutEffect(() => {
    if (!mobile) setMenu(false);
  }, [mobile]);
  const home = () => {
    setMenu(false);
    setFinder(false);
    list.current = {};
    if (!reading && !query && container.current) {
      container.current.scrollTop = 0;
      if (saved) saved.top = 0;
    }
    showIndex();
  };
  const read = (entry: WikiLink) => {
    setFinder(false);
    open(entry.id, entry.match, true);
  };
  const navigation = (
    <Directory
      activeId={activeId ? (directory.parents.get(activeId) ?? activeId) : undefined}
      directory={directory}
      searching={Boolean(search.trim())}
      mobile={mobile}
      visible={!mobile || menu}
      goHome={goHome}
      accountMenu={accountMenu}
      showIndex={home}
      read={(id) => {
        setMenu(false);
        setFinder(false);
        if (id !== activeId || search || readerId !== id) openFromTree(id);
      }}
    />
  );
  return (
    <div
      className={mobile ? 'knowledge-wiki kw-mobile' : 'knowledge-wiki'}
      style={
        {
          '--kw-gold': primary,
          '--kw-ink': t.colorTextBase,
          '--kw-sub': t.colorTextSecondary,
          '--kw-line': t.colorBorderSecondary,
          '--kw-active': t.colorPrimaryBg,
          '--kw-fill': t.colorFillTertiary,
          '--kw-paper': t.colorBgContainer,
          '--kw-rail': t.colorBgLayout,
          '--kw-edge': t.colorBorder,
        } as CSSProperties
      }
    >
      {mobile ? (
        <Drawer
          aria-label="知识百科"
          open={menu}
          closable={false}
          placement="left"
          onClose={() => setMenu(false)}
          size="var(--disco-drawer-width, min(88vw, 340px))"
          getContainer={false}
          styles={{ body: { padding: 0, overflow: 'hidden' } }}
        >
          {navigation}
        </Drawer>
      ) : (
        navigation
      )}
      <div className="kw-workspace">
        <header className="kw-head">
          {mobile && (
            <button
              type="button"
              className="kw-control"
              aria-label="打开目录"
              aria-expanded={menu}
              onClick={() => {
                setMenu(true);
                setFinder(false);
              }}
            >
              <MenuOutlined />
            </button>
          )}
          <button
            type="button"
            ref={searchToggle}
            className="kw-control kw-search-toggle"
            aria-label="搜索"
            aria-expanded={finder}
            onClick={() => setFinder((v) => !v)}
          >
            <SearchOutlined />
          </button>
          <Input
            ref={input}
            className={finder ? 'kw-finder kw-visible' : 'kw-finder'}
            aria-label="搜索知识库"
            value={search}
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索词条、别名和分类"
            onChange={(e) => {
              if (!reading && search && saved) saved.top = 0;
              setSearch(e.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                if (search) setSearch('');
                if (finder) {
                  setFinder(false);
                  searchToggle.current?.focus();
                }
              } else if (event.key === 'Enter' && query && !pending && !reading && hits[0]) {
                event.preventDefault();
                read(hits[0]);
              }
            }}
          />
          <div className="kw-actions" onClickCapture={() => setFinder(false)}>
            {progress}
          </div>
        </header>
        <section
          className="kw-content"
          aria-label="百科内容"
          ref={container}
          onScroll={remember}
          onClickCapture={remember}
        >
          {notice}
          {reader ? (
            <CitationHost.Provider value={citationHost}>{reader}</CitationHost.Provider>
          ) : (
            <>
              {query && (
                <button type="button" className="kw-back" onClick={home}>
                  <ArrowLeftOutlined aria-hidden />
                  知识目录
                </button>
              )}
              <h1>{query ? '搜索结果' : '知识目录'}</h1>
              {!result ? null : query ? (
                pending ? (
                  <Skeleton active />
                ) : (
                  <>
                    {!hits.length && <p>没有匹配的词条</p>}
                    <Board icons={domainIcons} links={hits} read={read} />
                    {result.total > 20 && (
                      <Pagination
                        current={Math.floor(offset / 20) + 1}
                        total={result.total}
                        pageSize={20}
                        showSizeChanger={false}
                        size="small"
                        style={{ marginTop: t.marginLG }}
                        onChange={(p) => setOffset((p - 1) * 20)}
                      />
                    )}
                  </>
                )
              ) : (
                <>
                  <Board icons={domainIcons} links={directory.entries.values()} read={read} />
                  {!directory.entries.size &&
                    !pending &&
                    !notice &&
                    (emptyState ?? <p>还没有可阅读的词条。</p>)}
                </>
              )}
            </>
          )}
        </section>
      </div>
      <div ref={setCitationHost} className="kw-citation-host" />
    </div>
  );
}
