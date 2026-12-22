import type {
  KnowledgeEntry,
  KnowledgeLibraryStatus,
  KnowledgeOverview,
  KnowledgeOwner,
} from '@disco/core/types';
import { category, classified } from './categories.js';
import { legacySummarySources, needsCaseMigration, planArticles } from './editorial.js';
import type { KnowledgeLibraryOptions, OwnerState } from './library.js';
import {
  canSummarize,
  hasProcessingIssue,
  isInternalThread,
  materialType,
  organization,
} from './organization.js';
import { wikiSnippet } from './wiki-search.js';

export function summarizeLibrary(
  state: OwnerState,
  owner: KnowledgeOwner,
  previewQueue: KnowledgeLibraryOptions['previewQueue']
): KnowledgeLibraryStatus {
  const old = legacySummarySources(state.entries);
  const candidates = planArticles(
    state.entries,
    new Set(state.tombstones.filter((t) => t.source === 'manual').map((t) => t.sourceId))
  );
  const plans = planArticles(
    state.entries,
    new Set(state.tombstones.filter((t) => t.source === 'manual').map((t) => t.sourceId)),
    state.deferred
  );
  const awaitingEvidence = candidates.filter(
    (p) => !plans.some((item) => item.sourceId === p.sourceId)
  ).length;
  // A changed source or a removed concept invalidates obsolete retry records.
  const articleRetries = plans.flatMap((plan) => {
    const failure = state.retries[plan.sourceId];
    return failure?.signature === plan.signature
      ? [
          {
            title: plan.cases[0].edition!.concept,
            message: failure.message,
            retryAt: failure.retryAt,
          },
        ]
      : [];
  });
  const updating = new Set(plans.map((p) => p.prior?.id));
  const ready = plans
    .filter((p) => state.retries[p.sourceId]?.signature !== p.signature)
    .map((p) => {
      const resume = state.resumes[p.sourceId];
      return {
        title: p.cases[0].edition!.concept,
        action: resume?.signature === p.signature ? resume.step : ('write' as const),
      };
    });
  const first = ready[0];
  state = {
    ...state,
    entries: state.entries.filter(
      (entry) => !entry.historical && (!entry.needsReview || entry.humanEdited)
    ),
  };
  const sources = state.entries.filter(canSummarize);
  const unfinished = sources.filter(
    (entry) => entry.summaryContentHash !== entry.contentHash || needsCaseMigration(entry, old)
  );
  const pending = unfinished.filter((entry) => !hasProcessingIssue(entry, 'summary_error'));
  const completed = sources.length - unfinished.length;
  return {
    total: state.entries.length,
    conversations: state.entries.filter((entry) => entry.kind === 'conversation').length,
    documents: state.entries.filter((entry) => entry.kind === 'document').length,
    notes: state.entries.filter((entry) => entry.kind === 'note').length,
    humanEdited: state.entries.filter((entry) => entry.humanEdited).length,
    pendingIndex: state.entries.filter((entry) => entry.indexStatus !== 'indexed').length,
    processing: {
      index: {
        pending: state.entries.filter((entry) => entry.indexStatus === 'pending').length,
        indexed: state.entries.filter((entry) => entry.indexStatus === 'indexed').length,
        failed: state.entries.filter((entry) => entry.indexStatus === 'error').length,
        unsupported: state.entries.filter((entry) => entry.parseStatus === 'unsupported').length,
      },
      summary: {
        sources: {
          total: sources.length,
          completed,
          partial: pending.filter(
            (entry) =>
              entry.summaryProgress &&
              (entry.summaryProgress.completed > 0 || entry.summaryProgress.stage === 'reduce')
          ).length,
          waitingForIndex: pending.filter((entry) => entry.indexStatus !== 'indexed').length,
        },
        pendingArticles: plans.length - articleRetries.length,
        ...(first && { pendingArticleTitle: first.title }),
        ...(first && first.action !== 'write' && { pendingArticleStep: first.action }),
        queue: previewQueue?.(owner, state.entries, ready),
        internalThreads: state.entries.filter(isInternalThread).length,
        ...(awaitingEvidence ? { awaitingEvidence } : {}),
        ...(articleRetries.length ? { articleRetries } : {}),
        archivedOnly: sources.filter(
          (entry) =>
            entry.summaryDisposition === 'archive_only' &&
            entry.summaryContentHash === entry.contentHash
        ).length,
        pending:
          plans.length -
          articleRetries.length +
          pending.length +
          state.entries.filter(
            (entry) => entry.generation && ['queued', 'running'].includes(entry.generation.state)
          ).length,
        completed:
          completed +
          state.entries.filter(
            (entry) =>
              !entry.derivedFrom &&
              entry.generation?.state === 'complete' &&
              !updating.has(entry.id)
          ).length,
        failed:
          articleRetries.length +
          state.entries.filter((entry) => hasProcessingIssue(entry, 'summary_error')).length,
      },
    },
    deleted: state.tombstones.length,
    totalBytes: state.entries.reduce(
      (total, entry) =>
        total +
        entry.sizeBytes +
        (entry.attachments ?? []).reduce((sum, attachment) => sum + (attachment.sizeBytes ?? 0), 0),
      0
    ),
    lastReconciledAt: state.lastReconciledAt,
  };
}

