import type {
  KnowledgeDirectoryItem,
  KnowledgeEdition,
  KnowledgeEntry,
  KnowledgeEntryDetail,
} from '@disco/core/types';
import { Button, Collapse, Flex, Image, Space, Typography, theme } from 'antd';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { viewScope, writeView } from '../../utils/viewCache';
import { usePhotoGroup, usePhotoPreview } from '../PhotoViewer';
import { CitationPane, containsHit, numberEvidence, Quotation } from './KnowledgeCitations';
import { KnowledgeInteractive } from './KnowledgeInteractive';
import { KnowledgeNoteContent } from './KnowledgeNoteContent';
import { knowledgeApi } from './knowledgeApi';
import { CitationHost } from './PassageReader';
import { useImageUrl } from './useImageUrl';
import { useParagraphLink, useReadingState } from './useReadingState';
import { VectorFlow, vectorBytes } from './VectorFlow';
import { WikiArticle } from './WikiArticle';
import {
  caseTitleKey,
  invalidateWikiEntry,
  isMissing,
  readWiki,
  visibleEdition,
} from './wikiCache';
import { wikiPath } from './wikiPath';

type Open = (id: string, match?: KnowledgeEntry['searchMatch']) => void;
type Row = KnowledgeEdition['paragraphs'][number];
function readableExpression(value: string) {
  return value
    .replace(/\s/g, '')
    .replace(/\d+(?:\.\d+)?/g, (digits) => {
      const [whole, fraction] = digits.split('.');
      return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + (fraction ? `.${fraction}` : '');
    })
    .replace(/[×*/÷+-]/g, (op) => ` ${op === '*' ? '×' : op === '/' ? '÷' : op} `);
}
type Illustration = NonNullable<Row['image']>;

function Picture({ image }: { image: Illustration }) {
  const { token } = theme.useToken();
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver !== 'function');
  const [broken, setBroken] = useState(false);
  const thumb = useImageUrl(image, visible, false);
  const group = usePhotoGroup(ref, {
    key: image.attachmentId,
    article: image.id,
    name: image.caption,
    thumb: thumb.url,
  });
  const large = useImageUrl(
    { id: group.active.article ?? image.id, attachmentId: group.active.key },
    group.open,
    true
  );
  const preview = usePhotoPreview(group, large);
  const failed = thumb.failed || broken;
  const caption = image.caption.trim();
  useEffect(() => {
    if (visible || !ref.current) return;
    const observer = new IntersectionObserver((items) => {
      if (items.some((i) => i.isIntersecting)) {
        observer.disconnect();
        setVisible(true);
      }
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [visible]);
  return (
    <figure
      data-photo=""
      ref={ref}
      style={{
        margin: `${token.marginMD}px 0`,
        textAlign: 'center',
        background: token.colorFillQuaternary,
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: token.borderRadiusLG,
        padding: token.paddingMD,
        overflowWrap: 'anywhere',
      }}
    >
      {thumb.url && !failed && (
        <Image
          src={thumb.url}
          alt={group.open ? group.active.name : caption}
          aria-label={`放大查看${caption}`}
          styles={{
            root: { maxWidth: '100%' },
            image: {
              maxWidth: '100%',
              maxHeight: '60vh',
              objectFit: 'contain',
              borderRadius: token.borderRadiusSM,
            },
          }}
          preview={preview}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              preview.onOpenChange?.(true);
            }
          }}
          onError={() => setBroken(true)}
        />
      )}
      {failed && (
        <Button
          type="text"
          onClick={() => {
            setBroken(false);
            thumb.retry();
          }}
        >
          重新加载
        </Button>
      )}
      <figcaption style={{ marginTop: thumb.url && !failed ? token.marginXS : 0 }}>
        <Typography.Text type="secondary">{failed ? '图片暂不可用' : caption}</Typography.Text>
      </figcaption>
    </figure>
  );
}

