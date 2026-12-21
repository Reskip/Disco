import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { KnowledgeOwner } from '@disco/core/types';
import sharp from 'sharp';
import { z } from 'zod';
import { safeFile } from './linked-figures.js';
import { approvedTranscriptCwd, type KnowledgeRuntime } from './runtime.js';

type Asset = { sha256: string; preview: (large: boolean) => Promise<Buffer | undefined> };
export type PhotoEvidence = {
  id: string;
  version: string;
  origin: [number, number];
  extent: [number, number, number, number];
  size: [number, number];
  original: Asset;
  before: Asset;
  after: Asset;
};
const pixel = z.number().int().positive();
const dims = z.tuple([pixel, pixel]);
const rect = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  pixel,
  pixel,
]);
const file = z
  .string()
  .regex(/^[^:/\\\p{Cc}]+$/u)
  .refine((s) => !s.startsWith('.') && !/[. ]$/.test(s));
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const itemSchema = z.object({
  number: z.string().regex(/^\d+$/),
  id: file,
  preset: file,
  source: file,
  dimensions: dims,
  pixel_rect: rect,
  photo: z.string(),
  reference: file,
});
const proofSchema = z.object({
  id: file,
  selection: file,
  source: file,
  source_sha256: sha,
  file_sha256: z.object({ photo: sha, new: sha, reference: sha }),
  photoshop: z.object({
    ok: z.literal(true),
    source: z.object({ width: pixel, height: pixel }),
    crop: rect,
    final: z.object({ width: pixel, height: pixel }),
    preview_check: z.object({ equal: z.literal(true) }),
    smart_object_check: z.object({ equal: z.literal(true) }),
  }),
});
const selectionSchema = z.object({
  id: file,
  version: file,
  code: file,
  file,
  source_file: z.string(),
  raw: file,
  sha256: sha,
});
const digest = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
function requireFact(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unverified photo evidence');
}
const one = <T>(values: T[]) => {
  requireFact(values.length === 1);
  return values[0];
};
const local = (s: string) =>
  isAbsolute(s) &&
  !s.startsWith('//') &&
  !s.startsWith('\\') &&
  !/(?:^|[\\/])\.\.(?:$|[\\/])|\p{Cc}/u.test(s) &&
  !s.slice(2).includes(':');
function pageLink(markdown: string) {
  const matches = new Set<string>();
  for (const message of markdown.split(/\n(?=## )/u)) {
    if (!message.startsWith('## assistant · ')) continue;
    let fence = '';
    for (const line of message.split(/\r?\n/)) {
      const mark = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (mark) {
        if (!fence) fence = mark;
        else if (mark.startsWith(fence)) fence = '';
        continue;
      }
      if (fence || line.includes('\x60')) continue;
      for (const match of line.matchAll(
        /(?<!!)\[[^\]\r\n]*交互对比页[^\]\r\n]*\]\(<?([^<>\r\n]+?\.html)>?\)/giu
      )) {
        const path = decodeURIComponent(match[1]);
        if (local(path)) matches.add(path);
      }
    }
  }
  return one([...matches]);
}
function reader(cwd: string, aliases: string[]) {
  return async (path: string, limit = 128 << 20) => {
    const candidate = await safeFile(cwd, aliases, path);
    requireFact(candidate);
    const { actual, stat } = candidate;
    const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat({ bigint: true });
      requireFact(
        current.isFile() &&
          current.nlink === 1n &&
          current.size > 0n &&
          current.size <= BigInt(limit) &&
          current.ino === stat.ino &&
          current.dev === stat.dev &&
          current.ctimeNs === stat.ctimeNs
      );
      const bytes = await handle.readFile();
      requireFact(BigInt(bytes.length) === current.size);
      return { actual, bytes };
    } finally {
      await handle.close();
    }
  };
}
type Read = ReturnType<typeof reader>;
function descriptor(read: Read, path: string, bytes: Buffer): Asset {
  const sha256 = digest(bytes);
  return {
    sha256,
    async preview(large) {
      try {
        const current = await read(path);
        if (digest(current.bytes) !== sha256) return;
        return await sharp(current.bytes)
          .resize({ width: large ? 2800 : 1280, withoutEnlargement: true })
          .webp({ quality: large ? 90 : 82 })
          .toBuffer();
      } catch {
        return;
      }
    },
  };
}
async function dimensions(bytes: Buffer): Promise<[number, number]> {
  requireFact(bytes.subarray(0, 3).toString('hex') === 'ffd8ff');
  const m = await sharp(bytes).metadata();
  requireFact(m.format === 'jpeg' && (m.orientation === undefined || m.orientation === 1));
  return [m.width, m.height];
}
// Compare luminance structure after applying the recorded crop. This catches
// switched frames, even when the two previews have identical dimensions.
async function signature(image: sharp.Sharp) {
  const gray = await image.resize(64, 64, { fit: 'fill' }).greyscale().raw().toBuffer();
  const mean = gray.reduce((a, x) => a + x, 0) / gray.length;
  const centered = Array.from(gray, (x) => x - mean);
  const length = Math.sqrt(centered.reduce((a, x) => a + x * x, 0));
  requireFact(length > 0);
  return centered.map((x) => x / length);
}
const correlation = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only call with the exact library.figureSource transcript and a cited subject;
 * return opaque verified previews, never the original JPEG, RAW, or any path. */
