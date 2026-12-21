// Read only accounting metadata. Never index the contents of user messages or tool output.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createZstdDecompress } from 'node:zlib';

export const digest = (...parts) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const modelId = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(value) ? value : null;
const maxLine = 1024 * 1024;
const origins = new Set(['Codex Desktop', 'codex_cli_rs', 'codex_vscode']);

function inside(root, file) {
  const rel = relative(root, file);
  return (
    !isAbsolute(rel) &&
    !rel.split(sep).includes('..') &&
    ['sessions', 'archived_sessions'].includes(rel.split(sep)[0])
  );
}

export function readCatalog(home, accountHash) {
  const root = realpathSync.native(home);
  const state = join(root, 'state_5.sqlite');
  if (lstatSync(state).isSymbolicLink()) throw Error('Unsafe host catalog');
  const db = new DatabaseSync(state, { readOnly: true, timeout: 1500 });
  try {
    // Neither message text nor application login data is queried.
    const rows = db
      .prepare(
        'SELECT id,rollout_path,model,creator_account_id,creator_user_id FROM threads ORDER BY created_at_ms,id'
      )
      .all();
    const files = [];
    for (const r of rows) {
      if (!validId.test(r.id) || !r.rollout_path) continue;
      if (
        (r.creator_account_id || r.creator_user_id) &&
        digest(r.creator_account_id, r.creator_user_id) !== accountHash
      )
        continue;
      const path = r.rollout_path.replace(/^\\\\\?\\/, '');
      // Migrated rollouts can retain a second UUID after the indexed thread ID.
      if (!inside(root, path) || !basename(path).includes(r.id) || !path.endsWith('.jsonl'))
        continue;
      const file = existsSync(path) ? path : `${path}.zst`;
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || !inside(root, realpathSync.native(file)))
          continue;
        files.push({
          file,
          id: r.id,
          model: modelId(r.model),
          compressed: file.endsWith('.zst'),
          size: info.size,
          mtime: info.mtimeMs,
        });
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return files;
  } finally {
    db.close();
  }
}

// Keep complete lines only. A writer may be halfway through a JSON or UTF-8 sequence.
// Oversized images, command output and other irrelevant records are skipped in bounded memory.
export async function* accountingLines(stream, start = 0) {
  let chunks = [],
    length = 0,
    offset = start;
  for await (const buf of stream) {
    let pos = 0;
    while (pos < buf.length) {
      const end = buf.indexOf(10, pos);
      const stop = end < 0 ? buf.length : end;
      const part = buf.subarray(pos, stop);
      length += part.length;
      if (length <= maxLine) chunks.push(part);
      offset += part.length;
      if (end < 0) break;
      pos = end + 1;
      offset++;
      if (length <= maxLine) {
        const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
        const head = line.toString('utf8', 0, Math.min(240, line.length));
        if (
          /"type"\s*:\s*"(session_meta|turn_context|event_msg)"/.test(head) &&
          /"type"\s*:\s*"(session_meta|turn_context|task_started|token_count|model_reroute)"/.test(
            head
          )
        ) {
          try {
            yield { offset, record: JSON.parse(line.toString('utf8')) };
          } catch {
            yield { offset, invalid: true };
          }
        }
      }
      length = 0;
      chunks = [];
    }
  }
  yield { offset: offset - length, tail: length };
}

function counter(value) {
  if (!value) return;
  const input = value.input_tokens,
    output = value.output_tokens,
    read = value.cached_input_tokens ?? 0,
    write = value.cache_write_input_tokens ?? 0;
  const total = value.total_tokens ?? input + output;
  if (
    ![input, output, read, write, total].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    read + write > input ||
    total !== input + output
  )
    return;
  return [input, output, read, write, total];
}

