import { isTenantAgenticToolEnabled, resolveApiKey } from '@disco/core/config';
import { runWithTenantContext } from '@disco/core/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectCodexAuthViaExecutor } from '../utils/executor-codex-auth.js';
import { createCheckAuthService } from './check-auth';
import { resolveCodexCredentialRoute } from './codex-auth-shared.js';

const usesServerSharedCodexAuthMock = vi.hoisted(() => vi.fn(() => false));

vi.mock('@disco/core/config', async () => {
  const actual = await vi.importActual<typeof import('@disco/core/config')>('@disco/core/config');
  return {
    ...actual,
    resolveApiKey: vi.fn(),
    isTenantAgenticToolEnabled: vi.fn(),
  };
});

vi.mock('../utils/executor-codex-auth.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/executor-codex-auth.js')>(
    '../utils/executor-codex-auth.js'
  );
  return {
    ...actual,
    inspectCodexAuthViaExecutor: vi.fn(),
  };
});

vi.mock('./codex-auth-shared.js', () => ({
  resolveCodexCredentialRoute: vi.fn(),
  usesServerSharedCodexAuth: usesServerSharedCodexAuthMock,
}));

const resolveApiKeyMock = vi.mocked(resolveApiKey);
const isTenantAgenticToolEnabledMock = vi.mocked(isTenantAgenticToolEnabled);
const inspectCodexAuthViaExecutorMock = vi.mocked(inspectCodexAuthViaExecutor);
const resolveCodexCredentialRouteMock = vi.mocked(resolveCodexCredentialRoute);
const TEST_DB = { run: vi.fn() } as never;

const service = () => {
  const delegate = createCheckAuthService(TEST_DB);
  return {
    create: (...args: Parameters<typeof delegate.create>) =>
      runWithTenantContext('tenant-test', () => delegate.create(...args)),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  isTenantAgenticToolEnabledMock.mockResolvedValue(true);
  resolveApiKeyMock.mockResolvedValue({ apiKey: undefined, source: 'none', useNativeAuth: false });
  usesServerSharedCodexAuthMock.mockReturnValue(false);
});

describe('check-auth tri-state', () => {
  const params = { user: { user_id: 'user-1' } } as never;

  it('probes the server-wide Codex login even when a new user has no auth method', async () => {
    usesServerSharedCodexAuthMock.mockReturnValue(true);
    resolveCodexCredentialRouteMock.mockResolvedValue({
      ok: true,
      delegatedHomeKey: null,
      userId: 'user-1',
    });
    inspectCodexAuthViaExecutorMock.mockResolvedValue({
      ok: true,
      authMode: 'chatgpt',
      planType: 'plus',
    });

    await expect(
      service().create({ tool: 'codex', validateNative: true }, params)
    ).resolves.toMatchObject({ status: 'authenticated', method: 'oauth' });
  });

  it('rejects unsupported tools before reading tenant settings', async () => {
    await expect(service().create({ tool: 'unsupported' }, params)).resolves.toEqual({
      status: 'unknown',
      authenticated: false,
      method: 'none',
      hint: 'Unsupported tool',
    });
    expect(isTenantAgenticToolEnabledMock).not.toHaveBeenCalled();
    expect(resolveApiKeyMock).not.toHaveBeenCalled();
  });

  it('codex stored API key rejected with 401 → unauthenticated', async () => {
    resolveApiKeyMock.mockResolvedValue({ apiKey: 'sk-bad', source: 'user', useNativeAuth: false });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: false, status: 401 } as Response);

    const result = await service().create({ tool: 'codex' }, params);
    expect(result.status).toBe('unauthenticated');
    fetchMock.mockRestore();
  });

  it('codex API key check that times out / errors → unknown (not proof of no auth)', async () => {
    resolveApiKeyMock.mockResolvedValue({
      apiKey: 'sk-maybe',
      source: 'user',
      useNativeAuth: false,
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));

    const result = await service().create({ tool: 'codex' }, params);
    expect(result.status).toBe('unknown');
    fetchMock.mockRestore();
  });

  it('codex provider 5xx → unknown', async () => {
    resolveApiKeyMock.mockResolvedValue({
      apiKey: 'sk-maybe',
      source: 'user',
      useNativeAuth: false,
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: false, status: 503 } as Response);

    const result = await service().create({ tool: 'codex' }, params);
    expect(result.status).toBe('unknown');
    fetchMock.mockRestore();
  });

  it('codex with no scoped credential → unauthenticated', async () => {
    const result = await service().create({ tool: 'codex' }, params);
    expect(result.status).toBe('unauthenticated');
  });

  it('a raw key that 401s → unauthenticated (settings "Test Connection")', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: false, status: 401 } as Response);

    const result = await service().create({ tool: 'codex', apiKey: 'sk-typed' }, params);
    expect(result.status).toBe('unauthenticated');
    fetchMock.mockRestore();
  });
});

