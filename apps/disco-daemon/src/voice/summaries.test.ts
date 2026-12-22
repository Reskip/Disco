import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { publicReviewTopics } from './public-data.js';
import { VoiceRuntime } from './runtime.js';
import { parseVoiceSummary, shanghaiDay, summaryDate, VoiceSummaryService } from './summaries.js';

const source = {
  id: 'utt-1',
  utteranceId: 'utt-1',
  recordingId: 'rec-1',
  version: 1,
  cameraId: 'bedroom',
  cameraName: '卧室',
  person: '未知',
  text: '明天一起买牛奶。',
  absoluteStartAt: '2026-10-29T10:00:00.000Z',
  startSeconds: 1,
  endSeconds: 3,
};
const result = () => ({
  abstract: '谈话简报',
  overview: JSON.stringify({
    overview: '提到了明天买牛奶。',
    items: [{ kind: 'topic', text: '讨论买牛奶。', sourceIds: ['utt-1'] }],
  }),
});

function fixture(items = [source]) {
  const documents = new Map<string, Record<string, unknown>>();
  const snapshots = {
    sources: items,
    todaySources: [] as (typeof source)[],
    failureStatus: 0,
    lostReplyVersions: new Set<number>(),
    tamperAfterLostReply: false,
    coverage: {
      recordings: 1,
      completedRecordings: 1,
      pendingRecordings: 0,
      utterances: items.length,
    },
  };
  const paths: string[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path.startsWith('/v1/summary-source/') && snapshots.failureStatus)
      return Response.json({}, { status: snapshots.failureStatus });
    if (path === '/v1/summary-source/2026-10-30')
      return Response.json({
        sources: snapshots.todaySources,
        coverage: {
          recordings: snapshots.todaySources.length ? 1 : 0,
          completedRecordings: snapshots.todaySources.length ? 1 : 0,
          pendingRecordings: 0,
          utterances: snapshots.todaySources.length,
        },
      });
    if (path.startsWith('/v1/summary-source/')) return Response.json(snapshots);
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      const previous = documents.get(path);
      if (body.expectedVersion !== (previous?.version ?? 0))
        return Response.json({}, { status: 409 });
      const value = {
        ...body.document,
        version: body.expectedVersion + 1,
        updatedAt: '2026-10-30T02:00:00Z',
      };
      documents.set(path, value);
      if (snapshots.lostReplyVersions.has(value.version)) {
        if (snapshots.tamperAfterLostReply) value.sources = [{ ...source, text: '另一写入的内容' }];
        return new Response('{', { status: 200 });
      }
      return Response.json(value);
    }
    return documents.has(path)
      ? Response.json(documents.get(path))
      : Response.json({}, { status: 404 });
  });
  const runtime = new VoiceRuntime(
    {
      workerUrl: 'http://192.168.5.200:1985',
      workerToken: 'protected-test-key',
      ownerTenantId: 'default',
      allowedUserIds: ['owner'],
    },
    fetcher as typeof fetch
  );
  let now = new Date('2026-10-30T02:00:00Z');
  const model = { generate: vi.fn(async () => result()), stop: vi.fn(async () => undefined) };
  const authorized = vi.fn(async () => undefined);
  const service = new VoiceSummaryService(runtime, model, authorized, () => now);
  return {
    service,
    model,
    authorized,
    snapshots,
    documents,
    paths,
    runtime,
    setNow(value: string) {
      now = new Date(value);
    },
  };
}