export function overviewFromEntries(
  entries: KnowledgeEntry[],
  withTitles = false,
  personal = false
): KnowledgeOverview {
  const directory = new Map<string, NonNullable<KnowledgeOverview['directory']>[number]>();
  const result: KnowledgeOverview = {
    topics: [],
    counts: { source: 0, summary: 0, knowledge: 0 },
    materials: { conversation: 0, document: 0, image: 0, file: 0, note: 0 },
    issues: {
      sources: { indexErrors: 0, parseErrors: 0, metadataOnly: 0, summaryErrors: 0 },
      notes: { indexErrors: 0, summaryErrors: 0 },
    },
  };
  const topics = new Map<string, number>();
  const noteTopics = new Map<string, number>();
  for (const entry of entries) {
    if (entry.historical) continue;
    if (entry.needsReview && !entry.humanEdited) continue;
    if (entry.edition && !entry.needsReview && (!withTitles || entry.edition.kind === 'article')) {
      const { domain, section, path } = category(entry.edition);
      const { kind } = entry.edition;
      if (!entry.humanEdited && entry.generation?.state === 'complete') {
        result.latest ??= {};
        const latest = result.latest;
        const { id, title, updatedAt } = entry;
        if (!latest[kind] || latest[kind].updatedAt < updatedAt)
          latest[kind] = { id, title, updatedAt };
      }
      const key = JSON.stringify(path ?? [domain, section]);
      const group: NonNullable<KnowledgeOverview['directory']>[number] = directory.get(key) ?? {
        domain,
        section,
        ...(path && { path }),
        articles: 0,
        cases: 0,
      };
      if (withTitles) {
        group.links ??= [];
        group.links.push({
          id: entry.id,
          title: entry.title,
          kind,
          description: entry.organization?.summary
            ? wikiSnippet(entry.organization.summary)
            : undefined,
        });
      }
      if (kind === 'article') group.articles++;
      else group.cases++;
      directory.set(key, group);
    }
    const group = organization(classified(entry));
    result.counts[group.level]++;
    result.materials[materialType(entry)]++;
    const issues = entry.kind === 'note' ? result.issues!.notes : result.issues!.sources;
    if (hasProcessingIssue(entry, 'index_error')) issues.indexErrors++;
    if (hasProcessingIssue(entry, 'summary_error')) issues.summaryErrors++;
    if (hasProcessingIssue(entry, 'parse_error')) result.issues!.sources.parseErrors++;
    if (hasProcessingIssue(entry, 'metadata_only')) result.issues!.sources.metadataOnly++;
    topics.set(group.topic, (topics.get(group.topic) ?? 0) + 1);
    if (entry.kind === 'note' && (!personal || !entry.edition || entry.needsReview))
      noteTopics.set(group.topic, (noteTopics.get(group.topic) ?? 0) + 1);
  }
  if (directory.size)
    result.directory = [...directory.values()].sort((a, b) =>
      (a.path ?? [a.domain, a.section])
        .join('/')
        .localeCompare((b.path ?? [b.domain, b.section]).join('/'), 'zh')
    );
  result.topics = [...topics]
    .map(([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
  result.noteTopics = [...noteTopics]
    .map(([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
  return result;
}
