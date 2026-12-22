import { isIP } from 'node:net';

export interface VoiceConfig {
  workerUrl: string;
  workerToken: string;
  ownerTenantId: string;
  allowedUserIds: readonly string[];
  reviewApproverUserIds?: readonly string[];
}

/** An operator-owned endpoint, never taken from a browser request. */
export function readVoiceConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig | null {
  const workerUrl = env.DISCO_VOICE_WORKER_URL?.trim();
  const workerToken = env.DISCO_VOICE_WORKER_TOKEN?.trim();
  const ownerTenantId = env.DISCO_VOICE_OWNER_TENANT_ID?.trim();
  const allowedUserIds = [
    ...new Set(
      (env.DISCO_VOICE_ALLOWED_USER_IDS ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    ),
  ];
  if (
    !workerUrl ||
    !workerToken ||
    !ownerTenantId ||
    !allowedUserIds.length ||
    allowedUserIds.length > 64 ||
    allowedUserIds.some((value) => !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) ||
    workerToken.length < 32
  )
    return null;
  try {
    const url = new URL(workerUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      return null;
    // LAN HTTP is intentional. Host names are disallowed to prevent a changed
    // DNS answer from receiving the NAS capability; HTTPS may use a host name.
    const ip = url.hostname.replace(/^\[|\]$/g, '');
    const privateV4 = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
    if (url.protocol === 'http:' && !(isIP(ip) && (privateV4 || ip === '::1'))) return null;
    const reviewApproverUserIds = (env.DISCO_VOICE_REVIEW_APPROVER_USER_IDS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return {
      workerUrl: url.origin,
      workerToken,
      ownerTenantId,
      allowedUserIds,
      reviewApproverUserIds,
    };
  } catch {
    return null;
  }
}

export class VoiceHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function ownsVoice(config: VoiceConfig | null, tenantId: string, userId: string): boolean {
  return !!config && config.ownerTenantId === tenantId && config.allowedUserIds.includes(userId);
}

/** Never return worker diagnostics, addresses or credentials to a browser. */
export function workerError(status: number): VoiceHttpError {
  const messages: Record<number, string> = {
    400: '语音档案请求参数无效',
    403: '回看需要两位审批人都同意',
    404: '语音档案不存在',
    409: '记录已更新或当前状态不允许此操作，请刷新后重试',
    413: '请求过大',
    416: '请求的音频范围无效',
    422: '当前功能尚未配置，或记录不满足处理条件',
    429: '已达到处理限额，请稍后再试',
    501: '此功能尚未实现',
    503: 'NAS 语音服务暂时不可用',
  };
  return new VoiceHttpError(
    messages[status] ? status : 502,
    messages[status] ?? 'NAS 语音服务请求失败'
  );
}

const referenceErrors: Readonly<Record<string, string>> = {
  sample_multiple_speakers: '这段参考包含多个说话人，请选择只含该人物讲话的片段。',
  sample_speech_too_short: '这段参考的有效人声不足 3 秒，请换一段或扩大选区。',
  sample_range_invalid: '声纹参考需为录音内连续 5–30 秒，请调整选区。',
  reference_limit: '每人最多保留 20 段声纹参考，请减少新增数量，或先在管理中删除旧参考。',
};

export class VoiceRuntime {
  constructor(
    public readonly config: VoiceConfig | null,
    private readonly fetcher = fetch
  ) {}

  async request(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
    if (!this.config) throw new VoiceHttpError(503, '语音档案尚未配置');
    if (!path.startsWith('/v1/') || path.includes('..') || path.includes('\\'))
      throw new VoiceHttpError(400, '请求路径无效');
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.config.workerToken}`);
    headers.set('Accept', 'application/json');
    if (init.body) headers.set('Content-Type', 'application/json');
    try {
      return await this.fetcher(`${this.config.workerUrl}${path}`, {
        ...init,
        headers,
        redirect: 'error',
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new VoiceHttpError(503, 'NAS 语音服务暂时不可用');
    }
  }

  async json(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.request(path, init);
    if (!response.ok) {
      // Only translate closed reason codes on reference writes. Never reflect
      // a worker's raw error text, paths or native-model diagnostics.
      const reason =
        response.status === 422 &&
        (init.method ?? 'GET').toUpperCase() === 'POST' &&
        /^\/v1\/speakers(?:\/[a-zA-Z0-9_-]+\/samples)?$/.test(path)
          ? response.headers.get('X-Disco-Voice-Error')
          : null;
      // Releasing a failed response must not block the caller's error path.
      void response.body?.cancel().catch(() => undefined);
      if (reason && Object.hasOwn(referenceErrors, reason))
        throw new VoiceHttpError(422, referenceErrors[reason]);
      throw workerError(response.status);
    }
    // Non-summary metadata remains bounded. Daily archives have no aggregate
    // byte quota; model requests are split separately into small batches.
    const reader = response.body?.getReader();
    if (!reader) throw workerError(502);
    let size = 0;
    const method = (init.method ?? 'GET').toUpperCase();
    const dailySummary =
      (method === 'GET' &&
        /^\/v1\/(summaries|summary-source)\/\d{4}-\d{2}-\d{2}(?:\?|$)/.test(path)) ||
      (method === 'PUT' && /^\/v1\/summaries\/\d{4}-\d{2}-\d{2}(?:\?|$)/.test(path));
    const maximumBytes = dailySummary ? Number.POSITIVE_INFINITY : 4 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximumBytes) {
          await reader.cancel();
          throw workerError(502);
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch (error) {
      if (dailySummary && process.env.DISCO_VOICE_SUMMARY_TRACE === 'true')
        console.info(
          '[voice-summary-http]',
          JSON.stringify({
            receivedBytes: size,
            expectedBytes: response.headers.get('content-length'),
            error: error instanceof Error ? error.name : 'unknown',
          })
        );
      if (error instanceof VoiceHttpError) throw error;
      throw workerError(502);
    } finally {
      reader.releaseLock();
    }
  }
}
