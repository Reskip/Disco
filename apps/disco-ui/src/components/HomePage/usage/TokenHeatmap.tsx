import type { LeaderboardEntry } from '@disco-live/client';
import { Typography, theme } from 'antd';
import type React from 'react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../../../contexts/LocaleContext';
import { useOptionalTheme } from '../../../contexts/ThemeContext';
import { formatTokenCount } from '../../../utils/formatTokenCount';
import { tokenHeatmapPalette } from '.././tokenHeatmapPalette';
import {
  buildDailyTokenCells,
  HEATMAP_CELL_GAP,
  HEATMAP_CELL_SIZE,
  heatmapMonthLabels,
  weeksForHeatmapWidth,
} from './heatmap';

const { Text } = Typography;

export const TokenHeatmap: React.FC<{
  entries: LeaderboardEntry[];
  locale: string;
}> = ({ entries, locale }) => {
  const { token } = theme.useToken();
  const isDark = useOptionalTheme()?.isDark ?? false;
  const { t } = useLocale();
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(300);
  const weeks = weeksForHeatmapWidth(containerWidth);
  const cells = useMemo(() => buildDailyTokenCells(entries, weeks), [entries, weeks]);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const gridWidth = weeks * HEATMAP_CELL_SIZE + Math.max(0, weeks - 1) * HEATMAP_CELL_GAP;
  const days = useMemo(() => cells.filter((cell) => !cell.future), [cells]);
  // The keyboard entry point survives a blur. The transient preview never does.
  const [tabDate, setTabDate] = useState<string>();
  const [previewDate, setPreviewDate] = useState<string>();
  const tabDay = days.find((day) => day.dateKey === tabDate) ?? days.at(-1);
  const previewIndex = previewDate ? days.findIndex((day) => day.dateKey === previewDate) : -1;
  const preview = days[previewIndex];
  const stride = HEATMAP_CELL_SIZE + HEATMAP_CELL_GAP;
  const previewX =
    ((Math.floor(previewIndex / 7) * stride + HEATMAP_CELL_SIZE / 2) / gridWidth) * 100;
  const clearPreview = () => setPreviewDate(undefined);
  const dateLabel = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone,
      }),
    [locale, timeZone]
  );
  const dayLabel = (day: (typeof days)[number]) =>
    `${dateLabel.format(day.date)} · ${formatTokenCount(day.tokens)} Token`;
  const colors = tokenHeatmapPalette(token, isDark);
  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', timeZone }),
    [locale, timeZone]
  );
  const monthLabels = useMemo(() => heatmapMonthLabels(days, gridWidth), [days, gridWidth]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const updateWidth = () => setContainerWidth(element.clientWidth);
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Text
        strong
        style={{
          display: 'flex',
          alignItems: 'center',
          minHeight: token.controlHeightSM,
          marginBottom: token.marginSM,
          fontSize: token.fontSize,
        }}
      >
        {t('tokenHistory')}
      </Text>
      <div style={{ marginBlock: 'auto', paddingBlock: 1, overflowX: 'clip' }}>
        <div style={{ width: gridWidth, maxWidth: '100%', marginInline: 'auto' }}>
          <div
            aria-hidden
            style={{
              position: 'relative',
              height: 22,
              color: token.colorTextSecondary,
              fontSize: token.fontSizeSM,
              lineHeight: '16px',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {monthLabels.map((month) => (
              <span
                key={month.date.toISOString()}
                style={{
                  position: 'absolute',
                  left: month.left,
                  width: month.width,
                  textAlign: 'center',
                  whiteSpace: 'nowrap',
                }}
              >
                {monthFormatter.format(month.date)}
              </span>
            ))}
          </div>
          <fieldset
            aria-label={t('tokenHistory')}
            onPointerLeave={clearPreview}
            onPointerCancel={clearPreview}
            onBlur={clearPreview}
            style={{
              position: 'relative',
              display: 'grid',
              margin: 0,
              border: 0,
              minWidth: 0,
              padding: 0,
              gridAutoFlow: 'column',
              gridTemplateRows: `repeat(7, ${HEATMAP_CELL_SIZE}px)`,
              gridAutoColumns: `${HEATMAP_CELL_SIZE}px`,
              gap: HEATMAP_CELL_GAP,
            }}
          >
            {cells.map((cell) =>
              cell.future ? (
                <span
                  key={cell.dateKey}
                  aria-hidden
                  data-testid="token-heat-cell-future"
                  style={{
                    width: HEATMAP_CELL_SIZE,
                    height: HEATMAP_CELL_SIZE,
                    visibility: 'hidden',
                  }}
                />
              ) : (
                <button
                  type="button"
                  key={cell.dateKey}
                  data-testid="token-heat-cell"
                  aria-label={dayLabel(cell)}
                  tabIndex={tabDay === cell ? 0 : -1}
                  onFocus={(event) => {
                    setTabDate(cell.dateKey);
                    if (event.currentTarget.matches(':focus-visible')) setPreviewDate(cell.dateKey);
                  }}
                  onPointerEnter={() => setPreviewDate(cell.dateKey)}
                  onPointerLeave={clearPreview}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      clearPreview();
                      return;
                    }
                    if (event.key === 'Enter' || event.key === ' ') {
                      setPreviewDate(cell.dateKey);
                      return;
                    }
                    const index = days.indexOf(cell);
                    // Weeks run left to right. Days within a week run top to bottom.
                    const targets: Record<string, number> = {
                      ArrowLeft: index - 7,
                      ArrowRight: index + 7,
                      ArrowUp: index % 7 === 0 ? index : index - 1,
                      ArrowDown: index % 7 === 6 ? index : index + 1,
                      Home: 0,
                      End: days.length - 1,
                    };
                    const next = targets[event.key];
                    if (next === undefined) return;
                    event.preventDefault();
                    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
                  }}
                  style={{
                    width: HEATMAP_CELL_SIZE,
                    height: HEATMAP_CELL_SIZE,
                    padding: 0,
                    border: 0,
                    borderRadius: 3,
                    background: colors[cell.level],
                    boxShadow: preview === cell ? `inset 0 0 0 2px ${token.colorText}` : undefined,
                    cursor: 'pointer',
                  }}
                />
              )
            )}
            {preview && (
              <div
                role="tooltip"
                style={{
                  position: 'absolute',
                  pointerEvents: 'none',
                  zIndex: 1,
                  left: `${previewX}%`,
                  top: (previewIndex % 7) * stride - 6,
                  transform: `translate(-${previewX}%, -100%)`,
                  width: 'max-content',
                  maxWidth: '100%',
                  boxSizing: 'border-box',
                  padding: `${token.paddingXXS}px ${token.paddingXS}px`,
                  color: token.colorText,
                  background: token.colorBgElevated,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  borderRadius: token.borderRadiusSM,
                  boxShadow: token.boxShadowSecondary,
                  fontSize: token.fontSizeSM,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {dayLabel(preview)}
              </div>
            )}
          </fieldset>
        </div>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 5,
          flexWrap: 'wrap',
          width: gridWidth,
          maxWidth: '100%',
          margin: '8px auto 0',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
            {t('less')}
          </Text>
          {colors.map((color) => (
            <span
              key={color}
              aria-hidden
              style={{ width: 10, height: 10, borderRadius: 2, background: color }}
            />
          ))}
          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
            {t('more')}
          </Text>
        </div>
      </div>
    </div>
  );
};
