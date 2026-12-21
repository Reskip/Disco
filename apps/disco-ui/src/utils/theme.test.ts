// biome-ignore-all lint/plugin/noHardcodedColorLiteral: color-parser inputs and expected transformations are the test contract

import { theme } from 'antd';
import { describe, expect, it } from 'vitest';
import { getContrastingTextColor, isDarkTheme } from './theme';

const contrastTokens = {
  colorText: '#777777',
};

describe('getContrastingTextColor', () => {
  it('chooses absolute WCAG endpoints for light and dark opaque backgrounds', () => {
    expect(getContrastingTextColor('#ffffff', contrastTokens)).toBe('#000000');
    expect(getContrastingTextColor('#000000', contrastTokens)).toBe('#ffffff');
  });

  it('does not inherit identical white endpoints from AntD darkAlgorithm tokens', () => {
    const darkToken = theme.getDesignToken({ algorithm: theme.darkAlgorithm });
    expect(darkToken.colorTextBase).toBe(darkToken.colorWhite);
    expect(getContrastingTextColor('#f5f5f5', darkToken)).toBe('#000000');
    expect(getContrastingTextColor('#141414', darkToken)).toBe('#ffffff');
  });

  it('uses normal theme text for transparent or invalid backgrounds', () => {
    expect(getContrastingTextColor('rgba(0, 0, 0, 0.1)', contrastTokens)).toBe(
      contrastTokens.colorText
    );
    expect(getContrastingTextColor('invalid', contrastTokens)).toBe(contrastTokens.colorText);
  });
});

describe('isDarkTheme', () => {
  it('detects dark theme from #0 prefix', () => {
    expect(isDarkTheme({ colorBgLayout: '#000000' })).toBe(true);
    expect(isDarkTheme({ colorBgLayout: '#0a0a0a' })).toBe(true);
  });

  it('detects dark theme from rgb(0 prefix', () => {
    expect(isDarkTheme({ colorBgLayout: 'rgb(0, 0, 0)' })).toBe(true);
    expect(isDarkTheme({ colorBgLayout: 'rgba(0, 0, 0, 1)' })).toBe(true);
  });

  it('detects light theme', () => {
    expect(isDarkTheme({ colorBgLayout: '#ffffff' })).toBe(false);
    expect(isDarkTheme({ colorBgLayout: '#f0f0f0' })).toBe(false);
  });

  it('handles missing colorBgLayout', () => {
    expect(isDarkTheme({})).toBe(false);
  });
});
