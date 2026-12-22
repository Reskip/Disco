import type { KnowledgeEntry, KnowledgeEntryDetail, KnowledgeOwner } from '@disco/core/types';
import { category } from './categories.js';
import { draft as caseDraft, editionVersion, extractCases, improvesCase } from './editorial.js';
import type { KnowledgeLibrary } from './library.js';
import type { KnowledgeSummary } from './openviking.js';
import { organization } from './organization.js';

interface Evidence {
  library: KnowledgeLibrary;
  owner: KnowledgeOwner;
  first: KnowledgeEntryDetail;
  entries: KnowledgeEntry[];
  editorial: unknown;
  images: Parameters<typeof extractCases>[3];
  verified: Parameters<typeof extractCases>[5];
  delta: boolean;
  stopped: () => boolean;
}

// Resolve citations and merge the new evidence before making any changes.
async function prepareEvidence({
  library,
  owner,
  first,
  entries,
  editorial,
  images,
  verified,
  delta,
}: Evidence) {
  const deleted = await library.deletedSourceKeys(owner);
  // A later pass can omit an earlier topic or reduce a complete example
  // to an illustration. Keep published evidence while its source link
  // is still verified, including after a pure append to the transcript.
  const v3 =
    typeof editorial === 'object' &&
    editorial !== null &&
    'pipeline' in editorial &&
    editorial.pipeline === 'wiki-v3';
  const linked = new Set(
    entries.flatMap((e) =>
      !e.historical && !e.needsReview && e.edition?.kind === 'article'
        ? (e.edition.caseIds ?? [])
        : []
    )
  );
  const retained = new Map(
    entries
      .filter(
        (e) =>
          (!v3 || !!delta) &&
          e.derivedFrom?.entryId === first.entry.id &&
          !e.historical &&
          !e.needsReview &&
          e.edition?.kind === 'case' &&
          !!e.edition.paragraphs.length &&
          (delta || linked.has(e.id) || e.edition.caseStudy) &&
          e.sourceReferences?.some(
            (ref) => ref.id === first.entry.id && ref.contentHash === first.contentHash
          )
      )
      .map((e) => [e.sourceId, e])
  );
  const drafts = extractCases(editorial, first, entries, images, deleted, verified).filter(
    (draft) => {
      const prior = retained.get(draft.sourceId);
      return !!delta || !prior?.edition || improvesCase(prior.edition, draft.edition);
    }
  );
  if (delta)
    for (const [i, d] of drafts.entries()) {
      const previous = retained.get(d.sourceId);
      if (
        !previous?.edition ||
        previous.humanEdited ||
        previous.organization?.state === 'reviewed' ||
        d.edition.supersedes?.includes(previous.id)
      )
        continue;
      const saved = await library.get(owner, previous.id);
      if (!saved?.entry.edition) continue;
      const rows = (text: string, edition: typeof d.edition) =>
        edition.paragraphs.map(({ start, end, ...p }) => ({
          ...p,
          text: text.slice(start, end),
        }));
      const prior = rows(saved.markdown, saved.entry.edition);
      const known = new Set(prior.map((row) => row.text.trim()));
      const next = rows(d.markdown, d.edition).filter((row) => !known.has(row.text.trim()));
      const edition = {
        ...d.edition,
        paragraphs: [],
        standalone: previous.edition.standalone || d.edition.standalone,
        caseStudy: previous.edition.caseStudy || d.edition.caseStudy,
        aliases: [...new Set([...previous.edition.aliases, ...d.edition.aliases])],
      };
      Object.assign(
        drafts[i],
        caseDraft(edition, d.sourceId, edition.concept, [first], [...prior, ...next])
      );
    }
  const topics = [...retained.values()].map((e) => e.edition!).concat(drafts.map((d) => d.edition));
  const reason =
    editorial && typeof editorial === 'object' && 'reason' in editorial
      ? editorial.reason
      : undefined;
  return { v3, retained, drafts, topics, reason };
}

