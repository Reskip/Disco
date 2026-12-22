/**
 * CORS hardening tests.
 *
 * Covers:
 *   - Wildcard reflection drops credentials.
 *   - Tightened localhost regex only matches the configured UI port range.
 *   - Shared third-party origins have no implicit access.
 *   - Configured methods/headers/max_age are passed through to cors().
 */

import type { DiscoConfig } from '@disco/core/config';
import { resolveSecurity } from '@disco/core/config';
import { describe, expect, it, vi } from 'vitest';
import { buildCorsConfig } from './cors';

function resolve(
  config: DiscoConfig = {},
  opts: Parameters<typeof resolveSecurity>[1] = {}
): ReturnType<typeof resolveSecurity>['cors'] {
  return resolveSecurity(config, { onWarning: vi.fn(), ...opts }).cors;
}

describe('buildCorsConfig', () => {
  it('drops credentials when resolved mode is wildcard', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({}, { corsOriginEnv: '*' }),
    });
    expect(result.isWildcard).toBe(true);
    expect(result.credentialsAllowed).toBe(false);
    // The cors() origin callback returns true (accept any origin), but the
    // isAllowedOrigin predicate is the gate for PNA / credentials. Even in
    // wildcard mode, only the localhost UI port range gets PNA — random
    // origins do NOT.
    expect(result.isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(result.isAllowedOrigin('https://anything.example.com')).toBe(false);
  });

  it('mode=wildcard emits literal "*" (not origin reflection)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({ security: { cors: { mode: 'wildcard', credentials: false } } }),
    });
    // `origin: '*'` makes cors() emit Access-Control-Allow-Origin: *, which is
    // observably different from `origin: true` (which reflects the Origin
    // header). This test pins the distinction so wildcard doesn't regress into
    // reflect.
    expect(result.origin).toBe('*');
  });

  it('mode=reflect echoes the request origin (distinct from wildcard)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({ security: { cors: { mode: 'reflect', credentials: false } } }),
    });
    // `origin: true` in cors() echoes the request's Origin header back — this
    // is the reflect mode behaviour per the cors package docs.
    expect(result.origin).toBe(true);
  });

  it('only allows the configured UI port range on localhost', () => {
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve(),
    });
    expect(result.isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(result.isAllowedOrigin('http://localhost:5176')).toBe(true);
    // Out-of-range port must be rejected (this was the bug in the old regex).
    expect(result.isAllowedOrigin('http://localhost:9999')).toBe(false);
    expect(result.isAllowedOrigin('http://localhost:80')).toBe(false);
  });

  // Regression: 0.17.3 npm-installed users got "Reconnecting to daemon" with
  // a WS connection failure because the daemon serves the UI from its own
  // port (3030) but only 5173-5176 were in the allow-list. PR #1106.
  it('allows the daemon port itself on localhost (UI served from daemon origin)', () => {
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve(),
    });
    expect(result.isAllowedOrigin('http://localhost:3030')).toBe(true);
    // Honour a non-default daemon port too — operators routinely rebind.
    const custom = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 4040,
      resolved: resolve(),
    });
    expect(custom.isAllowedOrigin('http://localhost:4040')).toBe(true);
    expect(custom.isAllowedOrigin('http://localhost:3030')).toBe(false);
  });

  it('rejects the retired shared preview host at both origin gates', () => {
    const origin = 'https://preview.codesandbox.io';
    for (const origins of [[], ['/.*[.]codesandbox[.]io$/']]) {
      const result = buildCorsConfig({
        uiPort: 5173,
        daemonPort: 3030,
        resolved: resolve({ security: { cors: { origins } } }),
      });
      expect(result.isAllowedOrigin(origin)).toBe(false);
      if (typeof result.origin !== 'function') throw new Error('Expected list mode');
      const done = vi.fn();
      result.origin(origin, done);
      expect(done).toHaveBeenCalledWith(expect.any(Error));
    }
  });

  it('honours security.cors.origins with exact strings and regex patterns', () => {
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({
        security: {
          cors: {
            origins: ['https://dash.example.com', '/\\.internal\\.example\\.com$/'],
          },
        },
      }),
    });
    expect(result.isAllowedOrigin('https://dash.example.com')).toBe(true);
    expect(result.isAllowedOrigin('https://api.internal.example.com')).toBe(true);
    expect(result.isAllowedOrigin('https://other.example.com')).toBe(false);
  });

  it('passes methods/allowedHeaders/maxAge through to cors() extraOptions', () => {
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({
        security: {
          cors: {
            methods: ['GET', 'POST'],
            allowed_headers: ['Authorization', 'X-MCP-Token'],
            max_age_seconds: 600,
          },
        },
      }),
    });
    expect(result.extraOptions.methods).toEqual(['GET', 'POST']);
    expect(result.extraOptions.allowedHeaders).toEqual(['Authorization', 'X-MCP-Token']);
    expect(result.extraOptions.maxAge).toBe(600);
  });

  it('mode=null-origin only accepts Origin: null', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = buildCorsConfig({
      uiPort: 5173,
      daemonPort: 3030,
      resolved: resolve({ security: { cors: { mode: 'null-origin' } } }),
    });
    const cb = vi.fn();
    (result.origin as (o: string | undefined, cb: typeof cb) => void)('null', cb);
    expect(cb).toHaveBeenLastCalledWith(null, true);
    cb.mockReset();
    (result.origin as (o: string | undefined, cb: typeof cb) => void)('https://attacker.com', cb);
    expect(cb.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
