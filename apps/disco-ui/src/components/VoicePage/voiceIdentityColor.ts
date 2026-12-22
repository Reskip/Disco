/** Keep the user's identity hue while ensuring readable transcript text on the current surface. */
export function voiceIdentityColor(
  color: string | undefined,
  background: string
): string | undefined {
  if (!color || !/^#[0-9a-f]{6}$/iu.test(color)) return undefined;
  const rgb = (value: string): number[] | null => {
    if (/^#[0-9a-f]{6}$/iu.test(value))
      return [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
    const match = value.match(/^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/u);
    return match ? match.slice(1, 4).map(Number) : null;
  };
  const luminance = (channels: number[]) =>
    channels
      .map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      })
      .reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index], 0);
  const surface = rgb(background);
  const selected = rgb(color);
  if (!surface || !selected) return color;
  const surfaceLight = luminance(surface);
  const contrast = (channels: number[]) => {
    const foreground = luminance(channels);
    return (
      (Math.max(foreground, surfaceLight) + 0.05) / (Math.min(foreground, surfaceLight) + 0.05)
    );
  };
  if (contrast(selected) >= 4.5) return color;
  const target = surfaceLight > 0.179 ? 0 : 255;
  for (let step = 1; step <= 20; step++) {
    const adjusted = selected.map((value) => Math.round(value + ((target - value) * step) / 20));
    if (contrast(adjusted) >= 4.5) return `rgb(${adjusted.join(', ')})`;
  }
  return color;
}
