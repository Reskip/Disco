import { createServer, type Server } from 'node:http';
import express, { type Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isBundledUiDeepLink,
  redirectBundledVoiceUi,
  setBundledUiFallbackHeaders,
  setBundledUiStaticHeaders,
} from './static-assets';

function res(): Response & { headers: Map<string, string> } {
  const headers = new Map<string, string>();
  return {
    headers,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
  } as unknown as Response & { headers: Map<string, string> };
}

describe('bundled UI cache headers', () => {
  it('marks hashed Vite assets immutable', () => {
    const r = res();
    setBundledUiStaticHeaders(r, '/pkg/dist/ui/assets/index-Ck4a1b2c.js');
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('keeps index.html revalidatable', () => {
    const r = res();
    setBundledUiStaticHeaders(r, '/pkg/dist/ui/index.html');
    expect(r.headers.get('cache-control')).toBe('no-cache');
  });

  it('keeps precompressed index.html revalidatable', () => {
    const gzip = res();
    setBundledUiStaticHeaders(gzip, '/pkg/dist/ui/index.html.gz');
    expect(gzip.headers.get('cache-control')).toBe('no-cache');

    const brotli = res();
    setBundledUiStaticHeaders(brotli, '/pkg/dist/ui/index.html.br');
    expect(brotli.headers.get('cache-control')).toBe('no-cache');
  });

  it('marks precompressed hashed Vite assets immutable', () => {
    const r = res();
    setBundledUiStaticHeaders(r, '/pkg/dist/ui/assets/index-Ck4a1b2c.js.gz');
    expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('does not make unhashed files immutable', () => {
    const r = res();
    setBundledUiStaticHeaders(r, '/pkg/dist/ui/favicon.svg');
    expect(r.headers.has('cache-control')).toBe(false);
  });

  it('marks SPA fallback responses revalidatable', () => {
    const r = res();
    setBundledUiFallbackHeaders(r);
    expect(r.headers.get('cache-control')).toBe('no-cache');
  });
});

describe('bundled UI root deep links', () => {
  it('serves the SPA shell for root-mounted conversation and settings URLs', () => {
    expect(isBundledUiDeepLink('/s/01a032b42bbd70228b32e90f/')).toBe(true);
    expect(isBundledUiDeepLink('/settings/profile/')).toBe(true);
    expect(isBundledUiDeepLink('/knowledge/')).toBe(true);
  });

  it('does not swallow daemon API and transport routes', () => {
    expect(isBundledUiDeepLink('/sessions')).toBe(false);
    expect(isBundledUiDeepLink('/tasks/123')).toBe(false);
    expect(isBundledUiDeepLink('/socket.io/')).toBe(false);
    expect(isBundledUiDeepLink('/health')).toBe(false);
    expect(isBundledUiDeepLink('/knowledge/entries')).toBe(false);
  });
});

describe('bundled voice UI entry', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(redirectBundledVoiceUi);
    app.use('/voice/api', (_req, res) =>
      res.status(401).json({ error: 'Authentication required' })
    );
    app.get('/ui/voice', (_req, res) => res.send('Voice UI shell'));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test server address');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it.each(['/voice', '/voice/', '/voice/recordings/rec-1'])(
    'opens %s in the existing bundled voice page',
    async (path) => {
      const response = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/ui/voice');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      const followed = await fetch(`${base}${path}`);
      expect(followed.status).toBe(200);
      expect(await followed.text()).toBe('Voice UI shell');
    }
  );

  it('preserves the exact query without making the target user-controlled', async () => {
    const query = '?date=2026-10-30&topic=%E6%AF%9B%E7%AC%94&next=https%3A%2F%2Fexample.invalid';
    const response = await fetch(`${base}/voice/${query}`, { redirect: 'manual' });
    expect(response.headers.get('location')).toBe(`/ui/voice${query}`);
  });

  it('supports HEAD while leaving mutation methods and unrelated paths alone', async () => {
    const head = await fetch(`${base}/voice`, { method: 'HEAD', redirect: 'manual' });
    expect(head.status).toBe(302);
    expect(head.headers.get('location')).toBe('/ui/voice');
    expect(await head.text()).toBe('');
    for (const [path, method] of [
      ['/voice', 'POST'],
      ['/voice/recordings', 'DELETE'],
      ['/voicemail', 'GET'],
    ]) {
      const response = await fetch(`${base}${path}`, { method, redirect: 'manual' });
      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
    }
  });

  it.each(['/voice/api', '/voice/api/', '/voice/api/status?date=2026-10-30', '/VOICE/API/status'])(
    'preserves the authentication boundary at %s',
    async (path) => {
      const response = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(response.status).toBe(401);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.json()).toEqual({ error: 'Authentication required' });
    }
  );
});
