import type { BackgroundModelJob, BackgroundModelPlan } from '../types/codex-models.js';

// Only server-owned tasks opt in. Never override a conversation's chosen model.
const quick = ['gpt-5.6-luna', 'gpt-6-luna'];
const deep = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'];
const writing = ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-sol'];
export const backgroundModels = {
  command: { label: '命令说明', effort: 'low', models: quick },
  title: { label: '会话标题', effort: 'low', models: quick },
  pricing: { label: '模型价格查询', effort: 'low', models: quick },
  memory: { label: '智能体记忆复盘', effort: 'max', models: deep },
  wikiDecision: { label: '知识百科分类与合并', effort: 'max', models: deep },
  wikiWriting: { label: '知识百科提取、写作与复核', effort: 'max', models: writing },
  widget: { label: '主页看板分析', effort: 'high', models: writing },
} as const satisfies Record<BackgroundModelJob, unknown>;

export function defaultModelPlan(job: BackgroundModelJob): BackgroundModelPlan {
  return { models: [...backgroundModels[job].models], revision: '' };
}

// Never treat throttling, authentication, an unsupported option or a generic 404 as retirement.
export function modelUnavailable(error: unknown, model: string): boolean {
  const err = error as { code?: unknown; message?: unknown; status?: number; name?: string };
  if (
    !err ||
    err.name === 'AbortError' ||
    [401, 403, 408, 429].includes(err.status ?? 0) ||
    (err.status ?? 0) >= 500
  )
    return false;
  const message = String(err.message ?? (typeof error === 'string' ? error : ''));
  if (
    /\b(?:quota|capacity|rate.limit|temporarily|unauthorized|invalid.api.key|timed? out|aborted|cancelled)\b/i.test(
      message
    )
  )
    return false;
  if (
    /\b(?:model_not_found|model_not_supported|unsupported_model|model_retired|model_deprecated|model_decommissioned)\b/i.test(
      String(err.code ?? '') + ' ' + message
    )
  )
    return true;
  return /\b(?:the |selected |requested )?model (?:is (?:not (?:supported|available|found)|no longer (?:available|supported)|retired)|has been (?:retired|deprecated|removed)|does not exist)\b/i.test(
    message
      .replaceAll(model, '')
      .replace(/["'$\x60]/g, '')
      .replace(/\s+/g, ' ')
  );
}
