import type { DiscoClient, LeaderboardEntry, TokenPricingPreferences } from '@disco-live/client';
import { Empty, theme } from 'antd';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../../contexts/LocaleContext';
import { useDiscoStore } from '../../store/discoStore';
import { estimateEntriesCostCny } from '../../utils/tokenPricing';
import { peekView, readView, viewScope, writeView } from '../../utils/viewCache';
import { HomeQuotaBar } from './HomeQuotaBar';
import { MetricCard } from './usage/MetricCard';
import { ModelUsageList } from './usage/ModelUsageList';
import { RealtimeWaveform } from './usage/RealtimeWaveform';
import { TokenHeatmap } from './usage/TokenHeatmap';
import { discardLegacyUsage, loadUsageRows, usageKey } from './usage/tokenCache';
import type { TokenDashboardData } from './usage/tokenData';
import {
  aggregateUserLeaderboard,
  EMPTY_DATA,
  estimateUserLeaderboardCostsCny,
} from './usage/tokenData';
import type { UserRankingRange } from './usage/UserRanking';
import { UserRanking } from './usage/UserRanking';

const REALTIME_REFRESH_MS = 30_000;
type UsageProps = {
  visibleTiles?: readonly string[];
  renderWidgets?: (widgets: Record<string, React.ReactNode>) => React.ReactNode;
  client: DiscoClient | null;
  connected?: boolean;
  currentUserId?: string;
};

export function HomeTokenUsageCard(props: UsageProps) {
  return (
    <TokenDashboard key={viewScope(props.currentUserId)?.owner ?? props.currentUserId} {...props} />
  );
}

