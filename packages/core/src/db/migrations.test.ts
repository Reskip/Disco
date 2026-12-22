import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { describe, expect, it } from 'vitest';
import type { Database } from './client';
import { checkMigrationStatus, runMigrations } from './migrate';

describe('Disco schema baseline', () => {
  it.each(['sqlite', 'postgres'])(
    'keeps the deployed ledger watermark and ordered %s migrations',
    (dialect) => {
      const dir = path.resolve(__dirname, '../../drizzle', dialect);
      const entries = JSON.parse(fs.readFileSync(path.join(dir, 'meta/_journal.json'), 'utf8'))
        .entries as { tag: string; when: number; idx: number }[];
      expect(entries[0]).toMatchObject({ tag: '0000_disco', when: 1788739200000 });
      for (const [i, e] of entries.entries()) {
        expect(e.idx).toBe(i);
        if (i) expect(e.when).toBeGreaterThan(entries[i - 1].when);
        expect(fs.existsSync(path.join(dir, `${e.tag}.sql`))).toBe(true);
      }
      const sql = fs
        .readFileSync(path.join(dir, '0000_disco.sql'), 'utf8')
        .replace(/["`]/g, '')
        .replaceAll('public.', '');
      expect(sql).not.toMatch(
        /CREATE TABLE (?:boards|branches|repos|gateway_channels|serialized_sessions|kb_documents|kb_namespaces)\b/i
      );
      expect(sql).not.toMatch(/CREATE EXTENSION.*vector/);
      for (const [name, field] of [
        ['executor_session_token_authorities', 'token_fingerprint'],
        ['mcp_oauth_pending_flows', 'state_hash'],
        ['github_install_states', 'state_hash'],
        ['task_usage_ledger', 'user_id'],
      ]) {
        const table = sql.split(`CREATE TABLE ${name} (`)[1]?.split(';')[0];
        expect(table).toContain(field);
        expect(table).not.toMatch(
          /\b(?:raw_token|token|raw_state|access_token|authorization_code|refresh_token)\b/
        );
      }
    }
  );

  it('installs once and rejects unsupported upgrades without touching application data', async () => {
    const client = createClient({ url: ':memory:' });
    const db = drizzle(client) as unknown as Database;
    try {
      await runMigrations(db);
      await runMigrations(db);
      expect((await checkMigrationStatus(db)).pending).toEqual([]);
      expect((await client.execute('PRAGMA foreign_key_check')).rows).toEqual([]);
      const schema = async () =>
        (await client.execute('SELECT name,sql FROM sqlite_master ORDER BY name')).rows;
      const before = await schema();
      for (const when of [1, 4102444800000]) {
        await client.execute({ sql: 'UPDATE __drizzle_migrations SET created_at=?', args: [when] });
        await expect(runMigrations(db, { allowOfflineCutover: true })).rejects.toThrow();
        expect(await schema()).toEqual(before);
      }
    } finally {
      client.close();
    }
  });
});
