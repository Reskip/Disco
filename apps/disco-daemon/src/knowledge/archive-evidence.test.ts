import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  createDatabaseAsync,
  createTenantScopedDatabaseProxy,
  runMigrations,
  SessionRepository,
  UsersRepository,
} from '@disco/core/db';
import type { KnowledgeEntryDetail, TenantID } from '@disco/core/types';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalUploadStagingStore } from '../host/local/upload-staging-store.js';
import { MetadataUploadStagingStore } from '../utils/metadata-upload-staging-store.js';
import {
  configureUploadStagingStore,
  resetUploadStagingStoreForTests,
} from '../utils/upload-staging.js';
import { type ArchiveBlock, archiveCase, archiveEvidence } from './archive-evidence.js';
import { extractCases, improvesCase, planArticles, prepareArticle } from './editorial.js';
import { KnowledgeLibrary } from './library.js';
import { KnowledgeRuntime } from './runtime.js';
import { readEvidenceArchive } from './verified-uploads.js';

const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const scripts = fileURLToPath(new URL('../../../../scripts/', import.meta.url));
const pythonExecutable = ['python3', 'python']
  .map((name) =>
    spawnSync(name, ['-I', '-B', '-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
  )
  .find((p) => p.status === 0)
  ?.stdout.trim();
const settings = {
  pythonExecutable: pythonExecutable ?? '',
  scriptPath: join(scripts, 'knowledge-summarize.py'),
};
const zipRef = 'upl_f1b7f860-d429-4c1e-80ed-132e67287410';
const imageRef = 'upl_948cc1da-f91e-4a42-817e-b1386972337a';
const imageRow = (ref = imageRef) => `- [地图.png](/uploads/${ref}/content) (image/png, 102 B)`;
const zipRow = (ref = zipRef) =>
  `- [轨迹.zip](https://example.invalid/_uploads/${ref}) (application/zip, 12 KiB)`;
const owner = { tenantId: 'default', userId: 'writer' };
const session = 'sample';
const coverage: ArchiveBlock = {
  kind: 'coverage',
  version: 1,
  caption: '区间覆盖',
  before: 1,
  total: 9,
  edges: ['East', 'West', 'South'],
  covered: [1],
  tunnel: 0,
};
const base = {
  source: 'disco' as const,
  kind: 'conversation' as const,
  title: '出行讨论',
  sourceId: session,
};
let root: string;
let library: KnowledgeLibrary;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disco-archive-chain-'));
  const home = join(root, 'home');
  await mkdir(home);
  vi.stubEnv('DISCO_HOME', home);
  vi.stubEnv('DISCO_DATA_HOME', home);
  vi.stubEnv('DISCO_KNOWLEDGE_CONFIG', join(home, 'config', 'knowledge.json'));
  vi.stubEnv('DISCO_KNOWLEDGE_PRIVATE_ROOTS', '[]');
  library = new KnowledgeLibrary(join(root, 'library'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const dir = resolve(root);
  if (!dir.startsWith(resolve(tmpdir()) + sep) || !dir.includes('disco-archive-chain-'))
    throw new Error('Unsafe test root');
  await rm(dir, { recursive: true, force: true });
});
async function source(md: string) {
  return (await library.upsertSource(owner, { ...base, markdown: md }))!;
}
describe('archive evidence boundaries', () => {
  it('binds the original attachment row offsets and requires an unambiguous same-turn report', async () => {
    const md = ['## user · 1', '🙂', imageRow(), '## assistant · 2', zipRow()].join('\n');
    const src = await source(md);
    const link = archiveCase(src, zipRef, coverage, 'a'.repeat(64));
    expect(link).toBeDefined();
    expect(link?.report).toBeUndefined();
    expect(md.slice(...link!.ranges[0])).toBe(zipRow());
    const sameTurn = { ...src, markdown: [imageRow(), zipRow()].join('\n') };
    expect(archiveCase(sameTurn, zipRef, coverage, 'a'.repeat(64))?.report).toMatchObject({
      id: src.entry.id,
      attachmentId: `report-${imageRef}-${'a'.repeat(64)}`,
    });
    for (const hash of [undefined, '../private', 'a'.repeat(63), 'Z'.repeat(64)])
      expect(archiveCase(sameTurn, zipRef, coverage, hash)?.report).toBeUndefined();
    const ambiguous = { ...src, markdown: [imageRow(), imageRow(zipRef), zipRow()].join('\n') };
    expect(archiveCase(ambiguous, zipRef, coverage, 'a'.repeat(64))?.report).toBeUndefined();
    expect(archiveCase(sameTurn, imageRef, coverage)).toBeUndefined();
  });
  it('rejects malformed totals, duplicate ranges, invalid tunnel indices and embedded code', async () => {
    const doc = await source(zipRow());
    for (const changed of [
      { covered: [0, 0] },
      { covered: [2] },
      { before: 9 },
      { total: 0 },
      { tunnel: 2 },
      { caption: '<img>' },
      { onclick: 'script' },
    ]) {
      expect(archiveCase(doc, zipRef, { ...coverage, ...changed } as ArchiveBlock)).toBeUndefined();
    }
    expect(archiveCase(doc, zipRef, coverage)?.audit).toEqual(coverage);
    const raw = archiveCase(doc, zipRef, coverage, 'a'.repeat(64))!;
    const [draft] = extractCases({ cases: [{ ...raw, purpose: 'illustration' }] }, doc, [], []);
    // A model returning an audit or report object must never make it trusted.
    expect(draft.edition.paragraphs[0].interactive).toBeUndefined();
    expect(draft.edition.paragraphs[0].image).toBeUndefined();
    expect(draft.edition.standalone).toBe(false);
    const [verified] = extractCases({ cases: [] }, doc, [], [], new Set(), [raw]);
    expect(improvesCase(draft.edition, verified.edition)).toBe(true);
    expect(improvesCase(verified.edition, draft.edition)).toBe(false);
    expect(improvesCase(verified.edition, verified.edition)).toBe(false);
  });
  it('does not open unrelated text, retired sources, or files with the wrong media type', async () => {
    const doc = await source(zipRow());
    const read = vi.fn(async () => undefined);
    const settings = { scriptPath: join(root, 'summarize.py'), pythonExecutable: process.execPath };
    const other: KnowledgeEntryDetail[] = [
      { ...doc, entry: { ...doc.entry, historical: true } },
      { ...doc, entry: { ...doc.entry, source: 'codex' } },
      { ...doc, entry: { ...doc.entry, kind: 'document' } },
      { ...doc, markdown: `见附件 ${zipRow()}` },
      { ...doc, markdown: zipRow().replace('application/zip', 'application/pdf') },
      { ...doc, markdown: zipRow().replace('.zip', '.exe') },
    ];
    for (const item of other) expect(await archiveEvidence(item, settings, read)).toEqual([]);
    expect(await archiveEvidence(doc, undefined, read)).toEqual([]);
    expect(await archiveEvidence(doc, { ...settings, scriptPath: 'relative.py' }, read)).toEqual(
      []
    );
    expect(read).not.toHaveBeenCalled();
    expect(
      await archiveEvidence({ ...doc, markdown: `${zipRow()}\n${zipRow()}` }, settings, read)
    ).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(zipRef);
  });
  it('fails closed when evidence analysis is unavailable', async () => {
    const doc = await source(zipRow());
    expect(
      await archiveEvidence(
        doc,
        { pythonExecutable: join(root, 'missing'), scriptPath: settings.scriptPath },
        async () => Buffer.from('bad')
      )
    ).toEqual([]);
  });
});

// Reuse the parser's synthetic inputs, without copying production conversations or archives.
function syntheticZip(kind: 'gps' | 'rail', png: Buffer) {
  const code = [
    'import runpy,sys',
    'f=runpy.run_path(sys.argv[1])',
    "gps=sys.argv[2]=='gps'",
    "scope='run/' if gps else ''",
    "suffix='_处理对照.png' if gps else '_去隧道预览.png'",
    'data=f[sys.argv[2]]()',
    "data[scope+'test'+suffix]=sys.stdin.buffer.read()",
    "sys.stdout.buffer.write(f['archive'](data,scope))",
  ].join('\n');
  return execFileSync(
    settings.pythonExecutable,
    ['-I', '-B', '-c', code, join(scripts, 'knowledge_evidence_data.test.py'), kind],
    { input: png, windowsHide: true, timeout: 10000 }
  );
}

describe.skipIf(!pythonExecutable)('staged attachment to published article', () => {
  it('retains validated data when the report fails image validation, without falling back to an unrelated PNG', async () => {
    const src = await source(['## user · 2026-01-01', imageRow(), zipRow()].join('\n'));
    const evidence = await archiveEvidence(src, settings, async () =>
      syntheticZip('gps', Buffer.from('invalid png'))
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0].report).toBeUndefined();
    const [draft] = extractCases(
      { cases: [] },
      src,
      [],
      [{ id: src.entry.id, attachmentId: 'other', caption: '另一张图' }],
      new Set(),
      evidence
    );
    await library.upsertSource(owner, draft);
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    const article = work.compose({
      paragraphs: [
        { text: '可以通过时间间隔识别记录中断。', evidence: [1] },
        { text: '这次记录中断 150 秒。', evidence: [1], imageEvidence: 1 },
      ],
    });
    const stored = (await library.upsertSource(owner, article))!;
    expect(stored.entry.edition!.paragraphs.filter((row) => row.image)).toHaveLength(0);
    expect(stored.entry.edition!.paragraphs[1].interactive).toMatchObject({
      kind: 'gaps',
      gaps: [{ duration: 150 }],
    });
    expect(stored.markdown).toContain('1.5208');
    expect(stored.markdown).not.toContain(imageRef);
  }, 15000);
  it('does not promote malformed archives or invent evidence on a read miss', async () => {
    const src = await source(zipRow());
    for (const data of [Buffer.from('not a valid ZIP file'), undefined])
      expect(await archiveEvidence(src, settings, async () => data)).toEqual([]);
    expect((await library.snapshot(owner)).some((row) => row.edition)).toBe(false);
  });

  it.each(['gps', 'rail'] as const)(
    'verifies the %s archive and preview, then revokes a stale source',
    async (kind) => {
      const raw = await createDatabaseAsync({ dialect: 'sqlite', url: ':memory:' });
      const db = createTenantScopedDatabaseProxy(raw);
      const runtime = new KnowledgeRuntime({ libraryRoot: root }, db, {});
      Object.defineProperty(runtime, 'library', { value: library });
      try {
        await runMigrations(raw);
        const user = await new UsersRepository(raw).create({
          username: 'archive_qa',
          email: 'archive@example.invalid',
          name: '甲',
          role: 'member',
        });
        const session = await new SessionRepository(raw).create({
          created_by: user!.user_id,
          title: '出行',
          working_directory: root,
        });
        const account = { ...owner, userId: user!.user_id };
        const uploadOwner = {
          tenantId: account.tenantId as TenantID,
          createdBy: user!.user_id,
          sessionId: session.session_id,
          agentId: null,
        };
        const staging = new MetadataUploadStagingStore(
          db,
          new LocalUploadStagingStore(() => join(root, 'staging'))
        );
        configureUploadStagingStore(() => staging);
        const upload = (name: string, mimeType: string, body: Buffer) =>
          staging.stage({
            owner: uploadOwner,
            provenance: 'browser',
            name,
            mimeType,
            body: Readable.from(body),
            checksum: digest(body),
          });
        const png = await sharp({
          create: { width: 45, height: 30, channels: 3, background: '#413E32' },
        })
          .png()
          .toBuffer();
        const image = await upload('report.png', 'image/png', png);
        const zip = await upload('test.zip', 'application/zip', syntheticZip(kind, png));
        const markdown = [
          '## user · 2026-03-03',
          '🙂 请核实数据',
          imageRow(image.ref),
          zipRow(zip.ref),
        ].join('\n');
        const input = { ...base, sourceId: session.session_id, markdown };
        const src = (await library.upsertSource(account, input))!;
        const read = vi.fn((ref: string) =>
          readEvidenceArchive(db, account, session.session_id, ref)
        );
        const evidence = await archiveEvidence(src, settings, read);
        expect(read).toHaveBeenCalledExactlyOnceWith(zip.ref);
        expect(evidence).toHaveLength(1);
        const audit = evidence[0].audit;
        if (kind === 'gps')
          expect(audit).toMatchObject({
            kind: 'gaps',
            gaps: [{ duration: 150, km: 1.5208, added: 1 }],
          });
        else
          expect(audit).toMatchObject({
            kind: 'coverage',
            total: 9,
            before: 1,
            covered: [1],
            tunnel: 1,
          });
        const key = `report-${image.ref}-${digest(png)}`;
        const preview = () => runtime.reportPreview(account, src.entry.id, key, false);
        expect(evidence[0].report?.attachmentId).toBe(key);
        const [draft] = extractCases({ cases: [] }, src, [], [], new Set(), evidence);
        expect(draft.edition).toMatchObject({ caseStudy: false, standalone: true });
        const item = (await library.upsertSource(account, draft))!;
        expect(await preview()).toBeUndefined();
        const [plan] = planArticles(await library.snapshot(account), new Set());
        const work = (await prepareArticle(library, account, plan))!;
        expect(work.job.facts[0].passages[0]).not.toContain('upl_');
        expect(work.job.facts[0].passageContext[0].role).toBe('user');
        const article = work.compose({
          paragraphs: [
            { text: '基于原始记录核对求值范围。', evidence: [1] },
            {
              text: kind === 'gps' ? '这段间隔持续 150 秒。' : '共有 9 条区间。',
              evidence: [1],
              interactive: { kind: 'coverage', before: 9001 },
            },
          ],
        });
        const published = (await library.upsertSource(account, article))!;
        const rows = published.entry.edition!.paragraphs;
        expect(rows[0].interactive).toBeUndefined();
        expect(rows[1].interactive).toEqual(audit);
        expect(rows[1].image?.attachmentId).toBe(key);
        expect(rows.filter((p) => p.image)).toHaveLength(1);
        const ref = rows[1].citations[0];
        expect(ref.id).toBe(src.entry.id);
        expect(src.markdown.slice(ref.start, ref.end)).toBe(zipRow(zip.ref));
        expect(published.markdown).toContain('## 图表数据');
        expect(published.markdown).toContain(kind === 'gps' ? '1.5208' : '| East | West | 新增 |');
        expect(published.markdown.match(/<a id="ref/g)).toHaveLength(1);
        expect(published.markdown).not.toContain('upl_');
        expect(published.entry.sourceReferences).toEqual([
          expect.objectContaining({ id: src.entry.id, contentHash: src.contentHash }),
        ]);
        expect(published.entry.edition!.caseIds).toEqual([item.entry.id]);
        expect(await sharp(await preview()).metadata()).toMatchObject({
          format: 'webp',
          width: 45,
          height: 30,
        });
        expect(await runtime.reportPreview(owner, src.entry.id, key, false)).toBeUndefined();
        expect(
          await runtime.reportPreview(account, src.entry.id, `${key}x`, false)
        ).toBeUndefined();
        expect(
          await runtime.reportPreview(
            account,
            src.entry.id,
            key.replace(digest(png), '1'.repeat(64)),
            false
          )
        ).toBeUndefined();
        await library.upsertSource(account, {
          ...input,
          markdown: `${markdown}\n\n## user · 2\n重新核对`,
        });
        expect(await preview()).toBeDefined();
        await library.upsertSource(account, {
          ...input,
          markdown: markdown.replace(zip.ref, zipRef),
        });
        expect(await preview()).toBeUndefined();
        expect(await prepareArticle(library, account, plan)).toBeUndefined();
      } finally {
        await runtime.stop();
        resetUploadStagingStoreForTests();
        (raw as unknown as { $client: { close: () => void } }).$client.close();
      }
    },
    30000
  );
});
