// biome-ignore-all lint/plugin/noHardcodedColorLiteral: Identity fixtures exercise user-selected profile colors.
import type { VoiceSpeaker } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceSpeakersPanel } from './VoiceSpeakersPanel';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: {
      ...actual.voiceApi,
      speakers: vi.fn(),
      updateSpeakerColor: vi.fn(),
      deleteSpeaker: vi.fn(),
    },
  };
});
const person: VoiceSpeaker = {
  id: 'person-1',
  name: 'A',
  color: '#336699',
  version: 4,
  sampleCount: 3,
  createdAt: '2026-10-30T00:00:00Z',
  updatedAt: '2026-10-30T00:00:00Z',
};
const props = { refreshKey: 0, onChanged: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.speakers).mockResolvedValue({ available: true, items: [person] });
  vi.mocked(voiceApi.updateSpeakerColor).mockResolvedValue({
    ...person,
    color: '#224488',
    version: 5,
  });
  vi.mocked(voiceApi.deleteSpeaker).mockResolvedValue({ deleted: true });
});
afterEach(cleanup);

describe('speaker management', () => {
  it('only manages labeled people; enrollment stays beside the conversation', async () => {
    vi.mocked(voiceApi.speakers).mockResolvedValue({ available: false, items: [] });
    render(<VoiceSpeakersPanel {...props} />);
    expect(
      await screen.findByText('尚无已标注人物，在录音或原话旁点击“标注人物”。')
    ).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('登记人物姓名')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '登记参考音频' })).not.toBeInTheDocument();
  });

  it('saves a chosen identity color with the displayed version', async () => {
    render(<VoiceSpeakersPanel {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: '设置A的颜色' }));
    fireEvent.change(await screen.findByDisplayValue('336699'), { target: { value: '224488' } });
    fireEvent.click(screen.getByRole('button', { name: '保存A的颜色' }));
    await waitFor(() =>
      expect(voiceApi.updateSpeakerColor).toHaveBeenCalledWith('person-1', {
        expectedVersion: 4,
        color: '#224488',
      })
    );
    expect(await screen.findByText('已保存「A」的文字颜色。')).toBeInTheDocument();
    expect(props.onChanged).toHaveBeenCalledOnce();
  });

  it('confirms deletion and protects the displayed version', async () => {
    render(<VoiceSpeakersPanel {...props} />);
    expect(await screen.findByText('3 段参考音频')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '删除A的声纹' }));
    expect(voiceApi.deleteSpeaker).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除声纹' }));
    await waitFor(() => expect(voiceApi.deleteSpeaker).toHaveBeenCalledWith('person-1', 4));
    expect(await screen.findByText('已删除「A」的声纹模板。')).toBeInTheDocument();
  });
});
