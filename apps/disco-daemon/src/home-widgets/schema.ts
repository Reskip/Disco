import { createHash } from 'node:crypto';
import {
  HOME_MAX_ROWS,
  HOME_WIDGETS,
  type HomeWidgetDefinition,
  homeWidths,
  minHomeRows,
} from '@disco/core/types';
import { getNextRunTime, isValidCron } from '@disco/core/utils/cron';
import { z } from 'zod';

export class WidgetError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}
export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const widgetId = z.string().regex(/^w-[a-f0-9]{32}$/);
export const segment = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ·_()-]*$/u)
  .refine(
    (s) =>
      s === s.trim() &&
      !Object.hasOwn(Object.prototype, s) &&
      s === s.normalize('NFC') &&
      !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/iu.test(s)
  );
const action = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/)
  .refine((s) => !Object.hasOwn(Object.prototype, s));
const label = z.string().max(100);
const value = z.union([z.number(), z.string().max(250)]);
export const view = z
  .object({
    props: z.unknown().optional(),
    value: value.optional(),
    unit: z.string().max(24).optional(),
    text: z.string().max(1600).optional(),
    chart: z.enum(['line', 'bar']).optional(),
    points: z
      .array(z.object({ label, value: z.number().min(-1e15).max(1e15) }))
      .max(120)
      .optional(),
    rows: z.array(z.object({ label, value })).max(32).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.props !== undefined || v.value !== undefined || v.text || v.rows?.length || v.points?.length
  );

export function apiUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WidgetError('请检查 API 地址');
  }
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
    url.hostname.endsWith('.local')
  )
    throw new WidgetError('数据源须使用公开的 HTTPS 域名');
  return url;
}
const request = z
  .object({
    url: z
      .string()
      .max(2048)
      .refine((raw) => {
        try {
          apiUrl(raw);
          return true;
        } catch {
          return false;
        }
      }),
    method: z.enum(['GET', 'POST']),
    body: z.string().max(8192).optional(),
  })
  .strict();
export const timezone = z
  .string()
  .min(1)
  .max(80)
  .refine((timeZone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
      return true;
    } catch {
      return false;
    }
  });
const conversationSource = z
  .object({
    kind: z.literal('conversations'),
    days: z.number().int().min(1).max(90),
    timezone,
    metric: z.enum(['characters', 'messages', 'sessions']),
  })
  .strict();
const queryText = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}]+$/u);
export const searchTerms = z.array(queryText).max(32);
const query = z.object({
  kind: z.literal('account'),
  timezone,
  days: z.number().int().min(1).max(3650).optional(),
  terms: searchTerms.optional(),
  title: queryText.optional(),
});
export const accountSource = z.discriminatedUnion('from', [
  query
    .extend({
      from: z.literal('chats'),
      role: z.enum(['user', 'assistant']).optional(),
      archived: z.boolean().optional(),
    })
    .strict(),
  query.extend({ from: z.literal('sessions') }).strict(),
  query.extend({ from: z.literal('agents') }).strict(),
  query.extend({ from: z.literal('schedules') }).strict(),
  query.extend({ from: z.literal('usage') }).strict(),
  query
    .extend({ from: z.literal('datasets'), target: z.string().trim().min(1).max(240).optional() })
    .strict(),
  query
    .extend({ from: z.literal('uploads'), target: z.string().trim().min(1).max(240).optional() })
    .strict(),
  query
    .extend({ from: z.literal('knowledge'), target: z.string().trim().min(1).max(240).optional() })
    .strict(),
  query
    .extend({ from: z.literal('files'), target: z.string().trim().min(1).max(240).optional() })
    .strict(),
]);
export const plans = z
  .array(
    z
      .object({
        key: action,
        name: label.min(1),
        cron: z
          .string()
          .max(96)
          .refine((c) => c.trim().split(/\s+/u).length === 5 && isValidCron(c)),
        paused: z.boolean().optional(),
        request: request.optional(),
        source: accountSource.optional(),
        agent: z.boolean().optional(),
        prompt: z.string().trim().min(1).max(4000).optional(),
      })
      .strict()
      .refine(
        (p) => !(p.source || p.agent) || (!p.request && (!p.agent || (!!p.prompt && !p.source))),
        {
          message: '会话任务需要 prompt，不能混用接口请求、source 和 agent',
        }
      )
  )
  .max(6)
  .refine((arr) => !arr.some((p) => p.source || p.agent) || !arr.some((p) => p.request), {
    message: '账号分析和外部请求请分开设置',
  })
  .refine((arr) => new Set(arr.map((p) => p.key)).size === arr.length);
