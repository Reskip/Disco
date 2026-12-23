import type {
  KnowledgeCitation,
  KnowledgeEdition,
  KnowledgeEntry,
  KnowledgeEntryDetail,
  KnowledgeInteractiveBlock,
  KnowledgeOwner,
  KnowledgeSourceInput,
} from '@disco/core/types';
import { z } from 'zod';
import type { ArchiveCase } from './archive-evidence.js';
import { inferBandwidthExample } from './bandwidth-example.js';
import { category, categoryNames } from './categories.js';
import { evidenceHash as hash, orderedEvidence } from './evidence-plan.js';
import { inferEvidenceTable } from './evidence-table.js';
import type { KnowledgeLibrary } from './library.js';
import type { FigureHint } from './linked-figures.js';
import type { PhotoBlock, PhotoCase } from './photo-illustration.js';
import { ASSISTANT_ONLY_REASON, isAssistantOnlyCodex } from './sources.js';

type Paragraph = KnowledgeEdition['paragraphs'][number];
type Image = NonNullable<Paragraph['image']>;
type PassageContext = { role: string; time?: string; later?: string[]; figure?: FigureHint };
type Fact = {
  number: number;
  title: string;
  text: string;
  passages: string[];
  passageContext: PassageContext[];
  caption?: string;
};
export type EditorialJob = { pipeline?: 'wiki-v3'; retryKey?: string } & (
  | import('./directory-icons.js').IconJob
  | { kind: 'directory'; articles: import('./reading-topics.js').ArticleCard[] }
  | {
      kind: 'case';
      delta?: { start: number; end: number; before: string; after: string };
      images: string[];
      vocabulary: string[][];
      catalog?: ReturnType<typeof conceptCatalog>;
      verified?: { title: string; text: string; ranges: [number, number][] }[];
    }
  | {
      kind: 'article';
      concept: string;
      facts: Fact[];
      preserve?: { terms: string[]; features: Record<string, number> };
      support: {
        numbers: number[];
        standalone: boolean;
        passages?: number[][];
        standalonePassages?: number[][];
      }[];
    }
);

