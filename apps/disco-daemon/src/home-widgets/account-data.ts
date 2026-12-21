import { createHash } from 'node:crypto';
import {
  agents,
  and,
  asc,
  DialogueVersions,
  desc,
  dialogueFields,
  eq,
  gt,
  gte,
  isNull,
  jsonExtract,
  lt,
  lte,
  messages,
  or,
  runWithTenantDatabaseScope,
  schedules,
  select,
  sessions,
  sessionVersions,
  sql,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
  tasks,
  taskUsageLedger,
  UploadRepository,
  uploads,
} from '@disco/core/db';
import {
  type HomeAccountSource,
  isUploadRef,
  type KnowledgeOwner,
  type TenantID,
  type UploadRef,
} from '@disco/core/types';
import type { KnowledgeLibrary } from '../knowledge/library.js';
import { getUploadStagingStore } from '../utils/upload-staging.js';
import { ownedDialogue, textBlocks } from './conversations.js';
import type { WidgetFiles } from './files.js';
import { checkSize, digest, segment, WidgetError } from './schema.js';

export type LibraryReader = Pick<KnowledgeLibrary, 'findEntries' | 'get'>;
type Item = Record<string, unknown>;
type Selection = { rows: Item[]; partial?: boolean; value?: unknown };
const limit = 500;
const maxBytes = 224 * 1024;
const day = 86400000;
function contains(value: ReturnType<typeof jsonExtract>, terms: string[]) {
  return or(
    ...terms.map(
      (term) =>
        sql`lower(cast(${value} as text)) like ${'%' + term.toLowerCase().replace(/[!%_]/gu, '!$&') + '%'} escape '!'`
    )
  );
}
function collect(items: Item[], partial = false): Selection {
  const rows: Item[] = [];
  let bytes = 0;
  for (const r of items) {
    bytes += Buffer.byteLength(JSON.stringify(r)) + 1;
    if (rows.length >= limit || bytes > maxBytes) return { rows, partial: true };
    rows.push(r);
  }
  return { rows, partial };
}
// Scrub common credentials before any excerpt is sent to either the renderer or the model.
export function redact(text: string) {
  return text
    .replace(
      /(?:\bBearer\s+|(?:sk-|gh[pousr]_|xox[baprs]-|eyJ)(?=[a-z0-9_.-]{8}))[a-z0-9_+/=.-]+/giu,
      '[已隐藏]'
    )
    .replace(
      /((?:password|access[_-]?token|refresh[_-]?token|secret|authorization|api[_-]?key|密码|密钥|令牌)["']?\s*[:=：]\s*["']?)[^"'，\s,;}]+/giu,
      '$1[已隐藏]'
    )
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gu,
      '[已隐藏]'
    );
}
function fields(text: string) {
  if (/\.json$/iu.test(text)) return 'json';
  if (/\.jsonl$/iu.test(text)) return 'jsonl';
  return 'text';
}
function document(name: string, text: string): Selection {
  if (Buffer.byteLength(text) > maxBytes)
    throw new WidgetError('文件太大，请缩小范围或选择较小的文件');
  const safe = redact(text);
  let value: unknown = safe;
  try {
    if (fields(name) === 'json') value = JSON.parse(safe);
    if (fields(name) === 'jsonl')
      value = safe
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((x) => JSON.parse(x));
  } catch {
    /* Malformed JSON is still readable text. */
  }
  return { rows: [{ name }], value };
}
// The studio should only advertise a text target that the reader can open.
// Keep the underlying rows intact for existing dashboards and scheduled jobs.
function canReadUploadText(name: string, bytes: number) {
  return (
    /\.(?:csv|tsv|jsonl?|md|txt|markdown|gpx)$/iu.test(name) && bytes >= 0 && bytes <= maxBytes
  );
}

