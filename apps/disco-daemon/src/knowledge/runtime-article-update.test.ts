import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantScopeAwareDatabase } from '@disco/core/db';
import type { KnowledgeInteractiveBlock, KnowledgeOwner } from '@disco/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ArticlePlan, draft, extractCases, prepareArticle } from './editorial.js';
import { KnowledgeLibrary } from './library.js';
import { KnowledgeRuntime } from './runtime.js';
import { ASSISTANT_ONLY_REASON, isAssistantOnlyCodex } from './sources.js';

const owner = { tenantId: 'tests', userId: 'temporary-writer' };
const topic = { domain: '计算机科学', section: '性能分析', concept: '计算强度', aliases: [] };
const table: KnowledgeInteractiveBlock = {
  kind: 'table',
  version: 1,
  columns: ['读', '写'],
  rows: [
    ['8', '4'],
    ['16', '8'],
  ],
};
const roofline: KnowledgeInteractiveBlock = {
  kind: 'roofline',
  version: 1,
  peak: 50,
  bandwidth: 1,
  min: 0.5,
  max: 3,
  step: 0.5,
  examples: [
    { label: '加法', intensity: 0.25 },
    { label: '乘法', intensity: 2 },
  ],
};
const coverage: KnowledgeInteractiveBlock = {
  kind: 'coverage',
  version: 1,
  before: 1,
  total: 4,
  edges: ['甲', '乙'],
  covered: [],
};
const response = (interactive?: KnowledgeInteractiveBlock) => ({
  editorial: {
    paragraphs: [
      { text: '重新解释数据传输。', evidence: [1], interactive },
      { text: '展示在给定条件下的结果。', evidence: [1] },
    ],
  },
});
const inputText = '读 8 写 4，读 16 写 8，带宽为 1 TB/s，0.5 3 50 加法 0.25 乘法 2 甲 乙';

