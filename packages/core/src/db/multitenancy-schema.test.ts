import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function postgresSchemaTenantTables(): string[] {
  const source = readRepoFile('packages/core/src/db/schema.postgres.ts');
  const tables = new Set<string>();
  const pgTableRegex = /pgTable\(\s*['"]([^'"]+)['"]\s*,\s*\{([\s\S]*?)\n\s*\}(?:,|\))/g;
  for (const match of source.matchAll(pgTableRegex)) {
    const [, tableName, columnsBlock] = match;
    if (columnsBlock.includes("tenant_id: text('tenant_id')")) tables.add(tableName);
  }
  return [...tables].sort();
}

const migration = [
  readRepoFile('packages/core/drizzle/postgres/0000_disco.sql'),
  readRepoFile('packages/core/drizzle/postgres/0102_dialogue_changes.sql'),
]
  .join('\n')
  .replaceAll('"', '')
  .replaceAll('public.', '')
  .replaceAll('::text', '')
  .replaceAll('ONLY ', '')
  .replaceAll('(CURRENT_TIMESTAMP -', 'CURRENT_TIMESTAMP -')
  .replaceAll('(state_hash)', 'state_hash')
  .replace(/\s+/g, ' ');

describe('Postgres multitenancy schema coverage', () => {
  it('forces tenant read and write checks on every active tenant table', () => {
    const tables = postgresSchemaTenantTables();
    expect(tables.length).toBeGreaterThan(20);
    const protectedTables = [
      ...migration.matchAll(/CREATE POLICY tenant_isolation_(\w+) ON (\w+) ([^;]*);/g),
    ];
    expect(protectedTables.map((m) => m[2]).sort()).toEqual(tables);
    for (const [, name, table, policy] of protectedTables) {
      expect(name).toBe(table);
      for (const flag of ['ENABLE', 'FORCE'])
        expect(migration).toContain(`ALTER TABLE ${table} ${flag} ROW LEVEL SECURITY`);
      expect(policy).toMatch(
        /USING .*tenant_id = .*current_setting\('disco.tenant_id', true\).*WITH CHECK .*tenant_id = .*current_setting\('disco.tenant_id', true\)/
      );
    }
    expect(readRepoFile('packages/core/src/db/schema.sqlite.ts')).not.toContain('tenant_id');
  });

  it.each([
    ['scheduler_discovery', 'scheduler_discovery', 'enabled = true'],
    [
      'scheduler_recovery_discovery',
      'scheduler_discovery',
      'is_scheduled = true',
      'scheduled_run_at IS NOT NULL',
      'scheduler_init_completed_at IS NULL',
    ],
    ['task_queue_discovery', 'task_queue_discovery', "status = 'queued'"],
    [
      'task_runtime_discovery',
      'task_runtime_discovery',
      "'dispatching'",
      "'running'",
      "'stopping'",
      "'awaiting_permission'",
      "'awaiting_input'",
    ],
    ['upload_maintenance_discovery', 'upload_maintenance', 'expires_at < CURRENT_TIMESTAMP'],
    [
      'executor_session_token_maintenance',
      'executor_token_maintenance',
      'expires_at < CURRENT_TIMESTAMP',
      'revoked_at < CURRENT_TIMESTAMP',
      '24:00:00',
    ],
    [
      'mcp_oauth_callback_select',
      'mcp_oauth_callback',
      "state_hash = current_setting('disco.oauth_state_hash'",
    ],
    [
      'mcp_oauth_callback_update',
      'mcp_oauth_callback',
      "state_hash = current_setting('disco.oauth_state_hash'",
      "status = 'pending'",
      'WITH CHECK',
    ],
    [
      'mcp_oauth_maintenance_select',
      'mcp_oauth_maintenance',
      'expires_at <= CURRENT_TIMESTAMP',
      'exchange_started_at <= CURRENT_TIMESTAMP',
      'finished_at <= CURRENT_TIMESTAMP',
    ],
    [
      'mcp_oauth_maintenance_update',
      'mcp_oauth_maintenance',
      'sealed_material IS NULL',
      'WITH CHECK',
    ],
    ['mcp_oauth_maintenance_delete', 'mcp_oauth_maintenance', 'finished_at <= CURRENT_TIMESTAMP'],
    ['github_install_state_callback_discovery', 'github_install_state_callback'],
    [
      'github_install_state_maintenance',
      'github_install_state_maintenance',
      'expires_at <= CURRENT_TIMESTAMP',
    ],
  ])('scopes and narrows %s', (name, capability, ...guards) => {
    const policy = migration.split(`CREATE POLICY ${name} ON `)[1]?.split(';')[0];
    expect(policy).toContain(`current_setting('disco.system_scope', true) = '${capability}'`);
    for (const guard of guards) expect(policy).toContain(guard);
  });

  it('enforces tenant-aware scheduler and MCP uniqueness', () => {
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX \w+ ON sessions USING btree \(tenant_id, schedule_id, scheduled_run_at\)/
    );
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX \w+ ON session_mcp_servers USING btree \(tenant_id, session_id, mcp_server_id\)/
    );
  });

  it('keeps OAuth capabilities and token material out of Redis paths', () => {
    const sources = [
      readRepoFile('packages/core/src/db/repositories/mcp-oauth-pending-flows.ts'),
      readRepoFile('apps/disco-daemon/src/services/mcp-oauth-pending-flow-authority.ts'),
      readRepoFile('apps/disco-daemon/src/oauth-cache.ts'),
    ].join('\n');

    expect(sources).not.toMatch(/from\s+['"][^'"]*redis/i);
    expect(sources).not.toMatch(/ioredis|redlock|redisClient|redis\.set/i);
  });
});
