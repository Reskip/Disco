import type { KnowledgeEntryDetail } from '@disco/core/types';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ImageProps } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/authenticatedFetch';
import { EditionReader } from './KnowledgeEdition';
import { excerptText } from './PassageReader';

vi.mock('../../config/daemon', () => ({ getDaemonUrl: () => 'https://disco.example' }));
vi.mock('../../utils/authenticatedFetch', () => ({ authenticatedFetch: vi.fn() }));

// Keep the dialog's open and close contract without portals or transition timers.
vi.mock('antd', async (original) => {
  const antd = await original<typeof import('antd')>();
  return {
    ...antd,
    Image: ({ alt, preview }: ImageProps) => {
      if (!preview || typeof preview !== 'object') return null;
      return (
        <button
          type="button"
          data-preview={preview.src}
          onClick={() => preview.onOpenChange?.(!preview.open)}
        >
          {alt}
        </button>
      );
    },
  };
});

const attachmentId = `figure-${'a'.repeat(64)}`;
const image = { id: 'article', attachmentId, caption: '示意图' };
const markdown =
  '# 裁剪\n\n画幅。\n\n## 画幅比例\n\n比例。\n\n## 画幅比例\n\n例子。\n\n## 选择主体\n\n主体。';
function details(second = true) {
  const detail: KnowledgeEntryDetail = {
    contentHash: 'v1',
    markdown,
    entry: {
      id: 'article',
      title: '裁剪',
      kind: 'note',
      source: 'manual',
      sourceId: 'article',
      createdAt: '2026-12-17',
      updatedAt: '2026-12-17',
      humanEdited: false,
      relativePath: 'article.md',
      sizeBytes: 100,
      indexStatus: 'indexed',
      edition: {
        kind: 'article',
        domain: '摄影',
        section: '构图',
        concept: '裁剪',
        aliases: [],
        paragraphs: ['画幅。', '比例。', '例子。', ...(second ? ['主体。'] : [])].map(
          (text, i) => ({
            start: markdown.indexOf(text),
            end: markdown.indexOf(text) + text.length,
            citations: [],
            ...(i === 1 || i === 2 ? { image } : {}),
          })
        ),
      },
    },
  };
  return detail;
}
it('opens each original chapter within the same broad topic', () => {
  const open = vi.fn();
  const detail = details(false);
  const directory = [
    {
      domain: '艺术',
      section: '摄影',
      articles: 1,
      cases: 0,
      links: [
        {
          id: 'first',
          kind: 'article' as const,
          title: '构图',
          description: '安排主体与留白。',
          chapters: [
            { id: 'first', title: '取景' },
            { id: 'article', title: '裁剪' },
          ],
        },
      ],
    },
  ];
  render(<EditionReader detail={detail} open={open} directory={directory} />);
  expect(screen.getByRole('heading', { name: '构图' })).toBeInTheDocument();
  const nav = within(screen.getByRole('navigation', { name: '本篇章节' }));
  expect(nav.getByText('裁剪').closest('button')).toHaveAttribute('aria-current', 'page');
  fireEvent.click(nav.getByText('取景'));
  expect(open).toHaveBeenCalledWith('first');
});

function reader(second = true) {
  return render(<EditionReader detail={details(second)} open={vi.fn()} />);
}
function setup() {
  const revoke = vi.fn();
  const create = vi.fn().mockReturnValueOnce('blob:small').mockReturnValueOnce('blob:large');
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke })
  );
  let reveal = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private cb: (values: Array<{ isIntersecting: boolean }>) => void) {}
      observe(e: Element) {
        if (e.tagName === 'FIGURE') reveal = () => this.cb([{ isIntersecting: true }]);
      }
      disconnect() {}
    }
  );
  vi.mocked(authenticatedFetch).mockImplementation(
    async () => new Response('content', { headers: { 'Content-Type': 'image/webp' } })
  );
  return { reveal: () => act(() => reveal()), revoke };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
