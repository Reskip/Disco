import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  assertTenantWritable,
  eq,
  runWithTenantDatabaseScope,
  select,
  type TenantScopeAwareDatabase,
  users,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import type {
  AuthenticatedParams,
  User,
  VoiceDailySummary,
  VoicePlaybackSession,
  VoiceSpeakerSample,
} from '@disco/core/types';
import {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from 'express';
import { isExecutorSessionTokenPayload } from '../auth/executor-session-token.js';
import {
  VOICE_PLAYBACK_COOKIE,
  VOICE_PLAYBACK_TTL_MS,
  VoicePlaybackSessions,
} from './playback-sessions.js';
import {
  publicActivity,
  publicControl,
  publicDetail,
  publicList,
  publicRecording,
  publicSpeaker,
  publicSpeakerReferences,
  publicSpeakers,
  publicStatus,
  publicUtterance,
} from './public-data.js';
import { VoiceReviewAccess } from './review-access.js';
import { configuredVoiceReviewModel, VoiceReviewService } from './reviews.js';
import {
  ownsVoice,
  readVoiceConfig,
  type VoiceConfig,
  VoiceHttpError,
  VoiceRuntime,
  workerError,
} from './runtime.js';
import { configuredVoiceTopicSearch } from './search.js';
import {
  configuredVoiceSummaryModel,
  shanghaiDay,
  summaryDate,
  VoiceSummaryService,
} from './summaries.js';

interface VoiceRequest extends Request {
  feathers?: AuthenticatedParams;
  playbackOwner?: { tenantId: string; userId: string };
}
const fail = (message: string) => new VoiceHttpError(400, message);
export const summaryView = (result: VoiceDailySummary) => ({
  ...result,
  sources: result.sources.map(({ id, recordingId, absoluteStartAt }) => ({
    id,
    recordingId,
    absoluteStartAt,
  })),
});
function identity(req: VoiceRequest) {
  const params = req.feathers;
  if (
    !params?.user?.user_id ||
    !params.tenant?.tenant_id ||
    (params.user as Partial<User>).must_change_password
  )
    throw new VoiceHttpError(401, '请先登录并完成账号设置');
  if (isExecutorSessionTokenPayload(params.authentication?.payload))
    throw new VoiceHttpError(403, '执行器会话无权访问语音档案');
  return { tenantId: params.tenant.tenant_id, userId: params.user.user_id };
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    throw fail('记录标识无效');
  return value;
}
function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0'))
    throw fail(`${label}无效`);
  return value;
}
function integer(value: unknown, min: number, max: number, label: string): number {
  const number = Number(value);
  if (
    value === '' ||
    typeof value === 'boolean' ||
    !Number.isSafeInteger(number) ||
    number < min ||
    number > max
  )
    throw fail(`${label}无效`);
  return number;
}
function speakerSamples(value: unknown, confirmed: unknown): VoiceSpeakerSample[] {
  if (confirmed !== true) throw fail('请确认样本为同一人的干净独白');
  if (!Array.isArray(value) || !value.length || value.length > 20)
    throw fail('请提供一到二十段声纹样本');
  return value.map((sample) => {
    const start = sample?.startSeconds;
    const end = sample?.endSeconds;
    if (
      typeof start !== 'number' ||
      !Number.isFinite(start) ||
      start < 0 ||
      typeof end !== 'number' ||
      !Number.isFinite(end) ||
      end - start < 5 ||
      end - start > 30
    )
      throw fail('登记样本需为五到三十秒');
    return { recordingId: id(sample.recordingId), startSeconds: start, endSeconds: end };
  });
}
function speakerVersion(value: unknown): number {
  if (typeof value !== 'number') throw fail('修订版本无效');
  return integer(value, 1, Number.MAX_SAFE_INTEGER, '修订版本');
}
export function recordingQuery(query: Request['query'], exporting = false): string {
  const result = new URLSearchParams();
  for (const field of ['date_from', 'date_to'] as const) {
    if (query[field] !== undefined && query[field] !== '') {
      const value = text(query[field], 40, '日期');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw fail('日期无效');
      result.set(field, value);
    }
  }
  if (
    result.has('date_from') &&
    result.has('date_to') &&
    Date.parse(result.get('date_from')!) > Date.parse(result.get('date_to')!)
  )
    throw fail('起始日期不能晚于结束日期');
  for (const field of ['person', 'q'] as const)
    if (query[field] !== undefined && query[field] !== '')
      result.set(field, text(query[field], field === 'q' ? 1000 : 100, '检索条件'));
  if (query.camera_id !== undefined && query.camera_id !== '')
    result.set('camera_id', id(query.camera_id));
  if (query.has_text !== undefined && query.has_text !== '') {
    if (
      !['true', 'false', '1', '0'].includes(String(query.has_text)) ||
      Array.isArray(query.has_text)
    )
      throw fail('转写筛选条件无效');
    result.set('has_text', ['true', '1'].includes(String(query.has_text)) ? 'true' : 'false');
  }
  result.set(
    'limit',
    String(integer(query.limit ?? (exporting ? 1000 : 30), 1, exporting ? 10000 : 100, '每页条数'))
  );
  result.set('offset', String(integer(query.offset ?? 0, 0, 1_000_000, '分页位置')));
  if (exporting) {
    if (!['jsonl', 'txt'].includes(String(query.format))) throw fail('导出格式无效');
    result.set('format', String(query.format));
  }
  return result.toString();
}

