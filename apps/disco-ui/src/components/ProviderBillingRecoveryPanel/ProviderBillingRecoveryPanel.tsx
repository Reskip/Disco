import type { AgenticToolName } from '@disco-live/client';
import { Button, Space, Typography } from 'antd';
import type React from 'react';
import { SystemMessage } from '../SystemMessage';

const { Text } = Typography;

export interface ProviderBillingRecoveryPanelProps {
  tool: AgenticToolName;
  /** Opens Settings deep-linked to this tool's Agentic Tools tab. */
  onOpenAgenticToolSettings?: (tool: AgenticToolName) => void;
}

export const ProviderBillingRecoveryPanel: React.FC<ProviderBillingRecoveryPanelProps> = ({
  tool,
  onOpenAgenticToolSettings,
}) => {
  return (
    <SystemMessage
      content={
        <Space orientation="vertical" size="small">
          <Text style={{ fontSize: 13 }}>
            Codex 可用额度不足。
            {onOpenAgenticToolSettings
              ? '请检查账号的可用额度后重试。'
              : '请联系超级管理员或等待额度恢复后重试。'}
          </Text>
          {onOpenAgenticToolSettings && (
            <Button size="small" onClick={() => onOpenAgenticToolSettings(tool)}>
              打开 Codex 设置
            </Button>
          )}
        </Space>
      }
    />
  );
};
