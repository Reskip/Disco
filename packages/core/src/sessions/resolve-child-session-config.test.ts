import { describe, expect, it } from 'vitest';
import type { Session, User, UserID } from '../types/index.js';
import {
  type ChildResolverParent,
  resolveChildSessionConfig,
} from './resolve-child-session-config.js';

const now = new Date('2026-05-09T00:00:00.000Z');

function makeUser(partial: Partial<User['default_agentic_config']> = {}): User {
  return {
    user_id: 'user-1' as UserID,
    email: 'a@b.c',
    role: 'member',
    onboarding_completed: true,
    must_change_password: false,
    created_at: new Date(),
    is_scheduled: false,
    default_agentic_config: partial,
  } as unknown as User;
}

function makeParent(overrides: Partial<ChildResolverParent>): ChildResolverParent {
  return {
    agentic_tool: 'claude-code',
    permission_config: { mode: 'acceptEdits' },
    model_config: undefined,
    ...overrides,
  } as ChildResolverParent;
}

describe('resolveChildSessionConfig', () => {
  // --------------------------------------------------------------
  // The bug — spawn parent.tool=claude-code → child.tool=codex must
  // NOT carry parent's claude-opus-4-7 model into the codex child.
  // --------------------------------------------------------------
  describe('cross-tool spawn (regression: parent claude-code → child codex)', () => {
    const parent = makeParent({
      agentic_tool: 'claude-code',
      model_config: {
        mode: 'alias',
        model: 'claude-opus-4-7[1m]',
        updated_at: '2026-05-01T00:00:00.000Z',
      },
      permission_config: { mode: 'acceptEdits' },
    });

    it('does NOT inherit parent claude model; falls through to codex tool default', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({}),
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-5.6-sol',
        updated_at: now.toISOString(),
      });
      expect(r.model_config?.model).not.toBe('claude-opus-4-7');
    });

    it('falls through to user codex default when present, not parent claude model', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({ codex: { modelConfig: { model: 'gpt-5.4' } } }),
        now,
      });
      expect(r.model_config?.model).toBe('gpt-5.4');
    });

    it('uses mapped codex permission default (allow-all), not parent acceptEdits', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({}),
        now,
      });
      expect(r.permission_config.mode).toBe('allow-all');
    });

    it('explicit override wins even on cross-tool spawn', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({ codex: { modelConfig: { model: 'gpt-5.4' } } }),
        overrides: { modelConfig: { model: 'gpt-5.4-mini' } },
        now,
      });
      expect(r.model_config?.model).toBe('gpt-5.4-mini');
    });
  });

  // --------------------------------------------------------------
  // Same-tool: parent's choices propagate (the desired existing behavior)
  // --------------------------------------------------------------
  describe('same-tool spawn (parent inheritance preserved)', () => {
    const parent = makeParent({
      agentic_tool: 'codex',
      model_config: {
        mode: 'alias',
        model: 'gpt-test',
        effort: 'high',
        advisorModel: 'opus',
        updated_at: '2026-05-01T00:00:00.000Z',
      },
      permission_config: { mode: 'allow-all' },
    });

    it('inherits parent model when child tool === parent tool', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({ codex: { modelConfig: { model: 'gpt-basic' } } }),
        now,
      });
      // Parent wins over user default on same-tool spawns.
      expect(r.model_config?.model).toBe('gpt-test');
      expect(r.model_config?.effort).toBe('high');
      expect(r.model_config?.advisorModel).toBe('opus');
    });

    it('inherits parent permission_config when child tool === parent tool', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({}),
        now,
      });
      expect(r.permission_config.mode).toBe('allow-all');
    });

    it('explicit override beats parent inheritance', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        overrides: {
          modelConfig: { model: 'gpt-custom' },
          permissionMode: 'ask',
        },
        now,
      });
      expect(r.model_config?.model).toBe('gpt-custom');
      expect(r.permission_config.mode).toBe('ask');
    });

    it('merges advisor-only override onto inherited parent model config', () => {
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        overrides: {
          modelConfig: { advisorModel: 'sonnet' },
        },
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-test',
        effort: 'high',
        advisorModel: 'sonnet',
        updated_at: now.toISOString(),
      });
    });

    it('defaults effectiveTool to parent.agentic_tool when omitted', () => {
      const r = resolveChildSessionConfig({
        parent,
        user: makeUser({}),
        now,
      });
      // Same-tool path → inherits parent.
      expect(r.model_config?.model).toBe('gpt-test');
      expect(r.permission_config.mode).toBe('allow-all');
    });
  });

  // --------------------------------------------------------------
  // Cross-tool with parent that HAS a model the new tool would accept:
  // we still don't inherit — model identity is tool-scoped by contract.
  // --------------------------------------------------------------
  describe('cross-tool spawn with no user default', () => {
    it('returns mapped permission default when user is null', () => {
      const parent = makeParent({ agentic_tool: 'claude-code' });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: null,
        now,
      });
      expect(r.permission_config.mode).toBe('allow-all');
    });
  });

  // --------------------------------------------------------------
  // Codex sub-config gating — sandboxMode/approvalPolicy cross-tool rules
  // --------------------------------------------------------------
  describe('codex sub-config (cross-tool gate)', () => {
    it('same-tool spawn from codex parent inherits parent codex sub-config', () => {
      const parent = makeParent({
        agentic_tool: 'codex',
        permission_config: {
          mode: 'auto',
          codex: {
            sandboxMode: 'workspace-write',
            approvalPolicy: 'on-request',
            networkAccess: true,
          },
        },
      });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({}),
        now,
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        networkAccess: true,
      });
    });

    it('cross-tool spawn TO codex with no user default fills sub-config from the mapped mode', () => {
      // User has no codex defaults → resolver fills sub-config from
      // mapToCodexPermissionConfig(getDefaultPermissionMode('codex')).
      // This used to emit `undefined`, which made the executor's fallback
      // the de facto source of truth — kept here as a regression to ensure
      // the daemon-side resolver stays authoritative.
      const parent = makeParent({ agentic_tool: 'claude-code' });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({}),
        now,
      });
      expect(r.permission_config).toEqual({
        mode: 'allow-all',
        codex: {
          sandboxMode: 'workspace-write',
          approvalPolicy: 'never',
          networkAccess: true,
        },
      });
    });

    it('cross-tool spawn TO codex with user codex defaults includes sub-config', () => {
      const parent = makeParent({ agentic_tool: 'claude-code' });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({
          codex: {
            permissionMode: 'auto',
            codexSandboxMode: 'read-only',
            codexApprovalPolicy: 'untrusted',
            codexNetworkAccess: false,
          },
        }),
        now,
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'read-only',
        approvalPolicy: 'untrusted',
        networkAccess: false,
      });
    });

    it('explicit codex sub-config overrides parent sub-config (same tool)', () => {
      const parent = makeParent({
        agentic_tool: 'codex',
        permission_config: {
          mode: 'auto',
          codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
        },
      });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        overrides: {
          codexSandboxMode: 'read-only',
          codexApprovalPolicy: 'untrusted',
          codexNetworkAccess: false,
        },
        now,
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'read-only',
        approvalPolicy: 'untrusted',
        networkAccess: false,
      });
    });
  });

  // --------------------------------------------------------------
  // Permission-mode mapping across tools
  // --------------------------------------------------------------
  describe('permission_mode mapping', () => {
    it('claude→codex cross-tool with user default acceptEdits maps to auto', () => {
      const parent = makeParent({ agentic_tool: 'claude-code' });
      const r = resolveChildSessionConfig({
        parent,
        effectiveTool: 'codex',
        user: makeUser({ codex: { permissionMode: 'acceptEdits' } }),
        now,
      });
      expect(r.permission_config.mode).toBe('auto');
    });
  });
});

// Sanity check that the helper compiles against the real `Session` shape too.
describe('resolveChildSessionConfig type compatibility', () => {
  it('accepts a full Session as parent', () => {
    const fakeSession = {
      agentic_tool: 'codex' as const,
      permission_config: { mode: 'acceptEdits' as const },
      model_config: undefined,
    } satisfies Pick<Session, 'agentic_tool' | 'permission_config' | 'model_config'>;
    const r = resolveChildSessionConfig({ parent: fakeSession, now });
    expect(r.permission_config.mode).toBe('auto');
  });
});
