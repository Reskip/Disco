import { describe, expect, it, vi } from 'vitest';
import { parseConversationReview, parseReviewJob, VoiceReviewService } from './reviews.js';
import { VoiceRuntime } from './runtime.js';

const source = {
  id: 'u1',
  utteranceId: 'u1',
  recordingId: 'r1',
  version: 1,
  text: '明天买 2 瓶牛奶。',
  originalText: '明天买 2 瓶牛奶。',
  textManual: false,
  person: '未知',
  personId: null,
  speakerLocalId: null,
  identitySource: 'unknown' as const,
  matchScore: null,
  absoluteStartAt: '2026-10-30T08:00:00Z',
  startSeconds: 0,
  endSeconds: 2,
  rmsDbfs: null,
  speechRatio: null,
  acousticScope: 'recording' as const,
  rmsKind: 'max_speech_segment_rms_dbfs' as const,
  matchScoreKind: 'cosine_similarity' as const,
};
const job = {
  id: 'review-one',
  date: '2026-10-30',
  inputFingerprint: 'a'.repeat(64),
  sources: [source],
};
const result = () => ({
  utterances: [{ sourceId: 'u1', correctedText: source.text, uncertain: false, mediaLikely: null }],
  topics: [{ text: '讨论明天买牛奶。', sourceIds: ['u1'] }],
});
function fixture() {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, body });
    if (path === '/v1/reviews/pending') return Response.json({ items: [job] });
    if (path.endsWith('/claim')) return Response.json({ ...job, jobToken: body.jobToken });
    return Response.json({ ok: true });
  });
  const model = { generate: vi.fn(async () => result()), stop: vi.fn(async () => undefined) };
  const authorize = vi.fn(async () => undefined);
  const runtime = new VoiceRuntime(
    {
      workerUrl: 'http://127.0.0.1:1985',
      workerToken: 'synthetic-protected-token',
      ownerTenantId: 'home',
      allowedUserIds: ['owner'],
    },
    fetcher as typeof fetch
  );
  return {
    requests,
    fetcher,
    model,
    authorize,
    service: new VoiceReviewService(runtime, model, authorize),
  };
}
describe('conversation reviews', () => {
  it('projects text and numeric evidence only and accepts unknown acoustic measurements', () => {
    const projected = parseReviewJob({
      ...job,
      audio: 'private bytes',
      sources: [{ ...source, embedding: [1, 2], privatePath: 'secret' }],
    });
    expect(projected).toEqual(job);
    expect(JSON.stringify(projected)).not.toMatch(/private|embedding|audio/);
    expect(() => parseReviewJob({ ...job, sources: [{ ...source, speechRatio: 2 }] })).toThrow();
    expect(() =>
      parseReviewJob({ ...job, sources: [{ ...source, text: '字'.repeat(20000) }] })
    ).toThrow();
  });
  it('rejects changed human text, changed numbers, missing sentences and invented citations', () => {
    const changed = result();
    changed.utterances[0].correctedText = '明天买 3 瓶牛奶。';
    expect(() => parseConversationReview(changed, [source])).toThrow();
    changed.utterances[0].correctedText = '花了二千元。';
    expect(() => parseConversationReview(changed, [{ ...source, text: '花了二十元。' }])).toThrow();
    const manual = { ...source, textManual: true };
    const punct = result();
    punct.utterances[0].correctedText = `${source.text}！`;
    expect(() => parseConversationReview(punct, [manual])).toThrow();
    expect(() => parseConversationReview({ ...result(), utterances: [] }, [source])).toThrow();
    expect(() =>
      parseConversationReview({ ...result(), topics: [{ text: '猜测', sourceIds: ['unknown'] }] }, [
        source,
      ])
    ).toThrow();
  });
  it('strips model identity assertions and retains media only as auxiliary flags', () => {
    const raw = result();
    Object.assign(raw.utterances[0], {
      personId: 'invented',
      person: 'fake',
      matchScore: 1,
      mediaLikely: true,
      uncertain: true,
    });
    expect(parseConversationReview(raw, [source]).utterances[0]).toEqual({
      sourceId: 'u1',
      correctedText: source.text,
      uncertain: true,
      mediaLikely: true,
    });
  });
  it('claims once, sends a bounded batch and completes using the same fingerprint and token', async () => {
    const f = fixture();
    await f.service.tick();
    expect(f.authorize).toHaveBeenCalledTimes(2);
    expect(f.model.generate).toHaveBeenCalledWith({ tenantId: 'home', userId: 'owner' }, job);
    const claim = f.requests.find((r) => r.path.endsWith('/claim'))!;
    expect(claim.body).toMatchObject({ inputFingerprint: job.inputFingerprint, leaseSeconds: 360 });
    expect(f.requests.find((r) => r.path.endsWith('/complete'))?.body).toEqual({
      inputFingerprint: job.inputFingerprint,
      jobToken: claim.body.jobToken,
      result: result(),
    });
  });
  it('never calls the model if the claim fingerprint is stale', async () => {
    const f = fixture();
    f.fetcher.mockImplementation(async (url) =>
      new URL(String(url)).pathname.endsWith('/pending')
        ? Response.json({ items: [job] })
        : Response.json({}, { status: 409 })
    );
    await f.service.tick();
    expect(f.model.generate).not.toHaveBeenCalled();
  });
  it('claims invalid source snapshots and fails them so they cannot poison the queue head', async () => {
    const f = fixture();
    const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (url, init = {}) => {
      const response = await original(url, init);
      if (new URL(String(url)).pathname.endsWith('/claim')) {
        const body = await response.json();
        return Response.json({ ...body, sources: [{ ...source, text: '字'.repeat(20000) }] });
      }
      return response;
    });
    await f.service.tick();
    expect(f.model.generate).not.toHaveBeenCalled();
    expect(f.requests.filter((r) => r.path.endsWith('/fail'))).toHaveLength(1);
  });
  it('single flight prevents overlapping ticks and failures go to the durable worker backoff once', async () => {
    const f = fixture();
    let fail!: () => void;
    f.model.generate.mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error('private provider details'));
        })
    );
    const first = f.service.tick();
    const second = f.service.tick();
    await vi.waitFor(() => expect(f.model.generate).toHaveBeenCalledTimes(1));
    expect(second).toBe(first);
    fail();
    await first;
    expect(f.requests.filter((r) => r.path.endsWith('/fail'))).toHaveLength(1);
    expect(JSON.stringify(f.requests)).not.toContain('private provider');
  });
  it('stop cancels the model and never commits an in-flight result', async () => {
    const f = fixture();
    let resolve!: (value: ReturnType<typeof result>) => void;
    f.model.generate.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const work = f.service.tick();
    await vi.waitFor(() => expect(f.model.generate).toHaveBeenCalledTimes(1));
    const stopping = f.service.stop();
    resolve(result());
    await Promise.all([work, stopping]);
    expect(f.model.stop).toHaveBeenCalledOnce();
    expect(f.requests.some((r) => r.path.endsWith('/complete'))).toBe(false);
    await f.service.tick();
    expect(f.model.generate).toHaveBeenCalledOnce();
  });
  it('does not fetch or call models when archive authorization fails', async () => {
    const f = fixture();
    f.authorize.mockRejectedValueOnce(new Error('removed owner'));
    await f.service.tick();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.model.generate).not.toHaveBeenCalled();
  });
});
