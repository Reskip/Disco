// biome-ignore-all lint/plugin/noHardcodedColorLiteral: Identity fixtures exercise user-selected profile colors.
import type { VoiceRecordingDetail, VoiceSpeaker } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecordingDrawer } from './VoiceRecordingDrawer';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: {
      ...actual.voiceApi,
      detail: vi.fn(),
      audio: vi.fn(),
      audioStream: vi.fn(),
      conversationAudio: vi.fn(),
      save: vi.fn(),
    },
  };
});

const detail: VoiceRecordingDetail = {
  recording: {
    id: 'recording-1',
    cameraId: 'camera-1',
    cameraName: '客厅',
    startedAt: '2026-10-30T00:00:00Z',
    endedAt: '2026-10-30T00:00:10Z',
    durationSeconds: 10,
    state: 'completed',
    taskId: null,
    error: null,
    createdAt: '2026-10-30T00:00:00Z',
    utteranceCount: 1,
  },
  utterances: [
    {
      id: 'utterance-1',
      recordingId: 'recording-1',
      startSeconds: 1,
      endSeconds: 5,
      text: '原文',
      originalText: '原文',
      person: '未知',
      version: 1,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.detail).mockResolvedValue(detail);
  vi.mocked(voiceApi.audioStream).mockImplementation(async (id) => ({
    url: `https://disco.example/voice/api/recordings/${id}/stream`,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function playbackReady(id = 'recording-1') {
  await waitFor(() =>
    expect(screen.getByLabelText('录音播放器')).toHaveAttribute(
      'src',
      `https://disco.example/voice/api/recordings/${id}/stream`
    )
  );
  return screen.getByLabelText('录音播放器') as HTMLAudioElement;
}

async function openCorrection(text: string) {
  fireEvent.contextMenu(await screen.findByText(text));
  fireEvent.click(await screen.findByRole('menuitem', { name: /修正原文/ }));
}

describe('voice recording review', () => {
  it('keeps message chrome minimal and opens correction from the keyboard context menu', async () => {
    render(
      <VoiceRecordingDrawer
        id="recording-1"
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onAnnotate={vi.fn()}
      />
    );
    const bubble = await screen.findByLabelText('对话原文');
    expect(screen.queryByText('未知')).not.toBeInTheDocument();
    expect(screen.queryByText('0:01–0:05')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /修正/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '播放这句话' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '标记这句话' })).toBeEnabled();
    fireEvent.keyDown(bubble, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: /修正原文/ }));
    expect(screen.getByLabelText('修正文本')).toHaveValue('原文');
  });

  it('colors labeled text by profile ID and exposes annotation beside each utterance', async () => {
    const people: VoiceSpeaker[] = [
      {
        id: 'person-a',
        name: 'A',
        color: '#336699',
        sampleCount: 2,
        version: 1,
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'person-b',
        name: 'A',
        color: '#884422',
        sampleCount: 1,
        version: 1,
        createdAt: '',
        updatedAt: '',
      },
    ];
    const utterance = {
      ...detail.utterances[0],
      person: 'A',
      personId: 'person-a',
      identitySource: 'manual' as const,
    };
    vi.mocked(voiceApi.detail).mockResolvedValue({
      ...detail,
      utterances: [utterance, { ...detail.utterances[0], id: 'unknown', text: '未标注的原话' }],
    });
    const annotate = vi.fn();
    render(
      <VoiceRecordingDrawer
        id="recording-1"
        people={people}
        onAnnotate={annotate}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    expect(await screen.findByText('原文')).toHaveStyle({ color: '#336699' });
    expect(screen.getByText('未标注的原话').style.color).toBe('');
    fireEvent.click(screen.getAllByRole('button', { name: '标记这句话' })[0]);
    expect(annotate).toHaveBeenCalledWith(detail.recording, utterance);
    await openCorrection('原文');
    fireEvent.change(screen.getByLabelText('修正文本'), { target: { value: '只修正文' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
    await waitFor(() =>
      expect(voiceApi.save).toHaveBeenCalledWith('utterance-1', {
        text: '只修正文',
        expectedVersion: 1,
      })
    );
  });

  it.each(['failed', 'upload_failed'] as const)(
    'offers retry for confirmed %s failures',
    async (state) => {
      vi.mocked(voiceApi.detail).mockResolvedValue({
        ...detail,
        recording: { ...detail.recording, state },
      });
      render(<VoiceRecordingDrawer id="recording-1" onClose={vi.fn()} onChanged={vi.fn()} />);
      expect(await screen.findByRole('button', { name: '重试识别' })).toBeEnabled();
    }
  );

  it.each(['submission_unknown', 'result_unknown'] as const)(
    'requires reviewing the original cloud task before a %s recording can be resubmitted',
    async (state) => {
      vi.mocked(voiceApi.detail).mockResolvedValue({
        ...detail,
        recording: { ...detail.recording, state },
      });
      render(<VoiceRecordingDrawer id="recording-1" onClose={vi.fn()} onChanged={vi.fn()} />);
      await screen.findByText('请核对原云端任务及识别结果；当前不能直接重试。');
      expect(screen.queryByRole('button', { name: '重试识别' })).not.toBeInTheDocument();
    }
  );

  it('preserves a correction draft while explicitly loading the newer version after a conflict', async () => {
    const changed = vi.fn();
    vi.mocked(voiceApi.save)
      .mockRejectedValueOnce(new Error('这句话已有新修改，请保留草稿。'))
      .mockResolvedValue({ ...detail.utterances[0], text: '我的草稿', version: 3 });
    render(<VoiceRecordingDrawer id="recording-1" onClose={vi.fn()} onChanged={changed} />);
    await openCorrection('原文');
    fireEvent.change(screen.getByLabelText('修正文本'), { target: { value: '我的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
    await screen.findByText('这句话已有新修改，请保留草稿。');
    vi.mocked(voiceApi.detail).mockResolvedValue({
      ...detail,
      utterances: [{ ...detail.utterances[0], text: '另一个修改', version: 2 }],
    });
    fireEvent.click(screen.getByRole('button', { name: '加载最新版本，保留草稿' }));
    await screen.findByText('已加载最新版本，请核对后保存。');
    expect(screen.getByLabelText('修正文本')).toHaveValue('我的草稿');
    fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
    await waitFor(() =>
      expect(voiceApi.save).toHaveBeenLastCalledWith('utterance-1', {
        text: '我的草稿',
        person: '未知',
        expectedVersion: 2,
      })
    );
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  });

  it('disconnects the native stream when the recording drawer closes', async () => {
    const props = { onClose: vi.fn(), onChanged: vi.fn() };
    const { rerender } = render(<VoiceRecordingDrawer id="recording-1" {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: '播放对话录音' }));
    const player = await playbackReady();
    rerender(<VoiceRecordingDrawer id={null} {...props} />);
    await waitFor(() => expect(player).not.toHaveAttribute('src'));
  });

  it.each([0, 3])('opens a source at %s seconds without explanatory text', async (seconds) => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    render(
      <VoiceRecordingDrawer
        id="recording-1"
        initialSeconds={seconds}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    const player = await playbackReady();
    fireEvent.loadedMetadata(player);
    expect(player.currentTime).toBe(seconds);
    expect(screen.queryByText(/来源定位/)).not.toBeInTheDocument();
    expect(play).toHaveBeenCalledOnce();
    expect(voiceApi.audioStream).toHaveBeenCalledOnce();
    expect(voiceApi.audioStream).toHaveBeenCalledWith('recording-1', expect.any(AbortSignal));
  });

  it('shows all conversation text with one player and cumulative seek positions, preserving original annotation ownership', async () => {
    const next: VoiceRecordingDetail = {
      recording: {
        ...detail.recording,
        id: 'recording-2',
        cameraId: 'bedroom',
        cameraName: '卧室',
        startedAt: '2026-10-30T00:00:20Z',
      },
      utterances: [
        {
          ...detail.utterances[0],
          id: 'utterance-2',
          recordingId: 'recording-2',
          text: '后面的原话',
          originalText: '后面的原话',
        },
      ],
    };
    vi.mocked(voiceApi.detail).mockImplementation(async (id) =>
      id === 'recording-1' ? detail : next
    );
    const annotate = vi.fn();
    const props = {
      onClose: vi.fn(),
      onChanged: vi.fn(),
      onAnnotate: annotate,
      playlist: [next.recording, detail.recording],
    };
    const { rerender } = render(<VoiceRecordingDrawer id="recording-1" {...props} />);
    await screen.findByText('后面的原话');
    expect(screen.getByText('原文')).toBeInTheDocument();
    expect(screen.queryByLabelText('选择对话片段')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上一片段' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '下一片段' })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '标记这句话' })[1]);
    expect(annotate).toHaveBeenCalledWith(next.recording, next.utterances[0]);
    fireEvent.click(screen.getAllByRole('button', { name: '播放这句话' })[1]);
    const player = await playbackReady('recording-2');
    fireEvent.loadedMetadata(player);
    expect(player.currentTime).toBe(1);
    expect(screen.getByRole('slider', { name: '对话播放进度' })).toHaveAttribute(
      'aria-valuenow',
      '11'
    );
    expect(voiceApi.audioStream).toHaveBeenCalledWith('recording-2', expect.any(AbortSignal));
    expect(voiceApi.conversationAudio).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText('录音播放器')).toHaveLength(1);
    await openCorrection('后面的原话');
    fireEvent.change(screen.getByLabelText('修正文本'), { target: { value: '保留草稿' } });
    fireEvent.ended(player);
    expect(screen.getByLabelText('修正文本')).toHaveValue('保留草稿');
    fireEvent.click(screen.getByText('保存修正').closest('button') as HTMLButtonElement);
    await waitFor(() =>
      expect(voiceApi.save).toHaveBeenCalledWith('utterance-2', {
        text: '保留草稿',
        person: '未知',
        expectedVersion: 1,
      })
    );
    rerender(<VoiceRecordingDrawer id={null} {...props} />);
    await waitFor(() => expect(player).not.toHaveAttribute('src'));
  });

  it('does not silently omit a conversation recording when its transcript cannot be loaded', async () => {
    vi.mocked(voiceApi.detail).mockImplementation(async (id) => {
      if (id !== 'recording-1') throw new Error('读取失败');
      return detail;
    });
    render(
      <VoiceRecordingDrawer
        id="recording-1"
        playlist={[detail.recording, { ...detail.recording, id: 'recording-2' }]}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    await screen.findByText('读取失败');
    expect(screen.queryByText('原文')).not.toBeInTheDocument();
    expect(voiceApi.conversationAudio).not.toHaveBeenCalled();
  });

  it('keeps the player mounted and its position while refreshed reviewed text replaces the display', async () => {
    render(<VoiceRecordingDrawer id="recording-1" onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '播放对话录音' }));
    const player = await playbackReady();
    fireEvent.loadedMetadata(player);
    player.currentTime = 3;
    fireEvent.timeUpdate(player);
    let finishRefresh!: (value: VoiceRecordingDetail) => void;
    vi.mocked(voiceApi.detail).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        })
    );
    fireEvent.click(screen.getByRole('button', { name: '重新加载录音' }));
    expect(screen.getByLabelText('录音播放器')).toBe(player);
    expect(player.currentTime).toBe(3);
    finishRefresh({
      ...detail,
      utterances: [
        { ...detail.utterances[0], displayText: '经过上下文校对', textSource: 'review' },
      ],
    });
    await screen.findByText('经过上下文校对');
    expect(screen.getByLabelText('录音播放器')).toBe(player);
    expect(player.currentTime).toBe(3);
    expect(voiceApi.audioStream).toHaveBeenCalledOnce();
    await openCorrection('经过上下文校对');
    expect(screen.getByLabelText('修正文本')).toHaveValue('经过上下文校对');
  });
});
