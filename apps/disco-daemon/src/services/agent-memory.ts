import { memoryField, memoryHash, memoryProvenance, parseMemory } from '@disco/core/agent-runtime';
import { BadRequest } from '@disco/core/feathers';
import type {
  AgentCapabilityEntry,
  AgentCapabilityPatch,
  AgentMemoryUpsertInput,
  AgentMemoryView,
  MemoryChange,
  MemoryDecision,
  MemoryUse,
} from '@disco/core/types';
import {
  evidenceBatch,
  evidenceDelta,
  evidenceHash,
  orderedEvidence,
} from '../knowledge/evidence-plan.js';

export type Item = AgentCapabilityEntry & { memory: AgentMemoryView };
export type Change = {
  id: string;
  reason: string;
  at: string;
  edits: { id: string; before: string; after: string }[];
};
export interface Journal {
  profiles?: Record<
    string,
    { locked: boolean; proposal?: import('@disco/core/types').ProfileProposal; moves?: Change[] }
  >;
  pending: Change[];
  history: Change[];
  deleted: string[];
  dismissed: string[];
  writing?: Change[];
  profileWrite?: { id: string; before: string; after: string };
}

export function key(text: string) {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}
function comparable(text: string) {
  return text.trim().replace(/\r\n/gu, '\n');
}
// A matching substring alone could be inside a negation or an example.
function directStatement(prompt: string, quote: string | undefined) {
  if (!quote || /[?？]/u.test(quote)) return false;
  const start = prompt.indexOf(quote);
  if (start < 0) return false;
  const before = prompt.slice(0, start).trimEnd();
  const after = prompt.slice(start + quote.length).trimStart();
  return (
    (!before || /[。！？!]\s*$/u.test(before)) &&
    (!after || /[。！!]$/u.test(quote) || /^[。！!]/u.test(after))
  );
}
function title(value: string) {
  if (!value.trim() || /[\r\n]/u.test(value) || value.length > 120)
    throw new BadRequest('请填写简短的单行标题');
  return value.trim();
}
function date(value?: string | null) {
  if (!value) return;
  if (!Number.isFinite(Date.parse(value))) throw new BadRequest('请填写有效的截止时间');
  return new Date(value).toISOString();
}
export function formatRecord(options: {
  item?: Item;
  topic: string;
  body: string;
  scope: string;
  use: MemoryUse;
  source: AgentMemoryView['source'];
  confidence?: number;
  expiresAt?: string | null;
  locked?: boolean;
  brief?: string;
  successor?: string;
  session?: string | null;
  task?: string;
  operation: string;
  absorbed?: Item[];
  quote?: string;
}) {
  const { item, operation, source, task, session } = options;
  const current = item?.content ?? '';
  const oldUpdated = Date.parse(item?.updated_at ?? '');
  const now = new Date(
    Math.max(Date.now(), Number.isFinite(oldUpdated) ? oldUpdated + 1 : 0)
  ).toISOString();
  const topic = title(options.topic);
  const body = comparable(options.body);
  if (!body || body === '尚未记录。') throw new BadRequest('记忆正文不能为空');
  if (options.scope.length > 500 || /[\r\n]/u.test(options.scope))
    throw new BadRequest('请简要填写适用范围');
  const expiresAt = date(options.expiresAt);
  const confidence =
    options.confidence ??
    Number(memoryField(current, 'confidence') ?? (source === 'user-explicit' ? 1 : 0.75));
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    throw new BadRequest('confidence must be between 0 and 1');
  const previous = memoryProvenance(current);
  const provenance = [
    ...previous,
    ...evidenceDelta(
      previous,
      (options.absorbed ?? []).flatMap((entry) => memoryProvenance(entry.content)),
      evidenceHash
    ),
  ];
  provenance.push({
    source,
    confidence,
    session_id: session ?? null,
    task_id: task,
    operation,
    recorded_at: now,
    content_hash: memoryHash(body),
    quote: options.quote,
    from: options.absorbed?.map((x) => x.id),
  });
  const values = {
    version: 2,
    topic: JSON.stringify(topic),
    source,
    confidence,
    status: options.use,
    scope: JSON.stringify(options.scope.trim()),
    created_at: memoryField(current, 'created_at') ?? now,
    updated_at: now,
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    locked: Boolean(options.locked),
    ...(options.successor ? { successor: options.successor } : {}),
    ...(options.brief
      ? { brief: JSON.stringify(options.brief.trim()), brief_for: memoryHash(body) }
      : {}),
    provenance: JSON.stringify(provenance),
  };
  const text = [
    '---',
    ...Object.entries(values).map(([name, value]) => name + ': ' + value),
    '---',
    '# ' + topic,
    '',
    body,
    '',
  ].join('\n');
  if (Buffer.byteLength(text) > 512 * 1024) throw new BadRequest('记忆过长，请精简正文或拆分资料');
  return text;
}
export function change(reason: string, edits: Change['edits']): Change {
  if (!reason?.trim() || !edits.length) throw new BadRequest('请说明本次整理的依据');
  const id = evidenceHash(
    orderedEvidence(edits).map((x) => {
      const { topic, body, use, scope, brief, successor, expiresAt, locked } = parseMemory(
        x.after,
        ''
      );
      return [
        x.id,
        memoryHash(x.before),
        topic,
        body,
        use,
        scope,
        brief,
        successor,
        expiresAt,
        locked,
      ];
    })
  );
  return { id, reason: reason.trim(), at: new Date().toISOString(), edits };
}
export function memoryItems(entries: AgentCapabilityEntry[]): Item[] {
  return entries.filter((item): item is Item => item.kind === 'memory' && Boolean(item.memory));
}
export function checkEntries(change: Change, entries: Item[], undo = false) {
  for (const edit of change.edits) {
    const item = entries.find((i) => i.id === edit.id);
    if (
      !item ||
      item.content !== (undo ? edit.after : edit.before) ||
      !item.enabled ||
      item.memory.locked ||
      item.memory.expired
    )
      throw new BadRequest('相关记忆已经改变、锁定、停用或到期，请刷新后重新核对。');
  }
}
function publicChange(change: Change): MemoryChange {
  return {
    id: change.id,
    reason: change.reason,
    at: change.at,
    items: change.edits.map((edit) => {
      const before = parseMemory(edit.before, '');
      const after = parseMemory(edit.after, '');
      return {
        id: edit.id,
        name: before.topic,
        after: after.body,
        brief: after.brief,
        use: after.use,
        topic: after.topic,
        scope: after.scope,
      };
    }),
  };
}
export function decorate(entries: AgentCapabilityEntry[], log: Journal) {
  const items = memoryItems(entries);
  for (const [group, changes] of [
    ['proposal', log.pending],
    ['undo', [...log.history].reverse()],
  ] as const) {
    for (const c of changes) {
      const item = items.find((x) => x.id === c.edits[0]?.id);
      if (!item || item.memory[group]) continue;
      try {
        checkEntries(c, items, group === 'undo');
      } catch {
        continue;
      }
      item.memory[group] = publicChange(c);
      if (group === 'proposal')
        for (const edit of c.edits.slice(1)) {
          const original = items.find((x) => x.id === edit.id);
          if (original) original.memory.pendingWith = item.id;
        }
    }
  }
}
export function manual(
  item: Item,
  patch: AgentCapabilityPatch,
  log: Journal,
  items: Item[]
): Change | undefined {
  if (patch.revision && patch.revision !== item.memory.revision)
    throw new BadRequest('记忆已更新，请刷新后再编辑。');
  if (patch.action) {
    const undo = patch.action === 'undo';
    const list = undo ? log.history : log.pending;
    const selected = list.find((c) => c.id === patch.changeId && c.edits[0]?.id === item.id);
    if (!selected || !['accept', 'dismiss', 'undo'].includes(patch.action))
      throw new BadRequest('此项整理已失效，请刷新。');
    checkEntries(selected, items, undo);
    if (!undo) log.pending = log.pending.filter((c) => c !== selected);
    if (patch.action === 'dismiss') {
      log.dismissed.push(selected.id);
      return;
    }
    if (!undo) return selected;
    log.history = log.history.filter((c) => c !== selected);
    log.dismissed.push(selected.id);
    return change(
      '已撤销整理',
      selected.edits.map((x) => ({ id: x.id, before: x.after, after: x.before }))
    );
  }
  const m = item.memory;
  if (patch.use !== undefined && !['active', 'reference', 'archived'].includes(patch.use))
    throw new BadRequest('未知记忆用途');
  if (patch.locked !== undefined && typeof patch.locked !== 'boolean')
    throw new BadRequest('无效的锁定状态');
  if (m.successor && patch.use && patch.use !== 'archived')
    throw new BadRequest('这条记忆已合并，请在主条目中撤销合并。');
  const expiresAt = patch.expiresAt === undefined ? m.expiresAt : patch.expiresAt;
  if (patch.use && patch.use !== 'archived' && expiresAt && Date.parse(expiresAt) <= Date.now())
    throw new BadRequest('请先修改或清除已过期的截止时间');
  const body =
    patch.content === undefined
      ? m.body
      : patch.content.startsWith('---\n')
        ? parseMemory(patch.content, item.relative_path).body
        : patch.content
            .replace(/^# .+\r?\n/u, (heading) =>
              heading.trim() === '# ' + item.name ? '' : heading
            )
            .trim();
  const edited =
    body !== m.body ||
    (patch.scope !== undefined && patch.scope !== m.scope) ||
    (patch.topic !== undefined && patch.topic !== item.name);
  const after = formatRecord({
    item,
    topic: patch.topic ?? item.name,
    body,
    source: edited ? 'user-explicit' : m.source,
    confidence: edited ? 1 : undefined,
    scope: patch.scope ?? m.scope,
    use: patch.use ?? m.use,
    locked: patch.locked ?? (edited || m.locked),
    brief: edited ? undefined : m.brief,
    successor: m.successor,
    expiresAt,
    operation: 'manual',
  });
  return change('手动修改', [{ id: item.id, before: item.content, after }]);
}

