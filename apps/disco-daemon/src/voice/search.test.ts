import { describe, expect, it, vi } from 'vitest';
import { VoiceRuntime } from './runtime.js';
import { VoiceTopicSearch } from './search.js';

const owner = { tenantId: 'house', userId: 'owner' };
function fixture() {
  const paths: string[] = [];
  const row = {
    id: 'rec1',
    cameraName: '客厅',
    startedAt: '2026-10-29T16:01:00Z',
    durationSeconds: 120,
  };
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const u = new URL(String(url));
    paths.push(u.pathname + u.search);
    if (u.pathname === '/v1/recordings') return Response.json({ total: 1, items: [row] });
    return Response.json({
      recording: row,
      utterances: [
        {
          id: 'utt1',
          recordingId: 'rec1',
          startSeconds: 2,
          endSeconds: 5,
          text: '硬盘空间不够，讨论扩容 NAS。',
          person: '未知',
        },
      ],
    });
  });
  const worker = new VoiceRuntime(
    {
      workerUrl: 'http://192.168.5.200:1985',
      workerToken: 'synthetic-token',
      ownerTenantId: 'house',
      allowedUserIds: ['owner'],
    },
    fetcher as typeof fetch
  );
  const run = vi.fn(
    async (_owner: unknown, document: object): Promise<unknown> =>
      'sources' in document
        ? {
            answer: '十月三十日讨论过存储扩容。',
            items: [{ sourceId: 'utt1', summary: '讨论 NAS 扩容。' }],
          }
        : { terms: ['NAS', '硬盘'] }
  );
  const model = { run, stop: vi.fn(async () => undefined) };
  return { service: new VoiceTopicSearch(worker, model), worker, model, fetcher, paths };
}
describe('voice topic agent research', () => {
  it('passes accepted display text and grounded review topics as auxiliary model context', async () => {
    const f = fixture();
    const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (url) => {
      const response = await original(url);
      if (new URL(String(url)).pathname === '/v1/recordings') return response;
      const detail = await response.json();
      Object.assign(detail.utterances[0], {
        displayText: '合成复核文字',
        textSource: 'review',
        review: { uncertain: false, mediaLikely: null },
      });
      return Response.json({
        ...detail,
        reviewTopics: [{ text: '合成话题', sourceIds: ['utt1'] }],
      });
    });
    await f.service.search(owner, 'NAS');
    expect(f.model.run).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({
        sources: [
          expect.objectContaining({
            text: '合成复核文字',
            review: { uncertain: false, mediaLikely: null },
          }),
        ],
        reviewTopics: [{ text: '合成话题', sourceIds: ['utt1'] }],
      })
    );
  });
  it('never displays an uncited model claim when no supporting item exists', async () => {
    const f = fixture();
    f.model.run
      .mockResolvedValueOnce({ terms: ['NAS'] })
      .mockResolvedValueOnce({ answer: '某人在十月一日决定买十块硬盘。', items: [] });
    const result = await f.service.search(owner, '聊过哪些 NAS 方案');
    expect(result.status).toBe('empty');
    expect(result.answer).toBe('当前转写中未找到可引用的相关谈话。');
  });
  it('plans synonyms, reads archive across days, and anchors dates/links to real sources', async () => {
    const f = fixture();
    const result = await f.service.search(owner, '之前聊过存储不够用吗');
    expect(f.model.run).toHaveBeenCalledTimes(2);
    expect(f.model.run.mock.calls[0][1]).toMatchObject({
      timezone: 'Asia/Shanghai',
      currentDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(f.paths.filter((p) => p.startsWith('/v1/recordings?q='))).toHaveLength(2);
    expect(f.paths.every((p) => !p.includes('date_from'))).toBe(true);
    expect(f.paths[0]).toContain('has_text=true');
    expect(result.items[0]).toMatchObject({
      date: '2026-10-30',
      startAt: '2026-10-29T16:01:02.000Z',
      recordingId: 'rec1',
      utteranceId: 'utt1',
      startSeconds: 2,
      endAt: '2026-10-29T16:01:05.000Z',
      sourceIds: ['utt1'],
      recordingIds: ['rec1'],
    });
    expect(result.coverage).toMatchObject({ searchedRecordings: 1, matchedUtterances: 1 });
  });
  it('rejects invented model citations', async () => {
    const f = fixture();
    f.model.run.mockResolvedValueOnce({ terms: ['NAS'] }).mockResolvedValueOnce({
      answer: '猜测',
      items: [{ sourceId: 'invented', summary: '猜测' }],
    });
    await expect(f.service.search(owner, '聊过哪些 NAS 方案')).rejects.toMatchObject({
      status: 502,
    });
  });
  it('does not expose another household or a disabled model', async () => {
    const f = fixture();
    await expect(
      f.service.search({ tenantId: 'other', userId: 'owner' }, 'NAS')
    ).rejects.toMatchObject({ status: 404 });
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(
      new VoiceTopicSearch(f.worker).search(owner, '聊过哪些 NAS 方案')
    ).rejects.toMatchObject({
      status: 503,
    });
  });
  it('empty retrieval means no evidence found, without a second model call', async () => {
    const f = fixture();
    f.fetcher.mockImplementation(async () => Response.json({ items: [], total: 0 }));
    const result = await f.service.search(owner, '聊过哪些 NAS 方案');
    expect(result.status).toBe('empty');
    expect(result.items).toEqual([]);
    expect(f.model.run).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid plans and query strings before reading private archive', async () => {
    const f = fixture();
    await expect(f.service.search(owner, '\0')).rejects.toMatchObject({ status: 400 });
    f.model.run.mockResolvedValueOnce({ terms: ['x'.repeat(61)] });
    await expect(f.service.search(owner, '聊过哪些 NAS 方案')).rejects.toMatchObject({
      status: 502,
    });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it('a short exact keyword uses the index and only one model answer call', async () => {
    const f = fixture();
    const result = await f.service.search(owner, '毛笔');
    expect(f.model.run).toHaveBeenCalledTimes(1);
    expect(f.model.run.mock.calls[0][1]).toMatchObject({ mode: 'answer' });
    expect(f.paths[0]).toContain('q=%E6%AF%9B%E7%AC%94');
    expect(result.items).toHaveLength(1);
  });

  it('merges sentence hits and opens the complete adjacent conversation, not only matching clips', async () => {
    const f = fixture();
    const rows = [
      { id: 'before', startedAt: '2026-10-30T07:16:36Z', durationSeconds: 44, cameraName: '客厅' },
      { id: 'hit', startedAt: '2026-10-30T07:18:18Z', durationSeconds: 109, cameraName: '客厅' },
      { id: 'later', startedAt: '2026-10-30T08:18:18Z', durationSeconds: 20, cameraName: '客厅' },
    ];
    f.fetcher.mockImplementation(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/recordings')
        return Response.json({
          items: u.searchParams.has('context_for') ? rows : rows.slice(1),
          total: u.searchParams.has('context_for') ? 3 : 2,
        });
      const row = rows.find((row) => u.pathname.endsWith(`/${row.id}`));
      return Response.json({
        recording: row,
        utterances: Array.from({ length: row?.id === 'hit' ? 5 : 1 }, (_, index) => ({
          id: `${row?.id}-${index}`,
          recordingId: row?.id,
          startSeconds: index * 2,
          endSeconds: index * 2 + 1,
          text: '合成毛笔话题证据',
          person: '未知',
        })),
      });
    });
    f.model.run.mockResolvedValueOnce({
      answer: '合成答案',
      items: [
        {
          sourceIds: ['hit-0', 'hit-1', 'hit-2', 'hit-3', 'hit-4'],
          summary: '询问毛笔快递并确认已取回。',
        },
        { sourceIds: ['later-0'], summary: '之后另一次谈到毛笔。' },
      ],
    });
    const result = await f.service.search(owner, '毛笔');
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      sourceIds: ['hit-0', 'hit-1', 'hit-2', 'hit-3', 'hit-4'],
      recordingIds: ['before', 'hit'],
      summary: '询问毛笔快递并确认已取回。',
    });
    expect(result.items[0].recordings?.map((row) => row.id)).toEqual(['before', 'hit']);
    expect(result.items[1].recordingIds).toEqual(['later']);
    expect(f.model.run).toHaveBeenCalledTimes(1);
  });

  it('rejects one model topic citing separate conversations even on the same day', async () => {
    const f = fixture();
    const rows = [
      { id: 'a', startedAt: '2026-10-30T01:00:00Z', durationSeconds: 10 },
      { id: 'b', startedAt: '2026-10-30T02:00:00Z', durationSeconds: 10 },
    ];
    f.fetcher.mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/recordings') return Response.json({ items: rows, total: 2 });
      const row = rows.find((row) => path.endsWith(`/${row.id}`));
      return Response.json({
        recording: row,
        utterances: [
          {
            id: `${row?.id}-u`,
            recordingId: row?.id,
            startSeconds: 0,
            endSeconds: 1,
            text: '合成数据',
            person: '未知',
          },
        ],
      });
    });
    f.model.run.mockResolvedValueOnce({
      answer: '不应通过',
      items: [{ sourceIds: ['a-u', 'b-u'], summary: '错误混合' }],
    });
    await expect(f.service.search(owner, '毛笔')).rejects.toMatchObject({ status: 502 });
  });

  it('keeps independent topics within the same conversation and separate local dates', async () => {
    const f = fixture();
    const row = {
      id: 'night',
      cameraName: '客厅',
      startedAt: '2026-10-30T15:59:50Z',
      durationSeconds: 60,
    };
    f.fetcher.mockImplementation(async (url) =>
      new URL(String(url)).pathname === '/v1/recordings'
        ? Response.json({ items: [row], total: 1 })
        : Response.json({
            recording: row,
            utterances: [
              {
                id: 'parcel',
                recordingId: 'night',
                startSeconds: 0,
                endSeconds: 2,
                text: '毛笔取回',
                person: '未知',
              },
              {
                id: 'storage',
                recordingId: 'night',
                startSeconds: 4,
                endSeconds: 6,
                text: '讨论NAS',
                person: '未知',
              },
              {
                id: 'tomorrow',
                recordingId: 'night',
                startSeconds: 12,
                endSeconds: 14,
                text: '跨日谈话',
                person: '未知',
              },
            ],
          })
    );
    f.model.run.mockResolvedValueOnce({
      answer: '三个独立话题',
      items: [
        { sourceIds: ['parcel'], summary: '毛笔快递取回' },
        { sourceIds: ['storage'], summary: 'NAS扩容' },
        { sourceIds: ['tomorrow'], summary: '次日内容' },
      ],
    });
    const result = await f.service.search(owner, '话题');
    expect(result.items).toHaveLength(3);
    expect(result.items.map((item) => item.date)).toEqual([
      '2026-10-30',
      '2026-10-30',
      '2026-10-31',
    ]);
  });
});
