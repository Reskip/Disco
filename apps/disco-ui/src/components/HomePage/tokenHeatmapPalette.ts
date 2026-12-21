import type { GlobalToken } from 'antd';

// Derive every stop from the current card, including user-selected themes.
export function tokenHeatmapPalette(
  token: Pick<GlobalToken, 'colorPrimary' | 'colorBgContainer' | 'colorFillTertiary'>,
  dark: boolean
) {
  const stops = dark ? [25, 52, 76] : [18, 40, 68];
  return [
    token.colorFillTertiary,
    ...stops.map(
      (amount) => `color-mix(in srgb, ${token.colorPrimary} ${amount}%, ${token.colorBgContainer})`
    ),
    token.colorPrimary,
  ];
}
