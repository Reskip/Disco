import {
  createDatabaseAsync,
  runMigrations,
  type TenantScopeAwareDatabase,
  UsersRepository,
} from '@disco/core/db';
import type { User } from '@disco/core/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceReviewAccess } from './review-access.js';
import { VoiceRuntime } from './runtime.js';

describe('trusted household review policy', () => {
  let db: Awaited<ReturnType<typeof createDatabaseAsync>>;
  let alice: User;
  let bob: User;
  let access: VoiceReviewAccess;
  let runtime: VoiceRuntime;
  const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
  let approved = false;
  const fetcher = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init.body));
    seen.push({ path, body });
    if (path.endsWith('/check')) return Response.json({ approved });
    if (path.endsWith('/list')) return Response.json({ items: [] });
    return Response.json({
      id: 'request-1',
      scope: 'entry',
      requestedBy: alice.user_id,
      createdAt: '2026-11-01T06:00:00Z',
      status: 'pending',
      myDecision: null,
      decisions: [
        { userId: alice.user_id, approved: null },
        { userId: bob.user_id, approved: null },
      ],
      workerToken: 'never-public',
    });
  });
  beforeAll(async () => {
    db = await createDatabaseAsync({ dialect: 'sqlite', url: ':memory:' });
    await runMigrations(db);
    const repository = new UsersRepository(db);
    alice = (await repository.create({
      username: 'voice_consent_alice',
      name: 'Alice',
      role: 'member',
    })) as User;
    bob = (await repository.create({
      username: 'voice_consent_bob',
      name: 'Bob',
      role: 'member',
    })) as User;
    runtime = new VoiceRuntime(
      {
        workerUrl: 'http://127.0.0.1:1985',
        workerToken: 'private-test-device-key',
        ownerTenantId: 'default',
        allowedUserIds: [alice.user_id, bob.user_id, 'third'],
        reviewApproverUserIds: [alice.user_id, bob.user_id],
      },
      fetcher
    );
    access = new VoiceReviewAccess(runtime, db as unknown as TenantScopeAwareDatabase);
  });
  beforeEach(() => {
    approved = false;
    seen.length = 0;
    fetcher.mockClear();
  });
  afterAll(() => {
    (db as unknown as { $client: { close(): void } }).$client.close();
  });
  const owner = () => ({ tenantId: 'default', userId: alice.user_id });
  it('fails closed until the NAS positively confirms the replay entrance and forwards only the configured two approvers', async () => {
    await expect(access.require(owner())).rejects.toMatchObject({
      status: 403,
    });
    approved = true;
    await expect(access.require(owner())).resolves.toBeUndefined();
    expect(seen[0].body).toEqual({
      tenantId: 'default',
      actorUserId: alice.user_id,
      requiredUserIds: [alice.user_id, bob.user_id],
    });
  });
  it('does not contact the NAS for another tenant or an account outside the household', async () => {
    await expect(access.check({ ...owner(), tenantId: 'other' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(access.request({ ...owner(), userId: 'outsider' })).rejects.toMatchObject({
      status: 404,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects unavailable or duplicate policy configuration instead of falling back to an unrestricted archive', async () => {
    for (const required of [
      undefined,
      [],
      [alice.user_id],
      [alice.user_id, alice.user_id],
      [alice.user_id, 'outside'],
    ]) {
      const service = new VoiceReviewAccess(
        new VoiceRuntime({ ...runtime.config!, reviewApproverUserIds: required }, fetcher),
        db as unknown as TenantScopeAwareDatabase
      );
      await expect(service.check(owner())).rejects.toMatchObject({
        status: 503,
      });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('uses the authenticated actor on decisions, forbids a third allowlisted user from approving, and strips internal fields', async () => {
    await expect(
      access.decide({ ...owner(), userId: 'third' }, 'request-1', true)
    ).rejects.toMatchObject({ status: 403 });
    expect(fetcher).not.toHaveBeenCalled();
    const value = await access.decide({ ...owner(), userId: bob.user_id }, 'request-1', true);
    expect(seen[0].body.actorUserId).toBe(bob.user_id);
    expect(value.decisions.map((item) => item.name)).toEqual([
      'VOICE_CONSENT_ALICE',
      'VOICE_CONSENT_BOB',
    ]);
    expect(value).not.toHaveProperty('workerToken');
  });
});