// A role can be embedded in an older memory alongside a preference. Hold the
// two changes together until the owner decides, keeping the original in history.
export function planProfileMoves(
  items: Item[],
  from: import('@disco/core/types').ProfileSource[],
  reason: string
) {
  const changes: Change[] = [];
  const transfers = from.map(({ id, remaining, topic }) => {
    const item = items.find((x) => x.id === id);
    const m = item?.memory;
    if (
      !item ||
      !m ||
      !item.enabled ||
      m.locked ||
      m.expired ||
      m.expiresAt ||
      m.use !== 'active' ||
      m.source !== 'user-explicit' ||
      m.proposal ||
      m.pendingWith ||
      m.pendingProfile
    )
      throw new BadRequest('仅能从可编辑、用户明确且长期有效的常用记忆提取核心设定。');
    const body = remaining?.trim();
    if (remaining !== undefined && (!body || body === m.body))
      throw new BadRequest('请提供拆分后的独立记忆，整条转入时省略剩余正文。');
    const name = body && topic ? topic.trim() : item.name;
    const after = formatRecord({
      item,
      topic: name,
      body: body ?? m.body,
      scope: m.scope,
      use: body ? 'active' : 'archived',
      source: m.source,
      operation: 'profile',
    });
    changes.push(change(reason, [{ id, before: item.content, after }]));
    return { id, name: item.name, remaining: body, topic: name };
  });
  return { changes, transfers };
}