export async function publishEvidence(input: Evidence) {
  const { library, owner, first, entries, stopped } = input;
  const { v3, retained, drafts, topics, reason } = await prepareEvidence(input);
  if (stopped()) return;
  for (const draft of drafts) {
    if (stopped()) return;
    if (!(await library.upsertSource(owner, draft))) return;
  }
  // Decisions can retire automatic evidence from this owner's same concept only.
  const retired = new Set<string>();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (v3)
    for (const draft of drafts)
      for (const id of draft.edition?.supersedes ?? []) {
        const previousCase = byId.get(id);
        if (
          previousCase?.edition?.kind === 'case' &&
          !previousCase.humanEdited &&
          previousCase.organization?.state === 'draft' &&
          !previousCase.historical &&
          previousCase.derivedFrom?.entryId !== first.entry.id &&
          draft.edition?.conceptId &&
          previousCase.edition.conceptId === draft.edition.conceptId
        )
          retired.add(id);
      }
  for (const id of retired) await library.markHistorical(owner, id);
  for (const old of entries) {
    if (
      old.derivedFrom?.entryId !== first.entry.id ||
      retained.has(old.sourceId) ||
      old.historical ||
      old.humanEdited ||
      organization(old).state !== 'draft'
    )
      continue;
    if (
      old.sourceId === 'summary:' + first.entry.id ||
      (old.edition?.kind === 'case' && !drafts.some((d) => d.sourceId === old.sourceId))
    )
      await library.markHistorical(owner, old.id);
  }
  if (topics.length) {
    const domains = [...new Set(topics.map((topic) => category(topic).domain))];
    await library.categorizeSource(owner, first.entry.id, first.contentHash, {
      topic: domains.length === 1 ? domains[0] : '多主题',
      level: 'source',
      state: 'draft',
      tags: [...new Set(topics.map((topic) => topic.concept))],
    });
  }
  // Commit the source watermark last so interrupted replacements can resume.
  await library.markSummarized(owner, first.entry.id, first.contentHash, {
    disposition: topics.length ? 'summarized' : 'archive_only',
    reason:
      typeof reason === 'string' && /^\d+ 条候选结论缺少原文依据，未收录。$/u.test(reason)
        ? reason
        : topics.length
          ? undefined
          : '未找到有原文依据的独立案例',
    formatVersion: editionVersion,
  });
}

export async function publishNote(
  library: KnowledgeLibrary,
  owner: KnowledgeOwner,
  inputs: KnowledgeEntryDetail[],
  target: KnowledgeEntryDetail | null,
  summary: KnowledgeSummary
) {
  const first = inputs[0];
  if (!target && summary.archiveOnly) {
    await library.markSummarized(owner, first.entry.id, first.contentHash, {
      disposition: 'archive_only',
      reason: summary.reason || '原始记录已保留，未发现需要单独提炼的知识。',
    });
    return;
  }
  const title =
    target?.entry.generation?.requestedTitle ||
    summary.title?.trim() ||
    target?.entry.title ||
    first.entry.title;
  const topic =
    (target && organization(target.entry).topic !== '未分类'
      ? organization(target.entry).topic
      : summary.topic?.trim()) || '未分类';
  const references = inputs
    .map((item) => `- [${item.entry.title}](/knowledge?entry=${item.entry.id})`)
    .join('\n');
  const saved = await library.upsertSource(owner, {
    source: target?.entry.source ?? first.entry.source,
    sourceId: target?.entry.sourceId ?? `summary:${first.entry.id}`,
    kind: 'note',
    title,
    automated: true,
    expectedSources: inputs.map((item) => ({
      id: item.entry.id,
      contentHash: item.contentHash,
    })),
    sourceReferences: inputs.map((item) => ({
      id: item.entry.id,
      title: item.entry.title,
      contentHash: item.contentHash,
    })),
    summaryMode: summary.summaryMode ?? 'model',
    summaryFormatVersion: summary.summaryMode === 'structured_overview' ? 1 : undefined,
    derivedFrom: target ? undefined : { entryId: first.entry.id, contentHash: first.contentHash },
    organization: {
      topic,
      level: target ? 'knowledge' : 'summary',
      state: 'draft',
      summary: summary.abstract,
      tags: summary.tags,
      sourceEntryIds: inputs.map((item) => item.entry.id),
    },
    generation: { state: 'complete' },
    sourceUrl: `/knowledge?entry=${first.entry.id}`,
    sourceUpdatedAt: first.entry.updatedAt,
    markdown: `# ${title}\n\n> ${summary.summaryMode === 'structured_overview' ? '本地生成的资料概览，描述文件结构与可核实的统计；不代表逐条解读了所有记录。' : '根据所列原始资料整理。'}\n\n${summary.abstract}\n\n${summary.overview}\n\n## 来源\n\n${references}\n`,
    rawContent: `${JSON.stringify({ sources: inputs.map((item) => ({ id: item.entry.id, hash: item.contentHash })), generatedAt: new Date().toISOString(), ...summary })}\n`,
  });
  if (!saved) {
    if (target)
      await library.markGeneration(owner, target.entry.id, {
        ...target.entry.generation,
        state: 'queued',
        message: '来源已变化，将按当前资料重新整理',
        progress: undefined,
      });
    return false;
  }
  if (!target) {
    await library.categorizeSource(owner, first.entry.id, first.contentHash, {
      topic,
      level: 'source',
      state: 'draft',
      summary: summary.abstract,
      tags: summary.tags,
    });
    await library.markSummarized(
      owner,
      first.entry.id,
      first.contentHash,
      summary.summaryMode === 'structured_overview'
        ? undefined
        : { disposition: 'summarized', formatVersion: editionVersion }
    );
  }
  return true;
}