async function userUpload(db: TenantScopeAwareDatabase, owner: KnowledgeOwner, ref: string) {
  if (!isUploadRef(ref)) throw new WidgetError('请从本人上传的文件里选择', 403);
  const item = await runWithTenantDatabaseScope(db, owner.tenantId, async (tx) => {
    const info = await new UploadRepository(tx).findOwned(
      owner.tenantId as TenantID,
      ref as UploadRef
    );
    if (
      !info ||
      info.createdBy !== owner.userId ||
      info.tenantId !== owner.tenantId ||
      info.ref !== ref ||
      info.status !== 'active' ||
      info.provenance !== 'browser' ||
      (info.expiresAt !== null && !(Date.parse(info.expiresAt) > Date.now()))
    )
      return;
    const link = await select(tx, { id: sessions.session_id })
      .from(sessions)
      .where(
        and(
          'tenant_id' in sessions ? eq(sessions.tenant_id, owner.tenantId) : undefined,
          eq(sessions.created_by, owner.userId),
          eq(sessions.session_id, info.sessionId)
        )
      )
      .one();
    return link ? info : undefined;
  });
  if (!item) throw new WidgetError('找不到本人上传的文件', 404);
  if (!canReadUploadText(item.originalName, Number(item.size)))
    throw new WidgetError(
      '这里只能读取 224 KiB 以内的文本。图片等文件请通过原会话附件或工作目录查看。'
    );
  const stream = await getUploadStagingStore().read({
    tenantId: item.tenantId,
    createdBy: item.createdBy,
    agentId: item.agentId,
    sessionId: item.sessionId,
    ref: item.ref,
  });
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maxBytes) throw new WidgetError('文件过大');
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  if (
    length !== Number(item.size) ||
    (item.checksum &&
      createHash('sha256').update(bytes).digest('hex') !== item.checksum.toLowerCase())
  )
    throw new WidgetError('文件发生变化，请重新选择');
  return document(item.originalName, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export type ChatSource = Extract<HomeAccountSource, { from: 'chats' }>;
export type ChatPosition = { at: number; ids: string[] };
export function checkChatScope(query?: HomeAccountSource) {
  if (query?.from === 'chats' && query.terms?.length)
    throw new WidgetError('聊天扫描不支持关键词预筛，请移除 terms。会读取约定范围内的全部发言。');
}

export function chatWindow(q: ChatSource, now: number) {
  const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: q.timezone });
  const today = calendar.format(now);
  const since = q.days
    ? new Date(Date.parse(today + 'T00:00:00Z') - (q.days - 1) * day).toISOString().slice(0, 10)
    : '';
  return { today, since, calendar };
}

function chatSessions(tx: TenantScopedDatabase, q: ChatSource) {
  return and(
    eq(sessions.is_scheduled, false),
    isNull(jsonExtract(tx, sessions.data, 'custom_context.homeWidgetId')),
    q.archived !== undefined ? eq(sessions.archived, q.archived) : undefined,
    contains(jsonExtract(tx, sessions.data, 'title'), q.title ? [q.title] : [])
  );
}

// Only a digest crosses into saved progress. Check visibility even when no
// message changed (e.g. a session moved out of the selected archive).
export async function chatStamp(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  now: number
) {
  checkChatScope(q);
  const revisions = await runWithTenantDatabaseScope(db, owner.tenantId, (tx) =>
    sessionVersions(tx, owner, { filter: chatSessions(tx, q), now })
  );
  return revisions && digest([owner.tenantId, owner.userId, q, revisions]);
}

function chatFilters(
  tx: TenantScopedDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  start: Date | undefined,
  now: number
) {
  return and(
    ownedDialogue(tx, owner),
    chatSessions(tx, q),
    isNull(messages.parent_tool_use_id),
    or(
      and(eq(messages.role, 'user'), eq(messages.type, 'user')),
      and(eq(messages.role, 'assistant'), eq(messages.type, 'assistant'))
    ),
    q.role ? eq(messages.role, q.role) : undefined,
    start ? gte(messages.timestamp, start) : undefined,
    lte(messages.timestamp, new Date(now)),
    lte(messages.created_at, new Date(now))
  );
}

