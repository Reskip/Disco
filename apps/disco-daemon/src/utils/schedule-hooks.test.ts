/**
 * Schedule hook tests
 *
 * Covers the direct user-owned Schedule model:
 *
 * 1. Patching `cron_expression` without a preloaded row — the
 *    `ensureScheduleLoaded` lazy-load fetches the row, then
 *    `recomputeNextRunAt` updates `data.next_run_at`.
 *
 * 2. Patching `timezone_mode: 'local'` while relying on an existing
 *    `timezone` on the row — `validateScheduleConfig` must read the
 *    MERGED (current + patch) shape, not just the incoming payload.
 *
 * The hooks are dependency-injected (ScheduleRepository is a factory
 * arg) so we stub `findById` instead of spinning up the full app.
 */

import type { HookContext, Schedule, ScheduleID } from '@disco/core/types';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureScheduleLoaded,
  ensureScheduleRunsAsCaller,
  recomputeNextRunAt,
  scopeSchedulesToCaller,
  validateScheduleConfig,
} from './schedule-hooks';

/** Build a fully-populated Schedule fixture with overrides. */
function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    schedule_id: 'sched-test-0001' as ScheduleID,
    agent_id: null,
    name: 'Test schedule',
    cron_expression: '0 * * * *',
    timezone_mode: 'local',
    timezone: 'America/Los_Angeles',
    prompt: 'do the thing',
    agentic_tool_config: { agentic_tool: 'claude-code' },
    enabled: true,
    allow_concurrent_runs: false,
    retention: 5,
    last_run_at: undefined,
    last_run_session_id: undefined,
    next_run_at: 1_000_000_000_000, // arbitrary epoch ms
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    created_by: 'user-test-0001' as Schedule['created_by'],
    ...overrides,
  } as Schedule;
}

/** Minimal HookContext for unit-testing the schedules hooks. */
function makeContext(opts: {
  method: 'find' | 'create' | 'get' | 'patch' | 'remove';
  id?: string;
  data: Partial<Schedule>;
  cachedSchedule?: Schedule;
  provider?: string;
  user?: { user_id?: string; role?: string; _isServiceAccount?: boolean };
}): HookContext {
  return {
    method: opts.method,
    id: opts.id,
    data: opts.data,
    params: {
      provider: opts.provider,
      user: opts.user,
      ...(opts.cachedSchedule ? { schedule: opts.cachedSchedule } : {}),
    },
  } as unknown as HookContext;
}

/** Stub repo that records `findById` calls and returns a fixed row. */
function makeStubRepo(row: Schedule | null = null) {
  const findById = vi.fn().mockResolvedValue(row);
  return { findById } as unknown as import('@disco/core/db').ScheduleRepository & {
    findById: ReturnType<typeof vi.fn>;
  };
}

describe('scopeSchedulesToCaller', () => {
  it('forces external list queries to the authenticated owner', () => {
    const ctx = {
      method: 'find',
      params: {
        provider: 'rest',
        user: { user_id: 'user-alice' },
        query: { enabled: true, created_by: 'user-bob' },
      },
    } as unknown as HookContext;

    scopeSchedulesToCaller()(ctx);

    expect(ctx.params.query).toEqual({ enabled: true, created_by: 'user-alice' });
  });

  it('leaves internal scheduler queries untouched', () => {
    const query = { enabled: true };
    const ctx = { method: 'find', params: { query } } as unknown as HookContext;

    scopeSchedulesToCaller()(ctx);

    expect(ctx.params.query).toBe(query);
  });
});

describe('ensureScheduleLoaded', () => {
  it('no-ops on create (no current row to load)', async () => {
    const repo = makeStubRepo();
    const ctx = makeContext({ method: 'create', data: { cron_expression: '0 * * * *' } });
    await ensureScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBeUndefined();
  });

  it('no-ops when the schedule was already loaded', async () => {
    const cached = makeSchedule({ name: 'cached' });
    const repo = makeStubRepo();
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
      cachedSchedule: cached,
    });
    await ensureScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBe(cached);
  });

  it('loads an item operation when no cached schedule exists', async () => {
    const row = makeSchedule({ name: 'from-db' });
    const repo = makeStubRepo(row);
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
    });
    await ensureScheduleLoaded(repo)(ctx);
    expect(repo.findById).toHaveBeenCalledWith('sched-test-0001');
    expect(ctx.params.schedule).toBe(row);
  });

  it('returns gracefully on patch when context.id is missing', async () => {
    const repo = makeStubRepo();
    const ctx = makeContext({ method: 'patch', data: { cron_expression: '*/5 * * * *' } });
    await ensureScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBeUndefined();
  });
});

