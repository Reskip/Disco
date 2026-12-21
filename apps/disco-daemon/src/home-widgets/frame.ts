import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';

// Keep the preview validator and the sandbox in sync. Dropping an otherwise
// valid element can hide the actual result while leaving a working button.
export const sceneElements = new Set(
  'div section article header footer main nav aside address figure figcaption time dl dt dd ul li ol p b br sub sup strong span em i small mark code pre kbd samp cite q abbr blockquote bdi bdo u s del ins wbr data h1 h2 h3 h4 h5 h6 hr output button label table colgroup col tbody tfoot thead th tr td caption progress meter style svg g rect line circle ellipse polygon polyline path text tspan title desc defs clipPath linearGradient radialGradient stop mask pattern'
    .toLowerCase()
    .split(' ')
);

// The only code in this opaque-origin frame is this bridge. Generated code runs
// outside the document, inside QuickJS. The only outgoing events are clicks and
// measurements over a single private channel. No credentials or host APIs.
const bridge = String.raw`
const app=document.getElementById('app');
const allowed=new Set(${JSON.stringify([...sceneElements])});
const cleanCss = s => /[\\]|@import|@font-face|image-set\s*\(|expression\s*\(|javascript:|url\s*\(\s*[^#]/i.test(s)?'':s;
// A tick between pointerdown and click must not detach a button. Only
// transplant already-sanitized nodes, never interpret strings in the live DOM.
function reconcile(parent,fragment,depth=0) {
  const incoming=Array.from(fragment.childNodes);
  for(let i=0;i<incoming.length;i++){
    const old=parent.childNodes[i], next=incoming[i];
    if(!old){parent.append(next);continue;}
    if(depth<64 && old.nodeType===1 && next.nodeType===1 &&
       old.localName===next.localName && old.namespaceURI===next.namespaceURI &&
       old.attributes.length===next.attributes.length &&
       Array.from(next.attributes).every(a=>old.getAttributeNS(a.namespaceURI,a.localName)===a.value)){
      reconcile(old,next,depth+1);
    }else if(!old.isEqualNode(next)) old.replaceWith(next);
  }
  while(parent.childNodes.length>incoming.length)parent.lastChild.remove();
}
function draw(html) {
  if(typeof html!=='string'||html.length>128000) throw Error();
  const t=document.createElement('template');
  t.innerHTML=html;
  const nodes=t.content.querySelectorAll('*');
  if(nodes.length>2400)throw Error();
  for(const n of nodes) {
    if(!allowed.has(n.localName.toLowerCase())){n.remove();continue;}
    if(n.localName==='style') n.textContent=cleanCss(n.textContent);
    for(const a of Array.from(n.attributes)){
      if(/^(?:on|src|href|action|form|xlink|tabindex$|autofocus|contenteditable|is$|nonce|ping|target|name$)/i.test(a.name)||!cleanCss(a.value))n.removeAttribute(a.name);
    }
    if(n.hasAttribute('data-action') && n.localName!=='button'){
      n.setAttribute('role','button');n.setAttribute('tabindex','0');
    }
  }
  const focus=document.activeElement?.getAttribute('data-action');
  reconcile(app,t.content);
  if(focus && document.activeElement?.getAttribute('data-action')!==focus)Array.from(app.querySelectorAll('[data-action]')).find(e=>e.getAttribute('data-action')===focus)?.focus({preventScroll:true});
}
function start(e){
  if(e.source!==parent || !e.ports[0] || e.data!=='disco-widget-connect')return;
  window.removeEventListener('message',start);
  const port=e.ports[0];
  const activate = (event)=>{
    const node=event.target.closest('[data-action]');
    if(!node||node.matches(':disabled,[aria-disabled="true"]'))return;
    if(event.type==='keydown'&&(node.localName==='button'||!['Enter',' '].includes(event.key)))return;
    event.preventDefault();
    const action=node.getAttribute('data-action');
    if(action && action.length<=160)port.postMessage({action});
  };
  app.addEventListener('click',activate);
  app.addEventListener('keydown',activate);
  const measure=(capture,placeholder)=>{
    const box=app.getBoundingClientRect();
    const elements=Array.from(app.querySelectorAll('*'));
    const overflow=app.scrollWidth>app.clientWidth+2||app.scrollHeight>app.clientHeight+2;
    const visible=elements.some(n=>n.getBoundingClientRect().height>0)||app.innerText.trim().length>0;
    const controls=app.querySelectorAll('[data-action]').length;
    port.postMessage({placeholder,html:capture&&visible&&!overflow?app.innerHTML:undefined,issue:!visible?'blank':overflow?'overflow':'ready',controls,width:Math.round(box.width),height:Math.round(box.height)});
  };
  new ResizeObserver(()=>port.postMessage({size:true,width:app.clientWidth,height:app.clientHeight})).observe(app);
  port.onmessage=({data})=>{
    try{
      if(data.palette) for(const [key,value] of Object.entries(data.palette))document.documentElement.style.setProperty('--'+key,value);
      if(typeof data.html==='string'){draw(data.html);requestAnimationFrame(()=>measure(data.capture,data.placeholder));}
    }catch{port.postMessage({issue:'error',controls:0});}
  };
  port.postMessage({size:true,width:app.clientWidth,height:app.clientHeight});
}
window.addEventListener('message',start);`;
const base = `
*{box-sizing:border-box;min-width:0}
html,body{margin:0;width:100%;height:100%;overflow:hidden;color:var(--fg);background:var(--bg);font:14px/1.45 'Segoe UI Variable Text','Segoe UI',system-ui,sans-serif;font-variant-numeric:tabular-nums}
body{padding:14px 16px}
#app{position:relative;width:100%;height:100%;isolation:isolate}
h1,h2,h3,h4,p,figure,ul,ol{margin:0}h1,h2,h3,h4{font-size:16px;font-weight:630}
button{font:inherit;color:inherit;border:0;border-radius:7px;background:transparent;padding:3px 8px;cursor:pointer}
[data-action]{cursor:pointer;touch-action:manipulation}
button:hover,[data-action]:hover{background-color:var(--soft)}
:focus-visible{outline:2px solid var(--gold);outline-offset:-2px}
button:active{transform:scale(.97)}
svg{max-width:100%;vertical-align:middle}svg text{fill:currentColor}
@media(max-height:182px){body{padding:7px 11px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;
export const serveWidgetFrame: RequestHandler = (req, res) => {
  const nonce = randomBytes(20).toString('base64');
  res.removeHeader('X-Frame-Options');
  res.setHeader(
    'Content-Security-Policy',
    `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'`
  );
  // Only this static sandbox bridge is cacheable. It contains no user data.
  res.setHeader(
    'Cache-Control',
    req.query.v === '3' ? 'private, max-age=86400, immutable' : 'private, no-cache'
  );
  res.setHeader('Referrer-Policy', 'no-referrer');
  res
    .type('html')
    .send(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${base}</style><div id="app"></div><script nonce="${nonce}">${bridge}</script></html>`
    );
};
