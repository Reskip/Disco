import { createHash } from 'node:crypto';
import type { KnowledgeEntry, KnowledgeSummaryBatch } from '@disco/core/types';
import { z } from 'zod';
import { conversationOrder, conversationStatus, due } from './conversation-delta.js';
import { type ArticlePlan, legacySummarySources, needsCaseMigration } from './editorial.js';
import { canSummarize } from './organization.js';

const hour = 3_600_000;
const stamp = z.string().datetime();
const count = z.number().int().nonnegative();
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const versions = z.record(z.string().regex(/^kb_[a-f0-9]{64}$/), fingerprint);
const frozen = z.object({
  checkedAt: stamp,
  inputs: versions,
  articles: versions,
  fingerprints: versions.optional(),
});
const stored = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('running'),
    // Persist only version keys, including the batch paused for an explicit request.
    ...frozen.shape,
    manual: z.boolean().optional(),
    resume: frozen.optional(),
  }),
  z.object({
    state: z.enum(['completed', 'empty']),
    checkedAt: stamp,
    completedAt: stamp,
    total: count,
    skipped: count.optional(),
    added: count,
    updated: count,
    nextCheckAt: stamp,
  }),
]);
export type StoredBatch = z.infer<typeof stored>;
type Running = Extract<StoredBatch, { state: 'running' }>;
type Source = KnowledgeEntry & { contentHash: string };
export type BatchSnapshot = { entries: Source[]; plans: ArticlePlan[] };

export function parseBatch(value: string) {
  try {
    return stored.parse(JSON.parse(value));
  } catch {
    // Reconstruct from individual durable summary receipts after an interrupted restore.
    return undefined;
  }
}

const iso = (now: number) => new Date(now).toISOString();
export function checkingBatch(now: number): KnowledgeSummaryBatch {
  return {
    state: 'checking',
    checkedAt: iso(now),
    total: 0,
    completed: 0,
    processing: 0,
    pending: 0,
    added: 0,
    updated: 0,
  };
}

function dependsOn(plan: ArticlePlan, ids: Set<string>) {
  return plan.cases.flatMap((c) =>
    c.derivedFrom && ids.has(c.derivedFrom.entryId) ? [c.derivedFrom.entryId] : []
  );
}

/** A conversation stays open until both extraction and the corresponding publication settle.
 * Backoff does not count as success. A later revision is eligible at the next check only. */
