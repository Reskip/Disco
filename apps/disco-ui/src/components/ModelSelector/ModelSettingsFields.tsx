import type { AgenticToolName, DiscoClient, EffortLevel } from '@disco-live/client';
import { Flex, Segmented, Typography, theme } from 'antd';
import { MOBILE_COMPOSER_QUERY, useMediaQuery } from '../../hooks/useMediaQuery';
import { EffortSelector } from '../EffortSelector';
import { type ModelConfig, ModelSelector } from '../ModelSelector';

export type ModelSettings = ModelConfig & { serviceTier?: 'default' | 'fast' };

interface Props {
  tool: AgenticToolName;
  client: DiscoClient | null;
  catalogEnabled: boolean;
  value: ModelSettings;
  levels?: readonly EffortLevel[];
  onChange: (value: ModelSettings) => void;
  defaults?: boolean;
}

export function ModelSettingsFields({
  tool,
  client,
  catalogEnabled,
  value,
  levels,
  onChange,
  defaults,
}: Props) {
  const { token } = theme.useToken();
  const mobile = useMediaQuery(MOBILE_COMPOSER_QUERY);
  const prefix = defaults ? '默认' : '';
  return (
    <Flex vertical gap={token.margin} style={{ width: '100%', minWidth: 0 }}>
      <Flex vertical gap={token.marginXS}>
        <Typography.Text strong>{prefix}模型</Typography.Text>
        <ModelSelector
          value={value}
          onChange={(selection) =>
            onChange({
              ...selection,
              effort: value.effort ?? selection.effort,
              serviceTier: value.serviceTier,
            })
          }
          agentic_tool={tool}
          client={client}
          catalogEnabled={catalogEnabled}
          compact
          mobile={mobile}
        />
      </Flex>
      {Boolean(levels?.length) && (
        <Flex vertical gap={token.marginXS}>
          <Typography.Text strong>{prefix}思考深度</Typography.Text>
          <EffortSelector
            grid
            client={client}
            catalogEnabled={catalogEnabled}
            codexModel={tool === 'codex' ? value.model : undefined}
            value={value.effort}
            onChange={(effort) => onChange({ ...value, effort })}
            levels={levels}
            allowInherited={false}
          />
        </Flex>
      )}
      {tool === 'codex' && (
        <Flex vertical gap={token.marginXS}>
          <Typography.Text strong>{prefix}响应模式</Typography.Text>
          <Segmented
            className="disco-response-mode"
            block
            aria-label={prefix + '响应模式'}
            value={value.serviceTier ?? 'default'}
            onChange={(serviceTier) =>
              onChange({ ...value, serviceTier: serviceTier === 'fast' ? 'fast' : 'default' })
            }
            options={[
              { label: '普通', value: 'default' },
              { label: '快速', value: 'fast' },
            ]}
          />
        </Flex>
      )}
    </Flex>
  );
}
