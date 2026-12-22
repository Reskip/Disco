import type { AgentLearningStatus } from '@disco/core/agent-runtime';
import { describe, expect, it, vi } from 'vitest';
import { buildAgentLearningInstruction, withAgentLearningReview } from './agent-learning.js';
import type { CodexStreamEvent } from './prompt-service.js';

const status: AgentLearningStatus = {
  fingerprint: 'f',
  pendingUpdates: 0,

  organizationDue: false,
  reviews: [],
};
const completion: CodexStreamEvent = {
  type: 'complete',
  threadId: 'thread-1',
  content: [{ type: 'text', text: '用户任务已完成。' }],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
};

async function collect(stream: AsyncGenerator<CodexStreamEvent>) {
  const result: CodexStreamEvent[] = [];
  for await (const event of stream) result.push(event);
  return result;
}

function fixture(
  options: {
    learningStatus?: AgentLearningStatus | null;
    fail?: boolean;
    stopped?: boolean;
    throwOnReview?: boolean;
  } = {}
) {
  const calls: string[] = [];
  const run = async function* (prompt: string): AsyncGenerator<CodexStreamEvent> {
    calls.push(prompt);
    if (calls.length === 1 && options.fail) throw new Error('main failure');
    if (calls.length === 1 && options.stopped) {
      yield { type: 'stopped' };
      return;
    }
    if (calls.length > 1 && options.throwOnReview) throw new Error('review failure');
    yield {
      ...completion,
      content: [{ type: 'text', text: calls.length === 1 ? '用户任务已完成。' : '内部复盘回复' }],
    };
  };
  const config = {
    prompt: '请记住我偏好简洁的汇报',
    taskId: 'task-1',
    run,
    loadStatus: vi.fn(async () =>
      options.learningStatus === undefined ? status : options.learningStatus
    ),
    stopped: () => false,
  };
  return { calls, config };
}

