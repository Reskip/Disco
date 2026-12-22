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
    if (Array.isArray(rows)) {
      // Merging old documents carries technical references only, never origin
      // classifications, scores, quoted conversation text or embedded notes.
      return rows
        .filter((x) => x && typeof x === 'object' && !Array.isArray(x))
        .map(({ session_id, task_id, operation, recorded_at, content_hash, from }) => ({
          session_id,
          task_id,
          operation,
          recorded_at,
          content_hash,
          from,
        }));
    }
  } catch {
    /* Older files need not have structured provenance. */
  }
  return [];
}

export function parseMemory(
  text: string,
  relativePath: string,
  now = Date.now()
): AgentMemoryView & { topic: string; retired: boolean } {
  const normalized = text.replace(/^\uFEFF/u, '');
  const stripped = normalized.slice(header(normalized)?.[0].length ?? 0).trim();
  const heading = stripped.match(/^#[ \t]+(.+)$/mu)?.[1]?.trim();
  const field = (name: string) => memoryField(normalized, name);
  const topic = field('topic') || heading || path.basename(relativePath, '.md');
  const body = stripped.replace(/^#[ \t]+[^\r\n]+(?:\r?\n|$)/u, '').trim();
  const status = field('status') ?? 'active';
  const expiresAt = field('expires_at');
  const expired = Boolean(expiresAt && !(Date.parse(expiresAt) > now));
  const brief = field('brief');
  return {
    topic,
    body,
    scope: field('scope') ?? '',
    revision: memoryHash(normalized),
    retired: expired || status !== 'active',
    expiresAt,
    brief: brief && field('brief_for') === memoryHash(body) ? brief : undefined,
  };
}

export function memoryAvailable(record: AgentMemoryView & { retired?: boolean }) {
  return (
    !record.retired &&
    Boolean(record.body.replace(/^#+[ \t]+.*$/gmu, '').trim()) &&
    record.body !== '尚未记录。'
  );
}

export function preferenceBlock(preferences: string) {
  return preferences ? `### 用户偏好\n\n${preferences}` : '';
}

export function memoryBlock(
  topic: string,
  item: Pick<AgentMemoryView, 'expiresAt' | 'scope' | 'body'>
) {
  const until = item.expiresAt ? ` · 有效至${item.expiresAt}` : '';
  const scope = item.scope ? ` · ${item.scope}` : '';
  return `### ${topic}${scope}${until}\n\n${item.body}`;
}