function rangeStart(since: string, calendar: Intl.DateTimeFormat) {
  // Resolve midnight in the user's calendar, including DST transitions.
  let start: Date | undefined;
  if (since) {
    let low = Date.parse(since + 'T00:00:00Z') - day;
    let high = low + 2 * day;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (calendar.format(mid) < since) low = mid + 1;
      else high = mid;
    }
    start = new Date(low);
  }
  return start;
}

// Compare the already-consumed prefix and the entire eligible snapshot in one
// metadata pass. A concurrent late commit cannot be lost behind a time cursor.
// Rolling ranges keep one digest per day, so ordinary expiry needs no replay.
export async function chatVersions(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  now: number,
  after?: ChatPosition
) {
  checkChatScope(q);
  const { since, calendar } = chatWindow(q, now);
  const start = rangeStart(since, calendar);
  const { tenantId } = owner;
  const all = new DialogueVersions();
  const prefix = new DialogueVersions();
  const boundary = new Set(after?.ids);
  let cursor = '';
  for (;;) {
    const page = await runWithTenantDatabaseScope(db, tenantId, async (tx) =>
      select(tx, {
        ...dialogueFields,
        created: messages.created_at,
        at: messages.timestamp,
      })
        .from(messages)
        .innerJoin(sessions, eq(sessions.session_id, messages.session_id))
        .leftJoin(
          tasks,
          and(
            eq(tasks.task_id, messages.task_id),
            eq(tasks.session_id, messages.session_id),
            'tenant_id' in tasks ? eq(tasks.tenant_id, tenantId) : undefined
          )
        )
        .where(
          and(
            chatFilters(tx, owner, q, start, now),
            cursor ? gt(messages.message_id, cursor) : undefined
          )
        )
        .orderBy(asc(messages.message_id))
        .limit(1024)
        .all()
    );
    for (const row of page) {
      cursor = row.id;
      const group = since ? calendar.format(row.at) : 'all';
      all.add(group, row);
      const time = row.created.getTime();
      if (after && (time < after.at || (time === after.at && boundary.has(row.id))))
        prefix.add(group, row);
    }
    if (page.length < 1024) break;
  }
  return { all: all.finish(), prefix: prefix.finish() };
}

// Before a plan is accepted, budget with database aggregates only. No chat
// text or examples leave storage. The size includes serialized block overhead.
export async function chatBudget(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  now: number
) {
  checkChatScope(q);
  const { today, since, calendar } = chatWindow(q, now);
  const start = rangeStart(since, calendar);
  const { tenantId } = owner;
  const stat = await runWithTenantDatabaseScope(db, tenantId, async (tx) => {
    const body = jsonExtract(tx, messages.data, 'content');
    const bytes =
      'tenant_id' in messages ? sql`octet_length(${body})` : sql`length(cast(${body} as blob))`;
    return select(tx, {
      count: sql<number>`count(*)`.mapWith(Number),
      bytes: sql<number>`coalesce(sum(${bytes}), 0)`.mapWith(Number),
    })
      .from(messages)
      .innerJoin(sessions, eq(sessions.session_id, messages.session_id))
      .leftJoin(
        tasks,
        and(
          eq(tasks.task_id, messages.task_id),
          eq(tasks.session_id, messages.session_id),
          'tenant_id' in tasks ? eq(tasks.tenant_id, tenantId) : undefined
        )
      )
      .where(
        and(
          chatFilters(tx, owner, q, start, now),
          isNull(jsonExtract(tx, messages.data, 'metadata.widget')),
          isNull(jsonExtract(tx, messages.data, 'metadata.widget_id')),
          sql`coalesce(cast(${jsonExtract(tx, messages.data, 'metadata.is_meta')} as text),'') not in ('true','1')`,
          sql`coalesce(cast(${jsonExtract(tx, messages.data, 'metadata.system_authored')} as text),'') not in ('true','1')`
        )
      )
      .one();
  });
  return {
    sample: {
      today,
      count: stat?.count ?? 0,
      partial: false,
      sampled: false,
      excerpt: '',
      estimateOnly: true,
    },
    bytes: stat?.bytes ?? 0,
  };
}

