import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgentMemoryView } from './types/agent-capability.js';

export function memoryHash(text: string): string {
  return createHash('sha256')
    .update(text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n'))
    .digest('hex');
}

function header(text: string) {
  return text.replace(/^\uFEFF/u, '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u);
}

export function memoryField(content: string, field: string): string | undefined {
  const value = header(content)?.[1]
    ?.match(new RegExp('^' + field + ':[ \\t]*(.*)$', 'mu'))?.[1]
    ?.trim();
  if (!value) return;
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value.replace(/^'|'$/gu, '');
}

export function memoryProvenance(content: string): Record<string, unknown>[] {
  try {
    const rows: unknown = JSON.parse(memoryField(content, 'provenance') ?? '[]');
    if (Array.isArray(rows)) return rows.filter((x) => x && typeof x === 'object');
  } catch {
    /* Older files need not have structured provenance. */
  }
  return [];
}

export function parseMemory(
  text: string,
  relativePath: string,
  now = Date.now()
): AgentMemoryView & { topic: string; brief?: string } {
  const normalized = text.replace(/^\uFEFF/u, '');
  const stripped = normalized.slice(header(normalized)?.[0].length ?? 0).trim();
  const heading = stripped.match(/^#[ \t]+(.+)$/mu)?.[1]?.trim();
  const field = (name: string) => memoryField(normalized, name);
  const topic = field('topic') || heading || path.basename(relativePath, '.md');
  const body = stripped.replace(/^#[ \t]+[^\r\n]+(?:\r?\n|$)/u, '').trim();
  const source = field('source');
  const status = field('status') ?? 'active';
  const expiresAt = field('expires_at');
  const expired = Boolean(expiresAt && !(Date.parse(expiresAt) > now));
  const brief = field('brief');
  return {
    topic,
    body,
    scope: field('scope') ?? '',
    revision: memoryHash(normalized),
    source: source === 'user-explicit' || source === 'agent-inference' ? source : 'unknown',
    use:
      expired || !['active', 'reference'].includes(status)
        ? 'archived'
        : status === 'active'
          ? 'active'
          : 'reference',
    expired,
    expiresAt,
    successor: field('successor'),
    brief: brief && field('brief_for') === memoryHash(body) ? brief : undefined,
    evidence: memoryProvenance(text).map((row) => ({
      quote: typeof row.quote === 'string' ? row.quote : undefined,
      at: String(row.recorded_at ?? ''),
      source: String(row.source ?? 'unknown'),
      session: typeof row.session_id === 'string' ? row.session_id : undefined,
      task: typeof row.task_id === 'string' ? row.task_id : undefined,
    })),
  };
}

export function memoryAvailable(record: AgentMemoryView) {
  return (
    record.use === 'active' &&
    Boolean(record.body.replace(/^#+[ \t]+.*$/gmu, '').trim()) &&
    record.body !== '尚未记录。'
  );
}

// Count the rendered text (including labels), not YAML, evidence or file size.
// The runtime and the writer must agree on the cost of a complete rule.
export const MEMORY_CONTEXT_LIMIT = 2400;
export const MEMORY_ENTRY_LIMIT = 600;

export function preferenceBlock(preferences: string) {
  return preferences ? `### 用户偏好\n\n${preferences}` : '';
}

export function memoryBlock(
  topic: string,
  item: Pick<AgentMemoryView, 'source' | 'expiresAt' | 'scope' | 'body' | 'brief'>
) {
  const source =
    item.source === 'agent-inference'
      ? '智能体推断，不构成授权'
      : item.source === 'user-explicit'
        ? '用户明确'
        : '来源待核实';
  const until = item.expiresAt ? `，有效至${item.expiresAt}` : '';
  const scope = item.scope ? ` · ${item.scope}` : '';
  const text = item.source === 'agent-inference' && item.brief ? item.brief : item.body;
  return `（${source}${until}）\n### ${topic}${scope}\n\n${text}`;
}
