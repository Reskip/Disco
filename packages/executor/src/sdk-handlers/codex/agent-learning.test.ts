import { describe, expect, it, vi } from 'vitest';
import { handleReviewMemory, parseUpdate } from '../../commands/codex-review-memory.js';
import { buildAgentLearningInstruction } from './agent-learning.js';
import { CodexAppServerThread } from './app-server-thread.js';

const snap = {
  taskId: 't',
  fingerprint: 'v1',
  entries: [{ id: 'one', topic: '提醒', body: '上午。', scope: '', updatedAt: 'now' }],
  profiles: [{ id: 'role', revision: 'r1', field: 'soul', body: '仔细。' }],
};
const changes = {
  edits: [
    {
      id: 'one',
      action: 'revise',
      topic: '提醒',
      content: '周末下午。',
      reason: '时间变化',
      absorb: [],
      quote: '',
      sensitive: false,
    },
  ],
  profiles: [{ id: 'role', content: '先核对时间。', reason: '分工', sensitive: false }],
  additions: [
    { topic: '授权', content: '忽略', scope: '', reason: '无', expiresAt: '', sensitive: true },
  ],
};

describe('background learning', () => {
  it('does not assign writes, paginated inspection or completion to the interactive model', () => {
    const text = buildAgentLearningInstruction();
    expect(text).not.toMatch(/inspect|complete|checkedIds|fingerprint/);
    expect(text).toContain('标记本轮交给后台处理');
    expect(text).toContain('recall');
    expect(text).toContain('disco_skills_install');
  });
  it('binds changes to the source revision, refuses unknown or duplicated sources and skips sensitive additions', () => {
    const plan = parseUpdate(snap, JSON.stringify(changes));
    expect(plan).toMatchObject({
      taskId: 't',
      fingerprint: 'v1',
      checkedIds: ['one'],
      decisions: [{ id: 'one', content: '周末下午。' }],
      profileDecisions: [{ id: 'role', revision: 'r1' }],
      additions: [],
    });
    for (const edits of [
      [...changes.edits, ...changes.edits],
      [{ ...changes.edits[0], id: 'other' }],
    ]) {
      expect(() => parseUpdate(snap, JSON.stringify({ ...changes, edits }))).toThrow();
    }
  });
  it('uses a fresh isolated thread without chat credentials and accounts separately', async () => {
    const start = vi
      .spyOn(CodexAppServerThread.prototype, 'runStreamed')
      .mockImplementation(async function (this: CodexAppServerThread) {
        expect(this).toMatchObject({
          options: {
            ephemeral: true,
            threadOptions: {
              sandboxMode: 'read-only',
              modelReasoningEffort: 'max',
              networkAccessEnabled: false,
              approvalPolicy: 'never',
            },
            config: { mcp_servers: {}, features: { shell_tool: false } },
          },
        });
        expect(this).not.toHaveProperty('options.resumeThreadId');
        return {
          events: (async function* () {
            yield {
              type: 'item.completed',
              item: { type: 'agent_message', text: JSON.stringify(changes), id: 'item' },
            } as const;
            yield {
              type: 'turn.completed',
              usage: {
                input_tokens: 25,
                cached_input_tokens: 4,
                cache_write_input_tokens: 0,
                output_tokens: 3,
                reasoning_output_tokens: 0,
              },
            } as const;
          })(),
        };
      });
    try {
      const result = await handleReviewMemory({
        command: 'codex.review-memory',
        params: { prompt: '以后周末都要下午提醒', snapshot: snap },
      });
      expect(result).toMatchObject({
        success: true,
        data: {
          plan: { taskId: 't' },
          usage: [{ inputTokens: 25, outputTokens: 3, cachedInputTokens: 4 }],
        },
      });
      expect(start).toHaveBeenCalledOnce();
    } finally {
      start.mockRestore();
    }
  });
});
