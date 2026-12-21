import { describe, expect, it } from 'vitest';
import { VoiceRuntime } from './runtime.js';

function runtime(bytes: number) {
  return new VoiceRuntime(
    {
      workerUrl: 'http://127.0.0.1:1985',
      workerToken: 'fixture-token',
      ownerTenantId: 'default',
      allowedUserIds: ['owner'],
    },
    async () => Response.json({ content: 'x'.repeat(bytes) })
  );
}

describe('daily summary transport without aggregate quotas', () => {
  it('allows a full-day snapshot over 4MiB only on daily summary endpoints', async () => {
    const worker = runtime(5 * 1024 * 1024);
    await expect(worker.json('/v1/summary-source/2026-10-30')).resolves.toBeDefined();
    await expect(worker.json('/v1/summaries/2026-10-30?camera_id=bedroom')).resolves.toBeDefined();
    await expect(worker.json('/v1/recordings')).rejects.toThrow();
    await expect(worker.json('/v1/summaries/2026-10-30/other')).rejects.toThrow();
    await expect(worker.json('/v1/summaries/2026-10-30', { method: 'POST' })).rejects.toThrow();
    await expect(worker.json('/v1/summary-source/2026-10-30', { method: 'PUT' })).rejects.toThrow();
  });
  it('reads and writes full-day metadata larger than the former 16MiB ceiling', async () => {
    const bytes = 17 * 1024 * 1024;
    const worker = runtime(bytes);
    for (const [path, init] of [
      ['/v1/summary-source/2026-10-30', {}],
      ['/v1/summaries/2026-10-30', {}],
      ['/v1/summaries/2026-10-30?camera_id=bedroom', { method: 'PUT', body: '{}' }],
    ] as const) {
      const response = (await worker.json(path, init)) as { content: string };
      expect(response.content).toHaveLength(bytes);
    }
  });
  it('reports an HTTP conflict even if cancelling its response body never settles', async () => {
    const worker = new VoiceRuntime(
      runtime(0).config,
      async () =>
        new Response(new ReadableStream({ cancel: () => new Promise<void>(() => undefined) }), {
          status: 409,
        })
    );
    await expect(worker.json('/v1/summaries/2026-10-30')).rejects.toMatchObject({ status: 409 });
  });
});

describe('speaker reference rejection reasons', () => {
  it.each([
    ['sample_multiple_speakers', '多个说话人'],
    ['sample_speech_too_short', '有效人声不足 3 秒'],
    ['sample_range_invalid', '5–30 秒'],
    ['reference_limit', '20 段'],
  ])('translates %s without reading or exposing worker diagnostics', async (code, expected) => {
    const worker = new VoiceRuntime(
      runtime(0).config,
      async () =>
        new Response(new ReadableStream({ cancel: () => new Promise<void>(() => undefined) }), {
          status: 422,
          headers: { 'X-Disco-Voice-Error': code },
        })
    );
    await expect(
      worker.json('/v1/speakers/person-1/samples', { method: 'POST', body: '{}' })
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining(expected) });
    await expect(worker.json('/v1/speakers', { method: 'POST', body: '{}' })).rejects.toMatchObject(
      { status: 422, message: expect.stringContaining(expected) }
    );
  });

  it.each([
    ['/v1/speakers/person-1/samples', 'GET', 422, 'sample_speech_too_short'],
    ['/v1/recordings', 'POST', 422, 'sample_speech_too_short'],
    ['/v1/speakers/person-1/samples', 'POST', 400, 'sample_speech_too_short'],
    ['/v1/speakers/person-1/samples', 'POST', 422, 'untrusted /private/path'],
    ['/v1/speakers/person-1/samples', 'POST', 422, 'toString'],
  ])('ignores unsupported reason headers on %s %s %s', async (path, method, status, code) => {
    const worker = new VoiceRuntime(runtime(0).config, async () =>
      Response.json(
        { error: 'untrusted /private/path and credentials' },
        {
          status,
          headers: { 'X-Disco-Voice-Error': code },
        }
      )
    );
    await expect(worker.json(path, { method })).rejects.toMatchObject({
      status,
      message: status === 400 ? '语音档案请求参数无效' : '当前功能尚未配置，或记录不满足处理条件',
    });
  });
});