describe('encyclopedia reader', () => {
  it('links unique section headings only when the body has two or more sections', () => {
    setup();
    const single = reader(false);
    expect(screen.queryByRole('navigation', { name: '本文目录' })).toBeNull();
    expect(screen.getAllByRole('heading', { name: '画幅比例' })).toHaveLength(1);
    single.unmount();
    reader();
    const contents = screen.getByRole('navigation', { name: '本文目录' });
    expect(within(contents).getAllByRole('button')).toHaveLength(2);
    fireEvent.click(within(contents).getByText('选择主体'));
    expect(screen.getByRole('heading', { name: '选择主体' })).toHaveFocus();
  });

  it('only requests one thumbnail on intersection and a linked large image on open', async () => {
    const { reveal, revoke } = setup();
    const view = reader();
    expect(screen.getAllByRole('figure')).toHaveLength(1);
    expect(authenticatedFetch).not.toHaveBeenCalled();
    reveal();
    const toggle = await screen.findByRole('button', { name: '示意图' });
    expect(toggle).toHaveAttribute('data-preview', 'blob:small');
    const endpoint = `https://disco.example/knowledge/entries/article/attachments/${attachmentId}/preview`;
    expect(vi.mocked(authenticatedFetch).mock.calls.map(([url]) => url)).toEqual([endpoint]);
    expect(screen.queryByText('查看原文件')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('data-preview', 'blob:large'));
    expect(vi.mocked(authenticatedFetch).mock.calls[1][0]).toBe(`${endpoint}?large=1`);
    fireEvent.click(toggle);
    expect(revoke).toHaveBeenCalledWith('blob:large');
    expect(revoke).not.toHaveBeenCalledWith('blob:small');
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:small');
  });

  it('cancels a pending enlargement on close and keeps its thumbnail', async () => {
    const { reveal, revoke } = setup();
    const view = reader();
    reveal();
    const toggle = await screen.findByRole('button', { name: '示意图' });
    let resolve: (response: Response) => void = () => {};
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    vi.mocked(authenticatedFetch).mockReturnValueOnce(response);
    fireEvent.click(toggle);
    const signal = vi.mocked(authenticatedFetch).mock.calls[1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    fireEvent.click(toggle);
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      resolve(new Response('too late', { headers: { 'Content-Type': 'image/webp' } }));
      await response;
    });
    expect(toggle).toHaveAttribute('data-preview', 'blob:small');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:small');
  });

  it('does not show broken links or an unavailable preview on invalid responses', async () => {
    const { reveal } = setup();
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(new Response('not an image'));
    reader();
    reveal();
    expect(await screen.findByText('图片暂不可用')).toBeInTheDocument();
    expect(screen.queryByText('查看原文件')).toBeNull();
    expect(screen.queryByRole('button', { name: '示意图' })).toBeNull();
  });
});
describe('numbered evidence', () => {
  const a = { id: 'source', start: 10, end: 110, textHash: 'same' };
  const b = { id: 'source', start: 200, end: 256 };
  const c = { id: 'duplicate', start: 300, end: 400, textHash: 'same' };
  const shifted = { id: 'source', start: 14, end: 112 };
  it('keeps the original URL when the selected source range cuts through a link', () => {
    const text = '参看 [说明](https://example.org/ref) 与 https://example.org/a。';
    render(
      <div>{excerptText(text, [text.indexOf('example'), text.lastIndexOf('example') + 2])}</div>
    );
    const links = screen.getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://example.org/ref',
      'https://example.org/a',
    ]);
    expect(links.every((a) => !!a.closest('mark'))).toBe(true);
  });

  it('opens a pinned conversation next to the article and renders only safe links inside the quote', async () => {
    const article = details();
    article.entry.sourceReferences = [{ id: a.id, title: '会话', contentHash: 'original' }];
    for (const row of article.entry.edition!.paragraphs) delete row.image;
    article.entry.edition!.paragraphs[0].citations = [a];
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      Response.json({
        entry: {
          id: a.id,
          kind: 'conversation',
          source: 'disco',
          sourceId: '019938bb-409d-7da0-b894-5b9810034c43',
          sourceUrl: '/s/019938bb409d7da0b8945b98/',
        },
        contentHash: 'original',
        page: { offset: a.start },
        markdown: '[文档](https://example.org/) 与 [不可信](javascript:bad)',
      })
    );
    render(<EditionReader detail={article} open={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '查看第 1 段原文' }));
    const link = await screen.findByRole('link', { name: /查看原会话/ });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('href')).toMatch(
      /^\/s\/[a-f0-9]+\/\?passage=source&version=original&start=10&end=110$/
    );
    expect(screen.getByRole('link', { name: '文档' })).toHaveAttribute(
      'href',
      'https://example.org/'
    );
    expect(screen.queryByRole('link', { name: '不可信' })).toBeNull();
  });
  it.each([true, false])(
    'retries a pinned version after append only with unchanged evidence (%s)',
    async (unchanged) => {
      const article = details();
      const open = vi.fn();
      article.entry.sourceReferences = [{ id: 'source', title: '材料', contentHash: 'original' }];
      // Isolate the versioned quotation requests from thumbnail loading.
      for (const row of article.entry.edition!.paragraphs) delete row.image;
      article.entry.edition!.paragraphs[0].citations = [a];
      const refreshed = structuredClone(article);
      refreshed.entry.sourceReferences![0].contentHash = 'appended';
      refreshed.entry.edition!.paragraphs[0].citations = [
        { ...a, textHash: unchanged ? 'same' : 'changed' },
      ];
      const replies = vi
        .mocked(authenticatedFetch)
        .mockResolvedValueOnce(Response.json({}, { status: 409 }))
        .mockResolvedValueOnce(
          Response.json({
            ...refreshed,
            sources: [{ id: 'source', available: true, revisionStatus: 'current' }],
          })
        );
      if (unchanged)
        replies.mockResolvedValueOnce(
          Response.json({
            entry: { id: 'source' },
            contentHash: 'appended',
            page: { offset: 10 },
            markdown: '保留的旧段落',
          })
        );
      render(<EditionReader detail={article} open={open} />);
      fireEvent.click(screen.getByRole('button', { name: '查看第 1 段原文' }));
      if (unchanged) {
        expect(await screen.findByText(/保留的旧段落/)).toBeVisible();
        expect(screen.queryByText('查看出处')).toBeNull();
        expect(open).not.toHaveBeenCalled();
      } else {
        expect(await screen.findByText('原文已更新或暂不可用')).toBeVisible();
      }
      expect(
        replies.mock.calls.map(([url]) => new URL(url.toString()).searchParams.get('contentHash'))
      ).toEqual(unchanged ? ['original', 'v1', 'appended'] : ['original', 'v1']);
    }
  );
  function withSources(match?: KnowledgeEntryDetail['entry']['searchMatch']) {
    const article = details();
    const open = vi.fn();
    article.entry.sourceReferences = [
      { id: 'source', title: '同一段会话', contentHash: 'original' },
      { id: 'duplicate', title: '另一次会话', contentHash: 'copy' },
    ];
    const rows = article.entry.edition!.paragraphs;
    rows[0].citations = [a, b, b];
    rows[1].citations = [b, a];
    rows[2].citations = [c, shifted];
    rows[3].citations = [{ id: 'source', start: 40, end: 47 }];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(input.toString());
      const id = url.pathname.split('/').at(-1);
      const offset = Number(url.searchParams.get('offset'));
      return Response.json({
        entry: { id },
        contentHash: url.searchParams.get('contentHash'),
        page: { offset },
        markdown: `原文片段${offset}`,
      });
    });
    render(<EditionReader detail={article} open={open} match={match} />);
    return open;
  }
  const left = { id: 'source', start: 23, end: 42, textHash: 'left' };
  const right = { id: 'source', start: 69, end: 92, textHash: 'right' };
  it('isolates generated pages, shares citation numbers and resolves only verified clicks', async () => {
    const { article, rows } = paired();
    const edition = article.entry.edition!;
    edition.path = ['摄影', '构图', '裁剪方式'];
    edition.section = '裁剪方式';
    edition.wikiHtml =
      '<article><p>比例。[1.1][1.2][2.1]</p><script>parent.focus()</script></article>';
    rows[1].citations = [left];
    rows[3].citations = [];
    edition.wikiCitations = { '1.1': right, '1.2': left, '2.1': left };
    const open = vi.fn();
    render(<EditionReader detail={article} open={open} />);
    expect(screen.getByText('摄影 / 构图 / 裁剪方式')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /构图|裁剪方式/ })).toBeNull();
    const frame = screen.getByTitle('词条正文') as HTMLIFrameElement;
    const channel = new URL(frame.src).hash.slice(1);
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    const send = vi.spyOn(frame.contentWindow!, 'postMessage');
    fireEvent.load(frame);
    const doc = send.mock.calls[0][0].html;
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("connect-src 'none'");
    expect(doc).not.toContain('<script>parent.focus()');
    expect(doc).not.toContain('原始记录');
    expect(doc).not.toContain('attachmentId');
    expect(doc).toContain('"1.2":{"index":0,"number":2}');
    expect(doc).toContain('"2.1":{"index":0,"number":2}');
    const post = (data: object, origin = 'null', source = frame.contentWindow) => {
      fireEvent(
        window,
        new MessageEvent('message', { origin, source, data: { channel, ...data } })
      );
    };
    post({ type: 'layout', height: 700, rows: [0, 100, 400, 500], slots: [123] });
    expect(frame.style.height).toBe('700px');
    expect(screen.getAllByRole('figure')).toHaveLength(1);
    const ref = { type: 'ref', key: '1.2' };
    post(ref, 'https://disco.example');
    post(ref, 'null', window);
    post({ ...ref, channel: 'wrong' });
    post({ ...ref, key: 'toString' });
    expect(authenticatedFetch).not.toHaveBeenCalled();
    post(ref);
    expect(await screen.findByText(/原文范围 23–42/)).toBeInTheDocument();
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('查看出处')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(
      send.mock.calls.filter(([data]) => data.type === 'disco:visualization-document')
    ).toHaveLength(1);
    post({ type: 'fallback' });
    expect(screen.queryByTitle('词条正文')).toBeNull();
    expect(screen.getByRole('navigation', { name: '本文目录' })).toBeVisible();
  });

  function paired() {
    setup();
    const article = details();
    article.entry.sourceReferences = [{ id: 'source', title: '原始记录', contentHash: 'original' }];
    const rows = article.entry.edition!.paragraphs;
    rows[0].citations = [right, left];
    rows[3].citations = [a];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const params = new URL(input.toString()).searchParams;
      const offset = Number(params.get('offset'));
      return Response.json({
        entry: { id: 'source' },
        contentHash: 'original',
        page: { offset },
        markdown: `原文范围 ${offset}–${offset + Number(params.get('limit'))}`,
      });
    });
    return { article, rows };
  }
  it('shares a selected passage covering two citations in one paragraph regardless of order', async () => {
    const { article } = paired();
    render(<EditionReader detail={article} open={vi.fn()} />);
    expect(screen.getByText('原文摘录（1）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看第 4 段原文' })).toHaveTextContent('[1]');
    fireEvent.click(screen.getByRole('button', { name: '查看第 1 段原文' }));
    await screen.findByText(/^原文范围 10–110/);
    expect(authenticatedFetch).toHaveBeenCalledOnce();
  });
  it('deduplicates matching excerpts without offering links to raw sources', async () => {
    const { article, rows } = paired();
    article.entry.sourceReferences!.push({
      id: 'duplicate',
      title: '另一来源',
      contentHash: 'copy',
    });
    rows[0].citations = [{ ...left, id: 'duplicate' }];
    rows[3].citations = [right, left, { ...a, end: a.start + 400 }];
    const open = vi.fn();
    render(<EditionReader detail={article} open={open} />);
    expect(screen.getByText('原文摘录（1）')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看第 4 段原文' }));
    await screen.findByText(/^原文范围 10–410/);
    expect(screen.queryByRole('button', { name: /同文出处|查看出处/ })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看第 4 段原文' }));
    fireEvent.click(screen.getByText('原文摘录（1）'));
    await screen.findByText(/原文范围 10–410/);
  });
  it('opens the searched snippet inside a shared passage at its own exact offset', async () => {
    const { article } = paired();
    const open = vi.fn();
    render(
      <EditionReader
        detail={article}
        open={open}
        match={{
          offset: markdown.indexOf('画幅。'),
          contentHash: 'v1',
          citation: true,
          excerpt: { id: 'source', start: left.start, offset: 27 },
        }}
      />
    );
    await screen.findByText(/原文范围 27–42/);
    expect(screen.queryByText('查看出处')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看第 4 段原文' }));
    await screen.findByText(/^原文范围 10–110/);
    expect(screen.getByText('原文摘录（1）')).toBeInTheDocument();
  });
  it('never infers a larger range from duplicates, conflicting speakers, attachments or unselected text', () => {
    for (const variant of [
      'duplicate',
      'speakers',
      'image',
      'file',
      'long',
      'partial',
      'missing',
    ]) {
      const { article, rows } = paired();
      if (variant === 'duplicate') rows[0].citations = [left, { ...left }];
      if (variant === 'speakers')
        rows[0].citations = [
          { ...left, speaker: 'user' },
          { ...right, speaker: 'assistant' },
        ];
      if (variant === 'image') rows[0].image = image;
      if (variant === 'file')
        rows[3].interactive = {
          version: 1,
          kind: 'crop',
          original: image,
          origin: [120, 160],
          extent: [12, 15, 92, 115],
        };
      if (variant === 'long') rows[3].citations = [{ ...a, end: a.start + 401 }];
      if (variant === 'partial') rows[3].citations = [{ ...a, start: left.start + 1 }];
      if (variant === 'missing') rows[3].citations = [];
      const view = render(<EditionReader detail={article} open={vi.fn()} />);
      const expected = ['duplicate', 'missing'].includes(variant) ? 2 : 3;
      expect(screen.getByText(`原文摘录（${expected}）`)).toBeInTheDocument();
      view.unmount();
    }
  });
  it('shows measurements only for the file link tied to those bounds', async () => {
    setup();
    const article = details();
    article.entry.sourceReferences = [{ id: 'source', title: '原始记录', contentHash: 'original' }];
    const rows = article.entry.edition!.paragraphs;
    rows[0].citations = [a, b];
    rows[3].citations = [a];
    rows[3].interactive = {
      version: 1,
      kind: 'crop',
      original: image,
      origin: [120, 160],
      extent: [12, 15, 92, 115],
    };
    vi.mocked(authenticatedFetch).mockImplementation(async (input) =>
      Response.json({
        entry: { id: 'source' },
        contentHash: 'original',
        page: { offset: Number(new URL(input.toString()).searchParams.get('offset')) },
        markdown: '[对比图](D:/photos/sample.jpg)'.padEnd(
          Number(new URL(input.toString()).searchParams.get('limit'))
        ),
      })
    );
    render(<EditionReader detail={article} open={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '查看第 1 段原文 [1]' }));
    expect(await screen.findByText(/左上角（12, 15）/)).toHaveTextContent('80 × 100');
    expect(screen.queryByText(/D:\/photos/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看第 1 段原文 [2]' }));
    await screen.findByText(/^对比图/);
    expect(screen.queryByText(/左上角（12, 15）/)).toBeNull();
  });
  it('numbers individual ranges once, independent of order, and reads only the selected one', async () => {
    setup();
    const open = withSources();
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole('button', { name: /段原文/ }).map((button) => button.textContent)
    ).toEqual(['[1]', '[2]', '[1]', '[2]', '[1]', '[3]']);
    expect(screen.getByText('原文摘录（3）')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看第 2 段原文 [2]' }));
    await screen.findByText(/^原文片段200/);
    expect(authenticatedFetch).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '查看第 3 段原文' }));
    await screen.findByText(/^原文片段300/);
    expect(screen.queryByText(/^原文片段200/)).toBeNull();
    expect(screen.queryByText('查看出处')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
  it('preserves the search offset of a duplicate range and lists each source title once', async () => {
    setup();
    const open = withSources({
      contentHash: 'v1',
      offset: markdown.indexOf('例子。'),
      citation: true,
      excerpt: { id: 'source', start: 14, offset: 71 },
    });
    await screen.findByText('…原文片段71…');
    expect(authenticatedFetch).toHaveBeenCalledOnce();
    expect(screen.queryByText('查看出处')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看第 3 段原文' }));
    fireEvent.click(screen.getByText('原文摘录（3）'));
    expect(await screen.findAllByText('同一段会话')).toHaveLength(1);
    await waitFor(() => expect(screen.getAllByText(/原文片段/)).toHaveLength(3));
    expect(screen.queryByText('查看出处')).toBeNull();
  });
});
