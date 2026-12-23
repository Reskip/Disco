import type { KnowledgeEntry, KnowledgeOverview } from '@disco/core/types';
import { z } from 'zod';
import { evidenceBatch, evidenceHash, orderedEvidence } from './evidence-plan.js';

const text = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .regex(/^(?!.*(?:<|>|https?:|javascript:|\]\())[^\r\n]+$/iu);
const heading = text.max(100).regex(/^[^#?？]/u);
const topic = z.object({ title: heading, path: z.tuple([heading, heading]), intro: text });
const member = z.object({ id: z.string(), revision: z.string() });
const plan = z.object({
  signature: z.string(),
  groups: z.array(topic.extend({ members: z.array(member).min(1) })),
  archive: z.array(member),
});
const index = z.number().int().positive();
const response = z.object({
  groups: z.array(topic.extend({ members: z.array(index).min(1) })),
  archive: z.array(index),
});

export type ReadingPlan = z.infer<typeof plan>;
export function readPlan(raw: Buffer | null): ReadingPlan | undefined {
  if (!raw) return;
  try {
    return plan.safeParse(JSON.parse(raw.toString('utf8'))).data;
  } catch {
    return;
  }
}

function articles(entries: Iterable<KnowledgeEntry>) {
  return orderedEvidence(
    Array.from(entries).filter(
      (x) =>
        x.edition?.kind === 'article' &&
        !x.historical &&
        !x.needsReview &&
        !x.humanEdited &&
        x.organization?.state !== 'reviewed'
    )
  );
}
function identity(entry: KnowledgeEntry) {
  return {
    id: entry.id,
    revision: evidenceHash([
      entry.updatedAt,
      entry.title,
      entry.edition?.signature,
      entry.edition?.definition,
      entry.edition?.path,
      entry.edition?.aliases,
    ]),
  };
}

export function readingInventory(entries: Iterable<KnowledgeEntry>, prior?: ReadingPlan) {
  const rows = articles(entries);
  const ids = rows.map(identity);
  const signature = evidenceHash(['topics-v1', ids]);
  const previous = new Map(
    prior?.groups.flatMap(({ title, path, members }) =>
      members.map(({ id }) => [id, { title, path }] as const)
    )
  );
  const cards = rows.map((row, i) => {
    const e = row.edition!;
    return {
      n: i + 1,
      title: row.title,
      path: e.path ?? [e.domain, e.section],
      aliases: e.aliases,
      definition: e.definition,
      summary: row.organization?.summary,
      previous: previous.get(row.id),
    };
  });
  return { signature, ids, cards };
}
export type ArticleCard = ReturnType<typeof readingInventory>['cards'][number];

// Bind the model's ordinal references to this owner's complete, unchanged snapshot.
export function resolveTopics(
  entries: KnowledgeEntry[],
  expected: string,
  output: unknown
): ReadingPlan {
  const { signature, ids } = readingInventory(entries);
  if (signature !== expected) throw new Error('Article inventory changed');
  const answer = response.parse(output);
  const take = evidenceBatch(ids, () => ({ scope: signature }));
  const claim = (n: number) => {
    const item = ids[n - 1];
    if (!item || !take(item.id, signature)) throw new Error('Unknown or repeated chapter');
    return item;
  };
  const unique = new Set<string>();
  const groups = answer.groups.map(({ members, ...row }) => {
    const name = JSON.stringify([row.path, row.title]).normalize('NFKC').toLowerCase();
    if (unique.has(name) || row.path[0] === row.path[1]) throw new Error('Duplicate topic');
    unique.add(name);
    return { ...row, members: members.map(claim) };
  });
  const archive = answer.archive.map(claim);
  if (groups.reduce((n, g) => n + g.members.length, archive.length) !== ids.length)
    throw new Error('Incomplete directory');
  return { signature, groups, archive };
}

type Topic = {
  title: string;
  path: string[];
  intro: string;
  chapters: { id: string; title: string }[];
};
export function projectTopics(entries: KnowledgeEntry[], prior?: ReadingPlan) {
  const available = new Map(articles(entries).map((e) => [e.id, e]));
  const groups = new Map<string, Topic>();
  const hidden = new Set<string>();
  const used = new Set<string>();
  const current = (ref: z.infer<typeof member>) => {
    const article = available.get(ref.id);
    if (!article || used.has(ref.id) || identity(article).revision !== ref.revision) return;
    used.add(ref.id);
    return { id: ref.id, title: article.title };
  };
  for (const { members, ...topic } of prior?.groups ?? []) {
    const chapters = members.map(current).filter((x) => !!x);
    // Revoke the entire group (including its abstract) on stale/deleted evidence.
    if (chapters.length !== members.length) continue;
    const group = { ...topic, chapters };
    for (const c of chapters) groups.set(c.id, group);
  }
  for (const ref of prior?.archive ?? []) if (current(ref)) hidden.add(ref.id);

  function project<T extends KnowledgeEntry>(entry: T): T {
    const group = groups.get(entry.id);
    if (!group || !entry.edition) return entry;
    const first = group.chapters[0].id === entry.id;
    return {
      ...entry,
      title: first ? group.title : entry.title,
      edition: {
        ...entry.edition,
        path: group.path,
        domain: group.path[0],
        section: group.path[1],
        aliases: [...entry.edition.aliases, entry.title],
      },
    };
  }
  return {
    hidden,
    project,
    include: (entry: KnowledgeEntry) =>
      !hidden.has(entry.id) && (groups.get(entry.id)?.chapters[0].id ?? entry.id) === entry.id,
    attach: (overview: KnowledgeOverview) => {
      if (hidden.size) overview.unlistedArticleIds = [...hidden];
      for (const row of overview.directory ?? [])
        for (const item of row.links ?? []) {
          const group = groups.get(item.id);
          if (group) {
            item.chapters = group.chapters;
            item.description = group.intro;
          }
        }
      return overview;
    },
  };
}
