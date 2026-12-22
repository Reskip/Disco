import { describe, expect, it, vi } from 'vitest';
import {
  consolidateSnapshot,
  editorialInput,
  readReview,
  reviewedPlan,
} from './memory-consolidation.js';

const meta = {
  organizationDue: true,
  memoryCharacters: 12000,
  pendingUpdates: 1,
  fingerprint: 'old',
  reviews: [],
  budget: { used: 60, limit: 2400, entryLimit: 600 },
  total: 2,
};
const item = {
  id: 'original',
  topic: '材料',
  updatedAt: 'now',
  scope: '',
  source: 'agent-inference',
  use: 'active',
  evidence: ['private'],
};
const chunk = (content: string) => ({ content, relativePath: 'never-forward' });
const pages = [
  { ...meta, inventory: [item], memories: [chunk('起始')], nextCursor: 2 },
  {
    ...meta,
    inventory: [item, { ...item, id: 'current', source: 'user-explicit' }],
    memories: [chunk('结束'), chunk('原有规则')],
  },
];
const get = () =>
  readReview(async ({ cursor }) => structuredClone(pages[cursor ? 1 : 0]!), 'task', 'old');
const decision = {
  action: 'revise',
  sources: [2],
  reason: '归纳',
  title: '交付',
  body: '周末除外。',
};
const retire = { action: 'archive', sources: [1], reason: '资料', title: '', body: '' };

describe('one-pass reading of imported memories', () => {
  it('joins split sources once and submits only known IDs to the existing review', async () => {
    const review = vi.fn(async ({ cursor }: { cursor?: number }) => pages[cursor ? 1 : 0]!);
    const snap = await readReview(review, 'task', 'old');
    expect(review.mock.calls.map(([p]) => p.cursor)).toEqual([0, 2]);
    expect(editorialInput(snap)).toContain('起始结束');
    expect(editorialInput(snap)).not.toMatch(/never-forward|private/);
    expect(reviewedPlan(snap, JSON.stringify({ groups: [decision, retire] }))).toMatchObject({
      taskId: 'task',
      checkedIds: ['original', 'current'],
      fingerprint: 'old',
      decisions: [
        { id: 'current', content: '周末除外。' },
        { id: 'original', action: 'archive' },
      ],
    });
  });
  it('keeps incomplete, repeated, cross-source or oversized plans out of the live library', async () => {
    const snap = await get();
    for (const groups of [
      [retire],
      [retire, retire],
      [retire, { ...retire, sources: [2] }],
      [{ ...decision, action: 'merge', sources: [1, 2] }],
      [{ ...decision, body: 'x'.repeat(601) }, retire],
    ])
      expect(() => reviewedPlan(snap, JSON.stringify({ groups }))).toThrow();
    await expect(readReview(async () => pages[0]!, 'task', 'new')).rejects.toThrow();
    await expect(readReview(async () => pages[0]!, 'task', 'old')).rejects.toThrow();
  });
  it('checks the actual formatted cost of keep, including fixed preferences, before writing', async () => {
    const snap = await get();
    const keep = { ...retire, action: 'keep', sources: [2] };
    const output = JSON.stringify({ groups: [retire, keep] });
    const min = '（用户明确）\n### 材料\n\n原有规则'.length;
    snap.budget.limit = min;
    snap.budget.used = 0;
    expect(reviewedPlan(snap, output).decisions).toHaveLength(1);
    snap.budget.limit--;
    expect(() => reviewedPlan(snap, output)).toThrow(/budget/);
    snap.budget.limit = 80;
    snap.budget.used = 160;
    expect(() => reviewedPlan(snap, output)).toThrow(/budget/);
  });
  it('proofreads large revisions without repeating the archive and rejects a second oversized result', async () => {
    const snap = await get();
    snap.entries[0]!.body = '历史资料'.repeat(3000) + '\n核验字段 planned_timezone。';
    snap.budget.used = 12060;
    const big = JSON.stringify({ groups: [{ ...retire, action: 'keep' }, decision] });
    const edited = JSON.stringify({ groups: [retire, decision] });
    const edit = vi.fn(async (text: string) => (text.includes('这是终审') ? edited : big));
    const result = await consolidateSnapshot(snap, edit);
    expect(result.decisions).toHaveLength(2);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit.mock.calls[1]![0]).toContain('原有规则');
    expect(edit.mock.calls[1]![0]).toContain('targetChars');
    expect(edit.mock.calls[1]![0]).toContain('planned_timezone');
    expect(edit.mock.calls[1]![0]).toContain('初稿超出上限');
    expect(edit.mock.calls[1]![0]).not.toContain('历史资料'.repeat(200));
    await expect(consolidateSnapshot(snap, async () => big)).rejects.toThrow(/budget/);
    const small = vi.fn(async () => edited);
    await consolidateSnapshot(await get(), small);
    expect(small).toHaveBeenCalledOnce();
  });
});
