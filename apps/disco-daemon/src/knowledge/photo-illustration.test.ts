import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractCases, planArticles, prepareArticle } from './editorial.js';
import { cropCaptionPath, KnowledgeLibrary } from './library.js';
import { photoCase, photoMaterial, photoPreview } from './photo-illustration.js';

const owner = { tenantId: 'photo-test', userId: 'author' };
const digest = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex');
const frame = 'RAW8315';
let root: string, project: string, library: KnowledgeLibrary;

import { knowledgePaths } from './runtime';

const host = () => ({
  paths: knowledgePaths({}),
  library,
  settings: { host: { ...owner, codexHome: join(root, 'private-home'), token: 'fixture' } },
});
const save = (path: string, value: unknown) =>
  writeFile(
    join(project, path),
    Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)
  );
const cropLink = (ratio = '4∶5') =>
  `[裁剪取景 ${ratio}](${join(project, 'export', '成片', `${frame}.jpg`)})`;
async function transcript(link = cropLink(), role = 'assistant') {
  const rawContent = `${JSON.stringify({ type: 'session_meta', payload: { id: 'source', cwd: project, historySource: 'codex-sqlite' } })}\n`;
  return (await library.upsertSource(owner, {
    source: 'codex',
    sourceId: 'source',
    kind: 'conversation',
    title: '摄影讨论',
    markdown: `# 返图\n\n## user · 2025-02-28\n\n请对照照片取景。\n\n## ${role} · 2025-03-01\n\n🙂 [交互对比页](${join(project, 'export', 'page.html')})\n\n${link}`,
    rawContent,
    sourceVersion: {
      kind: 'codex-sqlite',
      sha256: digest(rawContent),
      byteLength: Buffer.byteLength(rawContent),
      recordCount: 1,
      complete: true,
      malformedRecords: 0,
    },
  }))!;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disco-photo-chain-'));
  project = join(root, 'camera');
  const home = join(root, 'private-home');
  await mkdir(home);
  vi.stubEnv('DISCO_HOME', home);
  vi.stubEnv('DISCO_DATA_HOME', home);
  vi.stubEnv('DISCO_KNOWLEDGE_CONFIG', join(home, 'config', 'knowledge.json'));
  vi.stubEnv('DISCO_KNOWLEDGE_PRIVATE_ROOTS', '[]');
  library = new KnowledgeLibrary(join(root, 'library'));
  for (const sub of ['export/校验', 'export/预览', 'export/成片', 'picks', 'captures/originals'])
    await mkdir(join(project, sub), { recursive: true });
  // Deterministic horizontal gradient, off-centre 4:5 crop and a brighter,
  // structurally identical edit. No application or personal fixtures required.
  const original = await sharp(
    Buffer.from(Array.from({ length: 128 * 100 }, (_, i) => (i % 128) * 2)),
    { raw: { width: 128, height: 100, channels: 1 } }
  )
    .jpeg({ quality: 97 })
    .toBuffer();
  const before = await sharp(original)
    .extract({ left: 8, top: 0, width: 80, height: 100 })
    .jpeg()
    .toBuffer();
  const after = await sharp(before).linear(1.04, 10).jpeg().toBuffer();
  const photo = {
    id: frame,
    preset: 'V2 B',
    source: `${frame}.raw`,
    reference: 'candidate.png',
    number: '1',
    dimensions: [80, 100],
    pixel_rect: [8, 0, 88, 100],
    photo: `成片/${frame}.jpg`,
  };
  const choice = {
    id: frame,
    raw: photo.source,
    version: 'V2',
    code: 'B',
    sha256: digest('pick'),
    file: photo.reference,
    source_file: join(project, 'captures', frame, 'candidate.png'),
  };
  await save(photo.source, 'sensor');
  await save(`captures/originals/${frame}.jpg`, original);
  await save('export/预览/1_原片.jpg', before);
  await save('export/预览/1_精修.jpg', after);
  await save(`export/${photo.photo}`, after);
  await save('picks/test_合并选片.json', {
    versions: { [frame]: 'V2' },
    selections: { [frame]: ['B'] },
    files: [choice],
  });
  await save('export/成片清单.json', { album: 'test', selection: 'picks', photos: [photo] });
  const fig = {
    key: `${frame} · V2 B`,
    num: '1',
    w: 80,
    h: 100,
    old: '预览/1_原片.jpg',
    new: '预览/1_精修.jpg',
    photo: photo.photo,
  };
  await save('export/page.html', `const data=${JSON.stringify([fig])};`);
  await save('export/校验/1.json', {
    id: frame,
    selection: photo.preset,
    source: photo.source,
    source_sha256: digest('sensor'),
    file_sha256: { photo: digest(after), new: digest(after), reference: choice.sha256 },
    photoshop: {
      ok: true,
      crop: photo.pixel_rect,
      source: { width: 128, height: 100 },
      final: { width: 80, height: 100 },
      preview_check: { equal: true },
      smart_object_check: { equal: true },
    },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const dir = resolve(root);
  if (!dir.startsWith(resolve(tmpdir()) + sep) || !dir.includes('disco-photo-chain-'))
    throw new Error('Unsafe test root');
  await rm(dir, { recursive: true, force: true });
});

describe('crop evidence from a host transcript', () => {
  it('binds one crop and one supplementary before/after pair to the exact published source', async () => {
    const src = await transcript();
    const p = await photoMaterial(host(), owner, src);
    expect(p?.extent).toEqual([8, 0, 88, 100]);
    const illustration = photoCase(src, p!)!;
    expect(illustration.text).toContain('右侧裁去 40 像素');
    const [draft] = extractCases({ cases: [] }, src, [], [], new Set(), [illustration]);
    expect(draft.edition).toMatchObject({ standalone: true, caseStudy: false });
    const saved = (await library.upsertSource(owner, draft))!;
    const [plan] = planArticles(await library.snapshot(owner), new Set());
    const work = (await prepareArticle(library, owner, plan))!;
    expect(work.job.facts[0].passages[0]).toContain('8、0、88、100');
    expect(JSON.stringify(work.job)).not.toContain(frame);
    const paragraphs = [
      { text: '取景范围决定成片边界。', evidence: [1] },
      { text: '取景左边界离原幅左侧 8 像素。', evidence: [1] },
    ];
    expect(() =>
      work.compose({ paragraphs: [paragraphs[0], { ...paragraphs[1], evidence: [2] }] })
    ).toThrow('Unbound evidence');
    const article = work.compose({ paragraphs });
    const result = (await library.upsertSource(owner, article))!;
    expect(result.entry.edition?.caseIds).toEqual([saved.entry.id]);
    const rows = result.entry.edition!.paragraphs;
    expect(rows.map((r) => r.interactive?.kind)).toEqual([undefined, 'crop', 'compare']);
    expect(rows[2].supplement).toBe(true);
    expect(result.markdown).toContain('## 补充资料');
    expect(result.markdown).toContain('8、0、88、100');
    expect(result.markdown.match(/<a id="ref/g)).toHaveLength(1);
    expect(JSON.stringify(result.entry.edition)).not.toContain(frame);
    expect(result.markdown).not.toContain(frame);
    for (const row of rows) {
      expect(row.citations).toHaveLength(1);
      const ref = row.citations[0];
      expect(ref.id).toBe(src.entry.id);
      expect(src.markdown.slice(ref.start, ref.end)).toBe(cropLink());
    }
    const map = illustration.audit;
    const caption = cropCaptionPath(result.entry.id, map)!;
    expect(cropCaptionPath(result.entry.id, { ...map, extent: [9, 0, 89, 100] })).not.toBe(caption);
    expect(
      cropCaptionPath(result.entry.id, {
        ...map,
        original: { ...map.original, attachmentId: digest('stale') },
      })
    ).not.toBe(caption);
    const path = join(library.ownerPath(owner), caption);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, '观察左边缘的灯柱。');
    const view = await library.get(owner, result.entry.id, true);
    expect(view?.entry.edition?.paragraphs[1].interactive?.caption).toContain('灯柱');
    expect(
      (await library.get(owner, result.entry.id))?.entry.edition?.paragraphs[1].interactive?.caption
    ).not.toContain('灯柱');
    expect(
      (await library.list(owner, { edition: 'wiki', query: '灯柱' })).entries[0]?.searchMatch
        ?.paragraph
    ).toBe(1);
    await writeFile(path, '<script>灯柱</script>');
    expect((await library.list(owner, { edition: 'wiki', query: '灯柱' })).entries).toHaveLength(0);
    const ids = [map.original, map.pair.before, map.pair.after].map((v) => v.attachmentId);
    expect(new Set(ids).size).toBe(3);
    for (const [index, id] of ids.entries()) {
      expect(id).toMatch(/^photo-[a-f0-9]{64}$/u);
      const bytes = await photoPreview(host(), owner, src.entry.id, id, index === 0);
      expect(await sharp(bytes).metadata()).toMatchObject({
        format: 'webp',
        width: index === 0 ? 128 : 80,
        height: 100,
      });
    }
    expect(
      await photoPreview(host(), owner, src.entry.id, `photo-${'0'.repeat(64)}`, false)
    ).toBeUndefined();
    expect(await photoPreview(host(), owner, saved.entry.id, ids[1], false)).toBeUndefined();
    expect(
      await photoPreview(host(), { ...owner, userId: 'other' }, src.entry.id, ids[0], false)
    ).toBeUndefined();
    await library.remove(owner, src.entry.id);
    expect(await photoPreview(host(), owner, src.entry.id, ids[0], false)).toBeUndefined();
    expect(await prepareArticle(library, owner, plan)).toBeUndefined();
  });
  it('rejects ambiguous links, changed ratios, inconsistent dimensions and stale transcripts', async () => {
    const src = await transcript(cropLink('4：5'));
    const photo = (await photoMaterial(host(), owner, src))!;
    expect(photo).toBeDefined();
    expect(photoCase(src, photo)?.audit.kind).toBe('crop');
    for (const invalid of [
      { ...src, entry: { ...src.entry, historical: true } },
      { ...src, entry: { ...src.entry, source: 'disco' as const } },
      { ...src, markdown: cropLink('3:2') },
      { ...src, markdown: `${cropLink()}\n${cropLink('4:5')}` },
      { ...src, markdown: cropLink().replace(frame, 'RAW9999') },
      { ...src, markdown: `!${cropLink()}` },
    ])
      expect(photoCase(invalid, photo)).toBeUndefined();
    expect(photoCase(src, { ...photo, origin: [80, 100] })).toBeUndefined();
    expect(photoCase(src, { ...photo, extent: [8, 0, 90, 100] })).toBeUndefined();
    expect(
      photoCase(src, { ...photo, size: [128, 100], extent: [0, 0, 128, 100] })
    ).toBeUndefined();
    const unauthorized = await transcript(cropLink(), 'user');
    expect(await photoMaterial(host(), owner, unauthorized)).toBeUndefined();
    expect(await photoMaterial(host(), owner, src)).toBeUndefined();
  });
  it('does not serve stale image bytes even when a replacement has the same dimensions', async () => {
    const src = await transcript();
    const photo = (await photoMaterial(host(), owner, src))!;
    const illustration = photoCase(src, photo)!;
    const target = illustration.audit.pair.before.attachmentId;
    const wrong = await sharp(
      Buffer.from(Array.from({ length: 80 * 100 }, (_, i) => 255 - (i % 80) * 2)),
      { raw: { width: 80, height: 100, channels: 1 } }
    )
      .jpeg()
      .toBuffer();
    await save('export/预览/1_原片.jpg', wrong);
    expect(await photoMaterial(host(), owner, src)).toBeUndefined();
    expect(await photoPreview(host(), owner, src.entry.id, target, true)).toBeUndefined();
    expect(await photo.before.preview(false)).toBeUndefined();
  });
});
