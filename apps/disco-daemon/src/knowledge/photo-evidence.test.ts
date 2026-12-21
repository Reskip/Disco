import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { photoEvidence } from './photo-evidence.js';
import { knowledgePaths } from './runtime';

const owner = { tenantId: 'photo-fixture', userId: 'photo-fixture' };
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
let cwd: string;
const id = 'RAW4321';
const source = () => ({
  cwd,
  markdown: `\n## assistant · 1\n${id} [打开交互对比页](${join(cwd, 'set', 'page.html')})`,
});
const runtime = () =>
  ({
    paths: knowledgePaths({}),
    settings: { host: { ...owner, codexHome: join(tmpdir(), 'other-home') } },
  }) as Parameters<typeof photoEvidence>[0];
const resolve = () => photoEvidence(runtime(), owner, source(), id);
const put = (p: string, value: unknown) =>
  writeFile(
    join(cwd, p),
    Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)
  );
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'photo-test-'));
  for (const name of ['set/校验', 'set/成片', 'set/预览', 'selections', 'upstream/originals'])
    await mkdir(join(cwd, name), { recursive: true });
  const image = (flip = false) =>
    sharp(
      Buffer.from(
        Array.from({ length: 96 * 64 }, (_, i) => (flip ? 255 - (i % 96) * 2 : (i % 96) * 2))
      ),
      { raw: { width: 96, height: 64, channels: 1 } }
    )
      .jpeg({ quality: 95 })
      .toBuffer();
  const original = await image();
  const framed = await sharp(original)
    .extract({ left: 8, top: 0, width: 64, height: 64 })
    .jpeg()
    .toBuffer();
  const edited = await sharp(framed).linear(1.1, 8).jpeg().toBuffer();
  const item = {
    id,
    preset: 'V7 A',
    number: '13',
    dimensions: [64, 64],
    pixel_rect: [8, 0, 72, 64],
    photo: `成片/${id}.jpg`,
    source: `${id}.raw`,
    reference: 'choice.png',
  };
  const selection = {
    id,
    raw: item.source,
    file: item.reference,
    version: 'V7',
    code: 'A',
    sha256: hash('reference'),
    source_file: join(cwd, 'upstream', id, 'a.png'),
  };
  await put('set/成片清单.json', {
    album: 'demo',
    selection: 'selections',
    photos: [item, { id: 'RAW8765' }],
  });
  await put(
    'set/page.html',
    `const data=${JSON.stringify([{ num: '13', key: `${id} · V7 A`, w: 64, h: 64, old: '预览/13_原片.jpg', new: '预览/13_精修.jpg', photo: item.photo }])};`
  );
  await put('set/校验/13.json', {
    id,
    selection: item.preset,
    source: item.source,
    source_sha256: hash('capture'),
    file_sha256: { photo: hash(edited), new: hash(edited), reference: selection.sha256 },
    photoshop: {
      ok: true,
      crop: item.pixel_rect,
      source: { width: 96, height: 64 },
      final: { width: 64, height: 64 },
      preview_check: { equal: true },
      smart_object_check: { equal: true },
    },
  });
  await put('selections/demo_合并选片.json', {
    versions: { [id]: 'V7' },
    selections: { [id]: ['A'] },
    files: [selection],
  });
  await put(item.source, 'capture');
  await put(`set/${item.photo}`, edited);
  await put('set/预览/13_原片.jpg', framed);
  await put('set/预览/13_精修.jpg', edited);
  await put(`upstream/originals/${id}.jpg`, original);
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});
describe('documented photographer delivery', () => {
  it('returns only opaque hashes, dimensions and sanitized lazy previews', async () => {
    const evidence = await resolve();
    expect(evidence?.extent).toEqual([8, 0, 72, 64]);
    expect(JSON.stringify(evidence)).not.toContain('photo-test-');
    expect((await sharp(await evidence?.original.preview(false)).metadata()).format).toBe('webp');
    await put('set/预览/13_原片.jpg', 'stale');
    expect(await evidence?.before.preview(true)).toBeUndefined();
    expect(await resolve()).toBeUndefined();
  });
  it('never guesses a frame or uses user-authored links, invalid proofs or another owner', async () => {
    expect(await photoEvidence(runtime(), owner, source(), 'RAW8765')).toBeUndefined();
    expect(
      await photoEvidence(
        runtime(),
        owner,
        { ...source(), markdown: source().markdown.replace('assistant', 'user') },
        id
      )
    ).toBeUndefined();
    expect(
      await photoEvidence(runtime(), { ...owner, userId: 'other' }, source(), id)
    ).toBeUndefined();
    await put(`${id}.raw`, 'changed');
    expect(await resolve()).toBeUndefined();
  });
  it('rejects an unrelated replacement of the same size', async () => {
    await put(
      'set/预览/13_原片.jpg',
      await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } })
        .jpeg()
        .toBuffer()
    );
    expect(await resolve()).toBeUndefined();
  });
});
