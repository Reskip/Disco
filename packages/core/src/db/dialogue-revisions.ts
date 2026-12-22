import { createHash, type Hash } from 'node:crypto';
import { and, asc, eq, gt, inArray, type SQL, sql } from 'drizzle-orm';
import type { KnowledgeOwner } from '../types';
import type { TenantScopedDatabase } from './client';
import { select } from './database-wrapper';
import { dialogueChanges, messages, sessions } from './schema';

// Only committed identities cross the storage boundary. No transcript text or
// model data is copied, and no sequence number can skip a late transaction.
export const dialogueFields = {
  id: messages.message_id,
  session: messages.session_id,
  revision: messages.dialogue_revision,
};

type Identity = { id: string; session: string; revision: string | null };

// Callers supply a stable key order and choose the scope of invalidation
// (session for the library, calendar day or whole range for a widget).
export class DialogueVersions {
  private groups = new Map<string, Hash>();

  add(group: string, row: Identity) {
    let hash = this.groups.get(group);
    if (!hash) {
      hash = createHash('sha256');
      this.groups.set(group, hash);
    }
    hash.update(JSON.stringify([row.session, row.id, row.revision]));
  }

  finish(): Record<string, string> {
    return Object.fromEntries(Array.from(this.groups, ([key, hash]) => [key, hash.digest('hex')]));
  }
}

// Changes are transaction-local until commit. A session with only legacy
// messages is represented by its ID and a null stamp until its first mutation.
export function sessionVersions(
  db: TenantScopedDatabase,
  owner: KnowledgeOwner,
  ids: string[]
): Promise<Record<string, string | null>>;
export function sessionVersions(
  db: TenantScopedDatabase,
  owner: KnowledgeOwner,
  scope: { filter: SQL | undefined; now: number }
): Promise<Record<string, string | null> | undefined>;
export async function sessionVersions(
  db: TenantScopedDatabase,
  owner: KnowledgeOwner,
  selection: string[] | { filter: SQL | undefined; now: number }
): Promise<Record<string, string | null> | undefined> {
  const ids = Array.isArray(selection) ? selection : undefined;
  const scope = Array.isArray(selection) ? undefined : selection;
  if (ids && !ids.length) return {};
  const bySession = and(
    eq(messages.session_id, sessions.session_id),
    'tenant_id' in messages ? eq(messages.tenant_id, owner.tenantId) : undefined
  );
  // Future-dated imports can become eligible just by waiting. Use two
  // independent index probes, even if the other timestamp is in the past.
  const future =
    scope &&
    [messages.timestamp, messages.created_at].map(
      (column) =>
        sql`exists(select 1 from ${messages} where ${and(bySession, gt(column, new Date(scope.now)))})`
    );
  const rows = await select(db, {
    id: sessions.session_id,
    revision: dialogueChanges.revision,
    ...(future ? { future: sql`${future[0]} or ${future[1]}` } : {}),
  })
    .from(sessions)
    .leftJoin(
      dialogueChanges,
      and(
        eq(dialogueChanges.session_id, sessions.session_id),
        'tenant_id' in dialogueChanges ? eq(dialogueChanges.tenant_id, owner.tenantId) : undefined
      )
    )
    .where(
      and(
        eq(sessions.created_by, owner.userId),
        'tenant_id' in sessions ? eq(sessions.tenant_id, owner.tenantId) : undefined,
        ids ? inArray(sessions.session_id, ids) : undefined,
        scope?.filter
      )
    )
    .orderBy(asc(sessions.session_id))
    .all();
  if (rows.some((r: { future?: boolean }) => r.future)) return;
  return Object.fromEntries(
    rows.map((r: { id: string; revision: string | null }) => [r.id, r.revision])
  );
}
