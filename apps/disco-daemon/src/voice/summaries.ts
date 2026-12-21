import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  KnowledgeOwner,
  VoiceConversationReview,
  VoiceDailySummary,
  VoiceSummaryCoverage,
  VoiceSummaryItem,
  VoiceSummarySource,
} from '@disco/core/types';
import { type KnowledgeSummaryResult, OpenVikingClient } from '../knowledge/openviking.js';
import { readKnowledgeConfig } from '../knowledge/runtime.js';
import { publicReviewTopics } from './public-data.js';
import { VoiceHttpError, type VoiceRuntime } from './runtime.js';
import { summaryPeriods } from './summary-periods.js';

type Snapshot = Pick<VoiceDailySummary, 'date' | 'cameraId' | 'coverage' | 'sources'> & {
  inputFingerprint: string;
  reviewTopics?: VoiceConversationReview['topics'];
};
interface Stored extends VoiceDailySummary {
  jobToken?: string;
  leaseUntil?: number;
  retryAt?: number;
  automaticAttempts?: number;
  batchCount?: number;
  lastProgress?: string;
  unchangedProgress?: number;
  stopAutomatic?: boolean;
  summaryFormatVersion?: number;
  reviewTopics?: VoiceConversationReview['topics'];
  previous?: Pick<VoiceDailySummary, 'summary' | 'sources' | 'generatedAt' | 'provider'>;
}
export interface VoiceSummaryModel {
  generate(owner: KnowledgeOwner, id: string, snapshot: Snapshot): Promise<KnowledgeSummaryResult>;
  stop(): Promise<void>;
}
const states = new Set(['empty', 'queued', 'running', 'ready', 'stale', 'failed']);
const kinds = new Set(['topic', 'decision', 'todo', 'uncertain']);
const SUMMARY_FORMAT_VERSION = 9;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const shortText = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' && value.length <= maximum && !value.includes('\0');
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function shanghaiDay(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}
export function summaryDate(day: unknown, now = new Date()): string {
  if (
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day ||
    day > shanghaiDay(now)
  )
    throw new VoiceHttpError(400, '总结日期无效');
  return day;
}

