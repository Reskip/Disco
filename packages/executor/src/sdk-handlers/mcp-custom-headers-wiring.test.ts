import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('executor MCP custom headers wiring', () => {
  it('routes Codex custom headers through environment-backed HTTP headers', () => {
    const source = readFileSync(new URL('./codex/prompt-service.ts', import.meta.url), 'utf8');
    expect(source).toContain(
      'mergeMCPRemoteHeaders({ custom: server.headers, auth: authHeaders })'
    );
    expect(source).toContain('serverConfig.env_http_headers = envHttpHeaders');
    expect(source).not.toContain('serverConfig.headers = customHeaders');
  });
});
