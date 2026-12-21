import type { AgenticToolName } from '@disco-live/client';
import { CODEX_MODEL_METADATA, getDefaultModelForTool } from '@disco-live/client';

export interface ModelOptionLike {
  id: string;
}

/** Common option shape the picker renders: a friendly name plus optional blurb. */
export interface NormalizedModelOption {
  id: string;
  displayName: string;
  description?: string;
  availability?: 'supported' | 'provider-dependent' | 'unsupported';
}

/** The picker's upstream lists disagree on the name field (`displayName` vs `label`). */
type LooseModelOption = {
  id: string;
  displayName?: string;
  label?: string;
  description?: string;
  availability?: 'supported' | 'provider-dependent' | 'unsupported';
};

export function normalizeModelOption(model: LooseModelOption): NormalizedModelOption {
  return {
    id: model.id,
    displayName: model.displayName ?? model.label ?? model.id,
    description: model.description,
    availability: model.availability,
  };
}

/** Keep every visible model and promote the runtime default. */
export function curateModelOptions(
  _tool: AgenticToolName,
  models: NormalizedModelOption[],
  defaultModel: string
): NormalizedModelOption[] {
  const defaultIndex = models.findIndex((model) => model.id === defaultModel);
  if (defaultIndex <= 0) return models;
  return [
    models[defaultIndex],
    ...models.slice(0, defaultIndex),
    ...models.slice(defaultIndex + 1),
  ];
}

/** Resolve a stored model id to its friendly display name for inline summaries. */
export function getModelDisplayName(tool: AgenticToolName, modelId: string): string {
  if (!modelId) return modelId;
  const named = (metadata: Record<string, { name?: string; displayName?: string }>): string =>
    metadata[modelId]?.name ?? metadata[modelId]?.displayName ?? modelId;
  if (tool === 'codex') return named(CODEX_MODEL_METADATA as Record<string, { name: string }>);
  return modelId;
}

export function getModelSelectorFallbackModel(
  tool: AgenticToolName,
  modelList: ModelOptionLike[]
): string {
  return getDefaultModelForTool(tool) || modelList[0]?.id || '';
}
