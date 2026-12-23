import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDiscoAgentLearningStatus, readDiscoAgentMemories } from '@disco/core/agent-runtime';
import {
  AgentRepository,
  AppVariableRepository,
  createDatabaseAsync,
  MessagesRepository,
  runMigrations,
  runWithTenantContext,
  SessionRepository,
  TaskRepository,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import type { Agent, Session, Task } from '@disco/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runExecutorCommand } from '../utils/spawn-executor.js';
import { captureLearning, commitLearning } from './agent-capabilities.js';
import { AgentLearningWorker, reviewNeeded } from './agent-learning.js';

vi.mock('@disco/core/db', async (original) => ({
  ...(await original<typeof import('@disco/core/db')>()),
  assertTenantWritable: vi.fn(),
}));
vi.mock('./codex-auth-shared.js', () => ({
  resolveCodexCredentialRoute: async (id: string) => ({ ok: true, userId: id }),
}));
vi.mock('../utils/spawn-executor.js', () => ({ runExecutorCommand: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('post-reply reviews', () => {
  it('keeps read-only, ordinary requests, duplicate and recently deferred reviews out of the model queue', () => {
    const status = { fingerprint: 'v', organizationDue: false, pendingUpdates: 0, reviews: [] };
    const due = { ...status, organizationDue: true };
    for (const text of [
      '你好',
      '你的职责是什么？',
      '这个流程为什么每次都不一样？',
      '背景'.repeat(500),
    ])
      expect(reviewNeeded(text, false, status, 'a')).toBeUndefined();
    for (const text of ['暂停学习', '只读，帮我记住本次偏好', '不要记录'])
      expect(reviewNeeded(text, true, due, 'a')).toBeUndefined();
    expect(reviewNeeded('请记住这个约定', false, due, 'a')).toBe('supplement');
    expect(reviewNeeded('我偏好简洁', true, status, 'a')).toBe('supplement');
    expect(reviewNeeded('收到', false, due, 'a')).toBe('editorial');
    const reviews = [
      {
        taskId: 'a',
        sessionId: 's',
        completedAt: new Date().toISOString(),
        memoryDecision: '无',
        skillDecision: '无',
        deferredFingerprint: 'v',
      },
    ];
    expect(reviewNeeded('记住', true, { ...due, reviews }, 'a')).toBeUndefined();
    expect(reviewNeeded('收到', false, { ...due, reviews }, 'b')).toBeUndefined();
    expect(reviewNeeded('收到', false, { ...due, reviews, fingerprint: 'v2' }, 'b')).toBe(
      'editorial'
    );
  });

  it('persists only task pointers and retries outside the original session after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'disco-learning-'));
    const db = await createDatabaseAsync({ dialect: 'sqlite', url: ':memory:' });
    try {
      await runMigrations(db);
      const task = {
        task_id: randomUUID(),
        session_id: randomUUID(),
        created_by: randomUUID(),
        status: 'completed',
        full_prompt: '请记住我喜欢下午开会',
        created_at: new Date().toISOString(),
      } as Task;
      const session = {
        session_id: task.session_id,
        created_by: task.created_by,
        agent_id: randomUUID(),
      } as Session;
      const agent = {
        agent_id: session.agent_id,
        created_by: session.created_by,
        state: 'ready',
        workspace_path: root,
      } as Agent;
      vi.spyOn(TaskRepository.prototype, 'findById').mockResolvedValue(task);
      vi.spyOn(SessionRepository.prototype, 'findById').mockResolvedValue(session);
      vi.spyOn(AgentRepository.prototype, 'findOwnedById').mockResolvedValue(agent);
      const store = new AppVariableRepository(db);
      const worker = () =>
        new AgentLearningWorker(db as unknown as TenantScopeAwareDatabase, {} as never);
      const read = () => store.findByNamespace('agent-learning-queue');
      await runWithTenantContext('default', async () => {
        expect(
          await new MessagesRepository(db).hasMemorySignal(task.task_id, task.session_id)
        ).toBe(false);
        for (const status of ['running', 'failed', 'stopped'] as const)
          await worker().enqueue('default', { ...task, status }, session);
        await worker().enqueue('default', task, { ...session, agent_id: undefined });
        await worker().enqueue('default', task, {
          ...session,
          created_by: 'other' as Session['created_by'],
        });
        expect(await read()).toHaveLength(0);
        for (let n = 0; n < 2; n++) await worker().enqueue('default', task, session);
        expect(await read()).toHaveLength(1);
        expect(JSON.stringify(await read())).not.toContain(task.full_prompt);
        const run = vi.mocked(runExecutorCommand);
        run.mockRejectedValueOnce(new Error('disconnected'));
        await worker().drain();
        expect(run).toHaveBeenCalledOnce();
        expect(readDiscoAgentMemories(root)).toHaveLength(0);
        const [pending] = await read();
        expect(JSON.parse(pending!.value_text!).attempts).toBe(1);
        await worker().drain();
        expect(run).toHaveBeenCalledOnce();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
        run.mockImplementationOnce(async (input) => {
          const { snapshot, prompt } = input.params as {
            snapshot: { taskId: string; fingerprint: string };
            prompt: string;
          };
          expect(input.command).toBe('codex.review-memory');
          expect(prompt).toBe(task.full_prompt);
          return {
            success: true,
            data: {
              plan: {
                taskId: snapshot.taskId,
                phase: 'complete',
                fingerprint: snapshot.fingerprint,
                checkedIds: [],
                decisions: [],
                memoryDecision: '新增',
                skillDecision: '无',
                additions: [{ topic: '会议', content: '会议优先安排在下午。', reason: '持续偏好' }],
              },
            },
          };
        });
        await worker().drain();
        expect(await read()).toHaveLength(0);
        expect(readDiscoAgentMemories(root)[0]?.content).toContain('会议优先安排在下午。');
        expect(readDiscoAgentLearningStatus(root).reviews[0]?.taskId).toBe(task.task_id);
        await worker().enqueue('default', task, session);
        await worker().drain();
        expect(run).toHaveBeenCalledTimes(2);

        const { snapshot } = captureLearning(agent, 'next');
        const id = snapshot.entries[0]!.id;
        const plan = {
          taskId: 'next',
          phase: 'complete' as const,
          fingerprint: snapshot.fingerprint,
          checkedIds: [id],
          decisions: [
            { id, action: 'revise' as const, content: '会议优先安排在上午。', reason: '纠正' },
          ],
          memoryDecision: '纠正',
          skillDecision: '无',
        };
        expect(
          commitLearning(
            agent,
            { id: 'next', session: task.session_id, prompt: '以后上午' },
            plan,
            false
          )
        ).toBe('done');
        expect(
          commitLearning(
            agent,
            { id: 'late', session: task.session_id, prompt: '旧版' },
            { ...plan, taskId: 'late' },
            false
          )
        ).toBe('changed');
        expect(readDiscoAgentMemories(root)[0]?.content).toContain('会议优先安排在上午。');
      });
    } finally {
      (db as unknown as { $client?: { close: () => void } }).$client?.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
