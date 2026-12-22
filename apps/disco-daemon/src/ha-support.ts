import type { ResolvedDeploymentConfig } from '@disco/core/config';
import { Unavailable } from '@disco/core/feathers';
import type { HookContext, PermissionMode, Session } from '@disco/core/types';
import { mapPermissionMode } from '@disco/core/utils/permission-mode-mapper';

export const HA_CONSTRAINED_PROFILE = 'constrained-active-active' as const;

export const HA_UNSUPPORTED_FEATURES = {
  providerNativeInteractivePermissions:
    'provider-native interactive permission modes without Disco realtime decision routing',
  mcpOAuth: 'MCP OAuth flows',
  codexAuth: 'Codex credential-file import/logout without a consistent executor user home',
  codexDeviceAuth: 'Codex device authentication polling without durable attempt ownership',
  artifactRuntime: 'synchronous artifact runtime introspection',
} as const;

export type HaUnsupportedFeature = keyof typeof HA_UNSUPPORTED_FEATURES;

export function isConstrainedHa(
  deployment: ResolvedDeploymentConfig
): deployment is Extract<ResolvedDeploymentConfig, { mode: 'ha' }> {
  return deployment.mode === 'ha';
}

export function haUnavailable(feature: HaUnsupportedFeature): Unavailable {
  return new Unavailable(
    `HA support profile ${HA_CONSTRAINED_PROFILE} does not support ${HA_UNSUPPORTED_FEATURES[feature]}`,
    { code: 'HA_FEATURE_UNSUPPORTED', feature, support_profile: HA_CONSTRAINED_PROFILE }
  );
}

export function isHaFeatureUnavailable(
  deployment: ResolvedDeploymentConfig,
  feature: HaUnsupportedFeature
): boolean {
  if (!isConstrainedHa(deployment)) return false;
  if (feature === 'codexAuth') return !deployment.capabilities.codexCredentialFiles;
  return true;
}

export function rejectInConstrainedHa(
  deployment: ResolvedDeploymentConfig,
  feature: HaUnsupportedFeature
): (context: HookContext) => HookContext {
  return (context) => {
    if (isHaFeatureUnavailable(deployment, feature)) throw haUnavailable(feature);
    return context;
  };
}

/** Identify modes that cannot create either an Disco or provider-native prompt. */
export function isHaNonInteractivePermission(options: {
  session: Pick<Session, 'agentic_tool' | 'permission_config'>;
  requestedMode?: PermissionMode;
}): boolean {
  const { session, requestedMode } = options;
  const mode = requestedMode ?? session.permission_config?.mode;
  switch (session.agentic_tool) {
    case 'codex':
      if (session.permission_config?.codex?.approvalPolicy !== undefined) {
        return session.permission_config.codex.approvalPolicy === 'never';
      }
      return mapPermissionMode(mode ?? 'ask', 'codex') === 'allow-all';
    default:
      return false;
  }
}

export function assertHaTaskPermissionSupported(
  deployment: ResolvedDeploymentConfig,
  options: Parameters<typeof isHaNonInteractivePermission>[0]
): void {
  if (isConstrainedHa(deployment) && !isHaNonInteractivePermission(options)) {
    throw haUnavailable('providerNativeInteractivePermissions');
  }
}
