import { generateId, SessionRepository } from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import type { Session, SessionID, UUID } from '@disco/core/types';
import { ROLES, SessionStatus } from '@disco/core/types';
import { describe, expect } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { type SessionParams, SessionsService } from './sessions';

const STUB_APP = {
  service: () => ({
    emit: () => {},
  }),
} as unknown as Application;
const TEST_USER_ID = 'test-user' as UUID;
const OTHER_USER_ID = 'other-user' as UUID;

function externalParams(userId: UUID): SessionParams {
  return {
    provider: 'rest',
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      role: ROLES.MEMBER,
    },
  } as SessionParams;
}

async function createSession(db: any, overrides: Partial<Session> = {}): Promise<Session> {
  const sessionRepo = new SessionRepository(db);
  return sessionRepo.create({
    session_id: generateId(),
    agentic_tool: 'codex',
    status: SessionStatus.IDLE,
    created_by: TEST_USER_ID,
    tasks: [],
    contextFiles: [],
    genealogy: { children: [] },
    ...overrides,
  });
}

async function getArchivedState(
  db: any,
  sessionId: SessionID
): Promise<Pick<Session, 'archived' | 'archived_reason'>> {
  const session = await new SessionRepository(db).findById(sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);
  return { archived: session.archived, archived_reason: session.archived_reason };
}

describe('SessionsService archive routes', () => {
  dbTest('archives and unarchives spawned, forked, and nested descendants', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const parent = await createSession(db);
    const spawnedChild = await createSession(db, {
      genealogy: { parent_session_id: parent.session_id, children: [] },
    });
    const nestedChild = await createSession(db, {
      genealogy: { parent_session_id: spawnedChild.session_id, children: [] },
    });
    const forkedChild = await createSession(db, {
      genealogy: { forked_from_session_id: parent.session_id, children: [] },
    });

    const archiveResult = await service.archive(parent.session_id);

    expect(archiveResult.count).toBe(4);
    await expect(getArchivedState(db, parent.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'manual',
    });
    await expect(getArchivedState(db, spawnedChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'parent_archived',
    });
    await expect(getArchivedState(db, nestedChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'parent_archived',
    });
    await expect(getArchivedState(db, forkedChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'parent_archived',
    });

    const unarchiveResult = await service.unarchive(parent.session_id);

    expect(unarchiveResult.count).toBe(4);
    await expect(getArchivedState(db, parent.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
    await expect(getArchivedState(db, spawnedChild.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
    await expect(getArchivedState(db, nestedChild.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
    await expect(getArchivedState(db, forkedChild.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
  });

  dbTest('preserves descendants that were already archived for other reasons', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const parent = await createSession(db);
    const activeChild = await createSession(db, {
      genealogy: { parent_session_id: parent.session_id, children: [] },
    });
    const btwCompletedChild = await createSession(db, {
      archived: true,
      archived_reason: 'btw_completed',
      fork_origin: 'btw',
      genealogy: { forked_from_session_id: parent.session_id, children: [] },
    });
    const manualChild = await createSession(db, {
      archived: true,
      archived_reason: 'manual',
      genealogy: { parent_session_id: parent.session_id, children: [] },
    });

    const archiveResult = await service.archive(parent.session_id);

    expect(archiveResult.count).toBe(2);
    await expect(getArchivedState(db, parent.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'manual',
    });
    await expect(getArchivedState(db, activeChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'parent_archived',
    });
    await expect(getArchivedState(db, btwCompletedChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'btw_completed',
    });
    await expect(getArchivedState(db, manualChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'manual',
    });

    const unarchiveResult = await service.unarchive(parent.session_id);

    expect(unarchiveResult.count).toBe(2);
    await expect(getArchivedState(db, parent.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
    await expect(getArchivedState(db, activeChild.session_id)).resolves.toEqual({
      archived: false,
      archived_reason: undefined,
    });
    await expect(getArchivedState(db, btwCompletedChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'btw_completed',
    });
    await expect(getArchivedState(db, manualChild.session_id)).resolves.toEqual({
      archived: true,
      archived_reason: 'manual',
    });
  });

  dbTest(
    'honors includeChildren false while generic patch remains single-session',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const parent = await createSession(db);
      const child = await createSession(db, {
        genealogy: { parent_session_id: parent.session_id, children: [] },
      });

      await service.patch(parent.session_id, { archived: true, archived_reason: 'manual' });
      await expect(getArchivedState(db, parent.session_id)).resolves.toMatchObject({
        archived: true,
      });
      await expect(getArchivedState(db, child.session_id)).resolves.toMatchObject({
        archived: false,
      });

      await service.unarchive(parent.session_id, { includeChildren: false });
      const archiveResult = await service.archive(parent.session_id, { includeChildren: false });

      expect(archiveResult.count).toBe(1);
      await expect(getArchivedState(db, parent.session_id)).resolves.toMatchObject({
        archived: true,
      });
      await expect(getArchivedState(db, child.session_id)).resolves.toMatchObject({
        archived: false,
      });
    }
  );

  dbTest('only archives descendants owned by the caller', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const parent = await createSession(db, { created_by: TEST_USER_ID });
    const child = await createSession(db, {
      created_by: OTHER_USER_ID,
      genealogy: { parent_session_id: parent.session_id, children: [] },
    });
    await expect(
      service.archive(parent.session_id, { includeChildren: true }, externalParams(OTHER_USER_ID))
    ).rejects.toThrow(/owner/);
    await service.archive(
      parent.session_id,
      { includeChildren: true },
      externalParams(TEST_USER_ID)
    );
    expect((await getArchivedState(db, parent.session_id)).archived).toBe(true);
    expect((await getArchivedState(db, child.session_id)).archived).toBeFalsy();
  });
});
