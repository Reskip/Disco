import type { KnowledgeEntry } from '@disco/core/types';
import { describe, expect, it } from 'vitest';
import { plainWikiText, wikiQuery, wikiQuoteIndex } from './wiki-search.js';

const markdown =
  '画幅\n\n## 裁剪\n画面使用 4∶5 的比例，尺寸为 2680 × 3350。\n\n## 对比\n这是补充资料。';
const entry = {
  title: '裁剪',
  edition: {
    kind: 'article',
    concept: '裁剪',
    aliases: ['裁切'],
    paragraphs: [
      { start: 0, end: 2, citations: [] },
      { start: markdown.indexOf('画面'), end: markdown.indexOf('。') + 1, citations: [] },
      {
        start: markdown.indexOf('这是'),
        end: markdown.length,
        citations: [],
        supplement: true,
        interactive: {
          version: 1,
          kind: 'table',
          caption: '取景对照',
          columns: ['主体'],
          rows: [['后视镜']],
        },
      },
    ],
  },
} as KnowledgeEntry;
describe('wiki reader search', () => {
  it.each(['4:5', '4∶5', '4：5'])(
    'matches ratios in quotations at the source position: %s',
    (q) => {
      const raw = '示例 2,680 × 3,350 取景为 ４ ： ５';
      expect(wikiQuoteIndex(raw, q)).toBe(raw.indexOf('４'));
    }
  );
  it.each(['4∶5', '4:5', '4：5', '4 : 5', '2680×3350', '2680 x 3350'])(
    'locates %s at the same paragraph',
    (q) => {
      expect(wikiQuery(q)(entry, markdown)).toMatchObject({
        paragraph: 1,
        offset: markdown.indexOf('画面'),
      });
    }
  );
  it('links to rich labels and supplementary tables', () => {
    expect(wikiQuery('后视镜')(entry, markdown)).toMatchObject({ paragraph: 2 });
    expect(wikiQuery('取景对照')(entry, markdown)?.snippet).toContain('后视镜');
    expect(wikiQuery('裁切')(entry, markdown)?.score).toBeGreaterThan(90);
  });
  it('does not use fuzzy recall or a single shared term', () => {
    expect(wikiQuery('计算强度')({ ...entry, title: '过盈配合' }, '计算应力')).toBeUndefined();
    expect(wikiQuery('GPS 装配公差')({ ...entry, title: 'GPS 轨迹' }, markdown)).toBeUndefined();
    expect(wikiQuery('裁剪 画面')(entry, markdown)?.paragraph).toBe(1);
  });
  it('omits local addresses and raw markdown from snippets', () => {
    expect(
      plainWikiText(
        '## [结论](https://demo.example) [1](#ref1)\n**对照** D:/local-notes/secret.txt'
      )
    ).toBe('结论 对照');
  });
});
