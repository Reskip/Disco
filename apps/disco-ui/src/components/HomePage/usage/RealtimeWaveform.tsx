import type { LeaderboardEntry } from '@disco-live/client';
import { Segmented, Typography, theme } from 'antd';
import type React from 'react';
import { useId, useMemo, useState } from 'react';
import { useLocale } from '../../../contexts/LocaleContext';
import { useOptionalTheme } from '../../../contexts/ThemeContext';
import { formatTokenCount, formatTokenRate } from '../../../utils/formatTokenCount';
import {
  buildThirtySecondTokenSeries,
  HOUR_MS,
  resampleTokenSeries,
  smoothActivitySeries,
  THIRTY_SECONDS_MS,
} from './activity';
import { dashboardSegmentedStyle } from './segments';
import { aggregateTokenUsageInWindow, DAY_MS } from './tokenData';

const { Text } = Typography;

export const RealtimeWaveform: React.FC<{
  entries: LeaderboardEntry[];
  locale: string;
}> = ({ entries, locale }) => {
  const { token } = theme.useToken();
  const { t } = useLocale();
  const [range, setRange] = useState<'1h' | '1d'>('1h');
  const [sampleIndex, setSampleIndex] = useState<number | null>(null);
  const width = 520;
  const height = 174;
  const padding = 10;
  // Freeze the last bucket boundary with the data. Moving the pointer and
  // switching ranges must not shift the time labels between refreshes.
  const { raw, knowledge, end } = useMemo(() => {
    const now = new Date();
    return {
      raw: buildThirtySecondTokenSeries(
        entries.map((row) => ({
          ...row,
          totalTokens: Math.max(0, row.totalTokens - (row.knowledgeTokens ?? 0)),
        })),
        DAY_MS / THIRTY_SECONDS_MS,
        now
      ),
      knowledge: buildThirtySecondTokenSeries(
        entries.map((row) => ({
          ...row,
          totalTokens: Math.min(row.totalTokens, row.knowledgeTokens ?? 0),
        })),
        DAY_MS / THIRTY_SECONDS_MS,
        now
      ),
      end: (Math.floor(now.getTime() / THIRTY_SECONDS_MS) + 1) * THIRTY_SECONDS_MS,
    };
  }, [entries]);
  const durationMs = range === '1h' ? HOUR_MS : DAY_MS;
  const totals = useMemo(
    () => aggregateTokenUsageInWindow(entries, durationMs, new Date(end - 1)),
    [durationMs, entries, end]
  );
  const { points, path, area, active, secondary } = useMemo(() => {
    const samples =
      range === '1h' ? raw.slice(-HOUR_MS / THIRTY_SECONDS_MS) : resampleTokenSeries(raw, 144);
    // Smooth only the high-frequency trace. Daily points already aggregate
    // 20 buckets each. Preserve their exact ratios on a shared linear axis.
    const trend = range === '1h' ? smoothActivitySeries(samples) : samples;
    const kbSamples = range === '1d' ? resampleTokenSeries(knowledge, 144) : [];
    const max = Math.max(1, ...trend, ...kbSamples);
    const curve = (values: number[], heights = values) => {
      const points = values.map((tokens, index) => {
        const x = padding + (index / Math.max(1, values.length - 1)) * (width - padding * 2);
        const y = height - padding - (heights[index] / max) * (height - padding * 2);
        return { x, y, tokens };
      });
      // Monotone cubic interpolation on evenly spaced samples keeps peaks
      // and zero runs intact without forcing a flat tangent at every point.
      const slope = points.map(({ y }, i) => {
        const left = y - (points[i - 1]?.y ?? y);
        const right = (points[i + 1]?.y ?? y) - y;
        return left * right > 0 ? (2 * left * right) / (left + right) : 0;
      });
      const path = points.reduce((result, point, index) => {
        if (index === 0) return `M ${point.x} ${point.y}`;
        const previous = points[index - 1];
        const dx = (point.x - previous.x) / 3;
        const y1 = previous.y + slope[index - 1] / 3;
        const y2 = point.y - slope[index] / 3;
        return `${result} C ${previous.x + dx} ${y1}, ${point.x - dx} ${y2}, ${point.x} ${point.y}`;
      }, '');
      return { points, path };
    };
    const { points, path } = curve(samples, trend);
    const secondary = kbSamples.length ? curve(kbSamples) : null;
    const area = `${path} L ${width - padding} ${height - padding} L ${padding} ${height - padding} Z`;
    const active = samples.some((value) => value > 0) || kbSamples.some((value) => value > 0);
    return { points, path, area, active, secondary };
  }, [raw, knowledge, range]);

  const time = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    [locale]
  );
  const hoverIndex = Math.min(sampleIndex ?? points.length - 1, points.length - 1);
  const hoverPoint = points[hoverIndex];
  const hoverX = (hoverPoint.x / width) * 100;
  const hoverY = (hoverPoint.y / height) * 100;
  const sampleDurationMs = durationMs / points.length;
  const sampleStart = end - (points.length - hoverIndex) * sampleDurationMs;
  const sampleTime = time.format(sampleStart);
  const sampleRate = formatTokenRate(hoverPoint.tokens / (sampleDurationMs / 1_000));
  const secondaryPoint = secondary?.points[hoverIndex];
  const secondaryRate = secondaryPoint
    ? formatTokenRate(secondaryPoint.tokens / (sampleDurationMs / 1_000))
    : null;
  const isDark = useOptionalTheme()?.isDark ?? false;
  const conversationColor = token.colorPrimary;
  const conversationFill = token.colorPrimary;
  const knowledgeColor = isDark
    ? `color-mix(in srgb, ${token.colorTextBase} 84%, ${token.colorPrimary} 16%)`
    : token.colorTextSecondary;
  const knowledgeText = isDark ? knowledgeColor : token.colorText;
  const directLabel = locale.startsWith('zh') ? '对话' : 'Direct';
  const kbLabel = locale.startsWith('zh') ? '后台任务' : 'Background tasks';
  const rateRow: React.CSSProperties = {
    display: 'flex',
    justifyContent: 'space-between',
    columnGap: token.marginXS,
    whiteSpace: 'nowrap',
  };
  const inspectSample = (event: React.PointerEvent<HTMLInputElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width) return;
    const x = ((event.clientX - bounds.left) / bounds.width) * width;
    const ratio = Math.max(0, Math.min(1, (x - padding) / (width - 2 * padding)));
    setSampleIndex(Math.round(ratio * (points.length - 1)));
  };
  const gradientId = useId();

  return (
    <div style={{ display: 'flex', flex: 1, flexDirection: 'column', minWidth: 0 }}>
      <div
        style={{
          marginBottom: 8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
        }}
      >
        <Text strong style={{ display: 'block', fontSize: token.fontSize }}>
          {t('realtimeActivity')}
        </Text>
        <Segmented
          aria-label={t('realtimeActivity')}
          size="middle"
          shape="round"
          value={range}
          onChange={(value) => {
            setSampleIndex(null);
            setRange(value as '1h' | '1d');
          }}
          options={[
            {
              label: locale.startsWith('zh') ? '1 小时' : '1 hour',
              value: '1h',
            },
            {
              label: locale.startsWith('zh') ? '24 小时' : '24 hours',
              value: '1d',
            },
          ]}
          style={dashboardSegmentedStyle(token)}
        />
      </div>
      <div
        className="disco-token-activity"
        style={{
          position: 'relative',
          flex: 1,
          minHeight: height,
          overflow: 'hidden',
          borderRadius: token.borderRadiusLG,
          background: token.colorFillQuaternary,
          border: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        <svg
          role="img"
          aria-label={t('realtimeActivity')}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'block',
            width: '100%',
            height: '100%',
          }}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={conversationFill} stopOpacity="0.3" />
              <stop offset="100%" stopColor={conversationFill} stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0.25, 0.5, 0.75].map((ratio) => (
            <line
              key={ratio}
              x1="0"
              x2={width}
              y1={height * ratio}
              y2={height * ratio}
              stroke={token.colorBorderSecondary}
              strokeOpacity={isDark ? 1 : 0.65}
              strokeWidth="1"
              strokeDasharray="3 6"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <path d={area} fill={`url(#${gradientId})`} />
          <path
            data-series="conversation"
            d={path}
            fill="none"
            stroke={conversationColor}
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          {secondary && (
            <path
              data-series="knowledge"
              d={secondary.path}
              stroke={knowledgeColor}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {sampleIndex !== null && secondaryPoint && (
            <circle
              cx={secondaryPoint.x}
              cy={secondaryPoint.y}
              r="4"
              fill={token.colorBgContainer}
              stroke={knowledgeColor}
              strokeWidth="2"
            />
          )}
          {sampleIndex !== null && (
            <line
              x1={hoverPoint.x}
              x2={hoverPoint.x}
              y1="0"
              y2={height}
              stroke={token.colorTextSecondary}
              strokeWidth="1"
              strokeDasharray="3 4"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {sampleIndex !== null && (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              pointerEvents: 'none',
              left: `${hoverX}%`,
              top: `${hoverY}%`,
              transform: 'translate(-50%, -50%)',
              width: 10,
              height: 10,
              boxSizing: 'border-box',
              borderRadius: '50%',
              border: `2px solid ${conversationColor}`,
              background: token.colorBgContainer,
            }}
          />
        )}
        {!active && sampleIndex === null && (
          <Text
            type="secondary"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              pointerEvents: 'none',
            }}
          >
            {t('noActivity')}
          </Text>
        )}
        <input
          type="range"
          aria-label={t('realtimeActivity')}
          min={0}
          max={points.length - 1}
          value={hoverIndex}
          aria-valuetext={
            secondaryRate
              ? `${sampleTime} · ${directLabel} ${sampleRate} · ${kbLabel} ${secondaryRate}`
              : `${sampleTime} · ${directLabel} ${sampleRate}`
          }
          onChange={(event) => setSampleIndex(event.currentTarget.valueAsNumber)}
          onPointerEnter={inspectSample}
          onPointerMove={inspectSample}
          onPointerLeave={() => setSampleIndex(null)}
          onPointerUp={(event) => {
            if (event.pointerType === 'touch') setSampleIndex(null);
          }}
          onPointerCancel={() => setSampleIndex(null)}
          onBlur={() => setSampleIndex(null)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setSampleIndex(null);
          }}
          style={{
            position: 'absolute',
            inset: 0,
            margin: 0,
            opacity: 0,
            width: '100%',
            height: '100%',
            cursor: 'crosshair',
          }}
        />
        {sampleIndex !== null && (
          <div
            role="tooltip"
            style={{
              position: 'absolute',
              pointerEvents: 'none',
              left: `${hoverX}%`,
              top: `${hoverY}%`,
              transform: `translate(-${hoverX}%, ${hoverPoint.y < height / 2 ? '12px' : 'calc(-100% - 12px)'})`,
              display: 'grid',
              gridTemplateColumns: 'auto auto',
              alignItems: 'center',
              width: 'max-content',
              boxSizing: 'border-box',
              maxWidth: 'calc(100% - 12px)',
              gap: `${token.marginXXS}px ${token.marginXS}px`,
              paddingBlock: token.paddingXXS,
              paddingInline: token.paddingXS,
              background: token.colorBgElevated,
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadius,
              boxShadow: token.boxShadowSecondary,
              fontSize: token.fontSizeSM,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span
              style={{ color: token.colorTextSecondary, gridRow: secondaryRate ? '1 / 3' : 'auto' }}
            >
              {sampleTime}
            </span>
            <strong style={{ ...rateRow, color: token.colorPrimaryText }}>
              {secondaryRate && <span>{directLabel} </span>}
              <span>{sampleRate}</span>
            </strong>
            {secondaryRate && (
              <strong style={{ ...rateRow, color: knowledgeText }}>
                <span>{kbLabel} </span>
                <span>{secondaryRate}</span>
              </strong>
            )}
          </div>
        )}
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(3, 1fr)',
          gap: 8,
          marginTop: 10,
          paddingTop: 10,
          borderTop: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        {[
          [t('inputTokens'), totals.inputTokens],
          [t('outputTokens'), totals.outputTokens],
          [t('cacheTokens'), totals.cacheTokens],
        ].map(([label, value]) => (
          <div key={String(label)} style={{ minWidth: 0, textAlign: 'center' }}>
            <Text strong style={{ display: 'block', fontSize: 13 }}>
              {formatTokenCount(Number(value))}
            </Text>
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {label}
            </Text>
          </div>
        ))}
      </div>
    </div>
  );
};
