import type { KnowledgePassage } from '@disco/core/types';
import { type SessionID, sessionPath } from '@disco-live/client';
import { Button, Spin, Typography, theme } from 'antd';
import { createContext, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { occurrenceKey } from '../../utils/occurrenceKey';
import { KnowledgeNoteContent } from './KnowledgeNoteContent';
import { knowledgeApi } from './knowledgeApi';

export function passageHref(
  id: string,
  version: string,
  start: number,
  end: number,
  sessionId?: string
) {
  const query = new URLSearchParams({
    passage: id,
    version,
    start: String(start),
    end: String(end),
  });
  const path = sessionId ? sessionPath(sessionId as SessionID) : '/knowledge';
  const base = window.location.pathname.replace(/\/knowledge\/?$/iu, '');
  return (base === window.location.pathname ? '' : base) + path + '?' + query;
}

export function excerptText(text: string, highlight?: [number, number]) {
  // Resolve links before highlighting. A citation can start inside the label
  // or URL, but its boundary must never split or change the destination.
  const selected = (start: number, end: number) =>
    !!highlight && highlight[0] < end && highlight[1] > start;
  const plain = (start: number, end: number) => {
    const value = (from: number, to: number) => text.slice(from, to).replace(/\*\*/gu, '');
    if (!highlight || !selected(start, end)) return value(start, end);
    const left = Math.max(start, highlight[0]),
      right = Math.min(end, highlight[1]);
    return [value(start, left), <mark key={start}>{value(left, right)}</mark>, value(right, end)];
  };
  const nodes: ReactNode[] = [];
  let from = 0;
  for (const m of text.matchAll(
    /!?\[([^\]\n]+)\]\(([^)\n]*)\)|https?:\/\/[^\s<>"'）。，、；！？)]+/gu
  )) {
    const raw = m[2] ?? m[0];
    const label = m[1] ?? raw;
    nodes.push(plain(from, m.index));
    let safe = false;
    try {
      safe =
        /^https?:\/\//iu.test(raw) &&
        !/\s/.test(raw) &&
        !new URL(raw).username &&
        !new URL(raw).password;
    } catch {
      safe = false;
    }
    const content = safe ? (
      <a href={raw} target="_blank" rel="noreferrer noopener">
        {label}
      </a>
    ) : (
      label
    );
    nodes.push(
      selected(m.index, m.index + m[0].length) ? (
        <mark key={m.index}>{content}</mark>
      ) : (
        <span key={m.index}>{content}</span>
      )
    );
    from = m.index + m[0].length;
  }
  nodes.push(plain(from, text.length));
  return nodes;
}

export const CitationHost = createContext<HTMLElement | null>(null);

export function PassageReader() {
  const { search, pathname } = useLocation();
  return <PassageContent search={search} pathname={pathname} />;
}

