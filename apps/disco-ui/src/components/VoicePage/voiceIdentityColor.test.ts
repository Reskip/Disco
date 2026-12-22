// biome-ignore-all lint/plugin/noHardcodedColorLiteral: Contrast fixtures intentionally cover light and dark user color palettes.
import { describe, expect, it } from 'vitest';
import { voiceIdentityColor } from './voiceIdentityColor';

describe('readable person colors', () => {
  it('preserves a readable selected color and keeps unknown neutral', () => {
    expect(voiceIdentityColor('#336699', '#ffffff')).toBe('#336699');
    expect(voiceIdentityColor(undefined, '#ffffff')).toBeUndefined();
  });
  it('adjusts pale or dark user colors for the current theme surface', () => {
    expect(voiceIdentityColor('#ffffee', '#ffffff')).toMatch(/^rgb\(/u);
    expect(voiceIdentityColor('#111122', '#141414')).toMatch(/^rgb\(/u);
  });
});
