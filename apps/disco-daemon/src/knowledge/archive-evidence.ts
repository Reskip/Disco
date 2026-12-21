import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import type { KnowledgeEntryDetail, KnowledgeInteractiveBlock } from '@disco/core/types';
import { z } from 'zod';

const pos = z.number().finite().positive();
const natural = z.number().int().safe().nonnegative();
const label = z
  .string()
  .trim()
  .min(1)
  .refine((s) => !/[|<>\p{Cc}]/u.test(s));
const verified = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('gaps'),
      version: z.literal(1),
      caption: label,
      pauseSeconds: pos,
      gaps: z
        .array(
          z
            .object({
              gap: natural,
              km: z.number().finite().nonnegative(),
              duration: pos,
              added: natural,
              times: z.tuple([label, label]),
            })
            .strict()
        )
        .nonempty(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('coverage'),
      version: z.literal(1),
      caption: label,
      before: natural,
      total: natural.positive(),
      edges: z.array(label).min(2),
      covered: z.array(natural),
      snapshot: z
        .object({
          recordedBefore: natural,
          recordedAfter: natural,
          unmatched: z.array(z.object({ from: label, to: label, line: label }).strict()),
          classes: z
            .array(
              z.object({ line: label, total: natural, before: natural, after: natural }).strict()
            )
            .nonempty(),
        })
        .strict()
        .optional(),
      tunnel: natural.optional(),
    })
    .strict(),
]);
export type ArchiveBlock = Extract<KnowledgeInteractiveBlock, { kind: 'gaps' | 'coverage' }>;
/** Only the versioned attachment rows emitted by the transcript exporter are eligible. */
function links(markdown: string) {
  return [
    ...markdown.matchAll(
      /^- \[[^\]\n]+\.zip\]\((?:https?:\/\/[^/\s)]+)?\/(?:_uploads|uploads)\/(upl_[a-f0-9-]{36})(?:\/content)?\) \(application\/(?:x-zip-compressed|zip), [^\n]+\)$/gimu
    ),
  ];
}
export function archiveCase(
  source: KnowledgeEntryDetail,
  ref: string,
  data: ArchiveBlock,
  mapHash?: string
) {
  if (
    source.entry.source !== 'disco' ||
    source.entry.kind !== 'conversation' ||
    source.entry.historical
  )
    return;
  const link = links(source.markdown).find((l) => l[1] === ref);
  if (!link) return;
  const parsed = verified.safeParse(data);
  if (!parsed.success) return;
  const block = parsed.data;
  const attachmentRow = source.markdown.slice(0, link.index).split(/^## /gmu).at(-1) ?? '';
  const images = [
    ...attachmentRow.matchAll(
      /^- \[[^\]\n]+\.png\]\((?:https?:\/\/[^/\s)]+)?\/(?:_uploads|uploads)\/(upl_[a-f0-9-]{36})(?:\/content)?\) \(image\/png, [^\n]+\)$/gimu
    ),
  ];
  const report =
    mapHash && /^[a-f0-9]{64}$/u.test(mapHash) && images.length === 1
      ? {
          id: source.entry.id,
          attachmentId: 'report-' + images[0][1] + '-' + mapHash,
          caption:
            block.kind === 'gaps'
              ? '原始定位点、局部修正与回放对照'
              : '铁路参考线与隧道断口 · © OpenStreetMap 贡献者（ODbL 1.0）',
        }
      : undefined;
  const common = {
    report,
    purpose: 'illustration' as const,
    standalone: true,
    image: undefined,
    caption: undefined,
    aliases: [],
    domain: '地理信息',
    ranges: [[link.index, link.index + link[0].length]] as [number, number][],
    audit: block,
  };
  if (block.kind === 'gaps') {
    const g = block.gaps.reduce((prev, x) => (prev.duration > x.duration ? prev : x));
    if (!Number.isFinite((g.km * 3600) / g.duration)) return;
    return {
      ...common,
      section: '轨迹处理',
      concept: 'GPS 轨迹',
      title: '定位空白中的行驶速度估算',
      text:
        '用相邻实测点的间隔和参考里程估算均速。最长缺口的 ' +
        g.duration +
        ' 秒内，沿参考线约 ' +
        g.km +
        ' 千米，中间插入 ' +
        g.added +
        ' 个估算点。改变假设的停留时长会改变行驶均速。实际停车情况未知。',
    };
  }
  const count = block.edges.length - 1,
    added = count - block.covered.length;
  if (block.snapshot) {
    const { classes, unmatched, recordedBefore, recordedAfter } = block.snapshot;
    const distinct = new Set(
      unmatched.map(({ from, to, line }) => JSON.stringify([line, ...[from, to].sort()]))
    );
    if (
      recordedBefore !== block.before + unmatched.length ||
      recordedAfter !== recordedBefore + added ||
      distinct.size !== unmatched.length ||
      unmatched.some(({ from, to }) => from === to) ||
      new Set(classes.map((c) => c.line)).size !== classes.length ||
      classes.some((c) => c.before > c.after || c.after > c.total) ||
      classes.reduce((sum, c) => sum + c.total, 0) !== block.total ||
      classes.reduce((sum, c) => sum + c.before, 0) !== block.before ||
      classes.reduce((sum, c) => sum + c.after, 0) !== block.before + added
    )
      return;
  }
  if (
    block.covered.some((i) => i >= count) ||
    new Set(block.covered).size !== block.covered.length ||
    block.before + added > block.total ||
    (block.tunnel !== undefined && block.tunnel >= count)
  )
    return;
  return {
    ...common,
    section: '交通地理',
    concept: '铁路区间覆盖率',
    title: '按无向区间统计新增覆盖',
    text:
      '同类线路按无向区间去重。这趟行程经过 ' +
      count +
      ' 个区间，其中 ' +
      added +
      ' 个此前没有覆盖。全网 ' +
      block.total +
      ' 个区间，去重后已覆盖数由 ' +
      block.before +
      ' 变为 ' +
      (block.before + added) +
      '。反向重复经过时已覆盖数保持不变。',
  };
}
export type ArchiveCase = NonNullable<ReturnType<typeof archiveCase>>;
export async function archiveEvidence(
  source: KnowledgeEntryDetail,
  settings: { pythonExecutable: string; scriptPath: string } | undefined,
  read: (ref: string) => Promise<Buffer | undefined>
) {
  const result: ArchiveCase[] = [];
  if (
    source.entry.source !== 'disco' ||
    source.entry.kind !== 'conversation' ||
    source.entry.historical ||
    !settings ||
    !isAbsolute(settings.pythonExecutable) ||
    !isAbsolute(settings.scriptPath)
  )
    return result;
  const script = join(dirname(settings.scriptPath), 'knowledge_evidence_data.py');
  for (const ref of new Set(links(source.markdown).map((l) => l[1]))) {
    const bytes = await read(ref);
    if (!bytes) continue;
    const parsed = await new Promise<unknown>((resolve) => {
      const child = spawn(settings.pythonExecutable, ['-I', '-B', script], {
        windowsHide: true,
        shell: false,
        timeout: 30000,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      child.once('error', () => resolve(null));
      child.stdin.on('error', () => resolve(null));
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          child.kill();
          return;
        }
        chunks.push(chunk);
      });
      child.once('close', (code) => {
        if (code === 0 && size <= 2 * 1024 * 1024)
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            return;
          } catch {}
        resolve(null);
      });
      child.stdin.end(bytes);
    });
    const output = z
      .object({ blocks: z.array(verified).length(1), mapHash: z.string().optional() })
      .safeParse(parsed);
    if (output.success) {
      const c = archiveCase(source, ref, output.data.blocks[0], output.data.mapHash);
      if (c) result.push(c);
    }
  }
  return result;
}