export function consume(state, record, source, scope) {
  const p = record?.payload;
  if (!p) return;
  if (record.type === 'session_meta') {
    // Copied parent metadata occurs after the original header in forked rollouts.
    if (state.initialized) return;
    state.initialized = true;
    state.excluded = p.id !== source.id || !origins.has(p.originator);
    const parent = p.forked_from_id ?? p.source?.subagent?.thread_spawn?.parent_thread_id;
    if (validId.test(parent)) state.parent = digest(scope, parent);
    state.child = Boolean(state.parent || p.source?.subagent);
    state.created = Date.parse(p.timestamp || record.timestamp);
    return;
  }
  if (!state.initialized || state.excluded) return;
  if (record.type === 'turn_context') {
    state.model = modelId(p.model) ?? state.model;
    if (p.turn_id) state.turn = digest(p.turn_id);
    return;
  }
  if (record.type !== 'event_msg') return;
  if (p.type === 'task_started') {
    state.turn = digest(p.turn_id ?? record.timestamp);
    state.started = Number.isSafeInteger(p.started_at) ? p.started_at * 1000 : 0;
    state.copied = state.child && state.started > 0 && state.started + 2000 < state.created;
    return;
  }
  if (p.type === 'model_reroute') {
    state.model = modelId(p.to_model ?? p.toModel) ?? state.model;
    return;
  }
  if (p.type !== 'token_count' || !p.info?.total_token_usage) return;
  const now = counter(p.info.total_token_usage),
    last = counter(p.info.last_token_usage);
  const timestamp = Date.parse(record.timestamp);
  if (!now || !Number.isFinite(timestamp)) {
    state.invalid++;
    return;
  }
  const prev = state.prev;
  state.prev = now;
  if (!now[4] || now[4] === prev?.[4]) return;
  const sig = digest(now, last);
  // Forks and automatic reviews can start with a snapshot of a parent counter.
  // Advance the baseline even on discarded records. A later reset starts a new segment.
  if (state.copied || (!prev && state.child && (!last || now[4] !== last[4]))) {
    state.inherited++;
    return;
  }
  let delta = now;
  if (prev) {
    if (last?.every((v, i) => v === now[i])) state.resets++;
    else if (now.every((v, i) => v >= prev[i])) delta = now.map((v, i) => v - prev[i]);
    else if (last && last[4] <= now[4]) {
      delta = last;
      state.resets++;
    } else {
      state.invalid++;
      return;
    }
  }
  if (delta[2] + delta[3] > delta[0]) {
    state.invalid++;
    return;
  }
  return {
    sig,
    turn: state.turn ?? 'unknown',
    model: state.model ?? source.model ?? 'unknown',
    time: Math.max(timestamp, state.started || 0),
    delta,
  };
}

async function anchor(file, position) {
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(4096, position));
    const read = await handle.read(bytes, 0, bytes.length, position - bytes.length);
    if (read.bytesRead !== bytes.length) throw Error('Host source changed while reading');
    return createHash('sha256').update(bytes).digest('hex');
  } finally {
    await handle.close();
  }
}

export async function readUsage(source, scope, checkpoint) {
  let resume = false;
  if (
    checkpoint &&
    !source.compressed &&
    !checkpoint.compressed &&
    checkpoint.offset > 0 &&
    source.size >= checkpoint.offset
  ) {
    resume = checkpoint.anchor === (await anchor(source.file, checkpoint.offset));
  }
  const state = resume ? { ...checkpoint } : { offset: 0, invalid: 0, inherited: 0, resets: 0 };
  const events = [];
  if (source.size > state.offset) {
    const file = createReadStream(source.file, {
      start: state.offset,
      end: source.size - 1,
      highWaterMark: 512 * 1024,
    });
    const stream = source.compressed
      ? file.pipe(createZstdDecompress({ chunkSize: 256 * 1024 }))
      : file;
    if (stream !== file) file.once('error', (err) => stream.destroy(err));
    try {
      for await (const line of accountingLines(stream, state.offset)) {
        if (line.invalid) state.invalid++;
        if (line.record) {
          const event = consume(state, line.record, source, scope);
          if (state.excluded) break;
          if (event) events.push(event);
        }
        state.offset = line.offset;
      }
    } finally {
      file.destroy();
    }
  }
  if (!state.initialized) throw Error('Missing Codex session metadata');
  state.compressed = source.compressed;
  state.size = source.size;
  state.mtime = source.mtime;
  if (!source.compressed) state.anchor = await anchor(source.file, state.offset);
  return { state, events };
}
