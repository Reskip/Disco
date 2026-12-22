import type { DiscoClient } from '@disco-live/client';
import { useCodexModels } from '../../hooks/useCodexModels';
/**
 * EffortSelector - Compact selector for reasoning effort level
 *
 * Effort controls how much reasoning the agent applies to responses.
 * Runtime adapters map the shared value to their native effort option.
 *
 * Levels:
 * - Low: Minimal thinking, fastest responses
 * - Medium: Moderate thinking
 * - High: Deep reasoning
 * - X-High: Extra reasoning depth
 * - Max: Deep reasoning
 * - Ultra: offered only when advertised by the model
 */

import { BulbOutlined, CheckOutlined } from '@ant-design/icons';
import type { EffortLevel } from '@disco-live/client';
import { Button, Select, Space, Tooltip, Typography, theme } from 'antd';
import type React from 'react';
import { type TranslationKey, useLocale } from '../../contexts/LocaleContext';

interface EffortSelectorProps {
  codexModel?: string;
  client?: DiscoClient | null;
  catalogEnabled?: boolean;
  value?: EffortLevel;
  onChange?: (effort: EffortLevel | undefined) => void;
  levels?: readonly EffortLevel[];
  fallbackValue?: EffortLevel;
  allowInherited?: boolean;
  size?: 'small' | 'middle' | 'large';
  compact?: boolean;
  plain?: boolean;
  fullWidth?: boolean;
  grid?: boolean;
}

const EFFORT_OPTIONS: {
  value: EffortLevel;
  shortLabel: string;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
}[] = [
  {
    value: 'low',
    shortLabel: 'Lo',
    labelKey: 'effortLow',
    descriptionKey: 'effortLowDescription',
  },
  {
    value: 'medium',
    shortLabel: 'Md',
    labelKey: 'effortMedium',
    descriptionKey: 'effortMediumDescription',
  },
  {
    value: 'high',
    shortLabel: 'Hi',
    labelKey: 'effortHigh',
    descriptionKey: 'effortHighDescription',
  },
  {
    value: 'xhigh',
    shortLabel: 'Xh',
    labelKey: 'effortXHigh',
    descriptionKey: 'effortXHighDescription',
  },
  {
    value: 'max',
    shortLabel: 'max',
    labelKey: 'effortMax',
    descriptionKey: 'effortMaxDescription',
  },
  {
    value: 'ultra',
    shortLabel: 'ultra',
    labelKey: 'effortUltra',
    descriptionKey: 'effortUltraDescription',
  },
];

export function useEffortLabel(level: EffortLevel | undefined) {
  const { t } = useLocale();
  if (level === 'persistent') return t('effortReselect');
  const option = EFFORT_OPTIONS.find((item) => item.value === level);
  return option ? t(option.labelKey) : level;
}

export function useEffortOptions(supported?: readonly EffortLevel[]) {
  const { locale, t } = useLocale();
  return EFFORT_OPTIONS.filter(({ value: level }) =>
    supported ? supported.includes(level) : level !== 'ultra'
  ).map((option) => ({
    ...option,
    shortLabel: locale === 'zh-CN' ? t(option.labelKey) : option.shortLabel,
    label: t(option.labelKey),
    description: t(option.descriptionKey),
  }));
}

/**
 * EffortSelector - Dropdown for selecting a supported reasoning effort level
 */
