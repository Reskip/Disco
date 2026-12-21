import { describe, expect, it } from 'vitest';
import {
  AGENTIC_TOOL_NAMES,
  isAgenticToolName,
  isLegacyAgenticToolName,
  LEGACY_AGENTIC_TOOL_NAMES,
  PERSISTED_AGENTIC_TOOL_NAMES,
} from './agentic-tool';

describe('agentic tool runtime identifiers', () => {
  it('excludes removed identifiers from active runtime options', () => {
    expect(AGENTIC_TOOL_NAMES).not.toContain('claude-code-cli');
    expect(isAgenticToolName('claude-code-cli')).toBe(false);
  });

  it('preserves historical identifiers without enabling them', () => {
    expect(AGENTIC_TOOL_NAMES).toEqual(['codex']);
    expect(PERSISTED_AGENTIC_TOOL_NAMES).toEqual([
      ...AGENTIC_TOOL_NAMES,
      ...LEGACY_AGENTIC_TOOL_NAMES,
    ]);
    for (const id of [
      'claude-code-cli',
      'claude-code',
      'opencode',
      'gemini',
      'copilot',
      'cursor',
    ]) {
      expect(isLegacyAgenticToolName(id)).toBe(true);
      expect(isAgenticToolName(id)).toBe(false);
    }
  });
});
