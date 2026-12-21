import type { VoicePlaybackSession, VoiceRecording } from '@disco/core/types';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceConversationPlayer } from './VoiceConversationPlayer';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: {
      ...actual.voiceApi,
      audioStream: vi.fn(),
      audio: vi.fn(),
      conversationAudio: vi.fn(),
    },
  };
});
const recordings: VoiceRecording[] = [10, 20, 15].map((durationSeconds, index) => ({
  id: `recording-${index + 1}`,
  cameraId: 'living-room',
  cameraName: '客厅',
  startedAt: `2026-10-30T00:0${index}:00Z`,
  endedAt: `2026-10-30T00:0${index}:${durationSeconds}Z`,
  durationSeconds,
  state: 'completed',
  taskId: null,
  error: null,
  createdAt: '2026-10-30T00:00:00Z',
  utteranceCount: 1,
}));
const session = (id: string): VoicePlaybackSession => ({
  url: `https://disco.example/voice/api/recordings/${id}/stream`,
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
});
let play: ReturnType<typeof vi.spyOn>;
let load: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.mocked(voiceApi.audioStream).mockImplementation(async (id) => session(id));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function ready(id = 'recording-1') {
  await waitFor(() =>
    expect(screen.getByLabelText('录音播放器')).toHaveAttribute('src', session(id).url)
  );
  const audio = screen.getByLabelText('录音播放器') as HTMLAudioElement;
  fireEvent.loadedMetadata(audio);
  return audio;
}

