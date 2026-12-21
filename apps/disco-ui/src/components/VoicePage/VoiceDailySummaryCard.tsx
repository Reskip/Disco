import type { VoiceDailySummaryView } from '@disco/core/types';
import { Alert, Empty, Flex, Spin, Timeline, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { voiceApi, voiceTime } from './voiceApi';

export function voiceShanghaiDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

/** Read-only timeline. The daemon owns automatic generation and retries. */
export function VoiceDailySummaryCard({ date, refreshKey }: { date: string; refreshKey: number }) {
  const { token } = theme.useToken();
  const [summary, setSummary] = useState<VoiceDailySummaryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Corrections explicitly refresh cited source versions.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let controller: AbortController;
    const load = async () => {
      controller = new AbortController();
      let delay = 30_000;
      try {
        const value = await voiceApi.summary(date, undefined, controller.signal);
        if (cancelled) return;
        setSummary(value);
        setError(false);
        if (value.status === 'queued' || value.status === 'running') delay = 5000;
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) {
          setLoading(false);
          timer = window.setTimeout(() => void load(), delay);
        }
      }
    };
    setSummary(null);
    setLoading(true);
    setError(false);
    void load();
    return () => {
      cancelled = true;
      controller?.abort();
      window.clearTimeout(timer);
    };
  }, [date, refreshKey]);

  const sourceById = new Map(summary?.sources.map((source) => [source.id, source]));
  const points = (summary?.summary?.items ?? [])
    .flatMap((item) => {
      const sources = item.sourceIds
        .map((id) => sourceById.get(id))
        .filter((source): source is VoiceDailySummaryView['sources'][number] => Boolean(source))
        .sort((a, b) => a.absoluteStartAt.localeCompare(b.absoluteStartAt));
      if (!sources.length) return [];
      const first = sources[0];
      const last = sources[sources.length - 1];
      const startAt = item.startAt ?? first.absoluteStartAt;
      const endAt = item.endAt ?? last.absoluteStartAt;
      return [{ item, startAt, endAt }];
    })
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
  const processing = summary && ['queued', 'running', 'stale'].includes(summary.status);
  const emptyDescription =
    summary?.status === 'ready' && summary.sources.length > 0 && !summary.summary?.items.length
      ? '当天没有值得保留的内容'
      : '当天还没有谈话';

  return (
    <Flex vertical gap={token.margin}>
      {(loading || processing) && points.length === 0 && (
        <Flex justify="center">
          <Spin size="small" aria-label="正在加载谈话" />
        </Flex>
      )}
      {(error || summary?.status === 'failed') && (
        <Alert type="warning" showIcon title="暂时无法读取谈话。" />
      )}
      {!loading && !points.length && !error && !processing && summary?.status !== 'failed' && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyDescription} />
      )}
      {points.length > 0 && (
        <Timeline
          mode="start"
          titleSpan={`${token.fontSize * 8.5}px`}
          styles={{
            itemHeader: { textAlign: 'start' },
            itemContent: { minWidth: 0 },
          }}
          items={points.map(({ item, startAt, endAt }) => ({
            key: `${item.kind}:${item.text}:${item.sourceIds.join(',')}`,
            title: (
              <Typography.Text type="secondary" style={{ whiteSpace: 'nowrap' }}>
                {voiceTime(startAt)}
                {voiceTime(endAt) !== voiceTime(startAt) ? `–${voiceTime(endAt)}` : ''}
              </Typography.Text>
            ),
            content: (
              <Typography.Paragraph style={{ margin: 0, overflowWrap: 'anywhere' }}>
                {item.text}
              </Typography.Paragraph>
            ),
          }))}
        />
      )}
    </Flex>
  );
}
