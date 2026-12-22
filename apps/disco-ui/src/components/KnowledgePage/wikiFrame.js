// Older editions use light-only CSS and SVG colors. Translate author paint
// in the reader, never the saved HTML, captions, original media or citations.
function themeWikiArtwork(root) {
  const palette = new Set([
    '--paper',
    '--panel',
    '--ink',
    '--muted',
    '--line',
    '--edge',
    '--gold',
    '--on-gold',
    '--tone',
    '--tint',
  ]);
  const paints = /^(?:color|fill|stroke|stop-color|flood-color|backgroundColor|[\w-]+-color)$/;
  const preserve = '[data-color-sample],mask,clipPath';
  const parser = document.createElement('span').style;
  const named = new Map();
  function normalize(value) {
    parser.color = '';
    parser.color = value;
    const color = parser.color;
    if (!color || /^(?:transparent|currentcolor|inherit|initial|unset|revert)$/i.test(color))
      return;
    if (!/^[a-z]+$/i.test(color)) return color;
    // Named CSS colors serialize as names. Resolve each distinct name once.
    if (!named.has(color)) {
      const probe = document.createElement('span');
      probe.style.setProperty('color', color, 'important');
      document.body.append(probe);
      named.set(color, getComputedStyle(probe).color);
      probe.remove();
    }
    return named.get(color);
  }

  function paint(el, property, value) {
    if (!value || !paints.test(property) || /(?:var|url|color-mix)\(/i.test(value)) return value;
    if (el?.closest(preserve)) return value;
    const rgb = normalize(value);
    if (!rgb || !/^rgba?\(/.test(rgb)) return value;
    const [r, g, b, alpha = 1] = rgb.match(/[\d.]+/g).map(Number);
    if (alpha === 0) return value;
    const high = Math.max(r, g, b);
    const low = Math.min(r, g, b);
    const accented = high - low > 42;
    let role;
    if (accented) {
      // Keep contrasting series distinct, including their labels and arrows.
      role = low > 160 ? 'tint' : r > g * 1.3 && r > b * 1.3 ? 'tone' : 'gold';
    } else if (property.startsWith('background')) {
      role = low > 250 ? 'paper' : 'panel';
    } else if (property.startsWith('border') || property === 'outline-color') {
      role = low > 210 ? 'line' : 'edge';
    } else if (property === 'color' || el?.matches('text,tspan,textPath')) {
      role = low > 240 ? 'on-gold' : high < 85 ? 'ink' : 'muted';
    } else {
      role = low > 240 ? 'paper' : low > 180 ? 'edge' : high < 85 ? 'ink' : 'tone';
    }
    const theme = 'var(--' + role + ')';
    return alpha === 1
      ? theme
      : 'color-mix(in srgb,' + theme + ' ' + alpha * 100 + '%,transparent)';
  }

  function adaptStyle(style, el) {
    if (!style) return;
    for (const name of Array.from(style)) {
      if (palette.has(name)) {
        style.removeProperty(name);
        continue;
      }
      const before = style.getPropertyValue(name);
      const after = paint(el, name, before);
      if (before !== after) style.setProperty(name, after, style.getPropertyPriority(name));
    }
  }
  function adaptRules(rules) {
    for (const rule of rules || []) {
      if (!rule.selectorText?.includes('[data-color-sample]')) adaptStyle(rule.style);
      if (rule.cssRules) adaptRules(rule.cssRules);
    }
  }
  for (const el of root.querySelectorAll('style')) adaptRules(el.sheet?.cssRules);
  for (const el of root.querySelectorAll(
    '[style],[fill],[stroke],[color],[stop-color],[flood-color]'
  )) {
    if (el.closest(preserve)) continue;
    adaptStyle(el.style, el);
    for (const name of ['fill', 'stroke', 'color', 'stop-color', 'flood-color']) {
      if (!el.hasAttribute(name)) continue;
      const before = el.getAttribute(name);
      const after = paint(el, name, before);
      if (before !== after) el.setAttribute(name, after);
    }
  }
  return paint;
}

// Trusted bridge inside the sandbox. All article markup goes through an inert
// template. Never insert generated scripts into this browsing context.
// biome-ignore lint/correctness/noUnusedVariables: wikiDocument calls this entry point from the isolated document.
function readWiki({ channel, markup, citations, anchors, media, workerSource }) {
  const send = (data) => parent.postMessage({ channel, ...data }, '*');
  const fragment = document.createElement('template');
  fragment.innerHTML = markup;
  const content = fragment.content;
  const scripts = [];
  const unsafe =
    /@import|\\|(?:url|image-set|image|src)\s*\(\s*(?!#)|(?:^|[;{])\s*position\s*:\s*fixed/i;
  const allowed = new Set(
    'article main section aside header footer div span h1 h2 h3 h4 h5 h6 p hr br wbr pre code kbd samp mark time strong em u small i b s sub sup ins del abbr cite var blockquote q dfn ul ol li dl dt dd figure figcaption table thead tbody tfoot tr th td col colgroup caption details summary label button input select option output meter progress style script svg g defs use marker symbol title desc pattern clippath mask path rect line circle ellipse polyline polygon text tspan textpath lineargradient radialgradient stop filter fegaussianblur fedropshadow math mrow mi mn mo msup msub msubsup mfrac mroot msqrt mover munder munderover mtext mspace mtable mtr mtd mfenced menclose mpadded semantics annotation'.split(
      ' '
    )
  );
  for (const el of content.querySelectorAll('*')) {
    const name = el.localName.toLowerCase();
    if (!allowed.has(name)) {
      if (name === 'a') el.replaceWith(...el.childNodes);
      else el.remove();
      continue;
    }
    if (name === 'script') {
      if (el.hasAttribute('src')) return send({ type: 'fallback' });
      const placeholder = document.createElement('span');
      placeholder.hidden = true;
      scripts.push([placeholder, el.textContent]);
      el.replaceWith(placeholder);
      continue;
    }
    if (name === 'style' && unsafe.test(el.textContent)) el.remove();
    if (name === 'input' && !/^(range|checkbox|radio|number|button)$/i.test(el.type)) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      if (
        /^(on|src|form|autofocus|download|ping|target|http-equiv|contenteditable|tabindex|accesskey|nonce|is$|data-kw-)/i.test(
          attr.name
        ) ||
        (/href$/i.test(attr.name) && !/^#[\w-]+$/.test(attr.value)) ||
        unsafe.test(attr.value)
      )
        el.removeAttributeNode(attr);
    }
    if (name === 'button') el.type = 'button';
  }
  const root = document.querySelector('main');
  const elements = Array.from(content.querySelectorAll('*'));
  const clean = (text) => text.replace(/\[\d+\.\d+\]|\s+/g, '');
  const rowFor = new Map();
  const nodes = [];
  const cursor = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  while (cursor.nextNode()) {
    const node = cursor.currentNode;
    if (!node.parentElement?.closest('script,style,svg,math,textarea,button,select,pre,code'))
      nodes.push(node);
  }
  for (const node of nodes) {
    const refs = [...node.data.matchAll(/\[(\d+\.\d+)\]/g)];
    if (!refs.length) continue;
    const group = document.createDocumentFragment();
    const wrap = node.parentElement?.closest('p,li,tr,figcaption,figure,div,section,article');
    let pos = 0,
      last = 0;
    for (const m of refs) {
      const ref = citations[m[1]];
      if (!ref) return send({ type: 'fallback' });
      const leading = node.data.slice(pos, m.index);
      group.append(leading);
      if (ref.number !== last || leading.trim()) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'kw-ref';
        b.setAttribute('aria-label', '查看原文 ' + ref.number);
        b.textContent = '[' + ref.number + ']';
        b.addEventListener('click', (e) => {
          if (e.isTrusted) send({ type: 'ref', key: m[1] });
        });
        group.append(b);
      }
      if (wrap && !rowFor.has(ref.index)) rowFor.set(ref.index, wrap);
      pos = m.index + m[0].length;
      last = ref.number;
    }
    group.append(node.data.slice(pos));
    node.replaceWith(group);
  }
  root.append(content);
  const adaptPaint = themeWikiArtwork(root);
  // Preserve the authored viewBox. On phones a densely labelled diagram
  // needs a way to read it at its original scale without zooming the page.
  for (const svg of root.querySelectorAll('svg')) {
    const width = svg.viewBox?.baseVal.width;
    if (!width || width < 420 || svg.parentElement.closest('svg')) continue;
    const box = document.createElement('div');
    box.className = 'kw-diagram';
    const zoom = document.createElement('button');
    zoom.className = 'kw-zoom';
    zoom.type = 'button';
    zoom.setAttribute('aria-pressed', 'false');
    zoom.textContent = '放大示意图';
    zoom.onclick = () => {
      const large = box.classList.toggle('kw-zoomed');
      zoom.textContent = large ? '还原大小' : '放大示意图';
      zoom.setAttribute('aria-pressed', String(large));
      if (large) box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2;
    };
    box.style.setProperty('--kw-diagram-width', Math.min(width, 2400) + 'px');
    svg.before(box);
    box.append(svg);
    box.after(zoom);
  }
  const blocks = Array.from(root.querySelectorAll('p,h2,h3,li,figure,figcaption,div,td,section'));
  for (const [i, text] of anchors.entries()) {
    const found = text && blocks.find((b) => clean(b.textContent).startsWith(clean(text)));
    if (found) rowFor.set(i, found);
  }
  const slots = new Map();
  for (const i of media) {
    const slot = document.createElement('div');
    slot.style.height = '1px';
    const target = rowFor.get(i);
    if (target) (target.closest('figure,table,ul,ol') || target).after(slot);
    else root.append(slot);
    slots.set(i, slot);
  }
  let queued = false;
  function publishLayout() {
    queued = false;
    // Focusing a control can scroll a zoomed frame. The host needs document
    // offsets, not viewport coordinates that become negative after scrolling.
    const bounds = root.getBoundingClientRect();
    const top = (el) => Math.round(el.getBoundingClientRect().top - bounds.top);
    send({
      type: 'layout',
      height: Math.ceil(bounds.height),
      rows: anchors.map((_, i) => (rowFor.has(i) ? top(rowFor.get(i)) : 0)),
      slots: media.map((i) => top(slots.get(i))),
    });
  }
  function measure() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(publishLayout);
  }
  addEventListener('message', (e) => {
    if (e.source !== parent || e.data?.channel !== channel || !Array.isArray(e.data.heights))
      return;
    e.data.heights.forEach((h, i) => {
      if (Number.isFinite(h) && slots.has(media[i])) slots.get(media[i]).style.height = h + 'px';
    });
    measure();
  });
  new ResizeObserver(measure).observe(root);
  // Off-screen and initially hidden iframes can have animation frames
  // suspended until first paint. The parent needs this size to show us.
  publishLayout();

  // Dynamic code runs only inside a separate worker with no browser DOM.
  if (!scripts.length) return;
  const selectors = new Set();
  for (const [, script] of scripts) {
    for (const m of script.matchAll(
      /\.(?:closest|querySelector(?:All)?)\(\s*(['"\x60])(.+?)\1\s*\)/g
    )) {
      selectors.add(m[2].replace(/:checked/g, ''));
    }
  }
  const tree = elements.map((el) => ({
    tagName: el.tagName,
    attributes: Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])),
    value: el.value,
    checked: el.checked,
    text: el.childElementCount ? '' : el.textContent,
    parent: elements.indexOf(el.parentElement),
    matches: [...selectors].filter((s) => {
      try {
        return el.matches(s);
      } catch {
        return false;
      }
    }),
  }));
  const programs = scripts.map(
    ([node, code]) => '[' + elements.indexOf(node) + ', function(document){\n' + code + '\n}]'
  );
  const script =
    workerSource + '\nself.startDemo(' + JSON.stringify(tree) + ',[' + programs.join(',') + ']);';
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  worker.onerror = () => {
    worker.terminate();
    send({ type: 'fallback' });
  };
  worker.onmessage = ({ data }) => {
    const { index, name, value } = data ?? {};
    if (!Number.isInteger(index) || typeof name !== 'string' || typeof value !== 'string') return;
    const el = elements[index];
    if (!el || !root.contains(el) || el.localName === 'style') return;
    if (name === 'textContent') {
      if (!el.querySelector('.kw-ref')) el.textContent = value;
    } else if (name === 'checked' || name === 'hidden') el[name] = value === 'true';
    else if (name === 'value') el.value = value;
    else if (
      /^style\.(transform|opacity|display|visibility|left|top|width|height|color|backgroundColor|fill|stroke)$/.test(
        name
      ) &&
      !unsafe.test(value)
    ) {
      const property = name.slice(6);
      el.style[property] = adaptPaint(el, property, value);
    } else if (
      /^(class|d|x|y|x1|x2|y1|y2|cx|cy|r|points|transform|fill|stroke|opacity|width|height|aria-[\w-]+|data-[\w-]+)$/.test(
        name
      ) &&
      !unsafe.test(value)
    ) {
      el.setAttribute(name, adaptPaint(el, name, value));
    }
    measure();
  };
  const inputs = elements.flatMap((el, i) => (el.matches('input,select') ? [i] : []));
  for (const type of ['input', 'change', 'click'])
    root.addEventListener(type, (e) => {
      const index = elements.indexOf(e.target);
      if (index < 0 || !e.isTrusted) return;
      worker.postMessage({
        type,
        index,
        inputs: inputs.map((i) => [i, elements[i].value, elements[i].checked]),
      });
    });
}