export function planDecisions(
  items: Item[],
  decisions: MemoryDecision[],
  task: { id: string; session: string; prompt: string }
) {
  const consume = evidenceBatch(items, (x) => ({
    scope: x.agent_id,
    historical: x.memory.use === 'archived' || x.memory.expired,
    locked: x.memory.locked || !x.enabled,
    pending: Boolean(x.memory.proposal || x.memory.pendingWith || x.memory.pendingProfile),
  }));
  function take(id: string) {
    const item = consume(id, items[0]?.agent_id);
    if (!item)
      throw new BadRequest('只能整理本次核对过、未锁定且没有待确认更改的有效记忆，不可重复选择。');
    return item;
  }
  const pending: Change[] = [];
  const applied: Change[] = [];
  for (const d of decisions) {
    const primary = take(d.id);
    const m = primary.memory;
    const other = (d.absorb ?? []).map(take);
    if (
      !['merge', 'revise', 'archive', 'withdraw', 'reference'].includes(d.action) ||
      (d.action === 'merge' && !other.length) ||
      (other.length && d.action !== 'merge' && d.action !== 'reference')
    )
      throw new BadRequest('请检查整理类型及归并对象');
    const quote = d.quote?.trim();
    if (quote && !task.prompt.includes(quote)) throw new BadRequest('当前用户消息未包含所引原文。');
    const withdrawal = d.action === 'withdraw';
    if (withdrawal && !quote) throw new BadRequest('撤回须提供本轮用户原话。');
    if (other.some((x) => x.memory.body !== m.body) && !d.content?.trim())
      throw new BadRequest('不同正文归并时，请提供保留条件和例外的完整新正文。');
    if (
      other.some(
        (x) =>
          x.memory.expiresAt !== m.expiresAt || (d.action !== 'reference' && x.memory.use !== m.use)
      )
    )
      throw new BadRequest('用途或有效期不同的记忆需要分开保留。');
    const use =
      d.action === 'archive' || withdrawal
        ? 'archived'
        : d.action === 'reference'
          ? 'reference'
          : m.use;
    const body = comparable(d.content ?? m.body);
    const topic = d.topic?.trim() ?? primary.name;
    const scope = d.scope?.trim() ?? m.scope;
    if (
      !other.length &&
      topic === primary.name &&
      body === m.body &&
      use === m.use &&
      scope === m.scope &&
      (!d.brief || d.brief === m.brief)
    )
      continue;
    const exact =
      d.action === 'merge' &&
      other.every(
        (x) =>
          x.memory.body === m.body &&
          x.memory.source === m.source &&
          x.memory.scope === m.scope &&
          x.memory.brief === m.brief &&
          (Boolean(m.scope) || key(x.name) === key(primary.name))
      );
    const same = scope === m.scope && topic === primary.name;
    const explicit = Boolean(
      quote &&
        directStatement(task.prompt, quote) &&
        (quote.includes(primary.name) || quote.includes(m.body)) &&
        (!m.scope || quote.includes(m.scope))
    );
    // Only an unambiguous, whole command can take a rule out of service.
    // Quoting part of a sentence could invert the meaning of a correction.
    const subject = (quote ?? '').replace(/[。！!]$/u, '');
    const target = subject.replace(
      /^(?:请|帮我|现在|请帮我)?(?:撤回|取消|废止|忘掉|不再使用|停用)/u,
      ''
    );
    const clearWithdrawal =
      withdrawal &&
      explicit &&
      body === m.body &&
      target !== subject &&
      (target === primary.name || target === primary.name + '规则' || target === m.body);
    const shorten =
      d.action === 'revise' &&
      m.source === 'agent-inference' &&
      !quote &&
      body === m.body &&
      Boolean(d.brief && directStatement(m.body, d.brief));
    const safe =
      !d.sensitive &&
      same &&
      (shorten || (!d.brief && ((exact && body === m.body) || clearWithdrawal)));
    const base = { task: task.id, session: task.session, operation: d.action, quote };
    const after = formatRecord({
      ...base,
      item: primary,
      topic,
      scope,
      use,
      body,
      source: explicit
        ? 'user-explicit'
        : other.some((x) => x.memory.source !== m.source)
          ? 'unknown'
          : m.source,
      expiresAt: m.expiresAt,
      absorbed: other,
      brief: d.brief ?? (body === m.body && same ? m.brief : undefined),
    });
    const edits = [
      { id: primary.id, before: primary.content, after },
      ...other.map((x) => ({
        id: x.id,
        before: x.content,
        after: formatRecord({
          ...base,
          item: x,
          topic: x.name,
          scope: x.memory.scope,
          body: x.memory.body,
          source: x.memory.source,
          use: 'archived',
          expiresAt: x.memory.expiresAt,
          successor: primary.id,
        }),
      })),
    ];
    (safe ? applied : pending).push(change(d.reason, edits));
  }
  return { pending, applied };
}