describe('validateScheduleConfig', () => {
  it('rejects create data that omits timezone mode and would otherwise default to invalid local', async () => {
    const ctx = makeContext({
      method: 'create',
      data: { cron_expression: '0 9 * * *', prompt: 'Run' },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/timezone_mode is required/);
  });

  it('rejects an invalid timezone mode on create', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'invalid',
        prompt: 'Run',
      } as unknown as Partial<Schedule>,
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/either 'local' or 'utc'/);
  });

  it('rejects an invalid timezone mode on patch', async () => {
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'invalid' } as unknown as Partial<Schedule>,
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/either 'local' or 'utc'/);
  });

  it('rejects a timezone on a UTC create', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'utc',
        timezone: 'America/Los_Angeles',
        prompt: 'Run',
      },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/must be omitted/);
  });

  it('validates cron against merged tz on patch', async () => {
    // Current schedule has tz='America/Los_Angeles'; patch only sends a
    // new cron. Validator must compose merged tz from the current row.
    const current = makeSchedule({ timezone_mode: 'local', timezone: 'America/Los_Angeles' });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '0 9 * * 1-5' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).resolves.not.toThrow();
  });

  it("M1: accepts timezone_mode='local' patch when current row already has a timezone", async () => {
    // The exact case Codex flagged: PATCH { timezone_mode: 'local' }
    // shouldn't require resending the existing timezone value.
    const current = makeSchedule({ timezone_mode: 'utc', timezone: 'America/Los_Angeles' });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).resolves.not.toThrow();
  });

  it("rejects timezone_mode='local' patch when merged shape has no timezone", async () => {
    const current = makeSchedule({ timezone_mode: 'utc', timezone: undefined });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/IANA timezone/);
  });

  it('rejects unknown IANA timezone on patch', async () => {
    // No cron in the payload so the IANA check is the first to fire.
    // (When a cron IS in the payload, cron-parser rejects the bad tz
    // first with "Invalid cron expression" — same net effect: rejected.)
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone: 'Not/AReal_Zone' },
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Unknown IANA timezone/);
  });

  it('rejects invalid cron expression', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: 'not a cron',
        timezone_mode: 'utc',
        prompt: 'x',
      },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Invalid cron expression/);
  });

  it('rejects empty prompt', async () => {
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: '   ' },
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Schedule prompt cannot be empty/);
  });
});

describe('ensureScheduleRunsAsCaller', () => {
  it('allows owner history but rejects direct edits, pause, deletion and run-now of widget plans', async () => {
    const schedule = makeSchedule({
      created_by: 'owner' as Schedule['created_by'],
      agentic_tool_config: {
        agentic_tool: 'codex',
        widget: {
          id: 'w-test',
          action: 'collect',
          digest: 'abc',
          runs: [],
          hidden: false,
          pausedByRemoval: false,
        },
      },
    });
    for (const method of ['create', 'get', 'patch', 'remove'] as const) {
      const ctx = makeContext({
        method,
        provider: 'rest',
        cachedSchedule: schedule,
        user: { user_id: 'owner' },
        data: { enabled: false },
      });
      if (method === 'get') expect(ensureScheduleRunsAsCaller()(ctx)).toBe(ctx);
      else expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow('控件');
      if (method === 'patch') await expect(validateScheduleConfig()(ctx)).rejects.toThrow('控件');
    }
  });
  it('allows the schedule creator to patch their own schedule', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { name: 'renamed' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-alice', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).not.toThrow();
  });

  it('rejects external patch attempts against schedules created by another user', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: 'do something else' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-bob', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/only modify or run schedules/);
  });

  it('rejects superadmins patching schedules created by another user', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: 'ops fix' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-admin', role: 'superadmin' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/only modify or run schedules/);
  });

  it('rejects attempts to change created_by/run-as even by the creator', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-alice', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/Cannot change/);
  });

  it('rejects attempts to change created_by/run-as even by a superadmin', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-admin', role: 'superadmin' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/Cannot change/);
  });

  it('allows internal scheduler/service calls', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).not.toThrow();
  });
});

