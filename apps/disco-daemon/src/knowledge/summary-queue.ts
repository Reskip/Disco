import { extname } from 'node:path';
import type { KnowledgeEntry, KnowledgeSummaryProgress } from '@disco/core/types';
import { conversationOrder } from './conversation-delta.js';
import { legacySummarySources, needsCaseMigration } from './editorial.js';
import type { StoredBatch } from './hourly-batch.js';
import { organization, readyForSummary } from './organization.js';

export type SourceTurn = { id: string; resumed: boolean; preferRetry: boolean };

export function requestedGenerations(entries: KnowledgeEntry[], now: number, activeId?: string) {
  return entries
    .filter(
      (entry) =>
        entry.id !== activeId &&
        !entry.historical &&
        !entry.humanEdited &&
        entry.generation &&
        entry.generation.state !== 'complete' &&
        (!entry.generation.retryAt || Date.parse(entry.generation.retryAt) <= now)
    )
    .sort((a, b) =>
      (a.generation?.lastAttemptAt ?? '').localeCompare(b.generation?.lastAttemptAt ?? '')
    );
}

// The worker's lightweight snapshot omits source hashes. It can check membership
// first, but must verify the frozen hash again after loading the source.
export function inSummaryBatch(entry: KnowledgeEntry, batch?: StoredBatch, contentHash?: string) {
  if (entry.kind !== 'conversation' || !batch) return true;
  return (
    batch.state === 'running' &&
    Object.hasOwn(batch.inputs, entry.id) &&
    (contentHash === undefined || batch.inputs[entry.id] === contentHash)
  );
}

export function sourceQueue(
  entries: KnowledgeEntry[],
  previous: SourceTurn | undefined,
  conversationsOnly: boolean,
  now = Date.now()
) {
  const oldDrafts = legacySummarySources(entries);
  const outdatedOverviews = new Set(
    entries
      .filter(
        (entry) =>
          !entry.historical &&
          !entry.humanEdited &&
          entry.summaryMode === 'structured_overview' &&
          entry.summaryFormatVersion !== 1 &&
          organization(entry).level === 'summary' &&
          organization(entry).state === 'draft'
      )
      .map((entry) => entry.derivedFrom?.entryId)
      .filter((id): id is string => Boolean(id))
  );
  // Independent owner/source readiness avoids a permanent all-users/all-files barrier.
  // The old oldest-first ordering put every untouched source ahead of even overdue
  // retries. Alternate the two groups and rotate resumable work within its group.
  const resumed = (entry: KnowledgeEntry) =>
    Boolean(entry.summaryAttemptedAt || entry.summaryRetryAt);
  // A saved long conversation and a due retry each get a turn, even with
  // a full backlog of the other. Fresh sources still get every other turn.
  const preferRetry = previous?.preferRetry ?? true;
  const priority = (entry: KnowledgeEntry) => {
    if (!resumed(entry)) return previous?.resumed ? -2 : 1;
    if (entry.id === previous?.id && !entry.summaryRetryAt) return 2;
    return Boolean(entry.summaryRetryAt) === preferRetry ? -1 : 0;
  };
  const eligible = entries
    .filter((entry) => readyForSummary(entry, now))
    .sort(
      (a, b) =>
        (a.kind === 'conversation' && b.kind === 'conversation' && conversationsOnly
          ? conversationOrder(a, b)
          : 0) ||
        priority(a) - priority(b) ||
        Number(outdatedOverviews.has(b.id)) - Number(outdatedOverviews.has(a.id)) ||
        (a.summaryAttemptedAt ?? '').localeCompare(b.summaryAttemptedAt ?? '') ||
        Number(isStructuredSummaryCandidate(b)) - Number(isStructuredSummaryCandidate(a)) ||
        Number(b.kind === 'conversation') - Number(a.kind === 'conversation') ||
        (a.summaryAttempts ?? 0) - (b.summaryAttempts ?? 0) ||
        summaryAgeWeek(a, now) - summaryAgeWeek(b, now) ||
        a.sizeBytes - b.sizeBytes
    );

  const migration = (entry: KnowledgeEntry) =>
    needsCaseMigration(entry, oldDrafts) ||
    (outdatedOverviews.has(entry.id) && entry.summaryDisposition !== 'archive_only');
  const candidates = eligible.filter((entry) => !entry.summaryDisposition || migration(entry));
  const needsUpdate = (entry: KnowledgeEntry, hash: string) =>
    entry.summaryContentHash !== hash || migration(entry);
  return { eligible, candidates, resumed, preferRetry, needsUpdate };
}

function isStructuredSummaryCandidate(entry: KnowledgeEntry): boolean {
  return (
    entry.kind === 'document' &&
    (['.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.html', '.htm'].includes(
      extname(entry.attachments?.at(-1)?.name ?? entry.title).toLowerCase()
    ) ||
      (!entry.humanEdited && entry.parseProjection?.kind === 'geospatial'))
  );
}

function summaryAgeWeek(entry: KnowledgeEntry, now: number): number {
  const timestamp = Date.parse(entry.sourceUpdatedAt ?? entry.createdAt);
  return Number.isFinite(timestamp)
    ? Math.max(0, Math.floor((now - timestamp) / 604800_000))
    : Number.MAX_SAFE_INTEGER;
}

/** An interrupted request is no longer running. Keep its completed batches for retry. */
export function queuedProgress(progress: KnowledgeSummaryProgress): KnowledgeSummaryProgress {
  return { ...progress, phase: 'queued', requestStartedAt: undefined };
}