const TokenDashboard: React.FC<UsageProps> = ({
  client,
  connected,
  currentUserId,
  visibleTiles,
  renderWidgets,
}) => {
  const { token } = theme.useToken();
  const { locale, t } = useLocale();
  const currentUser = useDiscoStore((state) =>
    currentUserId ? state.userById.get(currentUserId) : undefined
  );
  const tokenPricing = currentUser?.preferences?.tokenPricing as
    | TokenPricingPreferences
    | undefined;
  const tileKey =
    visibleTiles?.slice().sort().join(',') ?? 'today,week,all,models,users,activity,history';
  const cacheKey = useRef(usageKey(new Date()));
  const [data, setData] = useState<TokenDashboardData>(
    () =>
      (currentUserId &&
        viewScope(currentUserId) &&
        peekView<TokenDashboardData>(cacheKey.current)) ||
      EMPTY_DATA
  );
  const latest = useRef(data);
  useEffect(() => {
    if (!currentUserId) return;
    discardLegacyUsage(currentUserId);
    const scope = viewScope(currentUserId);
    if (!scope || latest.current !== EMPTY_DATA) return;
    const key = cacheKey.current;
    let active = true;
    void readView<TokenDashboardData>(key).then((saved) => {
      if (
        active &&
        saved &&
        latest.current === EMPTY_DATA &&
        viewScope() === scope &&
        cacheKey.current === key
      ) {
        latest.current = saved;
        setData(saved);
      }
    });
    return () => {
      active = false;
    };
  }, [currentUserId]);
  const pending = useRef<symbol | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rankingRange, setRankingRange] = useState<UserRankingRange>('today');

  const loadUsage = useCallback(async () => {
    if (!client || !connected || !currentUserId || document.visibilityState === 'hidden') return;
    const scope = viewScope(currentUserId);
    if (scope !== viewScope()) return;
    if (pending.current) return;
    const request = Symbol();
    pending.current = request;
    const current = () => pending.current === request && viewScope() === scope;
    try {
      const now = new Date();
      const key = usageKey(now);
      if (cacheKey.current !== key) {
        cacheKey.current = key;
        latest.current = EMPTY_DATA;
        setData(EMPTY_DATA);
      }
      const fresh = await loadUsageRows(client, currentUserId, now, tileKey, current);
      if (!current() || !fresh || usageKey(new Date()) !== key) return;
      const next = { ...latest.current, ...fresh };
      if (scope) void writeView(key, next);
      latest.current = next;
      setData(next);
      setError(null);
    } catch {
      if (current() && latest.current === EMPTY_DATA) setError(t('tokenUsageLoadFailed'));
    } finally {
      if (current()) {
        pending.current = null;
      }
    }
  }, [client, connected, currentUserId, tileKey, t]);

  useEffect(() => {
    if (!client || !connected) return;
    const refresh = () => void loadUsage();
    refresh();
    const timer = window.setInterval(refresh, REALTIME_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      pending.current = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, connected, loadUsage]);

  const rankingModels =
    rankingRange === 'today'
      ? data.todayUserModels
      : rankingRange === 'week'
        ? data.weekUserModels
        : data.userModels;
  const rankingEntries = useMemo(
    () => aggregateUserLeaderboard(rankingModels ?? []),
    [rankingModels]
  );
  const rankingEstimatedCosts = useMemo(
    () => estimateUserLeaderboardCostsCny(rankingModels ?? [], tokenPricing),
    [rankingModels, tokenPricing]
  );
  const metrics = useMemo(() => {
    function metric(rows?: LeaderboardEntry[]) {
      return {
        value: rows?.reduce((sum, row) => sum + row.totalTokens, 0) ?? null,
        estimatedCostCny: estimateEntriesCostCny(rows ?? [], tokenPricing),
      };
    }
    return {
      today: metric(data.todayModels),
      week: metric(data.weekModels),
      all: metric(data.allModels),
    };
  }, [data, tokenPricing]);
  const widgets = {
    today: <MetricCard label={t('todayTokens')} {...metrics.today} locale={locale} />,
    week: <MetricCard label={t('weekTokens')} {...metrics.week} locale={locale} />,
    all: <MetricCard label={t('allTimeTokens')} {...metrics.all} locale={locale} />,
    history: (
      <section
        data-testid="token-history-card"
        style={{
          minWidth: 0,
          padding: '14px clamp(12px, 1.8vw, 18px)',
          borderRadius: token.borderRadiusLG,
          border: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
        }}
      >
        <TokenHeatmap entries={data.daily ?? []} locale={locale} />
      </section>
    ),
    models: (
      <section
        data-testid="token-model-card"
        style={{
          minWidth: 0,
          padding: '14px clamp(12px, 1.8vw, 18px)',
          borderRadius: token.borderRadiusLG,
          border: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
        }}
      >
        <ModelUsageList
          entries={data.allModels ?? []}
          locale={locale}
          tokenPricing={tokenPricing}
        />
      </section>
    ),
    quota: <HomeQuotaBar client={client} connected={connected} currentUserId={currentUserId} />,
    users: (
      <div
        data-testid="token-user-ranking-card"
        style={{
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          minHeight: 280,
          padding: 15,
          borderRadius: token.borderRadiusLG,
          border: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
        }}
      >
        <UserRanking
          entries={rankingEntries}
          estimatedCosts={rankingEstimatedCosts}
          locale={locale}
          range={rankingRange}
          onRangeChange={setRankingRange}
        />
      </div>
    ),
    activity: (
      <div
        data-testid="token-realtime-card"
        style={{
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          minHeight: 280,
          padding: 15,
          borderRadius: token.borderRadiusLG,
          border: `1px solid ${token.colorBorderSecondary}`,
          background: token.colorBgContainer,
        }}
      >
        <RealtimeWaveform entries={data.activity ?? []} locale={locale} />
      </div>
    ),
  };
  return (
    <>
      {error && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={error} />}
      {renderWidgets
        ? renderWidgets(widgets)
        : Object.values(widgets).map((node, index) => (
            <div key={Object.keys(widgets)[index]}>{node}</div>
          ))}
    </>
  );
};
