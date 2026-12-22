import { getQuickJS } from '@tootallnate/quickjs-emscripten';

// This is a dedicated, disposable worker. User source is only interpreted in a
// fresh WebAssembly VM; never call eval, Function or a native host callback.
let state: unknown = {};
void getQuickJS().then(
  () => self.postMessage({ loaded: true }),
  () => self.postMessage({ error: true })
);
self.onmessage = async ({ data }) => {
  try {
    const vm = await getQuickJS();
    const { ui, ...input } = data;
    const now = Date.now(),
      localNow = now - new Date(now).getTimezoneOffset() * 60000;
    const code = `"use strict"; JSON.stringify((function({props,state,event,width,height,dark,reduceMotion,now,localNow}){\n${ui}\n})(JSON.parse(${JSON.stringify(JSON.stringify({ ...input, state, now, localNow }))})))`;
    const deadline = Date.now() + 130;
    const output = vm.evalCode(code, {
      memoryLimitBytes: 12 * 1024 * 1024,
      maxStackSizeBytes: 256 * 1024,
      shouldInterrupt: () => Date.now() > deadline,
    });
    if (typeof output !== 'string' || output.length > 260000) throw Error();
    const result = JSON.parse(output);
    const html = typeof result === 'string' ? result : result?.html;
    if (typeof html !== 'string' || html.length > 128000) throw Error();
    if (result.state != null && typeof result.state === 'object') state = result.state;
    self.postMessage({
      html,
      tick: typeof result.tick === 'number' && result.tick > 0 ? Math.max(250, result.tick) : 0,
    });
  } catch {
    self.postMessage({ error: true });
  }
};
