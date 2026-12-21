import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { category } from './categories.js';
import {
  calculate,
  caseRequest,
  editionVersion,
  extractCases,
  losesArticleFeatures,
  planArticles,
  prepareArticle,
} from './editorial.js';
import { KnowledgeLibrary } from './library.js';

const owner = { tenantId: 'kb-test', userId: 'writer' };
const sample = {
  source: 'disco' as const,
  sourceId: 'abc',
  kind: 'conversation' as const,
  title: '讨论',
  markdown: '🙂一次加法需要读取两个输入。',
};
const data = {
  domain: '计算机科学',
  section: '性能分析',
  concept: '计算强度',
  aliases: ['算术强度'],
  title: '向量相加的数据量',
  standalone: true,
  text: '输入和输出的数据宽度决定搬运量。',
  ranges: [[2, sample.markdown.length]],
};
const example = {
  paragraphs: [
    { text: '计算强度衡量每字节的运算量。', evidence: [1] },
    { text: '每个元素读两次，写一次。', evidence: [1], expression: '1/(4*3)', unit: 'FLOP/B' },
  ],
};

describe('versioned encyclopedia drafts', () => {
  let root: string;
  let library: KnowledgeLibrary;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'disco-editorial-'));
    library = new KnowledgeLibrary(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const prepare = async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const [input] = extractCases({ cases: [data] }, src, [], []);
    const item = (await library.upsertSource(owner, input))!;
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    const article = work.compose(example);
    return { src, item, work, article };
  };
  it('revisits a short legacy draft once, while leaving reviewed or richer editions alone', async () => {
    const { article, item } = await prepare();
    const old = (await library.upsertSource(owner, article))!.entry;
    const signature = createHash('sha256')
      .update(
        JSON.stringify([
          editionVersion,
          [item.entry.id, item.entry.updatedAt, item.entry.derivedFrom!.contentHash],
        ])
      )
      .digest('hex');
    const prior = { ...old, edition: { ...old.edition!, signature } };
    const [plan] = planArticles([item.entry, prior], new Set(), { [old.sourceId]: signature });
    expect(plan?.prior?.id).toBe(old.id);
    expect(plan.signature).not.toBe(signature);
    expect(
      planArticles([item.entry, prior], new Set(), { [old.sourceId]: plan.signature })
    ).toHaveLength(0);
    const done = planArticles([item.entry, old], new Set());
    expect(done).toHaveLength(0);
    expect(planArticles([item.entry, { ...prior, humanEdited: true }], new Set())).toHaveLength(0);
    expect(
      planArticles(
        [item.entry, { ...prior, organization: { ...prior.organization!, state: 'reviewed' } }],
        new Set()
      )
    ).toHaveLength(0);
    const p = prior.edition.paragraphs[0];
    const illustrated = {
      ...prior,
      edition: {
        ...prior.edition,
        paragraphs: [
          {
            ...p,
            interactive: {
              version: 1 as const,
              kind: 'table' as const,
              columns: ['x', 'y'],
              rows: [['a', 'b']],
            },
          },
        ],
      },
    };
    expect(planArticles([item.entry, illustrated], new Set())).toHaveLength(0);
    const rich = { ...prior, edition: { ...prior.edition, paragraphs: [p, p, p, p] } };
    expect(planArticles([item.entry, rich], new Set())).toHaveLength(0);
    const next = await prepareArticle(library, owner, plan);
    expect(next?.job).toMatchObject({ preserve: { features: { calculation: 1 } } });
    const sibling = { ...old, id: 'other', title: '每字节' };
    const prev = (await library.get(owner, old.id, true))!;
    expect(
      losesArticleFeatures(
        prev,
        { ...article, markdown: article.markdown.replace('每字节', '每单位') },
        [sibling]
      )
    ).toBe(true);
    expect(losesArticleFeatures(prev, article, [sibling])).toBe(false);
  });
  const preparePassages = async (first: string, second: string) => {
    const markdown = `🙂${first}\n\n## user · 2026-01-02\n${second}`;
    const src = (await library.upsertSource(owner, { ...sample, markdown }))!;
    const ranges = [first, second].map((s) => [
      markdown.indexOf(s),
      markdown.indexOf(s) + s.length,
    ]);
    const [input] = extractCases({ cases: [{ ...data, ranges }] }, src, [], []);
    await library.upsertSource(owner, input);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    return { work, src, ranges };
  };
  it.each(['compare', 'steps'])(
    'exports %s interactions once and binds them to the selected passage',
    async (mode) => {
      const { work, src, ranges } = await preparePassages(
        '另一组样本的传输时间为 37 秒。',
        '冷启动先传文件，耗时 123 秒。再次提交时复用缓存，只需发送引用。'
      );
      const first = { label: '首次', detail: '缓存为空', effect: '先传文件，耗时 123 秒' };
      const second = { label: '再次', detail: '缓存已有文件', effect: '只发送引用' };
      const block = {
        version: 1,
        kind: 'explain',
        title: '传输的内容',
        mode,
        items: [first, second],
        caption: '对照同一个文件的两次提交。',
      };
      const render = (interactive: unknown, passage = 2) => {
        const row = { evidence: [1], passageNumbers: [passage], interactive };
        return work.compose({
          paragraphs: [
            { text: '先检查缓存。', ...row },
            { text: '再决定需要发送的内容。', ...row },
          ],
        });
      };
      const article = render(block);
      const rows = article.edition!.paragraphs;
      expect(rows.map((p) => p.interactive)).toEqual([block, undefined]);
      expect(rows[0].citations).toEqual([
        { id: src.entry.id, start: ranges[1][0], end: ranges[1][1] },
      ]);
      expect(article.markdown).toContain(mode === 'steps' ? '| 步骤 |' : '| 条件 |');
      expect(article.markdown).toContain('| 再次 | 缓存已有文件 | 只发送引用 |');
      expect(article.markdown.split(block.caption)).toHaveLength(2);
      expect(article.markdown.match(/\(#ref1\)/g)).toHaveLength(2);
      expect(article.markdown).not.toContain('#ref2');
      const series = {
        ...block,
        unit: '秒',
        items: [
          { ...first, expression: '123' },
          { ...second, expression: '123-123' },
        ],
      };
      expect(render(series).edition!.paragraphs[0].interactive).toMatchObject({
        unit: '秒',
        items: [{ value: 123 }, { value: 0 }],
      });
      expect(() =>
        render({ ...series, items: [series.items[0], { ...second, expression: '37' }] })
      ).toThrow('Unverified article interaction');
      expect(() => render(block, 1)).toThrow('Unverified article interaction');
      expect(() => render(block, 3)).toThrow('Unbound passage');
      for (const invalid of [
        { ...block, title: '传输耗时 37 秒' },
        { ...block, caption: '传输耗时 23 秒' },
        { ...block, title: '例'.repeat(33) },
        { ...block, items: [first, { ...second, effect: '只用 37 秒' }] },
        { ...block, items: [first, { ...second, label: '首 次' }] },
        { ...block, items: [first, { ...second, effect: first.effect }] },
        { ...block, items: [first, { ...second, effect: second.detail }] },
      ]) {
        expect(() => render(invalid)).toThrow('Unverified article interaction');
      }
    }
  );
  it('derives the budget total and unit from this paragraph’s cited calculation only', async () => {
    const { work, src, ranges } = await preparePassages(
      '计划 00:20 到达，02:20 前须办完手续。',
      '另一趟的上车时间是 03:50。'
    );
    const block = {
      version: 1,
      kind: 'budget',
      title: '分配 120 分钟',
      partLabel: '办理手续',
      restLabel: '剩余时间',
    };
    const formula = '(2 × 60 + 20) − (0 × 60 + 20)';
    const render = (interactive: unknown, expression: string | null = formula, unit = '分钟') =>
      work.compose({
        paragraphs: [
          { text: '截止时间决定总时长。', evidence: [1], passageNumbers: [1] },
          {
            text: '先留出手续时间。',
            evidence: [1],
            passageNumbers: [1],
            interactive,
            expression: expression ?? undefined,
            unit,
          },
        ],
      });
    const article = render(block);
    const row = article.edition!.paragraphs[1];
    expect(row.interactive).toEqual({ ...block, total: 120, unit: '分钟' });
    expect(row.calculation).toEqual({ expression: formula, value: 120, unit: '分钟' });
    expect(row.citations).toEqual([{ id: src.entry.id, start: ranges[0][0], end: ranges[0][1] }]);
    expect(article.markdown).toContain('剩余时间 = 120 分钟 − 办理手续（假设值）');
    const plain = { ...block, title: '分配时间' };
    for (const invalid of [
      { ...block, total: 999 },
      { ...block, title: '分配 121 分钟' },
      { ...plain, restLabel: '办理 手续' },
      { ...plain, caption: '其中有 50 分钟可自由支配。' },
    ]) {
      expect(() => render(invalid)).toThrow('Unverified article interaction');
    }
    for (const expression of [null, '3 * 60 + 50', '20 / 0', '2 - 20', '2 - 2']) {
      expect(() => render(plain, expression)).toThrow('Unverified article interaction');
    }
    expect(() => render(plain, formula, '兆字节')).toThrow('Unverified article interaction');
  });
  it('permits zero and the computed upper bound in a split caption without treating them as observations', async () => {
    const { work } = await preparePassages(
      '线路长 45 公里，已走 18 公里。',
      '其余路段分两次走完。'
    );
    const interactive = {
      version: 1,
      kind: 'budget',
      title: '分配剩余里程',
      partLabel: '第一段',
      restLabel: '第二段',
      caption: '第一段可在 0 至 27 公里内调整。',
    };
    const article = work.compose({
      paragraphs: [
        { text: '先扣除已走里程。', evidence: [1], passageNumbers: [1] },
        {
          text: '再将剩余里程拆成两段。',
          evidence: [1, 1],
          passageNumbers: [1, 2],
          expression: '45 - 18',
          unit: '公里',
          interactive,
        },
      ],
    });
    expect(article.edition!.paragraphs[1].interactive).toEqual({
      ...interactive,
      total: 27,
      unit: '公里',
    });
    expect(article.edition!.paragraphs[1].citations).toHaveLength(2);
  });
  it('grounds tables in selected passages, exports static values and preserves role/correction context', async () => {
    const head = '## assistant · 2026-01-01\n🙂 ';
    const first = '甲 123 秒';
    const second = '乙 23.5 秒';
    const markdown = `${head + first}\n${second}\n## user · 2026-01-02\n不对，单位有误`;
    const src = (await library.upsertSource(owner, { ...sample, markdown }))!;
    const ranges = [first, second].map((s) => [
      markdown.indexOf(s),
      markdown.indexOf(s) + s.length,
    ]);
    const [input] = extractCases({ cases: [{ ...data, purpose: 'case', ranges }] }, src, [], []);
    await library.upsertSource(owner, input);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    expect(work.job.facts[0].passageContext[0]).toMatchObject({
      role: 'assistant',
      time: '2026-01-01',
      later: ['[user · 2026-01-02] 不对，单位有误'],
    });
    expect(() => work.compose(example)).toThrow('Unbound passage');
    const table = {
      version: 1,
      kind: 'table',
      columns: ['实验', '时长（秒）'],
      rows: [
        ['甲', '123'],
        ['乙', '23.5'],
      ],
    };
    const render = (interactive: unknown) =>
      work.compose({
        paragraphs: [
          { ...example.paragraphs[0], passageNumbers: [1] },
          { text: '用时对比', evidence: [1, 1], passageNumbers: [1, 2], interactive },
        ],
      });
    const article = render(table);
    expect(article.edition!.paragraphs[1].interactive).toEqual(table);
    expect(article.edition!.paragraphs[1].citations).toEqual([
      { id: src.entry.id, start: head.length, end: markdown.indexOf('\n## user') },
    ]);
    expect(article.markdown).toContain('| 乙 | 23.5 |');
    expect(article.markdown.indexOf('## 图表数据')).toBeLessThan(
      article.markdown.indexOf('## 来源')
    );
    for (const invalid of [
      {
        ...table,
        rows: [
          ['甲', '23'],
          ['乙', '23.5'],
        ],
      },
      { ...table, rows: [['甲'], ['乙', '23.5']] },
      {
        ...table,
        rows: [
          ['甲', '123'],
          ['甲', '123'],
        ],
      },
      { ...table, columns: ['javascript:foo', '时长'] },
      { ...table, script: 'evil()' },
      { kind: 'compare', version: 1 },
    ]) {
      const draft = render(invalid);
      expect(draft.edition!.paragraphs[1].interactive).toBeUndefined();
      expect(draft.markdown).not.toContain('## 图表数据');
    }
  });
  it('reuses one source table once even when adjacent paragraphs repeat that source', async () => {
    const markdown = [
      '下表给出实测结果。',
      '| 文件 | 耗时（秒） |',
      '| --- | --- |',
      '| 样本甲 | 30 |',
      '| 样本乙 | 18 |',
    ].join('\n');
    const src = (await library.upsertSource(owner, { ...sample, markdown }))!;
    const ranges = markdown
      .split('\n')
      .map((s) => [markdown.indexOf(s), markdown.indexOf(s) + s.length]);
    const [input] = extractCases({ cases: [{ ...data, ranges }] }, src, [], []);
    await library.upsertSource(owner, input);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    const table = (passageNumbers: number[]) =>
      work.compose({
        paragraphs: ['样本甲的耗时是 30 秒。', '样本乙的耗时是 18 秒。'].map((text) => ({
          text,
          evidence: passageNumbers.map(() => 1),
          passageNumbers,
        })),
      });
    const article = table([1, 2, 3, 4, 5]);
    expect(article.edition!.paragraphs.map((p) => p.interactive?.kind)).toEqual([
      'table',
      undefined,
    ]);
    expect(article.markdown.split('| 样本甲 | 30 |')).toHaveLength(2);
    expect(table([1, 2, 4, 5]).markdown).not.toContain('## 图表数据');
  });
  it('uses the specific passage per claim, reuses footnotes and keeps reader-only links out of dependencies', async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const study = {
      ...data,
      ranges: [
        [2, 6],
        [6, sample.markdown.length],
      ],
      purpose: 'case',
    };
    const [input] = extractCases({ cases: [study] }, src, [], []);
    const item = (await library.upsertSource(owner, input))!;
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    const paragraphs = [1, 2, 1].map((n) => ({
      ...example.paragraphs[n - 1],
      passageNumbers: [n],
    }));
    const article = work.compose({ paragraphs });
    expect(article.edition?.paragraphs.map((p) => p.citations.map((c) => c.start))).toEqual([
      [2],
      [6],
      [2],
    ]);
    expect(article.markdown.match(/\(#ref1\)/g)).toHaveLength(2);
    expect(article.markdown).not.toContain('ref3');
    expect(() =>
      work.compose({ paragraphs: [...paragraphs, { ...paragraphs[0], passageNumbers: [3] }] })
    ).toThrow();
    const saved = (await library.upsertSource(owner, article))!;
    const reader = (await library.get(owner, saved.entry.id, true))!.entry.edition!;
    expect(reader.caseIds).toEqual([item.entry.id]);
    const hashes = reader.paragraphs.map((p) => p.citations[0].textHash);
    expect(hashes[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(hashes[0]).toEqual(hashes[2]);
    expect(hashes[0]).not.toEqual(hashes[1]);
    expect(
      (await library.get(owner, saved.entry.id))!.entry.edition?.paragraphs[0].citations[0].textHash
    ).toBeUndefined();
    expect(extractCases({ cases: [{ ...study, purpose: 'discard' }] }, src, [], [])).toEqual([]);
    const [illustration] = extractCases(
      { cases: [{ ...study, purpose: 'illustration' }] },
      src,
      [],
      []
    );
    expect(illustration.edition.caseStudy).toBe(false);
    expect(illustration.edition.standalone).toBe(false);
    await library.upsertSource(owner, illustration);
    expect((await library.get(owner, saved.entry.id, true))!.entry.edition?.caseIds).toEqual([]);
    expect((await library.get(owner, saved.entry.id))!.entry.edition?.caseIds).toEqual([
      item.entry.id,
    ]);
  });
  it('groups disciplines without renaming existing files, edited topics or deleted drafts', async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const legacy = {
      ...data,
      domain: '计算机图形学',
      section: '网格建模',
      concept: '顶点绕序',
      aliases: [],
    };
    const [fresh] = extractCases({ cases: [legacy] }, src, [], []);
    expect(fresh.edition).toMatchObject({ domain: '计算机科学', section: '计算机图形学' });
    // Simulate a historical item whose id was computed from its former domain.
    const seed = {
      ...src.entry,
      edition: { ...fresh.edition, domain: legacy.domain, section: legacy.section },
    };
    const [old] = extractCases({ cases: [legacy] }, src, [seed], []);
    expect(old.sourceId).not.toEqual(fresh.sourceId);
    const item = (await library.upsertSource(owner, old))!;
    const visible = await library.catalog(owner, {
      edition: 'case',
      domain: '计算机科学',
      section: '计算机图形学',
    });
    expect(visible.total).toBe(1);
    expect((await library.catalog(owner, { edition: 'wiki' })).total).toBe(0);
    expect(visible.overview.directory).toMatchObject([
      { domain: '计算机科学', section: '计算机图形学', cases: 1 },
    ]);
    expect((await library.get(owner, item.entry.id))?.entry.edition).toMatchObject({
      domain: '计算机科学',
      section: '计算机图形学',
    });
    expect((await library.list(owner, { edition: 'case', query: '计算机科学' })).total).toBe(1);
    expect((await library.list(owner, { edition: 'case', query: '网格建模' })).total).toBe(1);
    expect((await library.catalog(owner, { noteType: 'personal' })).overview.noteTopics).toEqual(
      []
    );
    const stored = await library.snapshot(owner);
    expect(stored.find((x) => x.id === item.entry.id)?.edition?.domain).toBe('计算机图形学');
    const next = { ...legacy, domain: '计算机科学', section: '计算机图形学' };
    expect(extractCases({ cases: [next] }, src, stored, [])[0].sourceId).toBe(old.sourceId);
    expect(extractCases({ cases: [next] }, src, [], [], new Set([old.sourceId]))).toHaveLength(0);
    const prior = planArticles(stored, new Set())[0];
    expect(
      planArticles([{ ...item.entry, edition: fresh.edition }], new Set([prior.sourceId]))
    ).toHaveLength(0);
    expect(category({ domain: '计算机网络', section: '下载故障排查' })).toEqual({
      domain: '计算机科学',
      section: '计算机网络',
    });
    expect(category({ domain: '游戏', section: 'KSP合同机制' })).toEqual({
      domain: '游戏',
      section: '坎巴拉太空计划',
    });
    expect(category({ domain: '电子游戏', section: '任务规划' }).domain).toBe('游戏');
    expect(category({ domain: '摄影', section: '影调调整' }).section).toBe('后期处理');
    expect(category({ domain: '生物学', section: '网络结构' })).toEqual({
      domain: '生物学',
      section: '网络结构',
    });
  });
  it('surfaces article retries only for a current plan and respects cooldown across restarts', async () => {
    const { item } = await prepare();
    const [plan] = await library.articlePlans(owner, await library.snapshot(owner));
    await library.recordArticleFailure(owner, plan.sourceId, {
      signature: plan.signature,
      retryAt: new Date(Date.now() + 300000).toISOString(),
      message: '需要重试',
    });
    const reopened = new KnowledgeLibrary(root);
    expect((await reopened.status(owner)).processing?.summary).toMatchObject({
      failed: 1,
      pendingArticles: 0,
      articleRetries: [{ title: '计算强度', message: '需要重试' }],
    });
    expect(await reopened.articlePlans(owner, await reopened.snapshot(owner))).toEqual([]);
    expect(
      (await reopened.status({ ...owner, userId: 'other' })).processing?.summary.articleRetries
    ).toBeUndefined();
    await reopened.remove(owner, item.entry.id);
    expect((await reopened.status(owner)).processing?.summary.articleRetries).toBeUndefined();
  });
  it('suggests relevant concepts without requiring their exact name in the new source', async () => {
    const { src, item } = await prepare();
    const related = caseRequest(
      { ...src.entry, id: 'new', title: '浮点吞吐' },
      [item.entry],
      '向量加法受带宽影响'
    );
    expect(related.job.vocabulary).toEqual([['计算机科学', '性能分析', '计算强度', '算术强度']]);
    expect(caseRequest(src.entry, [item.entry], '画面光线').job.vocabulary).toEqual([]);
    expect(
      caseRequest(src.entry, [{ ...item.entry, needsReview: true }], '计算强度').job.vocabulary
    ).toEqual([]);
    const [different] = extractCases(
      { cases: [{ ...data, concept: '访存带宽', aliases: [] }] },
      src,
      [item.entry],
      []
    );
    expect(different.edition.concept).toBe('访存带宽');
  });
  it('prefers exact concepts to aliases and keeps ambiguous names separate', async () => {
    const { src, item } = await prepare();
    const alt = {
      ...item.entry,
      edition: { ...item.entry.edition!, concept: '算术强度', aliases: ['强度'] },
    };
    const ambiguous = {
      ...item.entry,
      edition: { ...item.entry.edition!, aliases: ['算术强度', '强度'] },
    };
    const cases = extractCases(
      { cases: ['算术强度', '强度'].map((concept) => ({ ...data, concept, aliases: [] })) },
      src,
      [ambiguous, alt],
      []
    );
    expect(cases.map((c) => c.edition.concept)).toEqual(['算术强度', '强度']);
  });
  it('parks a weak article across restarts and revisits it only when support changes', async () => {
    const { item, work } = await prepare();
    expect(work.job.support).toEqual([{ numbers: [1], standalone: true }]);
    const reviewed = await library.edit(owner, item.entry.id, item.markdown, item.entry.updatedAt);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const pending = (await library.status(owner)).processing!.summary.pending;
    await library.deferArticle(owner, plan.sourceId, plan.signature);
    library = new KnowledgeLibrary(root);
    expect(await library.articlePlans(owner, await library.snapshot(owner))).toHaveLength(0);
    expect((await library.status(owner)).processing!.summary.pending).toBe(pending - 1);
    expect((await library.status(owner)).processing!.summary.awaitingEvidence).toBe(1);
    const unchanged = await library.get(owner, item.entry.id);
    expect(unchanged?.markdown).toBe(item.markdown);
    expect(unchanged?.entry.updatedAt).toBe(reviewed?.entry.updatedAt);
    const second = (await library.upsertSource(owner, {
      ...sample,
      sourceId: 'two',
      markdown: `${sample.markdown}扩展`,
    }))!;
    const [another] = extractCases(
      { cases: [{ ...data, text: '补充分母的定义。' }] },
      second,
      [item.entry],
      []
    );
    await library.upsertSource(owner, another);
    const [again] = await library.articlePlans(owner, await library.snapshot(owner));
    expect(again.signature).not.toEqual(plan.signature);
    expect((await library.status(owner)).processing!.summary.awaitingEvidence).toBeUndefined();
    expect(again.cases).toHaveLength(2);
  });
  it('does not conflate homonyms across subjects in later extractions', async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const uses = ['计算机网络', '计算机图形学'].map((domain) => ({
      ...data,
      domain,
      concept: '节点',
      aliases: [],
    }));
    const drafts = extractCases({ cases: uses }, src, [], []);
    expect(drafts).toHaveLength(2);
    for (const item of drafts) await library.upsertSource(owner, item);
    const stored = await library.snapshot(owner);
    const repeated = extractCases({ cases: [...uses].reverse() }, src, stored, []);
    expect(repeated.map((d) => d.sourceId)).toEqual(drafts.map((d) => d.sourceId).reverse());
    expect(new Set(planArticles(stored, new Set()).map((p) => p.sourceId)).size).toBe(2);
  });
  it('unifies confirmed synonyms across overlapping sections and preserves the published key', async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const entry = {
      ...data,
      domain: '电子工程',
      section: '电源设计',
      concept: '开尔文连接',
      aliases: [],
    };
    const [merged] = extractCases(
      { cases: [entry, { ...entry, concept: '开尔文采样', section: 'PCB 设计' }] },
      src,
      [],
      []
    );
    expect(merged.edition.concept).toBe('开尔文采样');
    expect(merged.edition.aliases).toContain('开尔文连接');
    const base = (await library.upsertSource(owner, merged))!.entry;
    const prior = {
      ...base,
      id: 'old',
      sourceId: 'article:old',
      edition: { ...merged.edition, kind: 'article' as const, scoped: true },
    };
    const old = {
      ...base,
      id: 'second',
      edition: { ...merged.edition, concept: '开尔文连接', section: '电源设计' },
    };
    const plans = planArticles([old, base, prior], new Set());
    expect(plans).toHaveLength(1);
    expect(plans[0].cases).toHaveLength(2);
    expect(plans[0].sourceId).toBe('article:old');
    expect(planArticles([{ ...base, title: '选择沿用上一轮' }], new Set())).toEqual([]);
  });
  it('opens a long quotation at the actual matching text', async () => {
    const markdown = `${'字'.repeat(1234)}检测引用落点`;
    const src = (await library.upsertSource(owner, { ...sample, markdown }))!;
    const [input] = extractCases(
      { cases: [{ ...data, ranges: [[0, markdown.length]] }] },
      src,
      [],
      []
    );
    await library.upsertSource(owner, input);
    const list = await library.list(owner, { edition: 'case', query: '检测引用落点' });
    expect(list.entries[0].searchMatch?.excerpt).toEqual({
      id: src.entry.id,
      start: 0,
      offset: 1174,
    });
  });
  it('uses domain-scoped synonyms, rejects split surrogates, and skips duplicate fragments', async () => {
    const src = (await library.upsertSource(owner, sample))!;
    const cases = extractCases(
      {
        cases: [
          data,
          data,
          { ...data, aliases: [], concept: '算术强度', text: '示例中每项三个数。' },
          { ...data, domain: '独立领域', concept: '算术强度' },
        ],
      },
      src,
      [],
      []
    );
    expect(cases).toHaveLength(2);
    expect(cases[0].edition.paragraphs).toHaveLength(2);
    expect(cases[0].markdown).not.toContain('一次加法需要读取两个输入');
    for (const ranges of [[[1, 3]], [[2, 250]], [[3, 3]], [[4, 2]]])
      expect(() => extractCases({ cases: [{ ...data, ranges }] }, src, [], [])).toThrow();
  });
  it('preserves a verified passage across appended messages only and still resummarizes the source', async () => {
    const { article, src, item } = await prepare();
    const page = (await library.upsertSource(owner, article))!;
    const appended = (await library.upsertSource(owner, {
      ...sample,
      markdown: `${sample.markdown}\n\n## user · 2026-10-01\n\n另一个话题`,
    }))!;
    const shown = await library.get(owner, page.entry.id, true);
    expect(shown?.entry.sourceReferences?.[0].contentHash).toEqual(appended.contentHash);
    expect(shown?.sources?.[0].revisionStatus).toBe('current');
    expect(appended.entry.summaryContentHash).not.toBe(appended.contentHash);
    expect((await library.get(owner, item.entry.id))?.entry.derivedFrom?.contentHash).toBe(
      src.contentHash
    );
    const [plan] = planArticles(
      (await library.snapshot(owner)).filter((e) => e.id !== page.entry.id),
      new Set()
    );
    expect(await prepareArticle(library, owner, plan)).toBeDefined();
    await library.upsertSource(owner, {
      ...sample,
      markdown: appended.markdown.replace('两个', '三个'),
    });
    expect(await library.get(owner, page.entry.id, true)).toBeNull();
  });
  it('ignores a changed input during generation and retires an earlier version until rebuilt', async () => {
    const { src, article } = await prepare();
    const first = (await library.upsertSource(owner, article))!;
    const edited = (await library.upsertSource(owner, {
      ...sample,
      markdown: `${sample.markdown}结果还要写回。`,
    }))!;
    expect(await library.upsertSource(owner, article)).toBeNull();
    expect(await library.get(owner, first.entry.id)).toBeNull();
    expect(await library.openMarkdown(owner, first.entry.id)).toBeNull();
    expect((await library.list(owner, { edition: 'article' })).total).toBe(0);
    const [newCase] = extractCases({ cases: [data] }, edited, [], []);
    await library.upsertSource(owner, newCase);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const second = (await prepareArticle(library, owner, plan))!;
    const saved = (await library.upsertSource(owner, second.compose(example)))!;
    expect(saved.entry.id).toBe(first.entry.id);
    expect(saved.entry.sourceReferences?.[0]).toMatchObject({
      id: src.entry.id,
      contentHash: edited.contentHash,
    });
    expect(saved.entry.indexStatus).toBe('pending');
    expect(planArticles(await library.snapshot(owner), new Set())).toEqual([]);
    await library.remove(owner, saved.entry.id);
    expect(
      planArticles(await library.snapshot(owner), await library.deletedSourceKeys(owner))
    ).toEqual([]);
  });
  it('honours local Markdown edits made while a model response was in flight', async () => {
    const { article, src, work } = await prepare();
    const old = (await library.upsertSource(owner, article))!;
    await writeFile(
      join(library.ownerPath(owner), old.entry.relativePath),
      '# 人工改写\n保留我的判断',
      'utf8'
    );
    const late = await library.upsertSource(owner, work.compose(example));
    expect(late?.markdown).toContain('保留我的判断');
    expect(late?.entry.edition?.paragraphs).toEqual([]);
    await library.remove(owner, src.entry.id);
    const kept = await library.get(owner, old.entry.id);
    expect(kept?.entry).toMatchObject({ needsReview: true, humanEdited: true });
    expect(kept?.markdown).toContain('保留我的判断');
    expect((await library.list(owner, { edition: 'article' })).total).toBe(0);
    expect((await library.list(owner, { query: '人工改写' })).entries[0]?.needsReview).toBe(true);
  });
  it('resolves only pictures attached to the same conversation and rejects missing evidence', async () => {
    const { work, src } = await prepare();
    const shared = {
      ...src.entry,
      id: 'pic-1',
      kind: 'document' as const,
      sourceId: 'upload:picture',
      parentSourceId: 'abc',
      attachments: [
        { id: 'file', name: '图表.png' },
        { id: 'pdf', name: '原件.pdf' },
      ],
    };
    const inputs = caseRequest(src.entry, [
      shared,
      { ...shared, id: 'pic-2', parentSourceId: 'elsewhere' },
      { ...shared, id: 'pic-3', source: 'codex' },
    ]);
    expect(inputs.job.images).toEqual(['图表.png']);
    const [item] = extractCases(
      { cases: [{ ...data, image: 0, caption: '运算量' }] },
      src,
      [],
      inputs.images
    );
    expect(item.edition.paragraphs[0].image?.attachmentId).toBe('file');
    expect(work.job.facts[0].passages).toEqual([sample.markdown.slice(2)]);
    expect(() =>
      work.compose({
        paragraphs: [example.paragraphs[0], { ...example.paragraphs[1], evidence: [5] }],
      })
    ).toThrow();
    expect(() =>
      work.compose({
        paragraphs: [example.paragraphs[0], { ...example.paragraphs[1], heading: '为什么？' }],
      })
    ).toThrow();
  });
  it('recomputes numeric expressions without evaluating source code or nonfinite values', () => {
    expect(calculate('23.05 × 3600 ÷ 1063')).toBeCloseTo(78.06, 1);
    expect(calculate('1/(2+3)*5 - 2')).toBe(-1);
    for (const expr of ['1/0', '2+Infinity', '1++2', 'x()', '2*(3', '1 2', '1e9', '0/0'])
      expect(calculate(expr)).toBeUndefined();
  });
});
