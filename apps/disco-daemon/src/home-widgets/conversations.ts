import {
  and,
  asc,
  eq,
  gt,
  gte,
  isNull,
  jsonExtract,
  lte,
  messages,
  or,
  select,
  sessions,
  sql,
  type TenantScopedDatabase,
  tasks,
} from '@disco/core/db';
import type { HomeConversationSource, KnowledgeOwner, Message } from '@disco/core/types';
import { WidgetError } from './schema.js';

const metrics = {
  characters: '字',
  messages: '条',
  sessions: '个',
} as const;
const dayMs = 86400000;
export function textBlocks(content: Message['content']) {
  return typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.flatMap((block) =>
          block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
        )
      : [];
}
function countCharacters(content: Message['content']) {
  let n = 0;
  for (const text of textBlocks(content)) for (const ch of text) if (!/\s/u.test(ch)) n++;
  return n;
}
type Day = { characters: number; messages: number; sessions: Set<string> };
function series(timeZone: string, length: number, now: number) {
  const calendar = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const today = Date.parse(`${calendar.format(now)}T00:00:00Z`);
  const days = new Map<string, Day>();
  for (let i = length - 1; i >= 0; i--) {
    const key = new Date(today - i * dayMs).toISOString().slice(0, 10);
    days.set(key, { characters: 0, messages: 0, sessions: new Set() });
  }
  return { calendar, days };
}

export function ownedDialogue(tx: TenantScopedDatabase, owner: KnowledgeOwner) {
  return and(
    'tenant_id' in sessions ? eq(sessions.tenant_id, owner.tenantId) : undefined,
    'tenant_id' in messages ? eq(messages.tenant_id, owner.tenantId) : undefined,
    eq(sessions.created_by, owner.userId),

    or(
      isNull(messages.task_id),
      and(
        eq(tasks.created_by, owner.userId),
        // Initial user rows can lack the metadata of their originating task.
        sql`coalesce(cast(${jsonExtract(tx, tasks.data, 'metadata.system_authored')} as text),'') not in ('true','1')`,
        sql`coalesce(cast(${jsonExtract(tx, tasks.data, 'metadata.is_disco_callback')} as text),'') not in ('true','1')`,
        isNull(jsonExtract(tx, tasks.data, 'metadata.widget_id'))
      )
    )
  );
}

// One paginated scan per dashboard. Only aggregates leave this function. The
// source has no account/session selectors, even when supplied by generated code.
export async function conversationStats(
  tx: TenantScopedDatabase,
  owner: KnowledgeOwner,
  sources: HomeConversationSource[],
  now = Date.now()
) {
  const longest = Math.max(...sources.map((s) => s.days));
  const calendars = new Map(
    [...new Set(sources.map((s) => s.timezone))].map((tz) => [tz, series(tz, longest, now)])
  );
  const start = new Date(now - (longest + 1) * dayMs);
  let cursor: string | undefined;
  const pageSize = 128;
  while (true) {
    const page = await select(tx, {
      id: messages.message_id,
      session: messages.session_id,
      at: messages.timestamp,
      data: messages.data,
    })
      .from(messages)
      .innerJoin(sessions, eq(sessions.session_id, messages.session_id))
      .leftJoin(
        tasks,
        and(
          eq(tasks.task_id, messages.task_id),
          eq(tasks.session_id, sessions.session_id),
          'tenant_id' in tasks ? eq(tasks.tenant_id, owner.tenantId) : undefined
        )
      )
      .where(
        and(
          ownedDialogue(tx, owner),
          eq(sessions.archived, false),
          isNull(jsonExtract(tx, sessions.data, 'custom_context.homeWidgetId')),
          eq(sessions.is_scheduled, false),
          eq(messages.role, 'user'),
          eq(messages.type, 'user'),
          isNull(messages.parent_tool_use_id),
          gte(messages.timestamp, start),
          lte(messages.timestamp, new Date(now)),
          cursor ? gt(messages.message_id, cursor) : undefined
        )
      )
      .orderBy(asc(messages.message_id))
      .limit(pageSize)
      .all();
    for (const row of page) {
      const meta = row.data?.metadata;
      if (meta?.is_meta || meta?.system_authored || meta?.widget_id || meta?.widget) continue;
      const count = countCharacters(row.data?.content);
      if (!count) continue;
      for (const { calendar, days } of calendars.values()) {
        const day = days.get(calendar.format(row.at));
        if (!day) continue;
        day.characters += count;
        day.messages++;
        day.sessions.add(row.session);
      }
    }
    if (page.length < pageSize) break;
    cursor = page[page.length - 1].id;
  }
  return ({ timezone, metric, days }: HomeConversationSource) => {
    const calendar = calendars.get(timezone);
    if (!calendar) throw new WidgetError('未找到会话时区');
    const unique = new Set<string>();
    const points = [...calendar.days].slice(-days).map(([date, day]) => {
      if (metric === 'sessions') for (const session of day.sessions) unique.add(session);
      return {
        label: date.slice(5).replace('-', '/'),
        value: metric === 'sessions' ? day.sessions.size : day[metric],
      };
    });
    const total = metric === 'sessions' ? unique.size : points.reduce((n, p) => n + p.value, 0);
    return { points, total, unit: metrics[metric] };
  };
}
