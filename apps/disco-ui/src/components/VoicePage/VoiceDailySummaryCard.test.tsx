import type { VoiceDailySummary } from '@disco/core/types';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceDailySummaryCard, voiceShanghaiDate } from './VoiceDailySummaryCard';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return { ...actual, voiceApi: { ...actual.voiceApi, summary: vi.fn() } };
});
const result: VoiceDailySummary = {
  date: '2026-10-30',
  timezone: 'Asia/Shanghai',
  cameraId: null,
  status: 'ready',
  version: 1,
  inputFingerprint: 'synthetic',
  generatedAt: '2026-10-30T02:00:00Z',
  updatedAt: '2026-10-30T02:00:00Z',
  provider: 'codex',
  summary: {
    overview: '今天讨论了早餐和晚餐。',
    items: [
      { kind: 'todo', text: '晚些时候买菜。', sourceIds: ['later'] },
      { kind: 'topic', text: '早上讨论早餐。', sourceIds: ['early'] },
    ],
  },
  sources: [
    {
      id: 'later',
      recordingId: 'r2',
      utteranceId: 'u2',
      version: 1,
      cameraId: 'livingroom',
      cameraName: '客厅',
      absoluteStartAt: '2026-10-30T01:00:00Z',
      startSeconds: 3,
      endSeconds: 5,
      text: '晚上要买菜。',
      person: '未知',
    },
    {
      id: 'early',
      recordingId: 'r1',
      utteranceId: 'u1',
      version: 1,
      cameraId: 'livingroom',
      cameraName: '客厅',
      absoluteStartAt: '2026-10-30T00:00:00Z',
      startSeconds: 1,
      endSeconds: 5,
      text: '早餐吃什么？',
      person: '未知',
    },
  ],
  coverage: { recordings: 2, completedRecordings: 2, pendingRecordings: 0, utterances: 2 },
  message: '',
  error: null,
};
const props = {
  date: '2026-10-30',
  refreshKey: 0,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.summary).mockResolvedValue(result);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('automatic daily conversation timeline', () => {
  it('uses the Shanghai calendar day around UTC midnight', () => {
    expect(voiceShanghaiDate(new Date('2026-10-29T18:30:00Z'))).toBe('2026-10-30');
  });
  it('shows only time and short facts without source links, camera links, or classifications', async () => {
    render(<VoiceDailySummaryCard {...props} />);
    await screen.findByText('早上讨论早餐。');
    const earlier = screen.getByText('早上讨论早餐。');
    const later = screen.getByText('晚些时候买菜。');
    expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText('待办')).not.toBeInTheDocument();
    expect(screen.queryByText(result.summary!.overview)).not.toBeInTheDocument();
    expect(screen.queryByText(/每\s*15\s*分钟|最近更新/u)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
  it('polls automatic work without a manual generation action', async () => {
    vi.useFakeTimers();
    vi.mocked(voiceApi.summary)
      .mockResolvedValueOnce({ ...result, status: 'running', summary: null, sources: [] })
      .mockResolvedValue(result);
    render(<VoiceDailySummaryCard {...props} />);
    await act(async () => undefined);
    expect(screen.getByLabelText('正在加载谈话')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(voiceApi.summary).toHaveBeenCalledTimes(2);
    expect(screen.getByText('早上讨论早餐。')).toBeInTheDocument();
  });
  it('ignores a late response when its shared date has changed', async () => {
    let resolve: (value: VoiceDailySummary) => void = () => undefined;
    vi.mocked(voiceApi.summary).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const { rerender } = render(<VoiceDailySummaryCard {...props} />);
    rerender(<VoiceDailySummaryCard {...props} date="2001-01-01" />);
    await screen.findByText('早上讨论早餐。');
    await act(async () =>
      resolve({ ...result, summary: { overview: '过时日期的结果', items: [] } })
    );
    expect(screen.queryByText('过时日期的结果')).not.toBeInTheDocument();
    expect(voiceApi.summary).toHaveBeenLastCalledWith(
      '2001-01-01',
      undefined,
      expect.any(AbortSignal)
    );
  });
  it('keeps the timeline quiet while a replacement summary is being generated', async () => {
    const { rerender } = render(<VoiceDailySummaryCard {...props} />);
    await screen.findByText('早上讨论早餐。');
    vi.mocked(voiceApi.summary).mockResolvedValue({ ...result, status: 'stale' });
    rerender(<VoiceDailySummaryCard {...props} refreshKey={1} />);
    await screen.findByText('早上讨论早餐。');
    expect(screen.queryByLabelText('正在加载谈话')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
  it('shows a clear automatic empty state and reconnects after a temporary read error', async () => {
    vi.mocked(voiceApi.summary).mockResolvedValueOnce({
      ...result,
      status: 'empty',
      summary: null,
      sources: [],
    });
    const { rerender } = render(<VoiceDailySummaryCard {...props} />);
    expect(await screen.findByText('当天还没有谈话')).toBeInTheDocument();
    vi.mocked(voiceApi.summary).mockRejectedValue(new Error('unavailable'));
    rerender(<VoiceDailySummaryCard {...props} refreshKey={1} />);
    expect(await screen.findByText('暂时无法读取谈话。')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('早上讨论早餐。')).not.toBeInTheDocument());
  });
  it('distinguishes unretained conversation from a day without speech', async () => {
    vi.mocked(voiceApi.summary).mockResolvedValue({
      ...result,
      summary: { overview: '', items: [] },
    });
    render(<VoiceDailySummaryCard {...props} />);
    expect(await screen.findByText('当天没有值得保留的内容')).toBeInTheDocument();
    expect(screen.queryByText('当天还没有谈话')).not.toBeInTheDocument();
  });
  it('shows one real time span for a merged daily topic', async () => {
    vi.mocked(voiceApi.summary).mockResolvedValue({
      ...result,
      summary: {
        overview: '',
        items: [
          {
            kind: 'topic',
            text: '合并后的同一话题。',
            sourceIds: ['early', 'later'],
            startAt: '2026-10-30T00:00:00Z',
            endAt: '2026-10-30T01:00:05Z',
          },
        ],
      },
    });
    render(<VoiceDailySummaryCard {...props} />);
    expect(await screen.findByText('08:00–09:00')).toBeInTheDocument();
    expect(screen.getAllByText('合并后的同一话题。')).toHaveLength(1);
  });
});
