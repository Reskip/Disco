// biome-ignore-all lint/plugin/noHardcodedColorLiteral: application theme seed definitions
// Sandboxed documents cannot inherit the app's CSS variables. Use the same
// color seeds for those documents and the Ant Design theme.
export function discoColors(dark: boolean) {
  return {
    colorPrimary: dark ? '#d9bd86' : '#9b6d2e',
    colorSuccess: dark ? '#65b741' : '#3f8f2c',
    colorWarning: '#e7833c',
    colorError: dark ? '#ef6b73' : '#cf3945',
    colorInfo: dark ? '#c1c4ca' : '#686a70',
    colorLink: dark ? '#e2c998' : '#8f6429',
    colorBgBase: dark ? '#23242a' : '#f7f7f6',
    colorBgLayout: dark ? '#2a2b31' : '#efefed',
    colorBgContainer: dark ? '#26272d' : '#ffffff',
    colorBgElevated: dark ? '#2e3036' : '#ffffff',
    colorBorder: dark ? '#505158' : '#d8d9d6',
    colorBorderSecondary: dark ? '#3b3c43' : '#e6e7e4',
    colorTextBase: dark ? '#e9ebef' : '#202124',
    colorTextSecondary: dark ? 'rgba(233, 235, 239, 0.74)' : 'rgba(32, 33, 36, 0.73)',
  };
}

export const discoFontFamily =
  "'Segoe UI Variable Text', 'Segoe UI Variable', 'Segoe UI', -apple-system, BlinkMacSystemFont, Arial, sans-serif";
