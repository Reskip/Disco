import { createHash, randomUUID } from 'node:crypto';
import { constants, type Dirent, type ReadStream, type Stats } from 'node:fs';
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type {
  KnowledgeAttachment,
  KnowledgeEntry,
  KnowledgeEntryDetail,
  KnowledgeGeneration,
  KnowledgeInteractiveBlock,
  KnowledgeLibraryStatus,
  KnowledgeListOptions,
  KnowledgeListResult,
  KnowledgeOrganization,
  KnowledgeOverview,
  KnowledgeOwner,
  KnowledgeParseProjection,
  KnowledgeParseStatus,
  KnowledgeSourceInput,
  KnowledgeSummaryProgress,
} from '@disco/core/types';
import { iconDomain } from '@disco/core/types';
import { category, classified } from './categories.js';
import { activityFor, compareTurns, rebaseEdition } from './conversation-delta.js';
import { iconRequest, readIcons, resolveIcons } from './directory-icons.js';
import { planArticles } from './editorial.js';
import { knowledgeExportGuide } from './export-catalog.js';
import { articleVersion, parseBatch, type StoredBatch } from './hourly-batch.js';
import { overviewFromEntries, summarizeLibrary } from './library-catalog.js';
import {
  hasProcessingIssue,
  materialType,
  noteType,
  organization,
  retryDate,
} from './organization.js';
import { projectTopics, readingInventory, readPlan, resolveTopics } from './reading-topics.js';
import { knowledgeSearchEvidence } from './search.js';
import type { HostAttachmentReference } from './sources.js';
import { queuedProgress } from './summary-queue.js';
import { wikiQuery, wikiQuoteIndex, wikiSnippet } from './wiki-search.js';

interface StoredEntry extends KnowledgeEntry {
  schemaVersion: 1;
  contentHash: string;
  sourceHash: string;
  rawHash?: string;
  indexError?: string;
  diskMtimeMs?: number;
  diskCtimeMs?: number;
  diskSize?: number;
}
interface Tombstone {
  id: string;
  relativePath: string;
  source: string;
  sourceId: string;
  deletedAt: string;
}
type ArticleFailure = { signature: string; message: string; retryAt: string };
type ArticleResume = { signature: string; step: 'revise' | 'review' };
export interface OwnerState {
  resumes: Record<string, ArticleResume>;
  retries: Record<string, ArticleFailure>;
  entries: StoredEntry[];
  tombstones: Tombstone[];
  deferred: Record<string, string>;
  lastReconciledAt?: string;
}

export interface KnowledgeExportFile {
  path: string;
  size: number;
  body: Readable;
}

export interface KnowledgeAttachmentInput {
  name: string;
  bytes?: Uint8Array;
  stream?: AsyncIterable<Uint8Array>;
  mimeType?: string;
  sourceUrl?: string;
}

export interface KnowledgeLibraryOptions {
  previewQueue?: (
    owner: KnowledgeOwner,
    entries: KnowledgeEntry[],
    articles: Array<{
      action: 'write' | 'revise' | 'review';
      title: string;
    }>
  ) => NonNullable<NonNullable<KnowledgeLibraryStatus['processing']>['summary']['queue']>;
  /** Trusted server-only resolver for an existing per-user executor filesystem boundary. */
  ownerRoot?: (owner: KnowledgeOwner) => string;
}

export class KnowledgeConflictError extends Error {
  constructor() {
    super('资料已被修改，请重新打开后再保存。');
    this.name = 'KnowledgeConflictError';
  }
}

const idPattern = /^kb_[a-f0-9]{64}$/;
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
/** Editorial observations live beside the owner's assets. Keep them out of
 * model input and detach them when the picture or the framing changes. */
