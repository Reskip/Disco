import type {
  VoiceActivity,
  VoiceControlResult,
  VoiceDailySummaryView,
  VoicePlaybackSession,
  VoiceRecordingDetail,
  VoiceRecordingFilters,
  VoiceRecordingList,
  VoiceReviewRequest,
  VoiceReviewRequests,
  VoiceSpeaker,
  VoiceSpeakerColorPatch,
  VoiceSpeakerEnrollment,
  VoiceSpeakerReferences,
  VoiceSpeakerSamplesAppend,
  VoiceSpeakers,
  VoiceStatus,
  VoiceTopicSearchResult,
  VoiceUtterance,
  VoiceUtterancePatch,
} from '@disco/core/types';
import { getDaemonUrl } from '../../config/daemon';
import { authenticatedFetch } from '../../utils/authenticatedFetch';

const endpoint = (path: string) => `${getDaemonUrl().replace(/\/$/u, '')}/voice/api${path}`;

export async function voiceResponse(path: string, init?: RequestInit): Promise<Response> {
  const response = await authenticatedFetch(endpoint(path), {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const message =
      response.status === 409
        ? path.startsWith('/utterances/')
          ? '这句话已有新修改。请保留草稿，重新加载后再合并修改。'
          : path.startsWith('/speakers/')
            ? typeof body?.message === 'string'
              ? body.message
              : typeof body?.error === 'string' && /[\u4e00-\u9fff]/u.test(body.error)
                ? body.error
                : '人物档案已更新，请刷新人物列表后再操作。'
            : '总结状态已变化，请刷新后重试。'
        : response.status === 401
          ? '登录状态已过期，请重新登录。'
          : response.status === 403
            ? '当前账号没有操作语音档案的权限。'
            : typeof body?.message === 'string'
              ? body.message
              : typeof body?.error === 'string'
                ? body.error
                : `语音档案请求失败（${response.status}）`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return response;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await voiceResponse(path, init)).json() as Promise<T>;
}

export interface VoiceAudioProgress {
  loaded: number;
  total: number | null;
}

// A source clip is small; bound its transfer independently of the conversation length.
export const VOICE_AUDIO_MAX_BYTES = 24 * 1024 * 1024;

async function audioBlob(
  path: string,
  signal?: AbortSignal,
  onProgress?: (progress: VoiceAudioProgress) => void
): Promise<Blob> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stall: ReturnType<typeof setTimeout> | undefined;
  const cancelled = () =>
    controller.signal.reason instanceof Error
      ? controller.signal.reason
      : new DOMException('已取消加载', 'AbortError');
  let rejectAbort: (reason: Error) => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    rejectAbort(cancelled());
    void reader?.cancel().catch(() => undefined);
  };
  controller.signal.addEventListener('abort', abort, { once: true });
  const forwardAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', forwardAbort, { once: true });
  const deadline = setTimeout(() => controller.abort(new Error('录音加载超时，请重试。')), 30_000);
  const resetStall = () => {
    clearTimeout(stall);
    stall = setTimeout(() => controller.abort(new Error('录音传输停滞，请重试。')), 10_000);
  };
  try {
    const responsePromise = voiceResponse(path, { signal: controller.signal });
    if (signal?.aborted) forwardAbort();
    const response = await Promise.race([responsePromise, aborted]);
    const announced = Number(response.headers.get('content-length'));
    const total = Number.isSafeInteger(announced) && announced > 0 ? announced : null;
    if (total !== null && total > VOICE_AUDIO_MAX_BYTES)
      throw new Error('这段录音超出单次加载大小。');
    onProgress?.({ loaded: 0, total });
    resetStall();
    if (!response.body) {
      const blob = await Promise.race([response.blob(), aborted]);
      if (blob.size > VOICE_AUDIO_MAX_BYTES) throw new Error('这段录音超出单次加载大小。');
      onProgress?.({ loaded: blob.size, total: blob.size });
      return blob;
    }
    reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (controller.signal.aborted) throw cancelled();
      if (done) break;
      loaded += value.byteLength;
      if (loaded > VOICE_AUDIO_MAX_BYTES) throw new Error('这段录音超出单次加载大小。');
      chunks.push(value.slice().buffer);
      onProgress?.({ loaded, total });
      resetStall();
    }
    onProgress?.({ loaded, total: loaded });
    return new Blob(chunks, { type: response.headers.get('content-type') || 'audio/flac' });
  } finally {
    clearTimeout(deadline);
    clearTimeout(stall);
    signal?.removeEventListener('abort', forwardAbort);
    controller.signal.removeEventListener('abort', abort);
    controller.abort();
    void reader?.cancel().catch(() => undefined);
  }
}

export function voiceQuery(filters: VoiceRecordingFilters): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return query.toString();
}

