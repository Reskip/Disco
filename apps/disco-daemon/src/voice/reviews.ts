import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  KnowledgeOwner,
  VoiceConversationReview,
  VoiceReviewJob,
  VoiceReviewSource,
} from '@disco/core/types';
import { OpenVikingClient } from '../knowledge/openviking.js';
import { readKnowledgeConfig } from '../knowledge/runtime.js';
import { VoiceHttpError, type VoiceRuntime } from './runtime.js';

export interface VoiceReviewModel {
  generate(owner: KnowledgeOwner, job: VoiceReviewJob): Promise<unknown>;
  stop(): Promise<void>;
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !value.includes('\0');
const numeric = (value: unknown, min: number, max: number) =>
  value === null ||
  (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max);

/** Project a strict text-and-numeric allowlist: raw audio/embeddings never enter a model request. */
export function parseReviewJob(value: unknown): VoiceReviewJob {
  const job = object(value);
  if (
    !id(job.id) ||
    typeof job.inputFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(job.inputFingerprint) ||
    typeof job.date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(job.date) ||
    !Array.isArray(job.sources) ||
    !job.sources.length ||
    job.sources.length > 200
  )
    throw new VoiceHttpError(502, '谈话复核来源无效');
  const seen = new Set<string>();
  const sources = job.sources.map((raw): VoiceReviewSource => {
    const source = object(raw);
    if (
      !id(source.id) ||
      seen.has(source.id) ||
      source.utteranceId !== source.id ||
      !id(source.recordingId) ||
      typeof source.version !== 'number' ||
      !Number.isSafeInteger(source.version) ||
      source.version < 1 ||
      !text(source.text, 20000) ||
      !source.text.trim() ||
      !text(source.originalText, 20000) ||
      typeof source.textManual !== 'boolean' ||
      !text(source.person, 100) ||
      !(source.personId === null || id(source.personId)) ||
      !(source.speakerLocalId === null || text(source.speakerLocalId, 100)) ||
      !['manual', 'voiceprint', 'unknown'].includes(String(source.identitySource)) ||
      !numeric(source.matchScore, -1, 1) ||
      !numeric(source.rmsDbfs, -160, 10) ||
      !numeric(source.speechRatio, 0, 1) ||
      source.acousticScope !== 'recording' ||
      source.rmsKind !== 'max_speech_segment_rms_dbfs' ||
      source.matchScoreKind !== 'cosine_similarity' ||
      typeof source.absoluteStartAt !== 'string' ||
      !Number.isFinite(Date.parse(source.absoluteStartAt)) ||
      typeof source.startSeconds !== 'number' ||
      !Number.isFinite(source.startSeconds) ||
      source.startSeconds < 0 ||
      typeof source.endSeconds !== 'number' ||
      !Number.isFinite(source.endSeconds) ||
      source.endSeconds < source.startSeconds
    )
      throw new VoiceHttpError(502, '谈话复核来源无效');
    seen.add(source.id);
    return {
      id: source.id,
      utteranceId: source.id,
      recordingId: source.recordingId,
      version: source.version,
      text: source.text,
      originalText: source.originalText,
      textManual: source.textManual,
      person: source.person,
      personId: source.personId,
      speakerLocalId: source.speakerLocalId as string | null,
      identitySource: source.identitySource as VoiceReviewSource['identitySource'],
      matchScore: source.matchScore as number | null,
      rmsDbfs: source.rmsDbfs as number | null,
      speechRatio: source.speechRatio as number | null,
      absoluteStartAt: source.absoluteStartAt,
      startSeconds: source.startSeconds,
      endSeconds: source.endSeconds,
      acousticScope: 'recording',
      rmsKind: 'max_speech_segment_rms_dbfs',
      matchScoreKind: 'cosine_similarity',
    };
  });
  const result = { id: job.id, inputFingerprint: job.inputFingerprint, date: job.date, sources };
  if (Buffer.byteLength(JSON.stringify(result)) > 48_000)
    throw new VoiceHttpError(413, '谈话复核批次过大');
  return result;
}

export function parseConversationReview(
  value: unknown,
  sources: VoiceReviewSource[]
): VoiceConversationReview {
  const result = object(value);
  if (
    !Array.isArray(result.utterances) ||
    result.utterances.length !== sources.length ||
    !Array.isArray(result.topics) ||
    result.topics.length > 8
  )
    throw new VoiceHttpError(502, '谈话复核结果不完整');
  const byId = new Map(sources.map((source) => [source.id, source]));
  const seen = new Set<string>();
  const utterances = result.utterances.map((raw) => {
    const item = object(raw);
    const source = typeof item.sourceId === 'string' ? byId.get(item.sourceId) : undefined;
    if (
      !source ||
      seen.has(source.id) ||
      !text(item.correctedText, 20000) ||
      !item.correctedText.trim() ||
      typeof item.uncertain !== 'boolean' ||
      !(item.mediaLikely === null || typeof item.mediaLikely === 'boolean') ||
      (source.textManual && item.correctedText !== source.text) ||
      JSON.stringify(
        item.correctedText.match(/[0-9]+(?:[.,][0-9]+)*|[零〇一二三四五六七八九十百千万亿两点]+/g)
      ) !==
        JSON.stringify(
          source.text.match(/[0-9]+(?:[.,][0-9]+)*|[零〇一二三四五六七八九十百千万亿两点]+/g)
        )
    )
      throw new VoiceHttpError(502, '谈话复核结果校验失败');
    seen.add(source.id);
    // Uncertain proposals remain distinguishable; the NAS only exposes a
    // reviewed displayText when safe, and never updates the original table.
    return {
      sourceId: source.id,
      correctedText: item.correctedText,
      uncertain: item.uncertain,
      mediaLikely: item.mediaLikely,
    };
  });
  const topics = result.topics.map((raw) => {
    const item = object(raw);
    if (
      !text(item.text, 600) ||
      !item.text.trim() ||
      !Array.isArray(item.sourceIds) ||
      !item.sourceIds.length ||
      item.sourceIds.length > 200 ||
      item.sourceIds.some((sourceId) => typeof sourceId !== 'string' || !byId.has(sourceId))
    )
      throw new VoiceHttpError(502, '谈话复核话题引用无效');
    return { text: item.text.trim(), sourceIds: [...new Set(item.sourceIds as string[])] };
  });
  return { utterances, topics };
}

export async function configuredVoiceReviewModel(): Promise<VoiceReviewModel | undefined> {
  const settings = (await readKnowledgeConfig()).openviking;
  if (!settings?.summary) return undefined;
  const scriptPath = join(dirname(settings.summary.scriptPath), 'voice-review.py');
  await access(scriptPath);
  const client = new OpenVikingClient({
    baseUrl: settings.baseUrl,
    resolveIdentity: () => undefined,
    summary: { ...settings.summary, scriptPath },
    summaryTimeoutMs: 180_000,
  });
  return {
    generate: async (owner, job) => {
      const result = await client.summarizeContent(owner, {
        id: `voice-review-${job.id}-${job.inputFingerprint}`,
        content: JSON.stringify(job),
      });
      if ('pending' in result) throw new VoiceHttpError(503, '谈话复核尚未完成');
      return JSON.parse(result.overview) as unknown;
    },
    stop: () => client.cancelPending(),
  };
}

/** One bounded batch per minute. Retry/lease/CAS state lives durably on the NAS. */
export class VoiceReviewService {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private stopped = false;
  constructor(
    private readonly worker: VoiceRuntime,
    private readonly model: VoiceReviewModel | undefined,
    private readonly authorize: () => Promise<void> = async () => undefined
  ) {}

