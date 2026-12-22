import type { theme } from 'antd';
import type React from 'react';

export function dashboardSegmentedStyle(token: ReturnType<typeof theme.useToken>['token']) {
  return {
    minHeight: token.controlHeight,
    padding: 3,
    border: `1px solid ${token.colorBorderSecondary}`,
    borderRadius: 999,
    background: token.colorFillSecondary,
    fontSize: token.fontSize,
    fontWeight: 650,
  } satisfies React.CSSProperties;
}
