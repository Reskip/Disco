import type { HookContext } from '@disco/core/types';
import { describe, expect, it } from 'vitest';
import {
  assertHaTaskPermissionSupported,
  HA_UNSUPPORTED_FEATURES,
  haUnavailable,
  isHaFeatureUnavailable,
  isHaNonInteractivePermission,
  rejectInConstrainedHa,
} from './ha-support.js';

describe('constrained HA support profile', () => {
  const ha = {
    mode: 'ha' as const,
    supportProfile: 'constrained-active-active' as const,
    capabilities: {
      taskExecution: true as const,
      executorTokenAuthority: true as const,
      discoManagedInteractivePermissions: true as const,
      scheduler: true as const,
      sessionQueue: true as const,
      taskRuntimeReconciliation: true as const,
      statelessMcp: true as const,
      completionCallbackDurableAdmission: true as const,
      completionCallbackPreAdmissionRecovery: false as const,
      widgetResolutionDurableClaim: true as const,
      githubInstall: true as const,
      codexCredentialFiles: true,
      codexDeviceAuth: false as const,
      processAffineAuth: false as const,
      gatewayListeners: true as const,
      gatewayOutboundExactlyOnce: false as const,
      environmentHealthMonitor: true as const,
      artifactRuntimeIntrospection: false as const,
    },
    redis: {} as never,
    environmentHealthMonitor: {} as never,
    executorStorage: {
      userHome: 'shared' as const,
      branchWorkspace: 'shared' as const,
      baseRepository: 'shared' as const,
    },
    topology: {
      execution: 'shared-local' as const,
      sharedFilesystem: true as const,
      ingressAffinity: true as const,
    },
  };

  it('keeps unsupported provider-native prompts behind an explicit stable feature code', () => {
    expect(() =>
      rejectInConstrainedHa(ha, 'providerNativeInteractivePermissions')({} as HookContext)
    ).toThrow(/provider-native interactive permission modes/);
    expect(haUnavailable('providerNativeInteractivePermissions').data).toMatchObject({
      code: 'HA_FEATURE_UNSUPPORTED',
      feature: 'providerNativeInteractivePermissions',
      support_profile: 'constrained-active-active',
    });
  });

  it('allows noninteractive Codex and rejects interactive execution in HA', () => {
    const permissions = (approvalPolicy: string) => ({
      session: {
        agentic_tool: 'codex',
        permission_config: { mode: 'allow-all', codex: { approvalPolicy } },
      } as never,
    });
    expect(isHaNonInteractivePermission(permissions('never'))).toBe(true);
    expect(isHaNonInteractivePermission(permissions('on-request'))).toBe(false);
    expect(() => assertHaTaskPermissionSupported(ha, permissions('on-request'))).toThrow(
      /provider-native interactive permission modes/
    );
  });
  it('keeps the audited process-affine inventory explicit', () => {
    expect(Object.keys(HA_UNSUPPORTED_FEATURES)).toEqual([
      'providerNativeInteractivePermissions',
      'mcpOAuth',
      'codexAuth',
      'codexDeviceAuth',
      'artifactRuntime',
    ]);
  });

  it('admits Codex auth-file operations only with a consistent executor home', () => {
    expect(isHaFeatureUnavailable(ha, 'codexAuth')).toBe(false);
    expect(
      isHaFeatureUnavailable(
        {
          ...ha,
          capabilities: { ...ha.capabilities, codexCredentialFiles: false },
        },
        'codexAuth'
      )
    ).toBe(true);
    expect(isHaFeatureUnavailable(ha, 'codexDeviceAuth')).toBe(true);
  });

  it('does not change standalone behavior', () => {
    const context = {} as HookContext;
    expect(
      rejectInConstrainedHa({ mode: 'standalone' }, 'providerNativeInteractivePermissions')(context)
    ).toBe(context);
  });
});
