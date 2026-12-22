import type { LeaderboardEntry } from '@disco-live/client';
import { Avatar, Empty, Segmented, Typography, theme } from 'antd';
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useLocale } from '../../../contexts/LocaleContext';
import { formatTokenCount } from '../../../utils/formatTokenCount';
import { formatEstimatedCny } from '../../../utils/tokenPricing';
import { dashboardSegmentedStyle } from './segments';
import { leaderboardUserKey } from './tokenData';

const { Text } = Typography;

export type UserRankingRange = 'today' | 'week' | 'all';

export function rankingFlipKeyframes(deltaY: number): Keyframe[] {
  return Math.abs(deltaY) > 0.5
    ? [
        { transform: `translateY(${deltaY}px)`, opacity: 0.82 },
        { transform: 'translateY(0)', opacity: 1 },
      ]
    : [];
}

function rankingRowTop(element: HTMLDivElement): number {
  const container = element.parentElement;
  if (!container) return element.getBoundingClientRect().top;
  return (
    element.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop
  );
}

export function useRankingFlipAnimation(
  entries: LeaderboardEntry[],
  range: UserRankingRange
): (key: string, element: HTMLDivElement | null) => void {
  const elements = useRef(new Map<string, HTMLDivElement>());
  const previousTop = useRef(new Map<string, number>());
  const previousOrder = useRef(new Map<string, number>());
  const previousRange = useRef<UserRankingRange>(range);
  const animations = useRef(new Map<string, Animation>());

  const setElement = useCallback((key: string, element: HTMLDivElement | null) => {
    if (element) elements.current.set(key, element);
    else elements.current.delete(key);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: new entries change rendered row positions, so refresh the DOM measurements before the next range transition.
  useLayoutEffect(() => {
    for (const animation of animations.current.values()) animation.cancel();
    animations.current.clear();

    const currentTop = new Map<string, number>();
    for (const [key, element] of elements.current) {
      currentTop.set(key, rankingRowTop(element));
    }
    const currentOrder = new Map(
      [...currentTop.entries()]
        .sort((left, right) => left[1] - right[1])
        .map(([key], index) => [key, index])
    );

    const rangeChanged = previousRange.current !== range;
    const reduceMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (rangeChanged && !reduceMotion) {
      for (const [key, element] of elements.current) {
        if (previousOrder.current.get(key) === currentOrder.get(key)) continue;
        const oldTop = previousTop.current.get(key);
        const newTop = currentTop.get(key);
        if (typeof element.animate !== 'function' || oldTop === undefined || newTop === undefined)
          continue;
        const keyframes = rankingFlipKeyframes(oldTop - newTop);
        if (keyframes.length === 0) continue;
        const animation = element.animate(keyframes, {
          duration: 240,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        });
        animations.current.set(key, animation);
      }
    }

    previousTop.current = currentTop;
    previousOrder.current = currentOrder;
    previousRange.current = range;
  }, [entries, range]);

  useEffect(
    () => () => {
      for (const animation of animations.current.values()) animation.cancel();
      animations.current.clear();
    },
    []
  );

  return setElement;
}

export const UserRanking: React.FC<{
  entries: LeaderboardEntry[];
  estimatedCosts: ReadonlyMap<string, number>;
  locale: string;
  range: UserRankingRange;
  onRangeChange: (range: UserRankingRange) => void;
}> = ({ entries, estimatedCosts, locale, range, onRangeChange }) => {
  const { token } = theme.useToken();
  const { t } = useLocale();
  const setRankingElement = useRankingFlipAnimation(entries, range);
  const maxUserTokens = entries.reduce((maximum, entry) => Math.max(maximum, entry.totalTokens), 0);

  return (
    <div style={{ display: 'flex', minHeight: 0, flex: 1, flexDirection: 'column' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 12,
        }}
      >
        <div>
          <Text strong style={{ display: 'block', fontSize: token.fontSize }}>
            {t('byUser')}
          </Text>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
            {t('userRankingHint')}
          </Text>
        </div>
        <Segmented<UserRankingRange>
          aria-label={t('byUser')}
          size="middle"
          shape="round"
          value={range}
          options={[
            { label: t('todayTokens'), value: 'today' },
            { label: t('weekTokens'), value: 'week' },
            { label: t('all'), value: 'all' },
          ]}
          onChange={onRangeChange}
          style={dashboardSegmentedStyle(token)}
        />
      </div>
      {entries.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('noActivity')} />
      ) : (
        <div
          style={{
            display: 'grid',
            gap: 5,
            minHeight: 0,
            maxHeight: 204,
            paddingRight: entries.length > 6 ? 5 : 0,
            containerType: 'inline-size',
            gridTemplateColumns: 'minmax(0, 1fr)',
            overflowY: 'auto',
          }}
        >
          {entries.map((entry, index) => {
            const name = entry.userName || entry.userUsername || t('unknownUser');
            const entryKey = entry.userId || entry.userUsername || `unknown-${name}`;
            const percent = maxUserTokens > 0 ? (entry.totalTokens / maxUserTokens) * 100 : 0;
            const estimatedCost = estimatedCosts.get(leaderboardUserKey(entry)) ?? 0;
            return (
              <div
                key={entryKey}
                ref={(element) => setRankingElement(entryKey, element)}
                className="disco-token-user-row"
                data-testid="token-user-row"
                data-user-key={entryKey}
                style={{
                  display: 'grid',
                  alignItems: 'center',
                  gap: 8,
                  minHeight: 34,
                  padding: '3px 5px',
                  borderRadius: 8,
                }}
              >
                <Text
                  className="disco-token-user-rank"
                  type="secondary"
                  style={{ fontSize: token.fontSizeSM, textAlign: 'center' }}
                >
                  {index + 1}
                </Text>
                <Avatar
                  className="disco-token-user-avatar"
                  size={28}
                  src={entry.userAvatarUrl || undefined}
                  style={{ background: token.colorFillSecondary, color: token.colorText }}
                >
                  {!entry.userAvatarUrl && (entry.userEmoji || name.slice(0, 1).toUpperCase())}
                </Avatar>
                <Text
                  className="disco-token-user-name"
                  ellipsis
                  style={{ fontSize: token.fontSize }}
                >
                  {name}
                </Text>
                <div
                  className="disco-token-user-bar"
                  style={{
                    height: 5,
                    overflow: 'hidden',
                    borderRadius: 999,
                    background: token.colorFillSecondary,
                  }}
                >
                  <div
                    style={{
                      width: entry.totalTokens > 0 ? `max(3px, ${percent}%)` : 0,
                      height: '100%',
                      borderRadius: 999,
                      background: token.colorPrimary,
                      transition: 'width 240ms cubic-bezier(0.22, 1, 0.36, 1)',
                    }}
                  />
                </div>
                <div
                  className="disco-token-user-metrics"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'baseline',
                    justifyContent: 'flex-end',
                    gap: 6,
                    whiteSpace: 'nowrap',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  <Text strong style={{ fontSize: token.fontSize }}>
                    {formatTokenCount(entry.totalTokens)}
                  </Text>
                  <Text
                    style={{
                      color: token.colorPrimaryText,
                      fontSize: token.fontSizeSM + 1,
                      fontWeight: 600,
                    }}
                  >
                    {formatEstimatedCny(estimatedCost, locale)}
                  </Text>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
