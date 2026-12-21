import { describe, expect, it } from 'vitest';
import { stripProviderCredentialEnvironment } from './tenant-agentic-tool-resolver';

/**
 * Regression tests for the 2026-07-13 incident: the strip was tool-agnostic
 * and deleted user-configured env vars (GITHUB_TOKEN in particular) from
 * every session. The strip must remove ONLY the running tool's provider
 * surface so the policy-resolved connection is that SDK's sole credential.
 */
describe('stripProviderCredentialEnvironment', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    MY_CUSTOM_VAR: 'hello',
    GITHUB_TOKEN: 'ghp_user',
    GH_TOKEN: 'ghp_alias',
    AWS_ACCESS_KEY_ID: 'AKIA...',
    AWS_SECRET_ACCESS_KEY: 'shh',
    GOOGLE_APPLICATION_CREDENTIALS: '/creds.json',
    GOOGLE_API_KEY: 'g-key',
    ANTHROPIC_API_KEY: 'user-anthropic',
    ANTHROPIC_BASE_URL: 'https://proxy.example',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    CLAUDE_CODE_USE_BEDROCK: '1',
    ANTHROPIC_VERTEX_PROJECT_ID: 'proj',
    OPENAI_API_KEY: 'user-openai',
    OPENAI_BASE_URL: 'https://openai.example',
    GEMINI_API_KEY: 'user-gemini',
    COPILOT_GITHUB_TOKEN: 'copilot-token',
    CURSOR_API_KEY: 'cursor-key',
    UNDEFINED_VAR: undefined,
  };

  it('codex strips only OpenAI fields', () => {
    const result = stripProviderCredentialEnvironment(baseEnv, 'codex');
    expect(result).not.toHaveProperty('OPENAI_API_KEY');
    expect(result).not.toHaveProperty('OPENAI_BASE_URL');
    expect(result.GITHUB_TOKEN).toBe('ghp_user');
    expect(result.ANTHROPIC_API_KEY).toBe('user-anthropic');
  });

  it('drops undefined values regardless of tool', () => {
    const result = stripProviderCredentialEnvironment(baseEnv, 'codex');
    expect(result).not.toHaveProperty('UNDEFINED_VAR');
  });
});