// Keyset pages are a transport detail, not a limit on matching records. Use
// ingestion time for progress, message time for the user's calendar. Imported
// messages can be dated long before the most recent conversation.
export async function* chatPages(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  now: number,
  after?: ChatPosition
) {
  checkChatScope(q);
  const { calendar, since } = chatWindow(q, now);
  const pageSize = 128;
  const start = rangeStart(since, calendar);
  const { tenantId } = owner;
  let position = after && { at: after.at, ids: [...after.ids] };
  let cursor: { at: Date; id: string } | undefined;
  // Multiple additions may have the same millisecond and non-monotonic IDs.
  // Exclude only the IDs already processed at that boundary.
  const lower =
    after &&
    (after.ids.length
      ? or(
          gt(messages.created_at, new Date(after.at)),
          and(
            eq(messages.created_at, new Date(after.at)),
            'tenant_id' in messages
              ? sql`${messages.message_id} not in (select jsonb_array_elements_text(${JSON.stringify(after.ids)}::jsonb))`
              : sql`${messages.message_id} not in (select value from json_each(${JSON.stringify(after.ids)}))`
          )
        )
      : gte(messages.created_at, new Date(after.at)));
  for (;;) {
    const next =
      cursor &&
      or(
        gt(messages.created_at, cursor.at),
        and(eq(messages.created_at, cursor.at), gt(messages.message_id, cursor.id))
      );
    const page = await runWithTenantDatabaseScope(db, tenantId, async (tx) => {
      const title = jsonExtract(tx, sessions.data, 'title');
      return select(tx, {
        id: messages.message_id,
        created: messages.created_at,
        at: messages.timestamp,
        role: messages.role,
        title,
        archived: sessions.archived,
        data: messages.data,
      })
        .from(messages)
        .innerJoin(sessions, eq(sessions.session_id, messages.session_id))
        .leftJoin(
          tasks,
          and(
            eq(tasks.task_id, messages.task_id),
            eq(tasks.session_id, messages.session_id),
            'tenant_id' in tasks ? eq(tasks.tenant_id, tenantId) : undefined
          )
        )
        .where(and(chatFilters(tx, owner, q, start, now), lower, next))
        .orderBy(asc(messages.created_at), asc(messages.message_id))
        .limit(pageSize)
        .all();
    });
    const rows = [];
    for (const row of page) {
      cursor = { at: row.created, id: row.id };
      const at = row.created.getTime();
      if (!position || position.at !== at) position = { at, ids: [] };
      position.ids.push(row.id);
      const meta = row.data?.metadata;
      const date = calendar.format(row.at);
      if (meta?.is_meta || meta?.system_authored || meta?.widget || meta?.widget_id || date < since)
        continue;
      const text = redact(textBlocks(row.data?.content).join('\n').trim());
      if (text)
        rows.push({
          id: row.id,
          date,
          at: row.at,
          title: row.title,
          archived: row.archived,
          role: row.role,
          text,
        });
    }
    yield { rows, position };
    if (page.length < pageSize) break;
  }
}

