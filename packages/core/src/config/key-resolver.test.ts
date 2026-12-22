/**
 * Key resolver — per-tool credential scoping tests.
 *
 * Verifies that `resolveApiKey`:
 *   - When `tool` is provided, ONLY consults `data.agentic_tools[tool][keyName]`
 *     (so a Codex executor never picks up an ANTHROPIC_API_KEY stored under
 *     claude-code, and vice versa).
 *   - When `tool` is omitted, infers the owning provider from the field.
 */

import type { UserID } from '@disco/core/types';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect } from 'vitest';
import { select, update } from '../db/database-wrapper';
import { encryptApiKey } from '../db/encryption';
import { TenantAgenticToolSettingsRepository } from '../db/repositories/tenant-agentic-tools';
import { UsersRepository } from '../db/repositories/users';
import { users } from '../db/schema';
import { dbTest } from '../db/test-helpers';
import { resolveApiKey } from './key-resolver';

// Force real AES encryption so encrypted values round-trip past the dev-mode
// `:` heuristic in decryptApiKey.
beforeAll(() => {
  if (!process.env.DISCO_MASTER_SECRET) {
    process.env.DISCO_MASTER_SECRET = 'test-master-secret-key-resolver';
  }
});

async function createUserWithToolCreds(
  db: any,
  agenticTools: Record<string, Record<string, string>>,
  agenticAuthMethods?: Record<string, string>
): Promise<UserID> {
  const usersRepo = new UsersRepository(db);
  const user = await usersRepo.create({
    username: `test-${Date.now()}-${Math.random()}@example.com`,
    name: 'Test',
  });
  const row = await select(db).from(users).where(eq(users.user_id, user.user_id)).one();
  const currentData =
    (row?.data as Record<string, unknown> | undefined) ?? ({} as Record<string, unknown>);
  await update(db, users)
    .set({
      data: {
        ...currentData,
        agentic_tools: agenticTools,
        agentic_auth_methods: agenticAuthMethods,
      },
    })
    .where(eq(users.user_id, user.user_id))
    .run();
  return user.user_id;
}

describe('resolveApiKey — per-tool credential scoping', () => {
  dbTest('tool-scoped lookup ignores other tools buckets', async ({ db }) => {
    const userId = await createUserWithToolCreds(db, {
      'claude-code': { ANTHROPIC_API_KEY: encryptApiKey('claude-key') },
      codex: { OPENAI_API_KEY: encryptApiKey('codex-key') },
    });

    // Codex asking for OPENAI_API_KEY: scoped to its own bucket → finds it.
    const codexResult = await resolveApiKey('OPENAI_API_KEY', { userId, db, tool: 'codex' });
    expect(codexResult.apiKey).toBe('codex-key');
    expect(codexResult.source).toBe('user');

    const legacyOnly = await createUserWithToolCreds(db, {
      'claude-code': { OPENAI_API_KEY: encryptApiKey('wrong-bucket') },
    });
    const result = await resolveApiKey('OPENAI_API_KEY', { userId: legacyOnly, db, tool: 'codex' });
    expect(result.apiKey).toBeUndefined();
    expect((await resolveApiKey('OPENAI_API_KEY', { userId, db })).apiKey).toBe('codex-key');
  });
  dbTest('tenant-preferred selects the complete tenant connection atomically', async ({ db }) => {
    const userId = await createUserWithToolCreds(db, {
      codex: {
        OPENAI_API_KEY: encryptApiKey('user-key'),
        OPENAI_BASE_URL: encryptApiKey('https://user.invalid/v1'),
      },
    });
    await new TenantAgenticToolSettingsRepository(db).patch('codex', {
      resolution_policy: 'tenant_preferred',
      connection: {
        OPENAI_API_KEY: 'tenant-key',
        OPENAI_BASE_URL: 'https://tenant.invalid/v1',
      },
    });

    const result = await resolveApiKey('OPENAI_API_KEY', { userId, db, tool: 'codex' });
    expect(result).toMatchObject({
      apiKey: 'tenant-key',
      source: 'tenant',
      connection: {
        OPENAI_API_KEY: 'tenant-key',
        OPENAI_BASE_URL: 'https://tenant.invalid/v1',
      },
    });
  });

  dbTest('required policies fail closed instead of using the other scope', async ({ db }) => {
    const userId = await createUserWithToolCreds(db, {
      codex: { OPENAI_API_KEY: encryptApiKey('user-key') },
    });
    const repository = new TenantAgenticToolSettingsRepository(db);
    await repository.patch('codex', { resolution_policy: 'tenant_required' });
    await expect(
      resolveApiKey('OPENAI_API_KEY', { userId, db, tool: 'codex' })
    ).resolves.toMatchObject({
      apiKey: undefined,
      source: 'none',
    });

    await repository.patch('codex', {
      resolution_policy: 'user_required',
      connection: { OPENAI_API_KEY: 'tenant-key' },
    });
    const noUser = await resolveApiKey('OPENAI_API_KEY', { db, tool: 'codex' });
    expect(noUser).toMatchObject({ apiKey: undefined, source: 'none' });
  });

  dbTest(
    'Codex subscription is available only after the user explicitly selects it',
    async ({ db }) => {
      const userId = await createUserWithToolCreds(db, {}, { codex: 'subscription' });
      const result = await resolveApiKey('OPENAI_API_KEY', { userId, db, tool: 'codex' });
      expect(result).toMatchObject({
        apiKey: undefined,
        source: 'user',
        useNativeAuth: true,
        connection: {},
      });
    }
  );
});
