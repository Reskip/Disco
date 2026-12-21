// biome-ignore-all lint/plugin/noHardcodedColorLiteral: fixtures reproduce authored, pre-theme SVG and CSS colors.
import { describe, expect, it } from 'vitest';
import { discoColors } from '../../contexts/discoColors';
import { wikiDocument } from './wikiDocument';
import bridge from './wikiFrame.js?raw';

describe('article theme', () => {
  it.each([true, false])('uses the app palette in the isolated reader (dark = %s)', (dark) => {
    const html = wikiDocument(
      { dark, markup: '<article></article>', citations: {}, media: [], anchors: [] },
      'article',
      'nonce'
    );
    const style = html.split('<style>')[1].split('</style>')[0];
    const colors = discoColors(dark);
    expect(style).toContain('color-scheme:' + (dark ? 'dark' : 'light'));
    expect(style).toContain('--gold:' + colors.colorPrimary);
    expect(style).toContain('--paper:' + colors.colorBgContainer);
    expect(style).toContain(
      'html,body,body>main,body>main>article {background:var(--paper)!important}'
    );
    expect(style).toContain('--ink:' + colors.colorTextBase);
    expect(style).toContain('--tone:' + colors.colorInfo);
    expect(style).not.toMatch(/invert\(|hue-rotate\(/);
    expect(style).toContain('accent-color:var(--gold)');
    expect(style).toContain('aria-pressed=true');
  });

  it('uses the live container and text colors, rejecting CSS injection', () => {
    const doc = wikiDocument(
      { dark: true, markup: '<article/>', citations: {}, media: [], anchors: [] },
      'article',
      'nonce',
      {
        colorBgContainer: '#414141',
        colorTextBase: 'rgba(100, 110, 120, 0.9)',
        colorPrimary: 'red;</style><script>bad()',
      }
    );
    expect(doc).toContain('--paper:#414141');
    expect(doc).toContain('--ink:rgba(100, 110, 120, 0.9)');
    expect(doc).not.toContain('bad()');
  });

  it('adapts legacy paints and subsequent changes without touching swatches or SVG references', () => {
    // Only load the static renderer helper. No article script is executed.
    const adapt = new Function('document', bridge + '\nreturn themeWikiArtwork;')(document);
    const root = document.createElement('main');
    root.innerHTML = `<figure style="color:#243342">
      <svg><path stroke="#176c94" fill="none" marker-end="url(#def)"></path>
      <path fill="var(--tone)"></path>
      <rect data-color-sample fill="#176c94"></rect></svg></figure>`;
    const paint = adapt(root);
    const [path, path2] = root.querySelectorAll('path');
    expect(path.getAttribute('stroke')).toBe('var(--gold)');
    expect(path.getAttribute('fill')).toBe('none');
    expect(path.getAttribute('marker-end')).toBe('url(#def)');
    expect(path2.getAttribute('fill')).toBe('var(--tone)');
    expect(root.querySelector('rect')?.getAttribute('fill')).toBe('#176c94');
    expect(paint(path, 'stroke', '#b3483e')).toBe('var(--tone)');
    expect(paint(path, 'd', 'M 51 42')).toBe('M 51 42');
    expect(paint(path, 'fill', 'url(#abc)')).toBe('url(#abc)');
  });
});
