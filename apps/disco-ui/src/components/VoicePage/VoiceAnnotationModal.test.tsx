// biome-ignore-all lint/plugin/noHardcodedColorLiteral: Identity fixtures exercise user-selected profile colors.
import type { VoiceRecordingDetail, VoiceSpeaker } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceAnnotationModal } from './VoiceAnnotationModal';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return {
    ...actual,
    voiceApi: {
      ...actual.voiceApi,
      speakers: vi.fn(),
      detail: vi.fn(),
      audio: vi.fn(),
      enrollSpeaker: vi.fn(),
      addSpeakerSamples: vi.fn(),
      save: vi.fn(),
    },
  };
});
const person: VoiceSpeaker = {
  id: 'person-a',
  name: 'A',
  color: '#336699',
  version: 4,
  sampleCount: 3,
  createdAt: '2026-10-30T00:00:00Z',
  updatedAt: '2026-10-30T00:00:00Z',
};
const detail: VoiceRecordingDetail = {
  recording: {
    id: 'recording-1',
    cameraId: 'livingroom',
    cameraName: '客厅',
    startedAt: '2026-10-30T00:00:00Z',
    endedAt: '2026-10-30T00:01:00Z',
    durationSeconds: 60,
    state: 'completed',
    taskId: null,
    error: null,
    createdAt: '2026-10-30T00:00:00Z',
    utteranceCount: 4,
  },
  utterances: [
    [2, 10],
    [14, 20],
    [28, 35],
    [40, 45],
  ].map(([startSeconds, endSeconds], index) => ({
    id: `utterance-${index}`,
    recordingId: 'recording-1',
    startSeconds,
    endSeconds,
    text: `原话${index}`,
    originalText: `原话${index}`,
    person: '未知',
    version: 2,
  })),
};
const props = { onClose: vi.fn(), onChanged: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.speakers).mockResolvedValue({ available: true, items: [person] });
  vi.mocked(voiceApi.detail).mockResolvedValue(detail);
  vi.mocked(voiceApi.enrollSpeaker).mockResolvedValue(person);
  vi.mocked(voiceApi.addSpeakerSamples).mockResolvedValue({
    ...person,
    version: 5,
    sampleCount: 4,
  });
  vi.mocked(voiceApi.save).mockResolvedValue({
    ...detail.utterances[0],
    personId: person.id,
    person: person.name,
  });
});
afterEach(cleanup);

