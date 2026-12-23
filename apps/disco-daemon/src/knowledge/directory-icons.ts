import {
  iconDomain,
  isKnowledgeIcon,
  type KnowledgeEntry,
  knowledgeIconExamples,
} from '@disco/core/types';
import { category } from './categories.js';
import { evidenceHash } from './evidence-plan.js';
import { projectTopics, type ReadingPlan } from './reading-topics.js';

type Icon = { domain: string; path: string };
export type IconJob = { kind: 'icons'; domains: string[]; examples: Icon[] };

export function readIcons(raw: Buffer | null): Icon[] {
  if (!raw) return [];
  try {
    const items: unknown = JSON.parse(raw.toString('utf8'));
    if (Array.isArray(items))
      return items.filter((item) => typeof item?.domain === 'string' && isKnowledgeIcon(item.path));
  } catch {
    // A damaged derived file is recoverable without rebuilding the directory.
  }
  return [];
}

export function iconRequest(
  entries: KnowledgeEntry[],
  plan: ReadingPlan | undefined,
  saved: Icon[]
) {
  const topics = projectTopics(entries, plan);
  const visible = new Map<string, string>();
  for (const e of entries) {
    if (e.historical || e.needsReview || e.edition?.kind !== 'article' || !topics.include(e))
      continue;
    const domain = category(topics.project(e).edition!).domain;
    visible.set(iconDomain(domain), domain);
  }
  const examples = new Map(
    [...knowledgeIconExamples].map(([domain, path]) => [iconDomain(domain), { domain, path }])
  );
  for (const item of saved) {
    const key = iconDomain(item.domain);
    if (visible.has(key) && !examples.has(key)) examples.set(key, item);
  }
  const domains = [...visible]
    .filter(([key]) => !examples.has(key))
    .map(([, name]) => name)
    .sort();
  if (!domains.length) return;
  const job: IconJob = { kind: 'icons', domains, examples: [...examples.values()] };
  return { signature: evidenceHash(job), job };
}

export function resolveIcons(job: IconJob, output: unknown) {
  if (!output || typeof output !== 'object' || !('icons' in output) || !Array.isArray(output.icons))
    throw new Error('Missing directory icons');
  const accepted = new Map<number, Icon>();
  for (const row of output.icons) {
    const n = row?.n;
    if (!Number.isInteger(n) || n < 1 || n > job.domains.length || accepted.has(n)) continue;
    const path =
      typeof row.reuse === 'string'
        ? job.examples.find((x) => x.domain === row.reuse)?.path
        : row.path;
    if (isKnowledgeIcon(path)) accepted.set(n, { domain: job.domains[n - 1], path });
  }
  if (!accepted.size) throw new Error('Invalid directory icons');
  return [...accepted.values()];
}
