import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KnowledgeLibrary } from './library';

describe('knowledge catalog concurrent reads', () => {
  it('reclassifies only matching cached SQLite threads without rewriting their archive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'disco-kb-catalog-unit-'));
    const owner = { tenantId: 'catalog-test', userId: 'reader' };
    const library = new KnowledgeLibrary(root);
    const rawContent = '{"role":"assistant","content":"子线程归档原文"}\n';
    const source = {
      source: 'codex' as const,
      kind: 'conversation' as const,
      title: '已缓存的会话',
      markdown: '子线程归档原文',
      rawContent,
      sourceVersion: {
        kind: 'codex-sqlite' as const,
        signature: 'current',
        visibleMessages: 1,
        sha256: createHash('sha256').update(rawContent).digest('hex'),
        byteLength: Buffer.byteLength(rawContent),
        recordCount: 1,
        complete: true,
        malformedRecords: 0,
      },
    };
    try {
      const done = (await library.upsertSource(owner, { ...source, sourceId: 'done' }))!;
      const pending = (await library.upsertSource(owner, { ...source, sourceId: 'pending' }))!;
      const rollout = (await library.upsertSource(owner, {
        ...source,
        sourceId: 'rollout',
        sourceVersion: { ...source.sourceVersion, kind: 'codex-rollout' },
      }))!;
      await library.markSummarized(owner, done.entry.id, done.contentHash, {
        disposition: 'archive_only',
      });
      const before = await library.get(owner, done.entry.id);
      await library.markInternalThread(owner, done.entry.id, 'stale');
      await library.markInternalThread(owner, rollout.entry.id, 'current');
      expect(await library.get(owner, done.entry.id)).toEqual(before);
      expect((await library.status(owner)).processing?.summary).toMatchObject({
        sources: { total: 3, completed: 1 },
        archivedOnly: 1,
        pending: 2,
        internalThreads: 0,
      });

      for (const item of [done, pending]) {
        await library.markInternalThread(owner, item.entry.id, 'current');
        await library.markInternalThread(owner, item.entry.id, 'current');
      }
      const reopened = new KnowledgeLibrary(root);
      expect(await reopened.status(owner)).toMatchObject({
        conversations: 3,
        processing: {
          summary: {
            sources: { total: 1, completed: 0 },
            internalThreads: 2,
            archivedOnly: 0,
            pending: 1,
            completed: 0,
          },
        },
      });
      expect(
        (await reopened.get(owner, rollout.entry.id))?.entry.sourceVersion?.subagent
      ).toBeUndefined();
      for (const item of [done, pending]) {
        expect(await reopened.get(owner, item.entry.id)).toMatchObject({
          entry: { sourceVersion: { ...source.sourceVersion, subagent: true } },
          contentHash: item.contentHash,
          markdown: source.markdown,
        });
        const rawPath = join(reopened.ownerPath(owner), 'sources', `${item.entry.id}.jsonl`);
        expect(await readFile(rawPath, 'utf8')).toBe(rawContent);
      }
    } finally {
      if (
        dirname(resolve(root)) === resolve(tmpdir()) &&
        basename(root).startsWith('disco-kb-catalog-unit-')
      )
        await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the owner lock until all metadata reads settle after a corrupt entry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'disco-kb-catalog-unit-'));
    const owner = { tenantId: 'catalog-test', userId: 'reader' };
    const library = new KnowledgeLibrary(root);
    let releaseReads!: () => void;
    const readsReleased = new Promise<void>((done) => {
      releaseReads = done;
    });
    let concurrentReadStarted!: () => void;
    const readStarted = new Promise<void>((done) => {
      concurrentReadStarted = done;
    });
    try {
      for (let number = 0; number < 3; number++)
        await library.upsertSource(owner, {
          source: 'manual',
          sourceId: `entry-${number}`,
          kind: 'note',
          title: `笔记 ${number}`,
          markdown: `# 笔记 ${number}`,
        });
      const access = library as unknown as {
        read(base: string, file: string): Promise<Buffer | null>;
        exclusive<T>(
          owner: { tenantId: string; userId: string },
          task: () => Promise<T>
        ): Promise<T>;
      };
      const read = access.read.bind(library);
      let failed = false;
      vi.spyOn(access, 'read').mockImplementation(async (base, file) => {
        if (file.startsWith('.library/entries/')) {
          if (!failed) {
            failed = true;
            throw new Error('synthetic corrupt metadata');
          }
          concurrentReadStarted();
          await readsReleased;
        }
        return read(base, file);
      });
      const catalog = library.catalog(owner);
      const rejected = expect(catalog).rejects.toThrow('synthetic corrupt metadata');
      await readStarted;
      let nextEntered = false;
      const next = access.exclusive(owner, async () => {
        nextEntered = true;
      });
      await new Promise((done) => setTimeout(done, 20));
      expect(nextEntered).toBe(false);
      releaseReads();
      await rejected;
      await next;
      expect(nextEntered).toBe(true);
      expect((await library.status(owner)).total).toBe(3);
    } finally {
      releaseReads();
      vi.restoreAllMocks();
      // This test owns exactly the newly-created temporary directory.
      if (
        dirname(resolve(root)) === resolve(tmpdir()) &&
        basename(root).startsWith('disco-kb-catalog-unit-')
      )
        await rm(root, { recursive: true, force: true });
    }
  });
});
