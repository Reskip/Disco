import { theme } from 'antd';
import { describe, expect, it } from 'vitest';
import { discoTheme } from '../../contexts/ThemeContext';
import { tokenHeatmapPalette } from './tokenHeatmapPalette';
import { widgetPalette, widgetThemeVariables } from './widgetPalette';

describe('shared dashboard colors', () => {
  it.each(['light', 'dark', 'custom'] as const)(
    'uses %s in the card, preview shell and frame',
    (mode) => {
      const config = discoTheme(mode, {
        token: { colorPrimary: theme.getDesignToken().colorSuccess },
      });
      const token = theme.getDesignToken(config);
      const frame = widgetPalette(token, mode !== 'light');
      const shell = widgetThemeVariables(token);
      expect(frame.bg).toBe(token.colorBgContainer);
      expect(frame.fg).toBe(token.colorText);
      expect(frame.line).toBe(token.colorBorderSecondary);
      expect(frame.muted).toBe(token.colorTextSecondary);
      expect(frame.gold).toBe(token.colorPrimary);
      expect(shell['--ant-color-bg-container']).toBe(frame.bg);
      expect(shell['--ant-color-border-secondary']).toBe(frame.line);
      expect(shell['--ant-color-primary']).toBe(frame.gold);
      const ramp = tokenHeatmapPalette(token, mode !== 'light');
      expect(ramp[0]).toBe(frame.soft);
      expect(ramp.at(-1)).toBe(frame.gold);
      expect(ramp.slice(1, -1).every((step) => step.includes(frame.gold))).toBe(true);
    }
  );
});
