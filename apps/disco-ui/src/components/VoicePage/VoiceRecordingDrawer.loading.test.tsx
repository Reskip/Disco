import type { VoiceRecording } from '@disco/core/types';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { VoiceRecordingDrawer } from './VoiceRecordingDrawer';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return { ...actual, voiceApi: { ...actual.voiceApi, detail: vi.fn() } };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('makes the full conversation playable before any transcript request finishes', async () => {
  const first: VoiceRecording = {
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
  };
  vi.mocked(voiceApi.detail).mockImplementation(() => new Promise(() => undefined));
  render(
    <VoiceRecordingDrawer
      id={first.id}
      playlist={[first, { ...first, id: 'source-two', startedAt: '2026-10-30T00:00:15Z' }]}
      onClose={vi.fn()}
      onChanged={vi.fn()}
    />
  );
  const player = await screen.findByRole('region', { name: '对话播放器' });
  expect(within(player).getByRole('slider', { name: '对话播放进度' })).toHaveAttribute(
    'aria-valuemax',
    '20'
  );
  expect(screen.getByLabelText('正在加载原话')).toBeInTheDocument();
  expect(screen.getByText('卧室 · 原话与回听')).toBeInTheDocument();
});
