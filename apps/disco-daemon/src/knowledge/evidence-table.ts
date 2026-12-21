import type { KnowledgeInteractiveBlock as Block } from '@disco/core/types';

type Table = Extract<Block, { kind: 'table' }>;
const norm = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const quantity = (s: string) => (/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(s) ? Number(s) : Number.NaN);
const positive = (n: number) => Number.isFinite(n) && n > 0;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

// Only ordinary, already-authorized Markdown. Never fetch links, follow paths,
// parse HTML or interpret fenced demos, even if they look like measurements.
function cells(line: string) {
  return line
    .trim()
    .replace(/^\||\|$/gu, '')
    .split('|')
    .map((s) => s.trim());
}
function safe(value: string) {
  return (
    /^[\p{L}\p{N} ().,+%°μ×⁄:/∶−-]+$/u.test(value.normalize('NFKC')) &&
    !/(?:\/\/|^[./]|:\/|password|passwd|secret|api.?key|access.?token|cookie|密钥|手机号|密码|口令|凭据|账号|邮箱|身份证)/iu.test(
      value.normalize('NFKC')
    )
  );
}
function readTable(lines: string[], separator: number): Table | undefined {
  const columns = cells(lines[separator - 1]);
  const align = cells(lines[separator]);
  if (
    columns.length < 2 ||
    columns.length !== align.length ||
    !columns.every(safe) ||
    !align.every((s) => /^:?-+:?$/u.test(s)) ||
    new Set(columns.map(norm)).size !== columns.length
  )
    return;
  const rows: string[][] = [];
  for (let j = separator + 1; j < lines.length && lines[j].includes('|'); j++) {
    const row = cells(lines[j]);
    if (
      row.length !== columns.length ||
      !row.every(safe) ||
      (!row.some((c) => /^[-−+]?\d[\d,.]*%?$/u.test(c.normalize('NFKC'))) &&
        !(columns[0] === '起点' && columns[1] === '终点'))
    )
      return;
    rows.push(row);
  }
  if (rows.length < 2 || new Set(rows.map((row) => JSON.stringify(row))).size !== rows.length)
    return;
  return { version: 1, kind: 'table', columns, rows };
}

// A table in the same excerpt may concern an unrelated subject. Require a
// named metric and a second, independent match in the paragraph itself.
function relevant({ columns, rows }: Table, paragraph: string) {
  const body = norm(paragraph);
  const names = columns
    .map((s) => norm(s).split('(')[0])
    .filter((s) => s.length >= 2 && body.includes(s));
  if (!names.length) return false;
  if (new Set(names).size > 1) return true;
  const numbers = new Set(body.match(/\d+(?:\.\d+)?/gu));
  return rows.some((row) =>
    row.some(
      (s) =>
        numbers.has(norm(s)) || (norm(s).length >= 2 && /\p{L}/u.test(s) && body.includes(norm(s)))
    )
  );
}

function roofline({ columns, rows }: Table, context: string): Block | undefined {
  const [name, metric] = columns.map(norm);
  if (
    columns.length !== 2 ||
    !/^(?:算例|规模|运算|算子|矩阵阶数|kernel)$/u.test(name) ||
    !/^(?:计算强度|算术强度|intensity)\(flop\/(?:b|byte)\)$/u.test(metric)
  )
    return;
  const examples = rows.map(([label, value]) => ({ label, intensity: quantity(value) }));
  if (
    new Set(examples.map((x) => x.label)).size !== examples.length ||
    examples.some((x) => !positive(x.intensity))
  )
    return;
  // All parameters including the range and step must be explicit. Never derive
  // a hypothetical peak by taking the largest observation in the table.
  const peaks = [
    ...context.matchAll(/(?:计算峰值|算力峰值|峰值算力)[:=为]?(\d+(?:\.\d+)?)tflop\/s/gu),
  ];
  const rates = [
    ...context.matchAll(/(?:持续显存带宽|默认带宽|初始带宽)[:=为]?(\d+(?:\.\d+)?)tb\/s/gu),
  ];
  const ranges = [
    ...context.matchAll(
      /带宽范围[:=为]?(\d+(?:\.\d+)?)(?:tb\/s)?(?:至|到|~|–|-)(\d+(?:\.\d+)?)tb\/s/gu
    ),
  ];
  const steps = [...context.matchAll(/步长[:=为]?(\d+(?:\.\d+)?)tb\/s/gu)];
  if ([peaks, rates, ranges, steps].some((a) => a.length !== 1)) return;
  const peak = quantity(peaks[0][1]),
    bandwidth = quantity(rates[0][1]),
    min = quantity(ranges[0][1]),
    max = quantity(ranges[0][2]),
    step = quantity(steps[0][1]);
  const aligned = (value: number) =>
    Math.abs(Math.round((value - min) / step) - (value - min) / step) < 1e-8;
  if (
    [peak, bandwidth, min, max, step].every(positive) &&
    min < max &&
    bandwidth >= min &&
    bandwidth <= max &&
    step <= max - min &&
    aligned(max) &&
    aligned(bandwidth) &&
    examples.every((x) => positive(x.intensity * max))
  )
    return { version: 1, kind: 'roofline', peak, bandwidth, min, max, step, examples };
}

