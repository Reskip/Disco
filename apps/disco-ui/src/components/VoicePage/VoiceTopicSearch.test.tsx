import type { VoiceRecording, VoiceTopicSearchResult } from '@disco/core/types';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceTopicSearch } from './VoiceTopicSearch';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return { ...actual, voiceApi: { ...actual.voiceApi, topicSearch: vi.fn() } };
});
const result: VoiceTopicSearchResult = {
  status: 'ready',
  answer: '这两天讨论过 NAS 容量和硬盘。',
  items: [
    {
      date: '2026-10-29',
      startAt: '2026-10-29T02:00:00Z',
      cameraName: '客厅',
      summary: '讨论NAS硬盘。',
      recordingId: 'r1',
      startSeconds: 3,
      utteranceId: 'u1',
    },
    {
      date: '2026-10-30',
      startAt: '2026-10-30T00:00:00Z',
      cameraName: '卧室',
      summary: '讨论NAS容量。',
      recordingId: 'r2',
      startSeconds: 8,
      utteranceId: 'u2',
    },
  ],
  coverage: { searchedRecordings: 10, matchedUtterances: 2 },
};
const props = { onOpenRecording: vi.fn(), onOpenConversation: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.topicSearch).mockResolvedValue(result);
});
afterEach(cleanup);
function submit() {
  fireEvent.change(screen.getByRole('searchbox', { name: '跨日期智能检索谈话' }), {
    target: { value: '之前哪天聊过 NAS 扩容？' },
  });
  fireEvent.click(screen.getByRole('button', { name: '查找历史谈话' }));
}
describe('topic search across dates', () => {
  it('uses the standard theme typography for both placeholder and entered text', () => {
    render(
      <ConfigProvider theme={{ token: { fontSize: 15, fontFamily: 'Arial, sans-serif' } }}>
        <VoiceTopicSearch {...props}>
          <div>每日谈话主体</div>
        </VoiceTopicSearch>
      </ConfigProvider>
    );
    const input = screen.getByRole('searchbox', { name: '跨日期智能检索谈话' });
    expect(input).toHaveAttribute('placeholder', '找找之前聊过的 NAS 扩容');
    expect(input).toHaveStyle({
      fontSize: '15px',
      fontWeight: 'normal',
      fontFamily: 'Arial, sans-serif',
    });
    fireEvent.change(input, { target: { value: 'NAS 扩容' } });
    expect(input).toHaveStyle({ fontSize: '15px', fontWeight: 'normal' });
  });
  it('shows each topic once and opens its cited source without search explanations', async () => {
    vi.mocked(voiceApi.topicSearch).mockResolvedValue({
      ...result,
      coverage: { ...result.coverage, truncated: true },
    });
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    expect(screen.getByText('每日谈话主体')).toBeInTheDocument();
    expect(voiceApi.topicSearch).not.toHaveBeenCalled();
    submit();
    expect(await screen.findByText('讨论NAS容量。')).toBeInTheDocument();
    expect(voiceApi.topicSearch).toHaveBeenCalledWith(
      '之前哪天聊过 NAS 扩容？',
      expect.any(AbortSignal)
    );
    expect(screen.queryByText('每日谈话主体')).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
      '2026-10-30',
      '2026-10-29',
    ]);
    expect(screen.queryByText(result.answer)).not.toBeInTheDocument();
    expect(screen.queryByText('跨日期检索结果')).not.toBeInTheDocument();
    expect(screen.queryByText(/本次只覆盖部分档案/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看2026-10-29 10:00的对话' }));
    expect(props.onOpenRecording).toHaveBeenCalledWith('r1', 3);
  });
  it('opens five related sources as one topic and preserves the full conversation and source offset', async () => {
    const recording: VoiceRecording = {
      id: 'r3',
      cameraId: 'living-room',
      cameraName: '客厅',
      startedAt: '2026-10-30T07:18:00Z',
      endedAt: '2026-10-30T07:18:44Z',
      durationSeconds: 44,
      state: 'completed',
      taskId: null,
      error: null,
      createdAt: '2026-10-30T07:18:44Z',
      utteranceCount: 3,
    };
    const recordings = [
      recording,
      {
        ...recording,
        id: 'r4',
        startedAt: '2026-10-30T07:18:48Z',
        endedAt: '2026-10-30T07:19:10Z',
        durationSeconds: 22,
        utteranceCount: 2,
      },
    ];
    const topic = {
      ...result.items[1],
      startAt: '2026-10-30T07:18:08Z',
      endAt: '2026-10-30T07:19:05Z',
      recordingId: 'r3',
      cameraName: '客厅',
      summary: '讨论挑选毛笔和练字用纸。',
      sourceIds: ['u3', 'u4', 'u5', 'u6', 'u7'],
      recordingIds: ['r3', 'r4'],
      recordings,
    };
    vi.mocked(voiceApi.topicSearch).mockResolvedValue({
      ...result,
      answer: '重复的全局总结',
      items: [topic],
    });
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    await screen.findByText(topic.summary);
    expect(screen.getAllByText('查看对话')).toHaveLength(1);
    expect(screen.getByText('15:18–15:19 · 客厅')).toBeInTheDocument();
    expect(screen.queryByText('重复的全局总结')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看2026-10-30 15:18–15:19的对话' }));
    expect(props.onOpenConversation).toHaveBeenCalledExactlyOnceWith(recordings, 'r3', 8);
    expect(props.onOpenRecording).not.toHaveBeenCalled();
  });
  it('does not fold distinct server-provided topics even when their sources share a recording', async () => {
    vi.mocked(voiceApi.topicSearch).mockResolvedValue({
      ...result,
      items: [
        { ...result.items[1], sourceIds: ['u2'], summary: '选择毛笔。' },
        { ...result.items[1], utteranceId: 'u3', sourceIds: ['u3'], summary: '毛笔订单退款。' },
      ],
    });
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    await screen.findByText('选择毛笔。');
    expect(screen.getByText('毛笔订单退款。')).toBeInTheDocument();
    expect(screen.getAllByText('查看对话')).toHaveLength(2);
  });
  it('folds nearby legacy sentences from one recording without merging other conversations that day', async () => {
    vi.mocked(voiceApi.topicSearch).mockResolvedValue({
      ...result,
      items: [
        ...Array.from({ length: 5 }, (_, index) => ({
          ...result.items[1],
          utteranceId: `old-${index}`,
          startAt: `2026-10-30T00:00:${String(index * 10).padStart(2, '0')}Z`,
          startSeconds: index * 10,
          summary: `毛笔的第${index + 1}个要点。`,
        })),
        {
          ...result.items[1],
          recordingId: 'other-recording',
          utteranceId: 'other-sentence',
          summary: '另一场谈话。',
        },
        {
          ...result.items[1],
          utteranceId: 'later-sentence',
          startAt: '2026-10-30T00:05:00Z',
          startSeconds: 300,
          summary: '五分钟后的谈话。',
        },
      ],
    });
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    await screen.findByText(/毛笔的第1个要点。 毛笔的第2个要点。/);
    expect(screen.getByText('另一场谈话。')).toBeInTheDocument();
    expect(screen.getByText('五分钟后的谈话。')).toBeInTheDocument();
    expect(screen.getAllByText('查看对话')).toHaveLength(3);
  });
  it('returns to the timeline and ignores a cancelled search response', async () => {
    let resolve: (value: VoiceTopicSearchResult) => void = () => undefined;
    vi.mocked(voiceApi.topicSearch).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    fireEvent.click(screen.getByRole('button', { name: /返回每日谈话/ }));
    await act(async () => resolve(result));
    expect(screen.getByText('每日谈话主体')).toBeInTheDocument();
    expect(screen.queryByText(result.answer)).not.toBeInTheDocument();
  });

  it('clears the search without submitting the previous query again', async () => {
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    await screen.findByText('讨论NAS容量。');
    fireEvent.click(screen.getByRole('button', { name: '清空检索' }));
    expect(await screen.findByText('每日谈话主体')).toBeInTheDocument();
    expect(voiceApi.topicSearch).toHaveBeenCalledOnce();
  });
  it('keeps a failed query editable and gives an honest empty search result', async () => {
    vi.mocked(voiceApi.topicSearch)
      .mockRejectedValueOnce(new Error('智能检索暂时不可用'))
      .mockResolvedValue({
        status: 'empty',
        answer: '没有找到相关原话。',
        items: [],
        coverage: { searchedRecordings: 10, matchedUtterances: 0 },
      });
    render(
      <VoiceTopicSearch {...props}>
        <div>每日谈话主体</div>
      </VoiceTopicSearch>
    );
    submit();
    expect(await screen.findByText('智能检索暂时不可用')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: '跨日期智能检索谈话' })).toHaveValue(
      '之前哪天聊过 NAS 扩容？'
    );
    fireEvent.click(screen.getByRole('button', { name: '查找历史谈话' }));
    expect(await screen.findByText('没有找到相关原话。')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(result.answer)).not.toBeInTheDocument());
  });
});