// Codex subscription login is verified against the auth.json of the Unix
// identity that runs Codex. The probe must stay honestly tri-state: only a
// genuinely absent/malformed file is "unauthenticated"; failures to LOOK
// (sudo/permission/transport) are "unknown".
describe('check-auth codex auth.json probe', () => {
  const params = { user: { user_id: 'user-1' } } as never;

  beforeEach(() => {
    resolveApiKeyMock.mockResolvedValue({ apiKey: undefined, source: 'user', useNativeAuth: true });
    resolveCodexCredentialRouteMock.mockResolvedValue({
      ok: true,
      unixUser: null,
      delegatedHomeKey: null,
      userId: 'user-1' as never,
    });
  });

  it('reports persisted native auth as unverified without launching an executor by default', async () => {
    const result = await service().create({ tool: 'codex' }, params);
    expect(result).toMatchObject({ status: 'unknown', method: 'none' });
    expect(inspectCodexAuthViaExecutorMock).not.toHaveBeenCalled();
  });

  it('valid ChatGPT tokens → authenticated via oauth with a plan hint', async () => {
    inspectCodexAuthViaExecutorMock.mockResolvedValue({
      ok: true,
      authMode: 'chatgpt',
      planType: 'plus',
    });

    const result = await service().create({ tool: 'codex', validateNative: true }, params);
    expect(result).toMatchObject({ status: 'authenticated', method: 'oauth' });
    expect(result.hint).toContain('plus');
  });

  it('genuinely absent auth.json → unauthenticated', async () => {
    inspectCodexAuthViaExecutorMock.mockResolvedValue({ ok: false, reason: 'not-found' });
    const result = await service().create({ tool: 'codex', validateNative: true }, params);
    expect(result.status).toBe('unauthenticated');
  });

  it('unreadable auth.json (sudo/permission failure) → unknown, never unauthenticated', async () => {
    inspectCodexAuthViaExecutorMock.mockResolvedValue({ ok: false, reason: 'unreadable' });
    const result = await service().create({ tool: 'codex', validateNative: true }, params);
    expect(result.status).toBe('unknown');
  });

  it('malformed auth.json → unauthenticated (positive evidence of a broken login)', async () => {
    inspectCodexAuthViaExecutorMock.mockResolvedValue({ ok: false, reason: 'malformed' });
    const result = await service().create({ tool: 'codex', validateNative: true }, params);
    expect(result.status).toBe('unauthenticated');
  });

  it('identity resolution failure → unknown; missing unix_username → unauthenticated', async () => {
    resolveCodexCredentialRouteMock.mockResolvedValue({
      ok: false,
      reason: 'resolve-failed',
      message: 'x',
    });
    expect((await service().create({ tool: 'codex', validateNative: true }, params)).status).toBe(
      'unknown'
    );

    resolveCodexCredentialRouteMock.mockResolvedValue({
      ok: false,
      reason: 'missing-username',
      message: 'x',
    });
    expect((await service().create({ tool: 'codex', validateNative: true }, params)).status).toBe(
      'unauthenticated'
    );
  });
});
