import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type { HomeWidgetDefinition } from '@disco/core/types';
import { sceneElements } from './frame.js';
import { checkSize, view, WidgetError } from './schema.js';

// Only this constant is evaluated by Node. Plugin source and inputs are data for a fresh
// WebAssembly VM with no host callbacks, module loader, network, credentials or file handles.
const bootstrap = `
const { workerData, parentPort } = require('node:worker_threads');
require(workerData.module).getQuickJS().then(vm => {
  const end = Date.now() + 300;
  const output = vm.evalCode(workerData.program, {
    memoryLimitBytes: 12*1024*1024, maxStackSizeBytes: 256*1024,
    shouldInterrupt: () => Date.now() > end,
  });
  if (typeof output !== 'string' || output.length > 300000) throw Error('无效的返回值');
  parentPort.postMessage({output});
}).catch(err => parentPort.postMessage({error: String(err?.message || '脚本错误').slice(0,140)}));
`;
const quickjs = createRequire(import.meta.url).resolve('@tootallnate/quickjs-emscripten');
let active = 0;
async function evaluate(source: string, input: Record<string, unknown>) {
  checkSize(input, 640 * 1024);
  if (active >= 6) throw new WidgetError('控件执行繁忙，请稍后重试', 429);
  const program = `"use strict";JSON.stringify((function({data,now,action,response,reply}){\n${source}\n})(JSON.parse(${JSON.stringify(JSON.stringify(input))})))`;
  const worker = new Worker(bootstrap, {
    eval: true,
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 48, stackSizeMb: 2 },
    workerData: { module: quickjs, program },
  });
  active++;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new WidgetError('脚本运行超时')), 3000);
      worker.once('exit', () => {
        clearTimeout(timer);
        reject(new WidgetError('脚本已中止'));
      });
      worker.once('error', () => reject(new WidgetError('脚本运行失败')));
      worker.once('message', ({ output, error }) => {
        clearTimeout(timer);
        try {
          if (error) throw new WidgetError('脚本错误 · ' + error);
          const result = JSON.parse(output);
          checkSize(result);
          resolve(result);
        } catch (e) {
          reject(e instanceof WidgetError ? e : new WidgetError('脚本应返回可序列化数据'));
        }
      });
    });
  } finally {
    active--;
    await worker.terminate();
  }
}
// The browser evaluates the same pure function with an interaction state and a clock.
export async function checkScene(
  ui: string,
  props: unknown,
  box: { width: number; height: number },
  dark: boolean,
  action = ''
) {
  const now = Date.now();
  const sample = await evaluate(
    `const {width,height,dark}=response;
  const props=data, state={},event=action,localNow=now,reduceMotion=false;
  return (function(){\n${ui}\n})();`,
    { data: props ?? null, now, action, response: { ...box, dark } }
  );
  const html = typeof sample === 'string' ? sample : (sample as { html?: string })?.html;
  if (
    typeof html !== 'string' ||
    !html.trim() ||
    html.length > 128000 ||
    /<(?:script|iframe|object|embed|form|link|meta|base|audio|video|canvas)\b|\son[a-z]+\s*=|\b(?:src|href)\s*=|url\s*\(\s*[^#]|@import/iu.test(
      html
    )
  )
    throw new WidgetError(
      '请返回独立 HTML/CSS/SVG 片段，交互使用 data-action，不允许脚本、外链或网络资源'
    );
  // Give the author feedback on unsupported markup before saving the
  // revision. The sandbox still parses and sanitizes every frame itself.
  const markup = html.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, '');
  for (const match of markup.matchAll(/<([a-z][\w:-]*)(?=[\s/>])/giu)) {
    if (!sceneElements.has(match[1].toLowerCase())) {
      throw new WidgetError(
        `预览不支持 <${match[1].slice(0, 48)}> 标签，请改用 div、span 或内联 SVG。`
      );
    }
  }
  return {
    html,
    controls: [...html.matchAll(/data-action=["']([^"']+)["']/gu)].map((m) => m[1]).slice(0, 12),
  };
}
export async function renderCard(w: HomeWidgetDefinition, data: unknown, now = Date.now()) {
  // Parse both function bodies in the same isolated VM. Never call the update
  // function or start its external actions while previewing a draft.
  const source = w.run.trim()
    ? `if(false){(function({data,now,action,response,reply}){\n${w.run}\n});}\n${w.render}`
    : w.render;
  const result = view.safeParse(await evaluate(source, { data, now }));
  if (!result.success || Boolean(w.ui) !== (result.data.props !== undefined))
    throw new WidgetError('显示脚本未返回有效的预览数据');
  return result.data;
}
// An assistant turn can transform only a copy of this card's data. No plan,
// API, model, or persistence is invoked here.
export function changeData(script: string, data: unknown) {
  return evaluate(script, { data, now: Date.now() });
}
export async function runAction(
  w: HomeWidgetDefinition,
  data: unknown,
  action: string,
  response?: unknown,
  reply?: string,
  now = Date.now()
) {
  return evaluate(w.run || 'return response ?? data;', { data, now, action, response, reply });
}
