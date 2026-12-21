import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { KnowledgeEdition, KnowledgeEntryDetail, KnowledgeOwner } from '@disco/core/types';
import sharp from 'sharp';
import { approvedTranscriptCwd, type KnowledgeRuntime } from './runtime.js';

type Runtime = Pick<KnowledgeRuntime, 'library' | 'settings' | 'paths'>;
type Row = KnowledgeEdition['paragraphs'][number];
type Source = NonNullable<Awaited<ReturnType<Runtime['library']['figureSource']>>>;
type Link = { caption: string; file: string; exact: boolean; inline: boolean };
export type FigureHint = { caption: string; subject?: string };
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const inside = (root: string, file: string) => {
  const child = relative(root, file);
  return !!child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
};
const localPath = (value: string) =>
  !/\p{Cc}/u.test(value) &&
  (process.platform === 'win32' ? /^[a-z]:[\\/][^:]+$/i.test(value) : /^\/[^/]/.test(value));
const subjectIds = (text: string) => new Set(text.match(/(?<!\d)\d{5,7}(?!\d)/g) ?? []);

// Only links explicitly visible in the cited assistant message. A distinct photo
// number disambiguates a caption when a single message shows several edits.
function linksAt(markdown: string, start: number, end: number): Link[] {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > markdown.length
  )
    return [];
  const header = markdown.lastIndexOf('\n## ', start);
  if (header < 0 || !markdown.startsWith('\n## assistant · ', header)) return [];
  const next = markdown.indexOf('\n## ', header + 1);
  const stop = next < 0 ? markdown.length : next;
  if (end > stop) return [];
  const links: Link[] = [];
  let fence = '';
  for (const match of markdown.slice(header, stop).matchAll(/[^\r\n]+/g)) {
    const line = match[0];
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence || line.includes('\x60')) continue;
    for (const m of line.matchAll(
      /(!?)\[([^\]\n]{1,100})\]\(<?([^<>\r\n]{1,1500}?\.(?:jpe?g|png|webp|gif))>?\)/gi
    )) {
      const caption = m[2].trim();
      if (!caption || /[\\/#\p{Cc}]/u.test(caption)) continue;
      if (!m[1] && !/图|照片|对照|预览|对比|实修|原片|成片/i.test(caption)) continue;
      let file: string;
      try {
        file = decodeURIComponent(m[3]);
      } catch {
        continue;
      }
      if (!localPath(file) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)) continue;
      const pos = header + match.index + m.index;
      links.push({ file, caption, inline: !!m[1], exact: start < pos + m[0].length && end > pos });
    }
  }
  return links;
}
function choose(body: string, links: Link[]) {
  const ids = subjectIds(body);
  if (ids.size > 1) return;
  const eligible = links.filter((l) => {
    const found = subjectIds(`${l.caption} ${basename(l.file)}`);
    if (found.size > 1) return false;
    if (!ids.size) return !found.size || l.exact;
    return [...ids].some((id) => found.has(id));
  });
  // An explicit reference to another frame must not select a neighbouring
  // image in the same message, even if its number appears in the paragraph.
  const matches = links.some((l) => l.exact)
    ? eligible.filter((l) => l.exact)
    : eligible.filter((l) => l.inline && ids.size);
  const files = new Set(matches.map((l) => l.file));
  if (files.size === 1) return matches[0];
}

