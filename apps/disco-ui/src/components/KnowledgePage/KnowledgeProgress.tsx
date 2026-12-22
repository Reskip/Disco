import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  DownOutlined,
  Loading3QuartersOutlined,
} from '@ant-design/icons';
import type {
  KnowledgeLibraryStatus,
  KnowledgeOverview,
  KnowledgeProcessingFilter,
  KnowledgeSummaryBatch,
} from '@disco/core/types';
import {
  Alert,
  Button,
  Card,
  Collapse,
  Flex,
  Popover,
  Progress,
  Space,
  Typography,
  theme,
} from 'antd';
import { type CSSProperties, useState } from 'react';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { formatDate, formatSummaryProgress } from './knowledgePresentation';
import type { ProgressSnapshot } from './wikiCache';
import './KnowledgeProgress.css';

function completionPercent(completed: number, total: number): number {
  if (!total) return 0;
  return completed === total ? 100 : Math.min(99, Math.round((completed / total) * 100));
}

type CurationProps = {
  status: KnowledgeLibraryStatus | null;
  cached?: ProgressSnapshot;
  mobile?: boolean;
  stale?: boolean;
};

function resultTime(value?: string) {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', {
    ...(date.toDateString() === new Date().toDateString()
      ? {}
      : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function EmptyKnowledgeDirectory({ status }: { status: KnowledgeLibraryStatus }) {
  const { token } = theme.useToken();
  const summary = status.processing?.summary;
  const busy = summary?.batch?.state === 'running' || summary?.state === 'running';
  return (
    <div style={{ paddingBlock: token.paddingLG, fontSize: token.fontSizeLG }}>
      {busy ? '暂无已发布词条' : '暂无词条'}
    </div>
  );
}

function Timing({ label, value }: { label: string; value?: string }) {
  return (
    <div className="knowledge-batch-row">
      <span>{label}</span>
      <time dateTime={value}>{resultTime(value)}</time>
    </div>
  );
}

function Job({ title, active = false }: { title: string; active?: boolean }) {
  return (
    <div className="knowledge-batch-job" data-active={active || undefined}>
      <span>{active ? '正在归纳' : '接下来'}</span>
      <span title={title}>{title}</span>
    </div>
  );
}

function waitingLabel(summary: ProgressSnapshot) {
  switch (summary.state) {
    case 'paused':
      return '整理已暂停';
    case 'retry':
      return '等待重试';
    case 'indexing':
      return '正在建立索引';
    case 'archiving':
      return '正在同步会话';
    case 'queued':
      return summary.queueReason === 'busy' ? '正在处理其他用户的任务' : '已排队';
    default:
      return undefined;
  }
}

// The original snapshot also includes conversations no longer eligible for this batch.
function visibleBatchSize({ completed, processing, pending }: KnowledgeSummaryBatch) {
  return completed + processing + pending;
}

function BatchDetail({
  batch,
  summary,
}: {
  batch: KnowledgeSummaryBatch;
  summary: ProgressSnapshot;
}) {
  if (batch.state === 'checking') {
    return <Timing label="检查新增和修改的会话" value={batch.checkedAt} />;
  }
  if (batch.state === 'completed' || batch.state === 'empty') {
    return (
      <>
        {batch.state === 'empty' ? (
          <Timing label="上次检查" value={batch.checkedAt} />
        ) : (
          <>
            <div className="knowledge-batch-pair">
              <b>已整理 {batch.completed} 条会话</b>
              <time dateTime={batch.completedAt}>{resultTime(batch.completedAt)}</time>
            </div>
            <div className="knowledge-batch-updates">
              <span>
                新增 <b>{batch.added}</b> 篇
              </span>
              <span>
                更新 <b>{batch.updated}</b> 篇
              </span>
            </div>
          </>
        )}
        <Timing label="下次检查" value={batch.nextCheckAt} />
      </>
    );
  }
  const { completed, processing, pending, current, next } = batch;
  const total = visibleBatchSize(batch);
  const waiting = processing === 0 ? waitingLabel(summary) : undefined;
  return (
    <>
      <div className="knowledge-batch-counts">
        <span>
          已处理<b>{completed}</b>
        </span>
        <span>
          处理中<b>{processing}</b>
        </span>
        <span>
          待处理<b>{pending}</b>
        </span>
      </div>
      <div
        className="knowledge-batch-track"
        role="progressbar"
        aria-label="本批已处理会话"
        aria-valuemin={0}
        aria-valuenow={completed}
        aria-valuemax={total}
      >
        <i style={{ width: `${(100 * completed) / Math.max(total, 1)}%` }} />
        {processing > 0 && (
          <i style={{ width: `${(100 * processing) / Math.max(total, 1)}%`, minWidth: 2 }} />
        )}
      </div>
      {waiting && <div className="knowledge-batch-wait">{waiting}</div>}
      {processing > 0 && current && <Job active title={current} />}
      {pending > 0 && next && <Job title={next} />}
    </>
  );
}

const batchLabels = {
  initial: '整理进度',
  checking: '正在检查更新',
  running: '正在整理',
  manual: '正在整理',
  completed: '所有任务已完成',
  empty: '所有任务已完成',
  stale: '正在重新连接',
  paused: '整理已暂停',
  retry: '等待重试',
} as const;

function displayMode(summary?: ProgressSnapshot, stale?: boolean, manual?: string) {
  if (stale) return 'stale';
  if (!summary) return 'initial';
  if (summary.state === 'paused') return 'paused';
  if (summary.batch) return summary.batch.state;
  if (summary.state === 'retry') return summary.state;
  if (summary.state === 'running' && manual) return 'manual';
  return 'checking';
}

export function KnowledgeCuration({ status, stale, cached }: CurationProps) {
  const { token } = theme.useToken();
  const palette = useOptionalTheme()?.getCurrentThemeConfig().token;
  const colors = {
    '--knowledge-gold': palette?.colorPrimary ?? token.colorPrimary,
    '--knowledge-active': palette?.colorInfo ?? token.colorInfo,
  } as CSSProperties;
  const [expanded, setExpanded] = useState(false);
  const live = status?.processing?.summary;
  const summary = status ? live : cached;
  const batch = summary?.batch;
  const title = live?.activeArticleTitle || live?.active;
  const mode = displayMode(summary, stale, title);
  const label = batchLabels[mode];
  const done = mode === 'empty' || mode === 'completed';
  const manual = mode === 'manual' ? title : undefined;
  const counter =
    batch && mode === 'running' ? `${batch.completed} / ${visibleBatchSize(batch)}` : undefined;
  const waiting =
    mode === 'initial' ||
    mode === 'paused' ||
    mode === 'retry' ||
    (mode === 'running' && !batch?.processing);
  const Icon = done
    ? CheckCircleOutlined
    : waiting
      ? ClockCircleOutlined
      : Loading3QuartersOutlined;
  const hasDetail = !stale && mode !== 'paused' && !!(batch || manual);
  const icon = (
    <Icon className="knowledge-batch-icon" aria-hidden spin={Icon === Loading3QuartersOutlined} />
  );
  if (!hasDetail) {
    return (
      <aside aria-label="全库整理" aria-live="polite" style={colors}>
        <span className="knowledge-batch-trigger" data-mode={mode}>
          {icon}
          {label}
        </span>
      </aside>
    );
  }
  return (
    <aside aria-label="全库整理" aria-live="polite" style={colors}>
      <Popover
        trigger="click"
        placement="bottomRight"
        arrow={false}
        destroyOnHidden
        styles={{
          container: { padding: 0, border: `1px solid ${token.colorBorder}`, borderRadius: 14 },
        }}
        open={expanded}
        onOpenChange={setExpanded}
        content={
          <div className="knowledge-batch-panel" data-mode={mode} style={colors}>
            {batch && summary && <BatchDetail batch={batch} summary={summary} />}
            {manual && <Job active title={manual} />}
          </div>
        }
      >
        <Button
          type="text"
          className="knowledge-batch-trigger"
          data-mode={mode}
          aria-label="整理详情"
          aria-expanded={expanded}
          aria-description={counter ? `${label} ${counter}` : label}
          style={{ color: token.colorTextBase }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && expanded) {
              event.stopPropagation();
              setExpanded(false);
            }
          }}
        >
          {icon}
          <span>{label}</span>
          {counter && <strong>{counter}</strong>}
          <DownOutlined className="knowledge-batch-arrow" aria-hidden rotate={expanded ? 180 : 0} />
        </Button>
      </Popover>
    </aside>
  );
}