export function planWrite(
  items: Item[],
  input: AgentMemoryUpsertInput,
  log: Journal,
  automated: boolean,
  prompt: string
) {
  const topic = title(input.topic);
  const scope = input.scope?.trim();
  const incoming = comparable(input.content);
  const source = input.source ?? (automated ? 'agent-inference' : 'user-explicit');
  if (
    !incoming ||
    !['agent-inference', 'user-explicit'].includes(source) ||
    (input.use && !['active', 'reference'].includes(input.use))
  )
    throw new BadRequest('请核实记忆内容、来源和用途');
  const quote = input.quote?.trim();
  if (automated && ((source === 'user-explicit' && !quote) || (quote && !prompt.includes(quote))))
    throw new BadRequest('请引用本轮用户消息中的明确要求。');
  const named = items.filter((x) => key(x.name) === key(topic));
  const exact = named.filter((x) => scope === undefined || key(x.memory.scope) === key(scope));
  const selected = input.target_id ? items.find((x) => x.id === input.target_id) : exact[0];
  if ((input.target_id && !selected) || (!input.target_id && exact.length > 1))
    throw new BadRequest('请重新核对记忆编号和适用范围');
  if (input.expected_updated_at !== undefined && input.expected_updated_at !== selected?.updated_at)
    throw new BadRequest('Memory changed since it was inspected; read it again before replacing');
  const sameBody = items.find(
    (x) =>
      x.memory.body === incoming && x.memory.scope === (scope ?? '') && x.memory.source === source
  );
  if (
    !selected &&
    sameBody &&
    sameBody.enabled &&
    sameBody.memory.use === (input.use ?? 'active') &&
    sameBody.memory.expiresAt === date(input.expires_at)
  )
    return { item: sameBody };
  const base = {
    source,
    session: input.source_session_id,
    task: input.taskId,
    quote,
    confidence: input.confidence,
  };
  if (automated && selected?.memory.pendingProfile)
    throw new BadRequest('该记忆已有核心设定建议，请先处理建议。');
  if (!selected) {
    if (automated && source === 'user-explicit' && !directStatement(prompt, quote))
      throw new BadRequest('请完整引用本轮用户表达偏好的原句，缺少上下文时暂不保存。');
    if (automated && input.sensitive)
      throw new BadRequest('涉及权限或有歧义的新记忆未保存，请先让用户确认。');
    if (
      log.deleted.includes(memoryHash(key(topic))) ||
      log.deleted.includes(memoryHash(incoming)) ||
      named.some((x) => x.memory.use === 'archived' || !x.enabled) ||
      input.operation === 'replace' ||
      sameBody
    )
      throw new BadRequest('不可自动重建已删除、停用或归档的记忆。请先核对原条目。');
    if (input.expires_at && !(Date.parse(input.expires_at) > Date.now()))
      throw new BadRequest('新增记忆的截止时间必须在未来。');
    if (automated && !input.reason?.trim())
      throw new BadRequest('请说明已有记忆无法容纳新内容的原因。');
    return {
      topic,
      newText: formatRecord({
        ...base,
        topic,
        scope: scope ?? '',
        body: incoming,
        use: input.use ?? 'active',
        expiresAt: input.expires_at,
        operation: 'create',
      }),
    };
  }
  const m = selected.memory;
  if (!selected.enabled || m.use === 'archived' || m.locked || m.proposal || m.pendingWith) {
    if (!automated && !selected.enabled) return { item: selected };
    throw new BadRequest('该记忆已停用、归档、锁定或有待确认更改，原文已保留。');
  }
  if (
    m.scope !== (scope ?? m.scope) ||
    (input.use && input.use !== m.use) ||
    (input.expires_at && date(input.expires_at) !== m.expiresAt)
  )
    throw new BadRequest('范围、用途或有效期发生变化，请通过整理建议核对。');
  const replace = input.operation === 'replace';
  if (m.body === incoming || (!replace && m.body.split(/\n\s*\n/u).includes(incoming)))
    return { item: selected };
  if (
    automated &&
    (!replace ||
      input.target_id !== selected.id ||
      input.expected_updated_at !== selected.updated_at)
  )
    throw new BadRequest('请提交完整修订正文、原编号及 expectedUpdatedAt。不能直接追加段落。');
  if (m.source === 'user-explicit' && source === 'agent-inference')
    throw new BadRequest('智能体推断不能覆盖用户明确要求。');
  if (!replace) throw new BadRequest('更新已有记忆时请提交完整修订内容，不能直接追加段落。');
  if (automated) {
    const { applied, pending } = planDecisions(
      items,
      [
        {
          id: selected.id,
          action: 'revise',
          content: incoming,
          reason: input.reason ?? '更新记忆',
          sensitive: input.sensitive,
          quote,
        },
      ],
      { id: input.taskId!, session: input.source_session_id!, prompt }
    );
    return {
      item: selected,
      edit: applied[0] ?? pending[0],
      requiresReview: Boolean(pending.length),
    };
  }
  const body = incoming;
  const after = formatRecord({
    ...base,
    topic: selected.name,
    body,
    scope: m.scope,
    use: m.use,
    item: selected,
    expiresAt: m.expiresAt,
    operation: 'replace',
  });
  const edit = change(input.reason ?? '更新记忆', [
    { id: selected.id, before: selected.content, after },
  ]);
  return { item: selected, edit, requiresReview: false };
}