function source(value: unknown): VoiceSummarySource {
  const item = object(value);
  if (
    !validId(item.id) ||
    !validId(item.utteranceId) ||
    !validId(item.recordingId) ||
    !validId(item.cameraId) ||
    !count(item.version) ||
    !shortText(item.cameraName, 100) ||
    !shortText(item.person, 100) ||
    !shortText(item.text, 20000) ||
    typeof item.absoluteStartAt !== 'string' ||
    !Number.isFinite(Date.parse(item.absoluteStartAt)) ||
    typeof item.startSeconds !== 'number' ||
    !Number.isFinite(item.startSeconds) ||
    item.startSeconds < 0 ||
    typeof item.endSeconds !== 'number' ||
    !Number.isFinite(item.endSeconds) ||
    item.endSeconds < item.startSeconds
  )
    throw new VoiceHttpError(502, '语音总结来源无效');
  const flags = object(item.review);
  const review =
    typeof flags.uncertain === 'boolean' &&
    (typeof flags.mediaLikely === 'boolean' || flags.mediaLikely === null)
      ? { uncertain: flags.uncertain, mediaLikely: flags.mediaLikely as boolean | null }
      : undefined;
  return {
    id: item.id,
    utteranceId: item.utteranceId,
    recordingId: item.recordingId,
    version: item.version,
    cameraId: item.cameraId,
    cameraName: item.cameraName,
    person: item.person,
    ...(['manual', 'voiceprint', 'unknown'].includes(String(item.identitySource))
      ? { identitySource: item.identitySource as VoiceSummarySource['identitySource'] }
      : {}),
    ...(item.matchScore === null ||
    (typeof item.matchScore === 'number' &&
      Number.isFinite(item.matchScore) &&
      item.matchScore >= -1 &&
      item.matchScore <= 1)
      ? { matchScore: item.matchScore as number | null }
      : {}),
    text:
      item.textSource === 'review' &&
      !review?.uncertain &&
      shortText(item.displayText, 20000) &&
      item.displayText.trim()
        ? item.displayText
        : item.text,
    absoluteStartAt: item.absoluteStartAt,
    startSeconds: item.startSeconds,
    endSeconds: item.endSeconds,
    ...(['asr', 'manual', 'review'].includes(String(item.textSource))
      ? { textSource: item.textSource as VoiceSummarySource['textSource'] }
      : {}),
    ...(review ? { review } : {}),
  };
}
function reviewTopics(value: unknown, sources: VoiceSummarySource[]) {
  const allowed = new Set(sources.map((source) => source.id));
  return publicReviewTopics(value, Number.POSITIVE_INFINITY).filter((topic) =>
    topic.sourceIds.every((id) => allowed.has(id))
  );
}
function fingerprint(sources: VoiceSummarySource[], topics: VoiceConversationReview['topics']) {
  return createHash('sha256')
    .update(JSON.stringify(topics.length ? { sources, reviewTopics: topics } : sources))
    .digest('hex');
}
function writeFingerprint(value: Record<string, unknown>): string {
  const { version: _version, updatedAt: _updatedAt, ...document } = value;
  return createHash('sha256')
    .update(
      JSON.stringify(document, (_key, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
          : item
      )
    )
    .digest('hex');
}
function coverage(value: unknown): VoiceSummaryCoverage {
  const item = object(value);
  for (const key of ['recordings', 'completedRecordings', 'pendingRecordings', 'utterances'])
    if (!count(item[key])) throw new VoiceHttpError(502, '语音总结覆盖信息无效');
  return {
    recordings: item.recordings as number,
    completedRecordings: item.completedRecordings as number,
    pendingRecordings: item.pendingRecordings as number,
    utterances: item.utterances as number,
  };
}
export function parseVoiceSummary(
  value: unknown,
  sources: readonly VoiceSummarySource[],
  maximumItems = Math.max(8, sources.length),
  chronological = true
): NonNullable<VoiceDailySummary['summary']> {
  const result = object(value);
  if (
    !shortText(result.overview, 1600) ||
    !Array.isArray(result.items) ||
    result.items.length > maximumItems ||
    (result.items.length > 0 && !result.overview.trim())
  )
    throw new VoiceHttpError(502, '总结返回格式无效');
  const allowed = new Map(sources.map((item) => [item.id, item]));
  const periods = summaryPeriods(sources);
  const items = result.items.map((value): VoiceSummaryItem => {
    const item = object(value);
    if (
      !kinds.has(String(item.kind)) ||
      !shortText(item.text, 600) ||
      !item.text.trim() ||
      !Array.isArray(item.sourceIds) ||
      !item.sourceIds.length ||
      item.sourceIds.length > 20 ||
      item.sourceIds.some((id) => typeof id !== 'string' || !allowed.has(id))
    )
      throw new VoiceHttpError(502, '总结来源引用无效');
    const cited = [...new Set(item.sourceIds as string[])].map((id) => allowed.get(id)!);
    if (chronological && new Set(cited.map((entry) => periods.get(entry.id))).size > 1)
      throw new VoiceHttpError(502, '总结合并了不连续的谈话');
    return {
      kind: item.kind as VoiceSummaryItem['kind'],
      text: item.text.trim(),
      sourceIds: [...new Set(item.sourceIds as string[])],
      startAt: new Date(
        Math.min(...cited.map((entry) => Date.parse(entry.absoluteStartAt)))
      ).toISOString(),
      endAt: new Date(
        Math.max(
          ...cited.map(
            (entry) =>
              Date.parse(entry.absoluteStartAt) + (entry.endSeconds - entry.startSeconds) * 1000
          )
        )
      ).toISOString(),
    };
  });
  items.sort((a, b) => a.startAt!.localeCompare(b.startAt!));
  return { overview: items.length ? result.overview.trim() : '', items };
}

/** Reuses the existing authenticated pure-text bridge; no agent tools or ordinary chats. */
export async function configuredVoiceSummaryModel(): Promise<VoiceSummaryModel | undefined> {
  const settings = (await readKnowledgeConfig()).openviking;
  if (!settings?.summary) return undefined;
  const scriptPath = join(dirname(settings.summary.scriptPath), 'voice-summarize.py');
  await access(scriptPath);
  const client = new OpenVikingClient({
    baseUrl: settings.baseUrl,
    resolveIdentity: () => undefined,
    summary: { ...settings.summary, scriptPath },
    summaryTimeoutMs: 300_000,
  });
  return {
    generate: (owner, id, snapshot) =>
      client.summarizeContent(owner, {
        id,
        content: JSON.stringify({
          date: snapshot.date,
          cameraId: snapshot.cameraId,
          sources: snapshot.sources,
          reviewTopics: snapshot.reviewTopics,
        }),
      }),
    stop: () => client.cancelPending(),
  };
}

/** Shared household archive: both allowed users see the same NAS-owned summary. */
export class VoiceSummaryService {
  private timer?: ReturnType<typeof setInterval>;
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private readonly pending = new Map<string, Stored>();
  private stopped = false;
  private ticking = false;
  private readonly automaticChecks = new Map<string, number>();
  constructor(
    private readonly worker: VoiceRuntime,
    private readonly model: VoiceSummaryModel | undefined,
    private readonly authorize: () => Promise<void> = async () => undefined,
    private readonly now: () => Date = () => new Date()
  ) {}

  private trace(event: string, details: Record<string, unknown> = {}): void {
    if (process.env.DISCO_VOICE_SUMMARY_TRACE === 'true')
      console.info('[voice-summary]', JSON.stringify({ event, ...details }));
  }

  private path(kind: 'summaries' | 'summary-source', day: string, cameraId: string | null): string {
    return `/v1/${kind}/${day}${cameraId ? `?${new URLSearchParams({ camera_id: cameraId })}` : ''}`;
  }
  private async snapshot(day: string, cameraId: string | null): Promise<Snapshot> {
    const value = object(await this.worker.json(this.path('summary-source', day, cameraId)));
    if (!Array.isArray(value.sources)) throw new VoiceHttpError(502, '语音总结来源无效');
    const sources = value.sources.map(source);
    const seen = new Set<string>();
    for (const item of sources) {
      if (
        seen.has(item.id) ||
        (cameraId && item.cameraId !== cameraId) ||
        shanghaiDay(new Date(item.absoluteStartAt)) !== day
      )
        throw new VoiceHttpError(502, '语音总结来源范围无效');
      seen.add(item.id);
    }
    const topics = reviewTopics(value.reviewTopics, sources);
    return {
      date: day,
      cameraId,
      sources,
      reviewTopics: topics,
      coverage: coverage(value.coverage),
      // Compute from the trusted projection, never trust a worker-supplied hash.
      inputFingerprint: fingerprint(sources, topics),
    };
  }
  private async stored(day: string, cameraId: string | null): Promise<Stored | undefined> {
    try {
      const value = object(await this.worker.json(this.path('summaries', day, cameraId)));
      if (
        !count(value.version) ||
        !states.has(String(value.status)) ||
        value.date !== day ||
        value.cameraId !== cameraId ||
        !Array.isArray(value.sources)
      )
        throw new VoiceHttpError(502, 'NAS 总结记录无效');
      const sources = value.sources.map(source);
      const seen = new Set<string>();
      for (const item of sources) {
        if (
          seen.has(item.id) ||
          (cameraId && item.cameraId !== cameraId) ||
          shanghaiDay(new Date(item.absoluteStartAt)) !== day
        )
          throw new VoiceHttpError(502, 'NAS 总结来源范围无效');
        seen.add(item.id);
      }
      const topics = reviewTopics(value.reviewTopics, sources);
      if (value.inputFingerprint !== fingerprint(sources, topics))
        throw new VoiceHttpError(502, 'NAS 总结来源校验失败');
      if (value.previous !== undefined) {
        const previous = object(value.previous);
        if (!Array.isArray(previous.sources)) throw new VoiceHttpError(502, 'NAS 总结来源范围无效');
        const previousSources = previous.sources.map(source);
        if (
          previousSources.some(
            (item) =>
              (cameraId && item.cameraId !== cameraId) ||
              shanghaiDay(new Date(item.absoluteStartAt)) !== day
          )
        )
          throw new VoiceHttpError(502, 'NAS 总结来源范围无效');
        parseVoiceSummary(previous.summary, previousSources, Number.POSITIVE_INFINITY, false);
      }
      coverage(value.coverage);
      return { ...value, sources, reviewTopics: topics } as unknown as Stored;
    } catch (error) {
      if (error instanceof VoiceHttpError && error.status === 404) return undefined;
      throw error;
    }
  }
  private base(snapshot: Snapshot): Stored {
    return {
      ...snapshot,
      timezone: 'Asia/Shanghai',
      status: this.model ? 'empty' : 'disabled',
      version: 0,
      generatedAt: null,
      updatedAt: null,
      provider: null,
      summary: null,
      message: this.model ? '当天尚无可总结的转写内容' : '每日总结尚未配置',
      error: null,
      summaryFormatVersion: SUMMARY_FORMAT_VERSION,
    };
  }
  private public(value: Stored, snapshot?: Snapshot): VoiceDailySummary {
    const displayed = value.summary ? value : (value.previous ?? value);
    const sources = Array.isArray(displayed.sources) ? displayed.sources.map(source) : [];
    const summary = displayed.summary
      ? parseVoiceSummary(
          displayed.summary,
          sources,
          Math.max(24, sources.length),
          displayed === value && value.summaryFormatVersion === SUMMARY_FORMAT_VERSION
        )
      : null;
    const currentCoverage = snapshot?.coverage ?? coverage(value.coverage);
    const stale =
      (value.status === 'ready' && value.summaryFormatVersion !== SUMMARY_FORMAT_VERSION) ||
      (['ready', 'empty'].includes(value.status) &&
        snapshot &&
        value.inputFingerprint !== snapshot.inputFingerprint);
    return {
      date: value.date,
      timezone: 'Asia/Shanghai',
      cameraId: value.cameraId,
      status: stale || (value.status === 'failed' && summary) ? 'stale' : value.status,
      version: value.version,
      inputFingerprint: value.inputFingerprint,
      generatedAt: displayed.generatedAt,
      updatedAt: value.updatedAt,
      provider: displayed.provider === 'codex' ? 'codex' : null,
      summary,
      sources,
      coverage: currentCoverage,
      message: stale
        ? '转写或人物标注已更新，时间线将自动更新'
        : value.status === 'ready' && currentCoverage.pendingRecordings
          ? '已总结已完成的转写，仍有录音等待识别'
          : {
              disabled: '每日总结尚未配置',
              empty: '当天尚无可总结的转写内容',
              queued: '等待生成总结',
              running: '正在生成总结',
              ready: '总结已生成',
              stale: '转写或人物标注已更新，时间线将自动更新',
              failed:
                value.stopAutomatic || (value.automaticAttempts ?? 0) >= 3
                  ? '本轮自动整理已暂停，新转写到来后继续'
                  : '总结生成未完成，可稍后重试',
            }[value.status],
      error: value.status === 'failed' && !summary ? '总结未生成，请检查摘要服务后重试' : null,
    };
  }
  private async put(value: Stored, expectedVersion: number): Promise<Stored> {
    const path = this.path('summaries', value.date, value.cameraId);
    try {
      return (await this.worker.json(path, {
        method: 'PUT',
        body: JSON.stringify({ expectedVersion, document: value }),
      })) as Stored;
    } catch (error) {
      if (!(error instanceof VoiceHttpError) || ![502, 503, 504].includes(error.status))
        throw error;
      // A response can be lost after the NAS commits its CAS write. Read back
      // and acknowledge only that exact complete document; never resend PUT.
      try {
        const persisted = object(await this.worker.json(path));
        if (
          persisted.version === expectedVersion + 1 &&
          writeFingerprint(persisted) ===
            writeFingerprint(value as unknown as Record<string, unknown>)
        ) {
          this.trace('write-acknowledgement-recovered');
          return persisted as unknown as Stored;
        }
      } catch {
        /* Keep the original failure when the committed state cannot be verified. */
      }
      throw error;
    }
  }
  /** Continue a durable interrupted job without replacing its source snapshot
   * or losing the bridge's already completed map/reduce cache. */
  async resume(day: string, cameraId: string | null = null): Promise<boolean> {
    summaryDate(day, this.now());
    if (cameraId && !validId(cameraId)) throw new VoiceHttpError(400, '摄像头标识无效');
    if (!this.model || this.stopped) return false;
    await this.authorize();
    const stored = await this.stored(day, cameraId);
    if (
      !stored ||
      !['queued', 'running'].includes(stored.status) ||
      (stored.leaseUntil ?? 0) > this.now().getTime()
    )
      return false;
    let claimed: Stored;
    try {
      claimed = await this.put(
        {
          ...stored,
          status: 'queued',
          leaseUntil: this.now().getTime() + 600_000,
        },
        stored.version
      );
    } catch (error) {
      if (error instanceof VoiceHttpError && error.status === 409) return false;
      throw error;
    }
    this.pending.set(`${day}:${cameraId ?? ''}`, claimed);
    this.pump();
    return true;
  }
  async get(day: string, cameraId: string | null = null): Promise<VoiceDailySummary> {
    summaryDate(day, this.now());
    if (cameraId && !validId(cameraId)) throw new VoiceHttpError(400, '摄像头标识无效');
    const stored = await this.stored(day, cameraId);
    try {
      const snapshot = await this.snapshot(day, cameraId);
      return this.public(stored ?? this.base(snapshot), snapshot);
    } catch (error) {
      // A refresh failure must not hide an already validated, persisted
      // timeline. Generation still sees the error and never uses partial input.
      if ((stored?.summary || stored?.previous?.summary) && error instanceof VoiceHttpError) {
        return this.public({ ...stored, status: 'stale' });
      }
      throw error;
    }
  }
  async request(
    day: string,
    cameraId: string | null = null,
    automatic = false
  ): Promise<VoiceDailySummary> {
    summaryDate(day, this.now());
    if (cameraId && !validId(cameraId)) throw new VoiceHttpError(400, '摄像头标识无效');
    await this.authorize();
    const snapshot = await this.snapshot(day, cameraId);
    if (!this.model) return this.public(this.base(snapshot));
    const existing = await this.stored(day, cameraId);
    const sameInput =
      existing?.inputFingerprint === snapshot.inputFingerprint &&
      existing.summaryFormatVersion === SUMMARY_FORMAT_VERSION;
    const attempts = sameInput ? (existing.automaticAttempts ?? 0) : 0;
    if (
      automatic &&
      existing &&
      sameInput &&
      (existing.stopAutomatic ||
        attempts >= 3 ||
        (existing.status === 'failed' && (existing.retryAt ?? 0) > this.now().getTime()))
    )
      return this.public(existing, snapshot);
    if (
      existing?.status === 'stale' &&
      existing.summary &&
      existing.summaryFormatVersion === SUMMARY_FORMAT_VERSION &&
      existing.inputFingerprint === snapshot.inputFingerprint
    ) {
      const verified = await this.put({ ...existing, status: 'ready' }, existing.version);
      return this.public(verified, snapshot);
    }
    if (
      existing &&
      (existing.status === 'empty' ||
        (existing.status === 'ready' &&
          existing.summaryFormatVersion === SUMMARY_FORMAT_VERSION)) &&
      existing.inputFingerprint === snapshot.inputFingerprint
    )
      return this.public(existing, snapshot);
    if (
      existing &&
      ['queued', 'running'].includes(existing.status) &&
      (existing.leaseUntil ?? 0) > this.now().getTime()
    )
      return this.public(existing, snapshot);
    let value: Stored = {
      ...this.base(snapshot),
      status: snapshot.sources.length ? 'queued' : 'empty',
      jobToken: randomUUID(),
      leaseUntil: this.now().getTime() + 600_000,
      automaticAttempts: attempts + (automatic ? 1 : 0),
      batchCount: 0,
      unchangedProgress: 0,
      stopAutomatic: false,
    };
    if (existing) {
      const displayed = this.public(existing);
      if (displayed.summary) {
        const cited = new Set(displayed.summary.items.flatMap((item) => item.sourceIds));
        value.previous = {
          summary: displayed.summary,
          sources: displayed.sources.filter((source) => cited.has(source.id)),
          generatedAt: displayed.generatedAt,
          provider: displayed.provider,
        };
      }
    }
    try {
      value = await this.put(value, existing?.version ?? 0);
    } catch (error) {
      if (error instanceof VoiceHttpError && error.status === 409) return this.get(day, cameraId);
      throw error;
    }
    if (snapshot.sources.length) {
      this.pending.set(`${day}:${cameraId ?? ''}`, value);
      this.pump();
    }
    return this.public(value, snapshot);
  }
  private pump(): void {
    this.trace('pump', {
      running: Boolean(this.running),
      stopped: this.stopped,
      pending: this.pending.size,
    });
    if (this.running || this.stopped || !this.pending.size) return;
    const [key, value] = this.pending.entries().next().value!;
    this.pending.delete(key);
    this.running = this.run(value).finally(() => {
      this.running = undefined;
      this.trace('batch-finished', { stopped: this.stopped, pending: this.pending.size });
      if (this.pending.size && !this.stopped) {
        this.resumeTimer = setTimeout(() => {
          this.trace('continuation-timer');
          this.pump();
        }, 1000);
        this.resumeTimer.unref();
      }
    });
    void this.running.catch(() => undefined);
  }
  private async run(queued: Stored): Promise<void> {
    if (!this.model || this.stopped) return;
    let value = queued;
    let stage = 'authorize';
    try {
      await this.authorize();
      this.trace('authorized');
      stage = 'persist-running';
      // Continue for as many batches as the day needs. The existing
      // no-progress check still stops a stuck bridge, not a large archive.
      value = await this.put(
        {
          ...value,
          status: 'running',
          leaseUntil: this.now().getTime() + 600_000,
          batchCount: (value.batchCount ?? 0) + 1,
        },
        value.version
      );
      const id = `voice_${createHash('sha256')
        .update(`${value.date}:${value.cameraId ?? ''}`)
        .digest('hex')}`;
      stage = 'model';
      this.trace('model-start', { batch: value.batchCount });
      const result = await this.model.generate(
        {
          tenantId: this.worker.config!.ownerTenantId,
          userId: this.worker.config!.allowedUserIds[0],
        },
        id,
        value as Snapshot
      );
      if (this.stopped) return;
      if ('pending' in result) {
        stage = 'persist-queued';
        const progress = JSON.stringify([
          result.progress.stage,
          result.progress.stageLevel ?? 0,
          result.progress.completed,
          result.progress.total,
        ]);
        const unchangedProgress =
          value.lastProgress === progress ? (value.unchangedProgress ?? 0) + 1 : 0;
        if (unchangedProgress >= 3) {
          value = { ...value, stopAutomatic: true, unchangedProgress };
          throw new Error('summary made no progress');
        }
        value = await this.put(
          {
            ...value,
            status: 'queued',
            leaseUntil: this.now().getTime() + 600_000,
            lastProgress: progress,
            unchangedProgress,
          },
          value.version
        );
        this.pending.set(`${value.date}:${value.cameraId ?? ''}`, value);
        this.trace('continuation-queued', { batch: value.batchCount, pending: this.pending.size });
        return;
      }
      stage = 'finalize';
      const summary = parseVoiceSummary(JSON.parse(result.overview), value.sources);
      let completedStatus: 'ready' | 'stale' = 'stale';
      try {
        const snapshot = await this.snapshot(value.date, value.cameraId);
        if (snapshot.inputFingerprint === value.inputFingerprint) completedStatus = 'ready';
      } catch (error) {
        if (!(error instanceof VoiceHttpError) || ![502, 503, 504].includes(error.status))
          throw error;
        // The generated summary still has its original validated sources.
        // Keep it readable until a later snapshot can establish freshness.
        this.trace('summary-saved-without-freshness-confirmation');
      }
      await this.put(
        {
          ...value,
          status: completedStatus,
          generatedAt: this.now().toISOString(),
          provider: 'codex',
          summary,
          summaryFormatVersion: SUMMARY_FORMAT_VERSION,
          leaseUntil: 0,
        },
        value.version
      );
    } catch (error) {
      this.trace('batch-error', {
        stage,
        status: error instanceof VoiceHttpError ? error.status : undefined,
      });
      if (this.stopped) return;
      // CAS protects a newer job from this obsolete process's final write.
      try {
        await this.put(
          {
            ...value,
            status: 'failed',
            leaseUntil: 0,
            retryAt: this.now().getTime() + 30 * 60_000,
          },
          value.version
        );
      } catch {
        /* Fixed public state is read from NAS next time. */
      }
    }
  }
  async tick(): Promise<void> {
    if (this.ticking || this.stopped || !this.model || !this.worker.config) return;
    this.ticking = true;
    try {
      const timestamp = this.now().getTime();
      const local = new Date(timestamp + 8 * 3600_000);
      const today = shanghaiDay(this.now());
      const days = [today];
      if (local.getUTCHours() > 0 || local.getUTCMinutes() >= 10)
        days.push(shanghaiDay(new Date(timestamp - 86400_000)));
      for (const day of days) {
        if (
          this.automaticChecks.has(day) &&
          timestamp - this.automaticChecks.get(day)! < 15 * 60_000
        )
          continue;
        this.automaticChecks.set(day, timestamp);
        try {
          const current = await this.stored(day, null);
          if (
            current &&
            ['queued', 'running'].includes(current.status) &&
            (current.leaseUntil ?? 0) > timestamp
          ) {
            // A prior process may have stopped during deployment. Respect its
            // live lease, then check at expiry rather than another full cycle.
            this.automaticChecks.set(day, current.leaseUntil! - 15 * 60_000);
            continue;
          }
          if (current && ['queued', 'running'].includes(current.status)) {
            if (await this.resume(day, null)) continue;
          }
          // A restart must not submit another model request a minute after a
          // successful update. Its real generation time anchors the interval.
          const generated = current?.generatedAt ? Date.parse(current.generatedAt) : 0;
          if (
            day === today &&
            current?.status === 'ready' &&
            current.summaryFormatVersion === SUMMARY_FORMAT_VERSION &&
            timestamp - generated < 15 * 60_000
          ) {
            this.automaticChecks.set(day, generated);
            continue;
          }
          await this.request(day, null, true);
        } catch {
          /* An unavailable day must not block the other day's update. */
        }
      }
      for (const day of this.automaticChecks.keys())
        if (!days.includes(day)) this.automaticChecks.delete(day);
    } catch {
      /* NAS/model unavailability retries next minute; no transcript logs. */
    } finally {
      this.ticking = false;
    }
  }
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    void this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.resumeTimer);
    this.timer = undefined;
    await this.model?.stop();
    await this.running;
  }
  async idle(): Promise<void> {
    await this.running;
  }
}
