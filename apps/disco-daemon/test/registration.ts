import { readFileSync } from 'node:fs';

// The integration checks follow the production registration order across module boundaries.
export const mcpRegistrationSource = [
  'register-services',
  'mcp-oauth-flows',
  'register-mcp-services',
  'register-mcp-tokens',
  'register-mcp-discovery',
]
  .map((file) => readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8'))
  .join('\n');