async function databaseRows(
  tx: TenantScopedDatabase,
  owner: KnowledgeOwner,
  q: HomeAccountSource,
  now: number,
  calendar: Intl.DateTimeFormat
): Promise<Selection> {
  const terms = q.terms ?? [];
  const { tenantId, userId } = owner;
  const title = q.title ? [q.title] : [];
  const at = new Date(now);
  const today = calendar.format(now);
  const first = q.days
    ? new Date(Date.parse(today + 'T00:00:00Z') - (q.days - 1) * day).toISOString().slice(0, 10)
    : '';
  const start = new Date(now - ((q.days ?? 0) + 1) * day);
  const dayOf = (date: Date) => calendar.format(date);
  const dated = (rows: { at: Date }[]) =>
    collect(
      rows.filter((r) => dayOf(r.at) >= first).map((r) => ({ ...r, date: dayOf(r.at) })),
      rows.length > limit
    );
  const byName = (name: ReturnType<typeof jsonExtract>) =>
    and(contains(name, terms), contains(name, title));
  const sessionTitle = jsonExtract(tx, sessions.data, 'title');
  switch (q.from) {
    case 'sessions':
      return dated(
        await select(tx, {
          title: sessionTitle,
          at: sql<Date>`coalesce(${sessions.updated_at}, ${sessions.created_at})`.mapWith(
            sessions.created_at
          ),
          archived: sessions.archived,
          status: sessions.status,
          scheduled: sessions.is_scheduled,
          created: sessions.created_at,
        })
          .from(sessions)
          .where(
            and(
              'tenant_id' in sessions ? eq(sessions.tenant_id, tenantId) : undefined,
              eq(sessions.created_by, userId),
              byName(sessionTitle)
            )
          )
          .orderBy(desc(sql`coalesce(${sessions.updated_at}, ${sessions.created_at})`))
          .limit(limit + 1)
          .all()
      );
    case 'agents':
      return dated(
        await select(tx, {
          name: agents.display_name,
          archived: agents.archived,
          at: agents.updated_at,
          state: agents.state,
          created: agents.created_at,
        })
          .from(agents)
          .where(
            and(
              'tenant_id' in agents ? eq(agents.tenant_id, tenantId) : undefined,
              eq(agents.created_by, userId),
              byName(sql`${agents.display_name}`)
            )
          )
          .orderBy(desc(agents.updated_at))
          .limit(limit + 1)
          .all()
      );
    case 'schedules':
      return dated(
        await select(tx, {
          name: schedules.name,
          cron: schedules.cron_expression,
          enabled: schedules.enabled,
          at: schedules.updated_at,
          next: schedules.next_run_at,
          last: schedules.last_run_at,
        })
          .from(schedules)
          .where(
            and(
              'tenant_id' in schedules ? eq(schedules.tenant_id, tenantId) : undefined,
              eq(schedules.created_by, userId),
              byName(sql`${schedules.name}`)
            )
          )
          .orderBy(desc(schedules.updated_at))
          .limit(limit + 1)
          .all()
      );
    case 'usage': {
      // Do not expose task IDs, prompts, model credentials or other users' costs.
      const ledger = taskUsageLedger;
      const totals = new Map<
        string,
        {
          date: string;
          model: string;
          tokens: number;
          input: number;
          output: number;
          costUsd: number;
        }
      >();
      // Page by stable keys. A limit on source tasks silently biases the oldest day.
      let cursor: { at: Date; id: string } | undefined;
      const pageSize = 1000;
      for (;;) {
        const list = await select(tx, {
          id: ledger.task_id,
          at: ledger.task_created_at,
          model: ledger.model,
          tokens: ledger.total_tokens,
          input: ledger.input_tokens,
          output: ledger.output_tokens,
          costUsd: ledger.cost_usd,
        })
          .from(ledger)
          .where(
            and(
              'tenant_id' in ledger ? eq(ledger.tenant_id, tenantId) : undefined,
              eq(ledger.user_id, userId),
              q.days ? gte(ledger.task_created_at, start) : undefined,
              lte(ledger.task_created_at, at),
              byName(sql`${ledger.model}`),
              cursor
                ? or(
                    lt(ledger.task_created_at, cursor.at),
                    and(eq(ledger.task_created_at, cursor.at), lt(ledger.task_id, cursor.id))
                  )
                : undefined
            )
          )
          .orderBy(desc(ledger.task_created_at), desc(ledger.task_id))
          .limit(pageSize)
          .all();
        for (const r of list) {
          const date = dayOf(r.at);
          if (date < first) continue;
          const key = date + ' ' + r.model;
          const row = totals.get(key) ?? {
            date,
            model: r.model ?? '',
            tokens: 0,
            input: 0,
            output: 0,
            costUsd: 0,
          };
          for (const k of ['tokens', 'input', 'output', 'costUsd'] as const)
            row[k] += Number(r[k] ?? 0);
          totals.set(key, row);
        }
        if (list.length < pageSize) break;
        const last = list[list.length - 1];
        cursor = { at: last.at, id: last.id };
      }
      return collect([...totals.values()]);
    }
    case 'uploads':
      return dated(
        await select(tx, {
          name: uploads.original_name,
          target: uploads.upload_ref,
          at: uploads.created_at,
          bytes: uploads.size_bytes,
        })
          .from(uploads)
          .innerJoin(sessions, eq(sessions.session_id, uploads.session_id))
          .where(
            and(
              'tenant_id' in uploads ? eq(uploads.tenant_id, tenantId) : undefined,
              'tenant_id' in sessions ? eq(sessions.tenant_id, tenantId) : undefined,
              eq(sessions.created_by, userId),
              eq(uploads.created_by, userId),
              eq(uploads.status, 'active'),
              eq(uploads.provenance, 'browser'),
              or(isNull(uploads.expires_at), gt(uploads.expires_at, at)),
              byName(sql`${uploads.original_name}`)
            )
          )
          .orderBy(desc(uploads.created_at))
          .limit(limit + 1)
          .all()
      );
    default:
      throw new WidgetError('数据源不支持');
  }
}

