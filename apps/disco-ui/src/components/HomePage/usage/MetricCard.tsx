import { Typography, theme } from 'antd';
import type React from 'react';
import { useLocale } from '../../../contexts/LocaleContext';
import { formatTokenCount } from '../../../utils/formatTokenCount';
import { formatEstimatedCny } from '../../../utils/tokenPricing';

const { Text } = Typography;

export const MetricCard: React.FC<{
  label: string;
  value: number | null;
  estimatedCostCny: number;
  locale: string;
}> = ({ label, value, estimatedCostCny, locale }) => {
  const { token } = theme.useToken();
  const { t } = useLocale();

  return (
    <div
      className="disco-usage-metric"
      style={{
        display: 'flex',
        flexDirection: 'column',
        minHeight: 96,
        padding: '12px 16px',
        borderRadius: token.borderRadiusLG,
        border: `1px solid ${token.colorBorderSecondary}`,
        background: token.colorBgContainer,
      }}
    >
      <Text type="secondary" style={{ fontSize: token.fontSizeSM, fontWeight: 600 }}>
        {label}
      </Text>
      <div
        style={{
          marginTop: 'auto',
          display: 'grid',
          gridTemplateColumns: '1fr auto',
          alignItems: 'baseline',
          columnGap: token.marginXS,
          rowGap: 2,
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
        }}
      >
        <div
          style={{
            color: token.colorText,
            fontSize: 'clamp(24px, min(2vw, 12cqw), 34px)',
            fontWeight: 720,
            letterSpacing: '-0.035em',
            lineHeight: 1.1,
          }}
        >
          {value === null ? '—' : formatTokenCount(value)}
        </div>
        <Text
          style={{
            justifySelf: 'end',
            color: token.colorPrimaryText,
            fontSize: token.fontSizeSM,
            fontWeight: 600,
          }}
        >
          {t('estimatedCostCny')}
        </Text>
        <Text
          type="secondary"
          style={{ fontSize: token.fontSizeSM, letterSpacing: '0.04em', lineHeight: 1.3 }}
        >
          Token
        </Text>
        <Text
          style={{
            justifySelf: 'end',
            color: token.colorPrimaryText,
            fontSize: token.fontSize,
            fontWeight: 700,
            lineHeight: 1.3,
          }}
        >
          {value === null ? '—' : formatEstimatedCny(estimatedCostCny, locale)}
        </Text>
      </div>
    </div>
  );
};
