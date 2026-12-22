import { CloseOutlined } from '@ant-design/icons';
import type {
  KnowledgeCitation,
  KnowledgeEdition,
  KnowledgeEntry,
  KnowledgeEntryDetail,
} from '@disco/core/types';
import { Button, Drawer, Typography, theme } from 'antd';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { knowledgeApi } from './knowledgeApi';
import { CitationHost, excerptText, PassageContent, passageHref } from './PassageReader';

type Row = KnowledgeEdition['paragraphs'][number];
type Excerpt = NonNullable<KnowledgeEntry['searchMatch']>['excerpt'];
type Evidence = { number: number; ref: KnowledgeCitation };
export const containsHit = (ref: KnowledgeCitation, hit: Excerpt) =>
  !!hit &&
  ref.id === hit.id &&
  ref.start === hit.start &&
  hit.offset >= ref.start &&
  hit.offset < ref.end;

// A range already selected for this article may cover several snippets cited
// together. Never synthesize a range from endpoints or widen a lone citation.
function sharedPassages(rows: Row[]) {
  const groups = new Map<KnowledgeCitation, KnowledgeCitation>();
  const aliases = new Map<string, string>();
  const plain = rows.filter(
    ({ image, interactive }) =>
      !image && !['crop', 'compare', 'gaps', 'coverage'].includes(interactive?.kind ?? '')
  );
  const candidates = plain
    .flatMap((row) => row.citations)
    .filter((ref) => ref.start >= 0 && ref.end > ref.start && ref.end - ref.start <= 400)
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  for (const { citations } of plain) {
    if (citations.length < 2) continue;
    for (const whole of candidates) {
      const parts = citations.filter(
        (ref) =>
          ref.id === whole.id &&
          ref.start >= whole.start &&
          ref.end <= whole.end &&
          ref.end > ref.start &&
          (ref.start !== whole.start || ref.end !== whole.end)
      );
      if (new Set(parts.map((ref) => `${ref.start}:${ref.end}`)).size < 2) continue;
      if (new Set([whole, ...parts].map((ref) => ref.speaker).filter(Boolean)).size > 1) continue;
      if (parts.some((ref) => groups.has(ref))) continue;
      for (const part of parts) groups.set(part, whole);
      // Register identities before numbering: a copy of a shorter snippet
      // in another source can appear before the paragraph that groups it.
      const key = whole.textHash ?? parts.find((part) => part.textHash)?.textHash;
      if (key) {
        for (const part of parts) {
          if (part.textHash) aliases.set(part.textHash, key);
        }
      }
    }
  }
  return { groups, aliases };
}

export function numberEvidence(rows: Row[], hit: number, excerpt: Excerpt) {
  const shared = sharedPassages(rows);
  const entries: Evidence[] = [];
  const byText = new Map<string, number>();
  const numbered = new Map<KnowledgeCitation, number>();
  const bySource = new Map<string, Evidence[]>();
  const paragraphs = rows.map(({ citations }, index) => {
    const local = new Map<number, KnowledgeCitation>();
    for (const original of citations) {
      const ref = shared.groups.get(original) ?? original;
      const ranges = bySource.get(ref.id) ?? [];
      // Require coverage of both excerpts. A short sentence within a long
      // passage may support a different claim. Compare with the first range
      // rather than merging a chain of successively shifted excerpts.
      const existing = ranges.find(({ ref: prior }) => {
        const overlap = Math.min(prior.end, ref.end) - Math.max(prior.start, ref.start);
        return (
          overlap > 0 && overlap >= 0.85 * Math.max(prior.end - prior.start, ref.end - ref.start)
        );
      });
      const hash = ref.textHash ?? original.textHash;
      const key = hash && (shared.aliases.get(hash) ?? hash);
      const sameText = key ? byText.get(key) : undefined;
      const number = sameText ?? existing?.number ?? entries.length + 1;
      numbered.set(original, number);
      if (number > entries.length) entries.push({ number, ref });
      else if (ref !== original) {
        const entry = entries[number - 1];
        if (entry.ref.end - entry.ref.start < ref.end - ref.start) entry.ref = ref;
      }
      if (key) byText.set(key, number);
      if (!existing) {
        ranges.push({ number, ref });
        bySource.set(ref.id, ranges);
      }
      // A shared number can occur in different source versions or places.
      // Always retain this paragraph's own jump target, especially for search.
      if (index === hit && containsHit(original, excerpt)) local.set(number, original);
      else if (!local.has(number)) local.set(number, ref);
    }
    return [...local].map(([number, ref]) => ({ number, ref })).sort((a, b) => a.number - b.number);
  });
  const sources = new Map<string, Evidence[]>();
  for (const item of entries) {
    const group = sources.get(item.ref.id) ?? [];
    group.push(item);
    sources.set(item.ref.id, group);
  }
  return { paragraphs, sources, numbered, count: entries.length };
}

