import type { NormalizedSdkData } from './base/normalizer.interface.js';
import { CodexNormalizer } from './codex/normalizer.js';

export interface NormalizeOptions {
  modelHint?: string;
}
const codexNormalizer = new CodexNormalizer();

export function normalizeRawSdkResponse(
  agenticTool: string,
  rawSdkResponse: unknown,
  options?: NormalizeOptions
): NormalizedSdkData | undefined {
  if (agenticTool !== 'codex' || !rawSdkResponse) return undefined;
  try {
    return codexNormalizer.normalize(
      rawSdkResponse as Parameters<typeof codexNormalizer.normalize>[0],
      options
    );
  } catch (error) {
    console.error(`[Normalizer] Failed to normalize ${agenticTool} response:`, error);
    return undefined;
  }
}
