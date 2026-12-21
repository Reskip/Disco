import { DatabaseSync } from 'node:sqlite';
import { digest, readCatalog, readUsage } from './host-codex-events.mjs';

export const AUTO_REVIEW_MODEL = 'codex-auto-review';

// This local cache contains only hashed identifiers, model names, times and counts.
// A dirty block is acknowledged only after PostgreSQL commits its absolute total.
export class UsageIndex {
  constructor(path, owner) {
    this.scope = digest(owner.tenantId, owner.userId, owner.accountHash);
    this.owner = owner;
    this.db = new DatabaseSync(path, { timeout: 2500 });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cursors (thread TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS counts (
        thread TEXT NOT NULL, sig TEXT NOT NULL, turn TEXT NOT NULL,
        block TEXT NOT NULL, model TEXT NOT NULL, ts INTEGER NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL, written INTEGER NOT NULL,
        PRIMARY KEY(thread,sig,turn)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS counts_block ON counts(block,ts);
      CREATE TABLE IF NOT EXISTS pending (block TEXT PRIMARY KEY);
    `);
    this.getCursor = this.db.prepare('SELECT state FROM cursors WHERE thread=?');
    this.putCursor = this.db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)');
    this.inParent = this.db.prepare('SELECT 1 FROM counts WHERE thread=? AND sig=? LIMIT 1');
    this.putEvent = this.db.prepare('INSERT OR IGNORE INTO counts VALUES (?,?,?,?,?,?,?,?,?,?)');
    this.dirty = this.db.prepare('INSERT OR IGNORE INTO pending VALUES (?)');
    this.clean = this.db.prepare('DELETE FROM pending WHERE block=?');
    this.entries = this.db.prepare('SELECT * FROM counts WHERE block=? ORDER BY ts,sig,turn');
  }

  close() {
    this.db.close();
  }

  async update(home) {
    const files = readCatalog(home, this.owner.accountHash);
    const report = { files: files.length, scanned: 0, added: 0, errors: 0 };
    for (const f of files) {
      try {
        const thread = digest(this.scope, f.id);
        const old = JSON.parse(this.getCursor.get(thread)?.state ?? 'null');
        if (old?.size === f.size && old.mtime === f.mtime && old.compressed === f.compressed)
          continue;
        const { state, events } = await readUsage(f, this.scope, old);
        report.scanned++;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const e of events) {
            // readUsage already advanced the cumulative baseline. Skipping earlier
            // would attribute review tokens to the next ordinary model.
            if (e.model.toLowerCase() === AUTO_REVIEW_MODEL) continue;
            // Some legacy forks replay a prefix under newly generated timestamps.
            if (state.parent && this.inParent.get(state.parent, e.sig)) {
              state.inherited++;
              continue;
            }
            // Limit a block to a single turn, model and UTC hour so local midnight
            // (UTC+8) and UTC heatmap boundaries are both respected.
            const block = digest(thread, e.turn, e.model, Math.floor(e.time / 3600000));
            const [input, output, cached, written] = e.delta;
            const result = this.putEvent.run(
              thread,
              e.sig,
              e.turn,
              block,
              e.model,
              e.time,
              input,
              output,
              cached,
              written
            );
            if (result.changes) {
              this.dirty.run(block);
              report.added++;
            }
          }
          this.putCursor.run(thread, JSON.stringify(state));
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
      } catch (err) {
        report.errors++;
        console.warn(
          '[host-usage] Source will retry',
          digest(f.id).slice(0, 8),
          err.code ?? err.name
        );
      }
    }
    return report;
  }

  summary() {
    return {
      ...this.db
        .prepare(
          'SELECT count(*) as events,count(distinct thread) as threads,count(distinct block) as blocks,coalesce(sum(input+output),0) as total,min(ts) as first,max(ts) as latest FROM counts WHERE lower(model) <> ?'
        )
        .get(AUTO_REVIEW_MODEL),
      ...this.db
        .prepare(
          `SELECT sum(json_extract(state,'$.inherited')) as inherited,sum(json_extract(state,'$.invalid')) as invalid,sum(json_extract(state,'$.resets')) as resets,sum(json_extract(state,'$.excluded')) as excluded FROM cursors`
        )
        .get(),
      pending: this.db.prepare('SELECT count(*) n FROM pending').get().n,
    };
  }

  queueAll() {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO pending SELECT DISTINCT block FROM counts WHERE lower(model) <> ?'
      )
      .run(AUTO_REVIEW_MODEL);
  }

  batch(limit = 100) {
    return this.db
      .prepare('SELECT block FROM pending LIMIT ?')
      .all(limit)
      .map(({ block }) => {
        const rows = this.entries.all(block);
        const first = rows[0];
        const totals = {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 0,
        };
        const samples = [];
        for (const row of rows) {
          totals.inputTokens += row.input;
          totals.outputTokens += row.output;
          totals.cacheReadTokens += row.cached;
          totals.cacheCreationTokens += row.written;
          totals.totalTokens += row.input + row.output;
          samples.push({ observedAt: new Date(row.ts).toISOString(), ...totals });
        }
        return { block, session: first.thread, model: first.model, ...totals, samples };
      });
  }

  acknowledge(batch) {
    this.db.exec('BEGIN');
    try {
      for (const row of batch) this.clean.run(row.block);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