const text = z
  .string()
  .trim()
  .min(1)
  .refine((s) => !/\r|\n|!\[|\]\(|<[^>]+>|(?:https?|file):\/\/|javascript:/iu.test(s));
const title = text.refine((s) => !/[？?]|^(?:为什么|怎么|如何|为何|问题[一二三\d]|[#>*])/u.test(s));
const index = z.number().int().nonnegative();
const extracted = z.object({
  pipeline: z.literal('wiki-v3').optional(),
  cases: z.array(
    z.object({
      domain: title,
      section: title,
      path: z.array(title).min(2).optional(),
      verifiedIndex: index.optional(),
      concept: title,
      conceptId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      study: z.boolean().optional(),
      definition: text.optional(),
      relatedConcepts: z.array(title).optional(),
      supersedes: z.array(z.string().regex(/^kb_[0-9a-f]{64}$/)).optional(),
      title,
      text,
      aliases: z.array(title).default([]),
      standalone: z.boolean(),
      purpose: z.enum(['case', 'illustration', 'discard']).optional(),
      ranges: z.array(z.tuple([index, index])).nonempty(),
      image: index.optional(),
      caption: text.optional(),
    })
  ),
  reason: z.string().optional(),
});
const paragraph = z.object({
  text,
  heading: title.optional(),
  evidence: z.array(index).nonempty(),
  passageNumbers: z.array(index).optional(),
  expression: text.optional(),
  unit: text.optional(),
  imageEvidence: index.optional(),
  interactive: z.unknown().optional(),
});
const composed = z.object({
  wikiHtml: z.string().trim().min(1).optional(),
  paragraphs: z.array(paragraph).min(1),
  supplements: z.array(paragraph).default([]),
});

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const unique = <T>(a: T[]) => [...new Set(a)];
export const editionVersion = 3;

export function legacySummarySources(entries: KnowledgeEntry[]) {
  return new Set(
    entries.flatMap((e) =>
      e.derivedFrom &&
      !e.historical &&
      !e.edition &&
      !e.humanEdited &&
      e.summaryMode !== 'structured_overview' &&
      e.organization?.state !== 'reviewed' &&
      e.sourceId === `summary:${e.derivedFrom.entryId}`
        ? [e.derivedFrom.entryId]
        : []
    )
  );
}

export function needsCaseMigration(entry: KnowledgeEntry, old: Set<string>) {
  return (
    old.has(entry.id) &&
    entry.summaryFormatVersion !== editionVersion &&
    entry.summaryDisposition !== 'archive_only'
  );
}

function uniqueRanges(items: KnowledgeCitation[]) {
  return [...new Map(items.map((r) => [JSON.stringify(r), r])).values()];
}
function validRange(s: string, start: number, end: number) {
  return (
    start >= 0 &&
    start < end &&
    end <= s.length &&
    !/[\udc00-\udfff]/.test(s[start]) &&
    !/[\udc00-\udfff]/.test(s[end] ?? '') &&
    !!s.slice(start, end).trim()
  );
}
export function entryKey(
  e: Pick<KnowledgeEdition, 'domain' | 'concept'> &
    Partial<Pick<KnowledgeEdition, 'section' | 'scoped' | 'conceptId'>>
) {
  if (e.conceptId) return e.conceptId;
  return JSON.stringify([
    norm(e.domain),
    norm(e.concept),
    ...(e.scoped && e.section ? [norm(e.section)] : []),
  ]);
}
// Resolve only confirmed synonyms in their discipline. A matching label alone
// (e.g. a network node vs. a graphics node) cannot merge unrelated branches.
const subjects = [
  {
    domain: '电子工程',
    section: '测量电路',
    concept: '开尔文采样',
    aliases: ['开尔文连接', '四线制取样', '四线制采样'],
  },
  { domain: '电子工程', section: '电源设计', concept: '续航预算', aliases: [] },
  { domain: '电子工程', section: '电路制图', concept: '原理图可读性', aliases: [] },
  { domain: '机械工程', section: '装配设计', concept: '装配路径验证', aliases: ['装配路径检查'] },
];
function subject(e: Pick<KnowledgeEdition, 'domain' | 'concept'>) {
  if ('conceptId' in e && e.conceptId) return;
  return subjects.find(
    (s) =>
      s.domain === e.domain && [s.concept, ...s.aliases].some((n) => norm(n) === norm(e.concept))
  );
}
const processTitle =
  /(?:不意味着|不代表|不等于|用户(?:要求|反馈|指出)|回退到?\s*R\d|沿用上一轮|尚未部署|验收清理|测试补齐|发布在新任务到达后暂停|移除.{0,30}单独缩字号)/u;
// A shared navigation parent is insufficient evidence for merging concepts.
function sameTopic(
  a: KnowledgeEdition,
  b: Pick<KnowledgeEdition, 'domain' | 'section' | 'concept' | 'aliases'>
) {
  if (subject(a) && subject(a) === subject(b)) return true;
  const left = category(a),
    right = category(b);
  return (
    norm(left.domain) === norm(right.domain) &&
    norm(left.section) === norm(right.section) &&
    (norm(a.concept) === norm(b.concept) ||
      a.aliases.some((s) => norm(s) === norm(b.concept)) ||
      b.aliases.some((s) => norm(s) === norm(a.concept)))
  );
}
// Nearby concepts are suggestions for the extractor. Matching fragments of a
// title here never gives the worker permission to merge two cases.
function terms(value: string) {
  const words = new Set<string>();
  for (const [word] of value
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(/[a-z0-9]{2,}|\p{Script=Han}{2,}/gu)) {
    if (/^[a-z0-9]/.test(word)) words.add(word);
    else {
      for (let i = 1; i < word.length; i++) words.add(word.slice(i - 1, i + 1));
    }
  }
  return words;
}
/** Full private concept directory for the editor, independent of search ranking. */
export function conceptCatalog(entries: KnowledgeEntry[], sourceId: string) {
  const rows = new Map<
    string,
    {
      id: string;
      domain: string;
      section: string;
      path?: string[];
      concept: string;
      definition: string;
      aliases: string[];
      cases: { id: string; summary: string; sameSource: boolean }[];
    }
  >();
  for (const item of orderedEvidence(entries)) {
    const ed = item.edition;
    if (
      !ed?.conceptId ||
      ed.kind !== 'case' ||
      item.historical ||
      (item.needsReview && item.derivedFrom?.entryId !== sourceId)
    )
      continue;
    const row = rows.get(ed.conceptId) ?? {
      id: ed.conceptId,
      path: ed.path,
      domain: ed.domain,
      section: ed.section,
      concept: ed.concept,
      definition: ed.definition ?? '',
      aliases: [],
      cases: [],
    };
    row.aliases = unique([...row.aliases, ...ed.aliases]);
    row.cases.push({
      id: item.id,
      summary: (item.organization?.summary ?? item.title).slice(0, 180),
      sameSource: item.derivedFrom?.entryId === sourceId,
    });
    rows.set(ed.conceptId, row);
  }
  return orderedEvidence(rows.values());
}
export function caseRequest(source: KnowledgeEntry, entries: KnowledgeEntry[], markdown = '') {
  const vocabulary = new Map<string, { path: string[]; names: Set<string>; examples: string[] }>();
  const images: Image[] = [];
  for (const entry of entries) {
    if (entry.historical || entry.needsReview) continue;
    const e = entry.edition;
    if (e) {
      const key = entryKey(e);
      const row = vocabulary.get(key) ?? {
        path: [category(e).domain, category(e).section, e.concept],
        names: new Set<string>(),
        examples: [] as string[],
      };
      for (const alias of e.aliases) row.names.add(alias);
      if (e.kind === 'case') row.examples.push(entry.title);
      if (entry.organization?.summary) row.examples.push(entry.organization.summary);
      vocabulary.set(key, row);
    }
    if (
      entry.id !== source.id &&
      !(
        entry.kind === 'document' &&
        entry.source === source.source &&
        ((source.source === 'codex' &&
          entry.sourceId.startsWith(`attachment:${source.sourceId}:`)) ||
          (source.source === 'disco' && entry.parentSourceId === source.sourceId))
      )
    )
      continue;
    for (const file of entry.attachments ?? []) {
      if (file.id && /\.(png|jpg|jpeg|webp|gif)$/i.test(file.name))
        images.push({ id: entry.id, attachmentId: file.id, caption: file.name });
    }
  }
  const context = [source.title, ...(source.organization?.tags ?? []), markdown].join(' ');
  const plain = norm(context);
  const tokens = terms(context);
  const overlap = (s: string) => [...terms(s)].filter((word) => tokens.has(word)).length;
  const hints = [...vocabulary.values()]
    .map(({ path, names, examples }) => {
      const row = [...path, ...[...names].sort()];
      const exact = row.slice(2).some((name) => plain.includes(norm(name)));
      const score =
        3 * overlap(row.slice(2).join(' ')) +
        overlap(path[1]) +
        examples.reduce((best, title) => Math.max(best, overlap(title)), 0);
      return { row, exact, score };
    })
    .filter((item) => item.exact || item.score > 0)
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        b.score - a.score ||
        a.row.join().localeCompare(b.row.join())
    )
    .filter((item, i) => item.exact || i < 12)
    .map((item) => item.row);
  return {
    images,
    job: {
      kind: 'case',
      images: images.map((i) => i.caption),
      vocabulary: hints,
    } satisfies EditorialJob,
  };
}

/** Generated data is inert. The worker never supplies asset IDs or executable expressions. */
const cell = text.refine((s) => !/[|\p{Cc}]|(?:[A-Za-z]:[\\/]|\\\\)/u.test(s));
const pos = z.number().finite().positive();
const uint = z.number().int().safe().nonnegative();
const label = (limit: number) => cell.refine((s) => Array.from(s).length <= limit);
const interactionText = { title: label(32), caption: label(90).optional() };
const automaticBlock = z.discriminatedUnion('kind', [
  z
    .object({
      version: z.literal(1),
      kind: z.literal('explain'),
      ...interactionText,
      mode: z.enum(['steps', 'compare']),
      unit: label(16).optional(),
      items: z
        .array(
          z
            .object({
              label: label(16),
              detail: label(96),
              effect: label(96),
              expression: label(160).optional(),
            })
            .strict()
        )
        .min(2)
        .max(5),
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal('budget'),
      ...interactionText,
      partLabel: label(16),
      restLabel: label(16),
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal('table'),
      columns: z.array(cell).min(2),
      rows: z.array(z.array(cell)).min(2),
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal('roofline'),
      examples: z.array(z.object({ label: cell, intensity: pos }).strict()).nonempty(),
      peak: pos,
      bandwidth: pos,
      min: pos,
      max: pos,
      step: pos,
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal('gaps'),
      pauseSeconds: pos,
      selected: uint.optional(),
      gaps: z
        .array(
          z
            .object({
              gap: uint,
              duration: pos,
              km: z.number().finite().nonnegative(),
              added: uint,
              times: z.tuple([cell, cell]),
            })
            .strict()
        )
        .nonempty(),
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal('coverage'),
      edges: z.array(cell).min(2),
      before: uint,
      total: uint.positive(),
      covered: z.array(uint),
    })
    .strict(),
]);
/** One footnote per continuous quoted span. Never bridge omitted words. */
function contiguousCitations(sources: Map<string, string>, citations: KnowledgeCitation[]) {
  const spans: KnowledgeCitation[] = [];
  const ids = [...new Set(citations.map((c) => c.id))];
  for (const ref of [...citations].sort(
    (a, b) => ids.indexOf(a.id) - ids.indexOf(b.id) || a.start - b.start
  )) {
    const prev = spans.at(-1);
    const md = sources.get(ref.id)!;
    if (
      prev &&
      prev.id === ref.id &&
      (prev.end >= ref.start || /^[ \t]*(?:\r?\n[ \t]*){1,2}$/u.test(md.slice(prev.end, ref.start)))
    ) {
      prev.end = Math.max(prev.end, ref.end);
    } else spans.push({ ...ref });
  }
  return spans;
}
/** Read a contiguous source table only when every row has an explicit citation. */
function tableExcerpts(sources: Map<string, string>, spans: KnowledgeCitation[]) {
  return spans.flatMap(({ id, start, end }) => {
    const md = sources.get(id)!;
    const excerpt = md.slice(start, end);
    if (!excerpt.includes('|') || !excerpt.includes('\n')) return [];
    const before = md.slice(0, start);
    const after = md.slice(end);
    // A line selection in a fenced example or half a table is not a dataset.
    if (
      Array.from(before.matchAll(/^[ \t]{0,3}(?:\x60{3,}|~{3,})/gmu)).length % 2 ||
      !/(?:^|\n) {0,3}$/u.test(before) ||
      !/^[ \t]*(?:\r?\n|$)/u.test(after) ||
      /^[ \t]*\r?\n[^\r\n]*\|/u.test(after)
    )
      return [];
    return [excerpt];
  });
}
function verifiedBlock(
  input: unknown,
  passages: string[],
  calculation?: Paragraph['calculation']
): KnowledgeInteractiveBlock | undefined {
  const parsed = automaticBlock.safeParse(input);
  if (!parsed.success) return;
  const block = parsed.data;
  const evidence = passages
    .join('\n')
    .normalize('NFKC')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, '');
  // Require complete numeric tokens. "23" is not supported by "123" or "23.5".
  const numbers = (s: string) =>
    [...s.matchAll(/(?<!\d)[+-]?\d+(?:\.\d+)?/gu)].map((m) => Number(m[0]));
  const observed = new Set(numbers(evidence));
  const verifiedValue = (expression: string, unit: string) => {
    const time =
      /(?:小时|分钟|秒|时长)/u.test(unit) && /(?:\d[:：]\d|小时|分钟|秒)/u.test(evidence);
    const operands = expression.match(/\d+(?:\.\d+)?/gu) ?? [];
    if (
      !operands.length ||
      !operands.every((t) => observed.has(+t) || (time && [60, 3600].includes(+t)))
    )
      return;
    return calculate(expression);
  };
  const supports = (value: number | string) =>
    typeof value === 'number'
      ? observed.has(value)
      : numbers(value.normalize('NFKC')).every((v) => observed.has(v));
  switch (block.kind) {
    case 'explain': {
      const { items } = block;
      let values: number[] | undefined;
      if (block.unit || items.some((i) => i.expression)) {
        if (!block.unit || !supports(block.unit)) return;
        values = [];
        for (const item of items) {
          if (!item.expression) return;
          const value = verifiedValue(item.expression, block.unit);
          if (value === undefined || value < 0) return;
          values.push(value);
        }
        if (!values.some((v) => v > 0)) return;
      }
      if (
        new Set(items.map((i) => norm(i.label))).size !== items.length ||
        new Set(items.map((i) => norm(i.effect))).size < 2 ||
        items.some((i) => norm(i.detail) === norm(i.effect)) ||
        ![block.title, block.caption ?? ''].every(supports) ||
        items.some(
          (item, idx) =>
            ![item.label, item.detail, item.effect].every((s) =>
              numbers(s.normalize('NFKC')).every((v) => observed.has(v) || v === values?.[idx])
            )
        )
      )
        return;
      if (!values) return block;
      return {
        ...block,
        items: items.map(({ label, detail, effect }, idx) => ({
          label,
          detail,
          effect,
          value: values[idx],
        })),
      };
    }
    case 'budget': {
      if (
        !calculation ||
        !Number.isFinite(calculation.value) ||
        calculation.value <= 0 ||
        !label(16).safeParse(calculation.unit).success ||
        norm(block.partLabel) === norm(block.restLabel)
      )
        return;
      // A reader can adjust a split, never the source quantity. Allow time unit
      // conversion only when the original actually contains a time.
      if (verifiedValue(calculation.expression, calculation.unit) !== calculation.value) return;
      // The endpoints are derived, not additional observations.
      observed.add(0);
      observed.add(calculation.value);
      if (![block.title, block.partLabel, block.restLabel, block.caption ?? ''].every(supports))
        return;
      return { ...block, total: calculation.value, unit: calculation.unit };
    }
    case 'table':
      if (
        block.rows.some((row) => row.length !== block.columns.length) ||
        new Set(block.columns).size !== block.columns.length ||
        new Set(block.rows.map((row) => JSON.stringify(row))).size !== block.rows.length ||
        ![...block.columns, ...block.rows.flat()].every(supports)
      )
        return;
      break;
    case 'roofline':
      if (
        block.min >= block.max ||
        block.step > block.max - block.min ||
        block.bandwidth < block.min ||
        block.bandwidth > block.max ||
        ![
          block.peak,
          block.bandwidth,
          block.min,
          block.max,
          block.step,
          ...block.examples.flatMap((v) => [v.label, v.intensity]),
        ].every(supports) ||
        !block.examples.every((v) => Number.isFinite(v.intensity * block.max))
      )
        return;
      break;
    case 'gaps':
      if (
        new Set(block.gaps.map((r) => r.gap)).size !== block.gaps.length ||
        (block.selected !== undefined && !block.gaps.some((r) => r.gap === block.selected)) ||
        !supports(block.pauseSeconds) ||
        block.gaps.some(
          (r) =>
            ![r.gap, r.duration, r.km, r.added, ...r.times].every(supports) ||
            !Number.isFinite((r.km * 3600) / r.duration)
        )
      )
        return;
      break;
    case 'coverage':
      if (
        block.covered.some((i) => i >= block.edges.length - 1) ||
        new Set(block.covered).size !== block.covered.length ||
        block.before + block.edges.length - 1 - block.covered.length > block.total ||
        !block.edges.every((s) => norm(evidence).includes(norm(s))) ||
        ![block.before, block.total].every(supports)
      )
        return;
      break;
  }
  return block;
}

/** Static Markdown remains meaningful when the interactive reader isn't available. */
function staticTable(block: KnowledgeInteractiveBlock) {
  const table = (columns: string[], rows: (string | number)[][]) => {
    const line = (cells: (string | number)[]) =>
      '| ' +
      cells.map((x) => String(x).replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')).join(' | ') +
      ' |';
    return [line(columns), line(columns.map(() => '---')), ...rows.map(line)].join('\n');
  };
  switch (block.kind) {
    case 'explain':
      return [
        block.title,
        table(
          [block.mode === 'steps' ? '步骤' : '条件', '情境', '结果'],
          block.items.map((i) => [
            i.label,
            i.detail,
            i.value === undefined ? i.effect : i.effect + ' (' + i.value + ' ' + block.unit + ')',
          ])
        ),
        block.caption,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'budget':
      return [
        block.title,
        block.restLabel +
          ' = ' +
          block.total +
          ' ' +
          block.unit +
          ' − ' +
          block.partLabel +
          '（假设值）',
        block.caption,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'table':
      return table(block.columns, block.rows);
    case 'crop': {
      const [w, h] = block.origin,
        [x, y, r, b] = block.extent;
      return table(
        ['原幅（像素）', '裁剪范围（左、上、右、下）', '成片（像素）'],
        [[`${w} × ${h}`, [x, y, r, b].join('、'), `${r - x} × ${b - y}`]]
      );
    }
    case 'compare':
      return table(
        ['同取景对照', '说明'],
        [
          ['原图', block.before.caption],
          ['调整后', block.after.caption],
        ]
      );
    case 'gaps':
      return table(
        ['缺口', '起止（UTC）', '历时（秒）', '参考里程（公里）', '均速（公里/小时）', '补点数'],
        block.gaps.map((r) => [
          r.gap,
          r.times.join(' – '),
          r.duration,
          r.km,
          Number(((r.km * 3600) / r.duration).toFixed(2)),
          r.added,
        ])
      );
    case 'bandwidth':
      return table(
        ['假设带宽 (TB/s)', '计算强度 (FLOP/B)', '仅考虑带宽的理论上限 (TFLOP/s)'],
        [1, 2].map((k) => [
          k * block.bandwidth,
          Number(block.intensity.toPrecision(7)),
          Number((k * block.bandwidth * block.intensity).toPrecision(7)),
        ])
      );
    case 'roofline':
      return table(
        ['算例', '计算强度（FLOP/B）', '带宽（TB/s）', '峰值（TFLOP/s）', '理论上限（TFLOP/s）'],
        block.examples.map((r) => [
          r.label,
          r.intensity,
          block.bandwidth,
          block.peak,
          Number(Math.min(block.peak, r.intensity * block.bandwidth).toPrecision(7)),
        ])
      );
    case 'coverage':
      return (
        table(
          ['起点', '终点', '原记录'],
          block.edges
            .slice(1)
            .map((end, i) => [block.edges[i], end, block.covered.includes(i) ? '已覆盖' : '新增'])
        ) +
        '\n\n原已覆盖 ' +
        block.before +
        '，新增 ' +
        (block.edges.length - 1 - block.covered.length) +
        '，全网 ' +
        block.total +
        ' 个区间。'
      );
  }
}

function sourceContexts(markdown: string) {
  const turns = Array.from(
    markdown.matchAll(/^## (user|assistant|tool|用户|助手|工具) · ([^\n]*)/gmu)
  ).reverse();
  const revisions = Array.from(
    markdown.matchAll(
      /^(?=[^\n]*(?:错误|不对|纠正|推翻|有误|不成立|复核|撤销|更正|改为|修正))[^\n]+/gmu
    )
  );
  return (ref: KnowledgeCitation): PassageContext => {
    const turn = turns.find((t) => t.index <= ref.start);
    const later = revisions
      .filter((t) => t.index >= ref.end)
      .slice(-2)
      .map((t) => {
        const author = turns.find((a) => a.index <= t.index);
        return author ? `[${author[1]} · ${author[2]}] ${t[0].slice(0, 320)}` : t[0].slice(0, 320);
      });
    return { role: turn?.[1] ?? 'document', time: turn?.[2], ...(later.length ? { later } : {}) };
  };
}

export function draft(
  edition: KnowledgeEdition,
  sourceId: string,
  name: string,
  inputs: Pick<KnowledgeEntryDetail, 'entry' | 'contentHash'>[],
  rows: Array<Omit<Paragraph, 'start' | 'end'> & { text: string; heading?: string }>
): KnowledgeSourceInput {
  const refs = inputs.map((i) => ({
    id: i.entry.id,
    contentHash: i.contentHash,
    title: i.entry.title,
  }));
  let markdown = `# ${name}\n\n`,
    supplements = false;
  const footnotes = new Map<string, { number: number; link: string }>();
  for (const row of rows) {
    const { text: body, heading, ...meta } = row;
    if (row.supplement && !supplements) {
      markdown += '## 补充资料\n\n';
      supplements = true;
    }
    if (heading) markdown += `${(row.supplement ? '### ' : '## ') + heading}\n\n`;
    const start = markdown.length;
    markdown += body;
    if (row.calculation) {
      const { expression, value, unit } = row.calculation;
      markdown += `\n\n**${expression} ≈ ${Number(value.toPrecision(10))} ${unit}**`;
    }
    edition.paragraphs.push({ ...meta, start, end: markdown.length });
    const numbers = new Set<number>();
    for (const c of row.citations) {
      const j = refs.findIndex((r) => r.id === c.id);
      if (j < 0) throw new Error('Unbound reference');
      const key = JSON.stringify([c.id, c.start, c.end]);
      if (!footnotes.has(key))
        footnotes.set(key, {
          number: footnotes.size + 1,
          link: `[资料 ${j + 1} · ${c.start}–${c.end}](/knowledge?entry=${c.id})`,
        });
      numbers.add(footnotes.get(key)!.number);
    }
    markdown += ` ${[...numbers].map((n) => `[${n}](#ref${n})`).join(' ')}\n\n`;
  }
  const blocks = rows.flatMap((row) => (row.interactive ? [staticTable(row.interactive)] : []));
  if (blocks.length) markdown += `## 图表数据\n\n${blocks.join('\n\n')}\n\n`;
  markdown += '## 来源\n\n';
  for (const { number, link } of footnotes.values()) {
    markdown += `<a id="ref${number}"></a>[${number}] ${link}\n\n`;
  }
  return {
    source: 'manual',
    sourceId,
    kind: 'note',
    title: name,
    automated: true,
    edition,
    markdown,
    expectedSources: refs,
    sourceReferences: refs,
    summaryMode: 'model',
    summaryFormatVersion: editionVersion,
    organization: {
      topic: edition.domain,
      level: edition.kind === 'case' ? 'summary' : 'knowledge',
      state: 'draft',
      tags: unique([
        ...(edition.path?.slice(1) ?? [edition.section]),
        edition.concept,
        ...edition.aliases,
      ]),
      summary: rows[0].text,
      sourceEntryIds: refs.map((i) => i.id),
    },
    generation: { state: 'complete' },
  };
}

export function extractCases(
  output: unknown,
  source: KnowledgeEntryDetail,
  entries: KnowledgeEntry[],
  images: Image[],
  deleted: ReadonlySet<string> = new Set(),
  archives: (ArchiveCase | PhotoCase)[] = []
) {
  if (isAssistantOnlyCodex(source.entry, source.markdown)) return [];
  const result = extracted.parse(output);
  if (result.pipeline && result.cases.some((c) => !c.conceptId || !c.definition))
    throw new Error('Missing concept decision');
  if (
    result.cases.some(
      (c) =>
        c.path &&
        (c.path[0] !== c.domain ||
          c.path.at(-1) !== c.section ||
          new Set(c.path.map(norm)).size !== c.path.length)
    )
  )
    throw new Error('Invalid concept directory path');
  const groups = new Map<
    string,
    { edition: KnowledgeEdition; title: string; rows: Parameters<typeof draft>[4] }
  >();
  const candidates = entries.flatMap((entry) =>
    entry.edition && !entry.needsReview && !entry.historical ? [entry.edition] : []
  );
  for (const value of [...result.cases, ...(result.pipeline ? [] : archives)]) {
    const verifiedIndex = 'verifiedIndex' in value ? value.verifiedIndex : undefined;
    const verifiedItem =
      verifiedIndex !== undefined
        ? archives[verifiedIndex]
        : archives.find((item) => item === value);
    if (
      verifiedIndex !== undefined &&
      (!verifiedItem ||
        verifiedItem.text !== value.text ||
        JSON.stringify(verifiedItem.ranges) !== JSON.stringify(value.ranges))
    )
      throw new Error('Verified material does not match its source');
    const audited = verifiedItem?.audit;
    if (
      value.purpose === 'discard' ||
      [value.title, value.concept, value.text].some((s) => processTitle.test(s)) ||
      /^(?:我正在|我接下来|我已经|已完成本轮|本次测试成功|我之前误判)/u.test(value.text)
    )
      continue;
    const decision = 'conceptId' in value && value.conceptId ? value : undefined;
    const topic = decision ? undefined : subject(value);
    const item = topic
      ? { ...value, ...topic, aliases: unique([...topic.aliases, ...value.aliases]) }
      : value;
    const known = [...candidates, ...[...groups.values()].map((g) => g.edition)];
    const matches = new Map(
      known
        .filter((e) => (decision ? e.conceptId === decision.conceptId : sameTopic(e, item)))
        .map((e) => [entryKey(e), e])
    );
    const found =
      (topic &&
        [...matches.values()].find((e) => e.kind === 'article' && e.concept === topic.concept)) ??
      matches.get(entryKey(item)) ??
      (matches.size === 1 ? matches.values().next().value : undefined);
    // Reuse the stored key when a previous edition used a narrower domain.
    // For new items, normalize the path before deriving a persistent ID.
    const path = found ?? { ...item, ...category(item) };
    const plainKey = entryKey(path);
    const scoped = found?.scoped || (!found && known.some((e) => entryKey(e) === plainKey));
    const key = scoped ? entryKey({ ...path, scoped }) : plainKey;
    const group = groups.get(key) ?? {
      title: item.title,
      edition: {
        kind: 'case',
        ...(decision && {
          conceptId: decision.conceptId,
          definition: decision.definition,
          path: found?.path ?? decision.path,
          supersedes: decision.supersedes,
          relatedConcepts: decision.relatedConcepts,
        }),
        domain: path.domain,
        section: path.section,
        ...(scoped ? { scoped: true } : {}),
        concept: found?.concept ?? item.concept,
        aliases: [],
        paragraphs: [],
      } as KnowledgeEdition,
      rows: [] as Parameters<typeof draft>[4],
    };
    group.edition.aliases = unique([
      ...group.edition.aliases,
      ...item.aliases,
      item.concept,
    ]).filter((n) => n !== group.edition.concept);
    group.edition.standalone =
      group.edition.standalone ||
      (!decision && !!audited) ||
      (item.standalone && item.purpose !== 'illustration');
    // Preserve the complete provenance of illustrations without presenting an
    // isolated edit or a collection of disparate examples as a case study.
    const isStudy =
      decision?.study ??
      (item.purpose === 'case' &&
        !/(?:不意味着|不代表|不等于|用户(?:要求|反馈|指出)|助手(?:报告|称))/u.test(item.text));
    if (decision) group.edition.caseStudy ||= isStudy;
    else if (!group.rows.some((r) => norm(r.text) === norm(item.text)))
      group.edition.caseStudy = !group.rows.length && isStudy;
    const citations = item.ranges.map(([start, end]) => {
      if (!validRange(source.markdown, start, end)) throw new Error('Invalid source range');
      return { id: source.entry.id, start, end };
    });
    const image = item.image !== undefined ? images[item.image] : undefined;
    const repeated = group.rows.find((r) => norm(r.text) === norm(item.text));
    if (repeated) repeated.citations = uniqueRanges([...repeated.citations, ...citations]);
    else
      group.rows.push({
        text: item.text,
        ...(decision && { standalone: decision.standalone }),
        heading: item.title,
        citations: uniqueRanges(citations),
        ...(audited ? { interactive: audited } : {}),
        ...(verifiedItem && 'report' in verifiedItem && verifiedItem.report
          ? { image: verifiedItem.report }
          : {}),
        ...(image && item.caption ? { image: { ...image, caption: item.caption } } : {}),
      });
    groups.set(key, group);
  }
  return [...groups]
    .filter(([, group]) => !hasDeletedName(deleted, `case:${source.entry.id}:`, group.edition))
    .map(([key, group]) => ({
      ...draft(
        group.edition,
        `case:${source.entry.id}:${hash(key)}`,
        group.rows.length > 1 ? group.edition.concept : group.title,
        [source],
        group.rows.length > 1
          ? group.rows
          : group.rows.map((row) => ({ ...row, heading: undefined }))
      ),
      edition: group.edition,
      derivedFrom: { entryId: source.entry.id, contentHash: source.contentHash },
    }));
}

/** A verified figure may use a narrower range within an already cited passage.
 * Never replace it with plain prose on a later partial extraction. */
export function improvesCase(prior: KnowledgeEdition, next: KnowledgeEdition) {
  const media = (edition: KnowledgeEdition) =>
    new Set(
      edition.paragraphs.flatMap((p) => [
        ...(p.interactive ? [p.interactive.kind] : []),
        ...(p.interactive?.kind === 'coverage' && p.interactive.snapshot ? ['breakdown'] : []),
        ...(p.image ? ['image:' + p.image.attachmentId] : []),
      ])
    );
  const before = media(prior);
  const after = media(next);
  if ([...before].some((key) => !after.has(key))) return false;
  if (after.size > before.size) return true;
  if (!!prior.caseStudy !== !!next.caseStudy) return !!next.caseStudy;
  const refs = prior.paragraphs.flatMap((p) => p.citations);
  return next.paragraphs.some((p) =>
    p.citations.some(
      (c) => !refs.some((r) => r.id === c.id && r.start <= c.start && r.end >= c.end)
    )
  );
}

function hasDeletedName(deleted: ReadonlySet<string>, prefix: string, e: KnowledgeEdition) {
  return (
    deleted.size > 0 &&
    categoryNames(e).some((domain) => deleted.has(prefix + hash(entryKey({ ...e, domain }))))
  );
}

// A tiny numeric evaluator. No JS expressions, function calls, or model-supplied results.
export function calculate(expression: string) {
  if (/\d\s+\d/.test(expression)) return;
  const s = expression.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').replace(/\s+/g, '');
  const tokens = s.match(/\d+(?:\.\d+)?|[()+*/-]/g);
  if (!tokens || tokens.join('') !== s) return;
  const ops: string[] = [],
    numbers: number[] = [];
  function apply() {
    const op = ops.pop(),
      b = numbers.pop(),
      a = numbers.pop();
    if (a === undefined || b === undefined || !op || op === '(') return false;
    const result = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b;
    if (!Number.isFinite(result)) return false;
    numbers.push(result);
    return true;
  }
  let operand = true;
  for (const t of tokens) {
    if (operand) {
      if (t === '(') {
        ops.push(t);
        continue;
      }
      if (!/^\d/.test(t) || !Number.isFinite(+t)) return;
      numbers.push(+t);
      operand = false;
    } else if (t === ')') {
      while (ops.length && ops.at(-1) !== '(') if (!apply()) return;
      if (ops.pop() !== '(') return;
    } else {
      if (!/^[+\-*/]$/.test(t)) return;
      while (ops.length && ops.at(-1) !== '(' && ('+-'.includes(t) || '*/'.includes(ops.at(-1)!)))
        if (!apply()) return;
      ops.push(t);
      operand = true;
    }
  }
  if (operand) return;
  while (ops.length) if (!apply()) return;
  return numbers.length === 1 ? numbers[0] : undefined;
}

/** Compare the reader's capabilities, not the exact prose or example values. */
function articleFeatures(edition: KnowledgeEdition) {
  const features = new Map<string, number>();
  const add = (key: string, value = 1) => features.set(key, (features.get(key) ?? 0) + value);
  for (const row of edition.paragraphs) {
    if (row.image || row.figureSubject) add('figure');
    if (row.calculation) add('calculation');
    const block = row.interactive;
    if (!block) continue;
    add(block.kind);
    if (block.kind === 'explain' && block.unit) add('numericComparison');
    if (block.kind === 'roofline') {
      // A peak-aware model can also demonstrate the bandwidth-only bound.
      add('bandwidth');
      add('examples', block.examples.length);
    } else if (block.kind === 'coverage') {
      if (block.snapshot) add('breakdown');
      if (block.tunnel !== undefined) add('tunnel');
      if (block.map) add('map');
      if (block.fullMap) add('fullMap');
    }
  }
  return features;
}

/** Only protect a current, readable edition. Never salvage stale evidence by copying old rows. */
function articleRequirements(previous: KnowledgeEntryDetail, entries: KnowledgeEntry[]) {
  const prior = previous.entry.edition;
  if (
    prior?.kind !== 'article' ||
    previous.entry.needsReview ||
    !previous.sources?.length ||
    !previous.sources.every((s) => s.available && s.revisionStatus === 'current') ||
    !prior.paragraphs.every((p) => p.citations.length && p.citations.every((c) => c.textHash))
  )
    return;
  // Only count unique, live sibling links in the body, never a table, heading or source title.
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (
      !e.historical &&
      !e.needsReview &&
      e.edition?.kind === 'article' &&
      e.id !== previous.entry.id &&
      e.title.length >= 2
    )
      counts.set(e.title, (counts.get(e.title) ?? 0) + 1);
  }
  const mentions = (text: string, edition: KnowledgeEdition, name: string) =>
    edition.paragraphs.some((p) => !p.supplement && text.slice(p.start, p.end).includes(name));
  const branch = category(prior);
  const terms = entries
    .filter((e) => {
      if (
        e.historical ||
        e.needsReview ||
        e.edition?.kind !== 'article' ||
        e.id === previous.entry.id ||
        counts.get(e.title) !== 1
      )
        return false;
      const path = category(e.edition);
      return (
        path.domain === branch.domain &&
        path.section === branch.section &&
        mentions(previous.markdown, prior, e.title)
      );
    })
    .map((e) => e.title)
    .sort();
  return { terms, features: Object.fromEntries(articleFeatures(prior)) };
}

export function losesArticleFeatures(
  previous: KnowledgeEntryDetail,
  next: { edition?: KnowledgeEdition; markdown: string },
  entries: KnowledgeEntry[]
) {
  const needs = articleRequirements(previous, entries);
  if (!needs) return false;
  const replacement = next.edition;
  if (replacement?.kind !== 'article') return true;
  const after = articleFeatures(replacement);
  return (
    Object.entries(needs.features).some(([name, count]) => (after.get(name) ?? 0) < count) ||
    needs.terms.some(
      (name) =>
        !replacement.paragraphs.some(
          (p) => !p.supplement && next.markdown.slice(p.start, p.end).includes(name)
        )
    )
  );
}

export interface ArticlePlan {
  cases: KnowledgeEntry[];
  signature: string;
  retryKey?: string;
  sourceId: string;
  prior?: KnowledgeEntry;
}
export function planArticles(
  entries: KnowledgeEntry[],
  deleted: Set<string>,
  deferred: Record<string, string> = {}
): ArticlePlan[] {
  const groups = new Map<string, KnowledgeEntry[]>();
  const articles = new Map<string, KnowledgeEntry>();
  const receipts = new Set(
    entries
      .filter(
        (e) =>
          e.source === 'codex' &&
          e.kind === 'conversation' &&
          e.summaryDisposition === 'archive_only' &&
          e.summaryReason === ASSISTANT_ONLY_REASON
      )
      .map((e) => e.id)
  );
  const published = new Map<ReturnType<typeof subject>, KnowledgeEntry>();
  for (const entry of entries) {
    if (entry.historical || entry.edition?.kind !== 'article') continue;
    const topic = subject(entry.edition);
    if (topic && entry.edition.concept === topic.concept) published.set(topic, entry);
  }
  for (const entry of entries) {
    const e = entry.edition;
    if (!e || entry.historical) continue;
    if (e.kind === 'article') {
      articles.set(entryKey(e), entry);
      continue;
    }
    if (entry.needsReview || !e.paragraphs.length) continue;
    if (entry.derivedFrom && receipts.has(entry.derivedFrom.entryId)) continue;
    const topic = subject(e);
    const key = entryKey((topic && published.get(topic)?.edition) ?? topic ?? e),
      group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  const plans: ArticlePlan[] = [];
  for (const [key, group] of groups) {
    const prior = articles.get(key);
    if (prior?.humanEdited || prior?.organization?.state === 'reviewed') continue;
    if (
      !prior &&
      group.every(
        (c) => !c.humanEdited && c.organization?.state !== 'reviewed' && processTitle.test(c.title)
      )
    )
      continue;
    if (
      !group.some((c) => c.edition?.standalone) &&
      (new Set(group.map((c) => c.derivedFrom?.contentHash)).size < 2 ||
        new Set(group.map((c) => norm(c.organization?.summary ?? c.title))).size < 2)
    )
      continue;
    const sourceId = prior?.sourceId ?? `article:${hash(key)}`;
    if (!prior && group.some((c) => deleted.has(`article:${hash(entryKey(c.edition!))}`))) continue;
    if (deleted.has(sourceId) || (!prior && hasDeletedName(deleted, 'article:', group[0].edition!)))
      continue;
    group.sort((a, b) => a.id.localeCompare(b.id));
    const sourceSignature = hash([
      editionVersion,
      ...group.map((c) => [c.id, c.updatedAt, c.derivedFrom?.contentHash]),
    ]);
    // Version the article writer independently of source extraction. Revisit
    // plain, case-backed machine drafts once, without redoing curated editions.
    const signature = hash([
      group[0].edition?.conceptId ? 'wiki-v3-sol-max-E-1' : 'interactive-reader-v2',
      sourceSignature,
    ]);
    const legacy = prior?.edition;
    if (
      legacy?.signature === sourceSignature &&
      !prior?.needsReview &&
      (!legacy.caseIds?.length ||
        prior?.summaryMode !== 'model' ||
        prior?.organization?.state !== 'draft' ||
        legacy.paragraphs.some((p) => p.image || p.interactive) ||
        (legacy.paragraphs.length > 3 && deferred[sourceId] !== sourceSignature))
    )
      continue;
    if (prior?.edition?.signature === signature && !prior.needsReview) continue;
    if (deferred[sourceId] === sourceSignature && legacy?.signature !== sourceSignature) continue;
    if (deferred[sourceId] === signature) continue;
    plans.push({ sourceId, cases: group, signature, prior });
  }
  // Newly supported topics come first. A legacy rewrite gets one pass only.
  return plans.sort((a, b) => Number(!!a.prior) - Number(!!b.prior));
}

export async function prepareArticle(
  library: KnowledgeLibrary,
  owner: KnowledgeOwner,
  plan: ArticlePlan,
  onReceipt?: (source: KnowledgeEntryDetail) => Promise<void>,
  figureHints?: (detail: KnowledgeEntryDetail) => Promise<Map<string, FigureHint>>
) {
  const cases: KnowledgeEntryDetail[] = [],
    originals = new Map<string, Pick<KnowledgeEntryDetail, 'entry' | 'contentHash'>>();
  const facts: Fact[] = [],
    anchors: Array<{
      citations: KnowledgeCitation[];
      image?: Image;
      audit?: Paragraph['interactive'];
    }> = [];
  const seen = new Map<string, number>();
  const sourceTexts = new Map<string, string>();
  for (const item of plan.cases) {
    const c = await library.get(owner, item.id);
    if (
      !c ||
      c.entry.needsReview ||
      c.entry.historical ||
      !c.entry.edition?.paragraphs.length ||
      c.entry.updatedAt !== item.updatedAt
    )
      return;
    if (!item.derivedFrom) return;
    const source = await library.get(owner, item.derivedFrom.entryId);
    const citedVersion =
      c.entry.sourceReferences?.find((r) => r.id === item.derivedFrom?.entryId)?.contentHash ??
      item.derivedFrom.contentHash;
    if (!source || source.entry.historical || source.contentHash !== citedVersion) return;
    // Older extractions can already be in the queue. Remove this source
    // from the next plan and recompute the signature with the surviving cases.
    if (isAssistantOnlyCodex(source.entry, source.markdown)) {
      await onReceipt?.(source);
      return;
    }
    originals.set(source.entry.id, { entry: source.entry, contentHash: source.contentHash });
    sourceTexts.set(source.entry.id, source.markdown);
    const context = sourceContexts(source.markdown);
    const hints =
      source.entry.source === 'codex' &&
      /\]\([^\n]{1,1500}\.(?:jpe?g|png|webp|gif)>?\)/i.test(source.markdown)
        ? await figureHints?.(c)
        : undefined;
    const contextFor = (ref: KnowledgeCitation) => {
      const figure = hints?.get(JSON.stringify([ref.id, ref.start, ref.end]));
      return figure ? { ...context(ref), figure } : context(ref);
    };
    cases.push(c);
    for (const p of c.entry.edition.paragraphs) {
      for (const ref of p.citations) {
        if (ref.id !== source.entry.id || !validRange(source.markdown, ref.start, ref.end)) return;
      }
      const body = c.markdown.slice(p.start, p.end);
      const audit =
        p.interactive?.kind === 'gaps' ||
        p.interactive?.kind === 'coverage' ||
        p.interactive?.kind === 'crop'
          ? p.interactive
          : undefined;
      const identity = norm(body) + (audit ? hash(audit) : '');
      const prior = seen.get(identity);
      if (prior !== undefined) {
        for (const ref of p.citations) {
          if (
            anchors[prior].citations.some(
              (r) => r.id === ref.id && r.start === ref.start && r.end === ref.end
            )
          )
            continue;
          anchors[prior].citations.push(ref);
          facts[prior].passages.push(source.markdown.slice(ref.start, ref.end));
          facts[prior].passageContext.push(contextFor(ref));
        }
        continue;
      }
      seen.set(identity, facts.length);
      facts.push({
        number: facts.length + 1,
        title: c.entry.title,
        text: body,
        passages: p.citations.map((r) =>
          audit
            ? (audit.kind === 'crop'
                ? '仅核实了裁剪记录、原片与精修的取景和尺寸。限几何推导，无视觉判断依据。'
                : '经清单及明细复算的会话附件。') +
              (audit.caption ?? '') +
              '\n' +
              staticTable(audit)
            : source.markdown.slice(r.start, r.end)
        ),
        passageContext: p.citations.map(contextFor),
        caption: p.image?.caption,
      });
      anchors.push({ citations: [...p.citations], image: p.image, audit });
    }
  }
  if (!facts.length) return;
  const first = plan.cases[0].edition!;
  const topic = subject(first);
  const e = plan.prior?.edition ?? (topic ? { ...first, ...topic, scoped: false } : first);
  const support = cases.map((c) => {
    const ed = c.entry.edition!;
    const belongs = (a: KnowledgeCitation, b: KnowledgeCitation) =>
      a.id === b.id && a.start === b.start && a.end === b.end;
    const passages: number[][] = [],
      standalonePassages: number[][] = [];
    for (const [i, anchor] of anchors.entries())
      for (const [j, ref] of anchor.citations.entries()) {
        if (ref.id !== c.entry.derivedFrom!.entryId) continue;
        passages.push([i + 1, j + 1]);
        if (
          ed.standalone &&
          (!ed.conceptId ||
            ed.paragraphs.some((p) => p.standalone && p.citations.some((r) => belongs(r, ref))))
        )
          standalonePassages.push([i + 1, j + 1]);
      }
    return {
      numbers: unique(passages.map((p) => p[0])),
      standalone: !!ed.standalone,
      ...(e.conceptId && { passages, standalonePassages }),
    };
  });
  const job: EditorialJob = {
    kind: 'article',
    concept: e.concept,
    facts,
    support,
    ...(e.conceptId && { pipeline: 'wiki-v3', retryKey: plan.retryKey }),
  };
  if (plan.prior && !e.conceptId) {
    const existing = await library.get(owner, plan.prior.id, true);
    if (existing && existing.entry.updatedAt === plan.prior.updatedAt) {
      const preserve = articleRequirements(existing, await library.snapshot(owner));
      if (preserve && (preserve.terms.length || Object.keys(preserve.features).length))
        job.preserve = preserve;
    }
  }
  function compose(output: unknown) {
    const article = composed.parse(output);
    if (job.pipeline && !article.wikiHtml) throw new Error('Wiki body missing');
    if (!job.pipeline && (article.wikiHtml || article.paragraphs.length < 2))
      throw new Error('Invalid article');
    const wikiCitations: Record<string, KnowledgeCitation> = {};
    function references(p: z.infer<typeof paragraph>) {
      if (p.passageNumbers && p.passageNumbers.length !== p.evidence.length)
        throw new Error('Unbound passage');
      return uniqueRanges(
        p.evidence.map((n, i) => {
          const anchor = anchors[n - 1];
          if (!anchor) throw new Error('Unbound evidence');
          // A word overlap is not evidence. Only a single, unambiguous passage
          // can be inferred for legacy clients.
          const pos = p.passageNumbers?.[i];
          if (pos === undefined && anchor.citations.length !== 1)
            throw new Error('Unbound passage');
          const ref = anchor.citations[(pos ?? 1) - 1];
          if (!ref) throw new Error('Unbound passage');
          return ref;
        })
      );
    }
    const core = new Set(article.paragraphs.flatMap((p) => references(p).map((r) => r.id)));
    const supported = job.pipeline
      ? article.paragraphs.some((p) =>
          p.evidence.some((n, i) =>
            support.some((s) =>
              s.standalonePassages?.some(([a, b]) => a === n && b === p.passageNumbers?.[i])
            )
          )
        )
      : cases.some((c) => c.entry.edition?.standalone && core.has(c.entry.derivedFrom!.entryId));
    if (core.size < 2 && !supported) throw new Error('Insufficient independent evidence');
    const rows: Parameters<typeof draft>[4] = [];
    const used = new Set<string>();
    const shown = new Set<string>();
    for (const p of [...article.paragraphs, ...article.supplements]) {
      if (p.evidence.some((n) => !anchors[n - 1])) throw new Error('Unbound evidence');
      const citations = job.pipeline
        ? references(p)
        : contiguousCitations(sourceTexts, references(p));
      if (job.pipeline)
        p.evidence.forEach((n, i) => {
          const pos = p.passageNumbers?.[i];
          if (!pos) throw new Error('Missing wiki anchor');
          wikiCitations[n + '.' + pos] = anchors[n - 1].citations[pos - 1];
        });
      if (!citations.length) throw new Error('Missing evidence');
      for (const c of citations) used.add(c.id);
      const image =
        p.imageEvidence && p.evidence.includes(p.imageEvidence)
          ? anchors[p.imageEvidence - 1].image
          : undefined;
      const value = p.expression ? calculate(p.expression) : undefined;
      const calculation =
        p.expression && value !== undefined
          ? { expression: p.expression, value, unit: p.unit ?? '' }
          : undefined;
      const passages = p.evidence.map(
        (n, i) => facts[n - 1].passages[(p.passageNumbers?.[i] ?? 1) - 1]
      );
      const block =
        !job.pipeline && p.interactive === undefined && !image
          ? inferEvidenceTable(tableExcerpts(sourceTexts, citations), p.text)
          : p.interactive;
      const audited = p.evidence.map((n) => anchors[n - 1].audit).filter(Boolean);
      const candidate =
        audited.length === 1
          ? audited[0]
          : block === undefined
            ? undefined
            : verifiedBlock(block, passages, calculation);
      if (
        !candidate &&
        block &&
        typeof block === 'object' &&
        'kind' in block &&
        (block.kind === 'budget' || block.kind === 'explain')
      ) {
        throw new Error('Unverified article interaction');
      }
      const interactive =
        candidate && !shown.has(JSON.stringify(candidate)) ? candidate : undefined;
      if (interactive) shown.add(JSON.stringify(interactive));
      // Only a chosen original can supply a subject. Never take a path, id or
      // caption from the writer. Conflicting subjects cannot select a picture.
      const subjects = new Set(
        p.evidence.flatMap((n, i) => {
          const hint = facts[n - 1].passageContext[(p.passageNumbers?.[i] ?? 1) - 1]?.figure;
          return hint?.subject ? [hint.subject] : [];
        })
      );
      const [figureSubject] = subjects;
      rows.push({
        citations,
        text: p.text,
        ...(!image && subjects.size === 1 && { figureSubject }),
        heading: p.heading,
        supplement: rows.length >= article.paragraphs.length,
        calculation,
        interactive,
        image,
      });
    }
    if (!job.pipeline) inferBandwidthExample(rows);
    // One dataset, one demonstration. Show it with the worked example rather than a loose definition.
    for (const { audit, image: report } of anchors) {
      if (!audit) continue;
      const initial = rows.find((r) => r.interactive === audit);
      if (!initial) continue;
      const example = rows.find(
        (r) =>
          !r.interactive &&
          !r.supplement &&
          !r.image &&
          r.citations.some((c) =>
            initial.citations.some(
              (ref) => ref.id === c.id && ref.start === c.start && ref.end === c.end
            )
          ) &&
          /\d/u.test(r.text)
      );
      if (example && !/\d/u.test(initial.text)) {
        initial.interactive = undefined;
        example.interactive = audit;
      }
      if (report?.attachmentId.startsWith('report-')) {
        for (const row of rows)
          if (row.image?.attachmentId === report.attachmentId) row.image = undefined;
        const target = rows.find((r) => r.interactive === audit);
        if (target) target.image = report;
      }
      if (
        audit.kind === 'crop' &&
        'pair' in audit &&
        !rows.some((r) => r.interactive?.kind === 'compare')
      ) {
        const pair = (audit as PhotoBlock).pair;
        rows.push({
          heading: '同一取景的原片与精修',
          supplement: true,
          text: '两张预览使用相同的裁剪范围，可直接对照明暗与色彩。',
          citations: initial.citations,
          interactive: pair,
        });
      }
    }
    const deps = cases.filter((c) => used.has(c.entry.derivedFrom!.entryId));
    const articleData = draft(
      {
        kind: 'article',
        ...(e.conceptId && {
          conceptId: e.conceptId,
          definition: e.definition,
          path: e.path,
          relatedConcepts: unique(cases.flatMap((c) => c.entry.edition?.relatedConcepts ?? [])),
          wikiHtml: article.wikiHtml,
          wikiCitations,
        }),
        domain: e.domain,
        section: e.section,
        ...(e.scoped ? { scoped: true } : {}),
        concept: e.concept,
        aliases: unique([
          ...(topic?.aliases ?? []),
          ...cases.flatMap((c) => c.entry.edition!.aliases),
        ]).filter((n) => n !== e.concept),
        caseIds: deps.map((c) => c.entry.id),
        signature: plan.signature,
        paragraphs: [],
      },
      plan.sourceId,
      e.concept,
      [...originals.values()].filter((s) => used.has(s.entry.id)),
      rows
    );
    articleData.expectedSources = [...cases, ...originals.values()].map((d) => ({
      id: d.entry.id,
      contentHash: d.contentHash,
      updatedAt: d.entry.updatedAt,
    }));
    return articleData;
  }
  return { job, compose };
}
