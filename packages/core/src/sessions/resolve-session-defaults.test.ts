import { describe, expect, it } from 'vitest';
import type { User, UserID } from '../types/index.js';
import { resolveSessionDefaults, resolveSessionMcpServerIds } from './resolve-session-defaults.js';

const now = new Date('2026-05-03T00:00:00.000Z');

function makeUser(
  partial: Partial<User['default_agentic_config']> = {},
  defaultMcpServerIds?: string[]
): User {
  return {
    user_id: 'user-1' as UserID,
    email: 'a@b.c',
    role: 'member',
    onboarding_completed: true,
    must_change_password: false,
    created_at: new Date(),
    is_scheduled: false,
    default_agentic_config: partial,
    default_mcp_server_ids: defaultMcpServerIds,
  } as unknown as User;
}

describe('resolveSessionDefaults', () => {
  describe('permission_config', () => {
    it('falls back to system default when nothing else is set', () => {
      const r = resolveSessionDefaults({ agenticTool: 'codex' });
      expect(r.permission_config.mode).toBe('allow-all');
    });

    it("uses the user's tool default when present", () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({ codex: { permissionMode: 'bypassPermissions' } }),
      });
      expect(r.permission_config.mode).toBe('allow-all');
    });

    it('explicit override wins over user default', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({ codex: { permissionMode: 'bypassPermissions' } }),
        overrides: { permissionMode: 'plan' },
      });
      expect(r.permission_config.mode).toBe('ask');
    });

    it('maps cross-agent modes through mapPermissionMode', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({ codex: { permissionMode: 'acceptEdits' } }),
      });
      expect(r.permission_config.mode).toBe('auto');
    });

    it('emits full codex sub-config from user defaults', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: {
            permissionMode: 'auto',
            codexSandboxMode: 'workspace-write',
            codexApprovalPolicy: 'on-request',
            codexNetworkAccess: false,
          },
        }),
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        networkAccess: false,
      });
    });

    it('always emits codex sub-config for codex sessions, filling missing fields from the mapped mode', () => {
      // No user defaults — sub-config should be filled from
      // mapToCodexPermissionConfig(getDefaultPermissionMode('codex')).
      const r = resolveSessionDefaults({ agenticTool: 'codex' });
      expect(r.permission_config).toEqual({
        mode: 'allow-all',
        codex: {
          sandboxMode: 'workspace-write',
          approvalPolicy: 'never',
          networkAccess: true,
        },
      });
    });

    it("partial user defaults are preserved; missing fields fill from the user's mode (regression: don't escalate to system default)", () => {
      // User explicitly chose a stricter approval policy but didn't set
      // sandboxMode or networkAccess. Pre-fix this dropped the sub-config
      // entirely and the executor fallback escalated approval to 'never'.
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: { permissionMode: 'ask', codexApprovalPolicy: 'untrusted' },
        }),
      });
      expect(r.permission_config).toEqual({
        mode: 'ask',
        codex: {
          // sandboxMode + networkAccess fill from mapToCodexPermissionConfig('ask')
          sandboxMode: 'read-only',
          approvalPolicy: 'untrusted',
          networkAccess: false,
        },
      });
    });

    it('partial user defaults (only sandboxMode) — approvalPolicy + networkAccess fill from mode', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: { codexSandboxMode: 'read-only' },
        }),
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'read-only',
        approvalPolicy: 'never', // from default mode 'allow-all'
        networkAccess: true, // from default mode 'allow-all'
      });
    });

    it('explicit codex sub-config overrides user defaults', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: {
            permissionMode: 'auto',
            codexSandboxMode: 'workspace-write',
            codexApprovalPolicy: 'on-request',
          },
        }),
        overrides: {
          codexSandboxMode: 'read-only',
          codexApprovalPolicy: 'untrusted',
          codexNetworkAccess: true,
        },
      });
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'read-only',
        approvalPolicy: 'untrusted',
        networkAccess: true,
      });
    });
  });

  describe('model_config', () => {
    it('falls back to the tool default when no model is configured anywhere', () => {
      const r = resolveSessionDefaults({ agenticTool: 'codex', now });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-5.6-sol',
        updated_at: now.toISOString(),
      });
    });

    it('leaves Codex effort unset when no Disco override is configured', () => {
      const r = resolveSessionDefaults({ agenticTool: 'codex', now });
      expect(r.model_config).toMatchObject({
        mode: 'alias',
        model: 'gpt-5.6-sol',
      });
      expect(r.model_config).not.toHaveProperty('effort');
    });

    it('preserves an explicit Codex effort override', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        overrides: { modelConfig: { effort: 'xhigh' } },
        now,
      });
      expect(r.model_config).toMatchObject({
        model: 'gpt-5.6-sol',
        effort: 'xhigh',
      });
    });

    it('merges a Fast tier override onto the default Codex model', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        overrides: { modelConfig: { serviceTier: 'fast' } },
        now,
      });
      expect(r.model_config).toMatchObject({
        model: 'gpt-5.6-sol',
        serviceTier: 'fast',
      });
    });

    it("uses the user's tool default model when present", () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({ codex: { modelConfig: { model: 'gpt-5.6-sol' } } }),
        now,
      });
      expect(r.model_config?.model).toBe('gpt-5.6-sol');
      expect(r.model_config?.updated_at).toBe(now.toISOString());
    });

    it("preserves advisorModel from the user's tool default", () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: { modelConfig: { model: 'gpt-5.6-sol', advisorModel: 'opus' } },
        }),
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-5.6-sol',
        advisorModel: 'opus',
        updated_at: now.toISOString(),
      });
    });

    it('merges an effort-only override onto the tool default model', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        overrides: { modelConfig: { effort: 'max' } },
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-5.6-sol',
        effort: 'max',
        updated_at: now.toISOString(),
      });
    });

    it('merges an effort-only override onto the user default model', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({ codex: { modelConfig: { model: 'gpt-for-test' } } }),
        overrides: { modelConfig: { effort: 'max' } },
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-for-test',
        effort: 'max',
        updated_at: now.toISOString(),
      });
    });

    it('merges split advisor/effort overrides onto the user default model', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: { modelConfig: { model: 'gpt-for-test', effort: 'high' } },
        }),
        overrides: { modelConfig: { advisorModel: 'sonnet' } },
        now,
      });
      expect(r.model_config).toEqual({
        mode: 'alias',
        model: 'gpt-for-test',
        effort: 'high',
        advisorModel: 'sonnet',
        updated_at: now.toISOString(),
      });
    });

    it('explicit override wins over user default (no field merging)', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: { modelConfig: { model: 'gpt-5.6-sol', effort: 'high' } },
        }),
        overrides: { modelConfig: { model: 'gpt-for-test' } },
        now,
      });
      expect(r.model_config?.model).toBe('gpt-for-test');
      // first-wins, not merge — must NOT inherit effort from user default
      expect(r.model_config).not.toHaveProperty('effort');
    });
  });

  describe('mcp_server_ids', () => {
    it('explicit override wins, including empty array (= "no MCPs")', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({}, ['user-1', 'user-2']),
        overrides: { mcpServerIds: [] },
      });
      expect(r.mcp_server_ids).toEqual([]);
    });

    it('uses user defaults when no override is supplied', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({}, ['user-1']),
      });
      expect(r.mcp_server_ids).toEqual(['user-1']);
    });

    it('returns empty array when nothing is configured anywhere', () => {
      const r = resolveSessionDefaults({ agenticTool: 'codex' });
      expect(r.mcp_server_ids).toEqual([]);
    });
  });

  describe('combined runtime overrides', () => {
    // Keep the compatibility resolver delegating both agent configuration and
    // MCP selection to their respective owners.

    it('threads codex sub-config + mcp ids + permission/model overrides together', () => {
      const r = resolveSessionDefaults({
        agenticTool: 'codex',
        user: makeUser({
          codex: {
            permissionMode: 'auto',
            codexSandboxMode: 'workspace-write',
            codexApprovalPolicy: 'on-request',
          },
        }),
        overrides: {
          // Simulates GatewayAgenticConfig fully populated by a Slack channel.
          permissionMode: 'auto',
          codexSandboxMode: 'danger-full-access',
          codexApprovalPolicy: 'never',
          codexNetworkAccess: true,
          mcpServerIds: ['gateway-mcp-1', 'gateway-mcp-2'],
        },
      });
      expect(r.permission_config.mode).toBe('auto');
      expect(r.permission_config.codex).toEqual({
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        networkAccess: true,
      });
      expect(r.mcp_server_ids).toEqual(['gateway-mcp-1', 'gateway-mcp-2']);
    });
  });
});

describe('resolveSessionMcpServerIds', () => {
  it('uses explicit IDs without falling through, including an empty selection', () => {
    const fallback = {
      user: makeUser({}, ['user-1']),
    };

    expect(resolveSessionMcpServerIds({ ...fallback, explicit: ['explicit-1'] })).toEqual([
      'explicit-1',
    ]);
    expect(resolveSessionMcpServerIds({ ...fallback, explicit: [] })).toEqual([]);
  });

  it('falls back to user defaults', () => {
    const user = makeUser({}, ['user-1']);

    expect(resolveSessionMcpServerIds({ user })).toEqual(['user-1']);
    expect(resolveSessionMcpServerIds({})).toEqual([]);
  });
});
