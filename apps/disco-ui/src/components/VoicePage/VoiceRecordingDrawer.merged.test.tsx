import type { VoiceRecordingDetail } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceRecordingDrawer } from './VoiceRecordingDrawer';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: { ...actual.voiceApi, detail: vi.fn(), save: vi.fn() },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('loads the second source after a merged-conversation edit conflict and preserves its draft and identity', async () => {
  const first: VoiceRecordingDetail = {
    recording: {
      id: 'source-one',
      cameraId: 'bedroom',
      cameraName: '卧室',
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
        id: 'sentence-one',
        recordingId: 'source-one',
        startSeconds: 1,
        endSeconds: 5,
        text: '第一段原话',
        originalText: '第一段原话',
        person: '未知',
        version: 1,
      },
    ],
  };
  const second: VoiceRecordingDetail = {
    recording: {
      ...first.recording,
      id: 'source-two',
      startedAt: '2026-10-30T00:00:15Z',
      endedAt: '2026-10-30T00:00:25Z',
    },
    utterances: [
      {
        ...first.utterances[0],
        id: 'sentence-two',
        recordingId: 'source-two',
        text: '第二段原话',
        originalText: '第二段原话',
        person: '乙',
        personId: 'person-b',
        version: 7,
      },
    ],
  };
  const latest: VoiceRecordingDetail = {
    ...second,
    utterances: [{ ...second.utterances[0], text: '他人更新的第二段', version: 8 }],
  };
  vi.mocked(voiceApi.detail).mockImplementation(async (id) =>
    id === first.recording.id ? first : second
  );
  vi.mocked(voiceApi.save)
    .mockRejectedValueOnce(new Error('这句话已有新修改，请保留草稿。'))
    .mockResolvedValue({ ...latest.utterances[0], text: '我的第二段草稿', version: 9 });
  const changed = vi.fn();
  render(
    <VoiceRecordingDrawer
      id={first.recording.id}
      playlist={[second.recording, first.recording]}
      onClose={vi.fn()}
      onChanged={changed}
    />
  );
  await screen.findByText('第二段原话');
  fireEvent.contextMenu(screen.getByText('第二段原话'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /修正原文/ }));
  fireEvent.change(screen.getByLabelText('修正文本'), {
    target: { value: '我的第二段草稿' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
  await screen.findByText('这句话已有新修改，请保留草稿。');
  expect(voiceApi.save).toHaveBeenCalledExactlyOnceWith('sentence-two', {
    text: '我的第二段草稿',
    expectedVersion: 7,
  });

  vi.mocked(voiceApi.detail).mockClear();
  vi.mocked(voiceApi.detail).mockImplementation(async (id) =>
    id === second.recording.id ? latest : first
  );
  fireEvent.click(screen.getByRole('button', { name: '加载最新版本，保留草稿' }));
  await screen.findByText('已加载最新版本，请核对后保存。');
  expect(voiceApi.detail).toHaveBeenCalledExactlyOnceWith('source-two');
  expect(screen.getByLabelText('修正文本')).toHaveValue('我的第二段草稿');
  expect(screen.getByText('第一段原话')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
  await waitFor(() =>
    expect(voiceApi.save).toHaveBeenLastCalledWith('sentence-two', {
      text: '我的第二段草稿',
      expectedVersion: 8,
    })
  );
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
});