describe('conversation-side identity annotation', () => {
  it('registers several confirmed ranges together and labels only fully contained utterances', async () => {
    render(<VoiceAnnotationModal target={{ recording: detail.recording }} {...props} />);
    await waitFor(() => expect(screen.getByLabelText('选择标注人物')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('新人物姓名'), { target: { value: ' A ' } });
    expect(screen.getByRole('button', { name: '保存标注' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '再加一段' }));
    expect(screen.getByLabelText('片段2起始秒数')).toHaveValue('30.0');
    expect(voiceApi.audio).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(voiceApi.enrollSpeaker).toHaveBeenCalledWith({
      name: 'A',
      samples: [
        { recordingId: 'recording-1', startSeconds: 0, endSeconds: 30 },
        { recordingId: 'recording-1', startSeconds: 30, endSeconds: 60 },
      ],
      confirmedSingleSpeaker: true,
    });
    expect(vi.mocked(voiceApi.save).mock.calls.map(([id]) => id)).toEqual([
      'utterance-0',
      'utterance-1',
      'utterance-3',
    ]);
    expect(voiceApi.save).toHaveBeenCalledWith('utterance-0', {
      expectedVersion: 2,
      personId: 'person-a',
    });
    expect(props.onChanged).toHaveBeenCalledOnce();
  });

  it('allows direct manual labeling of a short utterance while the voiceprint model is unavailable', async () => {
    const utterance = { ...detail.utterances[0], endSeconds: 3 };
    vi.mocked(voiceApi.detail).mockResolvedValue({ ...detail, utterances: [utterance] });
    vi.mocked(voiceApi.speakers).mockResolvedValue({ available: false, items: [person] });
    render(<VoiceAnnotationModal target={{ recording: detail.recording, utterance }} {...props} />);
    await waitFor(() => expect(screen.getByLabelText('选择标注人物')).not.toBeDisabled());
    fireEvent.mouseDown(screen.getByLabelText('选择标注人物'));
    fireEvent.click(await screen.findByText('A'));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存标注' })).toBeEnabled());
    expect(screen.queryByLabelText('片段1起始秒数')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(voiceApi.save).toHaveBeenCalledWith(utterance.id, {
      expectedVersion: 2,
      personId: person.id,
    });
    expect(voiceApi.enrollSpeaker).not.toHaveBeenCalled();
    expect(voiceApi.addSpeakerSamples).not.toHaveBeenCalled();
  });

  it('does not append the same references again when the subsequent manual annotation fails', async () => {
    const utterance = { ...detail.utterances[0], personId: person.id };
    vi.mocked(voiceApi.save)
      .mockRejectedValueOnce(new Error('标注暂时失败'))
      .mockResolvedValue(utterance);
    render(<VoiceAnnotationModal target={{ recording: detail.recording, utterance }} {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存标注' })).toBeEnabled());
    fireEvent.click(screen.getByRole('checkbox', { name: '同时补充声纹参考' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /我已回听/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    expect(await screen.findByText('标注暂时失败')).toBeInTheDocument();
    expect(voiceApi.addSpeakerSamples).toHaveBeenCalledWith(person.id, {
      expectedVersion: 4,
      samples: [{ recordingId: 'recording-1', startSeconds: 2, endSeconds: 10 }],
      confirmedSingleSpeaker: true,
    });
    expect(screen.getByLabelText('片段1起始秒数')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重试人物标注' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(voiceApi.addSpeakerSamples).toHaveBeenCalledOnce();
    expect(voiceApi.save).toHaveBeenCalledTimes(2);
  });

  it('retains a rejected append draft and requires an explicit version reload and retry', async () => {
    const utterance = { ...detail.utterances[0], personId: person.id };
    vi.mocked(voiceApi.addSpeakerSamples)
      .mockRejectedValueOnce(new Error('人物档案已更新'))
      .mockResolvedValue({ ...person, version: 7 });
    render(<VoiceAnnotationModal target={{ recording: detail.recording, utterance }} {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存标注' })).toBeEnabled());
    fireEvent.click(screen.getByRole('checkbox', { name: '同时补充声纹参考' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /我已回听/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    await screen.findByText('人物档案已更新');
    vi.mocked(voiceApi.speakers).mockResolvedValue({
      available: true,
      items: [{ ...person, version: 6 }],
    });
    fireEvent.click(screen.getByRole('button', { name: '加载最新版本，保留标注草稿' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存标注' })).toBeEnabled());
    expect(voiceApi.addSpeakerSamples).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('片段1结束秒数')).toHaveValue('10.0');
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(voiceApi.addSpeakerSamples).toHaveBeenLastCalledWith(
      person.id,
      expect.objectContaining({ expectedVersion: 6 })
    );
  });

  it('blocks duplicate reference ranges and revokes confirmation after edits', async () => {
    render(<VoiceAnnotationModal target={{ recording: detail.recording }} {...props} />);
    await screen.findByLabelText('新人物姓名');
    fireEvent.click(screen.getByRole('button', { name: '再加一段' }));
    fireEvent.change(screen.getByLabelText('片段2起始秒数'), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('片段2结束秒数'), { target: { value: '30' } });
    expect(await screen.findByText('参考区间重复，请调整或删除。')).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '删除片段2' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('片段1起始秒数'), { target: { value: '5' } });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(voiceApi.enrollSpeaker).not.toHaveBeenCalled();
  });
});