export async function photoEvidence(
  runtime: Pick<KnowledgeRuntime, 'settings' | 'paths'>,
  owner: KnowledgeOwner,
  source: { cwd: string; markdown: string },
  subject: string
): Promise<PhotoEvidence | undefined> {
  const host = runtime.settings.host;
  if (!host || host.userId !== owner.userId || host.tenantId !== owner.tenantId) return;
  try {
    const raw = source.cwd.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '');
    if (!local(raw)) return;
    const cwd = await approvedTranscriptCwd(raw, owner, host.codexHome, runtime.paths);
    if (!cwd) return;
    const read = reader(cwd, host.figureJunctions ?? []);
    const page = await read(pageLink(source.markdown), 4 << 20);
    const folder = dirname(page.actual),
      base = dirname(folder);
    const json = async (path: string) =>
      JSON.parse((await read(path, 4 << 20)).bytes.toString('utf8').replace(/^\ufeff/, ''));
    const manifest = z
      .object({
        album: file,
        selection: file,
        photos: z.array(z.object({ id: file }).passthrough()),
      })
      .parse(await json(join(folder, '成片清单.json')));
    const ids = (text: string) =>
      new Set((text.match(/[A-Za-z0-9_-]+/gu) ?? []).filter((token) => /\d{4,}/u.test(token)));
    const requested = ids(subject),
      explicit = ids(source.markdown);
    const item = itemSchema.parse(
      one(manifest.photos.filter((v) => requested.has(v.id) && explicit.has(v.id)))
    );
    const { id, number, preset, source: rawName, pixel_rect: extent, dimensions: size } = item;
    const pageText = page.bytes.toString('utf8');
    const rawData = one([...pageText.matchAll(/^\s*const\s+data\s*=\s*(\[.*\]);\s*$/gmu)])[1];
    const listing = z.array(z.object({ num: z.string() }).passthrough()).parse(JSON.parse(rawData));
    const view = one(listing.filter((v) => v.num === number));
    requireFact(
      view.key === `${id} · ${preset}` &&
        view.w === size[0] &&
        view.h === size[1] &&
        view.photo === item.photo
    );
    requireFact(
      item.photo === `成片/${file.parse(basename(item.photo))}` && basename(item.photo).includes(id)
    );
    const old = `预览/${number}_原片.jpg`,
      fresh = `预览/${number}_精修.jpg`;
    requireFact(view.old === old && view.new === fresh);
    const proof = proofSchema.parse(await json(join(folder, '校验', `${number}.json`)));
    const ps = proof.photoshop;
    requireFact(
      proof.id === id &&
        proof.source === rawName &&
        proof.selection === preset &&
        same(ps.crop, extent) &&
        same([ps.final.width, ps.final.height], size)
    );
    const selected = await json(join(base, manifest.selection, `${manifest.album}_合并选片.json`));
    const chosen = selectionSchema.parse(
      one(
        z
          .array(z.object({ id: file }).passthrough())
          .parse(selected.files)
          .filter((v) => v.id === id)
      )
    );
    requireFact(
      chosen.raw === rawName &&
        chosen.file === item.reference &&
        chosen.sha256 === proof.file_sha256.reference
    );
    requireFact(
      selected.versions[id] === chosen.version &&
        same(selected.selections[id], [chosen.code]) &&
        preset === `${chosen.version} ${chosen.code}`
    );
    requireFact(local(chosen.source_file) && basename(dirname(chosen.source_file)) === id);
    const root = dirname(dirname(chosen.source_file));
    requireFact(relative(base, dirname(resolve(root))) === '');
    const originalPath = join(root, 'originals', `${id}.jpg`);
    const [l, t, r, b] = extent,
      [w, h] = size;
    const origin: [number, number] = [ps.source.width, ps.source.height];
    requireFact(w === r - l && h === b - t && r <= origin[0] && b <= origin[1]);
    requireFact(digest((await read(join(base, rawName))).bytes) === proof.source_sha256);
    const final = await read(join(folder, item.photo));
    requireFact(
      digest(final.bytes) === proof.file_sha256.photo && same(await dimensions(final.bytes), size)
    );
    const first = await read(originalPath),
      before = await read(join(folder, old)),
      after = await read(join(folder, fresh));
    const preview = await dimensions(before.bytes);
    requireFact(
      same(await dimensions(first.bytes), origin) &&
        same(await dimensions(after.bytes), preview) &&
        digest(after.bytes) === proof.file_sha256.new
    );
    requireFact(Math.abs(preview[0] * h - preview[1] * w) <= Math.max(w, h));
    const crop = await signature(
      sharp(first.bytes).extract({ left: l, top: t, width: w, height: h })
    );
    const rawPreview = await signature(sharp(before.bytes)),
      editPreview = await signature(sharp(after.bytes));
    requireFact(
      correlation(crop, rawPreview) > 0.95 &&
        correlation(rawPreview, editPreview) > 0.8 &&
        correlation(await signature(sharp(final.bytes)), editPreview) > 0.95
    );
    return {
      id,
      version: preset,
      origin,
      extent,
      size,
      original: descriptor(read, first.actual, first.bytes),
      before: descriptor(read, before.actual, before.bytes),
      after: descriptor(read, after.actual, after.bytes),
    };
  } catch {
    return;
  }
}
