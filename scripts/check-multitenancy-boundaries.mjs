#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

// Scan each source tree once per check run. The checks below share the same snapshot.
const roots = new Map();
function filesUnder(prefix) {
  if (!roots.has(prefix)) {
    const files = walk(join(ROOT, prefix)).map((file) => [
      file.slice(ROOT.length + 1).replace(/\\/g, '/'),
      readFileSync(file, 'utf8'),
    ]);
    roots.set(prefix, files);
  }
  return roots.get(prefix);
}

// A regex over arbitrary lines can absorb the following response, or stop at
// a nested call in the credential expression. Count arguments on the call itself.
function missingAuthParams(source) {
  if (!source.includes('authService') && !source.includes('authentication')) return 0;
  let count = 0;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.arguments.length < 2 &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'create'
    ) {
      const target = node.expression.expression;
      if (
        (ts.isIdentifier(target) && target.text === 'authService') ||
        (ts.isCallExpression(target) &&
          ts.isPropertyAccessExpression(target.expression) &&
          target.expression.name.text === 'service' &&
          target.arguments.length === 1 &&
          ts.isStringLiteralLike(target.arguments[0]) &&
          target.arguments[0].text === 'authentication')
      ) {
        count++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest));
  return count;
}

const checks = [
  {
    name: 'raw realtime/socket primitives',
    roots: ['apps/disco-daemon/src'],
    patterns: [
      /\bapp\.io\.(?:emit|to)\s*\(/g,
      /\bio\.(?:emit|to)\s*\(/g,
      /\bsocket\.broadcast(?:\.to)?\.emit\s*\(/g,
      /\bapp\.channel\s*\(/g,
      /\bapp\.publish\s*\(/g,
      /\.service\([^\n]+\)\.emit\s*\(/g,
      /\bsocket\.join\s*\(/g,
      /\bsocket\.leave\s*\(/g,
    ],
    // Baseline of existing call sites. New occurrences should go through the
    // tenant-aware realtime facade instead of adding more raw emits/rooms.
    baseline: {
      // Only scoped OAuth room sends remain. Each matches both io.to and app.io.to.
      'apps/disco-daemon/src/mcp-oauth-flows.ts': 2,
      'apps/disco-daemon/src/register-mcp-services.ts': 2,
      'apps/disco-daemon/src/startup.ts': 1,
      // Facade tests inspect the tenant-aware channels directly to prove that
      // publish/leave operations do not materialize or leak session rooms.
      'apps/disco-daemon/src/utils/realtime-publish.test.ts': 3,
      // The tenant-aware realtime facade: tenant/session channel join, the
      // publish handler, session-stream and tenant+task executor-control joins,
      // the existence-gated room lookup (existingChannel — used by publish +
      // leave paths so they never materialize a room), and both leave-all
      // helpers live here on purpose. Executor control rooms are explicitly
      // tenant-namespaced and can only be joined from a verified scoped JWT.
      // Includes the centralized tenant-channel eviction helper used on
      // logout/live authentication replacement.
      'apps/disco-daemon/src/utils/realtime-publish.ts': 10,
      // Raw Socket.IO presence/user/terminal rooms are deliberately centralized
      // here. Every join/leave/broadcast is tenant-namespaced, including logout
      // cleanup, and cross-tenant negative tests cover same user/board IDs. The
      // terminal service additionally receives a server-only connection
      // capability that joins its authenticated requesting socket to a room
      // derived from trusted tenant/user/terminal identity before executor
      // startup, then removes that room if authentication changes while the
      // join is pending. Same-room operations are serialized so stale/failed
      // cleanup cannot evict another valid subscription; clients cannot supply
      // that room or capability.
      'apps/disco-daemon/src/setup/socketio.ts': 10,
    },
  },

  {
    name: 'raw CRUD service emits',
    roots: ['apps/disco-daemon/src'],
    excludeTests: true,
    patterns: [
      /\.service\([^\n]+\)(?:\.|\?\.)emit(?:\?\.)?\s*\(\s*['"](?:created|patched|updated|removed)['"]/g,
      /\bthis\.emit\?\.\(\s*['"](?:created|patched|updated|removed)['"]/gs,
    ],
    // Manual CRUD events must use emitServiceEvent() so realtime publishing
    // receives the service path, original params, and tenant-aware context.
    // Service-local CRUD emits predate emitServiceEvent(). Keep them explicit
    // so new call sites cannot silently expand this legacy surface.
    baseline: {},
  },

  {
    name: 'unscoped MCP database access',
    roots: ['apps/disco-daemon/src/mcp/tools'],
    excludeTests: true,
    patterns: [/\bctx\.db\b/g],
    // MCP handlers carry tenant identity only. Database work must go through
    // runWithMcpTenantDatabaseScope(), which opens a short RLS transaction and
    // supplies the guarded DB proxy to the callback.
    baseline: {},
  },

  {
    name: 'parameterless authentication service calls',
    roots: ['apps/disco-daemon/src'],
    excludeTests: true,
    count: missingAuthParams,
    // Custom HTTP middleware must pass a mutable params object so verified
    // tenant context is available to authentication hooks and user loading.
    baseline: {},
  },
  {
    name: 'raw tenant database scope imports',
    roots: ['apps/disco-daemon/src'],
    excludeTests: true,
    patterns: [/import\s*{[^}]*\btenantDatabaseScope\b[^}]*}\s*from\s*['"]@disco\/core\/db['"]/gs],
    baseline: {},
  },
  {
    name: 'raw tenant database scope exits',
    roots: ['packages/core/src', 'apps/disco-daemon/src'],
    patterns: [/\btenantDatabaseScope\.exit\s*\(/g],
    baseline: {
      'packages/core/src/db/tenant-context.ts': 1,
    },
  },
  {
    name: 'bare daemon setImmediate scheduling',
    roots: ['apps/disco-daemon/src'],
    patterns: [/\bsetImmediate\s*\(/g],
    baseline: {
      // Test-only async flush helpers / event loop flushes.
      'apps/disco-daemon/src/utils/tenant-db-scope.test.ts': 1,
      // The read-only Codex SQLite snapshot test yields until its private temp
      // export starts, then appends through a separate WAL writer to verify a
      // consistent snapshot. It schedules no daemon, tenant DB, or realtime work.
      'apps/disco-daemon/src/knowledge/sources-sqlite.test.ts': 1,
      // The two tenant-aware deferral helpers deliberately leave the current
      // ALS store before scheduling and then re-enter identity or DB scope.
      'apps/disco-daemon/src/utils/tenant-db-scope.ts': 2,
    },
  },
  {
    name: 'raw daemon Database/RawDatabase imports',
    roots: ['apps/disco-daemon/src'],
    excludeTests: true,
    patterns: [
      /import\s+(?:type\s+)?{[^}]*(?:\bDatabase\b|\bRawDatabase\b)[^}]*}\s*from\s*['"]@disco\/core\/db(?:\/client)?['"]/gs,
      /import\s+(?:type\s+)?\*\s+as\s+\w+\s+from\s*['"]@disco\/core\/db(?:\/client)?['"]/gs,
    ],
    baseline: {
      // Health probes take a Database handle to run a tenant-agnostic
      // connectivity check (SELECT 1) / migration count. This is explicit
      // global work: the probe enters an explicit system scope via
      // runWithSystemDatabaseScope (not a raw tenant-scope bypass), which is
      // the supported no-tenant path for guarded proxies.
      'apps/disco-daemon/src/health/db-probe.ts': 1,
      'apps/disco-daemon/src/health/routes.ts': 1,
      // Deployment-local maintenance accepts the raw runtime handle from the
      // CLI, uses system scope only for tenant-ID discovery, and re-enters
      // ordinary tenant scope before reading or deleting upload rows.
      'apps/disco-daemon/src/uploads-maintenance.ts': 1,
      // Widget renderer accepts both tenant-aware and repository-compatible database shapes.
      'apps/disco-daemon/src/widgets/env-vars/index.ts': 1,
    },
  },
  {
    name: 'raw Drizzle transactions',
    roots: ['packages/core/src', 'apps/disco-daemon/src'],
    patterns: [/\.transaction\s*\(/g],
    // Repositories share runDatabaseTransaction. Only tenant-scope setup uses native transactions.
    baseline: {
      // Tenant scopes use one transaction for disco.tenant_id. Narrow system
      // capabilities use a second transaction path so their RLS GUC is local
      // to one pooled connection checkout and cannot leak after discovery.
      'packages/core/src/db/tenant-scope.ts': 2,
    },
  },
];

function countMatches(text, patterns) {
  let total = 0;
  for (const pattern of patterns) total += [...text.matchAll(pattern)].length;
  return total;
}

let failed = false;
for (const check of checks) {
  const observed = new Map();
  for (const root of check.roots) {
    for (const [file, source] of filesUnder(root)) {
      if (check.excludeTests && file.endsWith('.test.ts')) continue;
      const count = check.count ? check.count(source) : countMatches(source, check.patterns);
      if (count > 0) observed.set(file, count);
    }
  }

  for (const [file, count] of observed) {
    const allowed = check.baseline[file] ?? 0;
    if (count > allowed) {
      failed = true;
      console.error(
        `[multitenancy-boundaries] ${check.name}: ${file} has ${count} occurrence(s), baseline allows ${allowed}`
      );
    }
  }
  for (const [file, allowed] of Object.entries(check.baseline)) {
    const count = observed.get(file) ?? 0;
    if (count < allowed) {
      console.log(
        `[multitenancy-boundaries] ${check.name}: ${file} improved (${count}/${allowed}); please lower the baseline.`
      );
    }
  }
}

if (failed) {
  console.error(
    '\nUse tenant-aware store/realtime abstractions or explicitly update the baseline with a justification.'
  );
  process.exit(1);
}

console.log('[multitenancy-boundaries] ok');
