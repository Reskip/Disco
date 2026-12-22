import type { GlobalToken } from 'antd';

// An opaque sandbox cannot inherit the dashboard's CSS variables.
export function widgetPalette(t: GlobalToken, dark: boolean) {
  return {
    bg: t.colorBgContainer,
    fg: t.colorText,
    muted: t.colorTextSecondary,
    gold: t.colorPrimary,
    line: t.colorBorderSecondary,
    soft: t.colorFillTertiary,
    'on-gold': dark ? t.colorBgBase : t.colorBgContainer,
  };
}

// The preview may show the opposite theme to the surrounding workspace.
// Its plain HTML card shell needs explicit variables outside Ant components.
export function widgetThemeVariables(t: GlobalToken) {
  return {
    '--ant-color-bg-container': t.colorBgContainer,
    '--ant-color-text': t.colorText,
    '--ant-color-text-secondary': t.colorTextSecondary,
    '--ant-color-border-secondary': t.colorBorderSecondary,
    '--ant-color-primary': t.colorPrimary,
    '--ant-color-fill-tertiary': t.colorFillTertiary,
  };
}
