import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KnowledgeLibrary } from './library';
import { attachLinkedFigures, linkedFigureHints, linkedFigurePreview } from './linked-figures';
import { knowledgePaths } from './runtime';

const owner = { tenantId: 'tenant-test', userId: 'case-test' };
let root: string;
let project: string;
let image: string;
let lib: KnowledgeLibrary;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disco-linked-test-'));
  project = join(root, 'project');
  await mkdir(project);
  const home = join(root, 'home');
  await mkdir(home);
  vi.stubEnv('DISCO_HOME', home);
  vi.stubEnv('DISCO_DATA_HOME', home);
  vi.stubEnv('DISCO_KNOWLEDGE_CONFIG', join(home, 'config', 'knowledge.json'));
  vi.stubEnv('DISCO_KNOWLEDGE_PRIVATE_ROOTS', '[]');
  lib = new KnowledgeLibrary(join(root, 'library'));
  image = join(project, 'preview_01234.jpg');
  await sharp({ create: { width: 2900, height: 200, channels: 3, background: '#404040' } })
    .jpeg()
    .withMetadata()
    .toFile(image);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
async function setup(
  link: string,
  body = '相片 01234',
  role = 'assistant',
  aliases: string[] = []
) {
  const runtime = {
    paths: knowledgePaths({}),
    library: lib,
    settings: {
      conversationsOnly: true,
      host: { ...owner, token: 'mock', codexHome: join(root, 'private'), figureJunctions: aliases },
    },
  };
  const rawContent = `${JSON.stringify({
    type: 'session_meta',
    payload: { id: 'sample', cwd: project, historySource: 'codex-sqlite' },
  })}\n`;
  const text = `# 示例\n\n## ${role} · 2026-01-01\n\n${link}`;
  const src = (await lib.upsertSource(owner, {
    source: 'codex',
    sourceId: 'sample',
    kind: 'conversation',
    title: 'test',
    markdown: text,
    rawContent,
    sourceVersion: {
      kind: 'codex-sqlite',
      sha256: createHash('sha256').update(rawContent).digest('hex'),
      byteLength: Buffer.byteLength(rawContent),
      recordCount: 1,
      complete: true,
      malformedRecords: 0,
    },
  }))!;
  const info = (await lib.upsertSource(owner, {
    source: 'manual',
    kind: 'note',
    sourceId: 'test-case',
    title: '示例笔记',
    markdown: body,
    automated: true,
    sourceReferences: [{ id: src.entry.id, contentHash: src.contentHash, title: 'test' }],
    edition: {
      kind: 'case',
      domain: '摄影',
      section: '光线',
      concept: '光向',
      aliases: [],
      paragraphs: [
        {
          start: 0,
          end: body.length,
          citations: [{ id: src.entry.id, start: text.indexOf(link), end: text.length }],
        },
      ],
    },
  }))!;
  return { runtime, info, src, row: info.entry.edition!.paragraphs[0] };
}
it('binds only the illustrated passage and re-resolves the subject once in prose without filenames', async () => {
  const { runtime, info, row } = await setup(
    `检查轮廓。下一张 09876。\n![01234 对比图](${image})\n![09876 细节](${join(project, 'other.jpg')})`
  );
  const ref = row.citations[0];
  ref.end = ref.start + 14;
  const hints = await linkedFigureHints(runtime, owner, info);
  expect([...hints]).toEqual([
    [JSON.stringify([ref.id, ref.start, ref.end]), { subject: '01234', caption: '01234 对比图' }],
  ]);
  expect(row.image).toBeUndefined();
  info.markdown = '放大看轮廓，两侧的过渡有什么区别？';
  row.end = info.markdown.length;
  row.figureSubject = '01234';
  const second = { ...row };
  info.entry.edition!.paragraphs.push(second);
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image?.caption).toBe('01234 对比图');
  expect(second.image).toBeUndefined();
  expect((await linkedFigureHints(runtime, { ...owner, userId: 'other' }, info)).size).toBe(0);
});
it('keeps a crop comparison from being repeated as a static lead image', async () => {
  const { runtime, info, row } = await setup(`![01234 对比图](${image})`);
  info.entry.edition!.paragraphs.push({
    ...row,
    interactive: {
      version: 1,
      kind: 'crop',
      origin: [10, 10],
      extent: [1, 0, 9, 10],
      original: { id: info.entry.id, attachmentId: 'photo-01234', caption: '原片' },
    },
  });
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
});
it('projects a unique matching source image without copying it and revalidates every request', async () => {
  const { runtime, info, row } = await setup(
    `![01234 对比图](${image})\n![09999 对比图](${join(project, 'other.jpg')})`
  );
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toEqual({
    id: info.entry.id,
    attachmentId: expect.stringMatching(/^figure-[a-f0-9]{64}$/),
    caption: '01234 对比图',
  });
  const id = row.image!.attachmentId;
  expect((await lib.get(owner, info.entry.id))?.entry.edition?.paragraphs[0].image).toBeUndefined();
  for (const large of [false, true]) {
    const result = await linkedFigurePreview(runtime, owner, info.entry.id, id, large);
    expect(result).toBeDefined();
    const meta = await sharp(result!).metadata();
    expect(meta.width).toBe(large ? 2800 : 1280);
    expect(meta.format).toBe('webp');
    expect(meta.exif).toBeUndefined();
  }
  await writeFile(image, 'gone');
  expect(await linkedFigurePreview(runtime, owner, info.entry.id, id, false)).toBeUndefined();
});
it('rejects other tenants, incorrect versions, altered projections and ambiguous item numbers', async () => {
  const { runtime, info, row, src } = await setup(`![对比](${image})`);
  await attachLinkedFigures(runtime, { ...owner, tenantId: 'other' }, info);
  expect(row.image).toBeUndefined();
  await attachLinkedFigures(runtime, { ...owner, userId: 'other' }, info);
  expect(row.image).toBeUndefined();
  info.entry.sourceReferences![0].contentHash = 'wrong';
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
  info.entry.sourceReferences![0].contentHash = src.contentHash;
  info.markdown = '相片 09999';
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
  info.markdown = '相片 01234';
  row.citations[0].end += 50;
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
  row.citations[0].end -= 50;
  await lib.upsertSource(owner, {
    source: 'codex',
    sourceId: 'sample',
    title: 'test',
    kind: 'conversation',
    markdown: `${src.markdown} revision`,
  });
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
});
it('requires an explicit migration junction and forbids a nested escape', async () => {
  const alias = join(root, 'legacy');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(project, alias, kind);
  const { runtime, info, row } = await setup(`[01234 对比图](${join(alias, 'preview_01234.jpg')})`);
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeUndefined();
  runtime.settings.host.figureJunctions.push(alias);
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image).toBeDefined();
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(project, 'escape'), kind);
  await writeFile(join(outside, '01234.jpg'), 'content');
  const second = await setup(
    `![01234](${join(alias, 'escape', '01234.jpg')})`,
    '相片 01234',
    'assistant',
    [alias]
  );
  await attachLinkedFigures(second.runtime, owner, second.info);
  expect(second.row.image).toBeUndefined();
});
it('ignores links in user text, fenced examples and network paths, preserving existing previews', async () => {
  for (const [role, text] of [
    ['user', `![图](${image})`],
    ['assistant', `~~~\n![图](${image})\n~~~`],
    ['assistant', '![图](https://example.invalid/01234.jpg)'],
  ]) {
    const { runtime, info, row } = await setup(text, '相片 01234', role);
    await attachLinkedFigures(runtime, owner, info);
    expect(row.image).toBeUndefined();
  }
  const { runtime, info, row } = await setup(`![图](${image})`);
  row.image = { id: 'old', attachmentId: 'existing', caption: '图片' };
  await attachLinkedFigures(runtime, owner, info);
  expect(row.image.id).toBe('old');
});