  tick(): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped || !this.model || !this.worker.config) return Promise.resolve();
    const work = this.run()
      .catch(() => undefined)
      .finally(() => {
        if (this.running === work) this.running = undefined;
      });
    this.running = work;
    return work;
  }
  private async run(): Promise<void> {
    const config = this.worker.config;
    if (!config || !this.model) return;
    await this.authorize();
    const pending = object(await this.worker.json('/v1/reviews/pending?limit=1'));
    if (this.stopped || !Array.isArray(pending.items) || !pending.items.length) return;
    const proposed = object(pending.items[0]);
    if (
      !id(proposed.id) ||
      typeof proposed.inputFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(proposed.inputFingerprint)
    )
      throw new VoiceHttpError(502, '谈话复核队列标识无效');
    const path = `/v1/reviews/${proposed.id}`;
    const jobToken = randomUUID();
    let claimed = false;
    const identity = { inputFingerprint: proposed.inputFingerprint, jobToken };
    try {
      const response = object(
        await this.worker.json(`${path}/claim`, {
          method: 'POST',
          body: JSON.stringify({ ...identity, leaseSeconds: 360 }),
        })
      );
      // Claim first: a corrupt/oversized source snapshot must consume the NAS
      // retry budget, not remain an endlessly retried poison queue head.
      claimed = true;
      const job = parseReviewJob(response);
      if (
        response.jobToken !== jobToken ||
        job.id !== proposed.id ||
        job.inputFingerprint !== proposed.inputFingerprint
      )
        throw new VoiceHttpError(409, '谈话复核已更新');
      if (this.stopped) return;
      await this.authorize();
      const result = parseConversationReview(
        await this.model.generate(
          { tenantId: config.ownerTenantId, userId: config.allowedUserIds[0] },
          job
        ),
        job.sources
      );
      if (this.stopped) return;
      await this.worker.json(`${path}/complete`, {
        method: 'POST',
        body: JSON.stringify({ ...identity, result }),
      });
    } catch {
      if (claimed && !this.stopped) {
        // No raw model/provider errors or household text enter logs or failure metadata.
        await this.worker
          .json(`${path}/fail`, { method: 'POST', body: JSON.stringify(identity) })
          .catch(() => undefined);
      }
    }
  }
  start(): void {
    if (this.timer || !this.model || !this.worker.config) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    void this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.model?.stop();
    await this.running;
  }
}
