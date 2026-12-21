import { AGENTIC_TOOL_NAMES, type AgenticToolName } from './agentic-tool';
import type { AgenticToolConfigField, AgenticToolsConfig } from './user';

/** Tenant-configurable tools. */
export const TENANT_AGENTIC_TOOL_NAMES = AGENTIC_TOOL_NAMES;

export type TenantAgenticToolName = (typeof TENANT_AGENTIC_TOOL_NAMES)[number];
export type ProviderConnectionTool = TenantAgenticToolName;

export const PROVIDER_RESOLUTION_POLICIES = [
  'user_required',
  'user_preferred',
  'tenant_preferred',
  'tenant_required',
] as const;
export type ProviderResolutionPolicy = (typeof PROVIDER_RESOLUTION_POLICIES)[number];
export const DEFAULT_PROVIDER_RESOLUTION_POLICY: ProviderResolutionPolicy = 'user_preferred';

export type ProviderConnection<T extends ProviderConnectionTool = ProviderConnectionTool> = Partial<
  NonNullable<AgenticToolsConfig[T]>
>;

export const PROVIDER_CONNECTION_FIELDS = {
  codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
} as const satisfies Record<ProviderConnectionTool, readonly AgenticToolConfigField[]>;

/** Credential-bearing subset of each atomic provider connection (excludes endpoints). */
export const PROVIDER_CREDENTIAL_FIELDS = {
  codex: ['OPENAI_API_KEY'],
} as const satisfies Record<ProviderConnectionTool, readonly AgenticToolConfigField[]>;

export const TENANT_PROVIDER_CONNECTION_FIELDS = PROVIDER_CONNECTION_FIELDS;

export interface StoredTenantAgenticToolSettings {
  /** Omitted values inherit Disco's built-in default (enabled). */
  enabled?: boolean;
  /** Omitted values inherit Disco's built-in user-preferred policy. */
  resolution_policy?: ProviderResolutionPolicy;
  /** Defaults to true. False requires a preset anywhere runtime configuration is selected. */
  inline_configuration_allowed?: boolean;
  connection?: Record<string, string>;
}

export interface TenantAgenticToolFieldStatus {
  configured: boolean;
}

export interface TenantAgenticToolSettings {
  tool: TenantAgenticToolName;
  /** Whether the deployment operator selected and installed this tool package. */
  deployment_available: boolean;
  /** Effective workspace availability: deployment_available and not tenant-disabled. */
  enabled: boolean;
  resolution_policy: ProviderResolutionPolicy;
  inline_configuration_allowed: boolean;
  connection: Partial<Record<AgenticToolConfigField, TenantAgenticToolFieldStatus>>;
}

export interface TenantAgenticToolSettingsPatch {
  enabled?: boolean;
  resolution_policy?: ProviderResolutionPolicy;
  inline_configuration_allowed?: boolean;
  connection?: Partial<Record<AgenticToolConfigField, string | null>>;
}

export function canonicalTenantAgenticTool(tool: AgenticToolName): TenantAgenticToolName {
  return tool;
}

export function isProviderConnectionTool(
  tool: TenantAgenticToolName
): tool is ProviderConnectionTool {
  return tool === 'codex';
}

export function providerToolForField(field: AgenticToolConfigField): ProviderConnectionTool | null {
  for (const [tool, fields] of Object.entries(PROVIDER_CONNECTION_FIELDS) as Array<
    [ProviderConnectionTool, readonly AgenticToolConfigField[]]
  >) {
    if (fields.includes(field)) return tool;
  }
  return null;
}
