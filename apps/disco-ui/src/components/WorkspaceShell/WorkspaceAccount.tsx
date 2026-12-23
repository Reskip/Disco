import { LogoutOutlined, SettingOutlined, UserOutlined } from '@ant-design/icons';
import type { User } from '@disco-live/client';
import { Avatar, Button, ConfigProvider, Dropdown, Typography, theme } from 'antd';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { getDiscoPortalContainer } from '../../utils/portalContainer';
import './WorkspaceSidebar.css';

export function WorkspaceAccount({
  currentUser,
  mobile,
  onOpenSettings,
  onLogout,
}: {
  currentUser?: User | null;
  mobile: boolean;
  onOpenSettings: () => void;
  onLogout?: () => void;
}) {
  const { token } = theme.useToken();
  const isDark = useOptionalTheme()?.isDark ?? false;
  return (
    <div className="disco-workspace-account">
      <ConfigProvider
        theme={{
          components: {
            Dropdown: isDark
              ? {
                  // Use a restrained red that stays readable on the dark menu surface.
                  colorError: token.colorErrorTextHover,
                  colorTextLightSolid: token.colorBgContainer,
                }
              : {},
          },
        }}
      >
        <Dropdown
          trigger={['click']}
          placement="topLeft"
          getPopupContainer={(trigger) => trigger.parentElement ?? getDiscoPortalContainer()}
          classNames={{
            root: `disco-workspace-account-menu${mobile ? ' disco-workspace-mobile-account-menu' : ''}`,
          }}
          styles={{ item: { minHeight: mobile ? 44 : token.controlHeight } }}
          menu={{
            style: {
              // Keep a subtle separation from the sidebar without a bright panel.
              background: isDark
                ? `linear-gradient(${token.colorFillQuaternary}, ${token.colorFillQuaternary}), ${token.colorBgElevated}`
                : token.colorBgElevated,
              border: `${token.lineWidth}px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadius,
              boxShadow: token.boxShadowSecondary,
              padding: token.paddingXXS,
            },
            items: [
              { key: 'settings', icon: <SettingOutlined />, label: '设置' },
              { type: 'divider' },
              { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
            ],
            onClick: ({ key }) => {
              if (key === 'settings') onOpenSettings();
              if (key === 'logout') onLogout?.();
            },
          }}
        >
          <Button
            type="text"
            block={!mobile}
            className={`disco-workspace-account-button${mobile ? ' is-mobile' : ''}`}
            aria-label={mobile ? '打开账号菜单' : undefined}
          >
            <Avatar
              size={28}
              src={currentUser?.avatar_url || undefined}
              style={{ background: token.colorFillSecondary, color: token.colorText }}
            >
              {!currentUser?.avatar_url && (currentUser?.emoji || <UserOutlined />)}
            </Avatar>
            {!mobile && (
              <span style={{ minWidth: 0, textAlign: 'left' }}>
                <Typography.Text ellipsis style={{ display: 'block', maxWidth: 170, fontSize: 13 }}>
                  {currentUser?.name || currentUser?.username || '用户'}
                </Typography.Text>
                <Typography.Text type="secondary" className="disco-workspace-account-caption">
                  账号与设置
                </Typography.Text>
              </span>
            )}
          </Button>
        </Dropdown>
      </ConfigProvider>
    </div>
  );
}