function time(value: string) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/u.test(value)) return Number.NaN;
  const [h, m, s] = value.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}
function gps({ columns, rows }: Table, context: string): Block | undefined {
  const fields = [
    /^(?:缺口|缺口编号|gap)$/u,
    /^(?:起始|开始|start)(?:时间|时刻)?\(utc\)$/u,
    /^(?:终止|结束|end)(?:时间|时刻)?\(utc\)$/u,
    /^(?:时长|持续时间|间隔|duration)\((?:s|秒)\)$/u,
    /^(?:参考里程|里程|距离|distance)\((?:km|公里)\)$/u,
    /^(?:补点数|补入点数|added)$/u,
  ];
  const order = fields.map((re) => columns.findIndex((s) => re.test(norm(s))));
  if (columns.length !== fields.length || order.includes(-1)) return;
  const stops = [...context.matchAll(/假设停车(?:时长|时间)?[:=为]?(\d+(?:\.\d+)?)秒/gu)];
  if (stops.length !== 1) return;
  const pauseSeconds = quantity(stops[0][1]);
  const gaps = [];
  for (const row of rows) {
    const [id, start, end, sec, kmText, points] = order.map((i) => row[i]);
    const gap = quantity(id),
      duration = quantity(sec),
      km = quantity(kmText),
      added = quantity(points);
    const elapsed = (time(end) - time(start) + 86400) % 86400;
    if (
      !Number.isFinite(elapsed) ||
      !count(gap) ||
      !count(added) ||
      !positive(duration) ||
      !(km >= 0) ||
      !Number.isFinite((km * 3600) / duration) ||
      Math.abs(elapsed - duration) >= 1
    )
      return;
    gaps.push({ gap, duration, km, added, times: [start, end] as [string, string] });
  }
  if (
    positive(pauseSeconds) &&
    gaps.some((g) => g.duration > pauseSeconds) &&
    new Set(gaps.map((g) => g.gap)).size === gaps.length
  )
    return { kind: 'gaps', version: 1, gaps, pauseSeconds };
}

function route({ columns, rows }: Table, context: string): Block | undefined {
  const [from, to, status] = columns.map(norm);
  if (
    columns.length !== 3 ||
    from !== '起点' ||
    to !== '终点' ||
    !['本次计入', '是否新增', '区间状态'].includes(status)
  )
    return;
  // Reversed traversals only collapse when the source explicitly states this rule.
  if (!/(?:按无向区间去重|双向计一次|反向不重复计入)/u.test(context)) return;
  const beforeMatches = [
    ...context.matchAll(/(?:此前已覆盖|出发前已覆盖|原已覆盖)[:=为]?(\d+)个?区间/gu),
  ];
  const totalMatches = [...context.matchAll(/(?:全网共|分母)[:=为]?(\d+)个?区间/gu)];
  if (beforeMatches.length !== 1 || totalMatches.length !== 1) return;
  const before = quantity(beforeMatches[0][1]),
    total = quantity(totalMatches[0][1]);
  if (!count(before) || !count(total) || total === 0) return;
  const edges = [rows[0][0]],
    covered: number[] = [];
  const seen = new Set<string>();
  for (const [a, b, result] of rows) {
    const key = JSON.stringify([a, b].sort());
    if (edges.at(-1) !== a || a === b || seen.has(key) || !['新增', '重复'].includes(result))
      return;
    seen.add(key);
    if (result === '重复') covered.push(edges.length - 1);
    edges.push(b);
  }
  if (covered.length <= before && before + rows.length - covered.length <= total)
    return { version: 1, kind: 'coverage', edges, covered, before, total };
}

/** Only pass the exact ranges cited by this paragraph, never surrounding history. */
export function inferEvidenceTable(passages: string[], paragraphText: string): Block | undefined {
  const matches = new Map<string, Block>();
  for (const passage of new Set(passages)) {
    if (/(?:\x60{3}|~~~|<!--|<pre|<script|<table|^(?: {4}|\t)\S)/imu.test(passage)) continue;
    const lines = passage.split(/\r?\n/u);
    for (let i = 1; i < lines.length - 2; i++) {
      if (!lines[i].includes('|') || !lines[i].includes('-')) continue;
      const table = readTable(lines, i);
      if (!table || !relevant(table, paragraphText)) continue;
      const context = norm(lines[i - 2]?.trim() || lines[i - 3] || '');
      if (
        /(?:弃用|作废|错误|误判|更正前|不采用|取消|不应|不要|未确认|伪造|禁止|反例)/u.test(context)
      )
        continue;
      const block =
        table.columns[0] === '起点' && table.columns[1] === '终点'
          ? route(table, context)
          : (roofline(table, context) ?? gps(table, context) ?? table);
      if (!block) continue;
      matches.set(JSON.stringify(block), block);
    }
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}
