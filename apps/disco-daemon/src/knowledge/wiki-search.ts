import type { KnowledgeEntry, KnowledgeInteractiveBlock } from '@disco/core/types';

// The reading surface matches whole user-supplied terms. RAG's fuzzy recall
// and code-token search are useful elsewhere, but noisy for the encyclopedia.
function normalize(s: string) {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(\d)\s*[∶:]\s*(?=\d)/gu, '$1:')
    .replace(/(\d)\s*[x×]\s*(?=\d)/gu, '$1×')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}
/** Match displayed text while retaining the UTF-16 offset into the original quote. */
export function wikiQuoteIndex(quote: string, needle: string) {
  const phrase = normalize(needle);
  const pos = normalize(quote).indexOf(phrase);
  if (pos <= 0) return pos;
  // Formatting can change the offset (full width signs, spaces, digit grouping).
  let low = 0,
    high = quote.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (normalize(quote.slice(0, mid)).length < pos) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function plainWikiText(s: string) {
  return s
    .replace(/!\[([^\]\n]*)\]\([^\n]*?\)/gu, '$1')
    .replace(/\[\d+\]\(#ref\d+\)/gu, '')
    .replace(/\[([^\]\n]+)\]\([^\n]*?\)/gu, '$1')
    .replace(/<[^>\n]*>/gu, '')
    .replace(/(?:[a-zA-Z]:[\\/]|file:\/\/|\/(?:home|mnt|Users|tmp)\/)[^\n]*/gu, '')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}
function labels(block?: KnowledgeInteractiveBlock): string {
  if (!block) return '';
  let fields: string[] = [block.caption ?? ''];
  switch (block.kind) {
    case 'crop':
      {
        const w = block.extent[2] - block.extent[0],
          h = block.extent[3] - block.extent[1];
        let a = w,
          b = h;
        if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a > 0 && b > 0) {
          while (b > 0) [a, b] = [b, a % b];
          fields.push('原幅 全宽 同宽居中 成片', w / a + '∶' + h / a, w + ' × ' + h);
        }
        fields.push(
          block.original.caption,
          block.origin.join(' × '),
          '裁剪坐标 (' + block.extent.join(', ') + ')'
        );
      }
      break;
    case 'compare':
      fields.push('原片 精修 对比', block.before.caption, block.after.caption);
      break;
    case 'gaps':
      fields.push(
        '全程匀速 假设停车 行驶均速',
        ...block.gaps.map((g) =>
          [...g.times, g.km + ' km', g.duration + ' 秒', g.added + ' 个补点'].join(' ')
        )
      );
      break;
    case 'coverage':
      fields.push(
        '实际记录 模拟反向再走 区间表',
        ...block.edges,
        block.map?.caption ?? '',
        block.fullMap?.caption ?? ''
      );
      break;
    case 'explain':
      fields.push(
        block.title,
        ...block.items.flatMap((item) => [item.label, item.detail, item.effect])
      );
      break;
    case 'budget':
      fields.push(block.title, block.partLabel, block.restLabel, String(block.total), block.unit);
      break;
    case 'bandwidth':
      fields.push(
        '假设带宽百分比 带宽对吞吐量的影响',
        String(block.intensity),
        String(block.bandwidth)
      );
      break;
    case 'roofline':
      fields.push(...block.examples.map((e) => e.label));
      break;
    case 'table':
      fields = fields.concat(block.columns, ...block.rows);
      break;
  }
  return fields.join(' ');
}
export function wikiSnippet(line: string, position = 0) {
  const plain = plainWikiText(line);
  let start = Math.max(0, position - 32);
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(plain[start] ?? '')) start--;
  return (
    (start ? '…' : '') +
    Array.from(plain.slice(start)).slice(0, 110).join('') +
    (plain.length - start > 110 ? '…' : '')
  );
}
export function wikiQuery(query: string) {
  const phrase = normalize(query).trim();
  const words = [...new Set(phrase.split(/\s+/u).filter(Boolean))];
  return (entry: KnowledgeEntry, markdown: string) => {
    const edition = entry.edition;
    if (!edition || !phrase) return;
    const title = normalize(entry.title);
    const aliases = [edition.concept, ...edition.aliases].map(normalize);
    const path = (edition.path ?? [edition.domain, edition.section]).filter(Boolean).map(normalize);
    const header = [title, ...aliases, ...path].join(' ');
    const score =
      title === phrase
        ? 120
        : aliases.includes(phrase)
          ? 110
          : title.includes(phrase)
            ? 100
            : aliases.some((a) => a.includes(phrase))
              ? 90
              : 0;
    const rows = edition.paragraphs;
    const lead = rows[0]
      ? markdown.slice(rows[0].start, rows[0].end)
      : (entry.organization?.summary ?? entry.title);
    if (score) return { score, snippet: wikiSnippet(lead), offset: 0, paragraph: undefined };
    const branch = phrase.split(/\s*(?:[\/＞>→]|\s+)\s*/u).filter(Boolean);
    if (branch.length && branch.every((part) => path.some((node) => node.includes(part))))
      return { score: 80, snippet: wikiSnippet(lead), offset: 0, paragraph: undefined };
    let best: { score: number; snippet: string; offset: number; paragraph: number } | undefined;
    for (const [i, row] of rows.entries()) {
      const heading = markdown
        .slice(i ? rows[i - 1].end : 0, row.start)
        .split('\n')
        .filter((l) => /^#{2,3}\s/.test(l))
        .join(' ');
      const body = plainWikiText([heading, markdown.slice(row.start, row.end)].join(' '));
      const notes = plainWikiText([row.image?.caption, labels(row.interactive)].join(' '));
      const text = normalize(body).includes(phrase)
        ? body
        : normalize(notes).includes(phrase)
          ? notes
          : [body, notes].join(' ');
      const line = normalize(text);
      const pos = line.indexOf(phrase);
      const rank =
        pos >= 0
          ? 70
          : words.every((word) => line.includes(word) || header.includes(word))
            ? 50
            : 0;
      if (!rank || (best && best.score >= rank)) continue;
      best = {
        score: rank,
        snippet: wikiSnippet(
          text,
          Math.max(0, pos >= 0 ? pos : line.indexOf(words.find((w) => line.includes(w)) ?? ''))
        ),
        offset: row.start,
        paragraph: i,
      };
      if (rank === 70) break;
    }
    return best;
  };
}