// Link rows are pointers. Show the measured values separately from the
// original words, and only for the very same range, never a whole session.
function fileEvidence(detail: KnowledgeEntryDetail, ref: KnowledgeCitation, text: string) {
  const link = text.trim();
  if (!/^(?:- )?\[[^\]\n]+\]\([^\n]+\)(?: \([^\n]*\))?$/u.test(link)) return;
  for (const row of detail.entry.edition?.paragraphs ?? []) {
    if (row.citations.length !== 1) continue;
    const c = row.citations[0];
    if (c.id !== ref.id || c.start !== ref.start || c.end !== ref.end) continue;
    const data = row.interactive;
    if (data?.version !== 1) continue;
    if (data.kind === 'crop' && data.extent?.length === 4 && data.origin?.length === 2) {
      const [x, y, r, b] = data.extent;
      return `裁剪记录 · 原幅 ${data.origin.join(' × ')} 像素。左上角（${x}, ${y}），右下边界（${r}, ${b}），取景 ${r - x} × ${b - y} 像素。`;
    }
    if (data.kind === 'gaps' && data.gaps?.length)
      return `定位记录 · ${data.gaps.length} 处缺口。起止时间、参考里程和补点数可在缺口表逐行核对。`;
    if (data.kind === 'coverage' && data.edges?.length && Array.isArray(data.covered))
      return `区间记录 · 原有 ${data.before} 个，全网 ${data.total} 个。本次经过 ${data.edges.length - 1} 个，其中 ${data.covered.length} 个已覆盖。`;
  }
}