// Reuse the version-pinned reader in the article without pushing a route.
export function PassageContent({
  search,
  pathname,
  inline = false,
  fallback,
}: {
  search: string;
  pathname: string;
  inline?: boolean;
  fallback?: ReactNode;
}) {
  const [cursor, setCursor] = useState<number>();
  const [data, setData] = useState<KnowledgePassage>();
  const [failed, setFailed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const { token } = theme.useToken();
  useEffect(() => {
    const abort = new AbortController();
    const q = new URLSearchParams(search);
    setFailed(false);
    knowledgeApi
      .passage(
        q.get('passage') ?? '',
        q.get('version') ?? '',
        Number(q.get('start')),
        Number(q.get('end')),
        abort.signal,
        cursor
      )
      .then((value) => {
        if (abort.signal.aborted) return;
        if (
          value.sessionId &&
          pathname.startsWith('/s/') &&
          pathname !== sessionPath(value.sessionId as SessionID)
        )
          throw new Error();
        setData(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [search, cursor, pathname]);
  useLayoutEffect(() => {
    if (!data) return;
    const mark = scroll.current?.querySelector('mark');
    const pane = scroll.current;
    if (!pane) return;
    pane.scrollTop = mark
      ? pane.scrollTop +
        mark.getBoundingClientRect().top -
        pane.getBoundingClientRect().top -
        pane.clientHeight * 0.33
      : 0;
  }, [data]);
  const rowKey = occurrenceKey();
  const label =
    data &&
    { archive: '已归档会话', session: '原会话', codex: 'Codex 会话', snapshot: '会话存档' }[
      data.mode
    ];
  return (
    <section
      aria-label="原文上下文"
      className="kw-passage"
      style={{
        height: '100%',
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        color: token.colorText,
        background: token.colorBgContainer,
      }}
    >
      <style>{`.kw-passage mark {color:inherit; background:${token.colorPrimaryBg};border-radius:4px;box-decoration-break:clone;}
        .kw-passage article :is(p,ul,ol,blockquote,pre){margin-block:0 .6em}
        .kw-passage article .ant-typography{font-size:inherit;line-height:inherit}
        .kw-passage article :is(pre,table){max-width:100%;overflow:auto;display:block}
        .kw-passage article :is(ul,ol){padding-inline-start:1.4em}
        .kw-passage article ul {list-style:disc}
        .kw-passage article ol {list-style:decimal}`}</style>
      <header
        style={{
          borderBottom: '1px solid ' + token.colorBorderSecondary,
          padding: inline ? '0 20px 14px' : '16px 20px',
          display: 'flex',
          gap: 12,
          alignItems: 'center',
        }}
      >
        <Typography.Text type="secondary" style={{ flexShrink: 0 }}>
          {label}
        </Typography.Text>
        <Typography.Text strong ellipsis style={{ flex: 1 }}>
          {data?.title}
        </Typography.Text>
        {!inline && data?.mode === 'session' && data.sessionId && (
          <Link to={sessionPath(data.sessionId as SessionID)}>继续对话</Link>
        )}
        {!inline && <Link to="/knowledge">知识百科</Link>}
      </header>
      <div
        ref={scroll}
        style={{ overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1 }}
      >
        <div
          style={{
            maxWidth: 850,
            marginInline: 'auto',
            padding: inline ? '0 20px 20px' : '20px clamp(14px,3vw,40px)',
          }}
        >
          {failed ? (
            (fallback ?? <Typography.Text type="secondary">原文已更新或暂不可用</Typography.Text>)
          ) : !data ? (
            <div style={{ textAlign: 'center', padding: 24 }}>
              <Spin />
            </div>
          ) : (
            <>
              {data.earlier !== undefined && (
                <Button type="link" onClick={() => setCursor(data.earlier)}>
                  更早的消息
                </Button>
              )}
              {cursor !== undefined && (
                <Button type="link" onClick={() => setCursor(undefined)}>
                  定位引用
                </Button>
              )}
              {data.messages.map(({ role, at, text, highlight: h }) => {
                if (role !== 'user' && !h && /^::browser-complete\{[^\n]*\}$/u.test(text.trim()))
                  return null;
                const mine = role === 'user';
                return (
                  <article
                    key={rowKey(`${role}:${at}`)}
                    style={{
                      marginBlock: 22,
                      overflowWrap: 'anywhere',
                      lineHeight: 'var(--disco-reading-line)',
                      fontSize: 'var(--disco-reading-size)',
                      marginInlineStart: mine ? 'auto' : 0,
                      maxWidth: mine ? '91%' : '100%',
                      width: mine ? 'fit-content' : undefined,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        gap: 10,
                        fontSize: 13,
                        justifyContent: mine ? 'end' : 'start',
                        alignItems: 'baseline',
                        color: token.colorTextSecondary,
                        marginBottom: 6,
                      }}
                    >
                      <b style={{ color: h ? token.colorPrimary : token.colorTextSecondary }}>
                        {role === 'user' ? '用户' : '助手'}
                      </b>
                      {Number.isFinite(Date.parse(at)) && (
                        <time dateTime={at} style={{ fontSize: 12 }}>
                          {new Date(at).toLocaleString('zh-CN')}
                        </time>
                      )}
                    </div>
                    <div
                      style={
                        mine
                          ? {
                              background: token.colorFillSecondary,
                              borderRadius: token.borderRadiusLG,
                              padding: '10px 14px',
                              whiteSpace: 'pre-wrap',
                            }
                          : undefined
                      }
                    >
                      {mine || h ? (
                        <span style={{ whiteSpace: 'pre-wrap' }}>{excerptText(text, h)}</span>
                      ) : (
                        <KnowledgeNoteContent markdown={text} />
                      )}
                    </div>
                  </article>
                );
              })}
              {data.later !== undefined && (
                <Button type="link" onClick={() => setCursor(data.later)}>
                  后续消息
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
