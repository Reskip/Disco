// biome-ignore-all lint/plugin/noHardcodedColorLiteral: Identity fixtures use a user-selected color.
import type { VoiceSpeakerReferences as ReferenceList } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceSpeakerReferences } from './VoiceSpeakerReferences';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: { ...actual.voiceApi, speakerReferences: vi.fn(), deleteSpeakerReference: vi.fn() },
  };
});
const data: ReferenceList = {
  speaker: {
    id: 'person-1',
    name: '甲',
    color: '#336699',
    version: 7,
    sampleCount: 2,
    createdAt: '2026-10-30T00:00:00Z',
    updatedAt: '2026-10-30T01:00:00Z',
  },
  items: [
    {
      id: 'sample-1',
      recordingId: 'rec-1',
      startSeconds: 5,
      endSeconds: 15,
      cameraName: '卧室',
      recordedAt: '2026-10-30T00:00:05Z',
      createdAt: '2026-10-30T01:00:00Z',
    },
    {
      id: 'sample-2',
      recordingId: 'rec-2',
      startSeconds: 0,
      endSeconds: 8,
      cameraName: '客厅',
      recordedAt: '2026-10-30T00:02:00Z',
      createdAt: '2026-10-30T01:00:00Z',
    },
  ],
};
const changed = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.speakerReferences).mockResolvedValue(data);
  vi.mocked(voiceApi.deleteSpeakerReference).mockResolvedValue({
    ...data.speaker,
    version: 8,
    sampleCount: 1,
  });
});
afterEach(cleanup);
describe('individual speaker references', () => {
  it('lists the actual recording time, room and interval duration with per-reference playback', async () => {
    render(<VoiceSpeakerReferences speakerId="person-1" version={4} onChanged={changed} />);
    expect(await screen.findByText(/卧室 · 0:10/)).toBeInTheDocument();
    expect(screen.getByText(/客厅 · 0:08/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '播放参考' })).toHaveLength(2);
  });
  it('confirms deleting exactly one reference with the current list version', async () => {
    render(<VoiceSpeakerReferences speakerId="person-1" version={4} onChanged={changed} />);
    fireEvent.click((await screen.findAllByRole('button', { name: /删除参考音频/ }))[0]);
    expect(voiceApi.deleteSpeakerReference).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '删除参考' }));
    await waitFor(() =>
      expect(voiceApi.deleteSpeakerReference).toHaveBeenCalledWith('person-1', 'sample-1', 7)
    );
    await waitFor(() => expect(screen.queryByText(/卧室 · 0:10/)).not.toBeInTheDocument());
    expect(screen.getByText(/客厅 · 0:08/)).toBeInTheDocument();
    expect(changed).toHaveBeenCalledOnce();
  });
  it('preserves references on conflict and refreshes before another deletion', async () => {
    vi.mocked(voiceApi.deleteSpeakerReference).mockRejectedValue(
      new Error('人物参考已更新，请刷新后再删除')
    );
    render(<VoiceSpeakerReferences speakerId="person-1" version={4} onChanged={changed} />);
    fireEvent.click((await screen.findAllByRole('button', { name: /删除参考音频/ }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: '删除参考' }));
    expect(await screen.findByText('人物参考已更新，请刷新后再删除')).toBeInTheDocument();
    expect(screen.getByText(/卧室 · 0:10/)).toBeInTheDocument();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('刷新'));
    await waitFor(() => expect(voiceApi.speakerReferences).toHaveBeenCalledTimes(2));
  });
  it('keeps a person manageable after their last reference is removed', async () => {
    vi.mocked(voiceApi.speakerReferences).mockResolvedValue({
      speaker: { ...data.speaker, sampleCount: 0 },
      items: [],
    });
    render(<VoiceSpeakerReferences speakerId="person-1" version={4} onChanged={changed} />);
    expect(await screen.findByText('暂无参考音频')).toBeInTheDocument();
    expect(screen.queryByText('暂无数据')).not.toBeInTheDocument();
  });
});