describe('recomputeNextRunAt', () => {
  it('seeds next_run_at on create when cron is set and value is missing', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'utc',
        prompt: 'x',
      },
    });
    await recomputeNextRunAt()(ctx);
    expect(typeof (ctx.data as Partial<Schedule>).next_run_at).toBe('number');
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeGreaterThan(Date.now());
  });

  it('does not overwrite an explicit next_run_at on create', async () => {
    const explicit = Date.now() + 60_000;
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 * * * *',
        timezone_mode: 'utc',
        prompt: 'x',
        next_run_at: explicit,
      },
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).toBe(explicit);
  });

  it('H1: recomputes on patch after ensureScheduleLoaded cached the current schedule', async () => {
    const current = makeSchedule({ cron_expression: '0 0 * * 0', next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
      cachedSchedule: current, // simulates ensureScheduleLoaded having run
    });
    await recomputeNextRunAt()(ctx);
    const updated = (ctx.data as Partial<Schedule>).next_run_at;
    expect(typeof updated).toBe('number');
    expect(updated).not.toBe(1_000_000_000_000);
    expect(updated).toBeGreaterThan(Date.now() - 1000);
    expect(updated).toBeLessThan(Date.now() + 6 * 60 * 1000); // within next 6 minutes
  });

  it('recomputes on timezone_mode patch', async () => {
    const current = makeSchedule({
      cron_expression: '0 9 * * *',
      timezone_mode: 'utc',
      timezone: 'America/Los_Angeles',
      next_run_at: 1_000_000_000_000,
    });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).not.toBe(1_000_000_000_000);
  });

  it('M2: recomputes when enabled flips false → true', async () => {
    const current = makeSchedule({
      enabled: false,
      cron_expression: '0 * * * *',
      next_run_at: 1_000_000_000_000, // stale
    });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { enabled: true },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).not.toBe(1_000_000_000_000);
  });

  it('does NOT recompute on patches that touch neither timing nor enable-toggle', async () => {
    const current = makeSchedule({ next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { name: 'renamed', retention: 10 },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    // next_run_at was not in the incoming payload and should not be set
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });

  it('does NOT recompute when enabled flips true → false', async () => {
    const current = makeSchedule({ enabled: true, next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { enabled: false },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });

  it('bails gracefully on patch with no current row cached', async () => {
    // Defensive: shouldn't happen post-ensureScheduleLoaded, but
    // the hook should not crash.
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
    });
    await expect(recomputeNextRunAt()(ctx)).resolves.not.toThrow();
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });
});

it('permits only the owner to toggle system plans and prevents injecting or retargeting them', async () => {
  const row = makeSchedule({
    agentic_tool_config: { agentic_tool: 'codex', background: 'knowledge' },
    enabled: false,
  });
  const ctx = makeContext({
    method: 'patch',
    cachedSchedule: row,
    data: { enabled: true },
    user: { user_id: row.created_by },
    provider: 'rest',
  });
  ensureScheduleRunsAsCaller()(ctx);
  await validateScheduleConfig()(ctx);
  await recomputeNextRunAt()(ctx);
  expect((ctx.data as Schedule).next_run_at).toBeLessThanOrEqual(Date.now());
  for (const method of ['remove', 'create'] as const) {
    expect(() => ensureScheduleRunsAsCaller()({ ...ctx, method } as HookContext)).toThrow();
  }
  await expect(
    validateScheduleConfig()(
      makeContext({ method: 'create', data: { agentic_tool_config: row.agentic_tool_config } })
    )
  ).rejects.toThrow();
  await expect(
    validateScheduleConfig()(
      makeContext({
        method: 'patch',
        cachedSchedule: row,
        data: { enabled: true, prompt: 'change' },
      })
    )
  ).rejects.toThrow();
  for (const user of [{ user_id: 'other' }, { user_id: row.created_by, _isServiceAccount: true }]) {
    expect(() =>
      ensureScheduleRunsAsCaller()(
        makeContext({
          method: 'patch',
          cachedSchedule: row,
          data: { enabled: false },
          provider: 'rest',
          user,
        })
      )
    ).toThrow();
  }
});
