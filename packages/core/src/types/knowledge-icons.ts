/** Shared by the directory worker and the browser. Names identify reusable
 * examples, not the set of disciplines allowed in a user's encyclopedia. */
export const knowledgeIconExamples = new Map([
  ['计算机科学', 'M4 4H20Q22 4 22 6V16Q22 18 20 18H4Q2 18 2 16V6Q2 4 4 4Z M8 21H16 M12 18V21'],
  [
    '摄影',
    'M5 7L7 4H16L18 7H21Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18V9Q2 7 4 7ZM16 13A4 4 0 1 1 8 13A4 4 0 1 1 16 13',
  ],
  ['地理信息', 'M2 6L8 3 16 6 22 3V18L16 21 8 18 2 21ZM8 3V18M16 6V21'],
  [
    '电子工程',
    'M5 5H19V19H5ZM9 9H15V15H9ZM9 2V5M15 2V5M9 19V22M15 19V22M2 9H5M2 15H5M19 9H22M19 15H22',
  ],
  ['数学', 'M19 5V3H5L13 12 5 21H19V19'],
  [
    '物理学',
    'M14 12A2 2 0 1 1 10 12A2 2 0 1 1 14 12M4 4C-2 10 15 25 20 20C25 15 10 -2 4 4ZM20 4C14 -2 -1 15 4 20C9 25 26 10 20 4Z',
  ],
  [
    '游戏',
    'M7 6H17C20 6 21 11 22 17Q22 21 19 19L15 15H9L5 19Q2 21 2 17C3 11 4 6 7 6ZM6 11H10M8 9V13M15 11H15.3M18 9H18.3',
  ],
  ['医学', 'M3 12H7L10 4 14 20 17 12H21'],
]);

export function iconDomain(name: string) {
  return name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

// Only the d attribute of a stroke-only path is data. Keep SVG markup,
// styles, transforms, URLs and path complexity outside the model contract.
const trustedPaths = new Set(knowledgeIconExamples.values());
const counts = new Map(Object.entries({ M: 2, L: 2, H: 1, V: 1, C: 6, Q: 4, A: 7, Z: 0 }));
export function isKnowledgeIcon(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (trustedPaths.has(value)) return true;
  if (value.length > 768 || !/^M[MLHVQCAZ\d., ]+$/u.test(value)) return false;
  const tokens = value.match(/[A-Z]|\d+(?:\.\d+)?|[^ ,]/gu);
  if (!tokens || tokens.length > 192 || /(?:[A-Z] *,|, *[A-Z,]|, *$)/u.test(value)) return false;
  let cmd = '';
  let lowX = 24,
    lowY = 24,
    highX = 0,
    highY = 0,
    lines = 0;
  for (let i = 0; i < tokens.length; ) {
    if (counts.has(tokens[i])) cmd = tokens[i++];
    const n = counts.get(cmd);
    if (n === undefined || i + n > tokens.length) return false;
    if (cmd === 'Z') {
      cmd = '';
      continue;
    }
    const points = tokens.slice(i, i + n).map(Number);
    if (!points.every((x) => Number.isFinite(x) && x >= 0 && x <= 24)) return false;
    if (
      cmd === 'A' &&
      (points[2] !== 0 || !/^[01]$/.test(tokens[i + 3]) || !/^[01]$/.test(tokens[i + 4]))
    )
      return false;
    if (cmd !== 'M') lines++;
    const x = points[cmd === 'H' ? 0 : n - 2],
      y = points[n - 1];
    if (cmd !== 'V') {
      lowX = Math.min(x, lowX);
      highX = Math.max(x, highX);
    }
    if (cmd !== 'H') {
      lowY = Math.min(y, lowY);
      highY = Math.max(y, highY);
    }
    if (cmd === 'M') cmd = 'L';
    i += n;
  }
  return lines > 0 && highX - lowX >= 6 && highY - lowY >= 6;
}
