// Runs as a dedicated, opaque-origin worker. Generated scripts have no Window,
// navigation or real DOM. Only explicitly allowed changes cross back to the frame.
self.startDemo = function startDemo(tree, programs) {
  const handlers = new Map();
  const nodes = tree.map(({ tagName, attributes, value, checked, text }, index) => {
    const set = (name, next) => {
      attributes[name] = String(next);
      postMessage({ index, name, value: attributes[name] });
    };
    const node = {
      tagName,
      getAttribute: (name) => attributes[name] ?? null,
      setAttribute: set,
      get id() {
        return attributes.id;
      },
      get parentElement() {
        return nodes[tree[index].parent];
      },
      get value() {
        return value;
      },
      set value(v) {
        value = String(v);
        set('value', value);
      },
      get valueAsNumber() {
        return Number(value);
      },
      get checked() {
        return checked;
      },
      set checked(v) {
        checked = Boolean(v);
        set('checked', checked);
      },
      get textContent() {
        return text;
      },
      set textContent(v) {
        text = String(v);
        set('textContent', text);
      },
      get hidden() {
        return 'hidden' in attributes;
      },
      set hidden(v) {
        set('hidden', !!v);
        if (!v) delete attributes.hidden;
      },
      style: new Proxy(
        {},
        {
          set: (_, name, v) => {
            set('style.' + name, v);
            return true;
          },
        }
      ),
      dataset: new Proxy(
        {},
        {
          get: (_, key) =>
            attributes['data-' + key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())],
          set: (_, key, v) => {
            set('data-' + key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), v);
            return true;
          },
        }
      ),
      addEventListener(type, fn) {
        const key = index + ':' + type;
        if (!handlers.has(key)) handlers.set(key, new Set());
        handlers.get(key).add(fn);
      },
      querySelectorAll(s) {
        return query(s, this);
      },
      querySelector(s) {
        return this.querySelectorAll(s)[0] ?? null;
      },
      closest(selector) {
        for (let n = this; n; n = n.parentElement) if (query(selector).includes(n)) return n;
        return null;
      },
      sync(v, on) {
        value = v;
        checked = on;
      },
    };
    function toggle(name, force) {
      const names = new Set((attributes.class || '').split(/\s+/).filter(Boolean));
      const add = force ?? !names.has(name);
      if (add) names.add(name);
      else names.delete(name);
      set('class', Array.from(names).join(' '));
      return add;
    }
    node.classList = {
      toggle,
      add: (...names) =>
        names.forEach((n) => {
          toggle(n, true);
        }),
      remove: (...names) =>
        names.forEach((n) => {
          toggle(n, false);
        }),
      contains: (name) => (attributes.class || '').split(/\s+/).includes(name),
    };
    return node;
  });

  // Selectors have been evaluated against the actual fragment by the trusted
  // frame. Only the checked state of radios/checkboxes changes during a demo.
  function query(selector, scope) {
    return nodes.filter((node, i) => {
      if (!tree[i].matches.includes(selector.replace(/:checked/g, ''))) return false;
      if (selector.includes(':checked') && !node.checked) return false;
      if (!scope) return true;
      for (let n = node.parentElement; n; n = n.parentElement) if (n === scope) return true;
      return false;
    });
  }
  const document = {
    querySelectorAll: (s) => query(s),
    querySelector: (s) => query(s)[0] ?? null,
    getElementById: (id) => nodes.find((n) => n.id === id) ?? null,
    addEventListener(type, fn) {
      if (type === 'DOMContentLoaded') queueMicrotask(fn);
    },
  };
  self.onmessage = ({ data: { type, index, inputs } }) => {
    for (const [i, value, checked] of inputs) nodes[i].sync(value, checked);
    const target = nodes[index];
    const event = { type, target, currentTarget: target, preventDefault() {} };
    for (const handler of handlers.get(index + ':' + type) ?? []) handler.call(target, event);
  };
  for (const [index, run] of programs) {
    document.currentScript = nodes[index];
    run(document);
  }
  document.currentScript = null;
};
