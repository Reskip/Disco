import type { KnowledgeLibraryStatus } from '@disco/core/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EmptyKnowledgeDirectory, KnowledgeCuration, KnowledgeProgress } from './KnowledgeProgress';

describe('knowledge processing progress', () => {
  const status: KnowledgeLibraryStatus = {
    total: 395,
    conversations: 395,
    documents: 0,
    notes: 0,
    humanEdited: 0,
    pendingIndex: 0,
    deleted: 0,
    totalBytes: 0,
    processing: {
      index: { pending: 0, indexed: 395, failed: 0, unsupported: 0 },
      summary: {
        state: 'queued',
        queueReason: 'busy',
        completed: 41,
        pending: 297,
        failed: 0,
        sources: { completed: 41, total: 338, waitingForIndex: 0 },
        archivedOnly: 39,
        internalThreads: 110,
        pendingArticleTitle: '应用层在线状态判定',
        pendingArticleStep: 'revise',
        pendingArticles: 1,
        queue: [
          { title: '应用层在线状态判定', action: 'revise' },
          { title: '地图的坐标系', action: 'analyze' },
        ],
      },
    },
  };
  const batch = {
    state: 'running' as const,
    checkedAt: '2026-12-18T06:00:00Z',
    total: 6,
    completed: 3,
    processing: 1,
    pending: 2,
    current: '采样电阻的接线方式',
    next: '白平衡',
    added: 1,
    updated: 0,
  };
  const trigger = () => screen.getByRole('button', { name: '整理详情' });

  it('shows only the current batch, one proportional track and one upcoming conversation', () => {
    const props = structuredClone(status);
    const summary = props.processing!.summary;
    Object.assign(summary, { batch, state: 'running' });
    const { rerender } = render(<KnowledgeCuration status={props} mobile />);
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(trigger()).toHaveTextContent('正在整理');
    expect(trigger()).toHaveTextContent('3 / 6');
    expect(screen.queryByText('白平衡')).not.toBeInTheDocument();
    fireEvent.click(trigger());
    expect(screen.getByText('已处理')).toHaveTextContent('已处理3');
    expect(screen.getByText('处理中')).toHaveTextContent('处理中1');
    expect(screen.getByText('待处理')).toHaveTextContent('待处理2');
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAccessibleName('本批已处理会话');
    expect(bar).toHaveAttribute('aria-valuenow', '3');
    expect(bar).toHaveAttribute('aria-valuemax', '6');
    expect(bar.children[0]).toHaveStyle({ width: '50%' });
    expect(screen.getByText('正在归纳')).toBeInTheDocument();
    expect(screen.getByText('采样电阻的接线方式')).toBeInTheDocument();
    expect(screen.getAllByText('接下来')).toHaveLength(1);
    expect(screen.getByText('白平衡')).toBeInTheDocument();
    expect(
      screen.queryByText(/已处理的会话|开始|应用层在线状态判定|地图的坐标系|338|297|本批词条/)
    ).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    summary.batch = { ...batch, completed: 5, pending: 0 };
    rerender(<KnowledgeCuration status={props} mobile />);
    expect(trigger()).toHaveTextContent('5 / 6');
    expect(screen.queryByText('接下来')).toBeNull();
    expect(screen.queryByText('白平衡')).toBeNull();
    fireEvent.keyDown(trigger(), { key: 'Escape' });
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
  });

  it('counts only eligible conversations in the live and cached progress displays', () => {
    const props = structuredClone(status);
    const summary = props.processing!.summary;
    const snapshot = {
      ...batch,
      total: 224,
      skipped: 9,
      completed: 5,
      processing: 0,
      pending: 210,
    };
    summary.batch = snapshot;
    const { rerender } = render(<KnowledgeCuration status={null} cached={summary} />);
    expect(trigger()).toHaveTextContent('5 / 215');
    fireEvent.click(trigger());
    expect(screen.getByText('待处理')).toHaveTextContent('待处理210');
    expect(screen.queryByText(/暂缓/)).toBeNull();
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuemax', '215');
    expect(bar.children[0]).toHaveStyle({ width: `${(100 * 5) / 215}%` });

    summary.batch = { ...snapshot, processing: 1, pending: 209 };
    rerender(<KnowledgeCuration status={props} />);
    expect(trigger()).toHaveTextContent('5 / 215');
    expect(trigger()).toHaveAttribute('aria-description', '正在整理 5 / 215');
    expect(screen.getByText('待处理')).toHaveTextContent('待处理209');
    expect(screen.getByRole('progressbar').children[1]).toHaveStyle({ width: `${100 / 215}%` });
    expect(screen.queryByText(/暂缓/)).toBeNull();

    summary.batch = { ...snapshot, state: 'completed', completed: 215, pending: 0 };
    rerender(<KnowledgeCuration status={props} />);
    expect(screen.getByText('已整理 215 条会话')).toBeInTheDocument();
    expect(screen.queryByText(/暂缓/)).toBeNull();
  });

  it('keeps the batch counts for occupied, indexing and retry states, without showing another user or a stale task', () => {
    const props = structuredClone(status);
    const summary = props.processing!.summary;
    summary.batch = { ...batch, processing: 0, pending: 3 };
    const page = () => <KnowledgeCuration status={props} />;
    const { rerender } = render(page());
    fireEvent.click(trigger());
    expect(screen.getByText('正在处理其他用户的任务')).toBeInTheDocument();
    expect(screen.queryByText('采样电阻的接线方式')).toBeNull();
    expect(screen.getByText('白平衡')).toBeInTheDocument();
    expect(screen.getByText('处理中')).toHaveTextContent('处理中0');
    expect(screen.queryByText('正在归纳')).toBeNull();
    summary.state = 'indexing';
    rerender(page());
    expect(screen.getByText('正在建立索引')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
    summary.state = 'retry';
    rerender(page());
    expect(screen.getByText('等待重试')).toBeInTheDocument();
    expect(screen.getByText('待处理')).toHaveTextContent('待处理3');
    expect(screen.queryByText('所有任务已完成')).toBeNull();
  });

  it('replaces large completion summaries with the last and next check only on a quiet check', () => {
    const props = structuredClone(status);
    const summary = props.processing!.summary;
    summary.batch = {
      ...batch,
      state: 'checking',
      total: 0,
      completed: 0,
      pending: 0,
      processing: 0,
    };
    const page = () => <KnowledgeCuration status={props} />;
    const { rerender } = render(page());
    expect(trigger()).toHaveTextContent('正在检查更新');
    fireEvent.click(trigger());
    expect(screen.getByText('检查新增和修改的会话')).toBeInTheDocument();
    summary.state = 'idle';
    summary.batch = {
      ...summary.batch,
      state: 'completed',
      total: 236,
      completed: 236,
      added: 18,
      updated: 12,
      completedAt: '2026-12-18T06:12:00Z',
      nextCheckAt: '2026-12-18T07:12:00Z',
    };
    rerender(page());
    expect(trigger()).toHaveTextContent('所有任务已完成');
    expect(trigger().querySelector('[data-icon="check-circle"]')).toBeTruthy();
    expect(screen.getByText('已整理 236 条会话')).toBeInTheDocument();
    expect(screen.getByText(/新增/)).toHaveTextContent('新增 18 篇');
    expect(screen.getByText(/更新/)).toHaveTextContent('更新 12 篇');
    expect(screen.getByText('下次检查')).toBeInTheDocument();
    expect(screen.queryByText('上次检查')).toBeNull();
    expect(screen.getAllByRole('button')).toEqual([trigger()]);
    expect(screen.queryByText(/接下来|白平衡|已处理的会话|本批词条|全部词条/)).toBeNull();
    summary.batch = {
      ...summary.batch,
      state: 'empty',
      checkedAt: '2026-12-18T07:12:00Z',
      nextCheckAt: '2026-12-18T08:12:00Z',
    };
    rerender(page());
    expect(trigger()).toHaveTextContent('所有任务已完成');
    expect(trigger().querySelector('[data-icon="check-circle"]')).toBeTruthy();
    expect(screen.getByText('上次检查').nextSibling).toHaveAttribute(
      'datetime',
      summary.batch.checkedAt
    );
    expect(screen.getByText('下次检查').nextSibling).toHaveAttribute(
      'datetime',
      summary.batch.nextCheckAt
    );
    expect(screen.queryByText(/已整理|新增|更新|没有新的待处理任务/)).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('does not infer hourly progress or claim completion from lifetime counts or a dropped connection', () => {
    const props = structuredClone(status);
    const summary = props.processing!.summary;
    const { rerender } = render(<KnowledgeCuration status={props} />);
    expect(screen.getByText('正在检查更新')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    summary.state = 'running';
    summary.active = '轨迹处理';
    rerender(<KnowledgeCuration status={props} />);
    expect(trigger()).toHaveTextContent('正在整理');
    fireEvent.click(trigger());
    expect(screen.getByText('轨迹处理')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    summary.batch = { ...batch, state: 'completed' };
    rerender(<KnowledgeCuration status={props} stale />);
    expect(screen.getByText('正在重新连接')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('所有任务已完成')).toBeNull();
    summary.batch = batch;
    summary.state = 'paused';
    rerender(<KnowledgeCuration status={props} />);
    expect(screen.getByText('整理已暂停')).toBeInTheDocument();
  });

  it('keeps the empty directory clear of internal workflow stages and task titles', () => {
    const props = structuredClone(status);
    const { rerender } = render(<EmptyKnowledgeDirectory status={props} />);
    expect(screen.getByText('暂无词条')).toBeInTheDocument();
    props.processing!.summary.batch = batch;
    rerender(<EmptyKnowledgeDirectory status={props} />);
    expect(screen.getByText('暂无已发布词条')).toBeInTheDocument();
    expect(screen.queryByText(/白平衡|修订|复审|应用层在线/)).toBeNull();
  });

  it('keeps body parsing failures visible on mobile even when metadata indexing is complete', () => {
    render(
      <KnowledgeProgress
        mobile
        status={{
          total: 10,
          conversations: 0,
          documents: 10,
          notes: 0,
          humanEdited: 0,
          pendingIndex: 0,
          deleted: 0,
          totalBytes: 100,
          processing: {
            index: { indexed: 10, pending: 0, failed: 0, unsupported: 5 },
            summary: { completed: 3, pending: 0, failed: 0 },
          },
        }}
        issues={{
          sources: { indexErrors: 0, parseErrors: 2, metadataOnly: 5, summaryErrors: 0 },
          notes: { indexErrors: 0, summaryErrors: 0 },
        }}
      />
    );
    expect(screen.getByRole('button', { name: /2 项异常/ })).toBeInTheDocument();
  });

  it('shows an active model wait without marking the queued entry as completed', () => {
    render(
      <KnowledgeProgress
        status={{
          total: 1,
          conversations: 1,
          documents: 0,
          notes: 0,
          humanEdited: 0,
          pendingIndex: 0,
          deleted: 0,
          totalBytes: 10,
          processing: {
            index: { indexed: 1, pending: 0, failed: 0, unsupported: 0 },
            summary: {
              completed: 0,
              pending: 1,
              failed: 0,
              active: '原始会话',
              progress: { phase: 'waiting_model', stage: 'map', completed: 0, total: 1 },
            },
          },
        }}
      />
    );
    expect(screen.getByText('原始会话 · 等待模型响应')).toBeInTheDocument();
    expect(screen.getByText('知识整理 · 0 份已处理')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '知识整理进度' })).toHaveAttribute(
      'aria-valuenow',
      '0'
    );
  });

  it('does not mark a large batch complete while a few entries remain', () => {
    const status: KnowledgeLibraryStatus = {
      total: 1712,
      conversations: 300,
      documents: 1348,
      notes: 64,
      humanEdited: 0,
      pendingIndex: 8,
      deleted: 0,
      totalBytes: 0,
      processing: {
        index: { indexed: 1704, pending: 8, failed: 0, unsupported: 1348 },
        summary: { completed: 299, pending: 1, failed: 0, archivedOnly: 235 },
      },
    };
    const { rerender } = render(<KnowledgeProgress status={status} />);
    expect(screen.getByText('知识整理 · 299 份已处理')).toBeInTheDocument();
    expect(screen.getByText(/笔记 64 篇 · 待整理 1 · 235 份仅归档/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '检索索引进度' })).toHaveAttribute(
      'aria-valuenow',
      '99'
    );
    expect(screen.getByRole('progressbar', { name: '知识整理进度' })).toHaveAttribute(
      'aria-valuenow',
      '99'
    );
    rerender(
      <KnowledgeProgress
        status={{
          ...status,
          pendingIndex: 0,
          processing: {
            index: { indexed: 1712, pending: 0, failed: 0, unsupported: 1348 },
            summary: { completed: 300, pending: 0, failed: 0 },
          },
        }}
      />
    );
    expect(screen.getByRole('progressbar', { name: '检索索引进度' })).toHaveAttribute(
      'aria-valuenow',
      '100'
    );
    expect(screen.getByRole('progressbar', { name: '知识整理进度' })).toHaveAttribute(
      'aria-valuenow',
      '100'
    );
  });
});