describe('automatic encyclopedia updates', () => {
  let root: string;
  let library: KnowledgeLibrary;
  let writer: {
    writeArticle(owner: KnowledgeOwner, plan: ArticlePlan): Promise<void>;
    summarizeOwner(owner: KnowledgeOwner): Promise<'local' | undefined>;
    archiveReady: Set<string>;
  };
  let model: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'disco-article-update-'));
    library = new KnowledgeLibrary(root);
    model = vi.fn().mockResolvedValue(response());
    const runtime = new KnowledgeRuntime({}, {} as TenantScopeAwareDatabase, {});
    Object.assign(runtime, { library, stopped: false, engine: { summarizeContent: model } });
    writer = runtime as unknown as typeof writer;
    Object.assign(writer, { assertWritable: vi.fn().mockResolvedValue(undefined) });
    writer.archiveReady.add(JSON.stringify([owner.tenantId, owner.userId]));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const plans = async () => library.articlePlans(owner, await library.snapshot(owner));
  const receipt = {
    source: 'codex' as const,
    kind: 'conversation' as const,
    title: '轨迹检查',
    sourceId: 'host-receipt',
    activity: { archived: true },
    markdown: '# 检查结果\n\n## assistant · 2026-12-17T09:00:00Z\n\n已核对全部记录。',
  };
  it('distinguishes real host requests from assistant receipts and injected context', () => {
    const example = receipt.markdown + '\n~~~md\n## user · 2026-12-17\n示例标题\n~~~';
    expect(isAssistantOnlyCodex(receipt, example)).toBe(true);
    expect(
      isAssistantOnlyCodex(
        receipt,
        '## user · 2026\n<environment_context>auto</environment_context>\n' +
          example.slice(example.indexOf('## assistant'))
      )
    ).toBe(true);
    for (const input of ['好的', 'https://example.com', '[图片，原始引用保存在会话记录中]']) {
      expect(isAssistantOnlyCodex(receipt, example + '\n## user · 2026\n' + input)).toBe(false);
    }
    expect(isAssistantOnlyCodex(receipt, '一份没有角色头的旧资料')).toBe(false);
    expect(isAssistantOnlyCodex({ ...receipt, source: 'disco' }, example)).toBe(false);
    expect(isAssistantOnlyCodex({ ...receipt, kind: 'document' }, example)).toBe(false);
    expect(isAssistantOnlyCodex({ ...receipt, humanEdited: true }, example)).toBe(false);
  });
  it('skips active conversations in mixed libraries and keeps prior evidence on append', async () => {
    const first = '偶数个数取中间两个数的平均值。';
    const second = '奇数个数取排序后中间的数。';
    const extra = '这个数列存在重复值。';
    let text = '## user · ' + new Date().toISOString() + '\n\n' + first;
    const store = async (archived: boolean) => {
      const detail = (await library.upsertSource(owner, {
        kind: 'conversation',
        source: 'disco',
        sourceId: 'inc',
        title: '中位数',
        markdown: text,
        activity: { archived },
      }))!;
      await library.markIndexed(owner, detail.entry.id);
      Object.assign(writer, { lastSummaryAt: 0 });
      return detail;
    };
    const result = (answer?: string) => ({
      editorial: {
        pipeline: 'wiki-v3',
        cases: answer
          ? [
              {
                domain: '数学',
                section: '统计学',
                path: ['数学', '统计学'],
                concept: '中位数',
                conceptId: 'a'.repeat(64),
                definition: '排序后位于中间位置的数值。',
                title: '求一组数据的中位数',
                text: answer,
                standalone: false,
                study: true,
                purpose: 'case',
                ranges: [[text.indexOf(answer), text.indexOf(answer) + answer.length]],
              },
            ]
          : [],
      },
    });
    await store(false);
    await writer.summarizeOwner(owner);
    expect(model).not.toHaveBeenCalled();
    const src = await store(true);
    model.mockResolvedValueOnce(result(first));
    await writer.summarizeOwner(owner);
    const cases = async () =>
      (await library.snapshot(owner)).filter((e) => e.edition?.kind === 'case' && !e.historical);
    expect(await cases()).toHaveLength(1);
    const id = (await cases())[0].id;
    text += '\n\n## assistant · ' + new Date().toISOString() + '\n\n' + second;
    await store(true);
    model.mockResolvedValueOnce(result(second));
    await writer.summarizeOwner(owner);
    const delta = model.mock.calls[1][1].editorial.delta;
    expect(text.slice(delta.start, delta.end)).toContain(second);
    expect(text.slice(delta.start, delta.end)).not.toContain(first);
    text += '\n\n## user · ' + new Date().toISOString() + '\n\n' + extra;
    const latest = await store(true);
    model.mockResolvedValueOnce(result());
    await writer.summarizeOwner(owner);
    expect(model).toHaveBeenCalledTimes(3);
    expect(await cases()).toHaveLength(1);
    const item = (await library.get(owner, id, true))!;
    expect(item.markdown).toContain(first);
    expect(item.markdown).toContain(second);
    expect(item.entry.sourceReferences).toContainEqual(
      expect.objectContaining({ id: src.entry.id, contentHash: latest.contentHash })
    );
    const ranges = item.entry.edition!.paragraphs.flatMap((p) => p.citations);
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual([first, second]);
  });

  it('archives the receipt unchanged exactly once, before making any model request', async () => {
    const src = (await library.upsertSource(owner, receipt))!;
    await library.markIndexed(owner, src.entry.id);
    const mark = vi.spyOn(library, 'markSummarized');
    expect(await writer.summarizeOwner(owner)).toBe('local');
    await writer.summarizeOwner(owner);
    expect(model).not.toHaveBeenCalled();
    expect(mark).toHaveBeenCalledTimes(1);
    const kept = await library.get(owner, src.entry.id);
    expect(kept).toMatchObject({
      markdown: receipt.markdown,
      entry: { summaryDisposition: 'archive_only', summaryReason: ASSISTANT_ONLY_REASON },
    });
    expect(
      extractCases(
        {
          cases: [
            {
              ...topic,
              title: '待提炼',
              text: '单次回执',
              standalone: true,
              ranges: [[0, 4]],
            },
          ],
        },
        src,
        [],
        []
      )
    ).toEqual([]);
    expect((await library.status(owner)).processing?.summary).toMatchObject({
      pending: 0,
      archivedOnly: 1,
    });
    const appended = await library.upsertSource(owner, {
      ...receipt,
      markdown: receipt.markdown + '\n\n## user · 2026-12-17T09:00:01Z\n\n请解释原理。',
    });
    expect(appended?.entry.summaryDisposition).toBeUndefined();
    await library.markIndexed(owner, src.entry.id);
    model.mockResolvedValue({ editorial: { cases: [] } });
    await writer.summarizeOwner(owner);
    expect(model).toHaveBeenCalledTimes(1);
  });
  it('retires an already scheduled assistant-only source without rescheduling it on restart', async () => {
    const src = (await library.upsertSource(owner, receipt))!;
    const legacy = draft(
      { ...topic, kind: 'case', standalone: true, paragraphs: [] },
      'case:stale',
      '旧自动例证',
      [src],
      [
        {
          text: '助手复核回执',
          citations: [{ id: src.entry.id, start: 0, end: 4 }],
        },
      ]
    );
    const saved = (await library.upsertSource(owner, {
      ...legacy,
      derivedFrom: { entryId: src.entry.id, contentHash: src.contentHash },
    }))!;
    await library.markSummarized(owner, src.entry.id, src.contentHash, {
      disposition: 'summarized',
    });
    const [stale] = await plans();
    await writer.writeArticle(owner, stale);
    expect(model).not.toHaveBeenCalled();
    const reopened = new KnowledgeLibrary(root);
    expect(await reopened.articlePlans(owner, await reopened.snapshot(owner))).toEqual([]);
    expect((await reopened.status(owner)).processing?.summary?.pendingArticles).toBe(0);
    expect((await reopened.get(owner, saved.entry.id))?.markdown).toBe(legacy.markdown);
    await evidence('独立的新依据');
    const [valid] = await plans();
    expect(valid.cases).toHaveLength(1);
    expect(valid.cases[0].id).not.toBe(saved.entry.id);
  });
  const evidence = async (name: string) => {
    const src = (await library.upsertSource(owner, {
      source: 'disco',
      sourceId: name,
      kind: 'conversation',
      title: name,
      markdown: inputText + name,
    }))!;
    const [entry] = extractCases(
      {
        cases: [
          {
            ...topic,
            standalone: true,
            title: name,
            text: '应用' + name,
            ranges: [[0, inputText.length]],
          },
        ],
      },
      src,
      [],
      []
    );
    await library.upsertSource(owner, entry);
    return src;
  };

  it('shows the exact pending revision and forgets it when its evidence changes', async () => {
    await evidence('候选依据');
    const [plan] = await plans();
    model.mockResolvedValueOnce({
      pending: true,
      progress: {
        operation: 'write',
        phase: 'queued',
        stage: 'reduce',
        stageLevel: 3,
        completed: 0,
        total: 1,
      },
    });
    await writer.writeArticle(owner, plan);
    const reopened = new KnowledgeLibrary(root);
    expect((await reopened.status(owner)).processing?.summary).toMatchObject({
      pendingArticleTitle: '计算强度',
      pendingArticleStep: 'revise',
      pendingArticles: 1,
      failed: 0,
    });
    await evidence('补充材料');
    expect((await reopened.status(owner)).processing?.summary.pendingArticleStep).toBeUndefined();
  });

  async function setup(block?: KnowledgeInteractiveBlock, proof?: 'image' | 'calculation') {
    const src = await evidence('初版依据');
    const [plan] = await plans();
    const prepared = (await prepareArticle(library, owner, plan))!;
    const first = prepared.compose({
      paragraphs: [
        { text: '使用向量加法核对数据量。', evidence: [1] },
        { text: '对照读写量。', evidence: [1] },
      ],
    });
    first.edition!.paragraphs[0].interactive = block;
    if (proof === 'image')
      first.edition!.paragraphs[0].image = {
        id: src.entry.id,
        attachmentId: 'verified-figure',
        caption: '原图',
      };
    if (proof === 'calculation')
      first.edition!.paragraphs[0].calculation = { expression: '8 + 4', value: 12, unit: 'B' };
    const previous = (await library.upsertSource(owner, first))!;
    await evidence('新依据');
    const [next] = await plans();
    return { src, previous, first, next };
  }

  it('parks a lost table by signature, leaves the old article readable, then accepts a complete update', async () => {
    const { previous, next } = await setup(table);
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.contentHash).toBe(previous.contentHash);
    expect(await plans()).toEqual([]);
    expect((await library.status(owner)).processing?.summary).toMatchObject({
      awaitingEvidence: 1,
      failed: 0,
    });
    await evidence('更多依据');
    const [again] = await plans();
    expect(again.signature).not.toBe(next.signature);
    model.mockResolvedValue(response(table));
    await writer.writeArticle(owner, again);
    const latest = await library.get(owner, previous.entry.id);
    expect(latest?.entry.edition?.signature).toBe(again.signature);
    expect(latest?.entry.edition?.paragraphs[0].interactive).toEqual(table);
    expect(latest?.markdown).toContain('重新解释');
  });

  it.each(['image', 'calculation'] as const)(
    'keeps a current %s when a new draft drops it',
    async (proof) => {
      const { previous, next } = await setup(undefined, proof);
      await writer.writeArticle(owner, next);
      const live = await library.get(owner, previous.entry.id);
      expect(live?.entry.edition?.paragraphs[0][proof]).toBeDefined();
      expect(await plans()).toHaveLength(0);
    }
  );

  it('rejects a reduced example picker and accepts a complete one', async () => {
    const { previous, next } = await setup(roofline);
    model.mockResolvedValue(response({ ...roofline, examples: roofline.examples.slice(0, 1) }));
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.entry.edition?.signature).not.toBe(
      next.signature
    );
    expect(await plans()).toHaveLength(0);
    await evidence('新计算');
    const [again] = await plans();
    model.mockResolvedValue(response(roofline));
    await writer.writeArticle(owner, again);
    expect((await library.get(owner, previous.entry.id))?.entry.edition?.signature).toBe(
      again.signature
    );
  });

  it('preserves a verified network breakdown even if a replacement has the same basic route', async () => {
    const { previous, next } = await setup({
      ...coverage,
      tunnel: 0,
      snapshot: {
        recordedBefore: 1,
        recordedAfter: 2,
        unmatched: [],
        classes: [{ line: 'C', total: 4, before: 1, after: 2 }],
      },
    });
    model.mockResolvedValue(response(coverage));
    await writer.writeArticle(owner, next);
    expect(
      (await library.get(owner, previous.entry.id))?.entry.edition?.paragraphs[0].interactive
    ).toMatchObject({ kind: 'coverage', snapshot: { recordedBefore: 1 }, tunnel: 0 });
    expect(await plans()).toHaveLength(0);
  });

  it('keeps named links only while the sibling is visible', async () => {
    const { src, previous, next } = await setup();
    const sibling = (await library.upsertSource(
      owner,
      draft(
        {
          ...topic,
          kind: 'article',
          concept: '向量加法',
          paragraphs: [],
        },
        'other',
        '向量加法',
        [src],
        [{ text: '两个元素相加。', citations: [{ id: src.entry.id, start: 0, end: 4 }] }]
      )
    ))!;
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.markdown).toContain('向量加法');
    await library.markHistorical(owner, sibling.entry.id);
    await evidence('更多解释');
    const [again] = await plans();
    await writer.writeArticle(owner, again);
    expect((await library.get(owner, previous.entry.id))?.markdown).toContain('重新解释');
  });

  it.each(['remove', 'replace'])(
    'does not resurrect obsolete evidence on source %s',
    async (mode) => {
      const { src, previous } = await setup(table);
      if (mode === 'remove') await library.remove(owner, src.entry.id);
      else
        await library.upsertSource(owner, {
          kind: 'conversation',
          source: 'disco',
          sourceId: src.entry.sourceId,
          title: '改正',
          markdown: '更正依据。',
        });
      expect(await library.get(owner, previous.entry.id)).toBeNull();
      const [fresh] = await plans();
      expect(fresh.cases).toHaveLength(1);
      await writer.writeArticle(owner, fresh);
      const live = await library.get(owner, previous.entry.id, true);
      expect(live?.markdown).toContain('重新解释');
      expect(live?.entry.sourceReferences?.map((r) => r.id)).not.toContain(src.entry.id);
      expect(live?.entry.edition?.paragraphs[0].interactive).toBeUndefined();
    }
  );

  it('respects a manual edit made during generation', async () => {
    const { previous, next } = await setup(table);
    model.mockImplementation(async () => {
      await library.edit(owner, previous.entry.id, '人工改写的内容');
      return response();
    });
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.markdown).toBe('人工改写的内容');
  });

  it('cannot use a model field as authorization to replace a richer article', async () => {
    const { previous, next } = await setup(table);
    model.mockResolvedValue({
      editorial: { ...response().editorial, allowRollback: true, reviewed: true },
    });
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.contentHash).toBe(previous.contentHash);
    expect(await plans()).toHaveLength(0);
  });

  it('does not overwrite a newer draft committed by another worker during generation', async () => {
    const { previous, next, first } = await setup();
    model.mockImplementation(async () => {
      await library.upsertSource(owner, { ...first, markdown: first.markdown + '\n新版本' });
      return response();
    });
    await writer.writeArticle(owner, next);
    expect((await library.get(owner, previous.entry.id))?.markdown).toContain('新版本');
  });
});
