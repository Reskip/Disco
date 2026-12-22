import { describe, expect, it } from 'vitest';
import {
  REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE,
  requireActiveAgenticTool,
} from './agentic-tool-runtime';

describe('requireActiveAgenticTool', () => {
  it('returns supported runtime identifiers unchanged', () => {
    expect(requireActiveAgenticTool('codex')).toBe('codex');
  });

  it.each(['claude-code-cli', 'claude-code', 'opencode', 'copilot', 'cursor', 'gemini'] as const)(
    'rejects retired engine %s',
    (tool) => {
      expect(() => requireActiveAgenticTool(tool)).toThrow(REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE);
    }
  );
});
