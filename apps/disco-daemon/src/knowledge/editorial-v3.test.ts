import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isKnowledgeIcon, knowledgeIconExamples } from '@disco/core/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveIcons } from './directory-icons.js';
import { conceptCatalog, extractCases, planArticles, prepareArticle } from './editorial.js';
import { KnowledgeLibrary } from './library.js';

const owner = { tenantId: 'sandbox', userId: 'test-wiki' };
const sample = {
  source: 'disco' as const,
  sourceId: 'one',
  kind: 'conversation' as const,
  title: '例子',
  markdown: '选取同一组观察值。计算其中的平均数。',
};
const fact = {
  domain: '数学',
  section: '描述统计',
  concept: '样本平均数',
  conceptId: 'a'.repeat(64),
  path: ['数学', '统计学', '描述统计'],
  definition: '样本各观测值之和除以观测值个数。',
  title: '样本均值计算',
  aliases: ['均值'],
  standalone: true,
  study: false,
  text: '按个数均摊总和。',
  ranges: [
    [0, 9],
    [9, sample.markdown.length],
  ],
};
const article = {
  wikiHtml: '<p>用总和除以个数。[1.2]</p>',
  paragraphs: [{ text: '用总和除以个数。', evidence: [1], passageNumbers: [2] }],
};
describe('wiki-v3 directory and original citations', () => {
  let dir: string;
  let library: KnowledgeLibrary;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'disco-wiki-v3-'));
    library = new KnowledgeLibrary(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const prepare = async (rows = [fact]) => {
    const src = (await library.upsertSource(owner, sample))!;
    const drafts = extractCases({ pipeline: 'wiki-v3', cases: rows }, src, [], []);
    for (const draft of drafts) await library.upsertSource(owner, draft);
    const all = await library.snapshot(owner);
    const plans = planArticles(all, new Set());
    return { src, all, plans };
  };
  it('keeps the path separate from editorial level and distinct homonyms apart', async () => {
    const other = { ...fact, conceptId: 'b'.repeat(64), path: ['数学', '概率论', '描述统计'] };
    const { all, plans, src } = await prepare([fact, other]);
    expect(plans).toHaveLength(2);
    expect(conceptCatalog(all, src.entry.id).map((row) => row.path)).toEqual([
      fact.path,
      other.path,
    ]);
    for (const plan of plans) {
      const work = (await prepareArticle(library, owner, plan))!;
      expect(work.job.pipeline).toBe('wiki-v3');
      expect(work.job.support[0].standalonePassages).toEqual([
        [1, 1],
        [1, 2],
      ]);
      expect(() =>
        work.compose({
          ...article,
          paragraphs: [{ text: '无效脚注', evidence: [1], passageNumbers: [3] }],
        })
      ).toThrow();
      const input = work.compose(article);
      const published = (await library.upsertSource(owner, input))!;
      const opened = await library.get(owner, published.entry.id, true);
      expect(opened?.entry.edition?.wikiHtml).toBe(article.wikiHtml);
      expect(opened?.entry.edition?.wikiCitations?.['1.2']).toMatchObject({
        id: src.entry.id,
        start: 9,
        end: sample.markdown.length,
        textHash: expect.any(String),
      });
      expect(opened?.entry.edition?.caseIds).toEqual([]);
    }
    const menu = await library.catalog(owner, { edition: 'wiki' });
    expect(menu.overview.directory).toHaveLength(2);
    expect(menu.entries.every((item) => !item.edition?.wikiHtml)).toBe(true);
    const match = await library.catalog(owner, { edition: 'wiki', query: '统计学' });
    expect(match.entries.map((item) => item.edition?.path)).toEqual([fact.path]);
    expect((await library.catalog({ ...owner, userId: 'empty' }, { edition: 'wiki' })).total).toBe(
      0
    );
    const inventory = await library.pendingTopics(owner, await library.snapshot(owner));
    if (!inventory) throw new Error('missing inventory');
    const proposal = {
      groups: [
        { title: '分布', path: ['数学', '统计'], intro: '从位置理解一组数。', members: [1, 2] },
      ],
      archive: [],
    };
    for (const members of [[1], [1, 1], [1, 3]])
      await expect(
        library.applyTopics(owner, inventory.signature, {
          groups: [{ ...proposal.groups[0], members }],
          archive: [],
        })
      ).rejects.toThrow();
    await library.applyTopics(owner, inventory.signature, proposal);
    const grouped = await library.catalog(owner, { edition: 'wiki' });
    expect(grouped.total).toBe(1);
    const topic = grouped.overview.directory?.[0].links?.[0];
    expect(topic?.title).toBe('分布');
    expect(topic?.chapters).toHaveLength(2);
    expect((await library.catalog(owner, { edition: 'wiki', query: '分布' })).total).toBe(1);
    expect(await library.pendingTopics(owner, await library.snapshot(owner))).toBeUndefined();
    for (const c of topic?.chapters ?? [])
      expect((await library.get(owner, c.id, true))?.entry.edition?.wikiHtml).toBeTruthy();
    await library.upsertSource(owner, {
      ...sample,
      markdown: sample.markdown + '更正：其中一个观察有误。',
    });
    await expect(library.applyTopics(owner, inventory.signature, proposal)).rejects.toThrow();
    expect((await library.catalog(owner, { edition: 'wiki' })).total).toBe(0);
  });
  it('fills only missing icons, independently of editorial revisions and without title or chapter data', async () => {
    const { plans } = await prepare();
    const work = (await prepareArticle(library, owner, plans[0]))!;
    await library.upsertSource(owner, work.compose(article));
    const pending = () =>
      library.snapshot(owner).then((rows) => library.pendingTopics(owner, rows));
    const job = await pending();
    if (job?.job.kind !== 'directory') throw new Error('missing directory');
    const propose = async (domain: string) =>
      library.applyTopics(owner, job.signature, {
        groups: [
          { title: '分布', path: [domain, '统计'], intro: '从位置理解一组数。', members: [1] },
        ],
        archive: [],
      });
    await propose('未见过的分类');
    const request = await pending();
    if (request?.job.kind !== 'icons') throw new Error('no icons');
    expect(request.job.domains).toEqual(['未见过的分类']);
    expect(request.job.examples).toContainEqual({ domain: '数学', path: expect.any(String) });
    expect(request.job).not.toHaveProperty('articles');
    const submit = (icons: unknown[]) => library.applyIcons(owner, request.signature, { icons });
    const path = 'M3 3H21V21H3Z';
    await expect(
      submit([
        { n: 2, path },
        { n: 1, path: '<svg onload="alert(1)"/>' },
      ])
    ).rejects.toThrow();
    expect((await pending())?.signature).toBe(request.signature);
    await propose('更名分类');
    await expect(submit([{ n: 1, path }])).rejects.toThrow();
    const changed = await pending();
    if (changed?.job.kind !== 'icons') throw new Error('missing renamed domain');
    await library.applyIcons(owner, changed.signature, { icons: [{ n: 1, reuse: '地理信息' }] });
    const another = new KnowledgeLibrary(dir);
    const menu = await another.catalog(owner, { edition: 'wiki' });
    expect(menu.overview.domainIcons).toEqual([
      { domain: '更名分类', path: knowledgeIconExamples.get('地理信息') },
    ]);
    expect(await pending()).toBeUndefined();
    expect(
      (await another.catalog({ ...owner, userId: 'other' }, { edition: 'wiki' })).overview
        .domainIcons
    ).toBeUndefined();
    await propose('未见过的分类');
    expect((await pending())?.signature).toBe(request.signature);
    await submit([{ n: 1, path }]);
    const next = await another.catalog(owner, { edition: 'wiki', query: '分布' });
    expect(next.overview.domainIcons).toEqual([{ domain: '未见过的分类', path }]);
    expect(await pending()).toBeUndefined();
  });

  it('bounds generated geometry and skips invalid or unrequested paths without losing valid icons', () => {
    const path = 'M4 19V9Q12 2 20 9V19Z';
    for (const example of knowledgeIconExamples.values())
      expect(isKnowledgeIcon(example)).toBe(true);
    for (const bad of [
      'M1 1',
      'M1 1L4',
      'M1 2H20',
      'M1 1L1 1Z',
      'M1 1L18 24Z" style="x',
      'M1 2L40 18',
      'M1 2A4 4 0 2 1 22 16',
      'M1 2L19 17Z3 1',
      'M1 2' + 'L17 18'.repeat(200),
    ])
      expect(isKnowledgeIcon(bad)).toBe(false);
    expect(
      resolveIcons(
        { kind: 'icons', domains: ['甲', '乙'], examples: [] },
        {
          icons: [
            { n: 1, path },
            { n: 2, reuse: '不存在' },
            { n: 3, path },
          ],
        }
      )
    ).toEqual([{ domain: '甲', path }]);
  });

  it('reuses an approved concept across sources, rejects loops and forged audit claims', async () => {
    const { all, src } = await prepare();
    const next = (await library.upsertSource(owner, {
      ...sample,
      sourceId: 'next',
      markdown: sample.markdown + '另一个例子。',
    }))!;
    const make = (row: object) =>
      extractCases({ pipeline: 'wiki-v3', cases: [{ ...fact, ...row }] }, next, all, []);
    expect(() => make({ verifiedIndex: 0 })).toThrow();
    expect(() => make({ path: ['数学', '统计学', '数学', '描述统计'] })).toThrow();
    const [input] = make({ concept: '平均值' });
    expect(input.edition.concept).toBe(fact.concept);
    await library.upsertSource(owner, input);
    const entries = await library.snapshot(owner);
    expect(conceptCatalog(entries, src.entry.id)[0].cases).toHaveLength(2);
    expect(planArticles(entries, new Set())).toHaveLength(1);
  });
});
