import { RobotOutlined } from '@ant-design/icons';
import type { Agent } from '@disco-live/client';
import { Avatar, theme } from 'antd';

type Props = {
  agent?: Pick<Agent, 'avatar_url' | 'emoji'> | null;
  size: 22 | 26;
};

export function AgentAvatar({ agent, size }: Props) {
  const { token } = theme.useToken();
  return (
    <Avatar
      size={size}
      src={agent?.avatar_url || undefined}
      style={{
        flexShrink: 0,
        boxShadow: `0 0 0 1px ${token.colorBorderSecondary}`,
        backgroundColor: token.colorFillSecondary,
        color: token.colorText,
        fontSize: size === 22 ? token.fontSize : token.fontSizeLG,
      }}
    >
      {agent?.emoji || <RobotOutlined />}
    </Avatar>
  );
}