export function cropCaptionPath(
  article: string,
  block: Extract<KnowledgeInteractiveBlock, { kind: 'crop' }>
) {
  const asset = block.original?.attachmentId;
  if (!idPattern.test(article) || !/^(?:photo-)?[a-f0-9]{64}$/u.test(asset ?? '')) return;
  const version = digest(JSON.stringify([asset, block.origin, block.extent]));
  return `assets/${article}/captions/${version}.md`;
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const exists = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'EEXIST';
const nowAfter = (old?: string) =>
  new Date(Math.max(Date.now(), (Date.parse(old ?? '') || 0) + 1)).toISOString();
const markdownText = (value: string) => value.replace(/^\uFEFF/, '');
const markdownBytes = (value: string) => Buffer.from(`\uFEFF${markdownText(value)}`, 'utf8');
function editedActivity(entry: StoredEntry, markdown: string) {
  const { archived, busy, removed } = entry.conversation ?? {};
  const updated = activityFor(
    { ...entry, markdown, activity: { archived, busy, removed } },
    entry.conversation
  );
  if (updated && updated.fingerprint !== entry.conversation?.fingerprint)
    updated.lastInteractionAt = new Date().toISOString();
  return updated;
}

const internalEntry = (entry: StoredEntry): KnowledgeEntry => {
  const {
    schemaVersion: _schema,
    contentHash: _hash,
    sourceHash: _sourceHash,
    rawHash: _rawHash,
    indexError: _error,
    diskMtimeMs: _mtime,
    diskCtimeMs: _ctime,
    diskSize: _diskSize,
    ...result
  } = entry;
  return {
    ...result,
    materialType: materialType(result),
    organization: organization(result),
    indexMessage: result.indexMessage ?? _error,
  };
};

const publicEntry = (entry: StoredEntry) => classified(internalEntry(entry));

/**
 * Operator-managed local storage, scoped to a trusted tenant AND user on every call.
 * Markdown, JSONL and metadata are authoritative; there is no irreplaceable index.
 * No path supplied by a user or metadata may cross a symbolic link / junction.
 */
export class KnowledgeLibrary {
  readonly root: string;
  private static readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    root: string,
    private readonly options: KnowledgeLibraryOptions = {}
  ) {
    if (!isAbsolute(root)) throw new Error('知识库路径必须是绝对路径。');
    this.root = resolve(root);
  }

  ownerPath(owner: KnowledgeOwner): string {
    if (!owner.tenantId?.trim() || !owner.userId?.trim()) throw new Error('缺少知识库归属。');
    if (this.options.ownerRoot) {
      if (
        [owner.tenantId, owner.userId].some(
          (value) => /[\\/:\0]/.test(value) || value === '.' || value === '..'
        )
      )
        throw new Error('知识库归属编号无效。');
      const target = this.options.ownerRoot(owner);
      if (!isAbsolute(target)) throw new Error('知识库用户路径必须是绝对路径。');
      return resolve(target);
    }
    return join(this.root, 'tenants', digest(owner.tenantId), 'users', digest(owner.userId));
  }

  entryId(owner: KnowledgeOwner, source: string, sourceId: string): string {
    return `kb_${digest(JSON.stringify([owner.tenantId, owner.userId, source, sourceId]))}`;
  }

  private safePath(base: string, file: string): string {
    if (
      !file ||
      file.includes('\\') ||
      file.includes(':') ||
      isAbsolute(file) ||
      file.split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      throw new Error('知识库文件路径无效。');
    }
    const target = resolve(base, file);
    const rel = relative(base, target);
    if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))
      throw new Error('知识库文件超出允许范围。');
    return target;
  }

  /** Check every ancestor, including the configured root, rather than realpath alone. */
  private async assertSafe(target: string): Promise<void> {
    const absolute = resolve(target);
    let current = parse(absolute).root;
    for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
      current = join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink())
          throw new Error('知识库不允许符号链接或目录联接。');
      } catch (error) {
        if (absent(error)) return;
        throw error;
      }
    }
  }

  private async ensureDir(target: string): Promise<void> {
    await this.assertSafe(target);
    await mkdir(target, { recursive: true });
    await this.assertSafe(target);
  }

  private async read(base: string, file: string): Promise<Buffer | null> {
    const target = this.safePath(base, file);
    await this.assertSafe(target);
    let handle: FileHandle | undefined;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!(await handle.stat()).isFile()) throw new Error('知识库文件类型无效。');
      return await handle.readFile();
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    } finally {
      await handle?.close();
    }
  }

  private async readStream(
    base: string,
    file: string
  ): Promise<{ body: ReadStream; size: number } | null> {
    const target = this.safePath(base, file);
    await this.assertSafe(target);
    let handle: FileHandle | undefined;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('知识库文件类型无效。');
      return { body: handle.createReadStream({ autoClose: true }), size: stat.size };
    } catch (error) {
      await handle?.close();
      if (absent(error)) return null;
      throw error;
    }
  }

  private async atomicWrite(
    base: string,
    file: string,
    content: string | Uint8Array,
    expectedMarkdownHash?: string | null
  ): Promise<void> {
    const target = this.safePath(base, file);
    await this.ensureDir(dirname(target));
    await this.assertSafe(target);
    const temporary = `${target}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await this.assertSafe(target);
      if (expectedMarkdownHash !== undefined) {
        const current = await this.read(base, file);
        const currentHash = current ? digest(markdownText(current.toString('utf8'))) : null;
        if (currentHash !== expectedMarkdownHash) throw new KnowledgeConflictError();
      }
      await rename(temporary, target);
    } finally {
      await unlink(temporary).catch((error) => {
        if (!absent(error)) throw error;
      });
    }
  }

  private async removeFile(base: string, file: string): Promise<void> {
    const target = this.safePath(base, file);
    await this.assertSafe(target);
    await unlink(target).catch((error) => {
      if (!absent(error)) throw error;
    });
  }

  private async files(base: string, subdirectory: string): Promise<string[]> {
    const target = this.safePath(base, subdirectory);
    await this.assertSafe(target);
    let children: Dirent[];
    try {
      children = await readdir(target, { withFileTypes: true });
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
    const results: string[] = [];
    for (const child of children) {
      if (child.isSymbolicLink()) throw new Error('知识库不允许符号链接或目录联接。');
      const file = `${subdirectory}/${child.name}`;
      if (child.isDirectory()) results.push(...(await this.files(base, file)));
      else if (child.isFile()) results.push(file);
    }
    return results;
  }

  private async initialize(owner: KnowledgeOwner): Promise<string> {
    const base = this.ownerPath(owner);
    await this.ensureDir(join(base, '.library'));
    // Resolving both roots also catches differently cased or substituted mount paths.
    const root = await realpath(this.options.ownerRoot ? base : this.root);
    const actual = await realpath(base);
    const rel = relative(root, actual);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new Error('知识库归属路径无效。');
    const identity = await this.read(base, '.library/owner.json');
    if (identity) {
      const stored = JSON.parse(identity.toString('utf8')) as KnowledgeOwner;
      if (stored.tenantId !== owner.tenantId || stored.userId !== owner.userId)
        throw new Error('知识库归属不匹配。');
    } else {
      await this.atomicWrite(
        base,
        '.library/owner.json',
        JSON.stringify({ schemaVersion: 1, ...owner }, null, 2)
      );
    }
    return base;
  }

  /** The file lock coordinates multiple library instances/processes; dead PID locks recover on restart. */
  private async lock(base: string): Promise<() => Promise<void>> {
    const path = this.safePath(base, '.library/write.lock');
    const nonce = randomUUID();
    const deadline = Date.now() + 30_000;
    while (true) {
      await this.assertSafe(path);
      try {
        const candidate = `.library/lock-${nonce}.tmp`;
        const candidatePath = this.safePath(base, candidate);
        const handle = await open(candidatePath, 'wx', 0o600);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        // Publishing a complete inode avoids an unrecoverable empty lock after a process crash.
        try {
          await link(candidatePath, path);
        } finally {
          await this.removeFile(base, candidate);
        }
        return async () => {
          const lock = await this.read(base, '.library/write.lock');
          if (lock && (JSON.parse(lock.toString('utf8')) as { nonce: string }).nonce === nonce)
            await this.removeFile(base, '.library/write.lock');
        };
      } catch (error) {
        if (!exists(error)) throw error;
        const lock = await this.read(base, '.library/write.lock');
        if (lock?.length) {
          const { pid } = JSON.parse(lock.toString('utf8')) as { pid: number };
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('知识库锁文件无效。');
          try {
            process.kill(pid, 0);
          } catch (pidError) {
            if ((pidError as NodeJS.ErrnoException).code === 'ESRCH') {
              await this.removeFile(base, '.library/write.lock');
              continue;
            }
          }
        }
        if (Date.now() >= deadline) throw new Error('知识库正在处理其他操作，请稍后重试。');
        await new Promise((done) => setTimeout(done, 25));
      }
    }
  }

  private async exclusive<T>(
    owner: KnowledgeOwner,
    task: (base: string) => Promise<T>
  ): Promise<T> {
    const key = this.ownerPath(owner);
    const previous = KnowledgeLibrary.queues.get(key) ?? Promise.resolve();
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        const base = await this.initialize(owner);
        const release = await this.lock(base);
        try {
          await this.recover(base);
          return await task(base);
        } finally {
          await release();
        }
      });
    KnowledgeLibrary.queues.set(key, operation);
    try {
      return await operation;
    } finally {
      if (KnowledgeLibrary.queues.get(key) === operation) KnowledgeLibrary.queues.delete(key);
    }
  }

  private validateEntry(entry: StoredEntry): StoredEntry {
    if (
      entry.schemaVersion !== 1 ||
      !idPattern.test(entry.id) ||
      !['disco', 'codex', 'manual'].includes(entry.source) ||
      !['conversation', 'document', 'note'].includes(entry.kind) ||
      typeof entry.sourceId !== 'string' ||
      typeof entry.contentHash !== 'string'
    )
      throw new Error('知识库元数据无效。');
    if (!/^(conversations|documents|notes)\/.+\.md$/i.test(entry.relativePath))
      throw new Error('知识库 Markdown 路径无效。');
    this.safePath(this.root, entry.relativePath);
    return entry;
  }

  private async metadata(base: string, id: string): Promise<StoredEntry | null> {
    if (!idPattern.test(id)) return null;
    const bytes = await this.read(base, `.library/entries/${id}.json`);
    if (!bytes) return null;
    const entry = this.validateEntry(JSON.parse(bytes.toString('utf8')) as StoredEntry);
    if (entry.id !== id) throw new Error('知识库编号不匹配。');
    return entry;
  }

  private async deletedEntries(base: string): Promise<Tombstone[]> {
    const tombstoneBytes = await this.read(base, '.library/tombstones.json');
    const tombstones = tombstoneBytes
      ? (JSON.parse(tombstoneBytes.toString('utf8')) as Tombstone[])
      : [];
    if (
      !Array.isArray(tombstones) ||
      tombstones.some(
        (item) =>
          !idPattern.test(item.id) ||
          !/^(conversations|documents|notes)\/.+\.md$/i.test(item.relativePath)
      )
    )
      throw new Error('知识库删除记录无效。');
    return tombstones;
  }

  private async state(base: string): Promise<OwnerState> {
    const tombstones = await this.deletedEntries(base);
    const deleted = new Set(tombstones.map((item) => item.id));
    const entries: StoredEntry[] = [];
    const files = (await this.files(base, '.library/entries')).filter((file) =>
      file.endsWith('.json')
    );
    // Bound filesystem work without caching away external edits or bypassing safe reads.
    for (let offset = 0; offset < files.length; offset += 8) {
      const batch = await Promise.allSettled(
        files.slice(offset, offset + 8).map(async (file) => {
          const value = await this.read(base, file);
          return value
            ? this.validateEntry(JSON.parse(value.toString('utf8')) as StoredEntry)
            : null;
        })
      );
      // Every in-flight read must settle before an error releases the owner lock.
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value && !deleted.has(result.value.id)) entries.push(result.value);
      }
    }
    // Never persist this projection. A changed source or removed case revokes a
    // generated draft before pagination, search, and indexing can see it.
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (const entry of entries) {
      if (!entry.edition) continue;
      if (
        entry.sourceReferences?.some((ref) => {
          const source = byId.get(ref.id);
          return !source || source.historical || source.contentHash !== ref.contentHash;
        }) ||
        entry.edition.caseIds?.some((id) => {
          const c = byId.get(id);
          return !c || c.historical || !c.edition?.paragraphs.length;
        })
      )
        entry.needsReview = true;
    }
    const reconciliation = await this.read(base, '.library/reconciled.json');
    return {
      entries,
      tombstones,
      retries: await this.articleFailures(base),
      resumes: await this.articleResumes(base),
      deferred: await this.articleDeferrals(base),
      lastReconciledAt: reconciliation
        ? (JSON.parse(reconciliation.toString('utf8')) as { at: string }).at
        : undefined,
    };
  }

  private async save(base: string, entry: StoredEntry): Promise<void> {
    delete entry.needsReview;
    await this.atomicWrite(
      base,
      `.library/entries/${entry.id}.json`,
      JSON.stringify(entry, null, 2)
    );
  }

  /** A crash between Markdown replacement and metadata commit is completed without overwriting edits. */
  private async recover(base: string): Promise<void> {
    for (const file of await this.files(base, '.library/pending')) {
      if (!file.endsWith('.json')) continue;
      const bytes = await this.read(base, file);
      if (!bytes) continue;
      const entry = this.validateEntry(JSON.parse(bytes.toString('utf8')) as StoredEntry);
      const content = await this.read(base, entry.relativePath);
      if (content && digest(markdownText(content.toString('utf8'))) === entry.contentHash)
        await this.save(base, entry);
      await this.removeFile(base, file);
    }
  }

  private async writeMarkdown(
    base: string,
    entry: StoredEntry,
    markdown: string,
    expectedHash: string | null
  ): Promise<void> {
    await this.atomicWrite(
      base,
      `.library/pending/${entry.id}.json`,
      JSON.stringify(entry, null, 2)
    );
    try {
      await this.atomicWrite(base, entry.relativePath, markdownBytes(markdown), expectedHash);
    } catch (error) {
      await this.removeFile(base, `.library/pending/${entry.id}.json`);
      throw error;
    }
    await this.save(base, entry);
    await this.removeFile(base, `.library/pending/${entry.id}.json`);
  }

  private async archiveRevision(base: string, entry: StoredEntry, markdown: string): Promise<void> {
    const hash = digest(markdown);
    const path = `revisions/${entry.id}/${hash}.md`;
    if (!(await this.read(base, path))) await this.atomicWrite(base, path, markdownBytes(markdown));
  }

  private async tombstone(base: string, entry: StoredEntry): Promise<void> {
    const tombstones = await this.deletedEntries(base);
    if (!tombstones.some((item) => item.id === entry.id)) {
      tombstones.push({
        id: entry.id,
        relativePath: entry.relativePath,
        source: entry.source,
        sourceId: entry.sourceId,
        deletedAt: new Date().toISOString(),
      });
      // Persist suppression before deleting bytes so an interrupted deletion cannot resurrect content.
      await this.atomicWrite(base, '.library/tombstones.json', JSON.stringify(tombstones, null, 2));
    }
    await this.eraseEntryFiles(base, entry.id, entry.relativePath);
  }

  private async eraseEntryFiles(base: string, id: string, markdownPath: string): Promise<void> {
    for (const path of [
      markdownPath,
      `sources/${id}.md`,
      `sources/${id}.jsonl`,
      `.library/entries/${id}.json`,
      `.library/pending/${id}.json`,
      `.library/references/${id}.json`,
      `.library/rollouts/${id}.json`,
      ...(await this.files(base, `revisions/${id}`)),
      ...(await this.files(base, `assets/${id}`)),
    ])
      await this.removeFile(base, path);
  }

  private async refreshEntry(
    base: string,
    entry: StoredEntry
  ): Promise<KnowledgeEntryDetail | null> {
    const before = await this.markdownStat(base, entry);
    const bytes = await this.read(base, entry.relativePath);
    if (!bytes) {
      await this.tombstone(base, entry);
      return null;
    }
    const markdown = markdownText(bytes.toString('utf8'));
    const hash = digest(markdown);
    const after = await this.markdownStat(base, entry);
    const stampChanged = !this.sameStamp(entry, after);
    const changed = hash !== entry.contentHash;
    if (hash !== entry.contentHash) {
      if (!entry.humanEdited) {
        const original = await this.read(base, `sources/${entry.id}.md`);
        if (original)
          await this.archiveRevision(base, entry, markdownText(original.toString('utf8')));
      }
      entry.contentHash = hash;
      if (entry.kind === 'conversation') entry.conversation = editedActivity(entry, markdown);
      entry.humanEdited = true;
      entry.emptyConversation = undefined;
      if (entry.edition)
        entry.edition = {
          ...entry.edition,
          wikiHtml: undefined,
          wikiCitations: undefined,
          paragraphs: [],
        };
      entry.summaryDisposition = undefined;
      entry.summaryReason = undefined;
      entry.summaryProgress = undefined;
      entry.summaryAttemptedAt = undefined;
      entry.summaryMessage = undefined;
      entry.summaryRetryAt = undefined;
      entry.updatedAt = nowAfter(entry.updatedAt);
      entry.sizeBytes = Buffer.byteLength(markdown);
      entry.indexStatus = 'pending';
      entry.indexRetryAt = undefined;
      entry.indexMessage = undefined;
      entry.indexError = undefined;
      entry.indexAttempts = undefined;
      entry.organization = { ...organization(entry), summary: undefined, state: 'reviewed' };
      if (entry.generation) entry.generation = { state: 'complete', message: '已由用户接管编辑' };
      const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (heading) entry.title = heading;
      await this.archiveRevision(base, entry, markdown);
    }
    if (
      before &&
      after &&
      before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs &&
      before.size === after.size
    ) {
      entry.diskMtimeMs = after.mtimeMs;
      entry.diskCtimeMs = after.ctimeMs;
      entry.diskSize = after.size;
    } else {
      // A direct editor changed the file while it was read; make the next scan retry it.
      delete entry.diskMtimeMs;
      delete entry.diskCtimeMs;
      delete entry.diskSize;
    }
    if (changed || stampChanged) await this.save(base, entry);
    return { entry: publicEntry(entry), markdown, contentHash: hash };
  }

  private async markdownStat(base: string, entry: StoredEntry): Promise<Stats | null> {
    const path = this.safePath(base, entry.relativePath);
    await this.assertSafe(path);
    try {
      const stat = await lstat(path);
      if (!stat.isFile()) throw new Error('知识库 Markdown 文件类型无效。');
      return stat;
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    }
  }

  private sameStamp(entry: StoredEntry, stat: Stats | null): boolean {
    return (
      stat !== null &&
      entry.diskMtimeMs === stat.mtimeMs &&
      entry.diskCtimeMs === stat.ctimeMs &&
      entry.diskSize === stat.size
    );
  }

  async upsertSource(
    owner: KnowledgeOwner,
    input: KnowledgeSourceInput
  ): Promise<KnowledgeEntryDetail | null> {
    if (
      !input.sourceId ||
      !['disco', 'codex', 'manual'].includes(input.source) ||
      !['conversation', 'document', 'note'].includes(input.kind)
    )
      throw new Error('知识库来源无效。');
    return this.exclusive(owner, async (base) => {
      const id = this.entryId(owner, input.source, input.sourceId);
      const deleted = new Set((await this.deletedEntries(base)).map((item) => item.id));
      if (deleted.has(id)) return null;
      for (const expected of input.expectedSources ?? []) {
        if (deleted.has(expected.id)) return null;
        const source = await this.metadata(base, expected.id);
        if (
          !source ||
          !(await this.refreshEntry(base, source)) ||
          source.contentHash !== expected.contentHash ||
          (expected.updatedAt !== undefined && source.updatedAt !== expected.updatedAt) ||
          (input.edition && source.historical)
        )
          return null;
      }
      let entry = await this.metadata(base, id);
      if (
        input.expectedAttachmentId &&
        entry?.attachments?.at(-1)?.id !== input.expectedAttachmentId
      )
        return null;
      let current: KnowledgeEntryDetail | null = null;
      if (entry) {
        current = await this.refreshEntry(base, entry);
        if (!current) return null;
        // A human-owned note is one coherent artifact: protect its readable text,
        // provenance, metadata and raw generation record together.
        if (
          entry.kind === 'note' &&
          input.automated &&
          (entry.humanEdited || (entry.edition && entry.organization?.state === 'reviewed'))
        )
          return current;
      }
      const markdown = markdownText(input.markdown);
      const emptyConversation =
        (!entry?.humanEdited &&
          input.kind === 'conversation' &&
          input.source === 'disco' &&
          input.rawContent?.trim() === '') ||
        undefined;
      const contentHash = digest(markdown);
      const priorActivity =
        entry?.conversation ??
        (current
          ? activityFor({
              ...input,
              markdown: current.markdown,
              sourceUpdatedAt: current.entry.sourceUpdatedAt,
            })
          : undefined);
      const conversation = activityFor(
        { ...input, markdown: entry?.humanEdited && current ? current.markdown : markdown },
        priorActivity
      );
      const keepReceipt =
        !!conversation &&
        priorActivity?.fingerprint === conversation.fingerprint &&
        current &&
        current.contentHash === current.entry.summaryContentHash;
      const rawHash = input.rawContent === undefined ? entry?.rawHash : digest(input.rawContent);
      const derivedFrom =
        entry?.humanEdited && entry.derivedFrom
          ? entry.derivedFrom
          : (input.derivedFrom ?? entry?.derivedFrom);
      const sourceVersion = input.sourceVersion ?? entry?.sourceVersion;
      const sourceReferences = entry?.humanEdited
        ? entry.sourceReferences
        : (input.sourceReferences ?? entry?.sourceReferences);
      const grouping = entry?.humanEdited
        ? entry.organization
        : (input.organization ?? entry?.organization);
      const attachments = [...(entry?.attachments ?? [])];
      for (const candidate of input.attachments ?? []) {
        const previous = attachments.find(
          (item) =>
            (candidate.id && item.id === candidate.id) ||
            (candidate.sourceUrl && item.sourceUrl === candidate.sourceUrl) ||
            (item.name === candidate.name && item.sizeBytes === candidate.sizeBytes)
        );
        if (!previous) attachments.push(candidate);
      }
      if (
        entry &&
        entry.sourceHash === contentHash &&
        entry.emptyConversation === emptyConversation &&
        JSON.stringify(entry.conversation) === JSON.stringify(conversation) &&
        entry.rawHash === rawHash &&
        (entry.humanEdited || entry.title === input.title) &&
        entry.sourceUpdatedAt === input.sourceUpdatedAt &&
        entry.sourceUrl === input.sourceUrl &&
        (input.parentSourceId === undefined || entry.parentSourceId === input.parentSourceId) &&
        (!input.edition ||
          (!entry.historical && JSON.stringify(entry.edition) === JSON.stringify(input.edition))) &&
        JSON.stringify(entry.derivedFrom) === JSON.stringify(derivedFrom) &&
        JSON.stringify(entry.sourceReferences) === JSON.stringify(sourceReferences) &&
        JSON.stringify(entry.sourceVersion) === JSON.stringify(sourceVersion) &&
        (input.titleProjectionVersion === undefined ||
          entry.titleProjectionVersion === input.titleProjectionVersion) &&
        (input.summaryFormatVersion === undefined ||
          entry.summaryFormatVersion === input.summaryFormatVersion) &&
        JSON.stringify(entry.organization) === JSON.stringify(grouping) &&
        JSON.stringify(entry.generation) === JSON.stringify(input.generation ?? entry.generation) &&
        JSON.stringify(attachments) === JSON.stringify(entry.attachments ?? [])
      )
        return current;
      const relativePath =
        entry?.relativePath ??
        `${input.kind === 'conversation' ? 'conversations' : input.kind === 'document' ? 'documents' : 'notes'}/${id}.md`;
      // An interrupted first import or a directly created file must not be overwritten blindly.
      const existing = entry ? null : await this.read(base, relativePath);
      const preserved =
        current?.markdown ?? (existing ? markdownText(existing.toString('utf8')) : null);
      const humanEdited =
        entry?.humanEdited ??
        ((input.source === 'manual' && input.kind === 'note' && !derivedFrom && !input.automated) ||
          existing !== null);
      const body = humanEdited && preserved !== null ? preserved : markdown;
      const now = nowAfter(entry?.updatedAt);
      entry = {
        schemaVersion: 1,
        id,
        title: entry?.humanEdited ? entry.title : input.title.trim() || '未命名资料',
        kind: input.kind,
        source: input.source,
        sourceId: input.sourceId,
        parentSourceId: input.parentSourceId ?? entry?.parentSourceId,
        edition: input.edition ?? entry?.edition,
        createdAt: entry?.createdAt ?? now,
        updatedAt: now,
        relativePath,
        humanEdited,
        sizeBytes: Buffer.byteLength(body),
        contentHash: digest(body),
        sourceHash: contentHash,
        rawHash,
        indexStatus:
          !input.edition && entry?.contentHash === digest(body) ? entry.indexStatus : 'pending',
        sourceUpdatedAt: input.sourceUpdatedAt,
        sourceUrl: input.sourceUrl,
        attachments: attachments.length ? attachments : undefined,
        derivedFrom,
        sourceReferences,
        conversation,
        summaryContentHash: keepReceipt ? digest(body) : entry?.summaryContentHash,
        emptyConversation: humanEdited ? undefined : emptyConversation,
        summaryMode: input.summaryMode ?? entry?.summaryMode,
        summaryFormatVersion: input.summaryFormatVersion ?? entry?.summaryFormatVersion,
        sourceVersion,
        titleProjectionVersion: input.titleProjectionVersion ?? entry?.titleProjectionVersion,
        parseStatus: entry?.parseStatus,
        parseMessage: entry?.parseMessage,
        parseAttempts: entry?.parseAttempts,
        parseRetryAt: entry?.parseRetryAt,
        parseRetryable: entry?.parseRetryable,
        parseProjection: entry?.parseProjection,
        organization: grouping,
        generation: entry?.humanEdited ? entry.generation : (input.generation ?? entry?.generation),
        indexMessage: entry?.contentHash === digest(body) ? entry.indexMessage : undefined,
        indexAttempts: entry?.contentHash === digest(body) ? entry.indexAttempts : undefined,
        indexRetryAt: entry?.contentHash === digest(body) ? entry.indexRetryAt : undefined,
        summaryMessage: entry?.contentHash === digest(body) ? entry?.summaryMessage : undefined,
        summaryAttempts: entry?.contentHash === digest(body) ? entry?.summaryAttempts : undefined,
        summaryRetryAt: entry?.contentHash === digest(body) ? entry?.summaryRetryAt : undefined,
        summaryProgress: entry?.contentHash === digest(body) ? entry?.summaryProgress : undefined,
        summaryAttemptedAt:
          entry?.contentHash === digest(body) ? entry?.summaryAttemptedAt : undefined,
        summaryDisposition:
          keepReceipt || entry?.contentHash === digest(body)
            ? entry?.summaryDisposition
            : undefined,
        summaryReason:
          keepReceipt || entry?.contentHash === digest(body) ? entry?.summaryReason : undefined,
        historical: input.edition ? undefined : entry?.historical,
      };
      if (input.rawContent !== undefined)
        await this.atomicWrite(base, `sources/${id}.jsonl`, input.rawContent);
      // Preserve the newest source separately even when its readable rendition was manually edited.
      await this.atomicWrite(base, `sources/${id}.md`, markdownBytes(markdown));
      if (current && current.markdown !== body)
        await this.archiveRevision(base, entry, current.markdown);
      if (humanEdited && preserved !== null) await this.save(base, entry);
      else await this.writeMarkdown(base, entry, body, current?.contentHash ?? null);
      if (
        input.kind === 'conversation' &&
        current?.markdown &&
        !humanEdited &&
        !current.entry.historical &&
        !current.entry.humanEdited &&
        current.markdown !== body
      ) {
        const { translate } = compareTurns(current.markdown, body);
        const append =
          body.startsWith(current.markdown) &&
          /^\s*## (user|assistant) · /u.test(body.slice(current.markdown.length));
        const { entries } = await this.state(base);
        for (const note of entries) {
          if (
            !note.edition ||
            note.historical ||
            note.humanEdited ||
            note.organization?.state === 'reviewed'
          )
            continue;
          const source = note.sourceReferences?.find((ref) => ref.id === id);
          if (!source || source.contentHash !== current.contentHash) continue;
          const edition = rebaseEdition(note.edition, id, (ref) =>
            append && ref.start >= 0 && ref.end > ref.start && ref.end <= current.markdown.length
              ? ref
              : translate(ref)
          );
          if (!edition) continue;
          note.edition = edition;
          source.title = entry.title;
          source.contentHash = entry.contentHash;
          await this.save(base, note);
        }
      }
      return { entry: publicEntry(entry), markdown: body, contentHash: entry.contentHash };
    });
  }

  async get(
    owner: KnowledgeOwner,
    id: string,
    forReader = false
  ): Promise<KnowledgeEntryDetail | null> {
    return this.exclusive(owner, (base) => this.readDetail(base, id, forReader));
  }

  /** Only the verified, unedited conversation projection and its own session header.
   * Do not scan the potentially multi-GB tool transcript on a reading request. */
  async figureSource(owner: KnowledgeOwner, id: string, version: string) {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return;
      const e = await this.metadata(base, id);
      if (
        e?.source !== 'codex' ||
        e.kind !== 'conversation' ||
        e.humanEdited ||
        e.historical ||
        e.contentHash !== version ||
        e.sourceHash !== version ||
        e.sourceVersion?.kind !== 'codex-sqlite' ||
        e.rawHash !== e.sourceVersion.sha256 ||
        this.entryId(owner, e.source, e.sourceId) !== id
      )
        return;
      const bytes = await this.read(base, e.relativePath);
      if (!bytes) return;
      const markdown = markdownText(bytes.toString('utf8'));
      if (digest(markdown) !== version) return;
      const target = this.safePath(base, `sources/${id}.jsonl`);
      await this.assertSafe(target);
      const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== e.sourceVersion.byteLength) return;
        const header = Buffer.alloc(64 * 1024);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        const end = header.subarray(0, bytesRead).indexOf(10);
        if (end < 0) return;
        const meta = JSON.parse(header.toString('utf8', 0, end));
        if (
          meta?.type !== 'session_meta' ||
          meta.payload?.historySource !== 'codex-sqlite' ||
          meta.payload.id !== e.sourceId ||
          typeof meta.payload.cwd !== 'string'
        )
          return;
        return { markdown, cwd: meta.payload.cwd as string, rawHash: e.rawHash };
      } finally {
        await file.close();
      }
    });
  }

  private async applyCropCaptions(base: string, entry: KnowledgeEntry) {
    if (entry.edition?.kind !== 'article') return;
    for (const row of entry.edition.paragraphs) {
      const block = row.interactive;
      if (block?.kind !== 'crop' || block.version !== 1) continue;
      const file = cropCaptionPath(entry.id, block);
      if (!file) continue;
      const bytes = await this.read(base, file).catch(() => null);
      const note = bytes && markdownText(bytes.toString('utf8')).trim();
      if (!note || /[\p{Cc}<>]|[a-z]:[\\/]|:\/\//iu.test(note)) continue;
      // Text only. Never treat a reviewer's caption as Markdown or commands.
      row.interactive = { ...block, caption: [note, block.caption].filter(Boolean).join(' ') };
    }
  }

  private async readDetail(
    base: string,
    id: string,
    forReader = false
  ): Promise<KnowledgeEntryDetail | null> {
    if ((await this.deletedEntries(base)).some((item) => item.id === id)) return null;
    const entry = await this.metadata(base, id);
    const detail = entry ? await this.refreshEntry(base, entry) : null;
    if (!detail) return null;
    const references = new Map(
      (detail.entry.sourceReferences ?? []).map((item) => [item.id, item])
    );
    const derived = detail.entry.derivedFrom;
    const ids = new Set([
      ...references.keys(),
      ...(organization(detail.entry).sourceEntryIds ?? []),
      ...(derived ? [derived.entryId] : []),
    ]);
    // Reader-only metadata must never alter the stored dependency graph or re-enter drafting.
    const edition =
      forReader && detail.entry.edition ? structuredClone(detail.entry.edition) : undefined;
    if (edition) {
      detail.entry.edition = edition;
      await this.applyCropCaptions(base, detail.entry);
    }
    detail.sources = [];
    const deleted = new Set((await this.deletedEntries(base)).map((item) => item.id));
    for (const sourceId of ids) {
      const reference = references.get(sourceId);
      let source = deleted.has(sourceId) ? null : await this.metadata(base, sourceId);
      if (entry?.edition && source?.historical) source = null;
      if (source) {
        // Only changed sources need their full Markdown read and hashed. This
        // also notices direct file edits before the next background reconcile.
        const info = await this.markdownStat(base, source);
        if (!info) source = null;
        else if (!this.sameStamp(source, info) && !(await this.refreshEntry(base, source)))
          source = null;
      }
      const baseline =
        reference?.contentHash ?? (derived?.entryId === sourceId ? derived.contentHash : undefined);
      if (edition && source && baseline === source.contentHash) {
        const refs = edition.paragraphs.flatMap((p) =>
          p.citations.filter((r) => r.id === sourceId)
        );
        if (refs.length) {
          const bytes = await this.read(base, source.relativePath);
          const original = bytes && markdownText(bytes.toString('utf8'));
          if (original && digest(original) === baseline) {
            const headers = [
              ...original.matchAll(/^## (user|assistant) · \d{4}-\d\d-\d\dT[^\n]*$/gmu),
            ];
            let message = -1;
            refs.sort((a, b) => a.start - b.start);
            for (const ref of refs) {
              while (message + 1 < headers.length && headers[message + 1].index <= ref.start)
                message++;
              if (message >= 0 && ref.end <= (headers[message + 1]?.index ?? original.length))
                ref.speaker = headers[message][1] === 'user' ? 'user' : 'assistant';
              if (ref.start < 0 || ref.end <= ref.start || ref.end > original.length) continue;
              const quote = original.slice(ref.start, ref.end).trim().replace(/\s+/gu, ' ');
              if (quote) ref.textHash = digest(quote);
            }
          }
        }
      }
      detail.sources.push({
        id: sourceId,
        title: source?.title ?? reference?.title ?? '原始资料已删除',
        kind: source?.kind,
        available: Boolean(source),
        revisionStatus: !source
          ? 'deleted'
          : !baseline
            ? 'unknown'
            : baseline === source.contentHash
              ? 'current'
              : 'changed',
      });
    }
    if (entry?.edition) {
      if (edition?.wikiCitations) {
        const refs = new Map(
          edition.paragraphs.flatMap((p) =>
            p.citations.map((c) => [[c.id, c.start, c.end].join('/'), c] as const)
          )
        );
        for (const [key, c] of Object.entries(edition.wikiCitations)) {
          const verified = refs.get([c.id, c.start, c.end].join('/'));
          if (!verified?.textHash) return null;
          edition.wikiCitations[key] = verified;
        }
      }
      let obsolete = detail.sources.some((s) => s.revisionStatus !== 'current');
      const studies: string[] = [];
      for (const caseId of entry.edition.caseIds ?? []) {
        const c = deleted.has(caseId) ? null : await this.metadata(base, caseId);
        if (
          !c ||
          c.historical ||
          !(await this.refreshEntry(base, c)) ||
          !c.edition?.paragraphs.length
        )
          obsolete = true;
        else if (
          !c.needsReview &&
          (c.humanEdited || c.organization?.state === 'reviewed' || c.edition.caseStudy)
        )
          studies.push(caseId);
      }
      if (edition?.caseIds) edition.caseIds = studies;
      if (obsolete) {
        if (!entry.humanEdited) return null;
        detail.entry.needsReview = true;
      }
    }
    return detail;
  }

  async edit(
    owner: KnowledgeOwner,
    id: string,
    markdown: string,
    expectedUpdatedAt?: string,
    title?: string,
    grouping?: KnowledgeOrganization
  ): Promise<KnowledgeEntryDetail | null> {
    if (title !== undefined && !title.trim()) throw new Error('资料标题不能为空。');
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return null;
      const entry = await this.metadata(base, id);
      if (!entry) return null;
      const current = await this.refreshEntry(base, entry);
      if (!current) return null;
      if (expectedUpdatedAt && entry.updatedAt !== expectedUpdatedAt)
        throw new KnowledgeConflictError();
      const body = markdownText(markdown);
      await this.archiveRevision(base, entry, current.markdown);
      entry.contentHash = digest(body);
      if (entry.kind === 'conversation' && body !== current.markdown)
        entry.conversation = editedActivity(entry, body);
      entry.updatedAt = nowAfter(entry.updatedAt);
      entry.sizeBytes = Buffer.byteLength(body);
      entry.humanEdited = true;
      entry.emptyConversation = undefined;
      if (entry.edition && body !== current.markdown)
        entry.edition = {
          ...entry.edition,
          wikiHtml: undefined,
          wikiCitations: undefined,
          paragraphs: [],
        };
      entry.summaryDisposition = undefined;
      entry.summaryReason = undefined;
      entry.summaryProgress = undefined;
      entry.summaryAttemptedAt = undefined;
      entry.summaryMessage = undefined;
      entry.summaryRetryAt = undefined;
      if (title !== undefined) entry.title = title.trim();
      entry.organization = grouping
        ? {
            ...grouping,
            sourceEntryIds: grouping.sourceEntryIds ?? organization(entry).sourceEntryIds,
          }
        : { ...organization(entry), state: 'reviewed' };
      if (body !== current.markdown) entry.organization.summary = undefined;
      if (entry.generation) entry.generation = { state: 'complete', message: '已由用户接管编辑' };
      entry.indexStatus = 'pending';
      entry.indexRetryAt = undefined;
      entry.indexAttempts = undefined;
      entry.indexMessage = undefined;
      entry.indexError = undefined;
      await this.writeMarkdown(base, entry, body, current.contentHash);
      await this.archiveRevision(base, entry, body);
      return { entry: publicEntry(entry), markdown: body, contentHash: entry.contentHash };
    });
  }

  async remove(
    owner: KnowledgeOwner,
    id: string,
    options?: { derivedOnly: boolean }
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (!entry) return false;
      if (options?.derivedOnly) {
        // A Markdown editor can take ownership after the background scan.
        if (
          !entry.derivedFrom ||
          !(await this.refreshEntry(base, entry)) ||
          entry.humanEdited ||
          organization(entry).state === 'reviewed'
        )
          return false;
      }
      await this.tombstone(base, entry);
      return true;
    });
  }

  async list(
    owner: KnowledgeOwner,
    options: KnowledgeListOptions = {}
  ): Promise<KnowledgeListResult> {
    return this.exclusive(owner, async (base) =>
      this.listFromState(base, await this.state(base), options)
    );
  }

  /** Multiple terms share one owner-scoped read. Each list is already scored in full. */
  async findEntries(
    owner: KnowledgeOwner,
    queries: readonly (string | undefined)[],
    title: string | undefined,
    limit: number
  ) {
    return this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const found = new Map<string, KnowledgeEntry>();
      for (const query of new Set(queries)) {
        const { entries } = await this.listFromState(base, state, {
          query,
          limit: state.entries.length,
        });
        for (const entry of entries) {
          if (entry.historical || entry.needsReview) continue;
          if (title && query !== title && !entry.title.toLowerCase().includes(title.toLowerCase()))
            continue;
          found.set(entry.id, entry);
          if (found.size >= limit) return [...found.values()];
        }
      }
      return [...found.values()];
    });
  }

  private async readingPlan(base: string) {
    return readPlan(await this.read(base, '.library/reading-topics.json'));
  }

  async pendingTopics(owner: KnowledgeOwner, entries: KnowledgeEntry[]) {
    return this.exclusive(owner, async (base) => {
      const prior = await this.readingPlan(base);
      const { signature, cards } = readingInventory(entries, prior);
      if (cards.length && signature !== prior?.signature)
        return { signature, job: { kind: 'directory' as const, articles: cards } };
      return iconRequest(entries, prior, await this.directoryIcons(base));
    });
  }

  private async directoryIcons(base: string) {
    return readIcons(await this.read(base, '.library/directory-icons.json'));
  }

  async applyIcons(owner: KnowledgeOwner, signature: string, output: unknown) {
    return this.exclusive(owner, async (base) => {
      const { entries } = await this.state(base);
      const saved = await this.directoryIcons(base);
      const current = iconRequest(entries, await this.readingPlan(base), saved);
      if (!current || current.signature !== signature) throw new KnowledgeConflictError();
      const icons = resolveIcons(current.job, output);
      await this.atomicWrite(
        base,
        '.library/directory-icons.json',
        JSON.stringify([...saved, ...icons])
      );
      return icons.length === current.job.domains.length;
    });
  }

  async applyTopics(owner: KnowledgeOwner, signature: string, output: unknown) {
    return this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const next = resolveTopics(state.entries, signature, output);
      await this.atomicWrite(base, '.library/reading-topics.json', JSON.stringify(next));
    });
  }

  private async listFromState(
    base: string,
    state: OwnerState,
    options: KnowledgeListOptions,
    projection?: ReturnType<typeof projectTopics>
  ): Promise<KnowledgeListResult> {
    const topics =
      projection ??
      (options.edition === 'wiki'
        ? projectTopics(state.entries, await this.readingPlan(base))
        : undefined);
    const query = options.query?.trim();
    const wikiMatch = query && options.edition === 'wiki' ? wikiQuery(query) : undefined;
    const relevance = new Map<string, number>();
    const results: KnowledgeEntry[] = [];
    // Search a large archive one original at a time. Keep only matching snippets,
    // never the full set of conversation bodies, for the lifetime of this request.
    const ranges = new Map<string, Map<string, { start: number; end: number }>>();
    const snippets = new Map<string, Map<string, { text: string; offset: number }>>();
    const byId = new Map(state.entries.map((e) => [e.id, e]));
    const inBranch = (e: KnowledgeEntry) => {
      if (!options.domain && !options.section) return true;
      if (!e.edition) return false;
      const path = category(topics?.project(e).edition ?? e.edition);
      return (
        (!options.domain || path.domain === options.domain) &&
        (!options.section || path.section === options.section)
      );
    };
    const inEdition = (e: KnowledgeEntry) =>
      (query ? !topics?.hidden.has(e.id) : !topics || topics.include(e)) &&
      e.edition &&
      !e.needsReview &&
      e.edition.kind === (options.edition === 'wiki' ? 'article' : options.edition);
    if (options.edition && query) {
      for (const item of state.entries) {
        if (!item.edition || !inEdition(item) || item.historical || !inBranch(item)) continue;
        for (const row of item.edition.paragraphs) {
          for (const ref of row.citations) {
            const group = ranges.get(ref.id) ?? new Map();
            group.set(`${ref.start}:${ref.end}`, ref);
            ranges.set(ref.id, group);
          }
        }
      }
    }
    const findQuotation = async (entry: StoredEntry, needle: string) => {
      if (!entry.edition || entry.needsReview) return;
      for (const row of entry.edition.paragraphs) {
        for (const ref of row.citations) {
          const source = byId.get(ref.id);
          const version = entry.sourceReferences?.find((r) => r.id === ref.id)?.contentHash;
          if (!source || source.historical || !version) continue;
          if (!snippets.has(ref.id)) {
            const hits = new Map<string, { text: string; offset: number }>();
            snippets.set(ref.id, hits);
            const original = await this.refreshEntry(base, source);
            if (original?.contentHash !== version) continue;
            for (const [key, range] of ranges.get(ref.id) ?? []) {
              const quote = original.markdown.slice(range.start, range.end);
              const pos = wikiMatch
                ? wikiQuoteIndex(quote, needle)
                : quote.toLowerCase().indexOf(needle.toLowerCase());
              if (pos >= 0) {
                let start = Math.max(0, pos - 60);
                if (start > 0 && /[\uDC00-\uDFFF]/.test(quote[start] ?? '')) start--;
                hits.set(key, { text: quote.slice(start, pos + 220), offset: range.start + start });
              }
            }
          }
          const snippet = snippets.get(ref.id)?.get(`${ref.start}:${ref.end}`);
          if (snippet && source.contentHash === version)
            return {
              offset: row.start,
              snippet: snippet.text,
              excerpt: { id: ref.id, start: ref.start, offset: snippet.offset },
            };
        }
      }
    };
    for (const entry of state.entries) {
      if (entry.historical && !options.includeHistory) continue;
      if (entry.needsReview && !entry.humanEdited) continue;
      if (options.edition && !inEdition(entry)) continue;
      if (!inBranch(entry)) continue;
      if (
        (options.kind && entry.kind !== options.kind) ||
        (options.noteType === 'personal'
          ? entry.kind !== 'note' || (entry.edition && !entry.needsReview)
          : options.noteType && noteType(entry) !== options.noteType) ||
        (options.processing && !hasProcessingIssue(entry, options.processing)) ||
        (options.source && entry.source !== options.source) ||
        (options.materialType && materialType(entry) !== options.materialType) ||
        (options.level && organization(entry).level !== options.level) ||
        (options.topic && organization(classified(entry)).topic !== options.topic) ||
        (options.reviewState && organization(entry).state !== options.reviewState)
      )
        continue;
      // Lists load only metadata. Full Markdown is read for explicit search/open or background reconciliation.
      let result = publicEntry(topics?.project(entry) ?? entry);
      if (query) {
        const detail = await this.refreshEntry(base, entry);
        if (!detail) continue;
        result = topics?.project(detail.entry) ?? detail.entry;
        if (wikiMatch && result.edition?.paragraphs.some((p) => p.interactive?.kind === 'crop')) {
          result = { ...result, edition: structuredClone(result.edition) };
          await this.applyCropCaptions(base, result);
        }
        const wikiHit = wikiMatch?.(result, detail.markdown);
        const evidence = wikiMatch ? undefined : knowledgeSearchEvidence(detail, query, 220);
        const hit =
          !wikiHit &&
          options.edition &&
          !evidence?.phrase &&
          !evidence?.metadataPhrase &&
          (await findQuotation(entry, query));
        if (
          entry.edition &&
          entry.sourceReferences?.some((ref) => byId.get(ref.id)?.contentHash !== ref.contentHash)
        ) {
          if (options.edition || !entry.humanEdited) continue;
          result.needsReview = true;
        }
        if (wikiHit) {
          relevance.set(entry.id, wikiHit.score);
          result.snippet = wikiHit.snippet;
          result.searchMatch = {
            offset: wikiHit.offset,
            paragraph: wikiHit.paragraph,
            contentHash: detail.contentHash,
          };
        } else if (hit) {
          relevance.set(entry.id, 15);
          result.snippet = '原文摘录 · ' + wikiSnippet(hit.snippet);
          result.searchMatch = {
            offset: hit.offset,
            contentHash: detail.contentHash,
            citation: true,
            excerpt: hit.excerpt,
          };
        } else {
          if (!evidence) continue;
          const nameMatch =
            options.edition &&
            entry.edition &&
            [
              entry.title,
              entry.edition.concept,
              ...entry.edition.aliases,
              ...(entry.edition.path ?? []),
              category(entry.edition).domain,
              category(entry.edition).section,
            ].some((name) => name.toLowerCase().includes(query.toLowerCase()));
          if (!nameMatch && (!evidence.technical || (!evidence.matched && !evidence.fieldMatches)))
            continue;
          relevance.set(entry.id, evidence.score + (nameMatch ? 25 : 0));
          if (evidence.position === undefined) {
            result.snippet = `资料信息匹配：${evidence.metadata.replace(/\n/g, ' · ')}`.slice(
              0,
              280
            );
          } else {
            let offset = Math.max(0, evidence.position - 60);
            if (offset > 0 && /[\uDC00-\uDFFF]/.test(detail.markdown[offset] ?? '')) offset--;
            let end = Math.min(detail.markdown.length, offset + 280);
            if (end < detail.markdown.length && /[\uDC00-\uDFFF]/.test(detail.markdown[end])) end++;
            result.snippet = detail.markdown.slice(offset, end);
            result.searchMatch = {
              offset: entry.edition ? evidence.position : offset,
              contentHash: detail.contentHash,
            };
          }
        }
      }
      if (result.edition)
        result.edition = {
          ...result.edition,
          wikiHtml: undefined,
          wikiCitations: undefined,
          paragraphs: [],
        };
      results.push(result);
    }
    results.sort(
      (a, b) =>
        (relevance.get(b.id) ?? 0) - (relevance.get(a.id) ?? 0) ||
        (options.sort === 'curated'
          ? Number(b.humanEdited) - Number(a.humanEdited) ||
            Number(noteType(b) === 'knowledge') - Number(noteType(a) === 'knowledge')
          : 0) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id)
    );
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit!)) : 50;
    // Original quotations provide a fallback when no article directly covers
    // the query. A passing mention must not crowd out an actual explanation.
    const matches =
      wikiMatch && results.some((r) => !r.searchMatch?.citation)
        ? results.filter((r) => !r.searchMatch?.citation)
        : results;
    return { entries: matches.slice(offset, offset + limit), total: matches.length };
  }

  /** One consistent directory read for the browser's list, facets and progress. */
  async catalog(owner: KnowledgeOwner, options: KnowledgeListOptions = {}) {
    return this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const wiki = options.edition === 'wiki';
      const topics = wiki ? projectTopics(state.entries, await this.readingPlan(base)) : undefined;
      const overview = overviewFromEntries(
        topics ? state.entries.filter(topics.include).map(topics.project) : state.entries,
        wiki,
        options.noteType === 'personal'
      );
      if (wiki && overview.directory?.length) {
        const visible = new Set(overview.directory.map((row) => iconDomain(row.domain)));
        const icons = (await this.directoryIcons(base)).filter((x) =>
          visible.has(iconDomain(x.domain))
        );
        if (icons.length) overview.domainIcons = icons;
      }
      return {
        ...(await this.listFromState(base, state, options, topics)),
        status: summarizeLibrary(state, owner, this.options.previewQueue),
        overview: topics?.attach(overview) ?? overview,
      };
    });
  }

  async status(owner: KnowledgeOwner): Promise<KnowledgeLibraryStatus> {
    return this.exclusive(owner, async (base) =>
      summarizeLibrary(await this.state(base), owner, this.options.previewQueue)
    );
  }

  /** Server-internal metadata snapshot, avoiding repeated paginated full scans during ingestion. */
  async snapshot(owner: KnowledgeOwner): Promise<KnowledgeEntry[]> {
    return (await this.inventory(owner)).entries;
  }

  async inventory(owner: KnowledgeOwner) {
    return this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const entries = state.entries.map((item) => {
        const entry = internalEntry(item);
        if (entry.edition?.wikiHtml)
          entry.edition = { ...entry.edition, wikiHtml: undefined, wikiCitations: undefined };
        return entry;
      });
      return { entries, deleted: new Set(state.tombstones.map((t) => t.id)) };
    });
  }

  /** Never expose the worker's input hashes or its durable queue in a catalog response. */
  async summarySnapshot(owner: KnowledgeOwner) {
    return this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const entries = state.entries.map((item) => {
        const entry = internalEntry(item);
        if (entry.edition)
          entry.edition = { ...entry.edition, wikiHtml: undefined, wikiCitations: undefined };
        return {
          ...entry,
          contentHash: item.edition?.kind === 'article' ? articleVersion(item) : item.contentHash,
        };
      });
      const deleted = new Set(
        state.tombstones.filter((t) => t.source === 'manual').map((t) => t.sourceId)
      );
      const plans = planArticles(entries, deleted, state.deferred);
      for (const plan of plans) {
        const failure = state.retries[plan.sourceId];
        if (failure?.signature === plan.signature) plan.retryKey = failure.retryAt;
      }
      return { entries, plans };
    });
  }

  async loadBatch(owner: KnowledgeOwner) {
    return this.exclusive(owner, async (base) => {
      const data = await this.read(base, '.library/summary-batch.json');
      return data ? parseBatch(data.toString('utf8')) : undefined;
    });
  }

  async saveBatch(owner: KnowledgeOwner, batch: StoredBatch) {
    return this.exclusive(owner, (base) =>
      this.atomicWrite(base, '.library/summary-batch.json', JSON.stringify(batch))
    );
  }

  async overview(owner: KnowledgeOwner): Promise<KnowledgeOverview> {
    return overviewFromEntries(await this.snapshot(owner));
  }

  private async articleDeferrals(base: string): Promise<Record<string, string>> {
    const bytes = await this.read(base, '.library/deferred-articles.json');
    if (!bytes) return {};
    const saved = JSON.parse(bytes.toString('utf8'));
    if (!saved || Array.isArray(saved) || typeof saved !== 'object')
      throw new Error('词条处理记录无效');
    return saved;
  }

  private async articleFailures(base: string): Promise<Record<string, ArticleFailure>> {
    const bytes = await this.read(base, '.library/article-retries.json');
    if (!bytes) return {};
    const failures = JSON.parse(bytes.toString('utf8'));
    if (!failures || Array.isArray(failures) || typeof failures !== 'object')
      throw new Error('词条重试记录无效');
    return failures;
  }

  private async articleResumes(base: string): Promise<Record<string, ArticleResume>> {
    const bytes = await this.read(base, '.library/article-resume.json');
    if (!bytes) return {};
    const saved = JSON.parse(bytes.toString('utf8'));
    if (!saved || Array.isArray(saved) || typeof saved !== 'object') return {};
    return saved;
  }

  async recordArticleResume(owner: KnowledgeOwner, sourceId: string, resume?: ArticleResume) {
    return this.exclusive(owner, async (base) => {
      const saved = await this.articleResumes(base);
      if (resume) saved[sourceId] = resume;
      else if (saved[sourceId]) delete saved[sourceId];
      else return;
      await this.atomicWrite(base, '.library/article-resume.json', JSON.stringify(saved));
    });
  }

  async recordArticleFailure(owner: KnowledgeOwner, sourceId: string, failure?: ArticleFailure) {
    return this.exclusive(owner, async (base) => {
      const failures = await this.articleFailures(base);
      if (failure) failures[sourceId] = failure;
      else if (failures[sourceId]) delete failures[sourceId];
      else return;
      await this.atomicWrite(base, '.library/article-retries.json', JSON.stringify(failures));
    });
  }

  async articlePlans(owner: KnowledgeOwner, entries: KnowledgeEntry[]) {
    return this.exclusive(owner, async (base) => {
      const deleted = (await this.deletedEntries(base))
        .filter((t) => t.source === 'manual')
        .map((t) => t.sourceId);
      const failures = await this.articleFailures(base);
      const plans = planArticles(entries, new Set(deleted), await this.articleDeferrals(base));
      for (const plan of plans) {
        const failure = failures[plan.sourceId];
        if (failure?.signature === plan.signature) plan.retryKey = failure.retryAt;
      }
      return plans
        .filter((p) => {
          const f = failures[p.sourceId];
          return !f || f.signature !== p.signature || !(Date.parse(f.retryAt) > Date.now());
        })
        .sort(
          (a, b) =>
            Number(failures[b.sourceId]?.signature === b.signature) -
            Number(failures[a.sourceId]?.signature === a.signature)
        );
    });
  }

  /** Keep queue state separate from reviewed cases, even if every case is locked. */
  async deferArticle(owner: KnowledgeOwner, sourceId: string, signature: string) {
    return this.exclusive(owner, async (base) => {
      const deferred = await this.articleDeferrals(base);
      deferred[sourceId] = signature;
      await this.atomicWrite(base, '.library/deferred-articles.json', JSON.stringify(deferred));
    });
  }

  async markGeneration(
    owner: KnowledgeOwner,
    id: string,
    generation: KnowledgeGeneration
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry)) || entry.humanEdited) return false;
      entry.generation = generation;
      await this.save(base, entry);
      return true;
    });
  }

  /** Upgrade cached SQLite metadata without re-exporting or touching source revisions. */
  async markInternalThread(owner: KnowledgeOwner, id: string, signature: string) {
    return this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (
        entry?.source !== 'codex' ||
        entry.kind !== 'conversation' ||
        entry.sourceVersion?.kind !== 'codex-sqlite' ||
        entry.sourceVersion.signature !== signature ||
        entry.sourceVersion.subagent
      )
        return;
      entry.sourceVersion.subagent = true;
      await this.save(base, entry);
    });
  }

  async repairImportedTitle(
    owner: KnowledgeOwner,
    id: string,
    expectedHash: string,
    previousTitle: string,
    title?: string
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (
        !entry ||
        !(await this.refreshEntry(base, entry)) ||
        entry.humanEdited ||
        entry.historical ||
        entry.source !== 'codex' ||
        entry.kind !== 'conversation' ||
        entry.contentHash !== expectedHash ||
        entry.title !== previousTitle ||
        (entry.titleProjectionVersion ?? 0) >= 1
      )
        return false;
      if (title?.trim()) entry.title = title.trim().slice(0, 100);
      entry.titleProjectionVersion = 1;
      await this.save(base, entry);
      return true;
    });
  }

  /** Preserve pre-migration raw history using a same-volume link, without loading it into memory. */
  async preserveRawRevision(owner: KnowledgeOwner, id: string): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (!entry?.rawHash) return;
      const source = this.safePath(base, `sources/${id}.jsonl`);
      const target = this.safePath(base, `revisions/${id}/${entry.rawHash}.jsonl`);
      await this.assertSafe(source);
      await this.ensureDir(dirname(target));
      await this.assertSafe(target);
      try {
        await link(source, target);
      } catch (error) {
        if (!exists(error) && !absent(error)) throw error;
      }
      const current = await this.refreshEntry(base, entry);
      if (current) await this.archiveRevision(base, entry, current.markdown);
    });
  }

  async hasRawSource(owner: KnowledgeOwner, id: string, sha256: string): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (!entry || entry.rawHash !== sha256) return false;
      const path = this.safePath(base, `sources/${id}.jsonl`);
      await this.assertSafe(path);
      const info = await lstat(path).catch(() => null);
      return Boolean(
        info?.isFile() && (!entry.sourceVersion || info.size === entry.sourceVersion.byteLength)
      );
    });
  }

  async hostReferences(
    owner: KnowledgeOwner,
    id: string,
    references?: HostAttachmentReference[]
  ): Promise<HostAttachmentReference[] | null> {
    return this.exclusive(owner, async (base) => {
      if (!idPattern.test(id) || !(await this.metadata(base, id))) return null;
      const file = `.library/references/${id}.json`;
      if (references) await this.atomicWrite(base, file, JSON.stringify(references));
      const bytes = await this.read(base, file);
      if (!bytes) return null;
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(value) || value.some((ref) => !ref || typeof ref.reference !== 'string'))
        return null;
      return value as HostAttachmentReference[];
    });
  }

  /** Preserve the original rollout once when migrating to the SQLite projection. */
  async preserveExternalRawRevision(
    owner: KnowledgeOwner,
    id: string,
    stream: AsyncIterable<Uint8Array>
  ): Promise<void> {
    await this.exclusive(owner, async (base) => {
      if (!idPattern.test(id) || !(await this.metadata(base, id))) return;
      if (await this.read(base, `.library/rollouts/${id}.json`)) return;
      const temporary = `revisions/${id}/${randomUUID()}.partial`;
      await this.ensureDir(dirname(this.safePath(base, temporary)));
      const handle = await open(this.safePath(base, temporary), 'wx', 0o600);
      const hash = createHash('sha256');
      let size = 0;
      try {
        for await (const chunk of stream) {
          hash.update(chunk);
          size += chunk.length;
          await handle.writeFile(chunk);
        }
        const sha256 = hash.digest('hex');
        await handle.sync();
        await handle.close();
        const target = `revisions/${id}/${sha256}.jsonl`;
        await this.assertSafe(this.safePath(base, target));
        if (
          await this.readStream(base, target).then((file) => {
            file?.body.destroy();
            return Boolean(file);
          })
        )
          await this.removeFile(base, temporary);
        else await rename(this.safePath(base, temporary), this.safePath(base, target));
        await this.atomicWrite(
          base,
          `.library/rollouts/${id}.json`,
          JSON.stringify({ sha256, size })
        );
      } catch (error) {
        await handle.close().catch(() => undefined);
        await this.removeFile(base, temporary);
        throw error;
      }
    });
  }

  async markHistorical(owner: KnowledgeOwner, id: string): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (
        !entry ||
        !(await this.refreshEntry(base, entry)) ||
        entry.humanEdited ||
        (entry.kind === 'note' && organization(entry).state === 'reviewed')
      )
        return;
      entry.historical = true;
      await this.save(base, entry);
    });
  }

  async unlinkSession(owner: KnowledgeOwner, id: string) {
    await this.exclusive(owner, async (base) => {
      const item = await this.metadata(base, id);
      if (item?.source !== 'disco' || item.kind !== 'conversation' || !item.sourceUrl) return;
      if (item.conversation) {
        item.conversation.removed = true;
        delete item.conversation.requested;
      }
      delete item.sourceUrl;
      await this.save(base, item);
    });
  }

  async linkUpload(owner: KnowledgeOwner, id: string, session: string): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const file = await this.metadata(base, id);
      if (
        file?.source !== 'disco' ||
        file.kind !== 'document' ||
        !file.sourceId.startsWith('upload:') ||
        file.parentSourceId
      )
        return;
      file.parentSourceId = session;
      await this.save(base, file);
    });
  }

  /** Raw archives can exceed V8's string limit. Stream, verify, then atomically publish. */
  async putRawSource(
    owner: KnowledgeOwner,
    id: string,
    input: { stream: AsyncIterable<Uint8Array>; sha256: string }
  ): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry))) return;
      const temporary = `sources/${id}.${randomUUID()}.partial`;
      const target = `sources/${id}.jsonl`;
      await this.ensureDir(dirname(this.safePath(base, target)));
      const handle = await open(this.safePath(base, temporary), 'wx', 0o600);
      const hash = createHash('sha256');
      try {
        for await (const chunk of input.stream) {
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
        if (hash.digest('hex') !== input.sha256) throw new Error('原始归档校验失败');
        await handle.sync();
        await handle.close();
        await this.assertSafe(this.safePath(base, target));
        await rename(this.safePath(base, temporary), this.safePath(base, target));
        entry.rawHash = input.sha256;
        await this.save(base, entry);
      } catch (error) {
        await handle.close().catch(() => undefined);
        await this.removeFile(base, temporary);
        throw error;
      }
    });
  }

  async markSummaryFailed(
    owner: KnowledgeOwner,
    id: string,
    hash: string,
    message: string,
    minimumRetryMs = 0
  ): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry)) || entry.contentHash !== hash) return;
      entry.summaryMessage = message;
      if (entry.summaryProgress) entry.summaryProgress = queuedProgress(entry.summaryProgress);
      entry.summaryAttempts = (entry.summaryAttempts ?? 0) + 1;
      entry.summaryRetryAt = retryDate(entry.summaryAttempts, minimumRetryMs);
      await this.save(base, entry);
    });
  }

  async markSummaryProgress(
    owner: KnowledgeOwner,
    id: string,
    hash: string,
    progress: KnowledgeSummaryProgress | undefined,
    attemptedAt: string
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry)) || entry.contentHash !== hash)
        return false;
      entry.summaryProgress = progress;
      entry.summaryAttemptedAt = attemptedAt;
      if (entry.summaryDisposition === 'summarized' && entry.summaryContentHash === hash) {
        entry.summaryDisposition = undefined;
        entry.summaryContentHash = undefined;
      }
      entry.summaryMessage = undefined;
      entry.summaryRetryAt = undefined;
      await this.save(base, entry);
      return true;
    });
  }

  async recoverSummaryProgress(owner: KnowledgeOwner): Promise<void> {
    await this.exclusive(owner, async (base) => {
      for (const entry of (await this.state(base)).entries) {
        let changed = false;
        if (
          entry.summaryProgress &&
          (entry.summaryProgress.phase !== 'queued' || entry.summaryProgress.requestStartedAt)
        ) {
          entry.summaryProgress = queuedProgress(entry.summaryProgress);
          changed = true;
        }
        if (entry.generation?.state === 'running' && !entry.humanEdited) {
          entry.generation = {
            ...entry.generation,
            state: 'queued',
            message: '后台已恢复，将继续整理',
            progress: entry.generation.progress
              ? queuedProgress(entry.generation.progress)
              : undefined,
          };
          changed = true;
        }
        if (changed) await this.save(base, entry);
      }
    });
  }

  async categorizeSource(
    owner: KnowledgeOwner,
    id: string,
    hash: string,
    grouping: KnowledgeOrganization
  ): Promise<void> {
    await this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (
        !entry ||
        !(await this.refreshEntry(base, entry)) ||
        entry.humanEdited ||
        entry.contentHash !== hash
      )
        return;
      entry.organization = {
        ...grouping,
        level: 'source',
        state: 'draft',
        sourceEntryIds: undefined,
      };
      await this.save(base, entry);
    });
  }

  async deletedSourceKeys(owner: KnowledgeOwner): Promise<Set<string>> {
    return this.exclusive(
      owner,
      async (base) =>
        new Set(
          (await this.deletedEntries(base))
            .filter((t) => t.source === 'manual')
            .map((t) => t.sourceId)
        )
    );
  }

  /** Upgrade older SQLite imports from their readable copy; do not re-export raw history. */
  async hydrateConversation(
    owner: KnowledgeOwner,
    id: string,
    signature: string,
    activity: KnowledgeSourceInput['activity']
  ) {
    return this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (
        entry?.kind !== 'conversation' ||
        entry.sourceVersion?.signature !== signature ||
        entry.conversation
      )
        return;
      const current = await this.refreshEntry(base, entry);
      if (!current) return;
      entry.conversation = activityFor({ ...current.entry, markdown: current.markdown, activity });
      await this.save(base, entry);
    });
  }

  async summaryDelta(owner: KnowledgeOwner, source: KnowledgeEntryDetail) {
    const previous = source.entry.summaryContentHash;
    if (
      !previous ||
      previous === source.contentHash ||
      !/^[a-f0-9]{64}$/.test(previous) ||
      source.entry.kind !== 'conversation' ||
      source.entry.humanEdited
    )
      return;
    return this.exclusive(owner, async (base) => {
      const bytes = await this.read(base, `revisions/${source.entry.id}/${previous}.md`);
      if (!bytes) return;
      const text = markdownText(bytes.toString('utf8'));
      if (digest(text) !== previous) return;
      const changes = compareTurns(text, source.markdown);
      if (changes.delta && changes.prefix < changes.prior.length) {
        // If a rewrite invalidated a case, reassess all of its evidence.
        // Never let a small edit silently erase an unrelated conclusion.
        const { entries } = await this.state(base);
        if (
          entries.some(
            (e) =>
              !e.historical &&
              e.edition?.kind === 'case' &&
              e.derivedFrom?.entryId === source.entry.id &&
              e.sourceReferences?.some(
                (ref) => ref.id === source.entry.id && ref.contentHash !== source.contentHash
              )
          )
        )
          return;
      }
      return changes.delta;
    });
  }

  async requestConversation(owner: KnowledgeOwner, id: string) {
    return this.exclusive(owner, async (base) => {
      const entry = await this.metadata(base, id);
      if (
        entry?.kind !== 'conversation' ||
        entry.historical ||
        entry.emptyConversation ||
        entry.conversation?.removed ||
        !entry.conversation ||
        !(await this.refreshEntry(base, entry))
      )
        return 'unavailable' as const;
      if (entry.conversation.busy) return 'busy' as const;
      if (entry.summaryContentHash === entry.contentHash) return 'current' as const;
      entry.conversation.requested ??= new Date().toISOString();
      await this.save(base, entry);
      return 'queued' as const;
    });
  }

  async markSummarized(
    owner: KnowledgeOwner,
    id: string,
    contentHash: string,
    result?: { disposition: 'summarized' | 'archive_only'; reason?: string; formatVersion?: number }
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry)) || entry.contentHash !== contentHash)
        return false;
      entry.summaryContentHash = contentHash;
      if (entry.conversation) delete entry.conversation.requested;
      if (result?.formatVersion) entry.summaryFormatVersion = result.formatVersion;
      entry.summaryDisposition = result?.disposition ?? 'summarized';
      entry.summaryReason = result?.reason;
      entry.summaryMessage = undefined;
      entry.summaryRetryAt = undefined;
      entry.summaryAttempts = undefined;
      entry.summaryProgress = undefined;
      entry.summaryAttemptedAt = undefined;
      await this.save(base, entry);
      return true;
    });
  }

  async reconcile(owner: KnowledgeOwner): Promise<KnowledgeLibraryStatus> {
    const snapshot = await this.exclusive(owner, async (base) => this.state(base));
    // Yield the owner lock between small batches so historical scans cannot monopolize interactive edits.
    for (let offset = 0; offset < snapshot.tombstones.length; offset += 10) {
      await this.exclusive(owner, async (base) => {
        for (const tombstone of snapshot.tombstones.slice(offset, offset + 10))
          await this.eraseEntryFiles(base, tombstone.id, tombstone.relativePath);
      });
    }
    for (let offset = 0; offset < snapshot.entries.length; offset += 10) {
      await this.exclusive(owner, async (base) => {
        for (const item of snapshot.entries.slice(offset, offset + 10)) {
          const entry = await this.metadata(base, item.id);
          if (!entry) continue;
          const stat = await this.markdownStat(base, entry);
          if (!stat) await this.tombstone(base, entry);
          else if (!this.sameStamp(entry, stat)) await this.refreshEntry(base, entry);
        }
      });
    }
    const unknown = await this.exclusive(owner, async (base) => {
      const state = await this.state(base);
      const known = new Set(
        [...state.entries, ...state.tombstones].map((entry) => entry.relativePath)
      );
      const paths: string[] = [];
      for (const directory of ['notes', 'documents', 'conversations'])
        paths.push(...(await this.files(base, directory)));
      return paths.filter((path) => path.toLowerCase().endsWith('.md') && !known.has(path));
    });
    for (let offset = 0; offset < unknown.length; offset += 10) {
      await this.exclusive(owner, async (base) => {
        const tombstones = await this.deletedEntries(base);
        for (const path of unknown.slice(offset, offset + 10)) {
          if (tombstones.some((item) => item.relativePath === path)) continue;
          const sourceId = `file:${path}`;
          const id = this.entryId(owner, 'manual', sourceId);
          if (tombstones.some((item) => item.id === id) || (await this.metadata(base, id)))
            continue;
          // A source import may have registered its generated filename after the scan snapshot.
          const generatedId = path.split('/').at(-1)!.replace(/\.md$/i, '');
          if (idPattern.test(generatedId) && (await this.metadata(base, generatedId))) continue;
          const bytes = await this.read(base, path);
          if (!bytes) continue;
          const markdown = markdownText(bytes.toString('utf8'));
          const timestamp = new Date().toISOString();
          const entry: StoredEntry = {
            schemaVersion: 1,
            id,
            title:
              /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ??
              path.split('/').at(-1)!.replace(/\.md$/i, ''),
            kind: path.startsWith('documents/')
              ? 'document'
              : path.startsWith('conversations/')
                ? 'conversation'
                : 'note',
            source: 'manual',
            sourceId,
            createdAt: timestamp,
            updatedAt: timestamp,
            humanEdited: true,
            relativePath: path,
            sizeBytes: Buffer.byteLength(markdown),
            contentHash: digest(markdown),
            sourceHash: digest(markdown),
            indexStatus: 'pending',
          };
          await this.save(base, entry);
          await this.archiveRevision(base, entry, markdown);
          await this.refreshEntry(base, entry);
        }
      });
    }
    return this.exclusive(owner, async (base) => {
      await this.atomicWrite(
        base,
        '.library/reconciled.json',
        JSON.stringify({ at: new Date().toISOString() })
      );
      return summarizeLibrary(await this.state(base), owner, this.options.previewQueue);
    });
  }

  async markIndexed(
    owner: KnowledgeOwner,
    id: string,
    contentHash?: string,
    error?: string
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (
        !entry ||
        !(await this.refreshEntry(base, entry)) ||
        (contentHash && entry.contentHash !== contentHash)
      )
        return false;
      entry.indexStatus = error ? 'error' : 'indexed';
      entry.indexError = error;
      entry.indexMessage = error;
      entry.indexAttempts = error ? (entry.indexAttempts ?? 0) + 1 : undefined;
      entry.indexRetryAt = error ? retryDate(entry.indexAttempts!) : undefined;
      await this.save(base, entry);
      return true;
    });
  }

  /** Persist extraction progress without changing a human-authored document or its edit version. */
  async markParsed(
    owner: KnowledgeOwner,
    id: string,
    status: KnowledgeParseStatus,
    message?: string,
    options: {
      expectedAttachmentId?: string;
      expectedContentHash?: string;
      projection?: KnowledgeParseProjection;
      retryable?: boolean;
    } = {}
  ): Promise<boolean> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return false;
      const entry = await this.metadata(base, id);
      if (entry?.kind !== 'document' || !(await this.refreshEntry(base, entry))) return false;
      if (
        (options.expectedAttachmentId &&
          entry.attachments?.at(-1)?.id !== options.expectedAttachmentId) ||
        (options.expectedContentHash && entry.contentHash !== options.expectedContentHash)
      )
        return false;
      entry.parseStatus = status;
      entry.parseMessage = message;
      entry.parseRetryable = status === 'error' ? options.retryable : undefined;
      entry.parseProjection =
        status === 'parsed' &&
        !entry.humanEdited &&
        options.projection?.contentHash === entry.contentHash
          ? options.projection
          : undefined;
      entry.parseAttempts = status === 'error' ? (entry.parseAttempts ?? 0) + 1 : undefined;
      entry.parseRetryAt =
        status === 'error' && options.retryable !== false
          ? retryDate(entry.parseAttempts!, 5 * 60_000)
          : undefined;
      await this.save(base, entry);
      return true;
    });
  }

  async putAttachment(
    owner: KnowledgeOwner,
    id: string,
    input: KnowledgeAttachmentInput
  ): Promise<KnowledgeAttachment | null> {
    if ((input.bytes === undefined) === (input.stream === undefined))
      throw new Error('附件必须提供一种内容来源。');
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return null;
      const entry = await this.metadata(base, id);
      if (!entry || !(await this.refreshEntry(base, entry))) return null;
      const temporary = `assets/${id}/${randomUUID()}.partial`;
      const temporaryPath = this.safePath(base, temporary);
      await this.ensureDir(dirname(temporaryPath));
      const handle = await open(temporaryPath, 'wx', 0o600);
      const hash = createHash('sha256');
      let sizeBytes = 0;
      try {
        const chunks = input.stream ?? [input.bytes!];
        for await (const chunk of chunks) {
          if (!(chunk instanceof Uint8Array)) throw new Error('附件内容必须是二进制数据。');
          hash.update(chunk);
          sizeBytes += chunk.byteLength;
          await handle.writeFile(chunk);
        }
        await handle.sync();
      } catch (error) {
        await handle.close();
        await this.removeFile(base, temporary);
        throw error;
      }
      await handle.close();
      const attachmentId = hash.digest('hex');
      const extension = extname(input.name);
      const safeExtension = /^\.[a-zA-Z0-9]{1,16}$/.test(extension) ? extension : '';
      const previous = entry.attachments?.find((item) => item.id === attachmentId);
      const previousLatestId = entry.attachments?.at(-1)?.id;
      const path =
        previous?.relativePath && this.validAttachmentPath(id, attachmentId, previous.relativePath)
          ? previous.relativePath
          : `assets/${id}/${attachmentId}${safeExtension}`;
      try {
        const target = this.safePath(base, path);
        await this.assertSafe(target);
        const stat = await lstat(target).catch((error) => {
          if (absent(error)) return null;
          throw error;
        });
        if (stat?.isFile() && stat.size === sizeBytes) await this.removeFile(base, temporary);
        else await rename(temporaryPath, target);
      } finally {
        await this.removeFile(base, temporary);
      }
      const attachment: KnowledgeAttachment = {
        id: attachmentId,
        name: input.name,
        relativePath: path,
        sizeBytes,
        mimeType: input.mimeType,
        sourceUrl: input.sourceUrl,
      };
      entry.attachments = [
        ...(entry.attachments ?? []).filter(
          (item) =>
            item.id !== attachmentId &&
            (item.id || !input.sourceUrl || item.sourceUrl !== input.sourceUrl)
        ),
        attachment,
      ];
      if (previousLatestId !== attachmentId && entry.kind === 'document') {
        entry.parseStatus = 'pending';
        entry.parseMessage = undefined;
        entry.parseAttempts = undefined;
        entry.parseRetryAt = undefined;
        entry.parseRetryable = undefined;
        entry.parseProjection = undefined;
      }
      entry.updatedAt = nowAfter(entry.updatedAt);
      await this.save(base, entry);
      return attachment;
    });
  }

  async getAttachment(
    owner: KnowledgeOwner,
    id: string,
    attachmentId: string
  ): Promise<{ attachment: KnowledgeAttachment; bytes: Uint8Array } | null> {
    const opened = await this.openAttachment(owner, id, attachmentId);
    if (!opened) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of opened.body) chunks.push(Buffer.from(chunk));
    return { attachment: opened.attachment, bytes: Buffer.concat(chunks) };
  }

  private validAttachmentPath(id: string, attachmentId: string, path: string): boolean {
    return new RegExp(`^assets/${id}/${attachmentId}(?:\\.[a-zA-Z0-9]{1,16})?$`).test(path);
  }

  async openMarkdown(
    owner: KnowledgeOwner,
    id: string
  ): Promise<{ title: string; body: ReadStream; size: number } | null> {
    return this.exclusive(owner, async (base) => {
      if ((await this.deletedEntries(base)).some((item) => item.id === id)) return null;
      const entry = await this.metadata(base, id);
      if (!entry || (entry.edition && !(await this.readDetail(base, id)))) return null;
      const result = await this.readStream(base, entry.relativePath);
      return result ? { title: entry.title, ...result } : null;
    });
  }

  async openAttachment(
    owner: KnowledgeOwner,
    id: string,
    attachmentId: string
  ): Promise<{ attachment: KnowledgeAttachment; body: ReadStream; size: number } | null> {
    return this.exclusive(owner, async (base) => {
      if (
        !/^[a-f0-9]{64}$/.test(attachmentId) ||
        (await this.deletedEntries(base)).some((item) => item.id === id)
      )
        return null;
      const entry = await this.metadata(base, id);
      if (!entry) return null;
      const attachment = entry.attachments?.find((item) => item.id === attachmentId);
      if (
        !attachment?.relativePath ||
        !this.validAttachmentPath(id, attachmentId, attachment.relativePath)
      )
        return null;
      const result = await this.readStream(base, attachment.relativePath);
      return result ? { attachment, ...result } : null;
    });
  }

  /** Holds the owner write lock while the consumer reads; cancelling iteration releases it. */
  async *exportFiles(
    owner: KnowledgeOwner,
    signal?: AbortSignal
  ): AsyncGenerator<KnowledgeExportFile> {
    const key = this.ownerPath(owner);
    const previous = KnowledgeLibrary.queues.get(key) ?? Promise.resolve();
    let unlockQueue!: () => void;
    const gate = new Promise<void>((done) => {
      unlockQueue = done;
    });
    const queued = previous.catch(() => undefined).then(() => gate);
    KnowledgeLibrary.queues.set(key, queued);
    await previous.catch(() => undefined);
    let release: (() => Promise<void>) | undefined;
    let activeStream: Readable | undefined;
    const abort = () => activeStream?.destroy(new Error('知识库导出已取消。'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      const base = await this.initialize(owner);
      release = await this.lock(base);
      await this.recover(base);
      const paths: string[] = [];
      for (const directory of [
        '.library',
        'notes',
        'documents',
        'conversations',
        'sources',
        'revisions',
        'assets',
      ]) {
        for (const path of await this.files(base, directory)) {
          signal?.throwIfAborted();
          if (
            path === '.library/write.lock' ||
            path.startsWith('.library/pending/') ||
            path.endsWith('.tmp') ||
            path.endsWith('.partial')
          )
            continue;
          paths.push(path);
        }
      }
      const guides = knowledgeExportGuide(
        (await this.state(base)).entries.map(publicEntry),
        new Set(paths),
        new Date().toISOString()
      );
      for (const guide of guides) {
        signal?.throwIfAborted();
        const bytes = markdownBytes(guide.markdown);
        activeStream = Readable.from([bytes]);
        const consumed = finished(activeStream);
        void consumed.catch(() => undefined);
        yield { path: guide.path, size: bytes.length, body: activeStream };
        await consumed;
        activeStream = undefined;
      }
      for (const path of paths) {
        signal?.throwIfAborted();
        const stream = await this.readStream(base, path);
        if (!stream) continue;
        activeStream = stream.body;
        const consumed = finished(activeStream);
        // The HTTP consumer can abort before requesting the iterator's next item.
        void consumed.catch(() => undefined);
        yield { path, ...stream };
        await consumed;
        activeStream = undefined;
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      activeStream?.destroy();
      try {
        await release?.();
      } finally {
        unlockQueue();
        if (KnowledgeLibrary.queues.get(key) === queued) KnowledgeLibrary.queues.delete(key);
      }
    }
  }
}
