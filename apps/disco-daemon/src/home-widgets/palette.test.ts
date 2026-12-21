import { describe, expect, it } from 'vitest';
import { checkWidgetPalette } from './palette.js';

describe('default widget paint in generated scenes', () => {
  it('ignores text, titles, selectors and fragment identifiers', () => {
    expect(() =>
      checkWidgetPalette(`<style>#abc {color: var(--fg); background: color-mix(in srgb, var(--gold) 21%, transparent)}</style>
      <span style="background:transparent; color:inherit">#abc #ffa012</span>
      <svg><path fill="url(#abc)" stroke="currentColor"/><circle fill="none"/></svg>`)
    ).not.toThrow();
  });
  it.each([
    '<path fill="#acf"/>',
    "<div style='color: rgb(7 8 9)'>",
    '<style>.a{border:1px solid #bcd;}</style>',
    '<style>body{--fg:red}</style>',
    '<style>:root{background: linear-gradient(90deg,#fff,transparent)}</style>',
    '<svg><stop stop-color="red"/></svg>',
  ])('reports a literal paint before it becomes the new preview %s', (html) => {
    expect(() => checkWidgetPalette(html)).toThrow('默认配色');
  });
});
