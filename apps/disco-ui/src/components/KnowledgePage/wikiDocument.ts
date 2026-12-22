import { discoColors, discoFontFamily } from '../../contexts/discoColors';
import bridge from './wikiFrame.js?raw';
import workerSource from './wikiWorker.js?raw';

export type WikiRefs = Record<string, { index: number; number: number }>;
export interface WikiConfig {
  markup: string;
  citations: WikiRefs;
  anchors: string[];
  media: number[];
  dark: boolean;
}

// The daemon supplies an empty isolated document. This stricter policy is in
// addition to that endpoint's headers and applies before any article data.
export function wikiDocument(
  config: WikiConfig,
  channel: string,
  nonce: string,
  palette?: Partial<ReturnType<typeof discoColors>>
) {
  const data = JSON.stringify({ ...config, channel, workerSource }).replaceAll('<', '\\u003c');
  const dark = config.dark;
  const colors = discoColors(dark);
  // Mirror the actual reading pane across the sandbox boundary. Never
  // interpolate arbitrary theme strings into a style element.
  for (const key of Object.keys(colors) as (keyof typeof colors)[]) {
    const value = palette?.[key];
    if (value && /^(?:#[a-f\d]{3,8}|(?:rgb|hsl)a?\([\d.%, /+-]+\))$/i.test(value))
      colors[key] = value;
  }
  // Paint the document canvas explicitly. Transparent dark frames can default to black.
  return `<!doctype html><html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; script-src-attr 'none'; worker-src blob:; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'">
<meta name="referrer" content="no-referrer">
<style>
:root {
  font-size:15px;line-height:24px;color-scheme:${dark ? 'dark' : 'light'};
  --paper:${colors.colorBgContainer};--panel:${dark ? colors.colorBgElevated : colors.colorBgBase};
  --ink:${colors.colorTextBase};--muted:${colors.colorTextSecondary};
  --line:${colors.colorBorderSecondary};--edge:${colors.colorBorder};
  --gold:${colors.colorPrimary};--on-gold:${dark ? colors.colorBgBase : colors.colorBgContainer};
  --tone:${colors.colorInfo};--tint:color-mix(in srgb,var(--gold) 14%,var(--panel));
}
* {box-sizing:border-box}
html,body {margin:0;overflow:hidden}
html,body,body>main,body>main>article {background:var(--paper)!important}
body {font:inherit;font-family:${discoFontFamily};color:var(--ink);overflow-wrap:anywhere}
main {display:flow-root}
main>article {font-size:1rem!important;line-height:inherit!important;max-width:none!important;color:var(--ink)!important}
main> :first-child, article> :first-child,article>p:first-of-type:first-child {margin-top:0}
main>article {margin:0!important;padding:0!important}
main>article :is(p,h1,h2,h3,h4,li):not(figure *,[data-color-sample]) {color:inherit}
main>article :is(p,h2,h3):not(figure *,[data-color-sample]) {background:transparent!important}
p {margin:0 0 1.1em}
h1,h2,h3,h4 {font-weight:600;line-height:1.45;margin:1.45em 0 .65em}
h1 {font-size:20px;line-height:28px} h2,h3,h4 {font-size:16px;line-height:24px}
blockquote {border-left:2px solid var(--gold);margin:1em 0;padding-left:1em;color:var(--muted)}
figure {margin:1.2em 0 1.55em;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:1em}
figcaption,caption {color:var(--muted);font-size:13px;line-height:20px;margin-top:.65em}
:where(svg:not([fill])) {fill:currentColor}
svg {display:block;max-width:100%;height:auto;margin-inline:auto}
.kw-diagram {overflow-x:auto}
.kw-zoom {display:none}
@media(max-width:550px) {
  button.kw-zoom {display:block;margin:.35em 0 0 auto;background:none;color:var(--gold);border:none;font-size:14px;padding:5px 0}
  .kw-zoomed>svg {min-width:var(--kw-diagram-width)!important}
}
math,pre,table {max-width:100%;overflow:auto}
math[display=block],pre,table {display:block}
table {border-collapse:collapse;margin:1em 0}
th,td {padding:.35em .8em;border:1px solid var(--line)}
ol,ul {padding-left:1.5em}
:where(button,input,select) {max-width:100%;font:inherit;color:inherit;accent-color:var(--gold)}
:where(button,select,input[type=button],input[type=number]) {
  background:var(--paper);border:1px solid var(--edge);border-radius:8px;
  font-size:.9em;line-height:1.5;padding:.3em .75em;
}
:where(button,input[type=button],select):enabled,summary {cursor:pointer}
:where(button,input,select):disabled {opacity:.5;cursor:default}
:where(button,input[type=button],select):enabled:hover {border-color:var(--gold)}
:where(button[aria-pressed=true],button[aria-selected=true],input[type=button][aria-pressed=true]) {
  background:var(--tint);color:var(--gold);border-color:var(--gold);
}
:focus-visible {outline:2px solid var(--gold);outline-offset:2px}
mark {background:var(--tint);color:var(--ink)}
output {color:var(--gold);font-variant-numeric:tabular-nums}
::selection {background:var(--gold);color:var(--on-gold)}
sup:has(.kw-ref) {font-size:inherit!important;vertical-align:baseline!important}
button.kw-ref {color:var(--gold);font-size:.76em;line-height:1.3;vertical-align:super;background:none;border:0;padding:0 .22em}
button.kw-ref:hover {text-decoration:underline}
@media(max-width:550px) {:root,body {font-size:16px;line-height:25px} figure {padding:.55em} th,td {padding:.3em}}
</style>
</head><body><main></main><script nonce="${nonce}">
${bridge}
try {readWiki(${data})} catch {parent.postMessage({channel:'${channel}',type:'fallback'},'*')}
</script></body></html>`;
}