export const definition = z
  .object({
    name: segment,
    source: z.union([conversationSource, accountSource]).optional(),
    dataset: segment,
    ui: z.string().trim().min(1).max(80000).optional(),
    render: z.string().trim().min(1).max(24000),
    run: z.string().max(24000),
    plans,
  })
  .strict();
// Only the legacy embedded transcript. Studio sessions use the normal message store.
export const messages = z.array(
  z.object({ role: z.enum(['user', 'assistant']), text: z.string() }).strict()
);
export const widget = definition.extend({ id: widgetId, messages });
export const tiles = z
  .array(
    z
      .object({
        id: z.union([z.enum(Object.keys(HOME_WIDGETS) as [string, ...string[]]), widgetId]),
        width: z.number().int(),
        height: z.number().int().min(1).max(HOME_MAX_ROWS).optional(),
        fixed: z.boolean().optional(),
        rowStart: z.boolean().optional(),
      })
      .strict()
  )
  .max(44)
  .refine(
    (items) =>
      new Set(items.map((t) => t.id)).size === items.length &&
      items.every(
        (t) =>
          homeWidths(t.id).includes(t.width) &&
          (t.height === undefined || t.height >= minHomeRows(t.id))
      )
  );
export const draft = z
  .object({
    tiles,
    revision: z.string().max(80),
    scheduleRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    widgets: z.array(widget).max(32),
    studio: z
      .object({
        id: widgetId,
        sid: z.string().regex(/^[a-f0-9-]{12,40}$/),
        expected: z.string().regex(/^[a-f0-9]{64}$/),
        revision: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
    timezone: z.string().min(1).max(80),
    imports: z.record(segment, z.unknown()),
    importBases: z.record(segment, z.string().regex(/^[a-f0-9]{64}$/)).optional(),
    credentials: z.record(
      z.string().regex(/^w-[a-f0-9]{32}:[a-z][a-z0-9_-]{0,31}$/),
      z
        .string()
        .max(4096)
        .regex(/^[!-~]*$/)
    ),
  })
  .strict()
  .superRefine((v, ctx) => {
    const ids = new Set(v.widgets.map((w) => w.id));
    const names = new Set(v.widgets.map((w) => w.name.toLowerCase()));
    if (
      ids.size !== v.widgets.length ||
      names.size !== ids.size ||
      v.tiles.some((t) => !Object.hasOwn(HOME_WIDGETS, t.id) && !ids.has(t.id)) ||
      Object.keys(v.imports).some((k) => !v.widgets.some((w) => !w.source && w.dataset === k)) ||
      Object.keys(v.credentials).some(
        (k) => !v.widgets.some((w) => w.plans.some((p) => p.request && w.id + ':' + p.key === k))
      ) ||
      v.widgets.some((w) => !w.run.trim() && w.plans.some((p) => p.source && !p.prompt)) ||
      v.widgets.some((w) => w.source && (w.plans.length || w.run.trim())) ||
      v.widgets.reduce((n, w) => n + w.plans.length, 0) > 48
    )
      ctx.addIssue({ code: 'custom', message: '请检查控件名称、数据和计划' });
    try {
      new Intl.DateTimeFormat('en', { timeZone: v.timezone });
      for (const w of v.widgets)
        for (const p of w.plans) getNextRunTime(p.cron, new Date(), v.timezone);
    } catch {
      ctx.addIssue({ code: 'custom', message: '请检查时区和计划时间' });
    }
  });
export type StoredWidget = z.infer<typeof widget>;
export type Draft = z.infer<typeof draft>;
export function signature(w: HomeWidgetDefinition) {
  return digest([w.dataset, w.ui, w.render, w.run, w.plans, ...(w.source ? [w.source] : [])]);
}
export function checkSize(value: unknown, max = 256 * 1024) {
  if (value === undefined || Buffer.byteLength(JSON.stringify(value)) > max)
    throw new WidgetError('数据过大，请减少记录或先汇总');
}
