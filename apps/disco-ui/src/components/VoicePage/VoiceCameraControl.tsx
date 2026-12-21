import type { VoiceCamera } from '@disco/core/types';
import { Button, Flex, Space, Switch, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { voiceApi, voiceError, voiceState } from './voiceApi';

type ControlState = {
  action: 'pause' | 'resume';
  phase: 'sending' | 'acknowledged' | 'uncertain';
  commandId: string;
};

export function VoiceCameraControl({
  camera,
  connected,
  captureAvailable,
  onRefresh,
}: {
  camera: VoiceCamera;
  connected: boolean;
  captureAvailable: boolean;
  onRefresh: () => void;
}) {
  const { token } = theme.useToken();
  const [command, setCommand] = useState<ControlState | null>(null);
  const [error, setError] = useState('');
  const running = ['recording', 'capturing', 'listening'].includes(camera.state);
  const settled = camera.desiredState === 'paused' ? camera.state === 'paused' : running;
  useEffect(() => {
    if (
      command &&
      command.phase !== 'sending' &&
      settled &&
      camera.desiredState === (command.action === 'pause' ? 'paused' : 'recording')
    )
      setCommand(null);
  }, [camera.desiredState, command, settled]);
  const send = async (action: 'pause' | 'resume', previousId?: string) => {
    const commandId = previousId ?? crypto.randomUUID();
    setCommand({ action, phase: 'sending', commandId });
    setError('');
    try {
      const result = await voiceApi.control(camera.id, action, commandId);
      setCommand({ action, phase: result.acknowledged ? 'acknowledged' : 'uncertain', commandId });
      onRefresh();
    } catch (cause) {
      setCommand({ action, phase: 'uncertain', commandId });
      setError(voiceError(cause));
    }
  };
  const pending =
    command?.phase === 'sending' ||
    command?.phase === 'acknowledged' ||
    (!settled &&
      ['starting', 'connecting', 'reconnecting', 'capturing', 'recording', 'listening'].includes(
        camera.state
      ));
  return (
    <Flex vertical gap={token.marginXXS} style={{ flex: '1 1 140px', minWidth: 0 }}>
      <Flex justify="space-between" align="center" gap={token.marginXS}>
        <Typography.Text strong>{camera.name}</Typography.Text>
        <Switch
          aria-label={`${camera.name}采集`}
          checked={running}
          loading={pending}
          disabled={!connected || (!captureAvailable && !running) || command?.phase === 'uncertain'}
          onChange={(checked) => void send(checked ? 'resume' : 'pause')}
        />
      </Flex>
      <Space size="small" wrap>
        <Typography.Text type="secondary">
          {connected ? voiceState(camera.state) : '连接待确认'}
        </Typography.Text>
        {pending && (
          <Typography.Text type="secondary" role="status">
            {(command?.action ?? (camera.desiredState === 'paused' ? 'pause' : 'resume')) ===
            'pause'
              ? '正在暂停…'
              : '正在开启…'}
          </Typography.Text>
        )}
        {command?.phase === 'uncertain' && (
          <Button
            size="small"
            type="link"
            aria-label={`${camera.name}重试采集请求`}
            onClick={() => void send(command.action, command.commandId)}
          >
            重试
          </Button>
        )}
      </Space>
      {(error || camera.error) && (
        <Typography.Text type="danger">
          {command?.phase === 'uncertain' ? '请求未确认，请重试。' : '摄像头连接异常。'}
        </Typography.Text>
      )}
    </Flex>
  );
}
