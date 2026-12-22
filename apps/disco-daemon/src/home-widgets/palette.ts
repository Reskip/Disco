import { WidgetError } from './schema.js';

// Give the author feedback before saving a generated scene. Inspect rendered
// paint, not the JS source, visible text, SVG fragment IDs or user data.
const literal =
  /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color|device-cmyk|light-dark)\s*\(/iu;
const paint =
  /^(?:color|background(?:-color)?|(?:text|box)-shadow|border(?:-[\w-]+)?|outline(?:-color)?|fill|stroke|stop-color|flood-color|accent-color|text-decoration(?:-color)?|--[\w-]+)$/iu;
const variables = /^--(?:bg|fg|muted|gold|line|soft|on-gold)$/u;
const named = /^(?:[a-z]+)$/iu;
const neutral =
  /^(?:none|inherit|initial|unset|revert(?:-layer)?|transparent|currentcolor|context-fill|context-stroke)$/iu;

function checkPaint(property: string, value: string) {
  if (!paint.test(property)) return;
  const color = value
    .replace(/url\(\s*['"]?#[^)]*\)/giu, '')
    .replace(/!important\s*$/iu, '')
    .trim();
  if (
    variables.test(property) ||
    literal.test(color) ||
    (/^(?:color|background(?:-color)?|fill|stroke|stop-color|flood-color|accent-color|outline-color|border-color)$/iu.test(
      property
    ) &&
      named.test(color) &&
      !neutral.test(color))
  ) {
    throw new WidgetError(
      '默认配色请跟随 Disco。用 var(--bg)、var(--fg)、var(--muted)、var(--gold)、var(--line)、var(--soft)、var(--on-gold) 和 currentColor 替代固定颜色。仅在用户已明确指定其他配色时，将要求写入方案表 customPalette 并等用户确认。'
    );
  }
}

function checkStyle(css: string) {
  for (const declaration of css.replace(/\/\*[\s\S]*?\*\//gu, '').split(/[;{}]/u)) {
    const split = declaration.indexOf(':');
    if (split > 0) checkPaint(declaration.slice(0, split).trim(), declaration.slice(split + 1));
  }
}

export function checkWidgetPalette(html: string) {
  const markup = html
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu, (_, css: string) => {
      checkStyle(css);
      return '';
    });
  for (const [tag] of markup.matchAll(/<[a-z][^>]*>/giu)) {
    for (const [, name, double, single, bare] of tag.matchAll(
      /\s(style|fill|stroke|color|stop-color|flood-color)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu
    )) {
      const value = double ?? single ?? bare;
      if (name.toLowerCase() === 'style') checkStyle(value);
      else checkPaint(name, value);
    }
  }
}