describe('end-of-task learning', () => {
  it('supplements a missed review only once and accounts for both turns without a duplicate answer', async () => {
    const { calls, config } = fixture();
    const events = await collect(withAgentLearningReview(config));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('taskId=task-1');
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      content: [],
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    });
    expect(JSON.stringify(events)).not.toContain('内部复盘回复');
  });

  it.each([
    { prompt: '排查并解决问题', learningStatus: status },
    { prompt: '你的职责是什么？', learningStatus: status },
    { prompt: '这个流程为什么每次都不一样？', learningStatus: status },
    { prompt: '暂停学习，帮我整理资料', learningStatus: { ...status, organizationDue: true } },
    { prompt: '你好', learningStatus: status },
    { prompt: '随附本次背景'.repeat(200), learningStatus: status },
    { prompt: '只读排查', learningStatus: status },
    { prompt: '排查', learningStatus: null },
    {
      prompt: '排查',
      learningStatus: {
        ...status,
        reviews: [
          {
            taskId: 'task-1',
            sessionId: 's',
            completedAt: 'now',
            memoryDecision: '无',
            skillDecision: '无',
          },
        ],
      },
    },
  ])(
    'does not supplement trivial, read-only, standalone or already reviewed work: $prompt',
    async ({ prompt, learningStatus }) => {
      const { calls, config } = fixture({ learningStatus });
      await collect(withAgentLearningReview({ ...config, prompt }));
      expect(calls).toHaveLength(1);
    }
  );

  it('handles a missed correction before a due review', async () => {
    const { config, calls } = fixture({ learningStatus: { ...status, organizationDue: true } });
    const consolidate = vi.fn();
    await collect(withAgentLearningReview({ ...config, consolidate }));
    expect(calls).toHaveLength(2);
    expect(consolidate).not.toHaveBeenCalled();
  });

  it('never falls back to a conversation model for a due editorial review', async () => {
    const { calls, config } = fixture({ learningStatus: { ...status, organizationDue: true } });
    await collect(withAgentLearningReview({ ...config, prompt: '谢谢' }));
    expect(calls).toHaveLength(1);
  });

  it('isolates an oversized backlog and bills the review even if nothing could be written', async () => {
    const { calls, config } = fixture({
      learningStatus: { ...status, organizationDue: true },
    });
    const isolate = vi.fn(
      async (
        _task: string,
        _fingerprint: string,
        signal: AbortSignal,
        account: (n: { input_tokens: number }) => void
      ) => {
        signal.throwIfAborted();
        account({ input_tokens: 30000 });
        account({ input_tokens: 3500 });
        throw new Error('invalid plan');
      }
    );
    const deferConsolidation = vi.fn(async () => {});
    const result = await collect(
      withAgentLearningReview({
        ...config,
        prompt: '1+2',
        consolidate: isolate,
        deferConsolidation,
      })
    );
    expect(deferConsolidation).toHaveBeenCalledWith('task-1', 'f', '记忆整理启动失败');
    expect(result.at(-1)).toMatchObject({
      type: 'complete',
      threadId: 'thread-1',
      usage: { input_tokens: 33510 },
    });
    expect(isolate).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
    await collect(withAgentLearningReview({ ...config, prompt: '只读', consolidate: isolate }));
    expect(isolate).toHaveBeenCalledOnce();
  });

  it('does not cancel long reviews and still forwards cancellation without marking a failure', async () => {
    vi.useFakeTimers();
    try {
      const { config } = fixture({ learningStatus: { ...status, organizationDue: true } });
      const controller = new AbortController();
      let slow = false,
        stopped = false;
      const deferConsolidation = vi.fn();
      await collect(
        withAgentLearningReview({
          ...config,
          prompt: '谢谢',
          abortController: controller,
          deferConsolidation,
          consolidate: async (_id, _fingerprint, signal) => {
            await vi.advanceTimersByTimeAsync(600_000);
            slow = signal.aborted;
            controller.abort();
            stopped = signal.aborted;
            signal.throwIfAborted();
          },
        })
      );
      expect(slow).toBe(false);
      expect(stopped).toBe(true);
      expect(deferConsolidation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off unchanged failed rewrites but retries changed or older snapshots', async () => {
    const attempt = {
      taskId: 'previous',
      sessionId: 's',
      completedAt: new Date().toISOString(),
      memoryDecision: '',
      skillDecision: '',
      deferReason: 'failed',
      deferredFingerprint: 'f',
    };
    const pending = {
      ...status,
      organizationDue: true,

      reviews: [attempt],
    };
    const isolate = vi.fn(async () => {});
    for (const [fingerprint, ageMinutes] of [
      ['f', 1],
      ['new', 1],
      ['f', 61],
    ] as const) {
      attempt.completedAt = new Date(Date.now() - ageMinutes * 60000).toISOString();
      const { config } = fixture({ learningStatus: { ...pending, fingerprint } });
      await collect(withAgentLearningReview({ ...config, prompt: '1+2', consolidate: isolate }));
    }
    expect(isolate.mock.calls).toHaveLength(2);
    expect(isolate.mock.calls.map((call: unknown[]) => call[1])).toEqual(['new', 'f']);
  });

  it('does not learn after a failed or stopped turn', async () => {
    const failed = fixture({ fail: true });
    await expect(collect(withAgentLearningReview(failed.config))).rejects.toThrow('main failure');
    expect(failed.calls).toHaveLength(1);
    const stopped = fixture({ stopped: true });
    expect(await collect(withAgentLearningReview(stopped.config))).toEqual([{ type: 'stopped' }]);
    expect(stopped.calls).toHaveLength(1);
  });

  it('preserves successful user work when the review fails', async () => {
    const { config } = fixture({ throwOnReview: true });
    expect((await collect(withAgentLearningReview(config)))[0]).toMatchObject(completion);
  });

  it('forwards a user stop to the supplementary turn', async () => {
    const { config } = fixture();
    let count = 0;
    const run = async function* (
      _prompt: string,
      controller?: AbortController
    ): AsyncGenerator<CodexStreamEvent> {
      if (++count === 1) {
        yield completion;
        return;
      }
      await new Promise<void>((resolve) =>
        controller?.signal.addEventListener('abort', () => resolve(), { once: true })
      );
      yield { type: 'stopped' };
    };
    const controller = new AbortController();
    const stream = withAgentLearningReview({ ...config, run, abortController: controller });
    await stream.next();
    await stream.next();
    const next = stream.next();
    controller.abort();
    expect((await next).value).toEqual({ type: 'stopped' });
    await stream.return();
  });

  it('requires verified reusable skills and respects explicit user limits', () => {
    const instruction = buildAgentLearningInstruction('t');
    expect(instruction).toContain('方法得到实际验证');
    expect(instruction).toContain('优先完善已有技能');
    expect(instruction).toContain('不要记录');
  });

  it('surfaces the answer when the user steers a maintenance turn back to their task', async () => {
    const { config } = fixture();
    const events = await collect(
      withAgentLearningReview({ ...config, wasReviewSteered: () => true })
    );
    expect(events.at(-1)).toMatchObject({
      type: 'complete',
      content: [{ type: 'text', text: '内部复盘回复' }],
    });
  });

  it('surfaces a provider failure after the user steers the continuation into new work', async () => {
    const { config } = fixture({ throwOnReview: true });
    await expect(
      collect(withAgentLearningReview({ ...config, wasReviewSteered: () => true }))
    ).rejects.toThrow('review failure');
  });

  it('does not repeat a managed memory save behind the progressive tool facade', async () => {
    const { config } = fixture();
    let calls = 0;
    const run = async function* (): AsyncGenerator<CodexStreamEvent> {
      calls++;
      yield {
        type: 'tool_complete',
        toolUse: {
          id: 'm',
          name: 'disco_execute_tool',
          input: { tool_name: 'disco_agent_memory_save' },
        },
      };
      yield completion;
    };
    await collect(withAgentLearningReview({ ...config, prompt: '收到', run }));
    expect(calls).toBe(1);
  });

  it('does not replay long workflows just because they used tools', async () => {
    const { config } = fixture();
    let calls = 0;
    const run = async function* (): AsyncGenerator<CodexStreamEvent> {
      calls++;
      for (let i = 0; i < 5; i++)
        yield { type: 'tool_complete', toolUse: { id: 'c', name: 'exec_command', input: {} } };
      yield completion;
    };
    await collect(
      withAgentLearningReview({ ...config, prompt: '核验 CSV 数据处理流程'.repeat(100), run })
    );
    expect(calls).toBe(1);
  });
});