export const EffortSelector: React.FC<EffortSelectorProps> = ({
  value,
  codexModel,
  client,
  catalogEnabled = true,
  onChange,
  levels,
  fallbackValue,
  allowInherited = false,
  size = 'middle',
  compact = false,
  plain = false,
  fullWidth = false,
  grid = false,
}) => {
  const { token } = theme.useToken();
  const { locale, t } = useLocale();
  const { catalog } = useCodexModels(client, Boolean(codexModel) && catalogEnabled);
  const model = codexModel ? catalog.models.find((item) => item.id === codexModel) : undefined;
  const supported = model?.supportedReasoningEfforts ?? levels;
  const invalid =
    value === 'persistent' ||
    (catalog.source === 'dynamic' &&
      Boolean(
        value &&
          model?.supportedReasoningEfforts &&
          !model.supportedReasoningEfforts.includes(value)
      ));
  const options = useEffortOptions(supported);
  const requested = value ?? model?.defaultReasoningEffort ?? fallbackValue;
  const resolvedValue = requested === 'persistent' ? undefined : requested;

  if (grid) {
    return (
      <fieldset
        aria-label={t('reasoningEffort')}
        style={{
          display: 'grid',
          margin: 0,
          border: 0,
          minWidth: 0,
          padding: 0,
          gridTemplateColumns: 'repeat(2, minmax(0,1fr))',
          gap: token.marginXS,
        }}
      >
        {options.map((option) => {
          const selected = resolvedValue === option.value;
          return (
            <Button
              key={option.value}
              autoInsertSpace={false}
              title={option.description}
              aria-description={option.description}
              aria-pressed={selected}
              aria-label={option.label}
              color={selected ? 'primary' : 'default'}
              variant="outlined"
              style={{
                minHeight: 44,
                fontWeight: selected ? token.fontWeightStrong : undefined,
                background: selected ? token.colorPrimaryBg : undefined,
                color: selected ? token.colorText : undefined,
              }}
              onClick={() => onChange?.(option.value)}
            >
              {selected && <CheckOutlined aria-hidden />}
              {option.label}
            </Button>
          );
        })}
        <Typography.Text
          type="secondary"
          aria-live="polite"
          style={{ gridColumn: '1 / -1', fontSize: token.fontSizeSM }}
        >
          {options.find((option) => option.value === resolvedValue)?.description}
        </Typography.Text>
      </fieldset>
    );
  }
  if (value && !options.some((option) => option.value === value)) {
    const original = EFFORT_OPTIONS.find((option) => option.value === value);
    if (original)
      options.unshift({
        ...original,
        shortLabel: t(original.labelKey),
        label: t(original.labelKey),
        description: t(original.descriptionKey),
      });
  }
  return (
    <div>
      <Tooltip title={t('reasoningEffort')}>
        <Select
          aria-label={t('reasoningEffort')}
          value={resolvedValue}
          status={invalid ? 'warning' : undefined}
          onChange={onChange}
          allowClear={allowInherited}
          placeholder={
            requested === 'persistent'
              ? t('effortReselect')
              : allowInherited
                ? t('inherited')
                : undefined
          }
          size={size}
          style={{
            width: fullWidth ? '100%' : compact ? undefined : 160,
            fontSize: compact ? token.fontSize : undefined,
          }}
          popupMatchSelectWidth={false}
          optionLabelProp="label"
          options={options.map((opt) => ({
            value: opt.value,
            disabled:
              catalog.source === 'dynamic' &&
              Boolean(
                model?.supportedReasoningEfforts &&
                  !model.supportedReasoningEfforts.includes(opt.value)
              ),
            label: plain ? (
              opt.label
            ) : compact ? (
              <span style={{ fontSize: token.fontSize }}>
                <BulbOutlined style={{ fontSize: token.fontSize - 1, marginRight: 2 }} />
                {opt.shortLabel}
              </span>
            ) : (
              <span>
                <BulbOutlined style={{ fontSize: 12, marginRight: 6 }} />
                {locale === 'zh-CN' ? opt.label : `${opt.label} effort`}
              </span>
            ),
          }))}
          optionRender={(option) => {
            const opt = options.find((o) => o.value === option.value);
            return (
              <Space size={6} align="start">
                <BulbOutlined style={{ marginTop: 3 }} />
                <div style={{ lineHeight: 1.3, whiteSpace: 'normal' }}>
                  <div>{opt?.label}</div>
                  <Typography.Text
                    type="secondary"
                    style={{ fontSize: token.fontSizeSM, whiteSpace: 'normal' }}
                  >
                    {opt?.description}
                  </Typography.Text>
                </div>
              </Space>
            );
          }}
        />
      </Tooltip>
      {invalid && (
        <div role="status" style={{ fontSize: token.fontSizeSM, whiteSpace: 'normal' }}>
          <Typography.Text type="warning">该模型不支持当前思考深度，原设置已保留。</Typography.Text>
          {model?.defaultReasoningEffort && (
            <Button
              size="small"
              type="link"
              onClick={() => onChange?.(model.defaultReasoningEffort)}
            >
              更换为 {model.defaultReasoningEffort}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};
