import {
  and,
  asc,
  desc,
  eq,
  gt,
  jsonExtract,
  messages,
  or,
  select,
  sessions,
  sql,
  type TenantScopedDatabase,
  tasks,
} from '@disco/core/db';
import type { QuestionsParams, TaskMetadata } from '@disco/core/types';
import {
  approvePlan,
  questionsSubmitSchema,
  widgetPlanSchema,
} from '../widgets/questions/index.js';

// Only an unqualified affirmative message approves a plan. Extra requests,
// negation, questions, quoted approvals and attachments stay in discussion.
const agreement =
  /^(?:ok(?:ay)?|yes|go ahead|looks good|lgtm|好[的啊呀吧]?|是的|行|同意|确认(?:方案)?|可以了?|没问题|没意见|就这样|👍[🏻🏼🏽🏾🏿]?)$/iu;
const start =
  /^(?:请|那就|并|直接)?(?:开始(?:做|开发|制作|实现)?|开发|开工|动手|做|就?按(?:这个方案|这个|这样|上面(?:的方案)?|方案)(?:开始)?(?:开发|做|来)?)吧?$/u;

export function acceptsPlan(text: string) {
  const reply = text
    .normalize('NFKC')
    .trim()
    .replace(/[。.!~,，\s]+$/gu, '');
  if (agreement.test(reply) || start.test(reply)) return true;
  // Match the entire message. In particular “OK，但改成…” is a revision.
  const parts = reply
    .replace(/^(好的?|确认|可以|没问题|ok)(?=并?开始)/iu, '$1,')
    .split(/[\s,，。!、]+/u);
  return parts.length > 1 && parts.every((part) => agreement.test(part) || start.test(part));
}

// A plan is a normal assistant message. Old releases used a system question
// card. Only these daemon-authored forms can gate a draft.
export async function latestWidgetPlan(tx: TenantScopedDatabase, sid: string) {
  const row = await select(tx, {
    id: messages.message_id,
    index: messages.index,
    data: messages.data,
  })
    .from(messages)
    .where(
      and(
        eq(messages.session_id, sid),
        or(
          and(
            eq(messages.role, 'assistant'),
            eq(messages.type, 'assistant'),
            sql`${jsonExtract(tx, messages.data, 'metadata.widget_plan')} is not null`
          ),
          and(
            eq(messages.role, 'system'),
            eq(messages.type, 'widget_request'),
            eq(jsonExtract(tx, messages.data, 'metadata.widget.widget_type'), 'questions'),
            sql`${jsonExtract(tx, messages.data, 'metadata.widget.params.widgetPlan')} is not null`
          )
        )
      )
    )
    .orderBy(desc(messages.index), desc(messages.message_id))
    .limit(1)
    .one();
  if (!row) return null;
  const card = row.data.metadata?.widget;
  const plan = widgetPlanSchema.parse(
    row.data.metadata?.widget_plan ?? (card?.params as QuestionsParams)?.widgetPlan
  );
  const base = { id: row.id, plan };
  // Preserve old approvals and the user's original revision requests.
  if (card?.widget_id === row.id && card.status === 'submitted') {
    const result = questionsSubmitSchema.safeParse(card.result_meta);
    const answer = result.success ? result.data.answers.widget_plan : undefined;
    const approved =
      answer?.selected.length === 1 && answer.selected[0] === approvePlan && !answer.text;
    return {
      ...base,
      status: approved ? 'confirmed' : 'changes',
      changes: approved ? undefined : answer?.text,
      submittedBy: card.submitted_by,
    };
  }
  // Match a normal prompt or delivered steering hint to the exact version the
  // owner saw. A queued earlier prompt, auto-resume or another tab's approval
  // cannot grant access. Resolve once per plan, even when the chat continues.
  const replies = await select(tx, {
    id: messages.message_id,
    data: messages.data,
    owner: tasks.created_by,
    task: tasks.data,
  })
    .from(messages)
    .innerJoin(
      tasks,
      and(eq(tasks.task_id, messages.task_id), eq(tasks.session_id, messages.session_id))
    )
    .innerJoin(
      sessions,
      and(eq(sessions.session_id, messages.session_id), eq(sessions.created_by, tasks.created_by))
    )
    .where(
      and(
        eq(messages.session_id, sid),
        gt(messages.index, row.index),
        eq(messages.type, 'user'),
        eq(messages.role, 'user'),
        eq(jsonExtract(tx, messages.data, 'metadata.source'), 'disco'),
        or(
          eq(jsonExtract(tx, tasks.data, 'metadata.widget_plan_id'), row.id),
          sql`${jsonExtract(tx, tasks.data, 'metadata.steering_hints')} is not null`
        )
      )
    )
    .orderBy(asc(messages.index), asc(messages.message_id))
    .all();
  for (const reply of replies) {
    const { content, metadata } = reply.data;
    const task: TaskMetadata | undefined = reply.task.metadata;
    if (
      typeof content !== 'string' ||
      !content.trim() ||
      metadata?.steering_failed ||
      metadata?.system_authored ||
      metadata?.is_disco_callback ||
      metadata?.widget_id ||
      !task ||
      task.is_disco_callback ||
      task?.system_authored ||
      task?.widget_id
    )
      continue;
    const matches = metadata?.is_steering_hint
      ? task?.steering_hints?.some(
          (hint) =>
            hint.widget_plan_id === row.id &&
            hint.created_by === reply.owner &&
            hint.message_id === reply.id &&
            hint.prompt === content
        )
      : task?.widget_plan_id === row.id &&
        task.source === 'disco' &&
        task.queued_by_user_id === reply.owner &&
        reply.task.full_prompt === content;
    if (!matches) continue;
    const approved = acceptsPlan(content);
    return {
      ...base,
      status: approved ? 'confirmed' : 'changes',
      submittedBy: reply.owner,
      changes: approved ? undefined : content,
    };
  }
  return {
    ...base,
    status: card?.status === 'dismissed' ? 'dismissed' : 'pending',
    changes: undefined,
    submittedBy: undefined,
  };
}