describe('native streaming over one conversation timeline', () => {
  it('attaches a native credentialed stream and plays after metadata without downloading a blob', async () => {
    render(<VoiceConversationPlayer recordings={recordings} />);
    expect(screen.getByText('0:00 / 0:45')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    const audio = await ready();
    expect(audio).toHaveAttribute('crossorigin', 'use-credentials');
    expect(audio).toHaveAttribute('preload', 'metadata');
    expect(play).toHaveBeenCalledOnce();
    expect(voiceApi.audio).not.toHaveBeenCalled();
    expect(voiceApi.conversationAudio).not.toHaveBeenCalled();
    expect(vi.mocked(voiceApi.audioStream).mock.calls.map(([id]) => id)).toEqual([
      'recording-1',
      'recording-2',
    ]);
  });

  it('cancels authorization immediately and ignores a late grant', async () => {
    let resolve!: (value: VoicePlaybackSession) => void;
    vi.mocked(voiceApi.audioStream).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    render(<VoiceConversationPlayer recordings={recordings} />);
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    const signal = vi.mocked(voiceApi.audioStream).mock.calls[0][1];
    fireEvent.click(screen.getByRole('button', { name: '取消音频加载' }));
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve(session('recording-1')));
    expect(screen.getByLabelText('录音播放器')).not.toHaveAttribute('src');
    expect(play).not.toHaveBeenCalled();
  });

  it('maps seeks to local native time, preserving one accumulated slider', async () => {
    const onPosition = vi.fn();
    const { rerender } = render(
      <VoiceConversationPlayer
        recordings={recordings}
        seekRequest={{ sequence: 1, seconds: 12 }}
        onPosition={onPosition}
      />
    );
    const audio = await ready('recording-2');
    expect(audio.currentTime).toBe(2);
    audio.currentTime = 3;
    fireEvent.timeUpdate(audio);
    expect(onPosition).toHaveBeenLastCalledWith(13);
    Object.defineProperty(audio, 'readyState', { configurable: true, value: 1 });
    rerender(
      <VoiceConversationPlayer
        recordings={recordings}
        seekRequest={{ sequence: 2, seconds: 12 }}
        onPosition={onPosition}
      />
    );
    await waitFor(() => expect(audio.currentTime).toBe(2));
    expect(play).toHaveBeenCalledTimes(2);
    expect(voiceApi.audioStream).toHaveBeenCalledTimes(2);
  });

  it('advances automatically, using only the next small grant and releasing the prior stream', async () => {
    render(<VoiceConversationPlayer recordings={recordings} />);
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    const first = await ready();
    Object.defineProperty(first, 'ended', { configurable: true, value: true });
    fireEvent.ended(first);
    const second = await ready('recording-2');
    expect(second).not.toBe(first);
    expect(first).not.toHaveAttribute('src');
    expect(second.currentTime).toBe(0);
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '10');
    expect(screen.getAllByLabelText('录音播放器')).toHaveLength(1);
    expect(voiceApi.audioStream).toHaveBeenCalledTimes(3);
  });

  it('ignores a delayed native pause event from the preceding same-source seek', async () => {
    const { rerender } = render(
      <VoiceConversationPlayer recordings={recordings} seekRequest={{ sequence: 1, seconds: 2 }} />
    );
    const audio = await ready();
    Object.defineProperty(audio, 'readyState', { configurable: true, value: 1 });
    rerender(
      <VoiceConversationPlayer recordings={recordings} seekRequest={{ sequence: 2, seconds: 5 }} />
    );
    await waitFor(() => expect(audio.currentTime).toBe(5));
    const pauses = vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length;
    fireEvent.pause(audio);
    fireEvent.playing(audio);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(pauses);
    expect(screen.getByRole('button', { name: '暂停对话录音' })).toBeInTheDocument();
    Object.defineProperty(audio, 'ended', { configurable: true, value: true });
    fireEvent.ended(audio);
    await ready('recording-2');
  });

  it('keeps keyboard seeks paused and preserves buffered playback across metadata refresh', async () => {
    const { rerender, unmount } = render(<VoiceConversationPlayer recordings={recordings} />);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'End', keyCode: 35 });
    fireEvent.keyUp(slider, { key: 'End', keyCode: 35 });
    const audio = await ready('recording-3');
    expect(audio.currentTime).toBe(15);
    expect(play).not.toHaveBeenCalled();
    rerender(
      <VoiceConversationPlayer recordings={recordings.map((r) => ({ ...r, utteranceCount: 2 }))} />
    );
    expect(screen.getByLabelText('录音播放器')).toBe(audio);
    expect(audio.currentTime).toBe(15);
    const loads = load.mock.calls.length;
    unmount();
    expect(audio).not.toHaveAttribute('src');
    expect(load.mock.calls.length).toBeGreaterThan(loads);
  });

  it('renews a failed native stream once and resumes the same local time', async () => {
    render(<VoiceConversationPlayer recordings={recordings.slice(0, 1)} />);
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    const first = await ready();
    first.currentTime = 4;
    fireEvent.timeUpdate(first);
    fireEvent.error(first);
    await waitFor(() => expect(voiceApi.audioStream).toHaveBeenCalledTimes(2));
    const recovered = await ready();
    expect(recovered).not.toBe(first);
    expect(recovered.currentTime).toBe(4);
    expect(play).toHaveBeenCalledTimes(2);
    fireEvent.error(recovered);
    expect(await screen.findByText('录音暂时无法播放，请重试。')).toBeInTheDocument();
    expect(voiceApi.audioStream).toHaveBeenCalledTimes(2);
  });

  it('keeps pause buffers but refreshes an expired grant before resume', async () => {
    render(<VoiceConversationPlayer recordings={recordings.slice(0, 1)} />);
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    const first = await ready();
    first.currentTime = 4;
    fireEvent.timeUpdate(first);
    fireEvent.click(screen.getByRole('button', { name: '暂停对话录音' }));
    expect(first).toHaveAttribute('src', session('recording-1').url);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 960_000);
    fireEvent.click(screen.getByRole('button', { name: '播放对话录音' }));
    await waitFor(() => expect(voiceApi.audioStream).toHaveBeenCalledTimes(2));
    const resumed = await ready();
    expect(resumed.currentTime).toBe(4);
  });

  it('rejects stale conversation grants and handles browser autoplay refusal', async () => {
    let resolve!: (value: VoicePlaybackSession) => void;
    vi.mocked(voiceApi.audioStream).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const { rerender } = render(
      <VoiceConversationPlayer
        recordings={recordings.slice(0, 1)}
        seekRequest={{ sequence: 1, seconds: 2 }}
      />
    );
    const signal = vi.mocked(voiceApi.audioStream).mock.calls[0][1];
    play.mockRejectedValueOnce(new Error('denied'));
    rerender(
      <VoiceConversationPlayer
        recordings={recordings.slice(1, 2)}
        seekRequest={{ sequence: 2, seconds: 3 }}
      />
    );
    const audio = await ready('recording-2');
    expect(signal?.aborted).toBe(true);
    await act(async () => resolve(session('recording-1')));
    expect(audio).toHaveAttribute('src', session('recording-2').url);
    expect(await screen.findByText('音频已就绪，请点击播放。')).toBeInTheDocument();
  });
});
