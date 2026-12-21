import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { digest } from './host-codex-events.mjs';
import { UsageIndex } from './host-codex-index.mjs';
import { flush, projectRow } from './host-codex-usage.mjs';

const start = Date.parse('2026-10-01T15:59:40Z');
const line = (type, payload, ms = 0) =>
  `${JSON.stringify({ type, timestamp: new Date(start + ms).toISOString(), payload })}\n`;
const meta = (id, extra = {}) =>
  line('session_meta', { id, originator: 'Codex Desktop', ...extra });
const usage = (n) => ({
  input_tokens: n * 9,
  output_tokens: n,
  cached_input_tokens: n * 7,
  total_tokens: n * 10,
});
const count = (n, last = n, time = 500) =>
  line(
    'event_msg',
    { type: 'token_count', info: { total_token_usage: usage(n), last_token_usage: usage(last) } },
    time
  );
const context = (turn = 'one', model = 'gpt-6.3-astra') =>
  line('turn_context', { turn_id: turn, model });
const owner = { tenantId: 'default', userId: 'test', accountHash: digest('org', 'user') };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'disco-host-ledger-'));
  const sessions = join(dir, 'sessions');
  mkdirSync(sessions);
  const paths = new Set();
  const state = join(dir, 'state_5.sqlite');
  const db = new DatabaseSync(state);
  db.exec(
    'CREATE TABLE threads(id TEXT,rollout_path TEXT,model TEXT,creator_account_id TEXT,creator_user_id TEXT,created_at_ms INT)'
  );
  let seq = 0;
  function write(id, content, { zip = false, other = false } = {}) {
    const file = join(sessions, `rollout-migrated-${id}_fixture.jsonl`);
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(
      id,
      file,
      'gpt-6-sol',
      'org',
      other ? 'other' : 'user',
      seq++
    );
    const target = file + (zip ? '.zst' : '');
    writeFileSync(target, zip ? zstdCompressSync(content) : content);
    paths.add(target);
    return file;
  }
  const index = new UsageIndex(':memory:', owner);
  t.after(() => {
    index.close();
    db.close();
    for (const f of [...paths, state]) if (existsSync(f)) unlinkSync(f);
    rmdirSync(sessions);
    rmdirSync(dir);
  });
  return { index, write, scan: () => index.update(dir) };
}

test('repeat, partial append, cache accounting and a new model across Shanghai midnight', async (t) => {
  const { index, write, scan } = fixture(t);
  const id = randomUUID();
  const next = count(18, 8, 12000);
  const file = write(id, meta(id) + context() + count(10) + count(10) + next.slice(0, 56));
  await scan();
  assert.equal(index.summary().total, 100);
  appendFileSync(file, next.slice(56) + context('next', 'gpt-6.2-sol') + count(21, 3, 23000));
  assert.equal((await scan()).added, 2);
  assert.equal((await scan()).added, 0);
  const rows = index
    .batch()
    .map(projectRow)
    .sort((a, b) => b.total_tokens - a.total_tokens);
  assert.deepEqual(
    rows.map((r) => r.total_tokens),
    [180, 30]
  );
  assert.equal(rows[0].cache_read_tokens, 126);
  assert.equal(rows[0].token_usage_samples[1].totalTokens, 180);
  assert.equal(rows[1].model, 'gpt-6.2-sol');
  assert.ok(rows[0].cost_usd > 0);
});

test('zstd, counter resets above and below the old value, and a repeated rollout', async (t) => {
  const { index, write, scan } = fixture(t);
  const id = randomUUID();
  const lines =
    meta(id) +
    context() +
    count(10) +
    context('b') +
    count(12) +
    count(14, 2) +
    context('c') +
    count(3);
  const path = write(id, lines, { zip: true });
  await scan();
  assert.equal(index.summary().resets, 2);
  assert.equal(index.summary().total, 270);
  writeFileSync(
    `${path}.zst`,
    zstdCompressSync(lines + line('response_item', { text: 'unrelated' }))
  );
  assert.equal((await scan()).added, 0);
});

test('inherited counters, restamped parent events and older fork context never add twice', async (t) => {
  const { index, write, scan } = fixture(t);
  const id = randomUUID(),
    child = randomUUID();
  write(id, meta(id) + context() + count(2) + count(10, 8));
  write(
    child,
    meta(child, { forked_from_id: id }) +
      meta(id) +
      context() +
      count(2, 2, 5) +
      count(10, 8, 10) +
      context('new') +
      count(15, 5)
  );
  const child2 = randomUUID();
  write(
    child2,
    meta(child2, { forked_from_id: id }) + count(10000, 12) + context('extra') + count(10004, 4)
  );
  await scan();
  assert.equal(index.summary().total, 190);
  assert.equal(index.summary().inherited, 3);
});

test('reject unrelated owners, executors, mismatched headers and untrusted payloads', async (t) => {
  const { index, write, scan } = fixture(t);
  for (const originator of ['disco', 'codex_sdk_ts', 'agor']) {
    const id = randomUUID();
    write(id, meta(id, { originator }) + count(50));
  }
  const foreign = randomUUID();
  write(foreign, meta(foreign) + count(50), { other: true });
  write(randomUUID(), meta(randomUUID()) + count(50));
  const id = randomUUID();
  write(
    id,
    meta(id) +
      line('response_item', { text: count(550) }) +
      line('response_item', { text: 'X'.repeat(1_200_000) }) +
      count(-5) +
      count(2)
  );
  await scan();
  assert.equal(index.summary().total, 20);
  assert.equal(index.summary().invalid, 1);
  assert.equal(JSON.stringify(index.batch()).includes(id), false);
});

test('skip automatic approvals without leaking their delta into a later ordinary model', async (t) => {
  const { index, write, scan } = fixture(t);
  const id = randomUUID();
  const file = write(
    id,
    meta(id) + context() + count(3) + context('check', 'codex-auto-review') + count(13, 10)
  );
  await scan();
  assert.equal(index.summary().total, 30);
  appendFileSync(file, count(20, 7) + context('next', 'gpt-6.2-sol') + count(22, 2));
  await scan();
  assert.equal(index.summary().total, 50);
  assert.equal(index.summary().events, 2);
  assert.ok(index.batch().every((row) => row.model !== 'codex-auto-review'));
});

test('old review checkpoints remain auditable without replaying pending checks', async (t) => {
  const { index } = fixture(t);
  index.db
    .prepare('INSERT INTO counts VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('thread', 'sig', 'turn', 'old', 'codex-auto-review', start, 100, 10, 20, 0);
  index.db.exec("INSERT INTO pending VALUES ('old')");
  assert.equal(index.summary().total, 0);
  assert.equal(index.summary().blocks, 0);
  assert.equal(await flush(index, () => assert.fail('must not send review data')), 0);
  index.queueAll();
  assert.equal(index.summary().pending, 0);
  assert.equal(index.db.prepare('SELECT COUNT(*) AS n FROM counts').get().n, 1);
});

test('database failure retains pending absolute totals for retry and full reconciliation', async (t) => {
  const { index, write, scan } = fixture(t);
  const id = randomUUID();
  write(id, meta(id) + context() + count(10));
  await scan();
  await assert.rejects(
    flush(index, async () => {
      throw Error('offline');
    })
  );
  assert.equal(index.summary().pending, 1);
  const ledger = new Map();
  const send = async (rows) => {
    for (const row of rows) ledger.set(row.block, row.totalTokens);
    return rows.length;
  };
  await flush(index, send);
  assert.equal(index.summary().pending, 0);
  index.queueAll();
  await flush(index, send);
  assert.deepEqual([...ledger.values()], [100]);
});
