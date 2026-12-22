import { join, resolve } from 'node:path';
import { resolveDiscoUserWorkspaceDirectory } from '@disco/core';
import {
  type DiscoConfig,
  getUserWorkspacesRoot,
  resolveMultiTenancyConfig,
} from '@disco/core/config';
import {
  and,
  eq,
  inArray,
  runWithTenantDatabaseScope,
  select,
  sessions,
  sql,
  type TenantScopeAwareDatabase,
  tasks,
  users,
} from '@disco/core/db';
import {
  NONTERMINAL_TASK_STATUSES,
  resolveIntermediateRetentionDays,
  type UserID,
  type UserPreferences,
} from '@disco/core/types';
import { cleanupWorkspaceCaches } from '../host/local/workspace-cache-cleanup.js';

/** Local single-daemon maintenance; never starts a cross-tenant filesystem sweep. */
export class WorkspaceStorageMaintenance {
  constructor(
    private readonly db: TenantScopeAwareDatabase,
    private readonly config: DiscoConfig
  ) {}

  async runOnce(dryRun = false, shouldContinue: () => boolean = () => true): Promise<void> {
    const tenancy = resolveMultiTenancyConfig(this.config);
    // Auth-resolved or remotely mounted execution requires host-owned scoped
    // maintenance. This worker only knows its standalone local account tree.
    if (tenancy.mode !== 'static' || this.config.execution?.executor_command_template) return;
    const tenantId = tenancy.static_tenant_id;
    const owners = (await runWithTenantDatabaseScope(this.db, tenantId, (db) =>
      select(db, { id: users.user_id, data: users.data }).from(users).all()
    )) as Array<{ id: UserID; data: { preferences?: UserPreferences } }>;
    const worktreesRoot = resolve(getUserWorkspacesRoot(tenantId));
    for (const owner of owners) {
      if (!shouldContinue()) break;
      const retentionDays = resolveIntermediateRetentionDays(
        owner.data?.preferences as UserPreferences | undefined
      );
      if (retentionDays === 0) continue;
      const userRoot = resolveDiscoUserWorkspaceDirectory(worktreesRoot, owner.id);
      // Enforce exactly one known account below the configured storage root.
      if (resolve(join(userRoot, '..')) !== worktreesRoot) continue;
      const isIdle = async () => {
        if (!shouldContinue()) return false;
        const active = (await runWithTenantDatabaseScope(this.db, tenantId, (db) =>
          select(db, { id: tasks.task_id })
            .from(tasks)
            .where(
              and(
                inArray(tasks.status, [...NONTERMINAL_TASK_STATUSES]),
                sql`exists (select 1 from ${sessions} where ${sessions.session_id} = ${tasks.session_id} and ${eq(sessions.created_by, owner.id)})`
              )
            )
            .limit(1)
            .all()
        )) as Array<{ id: string }>;
        return active.length === 0;
      };
      if (!(await isIdle())) continue;
      const result = await cleanupWorkspaceCaches({ userRoot, retentionDays, isIdle, dryRun });
      if (result.eligible > 0 || result.truncated) {
        console.log('[storage] Temporary-file cleanup', { userId: owner.id, dryRun, ...result });
      }
    }
  }
}
