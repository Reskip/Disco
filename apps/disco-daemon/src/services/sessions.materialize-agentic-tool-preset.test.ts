import {
  AgenticToolPresetRepository,
  createTenantScopedDatabaseProxy,
  type Database,
  generateId,
  getCurrentTenantDatabaseScope,
  runWithSystemDatabaseScope,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  SessionRepository,
  UsersRepository,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import type { Session, UserID } from '@disco/core/types';
import { SessionStatus } from '@disco/core/types';
import { describe, expect, vi } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { SessionsService } from './sessions';

const STUB_APP = {} as Application;
const ACTOR_ID = '00000000-0000-7000-8000-000000000001' as UserID;

async function seedPresetSession(
  db: Database,
  modelConfig: { mode: 'alias' | 'exact'; model: string } = {
    mode: 'exact',
    model: 'gpt-5.4',
  }
) {
  await new UsersRepository(db).create({
    user_id: ACTOR_ID,
    username: 'materialowner',
    name: 'Materialization owner',
  });
  const preset = await new AgenticToolPresetRepository(db).create(
    {
      tool: 'codex',
      name: 'Task start preset',
      configuration: { modelConfig },
    },
    ACTOR_ID
  );
  const session = await new SessionRepository(db).create({
    session_id: generateId(),
    agentic_tool: 'codex',
    agentic_tool_preset_id: preset.preset_id,
    status: SessionStatus.IDLE,
    created_by: ACTOR_ID,
    tasks: [],
    contextFiles: [],
    genealogy: { children: [] },
  });
  return session;
}

describe('SessionsService.materializeAgenticToolPreset tenant scope', () => {
  dbTest(
    'rejects a preset alias that is no longer selectable before executor startup',
    async ({ db }) => {
      const session = await seedPresetSession(db, {
        mode: 'alias',
        model: 'retired-model-never-listed',
      });
      const service = new SessionsService(db, {
        service: () => ({
          find: async () => ({
            source: 'dynamic',
            default: 'gpt-5.4',
            models: [{ id: 'gpt-5.4' }],
          }),
        }),
      } as unknown as Application);
      const sessionRepo = (service as unknown as { sessionRepo: SessionRepository }).sessionRepo;
      const update = vi.spyOn(sessionRepo, 'update');

      await expect(
        runWithTenantContext('tenant-x', () => service.materializeAgenticToolPreset(session))
      ).rejects.toThrow('已不再提供');
      expect(update).not.toHaveBeenCalled();
    }
  );

  dbTest('opens a tenant unit of work from identity-only context', async ({ db }) => {
    const session = await seedPresetSession(db);
    const guardedDb = createTenantScopedDatabaseProxy(db, {
      requireScope: true,
      label: 'materialize preset test',
    });
    const service = new SessionsService(guardedDb, STUB_APP);
    const sessionRepo = (service as unknown as { sessionRepo: SessionRepository }).sessionRepo;
    const originalUpdate = sessionRepo.update.bind(sessionRepo);
    const seenScopes: unknown[] = [];
    vi.spyOn(sessionRepo, 'update').mockImplementation(async (...args) => {
      seenScopes.push(getCurrentTenantDatabaseScope());
      return originalUpdate(...args);
    });

    const materialized = await runWithTenantContext('tenant-x', () =>
      service.materializeAgenticToolPreset(session)
    );

    expect(materialized.model_config?.model).toBe('gpt-5.4');
    expect(seenScopes).toHaveLength(1);
    expect(seenScopes[0]).toMatchObject({ kind: 'tenant', tenantId: 'tenant-x' });
    expect(getCurrentTenantDatabaseScope()).toBeUndefined();
  });

  dbTest('joins an existing tenant database scope', async ({ db }) => {
    const session = await seedPresetSession(db);
    const guardedDb = createTenantScopedDatabaseProxy(db, { requireScope: true });
    const service = new SessionsService(guardedDb, STUB_APP);
    const sessionRepo = (service as unknown as { sessionRepo: SessionRepository }).sessionRepo;
    const originalUpdate = sessionRepo.update.bind(sessionRepo);
    let updateScope: unknown;
    vi.spyOn(sessionRepo, 'update').mockImplementation(async (...args) => {
      updateScope = getCurrentTenantDatabaseScope();
      return originalUpdate(...args);
    });

    await runWithTenantContext('tenant-x', () =>
      runWithTenantDatabaseScope(guardedDb, 'tenant-x', async () => {
        const outerScope = getCurrentTenantDatabaseScope();
        await service.materializeAgenticToolPreset(session);
        expect(updateScope).toBe(outerScope);
      })
    );
  });

  dbTest('scopes inline-policy validation when no preset is selected', async ({ db }) => {
    const presetSession = await seedPresetSession(db);
    const inlineSession = {
      ...presetSession,
      agentic_tool_preset_id: null,
    } as Session;
    const guardedDb = createTenantScopedDatabaseProxy(db, { requireScope: true });
    const service = new SessionsService(guardedDb, STUB_APP);

    await expect(
      runWithTenantContext('tenant-x', () => service.materializeAgenticToolPreset(inlineSession))
    ).resolves.toBe(inlineSession);
  });

  dbTest('fails fast for missing or mismatched tenant identity', async ({ db }) => {
    const session = await seedPresetSession(db);
    const guardedDb = createTenantScopedDatabaseProxy(db, { requireScope: true });
    const service = new SessionsService(guardedDb, STUB_APP);

    await expect(service.materializeAgenticToolPreset(session)).rejects.toThrow(
      'Missing active tenant context for agentic tool preset materialization'
    );

    await runWithTenantDatabaseScope(guardedDb, 'tenant-b', async () => {
      await expect(
        runWithTenantContext('tenant-a', () => service.materializeAgenticToolPreset(session))
      ).rejects.toThrow('Cannot enter tenant scope tenant-a from active tenant scope tenant-b');
    });

    await runWithSystemDatabaseScope(guardedDb, 'materialization system test', async () => {
      await expect(
        runWithTenantContext('tenant-a', () => service.materializeAgenticToolPreset(session))
      ).rejects.toThrow('Cannot enter tenant scope tenant-a from active system database scope');
    });
  });
});