export function KnowledgeProgress({
  status,
  mobile = false,
  issues,
  onShowProcessing,
}: {
  status: KnowledgeLibraryStatus;
  mobile?: boolean;
  issues?: KnowledgeOverview['issues'];
  onShowProcessing?: (view: 'sources' | 'notes', processing: KnowledgeProcessingFilter) => void;
}) {
  const { token } = theme.useToken();
  const index = status.processing?.index;
  const summary = status.processing?.summary;
  const indexed = index?.indexed ?? Math.max(0, status.total - status.pendingIndex);
  const indexTotal = indexed + (index?.pending ?? status.pendingIndex) + (index?.failed ?? 0);
  const summaryTotal = (summary?.completed ?? 0) + (summary?.pending ?? 0) + (summary?.failed ?? 0);
  const processingLink = (
    view: 'sources' | 'notes',
    processing: KnowledgeProcessingFilter,
    label: string
  ) =>
    onShowProcessing ? (
      <Button
        type="link"
        size="small"
        onClick={() => onShowProcessing(view, processing)}
        style={{ padding: 0, height: 'auto', whiteSpace: 'normal', textAlign: 'left' }}
      >
        {label}
      </Button>
    ) : (
      <Typography.Text type="secondary">{label}</Typography.Text>
    );
  const content = (
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Flex gap={token.marginLG} wrap>
        <Space orientation="vertical" size={token.marginXS} style={{ flex: '1 1 240px' }}>
          <Typography.Text strong>
            原始归档 · {status.conversations + status.documents} 份已保留
          </Typography.Text>
          <Typography.Text type={status.sync?.state === 'error' ? 'danger' : 'secondary'}>
            {status.sync?.message || '会话和附件自动同步到本地资料库'}
          </Typography.Text>
          <Typography.Text type="secondary">
            {status.sync?.lastCompletedAt
              ? `最近同步 ${formatDate(status.sync.lastCompletedAt)}`
              : '正在准备首次同步'}
            {status.sync?.intervalSeconds
              ? ` · 每轮完成后 ${status.sync.intervalSeconds} 秒再次检查`
              : ''}
          </Typography.Text>
        </Space>
        <Space orientation="vertical" size={token.marginXS} style={{ flex: '1 1 220px' }}>
          <Typography.Text strong>
            检索索引 · {indexed} / {indexTotal}
          </Typography.Text>
          <Progress
            percent={completionPercent(indexed, indexTotal)}
            showInfo={false}
            status={index?.failed ? 'exception' : undefined}
            aria-label="检索索引进度"
          />
          <Flex wrap gap={token.marginXS} align="center">
            <Typography.Text type={index?.failed ? 'warning' : 'secondary'}>
              待处理 {index?.pending ?? status.pendingIndex}
              {!issues && index?.failed ? ` · ${index.failed} 份失败，后台重试` : ''}
              {!issues && index?.unsupported ? ` · 其中 ${index.unsupported} 份仅文件信息` : ''}
            </Typography.Text>
            {!!issues?.sources.indexErrors &&
              processingLink(
                'sources',
                'index_error',
                `原始资料 ${issues.sources.indexErrors} 份索引失败`
              )}
            {!!issues?.notes.indexErrors &&
              processingLink('notes', 'index_error', `笔记 ${issues.notes.indexErrors} 篇索引失败`)}
            {!!issues?.sources.parseErrors &&
              processingLink(
                'sources',
                'parse_error',
                `${issues.sources.parseErrors} 份正文解析失败`
              )}
            {!!issues?.sources.metadataOnly &&
              processingLink(
                'sources',
                'metadata_only',
                `其中 ${issues.sources.metadataOnly} 份仅文件信息`
              )}
          </Flex>
          {(index?.message || index?.active) && (
            <Typography.Text type="secondary">
              {index.message || `正在索引：${index.active}`}
            </Typography.Text>
          )}
        </Space>
        {!summary?.sources && (
          <Space orientation="vertical" size={token.marginXS} style={{ flex: '1 1 220px' }}>
            <Typography.Text strong>
              知识整理 · {summary?.completed ?? status.notes} 份已处理
            </Typography.Text>
            <Progress
              percent={completionPercent(summary?.completed ?? 0, summaryTotal)}
              showInfo={false}
              status={summary?.failed ? 'exception' : undefined}
              aria-label="知识整理进度"
            />
            <Flex wrap gap={token.marginXS} align="center">
              <Typography.Text type={summary?.failed ? 'warning' : 'secondary'}>
                笔记 {status.notes} 篇 · 待整理 {summary?.pending ?? 0}
                {summary?.archivedOnly ? ` · ${summary.archivedOnly} 份仅归档` : ''}
                {!issues && summary?.failed ? ` · ${summary.failed} 份失败，后台重试` : ''}
              </Typography.Text>
              {!!issues?.sources.summaryErrors &&
                processingLink(
                  'sources',
                  'summary_error',
                  `原始资料 ${issues.sources.summaryErrors} 份整理失败`
                )}
              {!!issues?.notes.summaryErrors &&
                processingLink(
                  'notes',
                  'summary_error',
                  `笔记 ${issues.notes.summaryErrors} 篇整理失败`
                )}
            </Flex>
            <Typography.Text type="secondary" style={{ overflowWrap: 'anywhere' }}>
              {summary?.progress
                ? `${summary.active ? `${summary.active} · ` : ''}${formatSummaryProgress(summary.progress)}`
                : summary?.message ||
                  (summary?.active
                    ? `正在整理：${summary.active}`
                    : '自动生成草稿，确认后由你维护')}
            </Typography.Text>
          </Space>
        )}
      </Flex>
      {status.engine && status.engine.status !== 'ready' && (
        <Alert
          type="warning"
          showIcon
          title={status.engine.message || '语义检索暂不可用，原始资料和关键词查找仍可使用。'}
        />
      )}
    </Space>
  );
  const failed =
    (index?.failed ?? 0) +
    (summary?.sources ? 0 : (summary?.failed ?? 0)) +
    (issues?.sources.parseErrors ?? 0);
  const engineUnavailable = status.engine && status.engine.status !== 'ready';
  return mobile || summary?.sources ? (
    <Collapse
      size="small"
      items={[
        {
          key: 'processing',
          label: (
            <Space orientation="vertical" size={0}>
              <Typography.Text strong>后台处理</Typography.Text>
              <Typography.Text
                type={
                  failed || status.sync?.state === 'error' || engineUnavailable
                    ? 'warning'
                    : 'secondary'
                }
              >
                索引 {indexed}/{indexTotal} · 笔记 {status.notes} 篇
                {failed
                  ? ` · ${failed} 项异常`
                  : status.sync?.state === 'error'
                    ? ' · 同步异常'
                    : engineUnavailable
                      ? ' · 检索未就绪'
                      : ''}
              </Typography.Text>
            </Space>
          ),
          children: content,
        },
      ]}
    />
  ) : (
    <Card size="small" title="后台处理">
      {content}
    </Card>
  );
}
