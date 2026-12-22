import { describe, expect, it, vi } from 'vitest';
import { editorialInput, readReview, reviewedPlan } from './memory-consolidation.js';

const meta = {
  organizationDue: true,
  memoryCharacters: 12000,
  pendingUpdates: 1,
  fingerprint: 'old',
  reviews: [],
  budget: { used: 12060, limit: 2400, entryLimit: 600 },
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
const get = () => readReview(async ({ cursor }) => pages[cursor ? 1 : 0]!, 'task', 'old');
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
});
