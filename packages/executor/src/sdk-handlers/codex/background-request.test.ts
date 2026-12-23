import { expect, it, vi } from 'vitest';
import { backgroundStream } from './background-request';

const collect = async (iterable: AsyncIterable<string>) => {
  const results = [];
  for await (const item of iterable) results.push(item);
  return results;
};
it('continues with the next equivalent model only on provider withdrawal', async () => {
  const report = vi.fn(),
    plan = { revision: '1', models: ['old', 'next', 'last'] };
  async function* run(model: string) {
    if (model === 'old')
      throw new Error("The 'old' model is not supported when using Codex with a ChatGPT account.");
    if (model === 'next') throw Object.assign(new Error('missing'), { code: 'model_not_found' });
    yield model;
  }
  expect(await collect(backgroundStream('command', run, () => false, plan, report))).toEqual([
    'last',
  ]);
  expect(report).toHaveBeenCalledWith({
    type: 'background_model',
    job: 'command',
    revision: '1',
    failed: ['old', 'next'],
  });
  expect(plan.models).toEqual(['last']);
});
it('does not switch on billing, transport, option or authorization errors or replay started work', async () => {
  for (const msg of [
    '429 rate limit exceeded',
    'model is temporarily unavailable',
    'timeout',
    '404',
    'unauthorized',
    'reasoning effort not supported',
    'model_not_found',
  ]) {
    const report = vi.fn(),
      plan = { revision: '1', models: ['old', 'next'] };
    async function* run() {
      if (msg === 'model_not_found') yield 'started';
      throw Error(msg);
    }
    await expect(
      collect(backgroundStream('memory', run, () => false, plan, report))
    ).rejects.toThrow(msg);
    expect(report).not.toHaveBeenCalled();
    expect(plan.models).toHaveLength(2);
  }
});
