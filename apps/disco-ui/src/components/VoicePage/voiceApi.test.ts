// biome-ignore-all lint/plugin/noHardcodedColorLiteral: API fixtures preserve user-selected identity colors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/authenticatedFetch';
import { VOICE_AUDIO_MAX_BYTES, voiceApi, voiceQuery } from './voiceApi';

vi.mock('../../config/daemon', () => ({ getDaemonUrl: () => 'https://disco.example/' }));
vi.mock('../../utils/authenticatedFetch', () => ({ authenticatedFetch: vi.fn() }));

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.useRealTimers());

describe('voice authenticated API', () => {
  it('mints a scoped cookie session and resolves only its same-service media URL', async () => {
    const expiresAt = new Date(Date.now() + 900000).toISOString();
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ url: '/voice/api/recordings/recording-1/stream', expiresAt }))
    );
    const controller = new AbortController();
    expect(await voiceApi.audioStream('recording-1', controller.signal)).toEqual({
      url: 'https://disco.example/voice/api/recordings/recording-1/stream',
      expiresAt,
    });
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://disco.example/voice/api/recordings/recording-1/playback-session',
      expect.objectContaining({ method: 'POST', credentials: 'include', signal: controller.signal })
    );
  });

  it.each([
    'https://other.example/voice/api/recordings/recording-1/stream',
    '/voice/api/recordings/other/stream',
    '/voice/api/recordings/recording-1/stream?token=secret',
  ])('rejects an unsafe native playback URL %s', async (url) => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ url, expiresAt: new Date(Date.now() + 900000).toISOString() }))
    );
    await expect(voiceApi.audioStream('recording-1')).rejects.toThrow('播放地址无效');
  });

  it('rejects an expired media authorization', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          url: '/voice/api/recordings/recording-1/stream',
          expiresAt: '2000-01-01T00:00:00Z',
        })
      )
    );
    await expect(voiceApi.audioStream('recording-1')).rejects.toThrow('播放地址无效');
  });
  it('retrieves playback bytes through authenticatedFetch without credentials in the URL', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response('synthetic audio'));
    expect((await voiceApi.audio('recording-1')).size).toBe(15);
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://disco.example/voice/api/recordings/recording-1/audio',
      expect.any(Object)
    );
  });

  it('reports actual streamed bytes and keeps unknown content length indeterminate', async () => {
    const progress = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(stream));
    const blob = await voiceApi.audio('recording-1', undefined, progress);
    expect(blob.size).toBe(4);
    expect(progress.mock.calls.map(([value]) => value)).toEqual([
      { loaded: 0, total: null },
      { loaded: 2, total: null },
      { loaded: 4, total: null },
      { loaded: 4, total: 4 },
    ]);
  });

  it('enforces a total request deadline even before headers arrive', async () => {
    vi.useFakeTimers();
    vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(() => undefined));
    const done = expect(voiceApi.audio('recording-1')).rejects.toThrow('录音加载超时');
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('cancels a stalled response body instead of waiting indefinitely', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(body));
    const done = expect(voiceApi.audio('recording-1')).rejects.toThrow('录音传输停滞');
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('aborts an in-progress body and rejects an oversized clip before buffering it', async () => {
    const controller = new AbortController();
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new ReadableStream()));
    const done = expect(voiceApi.audio('recording-1', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    controller.abort();
    await done;
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response('', { headers: { 'content-length': String(VOICE_AUDIO_MAX_BYTES + 1) } })
    );
    await expect(voiceApi.audio('recording-2')).rejects.toThrow('超出单次加载大小');
    expect(vi.mocked(authenticatedFetch).mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

  it('sends the version with corrections and reports conflicts without overwriting', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'conflict' }),
    } as Response);
    await expect(
      voiceApi.save('utterance-1', { expectedVersion: 7, text: '修正文', person: 'A' })
    ).rejects.toThrow('保留草稿');
    expect(authenticatedFetch).toHaveBeenCalledWith(
      expect.stringContaining('/utterances/utterance-1'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ expectedVersion: 7, text: '修正文', person: 'A' }),
      })
    );
  });

  it('shows the backend error and preserves Chinese filter text', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'NAS 语音服务暂时不可用' }),
    } as Response);
    await expect(voiceApi.status()).rejects.toThrow('NAS 语音服务暂时不可用');
    expect(
      new URLSearchParams(
        voiceQuery({ q: '晚饭', offset: 0, person: 'A', camera_id: undefined })
      ).get('q')
    ).toBe('晚饭');
  });

  it('reads an automatic timeline in its selected date and camera scope', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'queued' }),
    } as Response);
    await voiceApi.summary('2026-10-30', 'livingroom');
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://disco.example/voice/api/summaries/2026-10-30?camera_id=livingroom',
      expect.any(Object)
    );
    expect(vi.mocked(authenticatedFetch).mock.calls[0][1]?.method).toBeUndefined();
  });

  it('sends a natural-language topic to the agent endpoint without restricting it to the daily view', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'empty' }),
    } as Response);
    await voiceApi.topicSearch('之前聊过哪些NAS扩容方案？');
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://disco.example/voice/api/topic-search',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ query: '之前聊过哪些NAS扩容方案？' }),
      })
    );
    expect(new URLSearchParams(voiceQuery({ has_text: true })).get('has_text')).toBe('true');
  });

  it('sends the displayed speaker version and gives a relevant conflict message', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'conflict' }),
    } as Response);
    await expect(voiceApi.deleteSpeaker('person-1', 4)).rejects.toThrow('人物档案已更新');
    expect(authenticatedFetch).toHaveBeenCalledWith(
      'https://disco.example/voice/api/speakers/person-1?expectedVersion=4',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('appends references and changes colors with explicit profile versions', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'person/a' }),
    } as Response);
    const append = {
      expectedVersion: 4,
      samples: [{ recordingId: 'recording-1', startSeconds: 5, endSeconds: 15 }],
      confirmedSingleSpeaker: true as const,
    };
    await voiceApi.addSpeakerSamples('person/a', append);
    expect(authenticatedFetch).toHaveBeenLastCalledWith(
      'https://disco.example/voice/api/speakers/person%2Fa/samples',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(append) })
    );
    await voiceApi.updateSpeakerColor('person/a', { expectedVersion: 5, color: '#336699' });
    expect(authenticatedFetch).toHaveBeenLastCalledWith(
      'https://disco.example/voice/api/speakers/person%2Fa',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ expectedVersion: 5, color: '#336699' }),
      })
    );
  });

  it('preserves an actionable duplicate-reference conflict from the server', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: '该参考区间已添加，请选择其他录音或区间' }),
    } as Response);
    await expect(
      voiceApi.addSpeakerSamples('person-1', {
        expectedVersion: 4,
        samples: [],
        confirmedSingleSpeaker: true,
      })
    ).rejects.toThrow('该参考区间已添加');
  });

  it('reads the combined activity range without camera filtering', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    } as Response);
    await voiceApi.activity('2026-08-10', '2026-10-30');
    expect(authenticatedFetch).toHaveBeenLastCalledWith(
      'https://disco.example/voice/api/activity?date_from=2026-08-10&date_to=2026-10-30',
      expect.any(Object)
    );
  });
});
