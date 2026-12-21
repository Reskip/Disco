/**
 * Connect-AI empty state shown in place of a raw provider auth error. Because
 * the stored classification reflects whoever ran the failed prompt, the panel
 * re-checks auth live for the current viewer via the `check-auth` service.
 */

import type { AgenticToolName, DiscoClient, AuthCheckResult } from '@disco-live/client';
import { CheckCircleOutlined } from '@ant-design/icons';
import { Button, Space, Spin, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { SystemMessage } from '../SystemMessage';

const { Text } = Typography;

const pendingAuthChecks = new WeakMap<
  DiscoClient,
  Map<AgenticToolName, Promise<AuthCheckResult | null>>
>();

function checkAuth(client: DiscoClient, tool: AgenticToolName): Promise<AuthCheckResult | null> {
  let checksByTool = pendingAuthChecks.get(client);
  if (!checksByTool) {
    checksByTool = new Map();
    pendingAuthChecks.set(client, checksByTool);
  }

  const existing = checksByTool.get(tool);
  if (existing) return existing;

  const request = Promise.resolve(client.service('check-auth').create({ tool }))
    .then((result) => result as AuthCheckResult)
    .catch(() => null);
  checksByTool.set(tool, request);
  void request.finally(() => {
    if (checksByTool?.get(tool) === request) checksByTool.delete(tool);
  });
  return request;
}

export interface MissingCredentialPanelProps {
  tool: AgenticToolName;
  client?: DiscoClient | null;
  /** Opens Settings deep-linked to this tool's Agentic Tools tab. */
  onOpenAgenticToolSettings?: (tool: AgenticToolName) => void;
}

export const MissingCredentialPanel: React.FC<MissingCredentialPanelProps> = ({
  tool,
  client,
  onOpenAgenticToolSettings,
}) => {
  const { token } = theme.useToken();
  const [checking, setChecking] = useState(true);
  const [authResult, setAuthResult] = useState<AuthCheckResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!client) {
      setChecking(false);
      return;
    }
    setChecking(true);
    checkAuth(client, tool)
      .then((result) => {
        if (!cancelled) setAuthResult(result);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, tool]);

  if (checking) {
    return (
      <SystemMessage
        content={
          <Space size="small">
            <Spin size="small" />
            <Text type="secondary" style={{ fontSize: 13 }}>
              正在检查 Codex 连接…
            </Text>
          </Space>
        }
      />
    );
  }

  // Current viewer already has a working credential — no CTA needed.
  if (authResult?.status === 'authenticated') {
    return (
      <SystemMessage
        content={
          <Space size="small" align="start">
            <CheckCircleOutlined style={{ color: token.colorSuccess, marginTop: 2 }} />
            <Text type="secondary" style={{ fontSize: 13 }}>
              Codex 连接已恢复，可以重新发送消息。
            </Text>
          </Space>
        }
      />
    );
  }

  return (
    <SystemMessage
      content={
        <Space orientation="vertical" size="small">
          <Text type="secondary" style={{ fontSize: 13 }}>
            {authResult?.status === 'unauthenticated'
              ? 'Codex 登录已失效。'
              : '暂时无法验证 Codex 连接，请稍后重试。'}
            {!onOpenAgenticToolSettings && '如需重新连接，请联系超级管理员。'}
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
