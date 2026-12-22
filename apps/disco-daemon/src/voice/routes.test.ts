import { createServer, type Server } from 'node:http';
import {
  createDatabaseAsync,
  runMigrations,
  type TenantScopeAwareDatabase,
  UsersRepository,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import type { AuthenticatedParams, User } from '@disco/core/types';
import express, { type Request } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_PLAYBACK_TTL_MS, VoicePlaybackSessions } from './playback-sessions.js';
import { publicRecording } from './public-data.js';
import { registerVoiceRoutes, summaryView } from './routes.js';
import { readVoiceConfig, VoiceHttpError, VoiceRuntime } from './runtime.js';

describe('voice archive authenticated NAS boundary', () => {
  let db: Awaited<ReturnType<typeof createDatabaseAsync>>;
  let user: User;
  let other: User;
  let shared: User;
  let playbackUser: User;
  let server: Server;
  let base: string;
  let playbackNow = Date.now();
  let revokedBearer = false;
  const playbackSessions = new VoicePlaybackSessions(() => playbackNow);
  const secret = 'server-only-secret-never-in-browser-1234';
  const reviewAccess = {
    require: vi.fn(async () => undefined),
    check: vi.fn(async () => ({ approved: true })),
    list: vi.fn(async () => ({ items: [] })),
    request: vi.fn(async () => ({}) as never),
    decide: vi.fn(async () => ({}) as never),
    names: vi.fn(async () => new Map<string, string>()),
    context: (owner: { tenantId: string; userId: string }) => ({
      tenantId: owner.tenantId,
      actorUserId: owner.userId,
      requiredUserIds: [user.user_id, shared.user_id],
    }),
  };
  const seen: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    seen.push({ url, init });
    const path = new URL(url).pathname;
    if (path === '/v1/conversations/audio')
      return new Response(new Uint8Array([82, 73, 70, 70]), {
        headers: { 'content-type': 'audio/wav', 'content-length': '4', 'x-nas-path': '/private' },
      });
    if (path.endsWith('/audio'))
      return new Response(new Uint8Array([2, 3, 4]), {
        status: 206,
        headers: {
          'content-type': 'audio/flac',
          'content-length': '3',
          'content-range': 'bytes 1-3/6',
          'accept-ranges': 'bytes',
          'set-cookie': 'internal=secret',
          'x-nas-path': '/volume1/private',
        },
      });
    if (path === '/v1/review-access/export')
      return new Response('{"text":"语音"}\n', {
        headers: { 'content-type': 'application/x-ndjson' },
      });
    if (path === '/v1/status')
      return Response.json({
        capabilities: { capture: true, asr: false, speakerMatching: false },
        cameras: [
          {
            id: 'livingroom',
            name: '客厅',
            state: 'paused',
            desiredState: 'paused',
            streamUrl: 'rtsp://secret',
            error: '/volume1/private error',
          },
        ],
        queue: { queued: 1 },
        usage: { date: '2026-10-30', submittedSeconds: 0, actualSeconds: 0 },
        workerToken: secret,
        path: '/volume1/private',
      });
    if (path === '/v1/recordings')
      return Response.json({
        items: [{ id: 'rec-1', state: 'completed', path: '/volume1/private', token: secret }],
        total: 1,
      });
    if (path === '/v1/activity')
      return Response.json({
        items: [{ date: '2026-10-30', count: 2, path: '/private' }],
        token: secret,
      });
    if (path.startsWith('/v1/utterances/')) {
      const body = JSON.parse(String(init.body));
      if (body.expectedVersion !== 1)
        return Response.json({ error: `private ${secret}` }, { status: 409 });
      return Response.json({
        id: 'utt-1',
        recordingId: 'rec-1',
        ...body,
        version: 2,
        path: '/volume1/private',
      });
    }
    if (path.endsWith('/control'))
      return Response.json({
        cameraId: 'livingroom',
        ...JSON.parse(String(init.body)),
        desiredState: 'paused',
        acknowledged: false,
      });
    if (path === '/v1/speakers' && init.method === 'POST')
      return Response.json({
        id: 'speaker-1',
        name: '家人',
        color: '#2563EB',
        version: 1,
        sampleCount: 1,
        createdAt: '2026-10-30T00:00:00Z',
        updatedAt: '2026-10-30T00:00:00Z',
        embedding: [1, 2],
        path: '/private/model',
      });
    if (path.startsWith('/v1/speakers/') && ['POST', 'PATCH'].includes(init.method ?? '')) {
      const body = JSON.parse(String(init.body));
      if (body.expectedVersion !== 1)
        return Response.json({ error: `private ${secret}` }, { status: 409 });
      return Response.json({
        id: 'speaker-1',
        name: '家人',
        color: body.color ?? '#2563EB',
        version: 2,
        sampleCount: body.samples ? 1 + body.samples.length : 1,
        createdAt: '2026-10-30T00:00:00Z',
        updatedAt: '2026-10-30T00:01:00Z',
        actorUserId: body.actorUserId,
        embedding: [1, 2],
        path: '/private/model',
      });
    }
    if (path === '/v1/speakers/speaker-1/samples' && !init.method)
      return Response.json({
        speaker: {
          id: 'speaker-1',
          name: '家人',
          version: 1,
          sampleCount: 1,
          color: '#2563EB',
          embedding: [1],
        },
        items: [
          {
            id: 'sample-1',
            recordingId: 'rec-1',
            startSeconds: 5,
            endSeconds: 15,
            cameraName: '卧室',
            recordedAt: '2026-10-30T00:00:05Z',
            createdAt: '2026-10-30T00:00:00Z',
            embedding: [1],
            path: '/private',
          },
        ],
        token: secret,
      });
    if (path === '/v1/speakers/speaker-1/samples/sample-1' && init.method === 'DELETE') {
      if (JSON.parse(String(init.body)).expectedVersion !== 1)
        return Response.json({ error: secret }, { status: 409 });
      return Response.json({
        id: 'speaker-1',
        name: '家人',
        version: 2,
        sampleCount: 0,
        color: '#2563EB',
        embedding: [1],
      });
    }
    if (path === '/v1/speakers')
      return Response.json({ available: false, items: [], model: { path: '/private/model' } });
    if (path.startsWith('/v1/speakers/') && init.method === 'DELETE')
      return Response.json({ deleted: true, token: secret });
    return Response.json({ error: secret }, { status: 503 });
  });

  beforeAll(async () => {
    db = await createDatabaseAsync({ dialect: 'sqlite', url: ':memory:' });
    await runMigrations(db);
    const repository = new UsersRepository(db);
    user = (await repository.create({
      username: 'voice_disposable_alpha',
      email: 'voice-alpha@example.invalid',
      name: '测试甲',
      role: 'member',
    })) as User;
    other = (await repository.create({
      username: 'voice_disposable_beta',
      email: 'voice-beta@example.invalid',
      name: '测试乙',
      role: 'member',
    })) as User;
    shared = (await repository.create({
      username: 'voice_disposable_shared',
      email: 'voice-shared@example.invalid',
      name: '测试共享账号',
      role: 'member',
    })) as User;
    playbackUser = (await repository.create({
      username: 'voice_disposable_playback',
      email: 'voice-playback@example.invalid',
      name: '播放边界测试',
      role: 'member',
    })) as User;
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    registerVoiceRoutes({
      app: app as unknown as Application,
      db: db as unknown as TenantScopeAwareDatabase,
      config: {
        workerUrl: 'http://192.168.5.200:1985',
        workerToken: secret,
        ownerTenantId: 'default',
        allowedUserIds: [user.user_id, shared.user_id, playbackUser.user_id],
      },
      playbackSessions,
      reviewAccess,
      fetcher: fetcher as typeof fetch,
      authenticateBrowser(req, res, next) {
        const mode = req.headers.authorization?.replace('Bearer ', '');
        if (
          revokedBearer ||
          ![
            'owner',
            'shared',
            'playback',
            'other-user',
            'other-tenant',
            'executor',
            'password',
            'missing-tenant',
          ].includes(mode ?? '')
        ) {
          res.sendStatus(401);
          return;
        }
        (req as Request & { feathers: AuthenticatedParams }).feathers = {
          provider: 'rest',
          user: {
            ...(mode === 'other-user'
              ? other
              : mode === 'shared'
                ? shared
                : mode === 'playback'
                  ? playbackUser
                  : user),
            must_change_password: mode === 'password',
          },
          tenant:
            mode === 'missing-tenant'
              ? undefined
              : { tenant_id: mode === 'other-tenant' ? 'tenant-b' : 'default' },
          authentication:
            mode === 'executor'
              ? { payload: { type: 'executor-session', purpose: 'executor-task' } }
              : undefined,
        } as AuthenticatedParams;
        next();
      },
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No listener');
    base = `http://127.0.0.1:${address.port}/voice/api`;
  }, 30_000);
  beforeEach(() => {
    seen.length = 0;
    fetcher.mockClear();
    playbackSessions.clear();
    playbackNow = Date.now();
    revokedBearer = false;
    reviewAccess.require.mockReset().mockResolvedValue(undefined);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    (db as unknown as { $client: { close(): void } }).$client.close();
  });
  const request = (path: string, init: RequestInit = {}, mode = 'owner') =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${mode}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
    });

  it('allows only the configured owner and strips internal status metadata', async () => {
    const response = await request('/status');
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      enabled: true,
      capabilities: { capture: true, asr: false },
    });
    expect(body).not.toContain(secret);
    expect(body).not.toContain('/volume1');
    expect(body).not.toContain('rtsp:');
    expect(new Headers(seen[0].init.headers).get('authorization')).toBe(`Bearer ${secret}`);
    expect(seen[0].init.redirect).toBe('error');
  });
  it.each(['other-user', 'other-tenant'])(
    'does not reveal or forward any resource to %s',
    async (mode) => {
      expect(await (await request('/status', {}, mode)).json()).toEqual({
        enabled: false,
        reason: 'not_available',
        message: '此账号尚未配置语音档案',
      });
      for (const path of [
        '/recordings',
        '/recordings/rec-1/audio',
        '/export?format=txt',
        '/speakers',
        '/activity',
      ])
        expect((await request(path, {}, mode)).status).toBe(404);
      expect(
        (
          await request(
            '/cameras/livingroom/control',
            { method: 'POST', body: JSON.stringify({ action: 'resume', commandId: 'cmd-1' }) },
            mode
          )
        ).status
      ).toBe(404);
      for (const [path, method] of [
        ['/conversations/audio', 'POST'],
        ['/speakers/speaker-1/samples', 'POST'],
        ['/speakers/speaker-1', 'PATCH'],
      ])
        expect((await request(path, { method, body: '{}' }, mode)).status).toBe(404);
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
  it('grants the second explicitly allowed account access to the same archive', async () => {
    const status = await request('/status', {}, 'shared');
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ enabled: true });
    expect((await request('/recordings', {}, 'shared')).status).toBe(200);
    const change = await request(
      '/cameras/livingroom/control',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'pause', commandId: 'shared-pause' }),
      },
      'shared'
    );
    expect(change.status).toBe(200);
    expect(await change.json()).toMatchObject({ desiredState: 'paused', acknowledged: false });
  });
  it.each(['unknown', 'password', 'missing-tenant', 'executor'])(
    'rejects invalid principal %s before NAS access',
    async (mode) => {
      expect([401, 403]).toContain((await request('/status', {}, mode)).status);
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
  it('encodes search values and drops browser-supplied owner and endpoint overrides', async () => {
    const response = await request(
      '/recordings?q=a%26camera_id%3Devil&tenant_id=other&url=http://evil&camera_id=bedroom'
    );
    expect(response.status).toBe(200);
    const target = new URL(seen[0].url);
    expect(target.searchParams.get('q')).toBe('a&camera_id=evil');
    expect(target.searchParams.get('camera_id')).toBe('bedroom');
    expect(target.searchParams.has('tenant_id')).toBe(false);
    expect(target.hostname).toBe('192.168.5.200');
    expect(await response.text()).not.toContain('/volume1');
  });
  it('streams ranges without leaking NAS headers or sending the browser token', async () => {
    const response = await request('/recordings/rec-1/audio', { headers: { Range: 'bytes=1-3' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 1-3/6');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-nas-path')).toBeNull();
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([2, 3, 4]);
    expect(new Headers(seen[0].init.headers).get('range')).toBe('bytes=1-3');
  });
  const mintPlayback = async (mode = 'owner', headers: Record<string, string> = {}) => {
    const response = await request(
      '/recordings/rec-1/playback-session',
      { method: 'POST', headers },
      mode
    );
    expect(response.status).toBe(200);
    return {
      response,
      cookie: response.headers.get('set-cookie')!.split(';')[0],
      body: await response.json(),
    };
  };

  it('mints only an HttpOnly recording-scoped capability after bearer authentication', async () => {
    const { response, cookie, body } = await mintPlayback('owner', {
      'x-forwarded-proto': 'https',
    });
    expect(body).toEqual({
      url: '/voice/api/recordings/rec-1/stream',
      expiresAt: new Date(playbackNow + VOICE_PLAYBACK_TTL_MS).toISOString(),
    });
    expect(cookie).toMatch(/^disco_voice_playback=[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get('set-cookie')).toContain(
      'Path=/voice/api/recordings/rec-1/stream;'
    );
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).toContain('Secure');
    expect(response.headers.get('set-cookie')).toContain('SameSite=Strict');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=900');
    expect(response.headers.get('set-cookie')).not.toContain('Domain=');
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(body)).not.toContain(cookie.split('=')[1]);
    expect(fetcher).not.toHaveBeenCalled();
    for (const mode of ['unknown', 'other-user', 'other-tenant', 'executor', 'password']) {
      const denied = await request('/recordings/rec-1/playback-session', { method: 'POST' }, mode);
      expect([401, 403, 404]).toContain(denied.status);
      expect(denied.headers.get('set-cookie')).toBeNull();
    }
  });

  it('streams an authenticated range directly without exposing upstream metadata', async () => {
    const { cookie } = await mintPlayback();
    const response = await fetch(`${base}/recordings/rec-1/stream`, {
      headers: { Cookie: cookie, Range: 'bytes=1-3' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 1-3/6');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-nas-path')).toBeNull();
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([2, 3, 4]);
    expect(new Headers(seen[0].init.headers).get('range')).toBe('bytes=1-3');
    expect(new Headers(seen[0].init.headers).get('authorization')).toBe(`Bearer ${secret}`);
  });

  it('forwards HEAD without reading an audio body and retains unsatisfiable range metadata', async () => {
    const { cookie } = await mintPlayback();
    fetcher.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: {
          'content-type': 'audio/flac',
          'content-length': '600000',
          'accept-ranges': 'bytes',
        },
      })
    );
    const head = await fetch(`${base}/recordings/rec-1/stream`, {
      method: 'HEAD',
      headers: { Cookie: cookie },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('600000');
    expect(await head.text()).toBe('');
    expect(fetcher.mock.calls[0][1]?.method).toBe('HEAD');
    fetcher.mockResolvedValueOnce(
      new Response('private diagnostics', {
        status: 416,
        headers: { 'content-range': 'bytes */600000', 'x-nas-path': '/private' },
      })
    );
    const invalid = await fetch(`${base}/recordings/rec-1/stream`, {
      headers: { Cookie: cookie, Range: 'bytes=700000-' },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe('bytes */600000');
    expect(invalid.headers.get('x-nas-path')).toBeNull();
    expect(await invalid.text()).toBe('');
  });

  it('delivers the first bytes before the upstream completes and cancels on browser disconnect', async () => {
    const { cookie } = await mintPlayback();
    let upstreamSignal: AbortSignal | undefined;
    const cancelled = vi.fn();
    fetcher.mockImplementationOnce(async (_input, init = {}) => {
      upstreamSignal = init.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
          cancel: cancelled,
        }),
        { headers: { 'content-type': 'audio/flac', 'content-length': '600000' } }
      );
    });
    const controller = new AbortController();
    try {
      const response = await fetch(`${base}/recordings/rec-1/stream`, {
        headers: { Cookie: cookie },
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      expect([...(await reader.read()).value!]).toEqual([1, 2, 3]);
      expect(cancelled).not.toHaveBeenCalled();
      controller.abort();
      await reader.cancel().catch(() => undefined);
      await vi.waitFor(() => {
        expect(upstreamSignal?.aborted).toBe(true);
        expect(cancelled).toHaveBeenCalled();
      });
    } finally {
      controller.abort();
    }
  });

  it('rejects missing, forged, expired and wrong-recording cookies without NAS access', async () => {
    const { cookie } = await mintPlayback();
    for (const [path, suppliedCookie] of [
      ['/recordings/rec-1/stream', ''],
      ['/recordings/rec-1/stream', `disco_voice_playback=${'x'.repeat(43)}`],
      ['/recordings/rec-2/stream', cookie],
    ]) {
      const response = await fetch(`${base}${path}`, { headers: { Cookie: suppliedCookie } });
      expect(response.status).toBe(401);
    }
    playbackNow += VOICE_PLAYBACK_TTL_MS;
    expect(
      (await fetch(`${base}/recordings/rec-1/stream`, { headers: { Cookie: cookie } })).status
    ).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    const renewed = await mintPlayback();
    expect(renewed.cookie).not.toBe(cookie);
    expect(
      (await fetch(`${base}/recordings/rec-1/stream`, { headers: { Cookie: renewed.cookie } }))
        .status
    ).toBe(206);
  });

  it('never accepts a playback cookie on other APIs or mutation methods', async () => {
    const { cookie } = await mintPlayback();
    for (const [path, method] of [
      ['/status', 'GET'],
      ['/recordings/rec-1/audio', 'GET'],
      ['/recordings/rec-1/playback-session', 'POST'],
      ['/recordings/rec-1/stream', 'POST'],
    ]) {
      const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie } });
      expect(response.status).toBe(401);
    }
    expect(
      (await request('/recordings/rec-1/stream', { headers: { Cookie: cookie } }, 'shared')).status
    ).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rechecks the original bearer and the account database on every playback', async () => {
    const { cookie } = await mintPlayback();
    revokedBearer = true;
    expect(
      (await fetch(`${base}/recordings/rec-1/stream`, { headers: { Cookie: cookie } })).status
    ).toBe(401);
    revokedBearer = false;
    const disposable = await mintPlayback('playback');
    await new UsersRepository(db).delete(playbackUser.user_id);
    expect(
      (await fetch(`${base}/recordings/rec-1/stream`, { headers: { Cookie: disposable.cookie } }))
        .status
    ).toBe(401);
    expect(
      (await request('/recordings/rec-1/playback-session', { method: 'POST' }, 'playback')).status
    ).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('streams a single conversation WAV with only validated IDs and server authorization', async () => {
    const response = await request('/conversations/audio', {
      method: 'POST',
      headers: { Range: 'bytes=1-3' },
      body: JSON.stringify({
        recordingIds: ['rec-1', 'rec-2'],
        path: '/private',
        url: 'https://evil.invalid',
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(response.headers.get('x-nas-path')).toBeNull();
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([82, 73, 70, 70]);
    expect(seen[0].url).toBe('http://192.168.5.200:1985/v1/conversations/audio');
    expect(seen[0].init.method).toBe('POST');
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ recordingIds: ['rec-1', 'rec-2'] });
    expect(new Headers(seen[0].init.headers).get('range')).toBeNull();
    expect(new Headers(seen[0].init.headers).get('authorization')).toBe(`Bearer ${secret}`);
  });
  it.each([undefined, [], ['rec-1', 'rec-1'], ['../private'], [null]])(
    'rejects invalid conversation recording lists before NAS access',
    async (recordingIds) => {
      const response = await request('/conversations/audio', {
        method: 'POST',
        body: JSON.stringify({ recordingIds }),
      });
      expect(response.status).toBe(400);
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
  it('explains per-playback size and concurrency limits without ASR quota wording', async () => {
    const large = await request('/conversations/audio', {
      method: 'POST',
      body: JSON.stringify({ recordingIds: Array(1025).fill('rec-1') }),
    });
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({ error: '这段对话超过单次播放大小限制' });
    expect(fetcher).not.toHaveBeenCalled();
    for (const [status, message] of [
      [413, '这段对话超过单次播放大小限制'],
      [429, '正在准备另一段录音，请稍后再试'],
    ] as const) {
      fetcher.mockResolvedValueOnce(Response.json({ error: secret }, { status }));
      const response = await request('/conversations/audio', {
        method: 'POST',
        body: JSON.stringify({ recordingIds: ['rec-1'] }),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: message });
    }
  });
  it('rejects malformed ranges and traversal before upstream', async () => {
    expect(
      (await request('/recordings/rec-1/audio', { headers: { Range: 'bytes=1-2,5-6' } })).status
    ).toBe(416);
    expect((await request('/recordings/%2e%2e%2fsecret')).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('requires a revision and preserves worker conflict without diagnostics', async () => {
    expect(
      (
        await request('/utterances/utt-1', {
          method: 'PATCH',
          body: JSON.stringify({ text: '改正' }),
        })
      ).status
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    const success = await request('/utterances/utt-1', {
      method: 'PATCH',
      body: JSON.stringify({
        expectedVersion: 1,
        person: '家人',
        text: '改正',
        path: 'evil',
        actorUserId: 'forged-user',
      }),
    });
    expect(await success.json()).toMatchObject({ version: 2, person: '家人', text: '改正' });
    expect(JSON.parse(String(seen[0].init.body))).not.toHaveProperty('path');
    expect(JSON.parse(String(seen[0].init.body)).actorUserId).toBe(user.user_id);
    const conflict = await request('/utterances/utt-1', {
      method: 'PATCH',
      body: JSON.stringify({ expectedVersion: 0, text: '覆盖' }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).not.toContain(secret);
  });
  it('does not invent a stop acknowledgement and declares unavailable voiceprints', async () => {
    const result = await request('/cameras/livingroom/control', {
      method: 'POST',
      body: JSON.stringify({ action: 'pause', commandId: 'cmd-2' }),
    });
    expect(await result.json()).toMatchObject({ acknowledged: false, desiredState: 'paused' });
    expect(await (await request('/speakers')).json()).toMatchObject({
      available: false,
      items: [],
    });
    expect(
      (await request('/speakers', { method: 'POST', body: JSON.stringify({ name: '家人' }) }))
        .status
    ).toBe(400);
  });
  it('removes the obsolete settings endpoint before any NAS call', async () => {
    const result = await request('/settings', { method: 'PATCH', body: '{}' });
    expect(result.status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('validates and forwards the nonempty-transcript filter', async () => {
    expect((await request('/recordings?has_text=true')).status).toBe(200);
    expect(new URL(seen[0].url).searchParams.get('has_text')).toBe('true');
    expect((await request('/recordings?has_text=maybe')).status).toBe(400);
    expect((await request('/recordings?has_text=true&has_text=false')).status).toBe(400);
  });
  it('returns bounded household calendar counts without paths or client owner overrides', async () => {
    const result = await request(
      '/activity?date_from=2026-10-01&date_to=2026-10-30&camera_id=bedroom&owner=evil'
    );
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ items: [{ date: '2026-10-30', count: 2 }] });
    expect(new URL(seen[0].url).searchParams.toString()).toBe(
      'date_from=2026-10-01&date_to=2026-10-30'
    );
    for (const params of [
      'date_from=2026-02-30',
      'date_from=2024-01-01&date_to=2025-01-01',
      'date_from=2026-10-31&date_to=2026-10-30',
      'date_to=2026-10-30&date_to=2026-10-31',
    ])
      expect((await request(`/activity?${params}`)).status).toBe(400);
  });
  it('defaults activity to ninety days and accepts an inclusive leap-year range of 366 days', async () => {
    expect((await request('/activity')).status).toBe(200);
    const params = new URL(seen[0].url).searchParams;
    expect(
      (Date.parse(params.get('date_to')!) - Date.parse(params.get('date_from')!)) / 86400_000
    ).toBe(89);
    expect((await request('/activity?date_from=2024-01-01&date_to=2024-12-31')).status).toBe(200);
  });
  it('registers local speaker samples only with explicit confirmation and a server-owned actor', async () => {
    const payload = {
      name: '家人',
      samples: [{ recordingId: 'rec-1', startSeconds: 0, endSeconds: 10 }],
      confirmedSingleSpeaker: true,
      actorUserId: 'spoofed',
      modelPath: '/unsafe',
    };
    const result = await request('/speakers', { method: 'POST', body: JSON.stringify(payload) });
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({
      id: 'speaker-1',
      name: '家人',
      color: '#2563EB',
      version: 1,
      sampleCount: 1,
      createdAt: '2026-10-30T00:00:00Z',
      updatedAt: '2026-10-30T00:00:00Z',
    });
    const sent = JSON.parse(String(seen[0].init.body));
    expect(sent.actorUserId).toBe(user.user_id);
    expect(sent).not.toHaveProperty('modelPath');
    expect(
      (
        await request('/speakers', {
          method: 'POST',
          body: JSON.stringify({ ...payload, confirmedSingleSpeaker: false }),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await request('/speakers', {
          method: 'POST',
          body: JSON.stringify({
            ...payload,
            samples: [{ recordingId: '../private', startSeconds: 0, endSeconds: 10 }],
          }),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await request('/speakers', {
          method: 'POST',
          body: JSON.stringify({
            ...payload,
            samples: [{ recordingId: 'rec-1', startSeconds: 0, endSeconds: 500 }],
          }),
        })
      ).status
    ).toBe(400);
  });
  it('appends bounded references to the same person using CAS and a server-owned actor', async () => {
    const sample = { recordingId: 'rec-1', startSeconds: 0, endSeconds: 10 };
    const payload = {
      expectedVersion: 1,
      samples: [sample],
      confirmedSingleSpeaker: true,
      actorUserId: 'spoofed',
      embedding: [99],
      name: '不能另建人物',
    };
    const response = await request('/speakers/speaker-1/samples', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 'speaker-1',
      name: '家人',
      color: '#2563EB',
      version: 2,
      sampleCount: 2,
      createdAt: '2026-10-30T00:00:00Z',
      updatedAt: '2026-10-30T00:01:00Z',
    });
    expect(seen[0].url).toContain('/v1/speakers/speaker-1/samples');
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      expectedVersion: 1,
      samples: [sample],
      confirmedSingleSpeaker: true,
      actorUserId: user.user_id,
    });
    for (const invalid of [
      { expectedVersion: true },
      { expectedVersion: '1' },
      { expectedVersion: 0 },
      { expectedVersion: 1.2 },
      { confirmedSingleSpeaker: false },
      { samples: [] },
      { samples: Array(21).fill(sample) },
      { samples: [{ ...sample, startSeconds: -1 }] },
      { samples: [{ ...sample, recordingId: '../outside' }] },
      { samples: [{ ...sample, endSeconds: 31 }] },
      { samples: [null] },
    ]) {
      seen.length = 0;
      expect(
        (
          await request('/speakers/speaker-1/samples', {
            method: 'POST',
            body: JSON.stringify({ ...payload, ...invalid }),
          })
        ).status
      ).toBe(400);
      expect(seen).toHaveLength(0);
    }
    const conflict = await request('/speakers/speaker-1/samples', {
      method: 'POST',
      body: JSON.stringify({ ...payload, expectedVersion: 2 }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).not.toContain(secret);
    const fullBatch = await request('/speakers/speaker-1/samples', {
      method: 'POST',
      body: JSON.stringify({ ...payload, samples: Array(20).fill(sample) }),
    });
    expect(fullBatch.status).toBe(200);
  });
  it('lists only public reference metadata and deletes exactly one sample using CAS and the authenticated actor', async () => {
    const list = await request('/speakers/speaker-1/samples');
    expect(list.status).toBe(200);
    const data = await list.json();
    expect(data.items).toEqual([
      {
        id: 'sample-1',
        recordingId: 'rec-1',
        startSeconds: 5,
        endSeconds: 15,
        cameraName: '卧室',
        recordedAt: '2026-10-30T00:00:05Z',
        createdAt: '2026-10-30T00:00:00Z',
      },
    ]);
    expect(JSON.stringify(data)).not.toMatch(/embedding|private|server-only/);
    seen.length = 0;
    const deleted = await request(
      '/speakers/speaker-1/samples/sample-1?expectedVersion=1&actorUserId=spoofed',
      { method: 'DELETE' }
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ id: 'speaker-1', sampleCount: 0, version: 2 });
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      expectedVersion: 1,
      actorUserId: user.user_id,
    });
    seen.length = 0;
    expect(
      (
        await request('/speakers/speaker-1/samples/sample-1?expectedVersion=0', {
          method: 'DELETE',
        })
      ).status
    ).toBe(400);
    expect(seen).toHaveLength(0);
    expect(
      (
        await request('/speakers/speaker-1/samples/sample-1?expectedVersion=2', {
          method: 'DELETE',
        })
      ).status
    ).toBe(409);
  });
  it('updates only the selected person color using a strict hex value and CAS', async () => {
    const response = await request('/speakers/speaker-1', {
      method: 'PATCH',
      body: JSON.stringify({
        expectedVersion: 1,
        color: '#ABC123',
        actorUserId: 'spoofed',
        samples: [{ path: '/private' }],
        name: '忽略',
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'speaker-1', color: '#ABC123', version: 2 });
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      expectedVersion: 1,
      color: '#ABC123',
      actorUserId: user.user_id,
    });
    for (const color of ['red', '#ABC', '#12345678', 'url(http://bad)', null, 10])
      expect(
        (
          await request('/speakers/speaker-1', {
            method: 'PATCH',
            body: JSON.stringify({ expectedVersion: 1, color }),
          })
        ).status
      ).toBe(400);
    expect(
      (
        await request('/speakers/speaker-1', {
          method: 'PATCH',
          body: JSON.stringify({ expectedVersion: 2, color: '#AABBCC' }),
        })
      ).status
    ).toBe(409);
  });
  it('forwards a manually selected profile ID while rejecting invalid profile identifiers', async () => {
    const response = await request('/utterances/utt-1', {
      method: 'PATCH',
      body: JSON.stringify({ expectedVersion: 1, personId: 'speaker-1', actorUserId: 'forged' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ personId: 'speaker-1' });
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      expectedVersion: 1,
      personId: 'speaker-1',
      actorUserId: user.user_id,
    });
    expect(
      (
        await request('/utterances/utt-1', {
          method: 'PATCH',
          body: JSON.stringify({ expectedVersion: 1, personId: '../private' }),
        })
      ).status
    ).toBe(400);
  });
  it('deletes only the named speaker revision and does not expose worker fields', async () => {
    const result = await request('/speakers/speaker-1?expectedVersion=1', { method: 'DELETE' });
    expect(await result.json()).toEqual({ deleted: true });
    expect(JSON.parse(String(seen[0].init.body))).toEqual({
      expectedVersion: 1,
      actorUserId: user.user_id,
    });
    expect(
      (await request('/speakers/speaker-1?expectedVersion=false', { method: 'DELETE' })).status
    ).toBe(400);
  });
  it('exports directly as an authenticated attachment', async () => {
    const result = await request('/export?format=jsonl&camera_id=bedroom');
    expect(result.headers.get('content-disposition')).toContain('voice-archive.jsonl');
    expect(await result.text()).toContain('语音');
    expect(JSON.parse(String(seen[0].init.body)).filters.camera_id).toBe('bedroom');
  });
  it('blocks original words, audio ranges, playback cookies, merges and reference creation before forwarding any private bytes', async () => {
    reviewAccess.require.mockRejectedValue(new VoiceHttpError(403, '回看需要双方同意'));
    for (const [path, init] of [
      ['/recordings/rec-1', {}],
      ['/recordings/rec-1/audio', { headers: { Range: 'bytes=0-10' } }],
      ['/recordings/rec-1/audio', { method: 'HEAD' }],
      ['/recordings/rec-1/playback-session', { method: 'POST' }],
      [
        '/conversations/audio',
        { method: 'POST', body: JSON.stringify({ recordingIds: ['rec-1'] }) },
      ],
      [
        '/utterances/utt-1',
        { method: 'PATCH', body: JSON.stringify({ expectedVersion: 1, text: '改写' }) },
      ],
      [
        '/speakers',
        {
          method: 'POST',
          body: JSON.stringify({
            name: '甲',
            confirmedSingleSpeaker: true,
            samples: [{ recordingId: 'rec-1', startSeconds: 0, endSeconds: 10 }],
          }),
        },
      ],
    ] as const) {
      const response = await request(path, init);
      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('uses authenticated actors for approval decisions and ignores forged body identities', async () => {
    const response = await request('/review-access/req-1/decision', {
      method: 'POST',
      body: JSON.stringify({
        approved: true,
        actorUserId: shared.user_id,
        requiredUserIds: ['forged'],
      }),
    });
    expect(response.status).toBe(200);
    expect(reviewAccess.decide).toHaveBeenLastCalledWith(
      { tenantId: 'default', userId: user.user_id },
      'req-1',
      true
    );
    expect(
      (
        await request('/review-access/req-1/decision', {
          method: 'POST',
          body: JSON.stringify({ approved: 'yes' }),
        })
      ).status
    ).toBe(400);
  });
  it('rechecks consent on an existing playback cookie so a revoked grant cannot stream another range', async () => {
    const { cookie } = await mintPlayback();
    reviewAccess.require.mockRejectedValue(new VoiceHttpError(403, '回看需要双方同意'));
    seen.length = 0;
    fetcher.mockClear();
    const response = await fetch(`${base}/recordings/rec-1/stream`, {
      headers: { Cookie: cookie, Range: 'bytes=1-3' },
    });
    expect(response.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('voice operator configuration', () => {
  it('publishes only summary evidence positions, never unapproved source words or voice identities', () => {
    const view = summaryView({
      summary: { overview: '摘要', items: [] },
      sources: [
        {
          id: 'utt-1',
          recordingId: 'rec-1',
          absoluteStartAt: '2026-11-01T05:00:00Z',
          text: '私密原文',
          originalText: '未经同意的原文',
          person: '私人标签',
          matchScore: 0.9,
        },
      ],
    } as never);
    expect(view.sources).toEqual([
      { id: 'utt-1', recordingId: 'rec-1', absoluteStartAt: '2026-11-01T05:00:00Z' },
    ]);
    expect(JSON.stringify(view)).not.toContain('原文');
    expect(JSON.stringify(view)).not.toContain('私人标签');
  });
  const env = {
    DISCO_VOICE_WORKER_URL: 'http://192.168.5.200:1985',
    DISCO_VOICE_WORKER_TOKEN: 'a'.repeat(32),
    DISCO_VOICE_OWNER_TENANT_ID: 'default',
    DISCO_VOICE_ALLOWED_USER_IDS: 'user-a,user-b',
  };
  it('requires the full owner capability and keeps invalid config disabled', () => {
    expect(readVoiceConfig(env)).not.toBeNull();
    expect(readVoiceConfig({ ...env, DISCO_VOICE_OWNER_TENANT_ID: '' })).toBeNull();
    expect(readVoiceConfig({ ...env, DISCO_VOICE_ALLOWED_USER_IDS: '' })).toBeNull();
    expect(readVoiceConfig({ ...env, DISCO_VOICE_ALLOWED_USER_IDS: '*' })).toBeNull();
    expect(readVoiceConfig(env)?.allowedUserIds).toEqual(['user-a', 'user-b']);
    expect(readVoiceConfig({ ...env, DISCO_VOICE_WORKER_TOKEN: 'short' })).toBeNull();
    for (const url of [
      'http://example.com:1985',
      'http://192.168.5.200/path',
      'http://user:pass@192.168.5.200',
      'file:///private',
    ])
      expect(readVoiceConfig({ ...env, DISCO_VOICE_WORKER_URL: url })).toBeNull();
  });
  it('never exposes transport errors or follows redirects', async () => {
    const runtime = new VoiceRuntime(
      readVoiceConfig(env),
      vi.fn().mockRejectedValue(new Error('secret in HTTP URL'))
    );
    await expect(runtime.json('/v1/status')).rejects.toMatchObject({
      status: 503,
      message: 'NAS 语音服务暂时不可用',
    });
  });
  it('preserves ambiguous result state without exposing provider diagnostics', () => {
    expect(
      publicRecording({ id: 'rec-unknown', state: 'result_unknown', error: 'signed-url-secret' })
    ).toEqual({
      id: 'rec-unknown',
      state: 'result_unknown',
      error: '处理结果尚未确认，请核查原云任务，暂不可重新提交',
    });
  });
});
