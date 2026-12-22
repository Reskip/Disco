import { DownOutlined, UpOutlined } from '@ant-design/icons';
import type { LeaderboardEntry, TokenPricingPreferences } from '@disco-live/client';
import { Button, Empty, Typography, theme } from 'antd';
import type React from 'react';
import { useId, useMemo, useRef, useState } from 'react';
import { useLocale } from '../../../contexts/LocaleContext';
import { formatTokenCount } from '../../../utils/formatTokenCount';
import { estimateEntriesCostCny, formatEstimatedCny } from '../../../utils/tokenPricing';

const { Text } = Typography;

const MODEL_PREVIEW_ROWS = 4;
export const ModelUsageList: React.FC<{
  entries: LeaderboardEntry[];
  locale: string;
  tokenPricing?: TokenPricingPreferences;
}> = ({ entries, locale, tokenPricing }) => {
  const { token } = theme.useToken();
  const { t } = useLocale();
  const listId = useId();
  const listRef = useRef<HTMLElement>(null);
  const [expandedHeight, setExpandedHeight] = useState<number>();
  const rankedEntries = useMemo(
    () =>
      entries
        .filter((entry) => Boolean(entry.model?.trim()) && entry.totalTokens > 0)
        .sort((left, right) => {
          const tokenDifference = right.totalTokens - left.totalTokens;
          if (tokenDifference !== 0) return tokenDifference;
          return (left.model || '').localeCompare(right.model || '', locale);
        }),
    [entries, locale]
  );
  const maxModelTokens = rankedEntries[0]?.totalTokens ?? 0;
  const canExpand = rankedEntries.length > MODEL_PREVIEW_ROWS;
  const expanded = canExpand && expandedHeight !== undefined;
  const visibleEntries = expanded ? rankedEntries : rankedEntries.slice(0, MODEL_PREVIEW_ROWS);

  return (
    <div
      data-testid="token-model-usage"
      style={{ display: 'flex', minHeight: 0, height: '100%', flexDirection: 'column' }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          minHeight: token.controlHeightSM,
          marginBottom: token.marginSM,
          gap: token.marginXS,
        }}
      >
        <Text strong style={{ display: 'block', fontSize: token.fontSize }}>
          {t('tokenUsageByModel')}
        </Text>
        {canExpand && (
          <Button
            type="link"
            size="small"
            aria-controls={listId}
            aria-expanded={expanded}
            icon={expanded ? <UpOutlined aria-hidden /> : <DownOutlined aria-hidden />}
            iconPlacement="end"
            style={{ fontSize: token.fontSizeSM, paddingInline: token.paddingXXS }}
            onClick={() => {
              const list = listRef.current;
              if (!list) return;
              if (expanded) list.scrollTop = 0;
              // Preserve the preview's height even when narrow layouts wrap each row.
              setExpandedHeight(expanded ? undefined : list.getBoundingClientRect().height);
            }}
          >
            {expanded ? t('collapseModels') : t('showAllModels')}
          </Button>
        )}
      </div>
      {rankedEntries.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('noActivity')} />
      ) : (
        <section
          id={listId}
          ref={listRef}
          aria-label={t('tokenUsageByModel')}
          tabIndex={expanded ? 0 : undefined}
          style={{
            display: 'grid',
            gap: 5,
            minHeight: 0,
            maxHeight: expanded ? expandedHeight : undefined,
            paddingRight: expanded ? 5 : 0,
            containerType: 'inline-size',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gridAutoRows: 'max-content',
            overflowY: expanded ? 'auto' : undefined,
            overflowX: expanded ? 'hidden' : undefined,
          }}
        >
          {visibleEntries.map((entry, index) => {
            const model = entry.model || '—';
            const estimatedCost = estimateEntriesCostCny([entry], tokenPricing);
            const percent = maxModelTokens > 0 ? (entry.totalTokens / maxModelTokens) * 100 : 0;
            return (
              <div
                key={model}
                className="disco-token-model-row"
                data-testid="token-model-row"
                data-model-key={model}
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
                  className="disco-token-model-rank"
                  type="secondary"
                  style={{ fontSize: token.fontSizeSM, textAlign: 'center' }}
                >
                  {index + 1}
                </Text>
                <Text
                  className="disco-token-model-name"
                  ellipsis
                  style={{ minWidth: 0, fontSize: token.fontSize }}
                >
                  {model}
                </Text>
                <div
                  className="disco-token-model-bar"
                  style={{
                    height: 5,
                    overflow: 'hidden',
                    borderRadius: 999,
                    background: token.colorFillSecondary,
                  }}
                >
                  <div
                    data-testid="token-model-bar-fill"
                    style={{
                      width: entry.totalTokens > 0 ? `max(3px, ${percent}%)` : 0,
                      height: '100%',
                      borderRadius: 999,
                      background: token.colorPrimary,
                    }}
                  />
                </div>
                <div
                  className="disco-token-model-metrics"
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
        </section>
      )}
    </div>
  );
};
