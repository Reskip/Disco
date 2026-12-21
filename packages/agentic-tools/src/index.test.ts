import { AGENTIC_TOOL_NAMES } from '@disco/core/types';
import { describe, expect, it } from 'vitest';
import {
  AGENTIC_TOOL_CAPABILITIES,
  AGENTIC_TOOL_DISPLAY_NAMES,
  AGENTIC_TOOL_INTEGRATIONS,
  TOOL_API_KEY_NAMES,
} from './index.js';

describe('agentic-tool integrations', () => {
  it.each(['codex'] as const)('exposes every Disco reasoning effort level for %s', (tool) => {
    expect(AGENTIC_TOOL_CAPABILITIES[tool].reasoningEffortLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });

  it('describes every canonical tool exactly once', () => {
    expect(Object.keys(AGENTIC_TOOL_INTEGRATIONS).sort()).toEqual([...AGENTIC_TOOL_NAMES].sort());
  });

  it('keeps retired names readable without exposing credentials or runtimes', () => {
    expect(AGENTIC_TOOL_NAMES).toEqual(['codex']);
    expect(TOOL_API_KEY_NAMES).toEqual({ codex: 'OPENAI_API_KEY' });
    expect(AGENTIC_TOOL_DISPLAY_NAMES.opencode).toBe('OpenCode');
  });
});