export async function safeFile(cwd: string, aliases: string[], file: string) {
  let candidate = resolve(file);
  if (!inside(cwd, candidate)) {
    const alias = aliases.find((a) => localPath(a) && inside(a, candidate));
    if (!alias) return;
    // A configured migration junction can only rebase onto this same transcript's cwd.
    const root = await realpath(alias);
    if (relative(root, cwd) !== '' && !inside(cwd, root)) return;
    candidate = resolve(root, relative(alias, candidate));
    if (!inside(root, candidate)) return;
  }
  const actual = await realpath(candidate);
  if (relative(candidate, actual) !== '' || !inside(cwd, actual)) return;
  const stat = await lstat(actual, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return;
  return { actual, stat };
}
type Candidate = NonNullable<Awaited<ReturnType<typeof safeFile>>>;

async function resolveFigures(
  runtime: Runtime,
  owner: KnowledgeOwner,
  detail: KnowledgeEntryDetail,
  hints?: Map<string, FigureHint>
) {
  const entry = detail.entry;
  const refs = new Map((entry.sourceReferences ?? []).map((ref) => [ref.id, ref.contentHash]));
  const files = new Map<string, Candidate>();
  const host = runtime.settings.host;
  if (
    !host ||
    owner.userId !== host.userId ||
    owner.tenantId !== host.tenantId ||
    !entry.edition ||
    entry.historical ||
    entry.needsReview ||
    entry.kind !== 'note'
  )
    return files;
  const sources = new Map<string, Source | undefined>();
  const shown = new Set<string>();
  const aliases = host.figureJunctions ?? [];
  // The interactive frame and comparison already explain these exact upload
  // references. Do not promote the transcript's contact sheet to the lead.
  const explained = new Set(
    entry.edition.paragraphs.flatMap((p) =>
      p.interactive?.kind === 'crop' || p.interactive?.kind === 'compare'
        ? p.citations.map((r) => JSON.stringify([r.id, r.start, r.end]))
        : []
    )
  );
  const resolveRow = async (row: Row) => {
    if (
      row.image ||
      (row.interactive && !['explain', 'budget'].includes(row.interactive.kind)) ||
      row.start < 0 ||
      row.end > detail.markdown.length ||
      row.end <= row.start
    )
      return;
    const body = detail.markdown.slice(row.start, row.end);
    const subject = subjectIds(body).size ? body : (row.figureSubject ?? body);
    const options = new Map<string, { link: Link; source: Source; id: string; key: string }>();
    for (const { id, start, end } of row.citations) {
      if (explained.has(JSON.stringify([id, start, end]))) continue;
      const version = refs.get(id);
      if (!version) continue;
      if (!sources.has(id)) {
        const source = await runtime.library.figureSource(owner, id, version);
        sources.set(id, source);
      }
      const source = sources.get(id);
      if (!source) continue;
      const link = choose(subject, linksAt(source.markdown, start, end));
      if (link && (!options.has(link.file) || link.exact))
        options.set(link.file, { link, source, id, key: JSON.stringify([id, start, end]) });
    }
    const direct = [...options.values()].filter(({ link }) => link.exact);
    const best = direct.length ? direct : [...options.values()];
    if (best.length !== 1) return;
    const [{ link, source, id, key: anchor }] = best;
    const raw = source.cwd.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '');
    if (!localPath(raw)) return;
    const cwd = await approvedTranscriptCwd(raw, owner, host.codexHome, runtime.paths);
    if (!cwd) return;
    const candidate = await safeFile(cwd, aliases, link.file);
    if (!candidate) return;
    const { actual, stat } = candidate;
    if (hints) {
      const [number] = subjectIds(subject);
      hints.set(anchor, { caption: link.caption, ...(number && { subject: number }) });
      return;
    }
    if (shown.has(actual)) return;
    shown.add(actual);
    const key = digest([
      owner.tenantId,
      owner.userId,
      entry.id,
      detail.contentHash,
      id,
      refs.get(id),
      source.rawHash,
      actual,
      stat.dev.toString(),
      stat.ino.toString(),
      stat.ctimeNs.toString(),
      stat.size.toString(),
    ]);
    const attachmentId = `figure-${key}`;
    row.image = { id: entry.id, attachmentId, caption: link.caption };
    files.set(attachmentId, candidate);
  };
  for (const row of entry.edition.paragraphs) await resolveRow(row).catch(() => undefined);
  return files;
}

// Match only the evidence span whose assistant turn carries the selected figure.
// No path or file token leaves this resolver, and the archived case stays unchanged.
export async function linkedFigureHints(
  runtime: Runtime,
  owner: KnowledgeOwner,
  detail: KnowledgeEntryDetail
) {
  const hints = new Map<string, FigureHint>();
  await resolveFigures(runtime, owner, detail, hints);
  return hints;
}

export async function attachLinkedFigures(
  runtime: Runtime,
  owner: KnowledgeOwner,
  detail: KnowledgeEntryDetail
) {
  await resolveFigures(runtime, owner, detail);
}

export async function linkedFigurePreview(
  runtime: Runtime,
  owner: KnowledgeOwner,
  id: string,
  attachmentId: string,
  large: boolean
) {
  if (!/^figure-[a-f0-9]{64}$/.test(attachmentId)) return;
  const detail = await runtime.library.get(owner, id);
  if (!detail) return;
  const match = (await resolveFigures(runtime, owner, detail)).get(attachmentId);
  if (!match) return;
  const { actual, stat } = match;
  const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.ino !== stat.ino ||
      info.dev !== stat.dev ||
      info.ctimeNs !== stat.ctimeNs ||
      info.size !== stat.size
    )
      return;
    const bytes = await handle.readFile();
    // Reject vector formats and extension spoofing before handing data to a decoder.
    if (
      ![
        bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
        bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
        ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)),
        bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
      ].some(Boolean)
    )
      return;
    return await sharp(bytes, { animated: false })
      .rotate()
      .resize({ width: large ? 2800 : 1280, withoutEnlargement: true })
      .webp({ quality: large ? 90 : 82 })
      .toBuffer();
  } finally {
    await handle.close();
  }
}
