import { createHash } from 'node:crypto';
import type {
  KnowledgeEntryDetail,
  KnowledgeInteractiveBlock,
  KnowledgeOwner,
} from '@disco/core/types';
import { type PhotoEvidence, photoEvidence } from './photo-evidence.js';
import type { KnowledgeRuntime } from './runtime.js';

type Host = Pick<KnowledgeRuntime, 'library' | 'settings' | 'paths'>;
export type PhotoBlock = Extract<KnowledgeInteractiveBlock, { kind: 'crop' }> & {
  pair: Extract<KnowledgeInteractiveBlock, { kind: 'compare' }>;
};
function photoLink(md: string) {
  const links = [
    ...md.matchAll(
      /(?<!!)\[([^\]\n]*(?:(?:裁剪|取景|裁切)|\d+\s*[∶:：]\s*\d+)[^\]\n]*)\]\(([^)\n]+)\)/gu
    ),
  ];
  const candidates = links.filter(
    (l) => /\b[A-Za-z]+\d{4,}\b/u.test(l[2]) && /\d+\s*[∶:：]\s*\d+/u.test(l[1])
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}
function figure(
  source: string,
  p: PhotoEvidence,
  part: 'original' | 'before' | 'after',
  caption: string
) {
  const key = createHash('sha256')
    .update(JSON.stringify([source, p.id, p.version, p.extent, part, p[part].sha256]))
    .digest('hex');
  return { id: source, attachmentId: 'photo-' + key, caption };
}
export function photoCase(source: KnowledgeEntryDetail, p: PhotoEvidence) {
  if (
    source.entry.source !== 'codex' ||
    source.entry.kind !== 'conversation' ||
    source.entry.historical
  )
    return;
  const link = photoLink(source.markdown);
  if (!link || !link[2].includes(p.id)) return;
  const ratio = link[1].match(/(\d+)\s*[∶:：]\s*(\d+)/u);
  const [width, height] = p.size;
  if (!ratio || +ratio[1] * height !== +ratio[2] * width) return;
  const [x, y, r, d] = p.extent,
    [w, h] = p.origin;
  if (
    width !== r - x ||
    height !== d - y ||
    r > w ||
    d > h ||
    x < 0 ||
    y < 0 ||
    (width === w && height === h)
  )
    return;
  const id = source.entry.id;
  const audit: PhotoBlock = {
    version: 1,
    kind: 'crop',
    extent: p.extent,
    origin: p.origin,
    original: figure(id, p, 'original', '原幅预览'),
    caption: '原幅与成片共用一张底图。金框标示选取范围，居中框用于对照。',
    pair: {
      version: 1,
      kind: 'compare',
      size: p.size,
      before: figure(id, p, 'before', '同取景原片'),
      after: figure(id, p, 'after', '同取景精修'),
      caption: '拖动分界线，对照同一取景下的原片和精修。',
    },
  };
  return {
    domain: '摄影',
    section: '构图与选片',
    concept: '裁剪',
    title: '裁剪比例与画框位置',
    aliases: ['裁切'],
    standalone: true,
    purpose: 'illustration' as const,
    image: undefined,
    caption: undefined,
    text:
      '长宽比决定画框的形状，边界位置决定保留的范围。原幅 ' +
      w +
      ' × ' +
      h +
      ' 像素，成片 ' +
      width +
      ' × ' +
      height +
      '，左侧裁去 ' +
      x +
      ' 像素，右侧裁去 ' +
      (w - r) +
      ' 像素。用同宽居中框对照实际画框，可以分别考察大小和位置的影响。仅根据裁剪记录讨论几何关系。',
    ranges: [[link.index, link.index + link[0].length]] as [number, number][],
    audit,
  };
}
export type PhotoCase = NonNullable<ReturnType<typeof photoCase>>;
export async function photoMaterial(
  runtime: Host,
  owner: KnowledgeOwner,
  source: KnowledgeEntryDetail
) {
  const host = runtime.settings.host;
  if (
    !host ||
    host.tenantId !== owner.tenantId ||
    host.userId !== owner.userId ||
    source.entry.source !== 'codex' ||
    !source.markdown.includes('交互对比页')
  )
    return;
  const hit = photoLink(source.markdown);
  if (!hit) return;
  const verified = await runtime.library.figureSource(owner, source.entry.id, source.contentHash);
  if (!verified) return;
  return photoEvidence(runtime, owner, verified, hit[2]);
}
export async function photoPreview(
  runtime: Host,
  owner: KnowledgeOwner,
  id: string,
  attachment: string,
  large: boolean
) {
  if (!/^photo-[a-f0-9]{64}$/u.test(attachment)) return;
  const source = await runtime.library.get(owner, id);
  if (!source) return;
  const photo = await photoMaterial(runtime, owner, source);
  if (!photo || !photoCase(source, photo)) return;
  for (const part of ['original', 'before', 'after'] as const) {
    if (figure(id, photo, part, '').attachmentId === attachment) return photo[part].preview(large);
  }
}