export async function accountData(
  db: TenantScopeAwareDatabase,
  files: WidgetFiles,
  owner: KnowledgeOwner,
  q: HomeAccountSource,
  library: LibraryReader | undefined,
  now = Date.now()
) {
  const calendar = new Intl.DateTimeFormat('sv-SE', {
    timeZone: q.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const matches = (name: string) =>
    (!q.title || name.toLowerCase().includes(q.title.toLowerCase())) &&
    (!q.terms?.length || q.terms.some((t) => name.toLowerCase().includes(t.toLowerCase())));
  const lookup = async (): Promise<Selection> => {
    switch (q.from) {
      case 'chats': {
        const rows: Item[] = [];
        // Legacy synchronous render scripts need a single VM input. Never
        // run such a script against a silently truncated set of rows.
        let bytes = 0;
        for await (const page of chatPages(db, owner, q, now)) {
          bytes += Buffer.byteLength(JSON.stringify(page.rows));
          if (bytes > 639 * 1024)
            throw new WidgetError('即时显示无法容纳全部聊天。请改用控件计划分批完整统计。');
          rows.push(...page.rows);
        }
        return { rows: rows.sort((a, b) => Number(b.at) - Number(a.at)) };
      }
      case 'datasets': {
        const index = await files.index();
        const names = index?.datasets ?? [];
        if (!q.target) {
          const titles = new Map<string, string[]>();
          for (const ref of index?.cards ?? []) {
            const w = await files.card(ref);
            if (!w.source) titles.set(w.dataset, [...(titles.get(w.dataset) ?? []), ref.name]);
          }
          return collect(
            names
              .filter((n) => matches([n, ...(titles.get(n) ?? [])].join(' ')))
              .map((name) => ({ name, target: name, cards: titles.get(name) ?? [] }))
          );
        }
        if (!segment.safeParse(q.target).success || !names.includes(q.target))
          throw new WidgetError('个人数据不存在', 404);
        const value = await files.data(q.target);
        checkSize(value);
        return { rows: [{ name: q.target }], value };
      }
      case 'files': {
        const list = await files.documents(matches, q.target);
        if (q.target && list.text !== undefined) return document(q.target, list.text);
        return collect(
          list.matches.map((path) => ({ name: path.split('/').at(-1), target: path })),
          list.partial
        );
      }
      case 'knowledge': {
        if (!library) throw new WidgetError('暂时无法查询知识库', 503);
        if (q.target) {
          if (!/^kb_[a-f0-9]{64}$/u.test(q.target)) throw new WidgetError('词条编号无效');
          const detail = await library.get(owner, q.target, true);
          if (!detail || detail.entry.historical || detail.entry.needsReview)
            throw new WidgetError('找不到这份资料', 404);
          return document(detail.entry.title, detail.markdown);
        }
        const queries = q.terms?.length ? q.terms : [q.title];
        const entries = await library.findEntries(owner, queries, q.title, limit + 1);
        return collect(
          entries.map((e) => ({
            title: e.title,
            kind: e.kind,
            target: e.id,
            date: calendar.format(new Date(e.updatedAt)),
          }))
        );
      }
      case 'uploads':
        if (q.target) return userUpload(db, owner, q.target);
        break;
    }
    return runWithTenantDatabaseScope(db, owner.tenantId, (tx) =>
      databaseRows(tx, owner, q, now, calendar)
    );
  };
  const result = await lookup();
  return { today: calendar.format(now), partial: false, ...result };
}

// Read through the final page when budgeting a chat scan. The editor sees
// a small, explicitly labelled excerpt, independently of the processing path.
export async function inspectChats(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  q: ChatSource,
  now = Date.now()
) {
  const { today } = chatWindow(q, now);
  const recent: Item[] = [];
  let count = 0;
  let bytes = 0;
  for await (const { rows } of chatPages(db, owner, q, now)) {
    count += rows.length;
    for (const row of rows) bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    recent.push(...rows);
    if (recent.length > 30) recent.splice(0, recent.length - 30);
  }
  const sample = sampleData({ rows: recent.reverse(), partial: false, today }, q);
  return { sample: { ...sample, count, sampled: sample.sampled || count > recent.length }, bytes };
}

// Tool responses are a bounded sample, never a transcript dump or a credential store.
// Re-reading the full selection in the sandbox is independent of the model context size.
export function redactPayload(value: unknown) {
  return redact(
    JSON.stringify(value, (key, value) =>
      /^(?:reasoning|reasoning_content|thinking|chain_of_thought|transcript|raw_messages|authorization|password|bearer|secret|credentials?|access[_-]?token|refresh[_-]?token|token|api[_-]?key|密钥|密码)$/iu.test(
        key
      )
        ? '[已隐藏]'
        : value
    )
  );
}

// Preserve full records and make incomplete coverage explicit. Never put a raw
// transcript into the saved dataset or interpolate it into the job instructions.
export function analysisInput(data: Awaited<ReturnType<typeof accountData>>) {
  const rows: unknown[] = [];
  let partial = !!data.partial;
  const value = data.value === undefined ? undefined : JSON.parse(redactPayload(data.value));
  let remaining = 96 * 1024 - Buffer.byteLength(JSON.stringify(value ?? null));
  if (remaining < 0) throw new WidgetError('资料过大，请缩小范围或使用会话任务分段处理');
  for (const item of data.rows) {
    const row = redactPayload(item);
    remaining -= Buffer.byteLength(row) + 1;
    if (remaining < 0) {
      partial = true;
      break;
    }
    rows.push(JSON.parse(row));
  }
  return { today: data.today, partial, rows, value };
}

export function sampleData(
  data: Awaited<ReturnType<typeof accountData>>,
  source?: HomeAccountSource
) {
  const rows = data.rows.slice(0, 30).map((r) => {
    if (source?.from === 'uploads' && !source.target && typeof r.name === 'string') {
      const { target, ...metadata } = r;
      return canReadUploadText(r.name, Number(r.bytes))
        ? { ...metadata, target, canReadText: true }
        : { ...metadata, canReadText: false };
    }
    return typeof r.text === 'string' ? { ...r, text: r.text.slice(0, 750) } : r;
  });
  const sample = redactPayload({ rows, value: data.value });
  return {
    today: data.today,
    count: data.rows.length,
    partial: data.partial,
    excerpt: sample.slice(0, 4800),
    sampled:
      sample.length > 4800 ||
      data.rows.length > rows.length ||
      data.rows.some((r) => typeof r.text === 'string' && r.text.length > 750),
  };
}
