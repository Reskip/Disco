import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceReferencePreview } from './VoiceReferencePreview';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return { ...actual, voiceApi: { ...actual.voiceApi, audio: vi.fn(), audioStream: vi.fn() } };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.mocked(voiceApi.audioStream).mockResolvedValue({
    url: '/voice/api/recordings/recording-1/stream',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  });
});
describe('speaker reference preview', () => {
  it('streams on demand and bounds playback and its progress bar to the reference interval', async () => {
    const { unmount } = render(
      <VoiceReferencePreview recordingId="recording-1" startSeconds={5} endSeconds={15} />
    );
    expect(voiceApi.audio).not.toHaveBeenCalled();
    expect(voiceApi.audioStream).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    const audio = (await screen.findByLabelText('参考片段播放器')) as HTMLAudioElement;
    expect(voiceApi.audioStream).toHaveBeenCalledWith('recording-1', expect.any(AbortSignal));
    expect(voiceApi.audio).not.toHaveBeenCalled();
    expect(audio.src).toContain('/recording-1/stream');
    Object.defineProperty(audio, 'readyState', { value: 4 });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(5);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    audio.currentTime = 13;
    fireEvent.timeUpdate(audio);
    expect(screen.getByRole('slider', { name: '参考音频进度' })).toHaveAttribute(
      'aria-valuenow',
      '8'
    );
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '10');
    fireEvent.keyDown(screen.getByRole('slider'), {
      key: 'Home',
      code: 'Home',
      keyCode: 36,
      which: 36,
    });
    expect(audio.currentTime).toBe(5);
    audio.currentTime = 15;
    fireEvent.timeUpdate(audio);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
    unmount();
    await waitFor(() => expect(audio).not.toHaveAttribute('src'));
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalled();
  });
  it('stops the previous reference when another is selected', async () => {
    const props = { recordingId: 'recording-1', startSeconds: 5, endSeconds: 15 };
    const { rerender } = render(<VoiceReferencePreview {...props} active />);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    const audio = await screen.findByLabelText('参考片段播放器');
    fireEvent.loadedMetadata(audio);
    fireEvent.playing(audio);
    rerender(<VoiceReferencePreview {...props} active={false} />);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument();
  });
  it('aborts when the reference changes and ignores a late response', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof voiceApi.audioStream>>) => void;
    vi.mocked(voiceApi.audioStream).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const { rerender } = render(
      <VoiceReferencePreview recordingId="recording-1" startSeconds={5} endSeconds={15} />
    );
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    const signal = vi.mocked(voiceApi.audioStream).mock.calls[0][1];
    rerender(<VoiceReferencePreview recordingId="recording-2" startSeconds={0} endSeconds={8} />);
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      resolve({ url: '/old-stream', expiresAt: new Date(Date.now() + 900_000).toISOString() })
    );
    expect(screen.queryByLabelText('参考片段播放器')).not.toBeInTheDocument();
  });
  it('ends a stalled authorization instead of spinning forever', async () => {
    vi.useFakeTimers();
    vi.mocked(voiceApi.audioStream).mockImplementationOnce(() => new Promise(() => undefined));
    render(<VoiceReferencePreview recordingId="recording-1" startSeconds={5} endSeconds={15} />);
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await act(async () => vi.advanceTimersByTimeAsync(15_001));
    expect(screen.getByText('录音连接超时，请重试。')).toBeInTheDocument();
  });
});
