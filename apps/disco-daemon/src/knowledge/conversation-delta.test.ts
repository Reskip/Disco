import type { KnowledgeCitation, KnowledgeSourceInput } from '@disco/core/types';
import { describe, expect, it } from 'vitest';
import {
  activityFor,
  compareTurns,
  conversationStatus,
  due,
  transcript,
} from './conversation-delta.js';
import { type BatchSnapshot, evaluateBatch, parseBatch } from './hourly-batch.js';
import { inSummaryBatch, requestedGenerations, sourceQueue } from './summary-queue.js';

const now = Date.parse('2026-12-18T03:00:00Z');
const line = '## user · 2026-12-18T02:55:00Z\n\n🌊 轨迹';
const data: KnowledgeSourceInput = {
  kind: 'conversation',
  source: 'disco',
  sourceId: 'one',
  title: '对话',
  markdown: line,
};
const item = (a: string, manual = false) =>
  ({
    ...data,
    id: 'kb_' + a.repeat(64),
    contentHash: a.repeat(64),
    conversation: {
      ...activityFor(data)!,
      archived: !manual,
      requested: manual ? 'now' : undefined,
    },
  }) as BatchSnapshot['entries'][number];
describe('incremental history', () => {
  it('ranks only actionable sources and verifies the frozen version on read', () => {
    const ready = item('a');
    const retry = item('b');
    const busy = item('c');
    const archived = item('d');
    const pending = item('e');
    const entries = [ready, retry, busy, archived, pending];
    for (const e of entries) e.indexStatus = 'indexed';
    retry.summaryRetryAt = new Date(now + 1).toISOString();
    busy.conversation!.busy = true;
    archived.summaryDisposition = 'archive_only';
    pending.indexStatus = 'pending';
    const queue = sourceQueue(entries, undefined, true, now);
    expect(queue.candidates).toEqual([ready]);
    expect(sourceQueue(entries, undefined, true, now + 1).candidates).toEqual([ready, retry]);
    const { record } = evaluateBatch({ entries: [ready], plans: [] }, undefined, now);
    expect(inSummaryBatch(ready, record)).toBe(true);
    expect(inSummaryBatch(ready, record, ready.contentHash)).toBe(true);
    expect(inSummaryBatch(ready, record, 'changed')).toBe(false);
    expect(inSummaryBatch(retry, record)).toBe(false);
    expect(
      queue.needsUpdate({ ...ready, summaryContentHash: ready.contentHash }, ready.contentHash)
    ).toBe(false);
  });

  it('uses the same explicit work order for preview and execution without overwriting edits', () => {
    const entries = ['a', 'b', 'c', 'd'].map((key) => item(key));
    for (const e of entries) e.generation = { state: 'queued' };
    const [a, b, c, d] = entries;
    b.humanEdited = true;
    c.generation!.retryAt = new Date(now + 1).toISOString();
    a.generation!.lastAttemptAt = new Date(now).toISOString();
    expect(requestedGenerations(entries, now)).toEqual([d, a]);
    expect(requestedGenerations(entries, now, d.id)).toEqual([a]);
    expect(requestedGenerations(entries, now + 1, d.id)).toEqual([c, a]);
  });
  it('keeps blocked sources out of manual and automatic batches until eligible', () => {
    const active = item('c', true);
    const snapshot = { entries: [active], plans: [] };
    active.conversation!.busy = true;
    expect(conversationStatus(active, now)).toBe('busy');
    expect(evaluateBatch(snapshot, undefined, now, true).view.total).toBe(0);
    active.conversation!.busy = false;
    active.conversation!.removed = true;
    expect(conversationStatus(active, now)).toBe('removed');
    expect(evaluateBatch(snapshot, undefined, now).waiting).toHaveLength(0);
    active.conversation!.removed = false;
    delete active.conversation!.requested;
    active.conversation!.lastInteractionAt = new Date(now).toISOString();
    expect(due(active, now + 72 * 3600_000 - 1)).toBe(false);
    expect(evaluateBatch(snapshot, undefined, now + 72 * 3600_000).waiting).toEqual([active]);
  });
  it('ignores tool-only events and protects message offsets across changed headings', () => {
    const body = '# 旧标题\n\n' + line;
    const changed =
      '# 新的标题\n\n' + line + '\n\n## assistant · 2026-12-18T03:00:00Z\n\n工具调用：搜索';
    const start = body.indexOf('轨迹');
    const ref = { id: 'quote', start, end: start + 2 } as KnowledgeCitation;
    const shift = compareTurns(body, changed).translate(ref)!;
    expect(changed.slice(shift.start, shift.end)).toBe('轨迹');
    expect(compareTurns(body, changed.replace('轨迹', '坐标')).translate(ref)).toBeUndefined();
    expect(activityFor({ ...data, markdown: changed })).toEqual(activityFor(data));
    expect(transcript(line + '\n\x60\x60\x60\n' + line + '\n\x60\x60\x60')).toHaveLength(1);
    const busy = item('a');
    busy.conversation!.busy = true;
    expect(due(busy, now + 365 * 86400000)).toBe(false);
  });
  it('restores a suspended batch after manual extraction and article publication, even after restart', () => {
    const old = item('a'),
      fresh = item('b', true);
    const first = evaluateBatch({ entries: [old], plans: [] }, undefined, now);
    if (first.record.state !== 'running') throw Error();
    const added = evaluateBatch({ entries: [old, fresh], plans: [] }, first.record, now + 1);
    expect(added.waiting).toEqual([fresh]);
    expect(added.view.total).toBe(1);
    const restart = parseBatch(JSON.stringify(added.record));
    if (restart?.state !== 'running') throw Error();
    delete fresh.conversation?.requested;
    fresh.summaryContentHash = fresh.contentHash;
    fresh.summaryDisposition = 'summarized';
    const plan = {
      cases: [{ derivedFrom: { entryId: fresh.id } }],
    } as BatchSnapshot['plans'][number];
    const writing = evaluateBatch({ entries: [old, fresh], plans: [plan] }, restart, now + 2);
    expect(writing.ready).toEqual([plan]);
    const resumed = evaluateBatch({ entries: [old, fresh], plans: [] }, restart, now + 3);
    expect(resumed.waiting).toEqual([old]);
    expect(resumed.view.checkedAt).toBe(first.view.checkedAt);
  });
  it('keeps the denominator fixed across reactivation and harmless renames', () => {
    const a = item('a'),
      b = item('b');
    const snap = { entries: [a, b], plans: [] };
    const initial = evaluateBatch(snap, undefined, now);
    if (initial.record.state !== 'running') throw Error();
    b.conversation!.busy = true;
    a.contentHash = 'c'.repeat(64);
    const next = evaluateBatch(snap, initial.record, now + 1);
    expect(next.view).toMatchObject({ completed: 0, total: 2, skipped: 1, pending: 1 });
    expect(next.waiting).toEqual([a]);
  });
});
