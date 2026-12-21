import { generateId, SessionRepository, TaskRepository, UsersRepository } from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import type { Session, Task, UUID } from '@disco/core/types';
import { SessionStatus, TaskStatus } from '@disco/core/types';
import { describe, expect, vi } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { SessionsService } from './sessions';

// The guard only touches the session/task repos built from `db`; the stored
// `app` is never read on this path. A bare cast keeps the harness minimal.
const STUB_APP = {} as unknown as Application;
const TEST_USER_ID = '00000000-0000-7000-8000-000000000001' as UUID;

async function createSession(db: any, overrides: Partial<Session> = {}): Promise<UUID> {
  const sessionRepo = new SessionRepository(db);
  const session = await sessionRepo.create({
    session_id: generateId(),
    agentic_tool: 'codex',
    status: SessionStatus.IDLE,
    created_by: TEST_USER_ID,
    tasks: [],
    contextFiles: [],
    genealogy: { children: [] },
    ...overrides,
  });
  return session.session_id as UUID;
}

async function createTask(db: any, sessionId: UUID, overrides: Partial<Task> = {}): Promise<UUID> {
  const taskRepo = new TaskRepository(db);
  const task = await taskRepo.create({
    task_id: generateId(),
    session_id: sessionId,
    created_by: TEST_USER_ID,
    full_prompt: 'Do a thing',
    status: TaskStatus.COMPLETED,
    message_range: { start_index: 0, end_index: 2, start_timestamp: new Date().toISOString() },
    tool_use_count: 1,
    git_state: { ref_at_start: 'main', sha_at_start: 'abc123' },
    ...overrides,
  });
  return task.task_id as UUID;
}

describe('SessionsService — session history and configuration', () => {
  dbTest(
    'keeps historical metadata readable but rejects creation and runtime reinterpretation',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const sessionId = await createSession(db, {
        agentic_tool: 'claude-code-cli',
        billing_mode: 'subscription',
      });

      const historical = await service.get(sessionId);
      expect(historical).toMatchObject({
        agentic_tool: 'claude-code-cli',
        billing_mode: 'subscription',
      });

      const patched = (await service.patch(sessionId, { title: 'Readable history' })) as Session;
      expect(patched).toMatchObject({
        title: 'Readable history',
        agentic_tool: 'claude-code-cli',
        billing_mode: 'subscription',
      });

      await expect(service.patch(sessionId, { agentic_tool: 'claude-code' })).rejects.toThrow(
        /已停用/i
      );

      await expect(
        service.create({
          agentic_tool: 'claude-code-cli',
          status: SessionStatus.IDLE,
          created_by: TEST_USER_ID,
        } as never)
      ).rejects.toThrow(/已停用/i);
    }
  );

  dbTest('rejects an agentic_tool change on a session that already has a task', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const sessionId = await createSession(db, { agentic_tool: 'claude-code' });
    await createTask(db, sessionId);

    await expect(service.patch(sessionId, { agentic_tool: 'codex' })).rejects.toThrow(/已停用/);

    const sessionRepo = new SessionRepository(db);
    const reloaded = await sessionRepo.findById(sessionId);
    expect(reloaded?.agentic_tool).toBe('claude-code');
  });

  dbTest('rejects any multi (batch) patch that changes agentic_tool', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const withTask = await createSession(db, { agentic_tool: 'claude-code' });
    await createTask(db, withTask);

    await expect(
      service.patch(null, { agentic_tool: 'codex' }, { query: { session_id: withTask } } as any)
    ).rejects.toThrow(/multi-session patch/i);

    const sessionRepo = new SessionRepository(db);
    const reloaded = await sessionRepo.findById(withTask);
    expect(reloaded?.agentic_tool).toBe('claude-code');
  });

  dbTest(
    'rejects a multi patch even for a zero-task session, closing the enumeration bypass',
    async ({ db }) => {
      // The prior per-row guard enumerated the target set via `super.find`,
      // which `$select`/`$limit:0`/pagination could skew away from the rows the
      // mutation actually touched. Refusing multi-patch of agentic config
      // outright removes that mismatch: there is no separately-enumerated set to
      // exploit, so a protected row can't be slipped past the check.
      const service = new SessionsService(db, STUB_APP);
      const zeroTask = await createSession(db, { agentic_tool: 'claude-code' });

      await expect(
        service.patch(null, { agentic_tool: 'codex' }, {
          query: { session_id: zeroTask, $select: ['title'], $limit: 0 },
        } as any)
      ).rejects.toThrow(/multi-session patch/i);

      const sessionRepo = new SessionRepository(db);
      expect((await sessionRepo.findById(zeroTask))?.agentic_tool).toBe('claude-code');
    }
  );

  dbTest('does not reinterpret an empty historical session as Codex', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const sessionId = await createSession(db, { agentic_tool: 'claude-code' });
    await expect(service.patch(sessionId, { agentic_tool: 'codex' })).rejects.toThrow(/已停用/);
  });

  dbTest(
    'allows a patch that sets agentic_tool to its current value even with tasks',
    async ({ db }) => {
      await new UsersRepository(db).create({
        user_id: TEST_USER_ID,
        username: 'sessowner',
        name: 'Owner',
      });
      const service = new SessionsService(db, STUB_APP);
      const sessionId = await createSession(db, { agentic_tool: 'codex' });
      await createTask(db, sessionId);

      const result = (await service.patch(sessionId, { agentic_tool: 'codex' })) as Session;
      expect(result.agentic_tool).toBe('codex');
    }
  );

  dbTest('allows unrelated field patches on a session with tasks', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const sessionId = await createSession(db, { agentic_tool: 'codex' });
    await createTask(db, sessionId);

    const get = vi.spyOn(service, 'get');
    const result = (await service.patch(sessionId, { title: 'New title' })) as Session;
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.title).toBe('New title');
  });

  dbTest(
    'rejects obsolete tool swaps even for empty sessions and preserves normal deletes',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const id = await createSession(db);
      const stale = { query: { _swapReplace: true } };
      await expect(service.remove(id, stale)).rejects.toThrow(/已停用/);
      await createTask(db, id);
      await expect(service.remove(id, stale)).rejects.toThrow(/已停用/);
      await expect(service.remove(null, stale)).rejects.toThrow(/已停用/);
      expect((await service.get(id)).session_id).toBe(id);
      await service.remove(id);
      expect(await new SessionRepository(db).findById(id)).toBeNull();
    }
  );
});