export const voiceApi = {
  status: (signal?: AbortSignal) => request<VoiceStatus>('/status', { signal }),
  activity: (dateFrom: string, dateTo: string, signal?: AbortSignal) =>
    request<VoiceActivity>(
      `/activity?${new URLSearchParams({ date_from: dateFrom, date_to: dateTo })}`,
      { signal }
    ),
  list: (filters: VoiceRecordingFilters, signal?: AbortSignal) =>
    request<VoiceRecordingList>(`/recordings?${voiceQuery(filters)}`, { signal }),
  detail: (id: string, signal?: AbortSignal) =>
    request<VoiceRecordingDetail>(`/recordings/${encodeURIComponent(id)}`, { signal }),
  reviewAccess: (signal?: AbortSignal) =>
    request<VoiceReviewRequests>('/review-access', { signal }),
  checkReviewAccess: (signal?: AbortSignal) =>
    request<{ approved: boolean }>('/review-access/check', {
      method: 'POST',
      body: '{}',
      signal,
    }),
  requestReviewAccess: () =>
    request<VoiceReviewRequest>('/review-access', {
      method: 'POST',
      body: '{}',
    }),
  decideReviewAccess: (id: string, approved: boolean) =>
    request<VoiceReviewRequest>(`/review-access/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }),
  audio: (id: string, signal?: AbortSignal, onProgress?: (progress: VoiceAudioProgress) => void) =>
    audioBlob(`/recordings/${encodeURIComponent(id)}/audio`, signal, onProgress),
  audioStream: async (id: string, signal?: AbortSignal): Promise<VoicePlaybackSession> => {
    const path = `/recordings/${encodeURIComponent(id)}`;
    const session = await request<VoicePlaybackSession>(`${path}/playback-session`, {
      method: 'POST',
      body: '{}',
      credentials: 'include',
      signal,
    });
    const expected = new URL(endpoint(`${path}/stream`));
    const url = new URL(session.url, expected);
    if (
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      !Number.isFinite(Date.parse(session.expiresAt)) ||
      Date.parse(session.expiresAt) <= Date.now()
    )
      throw new Error('录音播放地址无效，请重试。');
    return { url: url.href, expiresAt: session.expiresAt };
  },
  conversationAudio: async (recordingIds: string[], signal?: AbortSignal) =>
    (
      await voiceResponse('/conversations/audio', {
        method: 'POST',
        body: JSON.stringify({ recordingIds }),
        signal,
      })
    ).blob(),
  control: (id: string, action: 'pause' | 'resume', commandId: string) =>
    request<VoiceControlResult>(`/cameras/${encodeURIComponent(id)}/control`, {
      method: 'POST',
      body: JSON.stringify({ action, commandId }),
    }),
  save: (id: string, patch: VoiceUtterancePatch) =>
    request<VoiceUtterance>(`/utterances/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  retry: (id: string) =>
    request<unknown>(`/recordings/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: '{}',
    }),
  speakers: (signal?: AbortSignal) => request<VoiceSpeakers>('/speakers', { signal }),
  speakerReferences: (id: string, signal?: AbortSignal) =>
    request<VoiceSpeakerReferences>(`/speakers/${encodeURIComponent(id)}/samples`, { signal }),
  deleteSpeakerReference: (id: string, sampleId: string, version: number) =>
    request<VoiceSpeaker>(
      `/speakers/${encodeURIComponent(id)}/samples/${encodeURIComponent(sampleId)}?expectedVersion=${version}`,
      { method: 'DELETE' }
    ),
  enrollSpeaker: (enrollment: VoiceSpeakerEnrollment) =>
    request<VoiceSpeaker>('/speakers', { method: 'POST', body: JSON.stringify(enrollment) }),
  addSpeakerSamples: (id: string, append: VoiceSpeakerSamplesAppend) =>
    request<VoiceSpeaker>(`/speakers/${encodeURIComponent(id)}/samples`, {
      method: 'POST',
      body: JSON.stringify(append),
    }),
  updateSpeakerColor: (id: string, patch: VoiceSpeakerColorPatch) =>
    request<VoiceSpeaker>(`/speakers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSpeaker: (id: string, version: number) =>
    request<{ deleted: true }>(`/speakers/${encodeURIComponent(id)}?expectedVersion=${version}`, {
      method: 'DELETE',
    }),
  summary: (date: string, cameraId?: string, signal?: AbortSignal) => {
    const query = cameraId ? `?${new URLSearchParams({ camera_id: cameraId })}` : '';
    return request<VoiceDailySummaryView>(`/summaries/${encodeURIComponent(date)}${query}`, {
      signal,
    });
  },
  topicSearch: (query: string, signal?: AbortSignal) =>
    request<VoiceTopicSearchResult>('/topic-search', {
      method: 'POST',
      body: JSON.stringify({ query }),
      signal,
    }),
  export: async (format: 'txt' | 'jsonl', filters: VoiceRecordingFilters) => {
    // Export the filtered result set, not just the currently visible page.
    const query = voiceQuery({ ...filters, offset: 0, limit: 10000 });
    const response = await voiceResponse(`/export?${query}&format=${format}`);
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `语音档案-${new Date().toISOString().slice(0, 10)}.${format}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  },
};

export function voiceError(error: unknown): string {
  return error instanceof Error ? error.message : '请求未完成，请稍后重试。';
}

export function voiceDuration(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

export function voiceDate(value: string | null): string {
  if (!value) return '暂无记录';
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? '时间未知'
    : date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

export function voiceTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? '时间未知'
    : date.toLocaleTimeString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      });
}

export function voiceState(state: string): string {
  return (
    (
      {
        recording: '正在监听',
        capturing: '正在录音',
        listening: '正在监听',
        paused: '已暂停',
        starting: '正在连接',
        connecting: '正在连接',
        reconnecting: '正在重连',
        queued: '等待识别',
        pending: '等待识别',
        submitting: '正在提交',
        submitted: '已提交',
        processing: '正在识别',
        completed: '已识别',
        failed: '处理失败',
        error: '设备异常',
        submission_unknown: '提交状态待核对',
        result_unknown: '识别结果待核对',
        waiting_configuration: '等待配置',
        recorded: '已保存录音',
        offline: '离线',
        stopped: '已停止',
        saved: '录音已保存',
        not_speech: '未检测到讲话，未送转写',
        uploading: '正在上传识别片段',
        upload_failed: '上传失败',
      } as Record<string, string>
    )[state] ?? '状态待确认'
  );
}
