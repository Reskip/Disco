import type {
  VoiceCamera,
  VoiceControlResult,
  VoiceEnabledStatus,
  VoiceRecording,
} from '@disco/core/types';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceCameraControl } from './VoiceCameraControl';
import { voiceShanghaiDate } from './VoiceDailySummaryCard';
import { VoicePage } from './VoicePage';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: {
      ...actual.voiceApi,
      status: vi.fn(),
      activity: vi.fn(),
      list: vi.fn(),
      speakers: vi.fn(),
      control: vi.fn(),
      summary: vi.fn(),
      topicSearch: vi.fn(),
      detail: vi.fn(),
      checkReviewAccess: vi.fn(),
    },
  };
});
const camera: VoiceCamera = {
  id: 'livingroom',
  name: '客厅',
  desiredState: 'paused',
  state: 'paused',
  lastAudioAt: null,
  error: null,
};
const status: VoiceEnabledStatus = {
  enabled: true,
  cameras: [camera, { ...camera, id: 'bedroom', name: '卧室' }],
  capabilities: { capture: true, asr: true, speakerMatching: false },
  usage: { date: voiceShanghaiDate(), submittedSeconds: 0 },
  queue: {},
  speakerMatchingStatus: 'unavailable',
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.status).mockResolvedValue(status);
  vi.mocked(voiceApi.checkReviewAccess).mockResolvedValue({ approved: true });
  vi.mocked(voiceApi.activity).mockResolvedValue({
    items: [{ date: voiceShanghaiDate(), count: 0 }],
  });
  vi.mocked(voiceApi.list).mockResolvedValue({ items: [], total: 0 });
  vi.mocked(voiceApi.speakers).mockResolvedValue({ available: false, items: [] });
  vi.mocked(voiceApi.summary).mockResolvedValue({
    date: voiceShanghaiDate(),
    timezone: 'Asia/Shanghai',
    cameraId: null,
    status: 'empty',
    version: 0,
    inputFingerprint: null,
    generatedAt: null,
    updatedAt: null,
    provider: null,
    summary: null,
    sources: [],
    coverage: { recordings: 0, completedRecordings: 0, pendingRecordings: 0, utterances: 0 },
    message: '',
    error: null,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('focused voice archive', () => {
  it('keeps home navigation for an unavailable account without fetching recordings', async () => {
    vi.mocked(voiceApi.status).mockResolvedValue({
      enabled: false,
      reason: 'not_available',
      message: '此账号尚未配置语音档案',
    });
    const home = vi.fn();
    render(<VoicePage mobile onGoHome={home} />);
    expect(await screen.findByText('此账号尚未配置语音档案')).toBeInTheDocument();
    expect(voiceApi.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '返回首页' }));
    expect(home).toHaveBeenCalledOnce();
  });
  it('does not invent an online camera while the NAS request fails', async () => {
    vi.mocked(voiceApi.status).mockRejectedValue(new Error('unavailable'));
    render(<VoicePage onGoHome={vi.fn()} />);
    expect(await screen.findByText('NAS 连接暂时不可用，正在自动重连。')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });
  it('lets a slow NAS request settle, shows its failure, then recovers on the next poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let reject: (cause: Error) => void = () => undefined;
    vi.mocked(voiceApi.status).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        })
    );
    const { unmount } = render(<VoicePage onGoHome={vi.fn()} />);
    const firstSignal = vi.mocked(voiceApi.status).mock.calls[0][0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(voiceApi.status).toHaveBeenCalledOnce();
    expect(firstSignal?.aborted).toBe(false);
    expect(screen.getByLabelText('正在连接语音档案')).toBeInTheDocument();

    await act(async () => {
      reject(new Error('NAS request timed out'));
    });
    expect(screen.getByText('NAS 连接暂时不可用，正在自动重连。')).toBeInTheDocument();
    expect(screen.queryByLabelText('正在连接语音档案')).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_999);
    });
    expect(voiceApi.status).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(voiceApi.status).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('NAS 连接暂时不可用，正在自动重连。')).not.toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(2);

    unmount();
    expect(vi.mocked(voiceApi.status).mock.calls[1][0]?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(voiceApi.status).toHaveBeenCalledTimes(2);
  });
  it('aborts a pending status request on unmount without scheduling a late retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let reject: (cause: Error) => void = () => undefined;
    vi.mocked(voiceApi.status).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        })
    );
    const { unmount } = render(<VoicePage onGoHome={vi.fn()} />);
    const signal = vi.mocked(voiceApi.status).mock.calls[0][0];
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      reject(new Error('late cancelled response'));
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(voiceApi.status).toHaveBeenCalledOnce();
  });
  it('waits for actual camera state after a switch request is acknowledged', async () => {
    let resolve: (value: VoiceControlResult) => void = () => undefined;
    vi.mocked(voiceApi.control).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const { rerender } = render(
      <VoiceCameraControl camera={camera} connected captureAvailable onRefresh={vi.fn()} />
    );
    fireEvent.click(screen.getByRole('switch', { name: '客厅采集' }));
    expect(screen.getByText('正在开启…')).toBeInTheDocument();
    await act(async () =>
      resolve({
        cameraId: camera.id,
        commandId: 'command-1',
        desiredState: 'recording',
        acknowledged: true,
      })
    );
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(screen.getByText('已暂停')).toBeInTheDocument();
    rerender(
      <VoiceCameraControl
        camera={{ ...camera, desiredState: 'recording', state: 'recording' }}
        connected
        captureAvailable
        onRefresh={vi.fn()}
      />
    );
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked());
    expect(screen.queryByText('正在开启…')).not.toBeInTheDocument();
  });
  it('reuses the command id when retrying an uncertain switch request', async () => {
    vi.mocked(voiceApi.control).mockRejectedValue(new Error('interrupted'));
    render(<VoiceCameraControl camera={camera} connected captureAvailable onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(await screen.findByRole('button', { name: '客厅重试采集请求' }));
    await waitFor(() => expect(voiceApi.control).toHaveBeenCalledTimes(2));
    expect(vi.mocked(voiceApi.control).mock.calls[0][2]).toBe(
      vi.mocked(voiceApi.control).mock.calls[1][2]
    );
  });
  async function openRecordings() {
    fireEvent.click(await screen.findByRole('tab', { name: '录音文件' }));
    return within(screen.getByRole('tabpanel', { name: '录音文件' }));
  }

  it('uses one daily scope for timeline and files, hiding recordings without text by default', async () => {
    render(<VoicePage mobile onGoHome={vi.fn()} />);
    await screen.findByText('当天还没有谈话');
    expect(screen.getByLabelText('近12周谈话日期')).toBeInTheDocument();
    expect(screen.queryByLabelText('谈话摄像头')).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(voiceApi.list).toHaveBeenCalledWith(
        expect.objectContaining({ has_text: true }),
        expect.any(AbortSignal)
      )
    );
    const previousDay = voiceShanghaiDate(new Date(Date.now() - 7 * 86400000));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${previousDay} `, 'u') }));
    await waitFor(() =>
      expect(voiceApi.summary).toHaveBeenLastCalledWith(
        previousDay,
        undefined,
        expect.any(AbortSignal)
      )
    );
    expect(voiceApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ date_from: previousDay, date_to: previousDay, has_text: true }),
      expect.any(AbortSignal)
    );
    fireEvent.click(screen.getByRole('tab', { name: '录音文件' }));
    expect(screen.queryByRole('switch', { name: '全部录音' })).not.toBeInTheDocument();
    expect(
      vi.mocked(voiceApi.list).mock.calls.every(([filters]) => filters.has_text === true)
    ).toBe(true);
  });
  it('merges adjacent speech across API pages and never presents nonspeech candidates', async () => {
    const row = (id: string, startedAt: string, state = 'completed'): VoiceRecording =>
      ({
        id,
        cameraId: 'bedroom',
        cameraName: '卧室',
        startedAt,
        durationSeconds: 4,
        state,
        utteranceCount: 1,
      }) as VoiceRecording;
    vi.mocked(voiceApi.list)
      .mockResolvedValueOnce({ items: [row('later', '2026-10-30T06:35:39Z')], total: 3 })
      .mockResolvedValueOnce({
        items: [
          row('earlier', '2026-10-30T06:35:32Z'),
          row('noise', '2026-10-30T05:32:00Z', 'not_speech'),
        ],
        total: 3,
      });
    render(<VoicePage onGoHome={vi.fn()} />);
    const files = await openRecordings();
    expect(await files.findAllByRole('button', { name: '卧室' })).toHaveLength(1);
    expect(voiceApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 1, has_text: true }),
      expect.any(AbortSignal)
    );
    expect(files.queryByText('13:32 · 卧室')).not.toBeInTheDocument();
    expect(files.queryByRole('button', { name: '客厅' })).not.toBeInTheDocument();
  });
  it('opens each room with only its own recordings and keeps person marking inside the transcript', async () => {
    const row = (
      id: string,
      cameraId: string,
      cameraName: string,
      second: number
    ): VoiceRecording =>
      ({
        id,
        cameraId,
        cameraName,
        startedAt: `2026-10-30T06:35:${second.toString().padStart(2, '0')}Z`,
        durationSeconds: 4,
        state: 'completed',
        utteranceCount: 1,
      }) as VoiceRecording;
    const recordings = [
      row('bedroom-first', 'bedroom', '卧室', 10),
      row('livingroom-first', 'livingroom', '客厅', 11),
      row('bedroom-second', 'bedroom', '卧室', 20),
    ];
    vi.mocked(voiceApi.list).mockResolvedValue({ items: recordings, total: recordings.length });
    vi.mocked(voiceApi.detail).mockImplementation(async (id) => ({
      recording: recordings.find((recording) => recording.id === id)!,
      utterances: [
        {
          id: `${id}-utterance`,
          recordingId: id,
          startSeconds: 0,
          endSeconds: 1,
          text: `${id}原话`,
          originalText: `${id}原话`,
          person: '未知',
          version: 1,
          speakerLocalId: null,
        },
      ],
    }));
    render(<VoicePage onGoHome={vi.fn()} />);
    const files = await openRecordings();
    expect(await files.findByRole('button', { name: '卧室' })).toBeInTheDocument();
    expect(files.getByRole('button', { name: '客厅' })).toBeInTheDocument();
    expect(files.queryByRole('button', { name: '标注人物' })).not.toBeInTheDocument();
    expect(files.queryByRole('button', { name: '原话与回听' })).not.toBeInTheDocument();

    fireEvent.click(files.getByRole('button', { name: '卧室' }));
    const bedroom = await screen.findByRole('dialog', { name: '卧室 · 原话与回听' });
    expect(await within(bedroom).findByText('bedroom-first原话')).toBeInTheDocument();
    expect(bedroom).toHaveAccessibleName('卧室 · 原话与回听');
    expect(await within(bedroom).findByText('bedroom-second原话')).toBeInTheDocument();
    expect(within(bedroom).queryByText('livingroom-first原话')).not.toBeInTheDocument();
    expect(vi.mocked(voiceApi.detail).mock.calls.map(([id]) => id)).toEqual([
      'bedroom-first',
      'bedroom-second',
    ]);
    expect(within(bedroom).getAllByRole('button', { name: '标记这句话' }).length).toBeGreaterThan(
      0
    );
    fireEvent.click(within(bedroom).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    vi.mocked(voiceApi.detail).mockClear();
    fireEvent.click(files.getByRole('button', { name: '客厅' }));
    const livingroom = await screen.findByRole('dialog', { name: '客厅 · 原话与回听' });
    expect(await within(livingroom).findByText('livingroom-first原话')).toBeInTheDocument();
    expect(livingroom).toHaveAccessibleName('客厅 · 原话与回听');
    expect(within(livingroom).queryByText('bedroom-first原话')).not.toBeInTheDocument();
    expect(vi.mocked(voiceApi.detail).mock.calls.map(([id]) => id)).toEqual(['livingroom-first']);
  }, 30_000);
  it('keeps people management and runtime details behind one entry without historical enrollment forms', async () => {
    render(<VoicePage onGoHome={vi.fn()} />);
    const manage = screen.getByRole('button', { name: '管理语音档案' });
    await waitFor(() => expect(manage).toBeEnabled());
    expect(voiceApi.speakers).toHaveBeenCalledOnce();
    expect(screen.queryByText('已标注人物')).not.toBeInTheDocument();
    fireEvent.click(manage);
    expect(await screen.findByText('已标注人物')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '登记参考音频' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '运行状态' })).toBeInTheDocument();
  });
  it('keeps exactly two main content tabs and includes both cameras in the daily recordings', async () => {
    render(<VoicePage onGoHome={vi.fn()} />);
    await screen.findByText('当天还没有谈话');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '今天的谈话',
      '录音文件',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '录音文件' }));
    expect(screen.getByRole('tab', { name: '录音文件' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() =>
      expect(voiceApi.list).toHaveBeenLastCalledWith(
        expect.objectContaining({
          date_from: voiceShanghaiDate(),
          date_to: voiceShanghaiDate(),
        }),
        expect.any(AbortSignal)
      )
    );
    expect(
      vi.mocked(voiceApi.list).mock.calls.every(([filters]) => filters.camera_id === undefined)
    ).toBe(true);
    expect(voiceApi.detail).not.toHaveBeenCalled();
  });
});