type BatchResult = {
  record: StoredBatch;
  view: KnowledgeSummaryBatch;
  ready: ArticlePlan[];
  waiting: Source[];
  articles: ArticlePlan[];
};
export function evaluateBatch(
  snapshot: BatchSnapshot,
  prior: Running | undefined,
  now: number,
  manualOnly = false
): BatchResult {
  const { entries, plans } = snapshot;
  const old = legacySummarySources(entries);
  const eligible = entries.filter((e) => e.kind === 'conversation' && canSummarize(e));
  // An explicit request can interrupt an hourly run between calls. Keep its
  // denominator and cursor intact. A second manual request waits for this one.
  const interrupt =
    prior &&
    !prior.manual &&
    eligible.some(
      (e) => e.conversation?.requested && due(e, now) && prior!.inputs[e.id] !== e.contentHash
    );
  const resume = interrupt ? frozen.parse(prior) : undefined;
  if (resume) {
    prior = undefined;
    manualOnly = true;
  }
  const sources = eligible
    .filter((e) => {
      if (!prior && manualOnly && !e.conversation?.requested) return false;
      const status = conversationStatus(e, now);
      if (status === 'ready') return true;
      // Extraction clears the one-shot request. Publication still belongs to it.
      return (
        prior?.manual &&
        prior.inputs[e.id] === e.contentHash &&
        e.summaryContentHash === e.contentHash &&
        status === 'recent'
      );
    })
    .sort(conversationOrder);
  const pending = new Set(
    sources
      .filter((e) => e.summaryContentHash !== e.contentHash || needsCaseMigration(e, old))
      .map((e) => e.id)
  );
  const published = entries.filter((e) => !e.historical && e.edition?.kind === 'article');
  if (!prior) {
    // A deployment can find fully extracted conversations whose article is still in review.
    const ids = new Set(pending);
    const known = new Set(sources.map((s) => s.id));
    for (const plan of plans) for (const id of dependsOn(plan, known)) ids.add(id);
    prior = {
      state: 'running',
      checkedAt: iso(now),
      ...(manualOnly && { manual: true }),
      ...(resume && { resume }),
      fingerprints: Object.fromEntries(
        sources.flatMap((s) =>
          ids.has(s.id) && s.conversation ? [[s.id, s.conversation.fingerprint]] : []
        )
      ),
      inputs: Object.fromEntries(
        sources.filter((s) => ids.has(s.id)).map((s) => [s.id, s.contentHash])
      ),
      articles: Object.fromEntries(published.map((a) => [a.id, a.contentHash])),
    };
  }
  // Retarget a rename or an archive label only if the entire sequence of
  // visible messages still matches the frozen fingerprint.
  for (const s of sources)
    if (
      s.conversation &&
      prior.inputs[s.id] !== s.contentHash &&
      prior.fingerprints?.[s.id] === s.conversation.fingerprint
    ) {
      prior = { ...prior, inputs: { ...prior.inputs, [s.id]: s.contentHash } };
    }
  const batch = prior;
  const members = sources.filter((s) => batch.inputs[s.id] === s.contentHash);
  const inputIds = new Set(members.map((s) => s.id));
  const open = new Set(members.filter((s) => pending.has(s.id)).map((s) => s.id));
  const articles = plans.filter((p) => {
    const related = dependsOn(p, inputIds);
    if (!related.length) return false;
    // A merged article is one job. Keep it on a single contributing conversation.
    open.add(related.find((id) => open.has(id)) ?? related[0]);
    return true;
  });
  const total = Object.keys(batch.inputs).length;
  const skipped =
    total -
    members.length -
    entries.filter(
      (e) =>
        !inputIds.has(e.id) &&
        Object.hasOwn(batch.inputs, e.id) &&
        e.summaryContentHash === batch.inputs[e.id]
    ).length;
  let added = 0,
    updated = 0;
  for (const article of published) {
    if (article.humanEdited || article.needsReview || article.organization?.state === 'reviewed')
      continue;
    const before = batch.articles[article.id];
    if (!before) added++;
    else if (before !== article.contentHash) updated++;
  }
  const record: StoredBatch = open.size
    ? batch
    : {
        state: total ? 'completed' : 'empty',
        total,
        ...(skipped ? { skipped } : {}),
        checkedAt: total ? batch.checkedAt : iso(now),
        completedAt: iso(now),
        nextCheckAt: iso(now + hour),
        added,
        updated,
      };
  if (record.state !== 'running' && batch.resume) {
    return evaluateBatch(snapshot, { state: 'running', ...batch.resume }, now);
  }
  const view: KnowledgeSummaryBatch = {
    state: record.state,
    checkedAt: record.checkedAt,
    total,
    completed: total - open.size - skipped,
    ...(skipped ? { skipped } : {}),
    processing: 0,
    pending: open.size,
    added,
    updated,
    ...(record.state !== 'running' && {
      completedAt: record.completedAt,
      nextCheckAt: record.nextCheckAt,
    }),
  };
  const ready = articles
    .filter((p) => !p.retryKey || Date.parse(p.retryKey) <= now)
    .sort((a, b) => Number(!!b.retryKey) - Number(!!a.retryKey));
  const waiting = members.filter((e) => open.has(e.id) && pending.has(e.id));
  return { record, view, ready, waiting, articles };
}

export function finishedBatch(record: Exclude<StoredBatch, Running>): KnowledgeSummaryBatch {
  return { ...record, completed: record.total - (record.skipped ?? 0), processing: 0, pending: 0 };
}

/** A wiki page can change its HTML, sources or interaction without changing plain text. */
export function articleVersion(entry: Source) {
  return createHash('sha256')
    .update(JSON.stringify([entry.contentHash, entry.edition, entry.sourceReferences]))
    .digest('hex');
}
