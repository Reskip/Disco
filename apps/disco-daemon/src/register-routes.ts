/**
 * Authentication & Custom REST Routes Registration
 *
 * Registers authentication configuration, token refresh, custom REST
 * endpoints (prompt, stop, fork, spawn, upload, etc.), and the error handler.
 * Extracted from index.ts for maintainability.
 */

import type { DiscoConfig, ResolvedDeploymentConfig } from '@disco/core/config';
import {
  bindRepositoryToTenantUnitOfWork,
  getCurrentTenantId,
  runWithTenantDatabaseScope,
  type SessionRepository,
  TaskRepository,
  type TenantScopeAwareDatabase,
  type UsersRepository,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import { errorHandler } from '@disco/core/feathers';
import type { HookContext, Params, Schedule, TaskMetadata, User } from '@disco/core/types';
import type { SessionsServiceImpl, TasksServiceImpl } from './declarations.js';
import { registerSessionActions, registerTaskActions } from './register-actions.js';
import { registerAuthentication } from './register-authentication.js';
import { registerPromptRoutes } from './register-prompts.js';
import { registerQueueRoutes } from './register-queue.js';
import { registerSessionSettings } from './register-session-settings.js';
import { registerSystemHealth } from './register-system-health.js';
import { registerTurnRoutes } from './register-turns.js';
import { registerUploadRoutes } from './register-uploads.js';
import { registerAuthenticatedRoute as registerAuthenticatedRouteBase } from './utils/authorization.js';
import {
  createTenantDatabaseScopeAroundHook,
  deferWithTenantContext,
} from './utils/tenant-db-scope.js';

export { authorizeTaskTerminalRoute } from './register-actions.js';
export { DiscoLocalStrategy } from './register-authentication.js';
export {
  authorizeForceFailRoute,
  findMatchingUnverifiedTerminationTask,
} from './register-queue.js';
export { rejectRemovedClaudeCliRestart } from './register-turns.js';
export {
  createUploadAuthMiddleware,
  resolveExecutorUploadReadOwner,
  resolveUploadHttpRange,
} from './register-uploads.js';

/**
 * Extended Params with route ID parameter.
 */
export interface RouteParams extends Params {
  schedule?: Schedule;
  route?: {
    id?: string;
    messageId?: string;
    mcpId?: string;
    name?: string;
  };
  user?: User;
  /** Trusted internal callback request, populated by MCP tooling only. */
  _taskCompletionCallback?: NonNullable<TaskMetadata['completion_callback']>;
}

/**
 * Interface for dependencies needed by route registration.
 */
export interface RegisterRoutesContext {
  db: TenantScopeAwareDatabase;
  app: Application & { io?: import('socket.io').Server };
  config: DiscoConfig;
  jwtSecret: string;
  requireAuth: (context: HookContext) => Promise<HookContext>;
  enforcePasswordChange: (context: HookContext) => Promise<HookContext>;
  superadminOpts: { allowSuperadmin: boolean };
  DB_PATH: string;
  DAEMON_PORT: number;
  DAEMON_VERSION: string;
  /** User-facing disco-live release version advertised by protocol surfaces. */
  DISCO_VERSION: string;
  /**
   * Resolved build info (sha + builtAt). Surfaced on /health so the UI can
   * detect FE/BE drift after a deploy. The SHA is the canonical version
   * signal for the version-sync banner — see setup/build-info.ts.
   */
  DAEMON_BUILD_INFO: import('./setup/build-info.js').BuildInfo;
  /**
   * Resolved security config (CSP/CORS after defaults+extras+override merge).
   * Used by /health to surface the effective policy to admin users.
   */
  resolvedSecurity: import('@disco/core/config').ResolvedSecurity;
  realtimeRuntime?: Pick<
    import('./realtime/redis-realtime.js').RedisRealtimeRuntime,
    'health' | 'isReady'
  >;
  distributedWorkIdentity: import('@disco/core/coordination').DistributedWorkIdentity;
  deployment: ResolvedDeploymentConfig;

  // Service instances from registerServices()
  sessionsService: SessionsServiceImpl;
  usersRepository: UsersRepository;
  sessionsRepository: SessionRepository;
  sessionMCPServersService: ReturnType<
    typeof import('./services/session-mcp-servers.js').createSessionMCPServersService
  >;
  sessionEnvSelectionsService: ReturnType<
    typeof import('./services/session-env-selections.js').createSessionEnvSelectionsService
  >;
}

/** Build the required short database unit used by authenticated long-route dependencies. */
export function createRequiredTenantDatabaseRunner(db: TenantScopeAwareDatabase) {
  return <T>(work: () => Promise<T>): Promise<T> => {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for database operation');
    return runWithTenantDatabaseScope(db, tenantId, work);
  };
}

// Long handlers keep tenant identity without holding a transaction during external work.
function routeBindings({ app, db, config, jwtSecret }: RegisterRoutesContext) {
  const tasksService = app.service('tasks') as unknown as TasksServiceImpl;
  const tenantDatabaseScopeAround = createTenantDatabaseScopeAroundHook({ db, config, jwtSecret });
  const tenantIdentityAround = createTenantDatabaseScopeAroundHook({
    db,
    config,
    jwtSecret,
    transaction: false,
  });
  const inTenantDatabaseScope = <T>(hook: (context: HookContext) => T) =>
    async function scopedHook(context: HookContext): Promise<Awaited<T>> {
      return runWithTenantDatabaseScope(db, context.params.tenant?.tenant_id, async () =>
        hook(context)
      ) as Promise<Awaited<T>>;
    };
  const inCurrentTenantDatabaseScope = createRequiredTenantDatabaseRunner(db);

  /** Schedule orchestration after commit with tenant identity but no open transaction. */
  function deferInFreshTenantScope(params: RouteParams, fn: () => Promise<void>): void {
    deferWithTenantContext(params, fn);
  }

  const bindRoute =
    (scope: typeof tenantIdentityAround): typeof registerAuthenticatedRouteBase =>
    (routeApp, path, service, authConfig, routeRequireAuth, options = {}) =>
      registerAuthenticatedRouteBase(routeApp, path, service, authConfig, routeRequireAuth, {
        ...options,
        around: [scope, ...(options.around ?? [])],
      });
  // Long routes carry tenant identity without holding a route-wide database
  // transaction. Bind direct repository dependencies to short units of work;
  // hooked service calls establish their own scopes.
  const stopRouteTaskRepository = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));

  return {
    tasksService,
    tenantIdentityAround,
    inTenantDatabaseScope,
    inCurrentTenantDatabaseScope,
    deferInFreshTenantScope,
    stopRouteTaskRepository,
    registerAuthenticatedRoute: bindRoute(tenantDatabaseScopeAround),
    registerLongAuthenticatedRoute: bindRoute(tenantIdentityAround),
  };
}
export type RouteBindings = ReturnType<typeof routeBindings>;