function articleSections(detail: KnowledgeEntryDetail, rows: Row[]) {
  const seen = new Set([detail.entry.title.trim()]);
  const images = new Set<string>();
  return rows.map((row, index) => {
    const heading = detail.markdown
      .slice(index ? rows[index - 1].end : 0, row.start)
      .split('\n')
      .map((line) => line.trim())
      .find((line) => /^#{2,3} /.test(line) && line !== '## 补充资料')
      ?.replace(/^#+ /, '')
      .trim();
    const title = heading && !seen.has(heading) ? heading : undefined;
    if (title) seen.add(title);
    let image = row.image;
    if (image) {
      const key = `${image.id}/${image.attachmentId}`;
      if (images.has(key)) image = undefined;
      else images.add(key);
    }
    return { row, index, title, image };
  });
}

export function EditionReader({
  detail,
  open,
  match,
  directory,
}: {
  directory?: KnowledgeDirectoryItem[];
  detail: KnowledgeEntryDetail;
  open: Open;
  match?: KnowledgeEntry['searchMatch'];
}) {
  const { token } = theme.useToken();
  const edition = detail.entry.edition!;
  const jump = useParagraphLink();
  const host = useContext(CitationHost);
  const prefix = detail.entry.id + '-' + detail.contentHash;
  const neighbours = useMemo(() => {
    const labels = new Map<string, string>();
    for (const section of directory ?? [])
      for (const link of section.links ?? []) {
        if (
          link.kind !== 'article' ||
          link.id === detail.entry.id ||
          link.chapters?.some((c) => c.id === detail.entry.id) ||
          link.title.length < 2
        )
          continue;
        labels.set(link.title, labels.has(link.title) ? '' : link.id);
      }
    return [...labels]
      .filter(
        ([name, id]) =>
          id && (edition.relatedConcepts?.includes(name) || detail.markdown.includes(name))
      )
      .sort(([a], [b]) => b.length - a.length);
  }, [directory, detail.entry.id, detail.markdown, edition.relatedConcepts]);
  const linkedWords = new Map<string, string>();
  function linkTerms(text: string) {
    const chunks: React.ReactNode[] = [];
    let rest = text;
    while (rest) {
      let index = rest.length;
      let term = '',
        target = '';
      for (const [key, id] of neighbours) {
        if (linkedWords.has(key)) continue;
        const at = rest.indexOf(key);
        if (at !== -1 && at < index) {
          term = key;
          index = at;
          target = id;
        }
      }
      if (!term) break;
      linkedWords.set(term, target);
      chunks.push(
        rest.slice(0, index),
        <button
          type="button"
          key={target}
          style={{ color: token.colorPrimary }}
          onClick={() => open(target)}
        >
          {term}
        </button>
      );
      rest = rest.slice(index + term.length);
    }
    return chunks.length ? [...chunks, rest] : text;
  }
  const rows = edition.paragraphs;
  const extra = rows.find((r) => r.supplement);
  const located = match && match.contentHash === detail.contentHash ? match.offset : undefined;
  const supplementStart = extra ? detail.markdown.lastIndexOf('## 补充资料', extra.start) : -1;
  const [active, setActive] = useReadingState<string[]>(
    prefix + '-open',
    supplementStart >= 0 && located !== undefined && located >= supplementStart ? ['details'] : []
  );
  const hit =
    located === undefined
      ? -1
      : Math.max(
          0,
          rows.findIndex((r) => r.end >= located)
        );
  const references = useMemo(
    () => numberEvidence(rows, hit, match?.excerpt),
    [rows, hit, match?.excerpt]
  );
  const [passage, setPassage] = useReadingState<{ index: number; number: number } | undefined>(
    prefix + '-ref',
    () => {
      if (!match?.citation || hit < 0) return;
      const choices = references.paragraphs[hit] ?? [];
      const found = match.excerpt
        ? choices.find(({ ref }) => containsHit(ref, match.excerpt))
        : choices[0];
      return found ? { index: hit, number: found.number } : undefined;
    }
  );
  const [wikiFailed, setWikiFailed] = useState(false);
  const [selectedKey, setSelectedKey] = useReadingState<string | undefined>(
    prefix + '-wiki-ref',
    undefined
  );
  const anchor = useRef<HTMLDivElement>(null);
  const headings = useRef(new Map<number, HTMLElement>());
  useEffect(() => {
    if (located !== undefined) anchor.current?.scrollIntoView?.({ block: 'center' });
  }, [located]);
  if (detail.entry.needsReview || !rows.length)
    return <KnowledgeNoteContent markdown={detail.markdown} disableLinks />;
  const parts = articleSections(detail, rows);
  const bodyParts = parts.filter(({ row }) => !row.supplement);
  const sections = bodyParts.filter(({ title }) => title);
  const contents = sections.length >= 2 && (
    <Flex align="baseline" wrap gap={token.marginMD} role="navigation" aria-label="本文目录">
      <Typography.Text type="secondary">本文</Typography.Text>
      {sections.map(({ title, index }) => (
        <Button
          key={index}
          type="link"
          size="small"
          style={{
            padding: 0,
            whiteSpace: 'normal',
            height: 'auto',
            textAlign: 'start',
            maxWidth: '100%',
            color: token.colorPrimary,
          }}
          onClick={() => {
            jump(index);
            const element = headings.current.get(index);
            element?.focus({ preventScroll: true });
            element?.scrollIntoView?.({ block: 'start' });
          }}
        >
          {title}
        </Button>
      ))}
    </Flex>
  );
  const render = ({ row, index: i, title, image }: (typeof parts)[number]) => {
    const evidence = references.paragraphs[i];
    const current =
      passage?.index === i ? evidence.find(({ number }) => passage.number === number) : undefined;
    const formula = row.calculation;
    const body = detail.markdown.slice(row.start, row.end);
    const bytes = !image && !row.interactive && vectorBytes(body, formula);
    return (
      <div
        key={row.start}
        data-kw-paragraph={i}
        ref={i === hit ? anchor : undefined}
        style={{ marginBottom: token.marginMD }}
      >
        {title && (
          <Typography.Title
            level={row.supplement ? 4 : 3}
            tabIndex={-1}
            ref={(node) => {
              if (node) headings.current.set(i, node);
              else headings.current.delete(i);
            }}
            style={{
              marginTop: i ? token.marginXL : token.margin,
              marginBottom: token.marginSM,
              paddingBottom: token.paddingXS,
              scrollMarginTop: token.marginLG,
              borderBottom: `1px solid ${token.colorBorderSecondary}`,
              fontSize: token.fontSizeLG,
              lineHeight: token.lineHeight,
            }}
          >
            {title}
          </Typography.Title>
        )}
        <Typography.Paragraph
          style={{
            fontSize: 'var(--disco-reading-size)',
            lineHeight: 'var(--disco-reading-line)',
            whiteSpace: 'pre-line',
            overflowWrap: 'anywhere',
            marginBottom: token.marginXS,
          }}
        >
          {linkTerms(formula ? body.split('\n\n**')[0] : body)}
          {evidence.map(({ number }) => {
            const selected = number === current?.number;
            const label = `查看第 ${i + 1} 段原文`;
            return (
              <Button
                key={number}
                size="small"
                type="link"
                aria-label={evidence.length === 1 ? label : `${label} [${number}]`}
                aria-expanded={selected}
                style={{
                  color: token.colorPrimary,
                  verticalAlign: 'super',
                  fontSize: token.fontSizeSM,
                  paddingInline: token.paddingXXS,
                  background: selected ? token.colorPrimaryBg : undefined,
                }}
                onClick={() => {
                  setSelectedKey(undefined);
                  setPassage(selected ? undefined : { index: i, number });
                }}
              >
                [{number}]
              </Button>
            );
          })}
        </Typography.Paragraph>
        {bytes && <VectorFlow bytes={bytes} />}
        {formula && (
          <Typography.Paragraph
            style={{
              fontSize: token.fontSizeLG,
              color: token.colorPrimary,
              background: token.colorFillQuaternary,
              padding: token.paddingSM,
              borderRadius: token.borderRadius,
              overflowWrap: 'anywhere',
            }}
          >
            {readableExpression(formula.expression)}{' '}
            {Number(formula.value.toPrecision(5)) === formula.value ? '=' : '≈'}{' '}
            {Number(formula.value.toPrecision(5))} {formula.unit}
          </Typography.Paragraph>
        )}
        {current && !host && (
          <Quotation
            key={current.number}
            refInfo={current.ref}
            excerpt={i === hit ? match?.excerpt : undefined}
            detail={detail}
          />
        )}
        {row.interactive?.version === 1 && (
          <KnowledgeInteractive block={row.interactive} stateKey={prefix + '-' + i} />
        )}
        {image && <Picture key={`${image.id}/${image.attachmentId}`} image={image} />}
      </div>
    );
  };

  const shelf = directory?.find((row) =>
    row.links?.some((l) => l.chapters?.some((c) => c.id === detail.entry.id))
  );
  const topic = shelf?.links?.find((l) => l.chapters?.some((c) => c.id === detail.entry.id));
  const path = wikiPath(shelf ?? edition);
  const html = !wikiFailed && edition.wikiHtml;
  const links: Record<string, { index: number; number: number }> = {};
  if (html) {
    for (const [key, citation] of Object.entries(edition.wikiCitations ?? {})) {
      if (!/^\d+\.\d+$/.test(key)) continue;
      for (const { row, index } of bodyParts) {
        const original = row.citations.find(
          (c) => c.id === citation.id && c.start === citation.start && c.end === citation.end
        );
        const number = original && references.numbered.get(original);
        if (number) {
          links[key] = { index, number };
          break;
        }
      }
    }
  }
  const showWiki = html && Object.keys(links).length > 0;
  const selected =
    passage && (host || !rows[passage.index]?.supplement)
      ? references.paragraphs[passage.index]?.find((item) => item.number === passage.number)
      : undefined;
  const plain = (
    <>
      {bodyParts[0] && !bodyParts[0].title && render(bodyParts[0])}
      {contents}
      {bodyParts.slice(bodyParts[0]?.title ? 0 : 1).map(render)}
    </>
  );
  if (edition.relatedConcepts?.length) {
    for (const [name, id] of neighbours)
      if (edition.relatedConcepts?.includes(name)) linkedWords.set(name, id);
  }
  return (
    <article data-photo-group="" aria-label={detail.entry.title}>
      <Typography.Text type="secondary">
        {edition.kind === 'case' && '案例 · '}
        {path.join(' / ')}
      </Typography.Text>
      <Typography.Title
        level={2}
        style={{
          fontSize: token.fontSizeHeading4,
          lineHeight: 1.4,
          marginTop: token.marginMD,
          marginBottom: token.marginLG,
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          paddingBottom: token.paddingMD,
          overflowWrap: 'anywhere',
        }}
      >
        {topic?.title ?? detail.entry.title}
      </Typography.Title>
      {topic && (
        <>
          {topic.description && (
            <Typography.Paragraph type="secondary">{topic.description}</Typography.Paragraph>
          )}
          {(topic.chapters?.length ?? 0) > 1 ? (
            <nav
              aria-label="本篇章节"
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: token.marginXS,
                marginBottom: token.marginLG,
              }}
            >
              {topic.chapters?.map((c) => (
                <Button
                  key={c.id}
                  autoInsertSpace={false}
                  type={c.id === detail.entry.id ? 'default' : 'text'}
                  style={{
                    color: c.id === detail.entry.id ? token.colorPrimary : token.colorTextSecondary,
                    maxWidth: '100%',
                    height: 'auto',
                    whiteSpace: 'normal',
                    overflowWrap: 'anywhere',
                  }}
                  aria-current={c.id === detail.entry.id ? 'page' : undefined}
                  onClick={() => {
                    if (c.id !== detail.entry.id) open(c.id);
                  }}
                >
                  {c.title}
                </Button>
              ))}
            </nav>
          ) : (
            topic.title !== detail.entry.title && (
              <Typography.Title level={4}>{detail.entry.title}</Typography.Title>
            )
          )}
        </>
      )}
      {showWiki && html ? (
        <>
          <WikiArticle
            key={html}
            markup={html}
            citations={links}
            anchors={bodyParts.map(({ row }) =>
              detail.markdown.slice(row.start, row.end).trim().slice(0, 18)
            )}
            media={bodyParts.flatMap(({ image, row, index }) =>
              image || row.interactive?.version === 1
                ? [
                    {
                      index,
                      node: (
                        <>
                          {row.interactive?.version === 1 && (
                            <KnowledgeInteractive
                              block={row.interactive}
                              stateKey={prefix + '-' + index}
                            />
                          )}
                          {image && <Picture image={image} />}
                        </>
                      ),
                    },
                  ]
                : []
            )}
            onReference={(key) => {
              setSelectedKey(key);
              setPassage(links[key]);
            }}
            onFailure={() => setWikiFailed(true)}
            fallback={bodyParts.map(({ row, index }) => (
              <p
                key={row.start}
                data-kw-paragraph={index}
                style={{
                  lineHeight: 'var(--disco-reading-line)',
                  fontSize: 'var(--disco-reading-size)',
                }}
              >
                {detail.markdown.slice(row.start, row.end)}
              </p>
            ))}
          />
        </>
      ) : (
        plain
      )}
      {selected && (showWiki || host) && (
        <CitationPane
          close={() => {
            setPassage(undefined);
            setSelectedKey(undefined);
          }}
        >
          <Quotation
            selected
            key={selectedKey ?? selected.number}
            refInfo={
              selectedKey && links[selectedKey]?.number === selected.number
                ? edition.wikiCitations![selectedKey]
                : selected.ref
            }
            number={selected.number}
            excerpt={passage?.index === hit ? match?.excerpt : undefined}
            detail={detail}
          />
        </CitationPane>
      )}
      {linkedWords.size > 0 && (
        <Flex wrap align="center" gap="small">
          <Typography.Text type="secondary">参见</Typography.Text>
          {[...linkedWords].map(([name, id]) => (
            <Button type="link" size="small" key={id} onClick={() => open(id)}>
              {name}
            </Button>
          ))}
        </Flex>
      )}
      <Collapse
        ghost
        destroyOnHidden
        activeKey={active}
        onChange={setActive}
        items={[
          ...(extra
            ? [
                {
                  key: 'details',
                  label: '补充资料',
                  children: parts.filter(({ row }) => row.supplement).map(render),
                },
              ]
            : []),
          ...(references.count
            ? [
                {
                  key: 'quotes',
                  label: `原文摘录（${references.count}）`,
                  children: [...references.sources].map(([id, group]) => {
                    const source = detail.entry.sourceReferences?.find((item) => item.id === id);
                    return (
                      <div key={id}>
                        {source && (
                          <Typography.Text
                            strong
                            ellipsis
                            style={{ maxWidth: '100%' }}
                            title={source.title}
                          >
                            {source.title}
                          </Typography.Text>
                        )}
                        {group.map(({ number, ref }) => (
                          <Quotation
                            key={number}
                            refInfo={ref}
                            number={number}
                            detail={detail}
                            onView={
                              host
                                ? () => {
                                    const index = references.paragraphs.findIndex((group) =>
                                      group.some(
                                        (item) => item.number === number && item.ref.id === ref.id
                                      )
                                    );
                                    if (index < 0) return;
                                    setSelectedKey(undefined);
                                    setPassage({ index, number });
                                  }
                                : undefined
                            }
                          />
                        ))}
                      </div>
                    );
                  }),
                },
              ]
            : []),
          ...(edition.caseIds?.length
            ? [
                {
                  key: 'cases',
                  label: `相关案例（${edition.caseIds.length}）`,
                  children: <CaseLinks ids={edition.caseIds} open={open} />,
                },
              ]
            : []),
        ]}
      />
    </article>
  );
}

