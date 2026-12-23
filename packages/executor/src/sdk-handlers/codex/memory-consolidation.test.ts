import { describe, expect, it, vi } from 'vitest';
import { completeEdit, consolidateSnapshot, editorialInput } from './memory-consolidation.js';

const item = {
  id: 'original',
  topic: '材料',
  updatedAt: 'now',
  scope: '',
  source: 'agent-inference',
  use: 'active',
  evidence: ['private'],
};
const get = () => ({
  taskId: 'task',
  fingerprint: 'old',
  entries: [
    { ...item, body: '起始结束' },
    { ...item, id: 'current', body: '原有规则' },
  ],
});
const decision = {
  personalBasis: 'standing_agreement',
  action: 'revise',
  sources: [2],
  reason: '归纳',
  title: '交付',
  sections: [{ label: '', text: '周末除外。' }],
};
const retire = {
  personalBasis: 'obsolete',
  action: 'remove',
  sources: [1],
  reason: '资料',
  title: '',
  sections: [],
};

describe('one-pass reading of imported memories', () => {
  it('submits only inventoried IDs and never forwards private metadata', async () => {
    const snap = get();
    expect(editorialInput(snap)).toContain('起始结束');
    expect(editorialInput(snap)).not.toMatch(/never-forward|private/);
    expect(
      await consolidateSnapshot(snap, async () => JSON.stringify({ groups: [decision, retire] }))
    ).toMatchObject({
      taskId: 'task',
      checkedIds: ['original', 'current'],
      fingerprint: 'old',
      decisions: [
        { id: 'current', content: '周末除外。' },
        { id: 'original', action: 'remove' },
      ],
    });
  });
  it('keeps independent decisions readable without duplicating a source or adding headings to simple preferences', async () => {
    const snap = get();
    const sections = [
      { label: '时段', text: '改约时优先上午。' },
      { label: '共享', text: '只发送给本人。' },
    ];
    const edit = vi.fn(async () => JSON.stringify({ groups: [retire, { ...decision, sections }] }));
    const input = await consolidateSnapshot(snap, edit);
    expect(input.decisions?.[1]).toMatchObject({
      id: 'current',
      content: '**时段**　改约时优先上午。\n\n**共享**　只发送给本人。',
    });
    const simple = await consolidateSnapshot(snap, async () =>
      JSON.stringify({ groups: [retire, decision] })
    );
    expect(simple.decisions?.[1]?.content).toBe('周末除外。');
    const withCondition = await consolidateSnapshot(snap, async () =>
      JSON.stringify({
        groups: [retire, { ...decision, sections: [{ label: '改约时', text: '优先上午。' }] }],
      })
    );
    expect(withCondition.decisions?.[1]?.content).toBe('**改约时**　优先上午。');
  });
  it('keeps incomplete, repeated or inconsistent plans out of the live library', async () => {
    const snap = get();
    expect(editorialInput(snap)).not.toMatch(/user-explicit|agent-inference/);
    const merge = { ...decision, action: 'merge', sources: [1, 2] };
    const merged = await consolidateSnapshot(snap, async () => JSON.stringify({ groups: [merge] }));
    expect(merged.decisions?.[0]?.absorb).toEqual(['current']);
    await expect(
      consolidateSnapshot(
        snap,
        vi
          .fn()
          .mockResolvedValueOnce(JSON.stringify({ groups: [merge] }))
          .mockResolvedValueOnce(JSON.stringify({ groups: [retire, decision] }))
      )
    ).rejects.toThrow(/删除决定/);
    for (const groups of [
      [retire],
      [retire, retire],
      [retire, { ...retire, sources: [2], title: '不能删除' }],
      [{ ...decision, action: 'merge', sources: [1, 1] }],
      [retire, { ...decision, sections: [] }],
      [retire, { ...decision, sections: [{ label: '', text: '  ' }] }],
      [
        retire,
        {
          ...decision,
          sections: [
            { label: '甲', text: '内容' },
            { label: '甲', text: '重复' },
          ],
        },
      ],
      [retire, { ...decision, personalBasis: 'obsolete' }],
    ])
      await expect(
        consolidateSnapshot(snap, async () => JSON.stringify({ groups }))
      ).rejects.toThrow(/初稿/);
  });
  it('rejects even valid looking edits after compaction and accounts for spent tokens', async () => {
    const snap = get();
    const output = JSON.stringify({ groups: [decision, retire] });
    async function* compacted() {
      yield { type: 'error', message: 'Reconnecting…' } as const;
      yield { type: 'context.compacted' } as const;
      yield {
        type: 'item.completed',
        item: { type: 'agent_message', text: output, id: 'message' },
      } as const;
      yield {
        type: 'turn.completed',
        usage: {
          input_tokens: 123,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 2,
          reasoning_output_tokens: 0,
        },
      } as const;
    }
    const account = vi.fn();
    const editor = vi
      .fn()
      .mockResolvedValueOnce(output)
      .mockImplementationOnce(() => completeEdit(compacted(), account));
    await expect(consolidateSnapshot(snap, editor)).rejects.toThrow('复核阶段模型报告上下文已压缩');
    expect(account).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 123 }));
    await expect(
      consolidateSnapshot(snap, async () => {
        throw new Error('PRIVATE');
      })
    ).rejects.toThrow(/^初稿阶段调用模型失败$/);
  });
  it('passes every source and the complete draft through the final review without clipping', async () => {
    const long =
      '开头保留。' + '甲'.repeat(90000) + '中间例外。' + '乙'.repeat(87000) + '末尾撤回。';
    const final = '归纳后保留。' + '新'.repeat(3800) + '末尾只供核对。';
    const snap = get();
    snap.entries[0]!.body = long;
    const edited = JSON.stringify({
      groups: [retire, { ...decision, sections: [{ label: '', text: final }] }],
    });
    const edit = vi.fn(async (text: string, _stage: string) => {
      expect(text).toContain(long);
      expect(text).toContain('原有规则');
      return edited;
    });
    const result = await consolidateSnapshot(snap, edit);
    expect(edit.mock.calls.map((c) => c[1])).toEqual(['初稿', '复核']);
    expect(edit.mock.calls[1]![0]).toContain(final);
    expect(result.decisions?.[1]?.content).toBe(final);
    expect(result.decisions).toHaveLength(2);
    await expect(
      consolidateSnapshot(
        snap,
        vi.fn().mockResolvedValueOnce(edited).mockResolvedValueOnce('{"groups":[]}')
      )
    ).rejects.toThrow(/复核未通过/);
    const keep = vi.fn(async () =>
      JSON.stringify({
        groups: [1, 2].map((n) => ({
          ...retire,
          personalBasis: 'preference',
          action: 'keep',
          sources: [n],
        })),
      })
    );
    expect((await consolidateSnapshot(snap, keep)).decisions).toHaveLength(0);
    expect(keep).toHaveBeenCalledOnce();
  });
});