/**
 * Register authentication configuration and custom REST routes.
 */
export async function registerRoutes(ctx: RegisterRoutesContext): Promise<void> {
  const { app, db, config, DISCO_VERSION, enforcePasswordChange } = ctx;
  const bindings = routeBindings(ctx);
  const auth = await registerAuthentication(ctx);
  registerSessionActions(ctx, bindings);
  const turns = registerTurnRoutes(ctx, bindings);
  registerPromptRoutes(ctx, bindings, turns);
  await registerUploadRoutes(ctx, auth.multiTenancy);
  registerQueueRoutes(ctx, bindings, turns);
  registerTaskActions(ctx, bindings, auth.userApiKeysRepo);
  registerSessionSettings(ctx, bindings);
  registerSystemHealth(ctx);

  // ============================================================================
  // MCP routes
  // ============================================================================

  if (config.daemon?.mcpEnabled !== false) {
    const { setupMCPRoutes } = await import('./mcp/server.js');
    const toolSearchEnabled = config.daemon?.mcpToolSearch !== false;
    setupMCPRoutes(app, db, toolSearchEnabled, config, { serverVersion: DISCO_VERSION });
    console.log(
      `✅ MCP server enabled at POST /mcp${toolSearchEnabled ? ' (tool search mode)' : ''}`
    );
  } else {
    console.log('🔒 MCP server disabled via config (daemon.mcpEnabled=false)');
  }

  // ============================================================================
  // Global app hooks + error handler
  // ============================================================================

  app.hooks({
    before: {
      all: [enforcePasswordChange],
    },
  });

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS app.use expects service path, but errorHandler is Express middleware
  (app as any).use(errorHandler());
}