function CaseLinks({ ids, open }: { ids: string[]; open: Open }) {
  const [titles, setTitles] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    const controller = new AbortController();
    const scope = viewScope();
    const current = () => !controller.signal.aborted && scope === viewScope();
    const show = (id: string, title: string) => {
      if (current()) setTitles((prev) => (prev[id] === title ? prev : { ...prev, [id]: title }));
    };
    const reads = ids.map((id) => readWiki<string>(caseTitleKey(id), (title) => show(id, title)));
    async function load() {
      for (const [i, id] of ids.entries()) {
        if (!current()) return;
        try {
          const d = await knowledgeApi.detail(id, controller.signal, { offset: 0, limit: 1 });
          if (!current()) return;
          reads[i]();
          if (visibleEdition(d, id, true) && d.entry.edition?.kind === 'case') {
            show(id, d.entry.title);
            void writeView(caseTitleKey(id), d.entry.title);
          } else {
            invalidateWikiEntry(id);
            show(id, '');
          }
        } catch (cause) {
          if (!current()) return;
          if (isMissing(cause)) {
            reads[i]();
            invalidateWikiEntry(id);
            show(id, '');
          } else setTitles((prev) => ({ ...prev, [id]: prev[id] ?? '' }));
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      for (const cancel of reads) cancel();
    };
  }, [ids]);
  return (
    <Space orientation="vertical">
      {ids.map((id) =>
        titles[id] ? (
          <Button
            key={id}
            type="link"
            style={{ textAlign: 'left', whiteSpace: 'normal', height: 'auto' }}
            onClick={() => open(id)}
          >
            {titles[id]}
          </Button>
        ) : (
          <Typography.Text key={id} type="secondary">
            {titles[id] === '' ? '案例暂不可用' : '正在加载…'}
          </Typography.Text>
        )
      )}
    </Space>
  );
}
