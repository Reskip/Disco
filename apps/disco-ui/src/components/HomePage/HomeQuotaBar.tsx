import type { CodexWeeklyQuota } from '@disco/core/types';
import type { DiscoClient } from '@disco-live/client';
import { Card, Progress, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { peekHeader, saveHeader, viewScope } from '../../utils/viewCache';

const UNAVAILABLE: CodexWeeklyQuota = {
  status: 'unavailable',
  remainingPercent: null,
  resetsAt: null,
};

type AvailableQuota = Extract<CodexWeeklyQuota, { status: 'ready' }>;
const quotaTTL = 60 * 60_000;

function usable(value?: CodexWeeklyQuota | null): value is AvailableQuota {
  return (
    value?.status === 'ready' &&
    Number.isFinite(value.remainingPercent) &&
    value.remainingPercent >= 0 &&
    value.remainingPercent <= 100 &&
    (value.resetsAt === null || Date.parse(value.resetsAt) > Date.now())
  );
}

export function formatQuotaReset(value: string | null): string {
  if (!value) return '重置时间暂不可用';
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value;
  return `${part('month')} 月 ${part('day')} 日 ${part('hour')}:${part('minute')} 重置`;
}

type QuotaProps = {
  client: DiscoClient | null;
  connected?: boolean;
  currentUserId?: string;
};

export function HomeQuotaBar(props: QuotaProps) {
  return <QuotaBar key={props.currentUserId} {...props} />;
}

function QuotaBar({ client, connected, currentUserId }: QuotaProps) {
  const { token } = theme.useToken();
  const [quota, setQuota] = useState<CodexWeeklyQuota | null>(() => {
    const cached =
      currentUserId && viewScope(currentUserId)
        ? peekHeader<CodexWeeklyQuota>('home:quota')
        : undefined;
    return usable(cached) ? cached : null;
  });
  useEffect(() => {
    if (!client || !connected || !currentUserId) return;
    const scope = viewScope(currentUserId);
    if (scope !== viewScope()) return;
    let disposed = false;
    let pending = false;
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      let result: CodexWeeklyQuota;
      try {
        result = await client.service('codex-quota').find();
      } catch {
        result = UNAVAILABLE;
      } finally {
        pending = false;
      }
      if (disposed || scope !== viewScope()) return;
      if (usable(result)) {
        const expires = Math.min(
          Date.now() + quotaTTL,
          result.resetsAt ? Date.parse(result.resetsAt) : Infinity
        );
        saveHeader('home:quota', result, expires);
        setQuota(result);
      } else {
        setQuota((previous) => (usable(previous) ? previous : UNAVAILABLE));
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 60_000);
    const onVisible = () => void refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [client, connected, currentUserId]);
  useEffect(() => {
    if (!quota?.resetsAt) return;
    const timer = window.setTimeout(
      () => setQuota(UNAVAILABLE),
      Date.parse(quota.resetsAt) - Date.now()
    );
    return () => window.clearTimeout(timer);
  }, [quota?.resetsAt]);
  const remaining = quota?.status === 'ready' ? quota.remainingPercent : null;

  return (
    <Card
      size="small"
      className="disco-home-quota"
      aria-label="本周额度"
      styles={{ body: { padding: '10px 14px' } }}
      style={{
        marginBottom: 0,
        borderRadius: token.borderRadiusLG,
        borderColor: token.colorBorderSecondary,
        background: token.colorBgContainer,
      }}
    >
      <div className="disco-home-quota-row">
        <Typography.Text
          strong
          className="disco-home-quota-title"
          style={{ whiteSpace: 'nowrap', fontSize: 13 }}
        >
          本周额度
        </Typography.Text>
        <Typography.Text
          type="secondary"
          className="disco-home-quota-value"
          style={{ whiteSpace: 'nowrap', fontSize: 12 }}
        >
          {remaining === null ? (
            quota ? (
              '暂无数据'
            ) : (
              '—'
            )
          ) : (
            <>
              剩余{' '}
              <Typography.Text strong style={{ fontSize: 18, fontVariantNumeric: 'tabular-nums' }}>
                {Math.round(remaining)}
                <span style={{ fontSize: 12 }}>%</span>
              </Typography.Text>
            </>
          )}
        </Typography.Text>
        <div className="disco-home-quota-track" style={{ minWidth: 0, lineHeight: 0 }}>
          {remaining !== null && (
            <Progress
              percent={remaining}
              showInfo={false}
              strokeWidth={5}
              strokeColor={token.colorPrimary}
              trailColor={token.colorFillSecondary}
              aria-label="主额度剩余比例"
            />
          )}
        </div>
        <Typography.Text
          type="secondary"
          className="disco-home-quota-reset"
          style={{ whiteSpace: 'nowrap', fontSize: 12 }}
        >
          {quota?.status === 'ready' ? formatQuotaReset(quota.resetsAt) : ' '}
        </Typography.Text>
      </div>
    </Card>
  );
}