export function activityQuery(query: Request['query']): string {
  const parse = (value: unknown) => {
    const date = text(value, 10, '日期');
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date
    )
      throw fail('日期无效');
    return date;
  };
  const end = query.date_to ? parse(query.date_to) : shanghaiDay();
  const start = query.date_from
    ? parse(query.date_from)
    : new Date(Date.parse(end) - 89 * 86400_000).toISOString().slice(0, 10);
  const span = (Date.parse(end) - Date.parse(start)) / 86400_000;
  if (span < 0 || span >= 366) throw fail('日期范围需为一到366天');
  return new URLSearchParams({ date_from: start, date_to: end }).toString();
}

export function registerVoiceRoutes(input: {
  app: Application;
  db: TenantScopeAwareDatabase;
  authenticateBrowser: RequestHandler;
  config?: VoiceConfig | null;
  fetcher?: typeof fetch;
  summaries?: VoiceSummaryService;
  playbackSessions?: VoicePlaybackSessions;
  reviewAccess?: Pick<
    VoiceReviewAccess,
    'require' | 'list' | 'check' | 'request' | 'decide' | 'names' | 'context'
  >;
}): VoiceRuntime {
  const runtime = new VoiceRuntime(
    input.config === undefined ? readVoiceConfig() : input.config,
    input.fetcher
  );
  const router = Router();
  const playbackSessions = input.playbackSessions ?? new VoicePlaybackSessions();
  const reviewAccess = input.reviewAccess ?? new VoiceReviewAccess(runtime, input.db);
  const topicSearchReady = configuredVoiceTopicSearch(runtime);
  const authorizeSummary = async () => {
    const config = runtime.config;
    if (!config) throw new VoiceHttpError(503, '语音档案尚未配置');
    await runWithTenantDatabaseScope(input.db, config.ownerTenantId, async (db) => {
      const owner = await select(db, { id: users.user_id })
        .from(users)
        .where(eq(users.user_id, config.allowedUserIds[0]))
        .one();
      if (!owner) throw new VoiceHttpError(403, '总结授权账号不可用');
      await assertTenantWritable(db, config.ownerTenantId);
    });
  };
  const summaryReady = input.summaries
    ? Promise.resolve(input.summaries)
    : configuredVoiceSummaryModel()
        .catch(() => undefined)
        .then((model) => new VoiceSummaryService(runtime, model, authorizeSummary));
  input.app.set('voiceSummaryRuntime', {
    start: () => {
      void summaryReady.then((service) => service.start());
    },
    stop: async () => {
      playbackSessions.clear();
      await (await summaryReady).stop();
      await topicSearchReady.then((service) => service.stop());
    },
  });
  const reviewReady = configuredVoiceReviewModel()
    .catch(() => undefined)
    .then((model) => new VoiceReviewService(runtime, model, authorizeSummary));
  input.app.set('voiceReviewRuntime', {
    start: () => {
      void reviewReady.then((service) => service.start());
    },
    stop: async () => {
      await (await reviewReady).stop();
    },
  });
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  router.get('/recordings/:id/stream', (req: VoiceRequest, _res, next) => {
    const grant = playbackSessions.resolve(id(req.params.id), req.headers.cookie);
    if (!grant || (req.headers.authorization && req.headers.authorization !== grant.authorization))
      throw new VoiceHttpError(401, '播放授权已失效，请重新播放');
    req.headers.authorization = grant.authorization;
    req.playbackOwner = { tenantId: grant.tenantId, userId: grant.userId };
    next();
  });
  router.use(input.authenticateBrowser);
  router.use(async (req: VoiceRequest, res, next) => {
    try {
      const owner = identity(req);
      if (
        req.playbackOwner &&
        (owner.tenantId !== req.playbackOwner.tenantId || owner.userId !== req.playbackOwner.userId)
      )
        throw new VoiceHttpError(401, '播放授权已失效，请重新播放');
      const allowed = ownsVoice(runtime.config, owner.tenantId, owner.userId);
      if (!allowed) {
        if (req.path === '/status' && ['GET', 'HEAD'].includes(req.method)) {
          res.json({ enabled: false, reason: 'not_available', message: '此账号尚未配置语音档案' });
          return;
        }
        throw new VoiceHttpError(404, '语音档案未开放');
      }
      const user = await runWithTenantDatabaseScope(input.db, owner.tenantId, (db) =>
        select(db, { id: users.user_id }).from(users).where(eq(users.user_id, owner.userId)).one()
      );
      if (!user) throw new VoiceHttpError(401, '账号不可用');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        await runWithTenantDatabaseScope(input.db, owner.tenantId, (db) =>
          assertTenantWritable(db, owner.tenantId)
        );
      }
      next();
    } catch (error) {
      next(error);
    }
  });
  router.post('/recordings/:id/playback-session', async (req: VoiceRequest, res) => {
    const recordingId = id(req.params.id);
    await reviewAccess.require(identity(req));
    const authorization = req.headers.authorization;
    if (!authorization || authorization.length > 8192 || !/^Bearer \S+$/.test(authorization))
      throw new VoiceHttpError(401, '请先登录');
    const session = playbackSessions.create(recordingId, authorization, identity(req));
    const url = `/voice/api/recordings/${recordingId}/stream`;
    res.cookie(VOICE_PLAYBACK_COOKIE, session.token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: req.secure,
      path: url,
      maxAge: VOICE_PLAYBACK_TTL_MS,
    });
    const result: VoicePlaybackSession = {
      url,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
    res.json(result);
  });
  router.get('/review-access', async (req, res) =>
    res.json(await reviewAccess.list(identity(req)))
  );
  router.post('/review-access/check', async (req, res) => {
    res.json(await reviewAccess.check(identity(req)));
  });
  router.post('/review-access', async (req, res) => {
    res.status(201).json(await reviewAccess.request(identity(req)));
  });
  router.post('/review-access/:id/decision', async (req, res) => {
    if (typeof req.body?.approved !== 'boolean') throw fail('审批选择无效');
    res.json(await reviewAccess.decide(identity(req), id(req.params.id), req.body.approved));
  });
  router.post('/topic-search', async (req, res) => {
    res.json(await (await topicSearchReady).search(identity(req), req.body?.query));
  });
  router.get('/status', async (_req, res) => {
    const data = await runtime.json('/v1/status');
    res.json(publicStatus(data));
  });
  router.get('/activity', async (req, res) =>
    res.json(publicActivity(await runtime.json(`/v1/activity?${activityQuery(req.query)}`)))
  );
  router.get('/recordings', async (req, res) =>
    res.json(publicList(await runtime.json(`/v1/recordings?${recordingQuery(req.query)}`)))
  );
  router.get('/recordings/:id', async (req, res) => {
    const recordingId = id(req.params.id);
    await reviewAccess.require(identity(req));
    const detail = publicDetail(await runtime.json(`/v1/recordings/${recordingId}`));
    // Historical material is reviewed lazily when opened, never swept on startup.
    void authorizeSummary()
      .then(() =>
        runtime.json('/v1/reviews/enqueue', {
          method: 'POST',
          body: JSON.stringify({ recordingIds: [recordingId] }),
        })
      )
      .catch(() => undefined);
    res.json(detail);
  });
  router.patch('/utterances/:id', async (req, res) => {
    await reviewAccess.require(identity(req));
    const body: Record<string, unknown> = {
      actorUserId: identity(req).userId,
      expectedVersion: integer(req.body?.expectedVersion, 0, Number.MAX_SAFE_INTEGER, '修订版本'),
    };
    if (req.body?.text !== undefined) body.text = text(req.body.text, 20_000, '转写文本');
    if (req.body?.person !== undefined) {
      body.person = text(req.body.person, 100, '说话人').trim();
      if (!body.person) throw fail('说话人不能为空');
    }
    if (req.body?.personId !== undefined)
      body.personId = req.body.personId === null ? null : id(req.body.personId);
    if (
      req.body?.text === undefined &&
      req.body?.person === undefined &&
      req.body?.personId === undefined
    )
      throw fail('请提供修订内容');
    res.json(
      publicUtterance(
        await runtime.json(`/v1/utterances/${id(req.params.id)}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        })
      )
    );
  });
  router.post('/cameras/:id/control', async (req, res) => {
    if (!['pause', 'resume'].includes(req.body?.action)) throw fail('控制动作无效');
    const commandId = id(req.body?.commandId);
    res.json(
      publicControl(
        await runtime.json(`/v1/cameras/${id(req.params.id)}/control`, {
          method: 'POST',
          body: JSON.stringify({ action: req.body.action, commandId }),
        })
      )
    );
  });
  router.post('/recordings/:id/retry', async (req, res) =>
    res.json(
      publicRecording(
        await runtime.json(`/v1/recordings/${id(req.params.id)}/retry`, {
          method: 'POST',
          body: '{}',
        })
      )
    )
  );
  router.get('/summaries/:date', async (req, res) => {
    const cameraId = req.query.camera_id ? id(req.query.camera_id) : null;
    const result = await (await summaryReady).get(summaryDate(req.params.date), cameraId);
    res.json(summaryView(result));
  });
  router.post('/summaries/:date', async (req, res) => {
    const cameraId = req.query.camera_id ? id(req.query.camera_id) : null;
    res
      .status(202)
      .json(
        summaryView(await (await summaryReady).request(summaryDate(req.params.date), cameraId))
      );
  });
  router.get('/speakers', async (_req, res) =>
    res.json(publicSpeakers(await runtime.json('/v1/speakers')))
  );
  router.post('/speakers', async (req, res) => {
    const name = text(req.body?.name, 100, '人物名称').trim();
    if (!name) throw fail('人物名称不能为空');
    const samples = speakerSamples(req.body?.samples, req.body?.confirmedSingleSpeaker);
    await reviewAccess.require(identity(req));
    res.status(201).json(
      publicSpeaker(
        await runtime.json('/v1/speakers', {
          method: 'POST',
          body: JSON.stringify({
            name,
            samples,
            confirmedSingleSpeaker: true,
            actorUserId: identity(req).userId,
          }),
        })
      )
    );
  });
  router.get('/speakers/:id/samples', async (req, res) => {
    res.json(
      publicSpeakerReferences(await runtime.json(`/v1/speakers/${id(req.params.id)}/samples`))
    );
  });
  router.delete('/speakers/:id/samples/:sampleId', async (req, res) => {
    const expectedVersion = integer(
      req.query.expectedVersion,
      1,
      Number.MAX_SAFE_INTEGER,
      '修订版本'
    );
    res.json(
      publicSpeaker(
        await runtime.json(`/v1/speakers/${id(req.params.id)}/samples/${id(req.params.sampleId)}`, {
          method: 'DELETE',
          body: JSON.stringify({ expectedVersion, actorUserId: identity(req).userId }),
        })
      )
    );
  });
  router.post('/speakers/:id/samples', async (req, res) => {
    const speakerId = id(req.params.id);
    const expectedVersion = speakerVersion(req.body?.expectedVersion);
    const samples = speakerSamples(req.body?.samples, req.body?.confirmedSingleSpeaker);
    await reviewAccess.require(identity(req));
    res.json(
      publicSpeaker(
        await runtime.json(`/v1/speakers/${speakerId}/samples`, {
          method: 'POST',
          body: JSON.stringify({
            expectedVersion,
            samples,
            confirmedSingleSpeaker: true,
            actorUserId: identity(req).userId,
          }),
        })
      )
    );
  });
  router.patch('/speakers/:id', async (req, res) => {
    const speakerId = id(req.params.id);
    const expectedVersion = speakerVersion(req.body?.expectedVersion);
    const color = req.body?.color;
    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color))
      throw fail('人物颜色需为六位十六进制色值');
    res.json(
      publicSpeaker(
        await runtime.json(`/v1/speakers/${speakerId}`, {
          method: 'PATCH',
          body: JSON.stringify({ expectedVersion, color, actorUserId: identity(req).userId }),
        })
      )
    );
  });
  router.delete('/speakers/:id', async (req, res) => {
    const expectedVersion = integer(
      req.query.expectedVersion,
      1,
      Number.MAX_SAFE_INTEGER,
      '修订版本'
    );
    await runtime.json(`/v1/speakers/${id(req.params.id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedVersion, actorUserId: identity(req).userId }),
    });
    res.json({ deleted: true });
  });

  async function transfer(
    req: Request,
    res: Response,
    path: string,
    exporting: boolean,
    body?: string
  ) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const headers: Record<string, string> = {};
      if (!exporting && !body && req.headers.range) {
        if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(req.headers.range))
          throw new VoiceHttpError(416, '请求的音频范围无效');
        headers.Range = req.headers.range;
      }
      const upstream = await runtime.request(
        path,
        {
          headers,
          signal: controller.signal,
          ...(body ? { method: 'POST', body } : req.method === 'HEAD' ? { method: 'HEAD' } : {}),
        },
        body ? 210_000 : 120_000
      );
      if (![200, 206].includes(upstream.status)) {
        await upstream.body?.cancel();
        if (!exporting && !body && upstream.status === 416) {
          const range = upstream.headers.get('content-range');
          if (range && /^bytes \*\/\d+$/.test(range)) res.setHeader('Content-Range', range);
          res.status(416).end();
          return;
        }
        if (body && upstream.status === 413)
          throw new VoiceHttpError(413, '这段对话超过单次播放大小限制');
        if (body && upstream.status === 429)
          throw new VoiceHttpError(429, '正在准备另一段录音，请稍后再试');
        throw workerError(upstream.status);
      }
      if (!upstream.body && req.method !== 'HEAD') throw workerError(502);
      res.status(upstream.status);
      const upstreamType = upstream.headers.get('content-type') ?? '';
      res.setHeader(
        'Content-Type',
        exporting
          ? req.query.format === 'jsonl'
            ? 'application/x-ndjson; charset=utf-8'
            : 'text/plain; charset=utf-8'
          : upstreamType.startsWith('audio/')
            ? upstreamType
            : 'application/octet-stream'
      );
      for (const header of ['content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      if (exporting)
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="voice-archive.${req.query.format}"`
        );
      if (req.method === 'HEAD') {
        await upstream.body?.cancel();
        res.end();
        return;
      }
      await pipeline(
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]),
        res
      );
    } finally {
      res.off('close', abort);
      controller.abort();
    }
  }
  router.get('/recordings/:id/audio', async (req, res) => {
    await reviewAccess.require(identity(req));
    await transfer(req, res, `/v1/recordings/${id(req.params.id)}/audio`, false);
  });
  router.get('/recordings/:id/stream', async (req, res) => {
    await reviewAccess.require(identity(req));
    await transfer(req, res, `/v1/recordings/${id(req.params.id)}/audio`, false);
  });
  router.post('/conversations/audio', async (req, res) => {
    const values = req.body?.recordingIds;
    if (!Array.isArray(values) || !values.length) throw fail('录音数量无效');
    if (values.length > 1024) throw new VoiceHttpError(413, '这段对话超过单次播放大小限制');
    const recordingIds = values.map(id);
    if (new Set(recordingIds).size !== recordingIds.length) throw fail('录音标识重复');
    await reviewAccess.require(identity(req));
    await transfer(req, res, '/v1/conversations/audio', false, JSON.stringify({ recordingIds }));
  });
  router.get('/export', async (req, res) => {
    const filters = Object.fromEntries(new URLSearchParams(recordingQuery(req.query, true)));
    await reviewAccess.names(identity(req));
    await transfer(
      req,
      res,
      '/v1/review-access/export',
      true,
      JSON.stringify({ filters, ...reviewAccess.context(identity(req)) })
    );
  });
  router.use((_req, res) => res.status(404).json({ error: '语音档案接口不存在' }));
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const known = error instanceof VoiceHttpError;
    res
      .status(known ? error.status : 500)
      .json({ error: known ? error.message : '语音档案请求失败' });
  });
  (input.app as unknown as { use(path: string, handler: RequestHandler): void }).use(
    '/voice/api',
    router
  );
  return runtime;
}