export function Quotation({
  selected = false,
  onView,
  number,
  refInfo,
  excerpt,
  detail,
}: {
  number?: number;
  selected?: boolean;
  onView?: () => void;
  refInfo: KnowledgeCitation;
  excerpt?: Excerpt;
  detail: KnowledgeEntryDetail;
}) {
  const { token } = theme.useToken();
  const { id, end } = refInfo;
  const start = excerpt && containsHit(refInfo, excerpt) ? excerpt.offset : refInfo.start;
  const source = detail.entry.sourceReferences?.find((s) => s.id === id);
  const [text, setText] = useState<string>();
  const [href, setHref] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    setText(undefined);
    setHref(undefined);
    setError(false);
    if (!source || start < 0 || start >= end) return;
    const controller = new AbortController();
    const length = Math.min(end - start, 600);
    let version = source.contentHash;
    const read = () =>
      knowledgeApi.detail(id, controller.signal, {
        offset: start,
        limit: length,
        contentHash: version,
      });
    read()
      .catch(async (failure: unknown) => {
        // An appended turn may have advanced the server's verified source
        // pointer while this reader was open. Never retry with an unpinned range.
        if (
          controller.signal.aborted ||
          (failure as { status?: number })?.status !== 409 ||
          !refInfo.textHash
        )
          throw failure;
        const fresh = await knowledgeApi.detail(detail.entry.id, controller.signal, {
          offset: 0,
          limit: 1,
          contentHash: detail.contentHash,
        });
        const next = fresh.entry.sourceReferences?.find((s) => s.id === id)?.contentHash;
        if (
          controller.signal.aborted ||
          !next ||
          next === version ||
          fresh.entry.id !== detail.entry.id ||
          fresh.contentHash !== detail.contentHash ||
          fresh.entry.historical ||
          fresh.entry.needsReview ||
          !fresh.sources?.some(
            (s) => s.id === id && s.available && s.revisionStatus === 'current'
          ) ||
          !fresh.entry.edition?.paragraphs.some((p) =>
            p.citations.some(
              (r) =>
                r.id === id &&
                r.start === refInfo.start &&
                r.end === end &&
                r.textHash === refInfo.textHash
            )
          )
        )
          throw failure;
        version = next;
        return read();
      })
      .then((v) => {
        if (controller.signal.aborted) return;
        if (
          v.contentHash !== version ||
          v.entry.id !== id ||
          v.page?.offset !== start ||
          !v.markdown
        )
          throw new Error();
        if (v.entry.kind === 'conversation')
          setHref(
            passageHref(
              id,
              version,
              refInfo.start,
              end,
              v.entry.source === 'disco' && v.entry.sourceUrl ? v.entry.sourceId : undefined
            )
          );
        setText(
          (start > refInfo.start ? '…' : '') +
            v.markdown +
            (v.markdown.length < end - start ? '…' : '')
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [
    source,
    id,
    start,
    end,
    refInfo.start,
    refInfo.textHash,
    detail.entry.id,
    detail.contentHash,
  ]);
  if (!source || error)
    return <Typography.Text type="secondary">原文已更新或暂不可用</Typography.Text>;
  const record = text && fileEvidence(detail, refInfo, text);
  const quote = (
    <blockquote
      style={{
        borderLeft: `2px solid ${token.colorPrimary}`,
        paddingInlineStart: token.padding,
        marginInline: 0,
        overflowWrap: 'anywhere',
      }}
    >
      <Typography.Paragraph
        style={{
          whiteSpace: 'pre-wrap',
          fontSize: 'var(--disco-reading-size)',
          lineHeight: 'var(--disco-reading-line)',
        }}
      >
        {number && <Typography.Text type="secondary">[{number}] </Typography.Text>}
        {text ? excerptText(text) : '正在核对原文…'}
      </Typography.Paragraph>
      {record && <Typography.Paragraph>{record}</Typography.Paragraph>}
      {record || (text && /\[[^\]]+\.(?:zip|png)\]\(/iu.test(text)) ? (
        <Typography.Text type="secondary">会话关联文件</Typography.Text>
      ) : (
        text &&
        refInfo.speaker && (
          <Typography.Text type="secondary">
            {refInfo.speaker === 'user' ? '用户原话' : '助手原话'}
          </Typography.Text>
        )
      )}
      {href && text && !selected && (
        <a
          href={href}
          onClick={(e) => {
            if (!onView || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onView();
          }}
          target="_blank"
          rel="noopener noreferrer"
          style={{ marginInlineStart: 10, color: token.colorPrimary }}
        >
          查看原会话
        </a>
      )}
    </blockquote>
  );
  if (!href || !text || !selected) return quote;
  const { search, pathname } = new URL(href, window.location.href);
  const conversation = (
    <PassageContent
      key={href}
      search={search}
      pathname={pathname}
      inline
      fallback={
        <>
          {quote}
          <Typography.Text type="secondary">暂时无法加载上下文</Typography.Text>
        </>
      }
    />
  );
  return conversation;
}

export function CitationPane({
  children,
  close,
}: {
  children: React.ReactNode;
  close: () => void;
}) {
  const host = useContext(CitationHost);
  const compact = useMediaQuery('(max-width: 1160px)');
  const button = useRef<HTMLButtonElement>(null);
  const onClose = useRef(close);
  onClose.current = close;
  useLayoutEffect(() => {
    if (!host || compact) return;
    const previous = document.activeElement;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose.current();
    };
    button.current?.focus({ preventScroll: true });
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('keydown', onEscape);
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        host.contains(document.activeElement)
      )
        previous.focus({ preventScroll: true });
    };
  }, [host, compact]);
  if (!host || compact)
    return (
      <Drawer
        title="引用来源"
        placement="right"
        open
        onClose={close}
        size="min(100vw, 460px)"
        styles={{ body: { padding: '14px 0 0' } }}
      >
        {children}
      </Drawer>
    );
  return createPortal(
    <aside className="kw-citation" aria-label="引用来源">
      <header>
        <strong>引用来源</strong>
        <Button
          type="text"
          ref={button}
          onClick={close}
          aria-label="关闭引用来源"
          icon={<CloseOutlined />}
        />
      </header>
      <div className="kw-citation-body">{children}</div>
    </aside>,
    host
  );
}
