import { createHash } from 'node:crypto';
import type {
  ConversationActivity,
  KnowledgeCitation,
  KnowledgeEdition,
  KnowledgeEntry,
  KnowledgeSourceInput,
} from '@disco/core/types';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export type Turn = {
  role: string;
  at: string;
  start: number;
  body: number;
  end: number;
  key: string;
};
export function transcript(text: string): Turn[] {
  const turns: Turn[] = [];
  let fence: string | undefined;
  // Do not interpret an example conversation inside fenced code as real messages.
  for (const m of text.matchAll(
    /^(?:## (user|assistant|system|tool) ·[ \t]*([^\n\r]*)| {0,3}(\x60{3,}|~{3,})([^\n\r]*))/gmu
  )) {
    if (m[3]) {
      if (!fence) fence = m[3];
      else if (m[3][0] === fence[0] && m[3].length >= fence.length && !m[4].trim())
        fence = undefined;
      continue;
    }
    if (fence) continue;
    const last = turns.at(-1);
    if (last) last.end = m.index;
    const body = m.index + m[0].length;
    turns.push({ role: m[1], at: m[2].trim(), start: m.index, body, end: text.length, key: '' });
  }
  for (const turn of turns) {
    const raw = text.slice(turn.body, turn.end);
    const body = raw.trim();
    turn.body += raw.length - raw.trimStart().length;
    turn.end = turn.body + body.length;
    if (
      (turn.role === 'user' || turn.role === 'assistant') &&
      body &&
      !/^(?:(?:工具调用：[^\n]+|工具结果：见完整原始记录|（工具或结构化记录，见原始 JSONL）)\s*)+$/u.test(
        body
      )
    )
      turn.key = digest(turn.role + '\n' + body);
  }
  return turns;
}
export function activityFor(
  input: KnowledgeSourceInput,
  old?: ConversationActivity
): ConversationActivity | undefined {
  if (input.kind !== 'conversation') return;
  const all = transcript(input.markdown);
  const turns = all.filter((t) => t.key);
  const fingerprint = digest(
    turns.length ? turns.map((t) => t.key).join('') : all.length ? '' : input.markdown
  );
  const same = old?.fingerprint === fingerprint;
  const time =
    turns.reduce((n, t) => Math.max(n, Date.parse(t.at) || 0), 0) ||
    Date.parse(input.sourceUpdatedAt ?? '') ||
    Date.now();
  // Editing or deleting an earlier message keeps its old timestamp. Restart the quiet period when the change is first observed.
  const lastInteractionAt = same
    ? old.lastInteractionAt
    : new Date(old && time <= Date.parse(old.lastInteractionAt) ? Date.now() : time).toISOString();
  return {
    fingerprint,
    lastInteractionAt,
    ...input.activity,
    ...(same && old.requested ? { requested: old.requested } : {}),
  };
}
// Keep source eligibility separate from retry/index readiness and publication.
// A manual request can bypass the inactivity delay, never the safety checks.
export function conversationStatus(entry: KnowledgeEntry, now: number) {
  const activity = entry.conversation;
  if (activity?.removed) return 'removed';
  if (activity?.busy) return 'busy';
  if (entry.sourceVersion?.complete === false) return 'incomplete';
  if (activity?.requested || activity?.archived) return 'ready';
  const time = Date.parse(activity?.lastInteractionAt ?? entry.sourceUpdatedAt ?? entry.createdAt);
  return Number.isFinite(time) && time <= now - 72 * 3600_000 ? 'ready' : 'recent';
}
export function due(entry: KnowledgeEntry, now: number) {
  return conversationStatus(entry, now) === 'ready';
}
export function conversationOrder(a: KnowledgeEntry, b: KnowledgeEntry) {
  return (
    Number(!!b.conversation?.requested) - Number(!!a.conversation?.requested) ||
    (a.conversation?.lastInteractionAt ?? a.sourceUpdatedAt ?? a.createdAt).localeCompare(
      b.conversation?.lastInteractionAt ?? b.sourceUpdatedAt ?? b.createdAt
    ) ||
    a.id.localeCompare(b.id)
  );
}
// Keep offsets in the full UTF-16 archive, never in a trimmed model prompt.
export function compareTurns(before: string, after: string) {
  const prior = transcript(before).filter((t) => t.key),
    next = transcript(after).filter((t) => t.key);
  let prefix = 0;
  while (prefix < prior.length && prior[prefix].key === next[prefix]?.key) prefix++;
  let suffix = 0;
  while (
    suffix < prior.length - prefix &&
    suffix < next.length - prefix &&
    prior[prior.length - 1 - suffix].key === next[next.length - 1 - suffix].key
  )
    suffix++;
  const index = new Map(prior.map((t, i) => [t.start, i]));
  function translate(ref: KnowledgeCitation) {
    const turn = prior.find((t) => t.start <= ref.start && t.end >= ref.end);
    if (!turn) return;
    const i = index.get(turn.start)!;
    const replacement =
      i < prefix
        ? next[i]
        : i >= prior.length - suffix
          ? next[i + next.length - prior.length]
          : undefined;
    if (!replacement) return;
    const shift = replacement.body - turn.body;
    if (after.slice(ref.start + shift, ref.end + shift) !== before.slice(ref.start, ref.end))
      return;
    return { ...ref, start: ref.start + shift, end: ref.end + shift };
  }
  const tail = next.slice(prefix, next.length - suffix);
  // Deletions and ambiguous rewrites require complete re-evaluation.
  const incremental =
    prior.length > 0 &&
    tail.length > 0 &&
    (prefix > 0 || suffix > 0) &&
    (prefix === prior.length || (prefix + suffix) * 2 >= prior.length);
  const start = next[prefix]?.start ?? after.length;
  const end = next[next.length - suffix]?.start ?? after.length;
  // Bound context without cutting a surrogate pair at the UTF-16 boundary.
  let left = Math.max(0, start - 1400);
  let right = Math.min(after.length, end + 700);
  if (left && /[\uDC00-\uDFFF]/u.test(after[left])) left++;
  if (right && /[\uD800-\uDBFF]/u.test(after[right - 1])) right--;
  return {
    prefix,
    suffix,
    prior,
    next,
    translate,
    delta: incremental
      ? {
          start,
          end,
          before: after.slice(left, start),
          after: after.slice(end, right),
        }
      : undefined,
  };
}
export function rebaseEdition(
  edition: KnowledgeEdition,
  id: string,
  translate: (ref: KnowledgeCitation) => KnowledgeCitation | undefined
) {
  const updated = structuredClone(edition);
  const refs = [
    ...updated.paragraphs.flatMap((p) => p.citations),
    ...Object.values(updated.wikiCitations ?? {}),
  ].filter((c) => c.id === id);
  if (!refs.length) return;
  for (const ref of new Set(refs)) {
    const target = translate(ref);
    if (!target) return;
    Object.assign(ref, target);
  }
  return updated;
}
