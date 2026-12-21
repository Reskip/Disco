import type { AgenticToolName } from '@disco/core/types';
import type {
  AgenticToolDisplayNames,
  AgenticToolIntegration,
  AgenticToolIntegrationRegistry,
} from './types.js';

export type {
  AgenticToolDisplayNames,
  AgenticToolIntegration,
  AgenticToolIntegrationRegistry,
} from './types.js';

function defineIntegration(integration: AgenticToolIntegration): AgenticToolIntegration {
  return Object.freeze(integration);
}

export const AGENTIC_TOOL_INTEGRATIONS = Object.freeze({
  codex: defineIntegration({
    name: 'codex',
    displayName: 'Codex',
    apiKeyName: 'OPENAI_API_KEY',
    authentication: 'api-key',
    keyCreationUrl: 'https://platform.openai.com/api-keys',
    capabilities: {
      supportsSessionFork: true,
      supportsChildSpawn: true,
      reasoningEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  }),
}) satisfies AgenticToolIntegrationRegistry;

export function getAgenticToolIntegration(tool: AgenticToolName): AgenticToolIntegration {
  return AGENTIC_TOOL_INTEGRATIONS[tool];
}

export function getAgenticToolModelSelectionError(
  tool: AgenticToolName,
  input: { provider?: string; model?: string } | null | undefined
): string | undefined {
  const policy = AGENTIC_TOOL_INTEGRATIONS[tool].modelConfiguration;
  if (!policy?.missingSelectionError) return undefined;
  return isAgenticToolModelSelectionComplete(tool, input)
    ? undefined
    : policy.missingSelectionError;
}

export function agenticToolRequiresModelSelection(tool: AgenticToolName): boolean {
  return Boolean(AGENTIC_TOOL_INTEGRATIONS[tool].modelConfiguration?.missingSelectionError);
}

export function getAgenticToolModelConfiguration(tool: AgenticToolName) {
  return AGENTIC_TOOL_INTEGRATIONS[tool].modelConfiguration;
}

export function isAgenticToolModelSelectionComplete(
  tool: AgenticToolName,
  input: { provider?: string; model?: string } | null | undefined
): boolean {
  const predicate = AGENTIC_TOOL_INTEGRATIONS[tool].modelConfiguration?.isSelectionComplete;
  return predicate ? predicate(input) : Boolean(input?.model?.trim());
}

export const TOOL_API_KEY_NAMES = Object.freeze(
  Object.fromEntries(
    Object.values(AGENTIC_TOOL_INTEGRATIONS).flatMap((integration) =>
      integration.apiKeyName ? [[integration.name, integration.apiKeyName]] : []
    )
  ) as Partial<Record<AgenticToolName, NonNullable<AgenticToolIntegration['apiKeyName']>>>
);

export const AGENTIC_TOOL_KEY_CREATION_URL = Object.freeze(
  Object.fromEntries(
    Object.values(AGENTIC_TOOL_INTEGRATIONS).flatMap((integration) =>
      integration.keyCreationUrl ? [[integration.name, integration.keyCreationUrl]] : []
    )
  ) as Partial<Record<AgenticToolName, string>>
);

export const AGENTIC_TOOL_BILLING_URL = Object.freeze(
  Object.fromEntries(
    Object.values(AGENTIC_TOOL_INTEGRATIONS).flatMap((integration) =>
      integration.billingUrl ? [[integration.name, integration.billingUrl]] : []
    )
  ) as Partial<Record<AgenticToolName, string>>
);

export const AGENTIC_TOOL_CAPABILITIES = Object.freeze(
  Object.fromEntries(
    Object.values(AGENTIC_TOOL_INTEGRATIONS).map((integration) => [
      integration.name,
      integration.capabilities,
    ])
  ) as Readonly<Record<AgenticToolName, AgenticToolIntegration['capabilities']>>
);

export const AGENTIC_TOOL_DISPLAY_NAMES = Object.freeze({
  ...Object.fromEntries(
    Object.values(AGENTIC_TOOL_INTEGRATIONS).map((integration) => [
      integration.name,
      integration.displayName,
    ])
  ),
  'claude-code-cli': 'Claude Code CLI',
  'claude-code': 'Claude Code',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
}) as AgenticToolDisplayNames;