describe('daily camera summaries', () => {
  it('keeps a completed model result when freshness refresh fails and later verifies it without another model call', async () => {
    const f = fixture();
    f.model.generate.mockImplementationOnce(async () => {
      f.snapshots.failureStatus = 503;
      return result();
    });
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(await f.service.get('2026-10-29')).toMatchObject({
      status: 'stale',
      error: null,
      summary: { overview: '提到了明天买牛奶。' },
    });
    const generatedAt = f.documents.get('/v1/summaries/2026-10-29')?.generatedAt;
    f.snapshots.failureStatus = 0;
    f.setNow('2026-10-30T02:16:00Z');
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect((await f.service.get('2026-10-29')).status).toBe('ready');
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    expect(f.documents.get('/v1/summaries/2026-10-29')?.generatedAt).toBe(generatedAt);
  });
  it.each([1, 2, 3])(
    'recovers a committed CAS write whose reply was lost at version %i without resending it',
    async (version) => {
      const f = fixture();
      f.snapshots.lostReplyVersions.add(version);
      await f.service.request('2026-10-29');
      await f.service.idle();
      expect((await f.service.get('2026-10-29')).status).toBe('ready');
      expect(f.model.generate).toHaveBeenCalledTimes(1);
      expect(f.documents.get('/v1/summaries/2026-10-29')?.version).toBe(3);
    }
  );
  it('continues the next batch after its queued write commits but its reply is truncated', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.snapshots.lostReplyVersions.add(3);
    f.model.generate.mockResolvedValueOnce({
      pending: true,
      progress: { phase: 'queued', stage: 'map', completed: 1, total: 2 },
    } as never);
    try {
      await f.service.request('2026-10-29');
      await f.service.idle();
      expect(f.documents.get('/v1/summaries/2026-10-29')?.status).toBe('queued');
      await vi.advanceTimersByTimeAsync(1000);
      await f.service.idle();
      expect((await f.service.get('2026-10-29')).status).toBe('ready');
      expect(f.model.generate).toHaveBeenCalledTimes(2);
      expect(f.documents.get('/v1/summaries/2026-10-29')?.version).toBe(5);
    } finally {
      await f.service.stop();
      vi.useRealTimers();
    }
  });
  it('rejects a lost write acknowledgement when read-back sources differ from the full intended document', async () => {
    const f = fixture();
    f.snapshots.lostReplyVersions.add(1);
    f.snapshots.tamperAfterLostReply = true;
    await expect(f.service.request('2026-10-29')).rejects.toMatchObject({ status: 502 });
    expect(f.model.generate).not.toHaveBeenCalled();
    expect(f.documents.get('/v1/summaries/2026-10-29')?.version).toBe(1);
  });
  it('summarizes more than ten thousand sources and 8MiB without truncation', async () => {
    const items = Array.from({ length: 10001 }, (_, index) => ({
      ...source,
      id: `utt-${index + 1}`,
      utteranceId: `utt-${index + 1}`,
      text: '需要保留的完整测试句子。'.repeat(24),
    }));
    expect(Buffer.byteLength(JSON.stringify(items))).toBeGreaterThan(8 * 1024 * 1024);
    const f = fixture(items);
    expect((await f.service.get('2026-10-29')).sources).toHaveLength(10001);
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect((await f.service.get('2026-10-29')).status).toBe('ready');
    expect(f.model.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ sources: items })
    );
  });
  it('keeps every valid review topic for the daily summary beyond the ordinary detail limit', async () => {
    const topics = Array.from({ length: 1005 }, (_, index) => ({
      text: `合成话题 ${index}`,
      sourceIds: ['utt-1'],
    }));
    const f = fixture();
    Object.assign(f.snapshots, { reviewTopics: topics });
    expect(publicReviewTopics(topics)).toHaveLength(1000);
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect((await f.service.get('2026-10-29')).status).toBe('ready');
    expect(f.model.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ reviewTopics: topics })
    );
    expect(f.documents.get('/v1/summaries/2026-10-29')?.reviewTopics).toEqual(topics);
  });
  it('keeps the validated timeline readable when the latest source snapshot fails', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const ready = await f.service.get('2026-10-29');
    f.snapshots.failureStatus = 400;
    expect(await f.service.get('2026-10-29')).toMatchObject({
      status: 'stale',
      summary: ready.summary,
      sources: ready.sources,
      error: null,
    });
    await expect(f.service.request('2026-10-29')).rejects.toThrow();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    const empty = fixture();
    empty.snapshots.failureStatus = 503;
    await expect(empty.service.get('2026-10-29')).rejects.toThrow();
  });
  it('resumes an expired job with its original snapshot and continuation budget', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const key = '/v1/summaries/2026-10-29';
    f.documents.set(key, {
      ...f.documents.get(key),
      status: 'running',
      leaseUntil: 0,
      batchCount: 7,
      lastProgress: '["map",0,10,40]',
      jobToken: 'original-job',
    });
    f.snapshots.sources = [{ ...source, version: 2, text: '新追加内容等待下一轮。' }];
    expect(await f.service.resume('2026-10-29')).toBe(true);
    await f.service.idle();
    const resumed = f.documents.get(key)!;
    expect(resumed).toMatchObject({
      batchCount: 8,
      jobToken: 'original-job',
      sources: [source],
      status: 'stale',
    });
    expect(f.model.generate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ sources: [source] })
    );
    expect(await f.service.resume('2026-10-29')).toBe(false);
  });
  it('preserves the previous timeline and original citations during a failed regeneration', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const ready = await f.service.get('2026-10-29');
    f.snapshots.sources = [{ ...source, version: 2, text: '更新后的原话。' }];
    f.model.generate.mockRejectedValueOnce(new Error('synthetic unavailable model'));
    const queued = await f.service.request('2026-10-29');
    expect(queued.summary).toEqual(ready.summary);
    expect(queued.sources[0].version).toBe(1);
    await f.service.idle();
    expect(await f.service.get('2026-10-29')).toMatchObject({
      status: 'stale',
      summary: ready.summary,
      sources: ready.sources,
      error: null,
    });
    expect(f.documents.get('/v1/summaries/2026-10-29')?.status).toBe('failed');
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect((await f.service.get('2026-10-29')).sources[0].version).toBe(2);
  });
  it('uses accepted review text and topics while keeping manual text authoritative', async () => {
    const revised = {
      ...source,
      displayText: '明天一起买牛奶！',
      textSource: 'review',
      review: { uncertain: false, mediaLikely: null },
    };
    const f = fixture([revised]);
    Object.assign(f.snapshots, {
      reviewTopics: [{ text: '讨论采购牛奶。', sourceIds: ['utt-1'] }],
    });
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        sources: [
          expect.objectContaining({
            text: revised.displayText,
            review: { uncertain: false, mediaLikely: null },
          }),
        ],
        reviewTopics: [{ text: '讨论采购牛奶。', sourceIds: ['utt-1'] }],
      })
    );
    const manual = fixture([{ ...revised, textSource: 'manual' }]);
    await manual.service.request('2026-10-29');
    await manual.service.idle();
    expect(manual.model.generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ sources: [expect.objectContaining({ text: source.text })] })
    );
  });
  it('uses Shanghai days independently of host timezone and rejects normalized invalid dates', () => {
    expect(shanghaiDay(new Date('2026-10-29T16:00:00Z'))).toBe('2026-10-30');
    expect(() => summaryDate('2026-02-30', new Date('2026-10-30'))).toThrow('总结日期无效');
    expect(() => summaryDate('2026-10-31', new Date('2026-10-30'))).toThrow();
  });
  it('rejects invented source citations and ignores internal model fields', () => {
    expect(() =>
      parseVoiceSummary(
        { overview: '示例', items: [{ kind: 'topic', text: '示例', sourceIds: ['invented'] }] },
        [source]
      )
    ).toThrow('来源引用');
    expect(
      parseVoiceSummary(
        {
          overview: '示例',
          token: 'private',
          items: [{ kind: 'topic', text: '示例', sourceIds: ['utt-1'], debug: 'secret' }],
        },
        [source]
      )
    ).toEqual({
      overview: '示例',
      items: [
        {
          kind: 'topic',
          text: '示例',
          sourceIds: ['utt-1'],
          startAt: '2026-10-29T10:00:00.000Z',
          endAt: '2026-10-29T10:00:02.000Z',
        },
      ],
    });
  });
  it('does not invoke a model without actual transcript text', async () => {
    const f = fixture([]);
    expect((await f.service.request('2026-10-29')).status).toBe('empty');
    await f.service.idle();
    expect(f.model.generate).not.toHaveBeenCalled();
  });
  it('caches a no-value result as ready without repeatedly calling the model for unchanged input', async () => {
    const f = fixture();
    f.model.generate.mockResolvedValue({
      abstract: '',
      overview: JSON.stringify({ overview: '', items: [] }),
    });
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(await f.service.get('2026-10-29')).toMatchObject({
      status: 'ready',
      summary: { overview: '', items: [] },
      error: null,
    });
    expect((await f.service.request('2026-10-29')).status).toBe('ready');
    f.setNow('2026-10-30T02:15:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
  });
  it('accepts empty output while rejecting nonempty items without an overview or more than eight themes', () => {
    expect(parseVoiceSummary({ overview: '无需占位', items: [] }, [source])).toEqual({
      overview: '',
      items: [],
    });
    const item = { kind: 'topic', text: '有用事实', sourceIds: ['utt-1'] };
    expect(() => parseVoiceSummary({ overview: ' ', items: [item] }, [source])).toThrow('格式');
    expect(() =>
      parseVoiceSummary({ overview: '过多主题', items: Array(9).fill(item) }, [source])
    ).toThrow('格式');
  });
  it('stores the summary on NAS, returns real replay sources and reuses unchanged input', async () => {
    const f = fixture();
    expect((await f.service.request('2026-10-29')).status).toBe('queued');
    await f.service.idle();
    const ready = await f.service.get('2026-10-29');
    expect(ready.status).toBe('ready');
    expect(ready.sources[0]).toEqual(source);
    expect(ready.summary?.items[0].sourceIds).toEqual(['utt-1']);
    expect(JSON.stringify(ready)).not.toMatch(/jobToken|leaseUntil|protected-test-key/);
    expect((await f.service.request('2026-10-29')).status).toBe('ready');
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    expect(f.documents.get('/v1/summaries/2026-10-29')?.provider).toBe('codex');
  });
  it('allowlists coverage counters instead of exposing future worker metadata', async () => {
    const f = fixture();
    Object.assign(f.snapshots.coverage, {
      workerToken: 'private-coverage-token',
      path: '/private',
    });
    await f.service.request('2026-10-29');
    await f.service.idle();
    const ready = await f.service.get('2026-10-29');
    expect(ready.coverage).toEqual({
      recordings: 1,
      completedRecordings: 1,
      pendingRecordings: 0,
      utterances: 1,
    });
    expect(JSON.stringify(ready)).not.toMatch(/private-coverage-token|\/private/);
  });
  it('coalesces simultaneous shared-account requests through NAS CAS', async () => {
    const f = fixture();
    await Promise.all([f.service.request('2026-10-29'), f.service.request('2026-10-29')]);
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
  });
  it('marks a prior summary stale after a human correction and regenerates using the revision', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    f.snapshots.sources = [{ ...source, text: '明天买面包。', person: '甲', version: 2 }];
    expect((await f.service.get('2026-10-29')).status).toBe('stale');
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(2);
    expect((await f.service.get('2026-10-29')).sources[0].version).toBe(2);
  });
  it('does not claim a job with an unexpired lease from another daemon', async () => {
    const f = fixture();
    f.documents.set('/v1/summaries/2026-10-29', {
      date: '2026-10-29',
      cameraId: null,
      version: 3,
      status: 'running',
      leaseUntil: Date.parse('2026-10-30T02:05:00Z'),
      sources: [source],
      inputFingerprint: createHash('sha256')
        .update(JSON.stringify([source]))
        .digest('hex'),
      summary: null,
      coverage: f.snapshots.coverage,
    });
    expect((await f.service.request('2026-10-29')).status).toBe('running');
    expect(f.model.generate).not.toHaveBeenCalled();
    f.setNow('2026-10-30T02:11:00Z');
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
  });
  it.each(['running', 'queued'])(
    'recovers an interrupted %s job when its lease expires without waiting an additional update cycle',
    async (status) => {
      const f = fixture();
      f.documents.set('/v1/summaries/2026-10-29', {
        date: '2026-10-29',
        cameraId: null,
        version: 3,
        status,
        leaseUntil: Date.parse('2026-10-30T02:05:00Z'),
        sources: [source],
        inputFingerprint: createHash('sha256')
          .update(JSON.stringify([source]))
          .digest('hex'),
        summary: null,
        summaryFormatVersion: 3,
        coverage: f.snapshots.coverage,
      });
      await f.service.tick();
      await f.service.idle();
      expect(f.model.generate).not.toHaveBeenCalled();
      f.setNow('2026-10-30T02:04:59Z');
      await f.service.tick();
      await f.service.idle();
      expect(f.model.generate).not.toHaveBeenCalled();
      f.setNow('2026-10-30T02:05:00Z');
      await f.service.tick();
      await f.service.idle();
      expect(f.model.generate).toHaveBeenCalledTimes(1);
      expect((await f.service.get('2026-10-29')).status).toBe('ready');
    }
  );
  it('keeps failure details and model responses out of the browser', async () => {
    const f = fixture();
    f.model.generate.mockRejectedValueOnce(
      new Error('secret=/volume1/private TENCENT_SECRET_KEY=hidden')
    );
    await f.service.request('2026-10-29');
    await f.service.idle();
    const value = await f.service.get('2026-10-29');
    expect(value.status).toBe('failed');
    expect(value.error).toBe('总结未生成，请检查摘要服务后重试');
    expect(JSON.stringify(value)).not.toMatch(/secret|private|TENCENT/);
  });
  it('auto-generates yesterday only at or after Shanghai 00:10 and catches up on startup', async () => {
    const f = fixture();
    f.setNow('2026-10-29T16:09:59Z');
    await f.service.tick();
    expect(f.model.generate).not.toHaveBeenCalled();
    f.setNow('2026-10-29T16:10:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.paths).toContain('/v1/summary-source/2026-10-29');
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
  });
  it('fails before model transmission when the configured owner loses write access', async () => {
    const f = fixture();
    f.authorized.mockRejectedValue(new Error('revoked'));
    await expect(f.service.request('2026-10-29')).rejects.toThrow('revoked');
    expect(f.model.generate).not.toHaveBeenCalled();
    expect(f.documents.size).toBe(0);
  });
  it('rejects cross-day or cross-camera sources instead of leaking them into the summary', async () => {
    const f = fixture();
    f.snapshots.sources = [{ ...source, absoluteStartAt: '2026-10-28T10:00:00Z' }];
    await expect(f.service.request('2026-10-29')).rejects.toThrow('来源范围');
    f.snapshots.sources = [source];
    await expect(f.service.request('2026-10-29', 'livingroom')).rejects.toThrow('来源范围');
    expect(f.model.generate).not.toHaveBeenCalled();
  });
  it('caps persisted automatic retries at three per unchanged daily input while keeping explicit retry available', async () => {
    const f = fixture();
    f.model.generate.mockRejectedValue(new Error('synthetic fixed configuration failure'));
    for (const time of ['02:00', '02:31', '03:02', '03:33']) {
      f.setNow(`2026-10-30T${time}:00Z`);
      await f.service.tick();
      await f.service.idle();
    }
    expect(f.model.generate).toHaveBeenCalledTimes(3);
    expect((await f.service.get('2026-10-29')).message).toContain('本轮自动整理已暂停');
    await f.service.request('2026-10-29');
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(4);
  });
  it('stops a pending job that repeatedly reports no progress', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.model.generate.mockResolvedValue({
      pending: true,
      progress: { phase: 'queued', stage: 'map', completed: 0, total: 10 },
    } as never);
    try {
      await f.service.request('2026-10-29');
      await f.service.idle();
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        await f.service.idle();
      }
      expect((await f.service.get('2026-10-29')).status).toBe('failed');
      expect(f.model.generate).toHaveBeenCalledTimes(4);
      f.setNow('2026-10-30T04:00:00Z');
      await f.service.tick();
      await f.service.idle();
      expect(f.model.generate).toHaveBeenCalledTimes(4);
    } finally {
      await f.service.stop();
      vi.useRealTimers();
    }
  });
  it('resumes beyond 1200 completed batches and finishes while progress continues', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      await f.service.request('2026-10-29');
      await f.service.idle();
      const key = '/v1/summaries/2026-10-29';
      f.documents.set(key, {
        ...f.documents.get(key),
        status: 'running',
        leaseUntil: 0,
        batchCount: 1200,
        lastProgress: '["map",0,2398,2400]',
      });
      f.model.generate.mockClear();
      f.model.generate.mockResolvedValueOnce({
        pending: true,
        progress: { phase: 'queued', stage: 'map', completed: 2400, total: 2400 },
      } as never);
      expect(await f.service.resume('2026-10-29')).toBe(true);
      await f.service.idle();
      await vi.advanceTimersByTimeAsync(1000);
      await f.service.idle();
      expect((await f.service.get('2026-10-29')).status).toBe('ready');
      expect(f.model.generate).toHaveBeenCalledTimes(2);
      expect(f.documents.get(key)?.batchCount).toBe(1202);
    } finally {
      await f.service.stop();
      vi.useRealTimers();
    }
  });
  it('rejects a corrupt stored scope or checksum while retaining a valid stale revision', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const key = '/v1/summaries/2026-10-29';
    const stored = f.documents.get(key)!;
    f.documents.set(key, {
      ...stored,
      sources: [{ ...source, absoluteStartAt: '2026-10-28T10:00:00Z' }],
    });
    await expect(f.service.get('2026-10-29')).rejects.toThrow('来源范围');
    f.documents.set(key, { ...stored, inputFingerprint: 'corrupt' });
    await expect(f.service.get('2026-10-29')).rejects.toThrow('来源校验');
    f.documents.set(key, stored);
    f.snapshots.sources = [{ ...source, version: 2 }];
    expect((await f.service.get('2026-10-29')).status).toBe('stale');
  });
  it('automatically maintains today every fifteen minutes without any generate request', async () => {
    const f = fixture([]);
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).not.toHaveBeenCalled();
    f.snapshots.todaySources = [{ ...source, absoluteStartAt: '2026-10-30T01:00:00Z' }];
    f.setNow('2026-10-30T02:05:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).not.toHaveBeenCalled();
    f.setNow('2026-10-30T02:15:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    expect((await f.service.get('2026-10-30')).status).toBe('ready');
    f.setNow('2026-10-30T02:30:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    f.snapshots.todaySources = [{ ...f.snapshots.todaySources[0], version: 2, text: '补充谈话' }];
    f.setNow('2026-10-30T02:45:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(2);
  });
  it('orders timeline items and derives their times only from cited recording timestamps', () => {
    const later = {
      ...source,
      id: 'later',
      utteranceId: 'later',
      absoluteStartAt: '2026-10-29T11:00:00Z',
    };
    const summary = parseVoiceSummary(
      {
        overview: '时间线',
        items: [
          { kind: 'topic', text: '后发生', sourceIds: ['later'], startAt: '2099-01-01T00:00:00Z' },
          { kind: 'topic', text: '先发生', sourceIds: ['utt-1'] },
        ],
      },
      [source, later]
    );
    expect(summary.items.map((item) => item.text)).toEqual(['先发生', '后发生']);
    expect(summary.items[1].startAt).toBe('2026-10-29T11:00:00.000Z');
    expect(() =>
      parseVoiceSummary(
        {
          overview: '采购',
          items: [{ kind: 'topic', text: '合并采购话题', sourceIds: ['later', 'utt-1'] }],
        },
        [source, later]
      )
    ).toThrow('不连续');
    const nearby = { ...later, absoluteStartAt: '2026-10-29T10:00:30Z' };
    expect(
      parseVoiceSummary(
        {
          overview: '采购',
          items: [{ kind: 'topic', text: '同一段采购', sourceIds: ['later', 'utt-1'] }],
        },
        [source, nearby]
      ).items[0]
    ).toMatchObject({ startAt: '2026-10-29T10:00:00.000Z', endAt: '2026-10-29T10:00:32.000Z' });
  });
  it('allows a changed input to start a new automatic attempt even during an older input backoff', async () => {
    const f = fixture();
    f.model.generate.mockRejectedValue(new Error('synthetic temporary failure'));
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(1);
    f.snapshots.sources = [{ ...source, text: '新转写到来', version: 2 }];
    f.setNow('2026-10-30T02:15:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(2);
    expect(f.documents.get('/v1/summaries/2026-10-29')?.automaticAttempts).toBe(1);
  });
  it('automatically replaces the old format once without changing source metadata or input fingerprint', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const key = '/v1/summaries/2026-10-29';
    const previous = f.documents.get(key)!;
    const fingerprint = previous.inputFingerprint;
    const originalSources = JSON.stringify(previous.sources);
    f.documents.set(key, {
      ...previous,
      summaryFormatVersion: 3,
      automaticAttempts: 3,
      summary: {
        overview: '旧时间线',
        items: Array(12).fill({ kind: 'topic', text: '旧项目', sourceIds: ['utt-1'] }),
      },
    });
    expect((await f.service.get('2026-10-29')).status).toBe('stale');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(2);
    expect(f.documents.get(key)?.summaryFormatVersion).toBe(9);
    expect(f.documents.get(key)?.inputFingerprint).toBe(fingerprint);
    expect(JSON.stringify(f.documents.get(key)?.sources)).toBe(originalSources);
    f.setNow('2026-10-30T02:16:00Z');
    await f.service.tick();
    await f.service.idle();
    expect(f.model.generate).toHaveBeenCalledTimes(2);
  });
  it('keeps a larger legacy timeline readable while its migration is queued or fails', async () => {
    const f = fixture();
    await f.service.request('2026-10-29');
    await f.service.idle();
    const key = '/v1/summaries/2026-10-29';
    f.documents.set(key, {
      ...f.documents.get(key),
      summaryFormatVersion: 3,
      summary: {
        overview: '旧时间线',
        items: Array(12).fill({ kind: 'topic', text: '旧项目', sourceIds: ['utt-1'] }),
      },
    });
    f.model.generate.mockRejectedValueOnce(new Error('synthetic migration failure'));
    const queued = await f.service.request('2026-10-29');
    expect(queued.summary?.items).toHaveLength(12);
    await f.service.idle();
    const retained = await f.service.get('2026-10-29');
    expect(retained.status).toBe('stale');
    expect(retained.summary?.items).toHaveLength(12);
    expect(retained.error).toBeNull();
  });
});
