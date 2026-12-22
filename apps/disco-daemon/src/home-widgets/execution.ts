import { isDeepStrictEqual } from 'node:util';
import type {
  HomeAccountSource,
  HomeWidgetDefinition,
  WidgetExecution,
  WidgetProposal,
} from '@disco/core/types';
import { scheduleText } from '@disco/core/utils/cron';
import { z } from 'zod';
import { accountSource, definition, plans, timezone, WidgetError } from './schema.js';

const job = plans.element.shape;
export const executionSchema = z
  .object({
    initialSource: accountSource
      .optional()
      .describe('仅首次整理的账号查询，定时计划或即时来源相同则省略'),
    source: definition.shape.source.describe('仅主页可见时直接读取的查询，和定时计划互斥'),
    timezone: timezone.optional().describe('有计划时填写当前控件时区'),
    plans: z
      .array(
        z
          .object({
            cron: job.cron,
            paused: job.paused,
            request: job.request.unwrap().pick({ url: true, method: true }).optional(),
            source: job.source,
            agent: job.agent,
            model: z.boolean().describe('是否由模型分析，含会话任务'),
          })
          .strict()
      )
      .max(6)
      .describe('按实际顺序列出全部后台计划，没有填空数组'),
  })
  .strict()
  .refine(
    (v) => !v.initialSource || !v.plans.some((p) => p.source?.from === 'chats'),
    '聊天计划首次和后续共用一个查询，请只在计划中指定范围'
  )
  .refine((v) => !v.plans.length || (!!v.timezone && !v.source), '计划须有时区，不能混用即时查询')
  .refine(
    (v) =>
      v.plans.every((p) =>
        p.agent ? p.model && !p.source && !p.request : !p.source || !p.request
      ),
    '会话任务需要模型，不与接口或账号查询混用'
  )
  .refine(
    (v) => !v.plans.some((p) => p.request) || !v.plans.some((p) => p.source || p.agent),
    '账号分析和外部请求请分开设置'
  )
  .refine(
    (v) => !sources(v).some((s) => s.kind === 'account' && s.from === 'chats' && s.terms?.length),
    '聊天扫描不接受关键词筛选'
  );

function sources(e: WidgetExecution) {
  return [e.initialSource, e.source, ...e.plans.map((p) => p.source)].filter(
    (s) => s !== undefined
  );
}
const names = {
  chats: '聊天记录',
  sessions: '会话列表',
  agents: '智能体',
  schedules: '计划任务',
  usage: '用量',
  datasets: '个人数据',
  uploads: '附件',
  knowledge: '知识库',
  files: '文件',
};

function describeSource(s: NonNullable<HomeWidgetDefinition['source']>) {
  if (s.kind === 'conversations') return '未归档会话中我的发言，近 ' + s.days + ' 天';
  const parts = [names[s.from]];
  if (s.from === 'chats') {
    parts.push(
      s.archived === undefined ? '含归档' : s.archived ? '仅归档' : '不含归档',
      s.role === 'user' ? '仅我的发言' : s.role === 'assistant' ? '仅助手回复' : '双方发言'
    );
  }
  if (s.days) parts.push('近 ' + s.days + ' 天');
  else if (s.from === 'chats') parts.push('全部历史');
  if (s.title) parts.push('标题含「' + s.title + '」');
  if (s.terms?.length) parts.push('名称匹配任一项「' + s.terms.join('、') + '」');
  if ('target' in s && s.target) parts.push(s.target);
  return parts.join('，');
}

// Persist the exact text seen in chat and the corresponding executable settings together.
export function describeExecution(
  plan: Omit<WidgetProposal, 'autoUpdate'> & { execution: WidgetExecution }
): WidgetProposal {
  const e = plan.execution;
  const plans = e.plans;

  const autoUpdate = !!e.source || plans.some((p) => !p.paused);
  const frequency = e.source
    ? '主页打开时每分钟刷新'
    : plans.length
      ? plans
          .map((p) => (p.paused ? '已暂停，' : '') + scheduleText(p.cron, { dailyCount: true }))
          .join('；') +
        '（' +
        e.timezone +
        '）'
      : plan.frequency;
  const scopes = [
    ...new Set([
      ...sources(e).map(describeSource),
      ...plans.flatMap((p) =>
        p.request ? [p.request.method + ' ' + new URL(p.request.url).hostname] : []
      ),
    ]),
  ];
  const chats = plans.some((p) => p.source?.from === 'chats');
  const detail = plans.some((p) => p.model) ? '含模型分析' : '仅按规则处理';
  return {
    ...plan,
    autoUpdate,
    frequency,
    source: scopes.length ? scopes.join('；') : plan.source,
    initial: e.initialSource
      ? describeSource(e.initialSource)
      : chats
        ? '首次完整读取上述聊天范围'
        : plan.initial,
    updateMode:
      chats && plans.every((p) => p.source?.from === 'chats')
        ? '在上次结果上合并新增发言，' + detail
        : plans.length
          ? plan.updateMode + '，' + detail
          : plan.updateMode,
  };
}

export function permitsQuery(e: WidgetExecution, query: HomeAccountSource) {
  return sources(e).some((s) => isDeepStrictEqual(s, query));
}

// Normalize omitted flags and object key order (JSONB may reorder fields).
export function existingExecution(card: HomeWidgetDefinition): WidgetExecution {
  return {
    source: card.source,
    plans: card.plans.map((p) => ({
      source: p.source,
      cron: p.cron,
      paused: p.paused,
      agent: p.agent,
      model: !!p.prompt,
      request: p.request && { method: p.request.method, url: p.request.url },
    })),
  };
}
export function checkExecution(e: WidgetExecution, card: HomeWidgetDefinition, publishing = false) {
  const normalized = (plan: WidgetExecution) => [
    plan.source,
    plan.plans.map((p, i) => [
      p.cron.trim().replace(/\s+/gu, ' '),
      !!p.paused || (publishing && !!card.plans[i]?.paused),
      !!p.agent,
      p.model,
      p.source,
      p.request,
    ]),
  ];
  if (!isDeepStrictEqual(normalized(e), normalized(existingExecution(card))))
    throw new WidgetError(
      '来源、读取范围或更新计划与确认表不一致，请按已确认方案开发，或请用户确认变更。',
      409
    );
}
