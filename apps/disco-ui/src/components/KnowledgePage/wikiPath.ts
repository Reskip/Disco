import type { KnowledgeDirectoryItem, KnowledgeEntry } from '@disco/core/types';

type WikiLocation = { domain?: string; section?: string; path?: string[] };

export function wikiPath(location?: WikiLocation): string[] {
  if (!location?.domain) return [];
  const { path, domain, section } = location;
  if (path?.[0] === domain && path.every((part) => !!part.trim())) return path;
  return section && section !== domain ? [domain, section] : [domain];
}

export type WikiLink = {
  id: string;
  title: string;
  path: string[];
  match?: KnowledgeEntry['searchMatch'];
};
export type WikiBranch = {
  name: string;
  path: string[];
  children: Map<string, WikiBranch>;
  links: WikiLink[];
};
export type WikiDomain = { name: string; topics: Map<string, WikiLink[]>; count: number };

// Keep the authoritative, unabridged path even when a branch is visually compressed.
// In particular, two articles may have the same title, or share a name with a parent.
export function wikiDirectory(items: KnowledgeDirectoryItem[]) {
  const roots = new Map<string, WikiBranch>();
  const entries = new Map<string, WikiLink>();
  const parents = new Map<string, string>();
  for (const item of items) {
    if (!item.articles) continue;
    const path = wikiPath(item);
    for (const link of item.links ?? []) {
      if (!path.length || link.kind !== 'article' || entries.has(link.id)) continue;
      const entry = { id: link.id, title: link.title, path };
      entries.set(link.id, entry);
      for (const c of link.chapters ?? []) parents.set(c.id, link.id);
      let branches = roots;
      for (const [index, name] of path.entries()) {
        const branch: WikiBranch = branches.get(name) ?? {
          name,
          path: path.slice(0, index + 1),
          children: new Map(),
          links: [],
        };
        branches.set(name, branch);
        if (index === path.length - 1) branch.links.push(entry);
        branches = branch.children;
      }
    }
  }
  return { roots, entries, parents };
}

export function compactBranch(branch: WikiBranch): WikiBranch | WikiLink {
  let node = branch;
  while (!node.links.length && node.children.size === 1) {
    node = node.children.values().next().value!;
  }
  return !node.children.size && node.links.length === 1 ? node.links[0] : node;
}

export function wikiBoard(entries: Iterable<WikiLink>) {
  const groups = new Map<string, WikiDomain>();
  for (const link of entries) {
    const [name, topic = ''] = link.path;
    if (!name) continue;
    const domain = groups.get(name) ?? { name, topics: new Map<string, WikiLink[]>(), count: 0 };
    const row = domain.topics.get(topic) ?? [];
    row.push(link);
    domain.topics.set(topic, row);
    domain.count++;
    groups.set(name, domain);
  }
  return [...groups.values()];
}
