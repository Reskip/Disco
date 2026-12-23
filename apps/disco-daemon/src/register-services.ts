import {
  type DiscoConfig,
  isDeploymentAgenticToolAvailable,
  MESSAGE_PAGINATION,
  type ResolvedDeploymentConfig,
  resolveDeploymentAgenticToolPolicy,
  resolveMultiTenancyConfig,
} from '@disco/core/config';
import {
  and,
  eq,
  inArray,
  mcpServers,
  SessionRepository,
  select,
  sessionMcpServers,
  sessions,
  shortId,
  type TenantScopeAwareDatabase,
  UsersRepository,
  visibleSessionReferenceAccessExists,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import { Forbidden } from '@disco/core/feathers';
import type { AuthenticatedParams, HookContext, Params, UUID } from '@disco/core/types';
import { ROLES } from '@disco/core/types';
import type express from 'express';
import type { MessagesServiceImpl, SessionsServiceImpl } from './declarations.js';
import { isConstrainedHa } from './ha-support.js';
import { getRuntimeCapabilityCatalog } from './mcp/server.js';
import { registerMCPServices } from './register-mcp-services.js';
import { createAgentCapabilitiesService } from './services/agent-capabilities.js';
import { registerAgentLearning } from './services/agent-learning.js';
import { createAgenticToolPresetsService } from './services/agentic-tool-presets.js';
import { AGENTS_SERVICE_TRANSPORT_METHODS, createAgentsService } from './services/agents.js';
import { backgroundModelsService, configureModelRoutes } from './services/background-models.js';
import { backgroundSchedules } from './services/background-schedules.js';
import { createCheckAuthService } from './services/check-auth.js';
import { createCodexAuthImportService } from './services/codex-auth-import.js';
import { createCodexAuthLogoutService } from './services/codex-auth-logout.js';
import { usesServerSharedCodexAuth } from './services/codex-auth-shared.js';
import { createCodexDeviceAuthService } from './services/codex-device-auth.js';
import { createCodexModelsService } from './services/codex-models.js';
import { CodexQuotaService } from './services/codex-quota.js';
import { createCodexSkillsService } from './services/codex-skills.js';
import { createConfigService } from './services/config.js';
import { ExecutorTranscriptsService } from './services/executor-transcripts.js';
import { createFilesService } from './services/files.js';
import { createLeaderboardService } from './services/leaderboard.js';
import { createMessagesService, MESSAGES_SERVICE_TRANSPORT_METHODS } from './services/messages.js';
import { createRuntimeCapabilitiesService } from './services/runtime-capabilities.js';
import {
  createSchedulesService,
  SCHEDULES_SERVICE_TRANSPORT_METHODS,
} from './services/schedules.js';
import { createSessionEnvSelectionsService } from './services/session-env-selections.js';
import { createSessionMCPServersService } from './services/session-mcp-servers.js';
import { createSessionSearchService } from './services/session-search.js';
import { createSessionStreamsService } from './services/session-streams.js';
import { createSessionsService } from './services/sessions.js';
import { createTasksService, TASKS_SERVICE_TRANSPORT_METHODS } from './services/tasks.js';
import { MESSAGE_STREAM_EVENTS, TASKS_SERVICE_CUSTOM_EVENTS } from './services/tasks-events.js';
import { createTemplatesService } from './services/templates.js';
import { createTenantAgenticToolSettingsService } from './services/tenant-agentic-tools.js';
import { createUsersService, USERS_SERVICE_TRANSPORT_METHODS } from './services/users.js';

import { createExecuteHandler } from './task-execution.js';
import { isSessionMcpServerLinkVisibleToCaller } from './utils/mcp-server-authorization.js';

/**
 * Interface for dependencies needed by service registration.
 */
export interface RegisterServicesContext {
  db: TenantScopeAwareDatabase;
  app: Application & { io?: import('socket.io').Server };
  config: DiscoConfig;
  jwtSecret: string;
  daemonUrl: string;
  /** True when the daemon is serving the bundled UI itself at /ui (installed disco-live). */
  bundledUiAvailable: boolean;
  DAEMON_PORT: number;
  UI_PORT: number;
  allowSuperadmin: boolean;
  requireAuth: (context: HookContext) => Promise<HookContext>;
  deployment: ResolvedDeploymentConfig;
}

/**
 * References to registered services (returned for use by hooks and routes).
 */
export interface RegisteredServices {
  sessionsService: SessionsServiceImpl;
  messagesService: MessagesServiceImpl;
  usersRepository: import('@disco/core/db').UsersRepository;
  sessionsRepository: import('@disco/core/db').SessionRepository;
  sessionMCPServersService: ReturnType<typeof createSessionMCPServersService>;
  sessionEnvSelectionsService: ReturnType<typeof createSessionEnvSelectionsService>;
  configService: ReturnType<typeof createConfigService>;
}

/**
 * Register all FeathersJS services on the app.
 */
export async function registerServices(ctx: RegisterServicesContext): Promise<RegisteredServices> {
  const { db, app, config, allowSuperadmin } = ctx;
  const deploymentAgenticToolPolicy = resolveDeploymentAgenticToolPolicy(config);

  // Initialize session token service
  const { SessionTokenService } = await import('./services/session-token-service.js');
  const sessionTokenService = new SessionTokenService(
    {
      expiration_ms: config.execution?.session_token_expiration_ms ?? 24 * 60 * 60 * 1000,
      max_uses: config.execution?.session_token_max_uses ?? -1,
    },
    { db }
  );

  const appRecord = app as unknown as Record<string, unknown>;
  appRecord.sessionTokenService = sessionTokenService;

  const transcripts = new ExecutorTranscriptsService(sessionTokenService, () =>
    app.service('messages')
  );
  const jobs = backgroundSchedules(app);
  registerAgentLearning(app, db, config);
  jobs.register('session-tokens', '过期会话授权清理', 3_600_000, async () => {
    await sessionTokenService.cleanupExpiredTokens();
  });
  jobs.register(
    'transcripts',
    '会话传输暂存清理',
    3_600_000,
    () => transcripts.cleanupExpired(),
    0
  );
  app.use('/executor-transcripts', transcripts, { methods: ['create'] });
  app.service('/executor-transcripts').hooks({ before: { all: [ctx.requireAuth] } });
  app.service('/executor-transcripts').publish(() => []);

  // Initialize MCP token module.
  const { initMcpTokens } = await import('./mcp/tokens.js');
  initMcpTokens({
    db,
    multiTenancy: resolveMultiTenancyConfig(config),
    expirationMs: config.execution?.mcp_token_expiration_ms,
  });

  // ============================================================================
  // Core services: sessions, tasks, messages
  // ============================================================================

  const sessionsService = createSessionsService(db, app, (tool) =>
    isDeploymentAgenticToolAvailable(tool, deploymentAgenticToolPolicy)
  ) as unknown as SessionsServiceImpl;
  app.use('/sessions', sessionsService, {
    events: ['permission:request', 'permission:timeout'],
  });

  // Wire up the execute handler for spawning executor processes
  sessionsService.setExecuteHandler(
    createExecuteHandler(ctx, sessionsService, sessionTokenService)
  );

  // Realtime control-plane: browsers subscribe (create) / unsubscribe (remove)
  // to a session's per-connection streaming channel so per-chunk streaming
  // events reach only the tabs actively viewing that session. Access is gated
  // by the session read inside the service. The create/remove events are
  // control-plane only and must never broadcast, so publish to no connections.
  app.use('/session-streams', createSessionStreamsService(app), {
    methods: ['create', 'remove'],
  });
  app.service('/session-streams').hooks({
    before: { all: [ctx.requireAuth] },
  });
  app.service('/session-streams').publish(() => []);

  app.use('/tasks', createTasksService(db, app), {
    methods: [...TASKS_SERVICE_TRANSPORT_METHODS],
    // Custom events not in this list are dropped at the FeathersJS transport
    // boundary — they fire on the local EventEmitter but never reach socket
    // clients. Keep the event inventory in sync with the task publishers.
    //   - 'queued': prompt route auto-queues a task (session not idle / queue
    //      not empty) — UI's queue drawer subscribes to this.
    //   - 'failed': prompt route reports executor-spawn failures so clients
    //      surface the error instead of seeing an idle session with a ghost
    //      task.
    //   - 'tool:start' / 'tool:complete' / 'thinking:chunk': forwarded from
    //      the executor for live tool/thinking visualization.
    events: [...TASKS_SERVICE_CUSTOM_EVENTS],
  });
  app.use('/leaderboard', createLeaderboardService(db));
  app.use('/codex-quota', new CodexQuotaService(config), { methods: ['find'] });
  app.service('/codex-quota').hooks({ before: { all: [ctx.requireAuth] } });
  app.use('/session-search', createSessionSearchService(db), { methods: ['find'] });
  app.use('/runtime-capabilities', createRuntimeCapabilitiesService(getRuntimeCapabilityCatalog), {
    methods: ['find'],
  });
  app.service('/runtime-capabilities').hooks({ before: { all: [ctx.requireAuth] } });
  const messagesService = createMessagesService(db) as unknown as MessagesServiceImpl;
  const messageOpenApiProperties = {
    message_id: { type: 'string', format: 'uuid' },
    session_id: { type: 'string', format: 'uuid' },
    task_id: { type: 'string', format: 'uuid' },
    type: {
      type: 'string',
      enum: [
        'user',
        'assistant',
        'system',
        'file-history-snapshot',
        'permission_request',
        'input_request',
        'daemon_restart',
        'daemon_crash',
        'widget_request',
      ],
    },
    role: { type: 'string', enum: ['user', 'assistant', 'system'] },
    index: { type: 'integer', minimum: 0 },
    timestamp: { type: 'string', format: 'date-time' },
    content_preview: { type: 'string' },
    content: {
      oneOf: [{ type: 'string' }, { type: 'array', items: {} }, { type: 'object' }],
    },
    tool_uses: { type: 'array', items: { type: 'object' } },
    parent_tool_use_id: { type: 'string', nullable: true },
    metadata: { type: 'object', additionalProperties: true },
  };

  app.use('/messages', messagesService, {
    methods: [...MESSAGES_SERVICE_TRANSPORT_METHODS],
    events: ['queued', ...MESSAGE_STREAM_EVENTS, 'permission_resolved'],
    docs: {
      description: 'Conversation messages within AI agent sessions',
      refs: { createRequest: 'messagesCreate', createResponse: 'messages' },
      definitions: {
        messages: {
          type: 'object',
          properties: messageOpenApiProperties,
        },
        messagesCreate: {
          type: 'object',
          required: [
            'session_id',
            'type',
            'role',
            'index',
            'timestamp',
            'content_preview',
            'content',
          ],
          additionalProperties: false,
          properties: messageOpenApiProperties,
        },
        messagesList: {
          type: 'object',
          required: ['total', 'limit', 'skip', 'data'],
          properties: {
            total: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 0, maximum: MESSAGE_PAGINATION.MAX_LIMIT },
            skip: { type: 'integer', minimum: 0 },
            data: {
              type: 'array',
              items: { $ref: '#/components/schemas/messages' },
            },
          },
        },
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: feathers-swagger docs option not typed in FeathersJS
  } as any);
  // First-class schedules. RBAC hooks wired in register-hooks.ts.
  // See docs/internal/schedules-first-class-design-2026-05-24.md `4.4.
  app.use('/schedules', createSchedulesService(db), {
    methods: [...SCHEDULES_SERVICE_TRANSPORT_METHODS],
  });

  // ============================================================================
  // MCP Servers (conditionally registered)
  // ============================================================================

  let oauthCallbackHandler: ((req: express.Request, res: express.Response) => void) | null = null;

  // The OAuth callback middleware is registered in boot.ts; here we set the handler
  {
    const mcpResult = registerMCPServices(ctx);
    oauthCallbackHandler = isConstrainedHa(ctx.deployment)
      ? (_req, res) => {
          res.status(503).json({
            code: 'HA_FEATURE_UNSUPPORTED',
            feature: 'mcpOAuth',
            message:
              'MCP OAuth callbacks are unavailable in HA support profile constrained-active-active',
          });
        }
      : mcpResult.oauthCallbackHandler;
  }

  // ============================================================================
  // Config, context, file, files, terminals
  // ============================================================================

  const configService = createConfigService(db, config);
  configService.app = app;
  app.use(
    '/agentic-tool-settings',
    createTenantAgenticToolSettingsService(db, deploymentAgenticToolPolicy)
  );
  app.service('/agentic-tool-settings').hooks({ before: { all: [ctx.requireAuth] } });
  app.use('/agentic-tool-presets', createAgenticToolPresetsService(db));
  app.service('/agentic-tool-presets').hooks({ before: { all: [ctx.requireAuth] } });
  app.use('/agents', createAgentsService(db), {
    methods: [...AGENTS_SERVICE_TRANSPORT_METHODS],
  });
  app.service('/agents').hooks({ before: { all: [ctx.requireAuth] } });
  app.use('/codex-skills', createCodexSkillsService(db), {
    methods: ['find', 'get', 'create', 'patch'],
  });
  app.service('/codex-skills').hooks({ before: { all: [ctx.requireAuth] } });
  app.service('/codex-skills').publish(() => []);
  app.use('/agent-capabilities', createAgentCapabilitiesService(db), {
    methods: ['find', 'get', 'create', 'patch', 'remove'],
  });
  app.service('/agent-capabilities').hooks({ before: { all: [ctx.requireAuth] } });
  app.service('/agent-capabilities').publish(() => []);

  app.use('/config/resolve-api-key', {
    // biome-ignore lint/suspicious/noExplicitAny: taskId is branded UUID at runtime
    async create(data: any, params?: Params) {
      return await configService.resolveApiKey(data, params);
    },
  });
  app.service('/config/resolve-api-key').hooks({
    before: {
      create: [ctx.requireAuth],
    },
  });

  const requireSharedCodexSuperadmin = (context: HookContext): HookContext => {
    const user = (context.params as AuthenticatedParams).user;
    if (user?.role !== ROLES.SUPERADMIN || user._isServiceAccount) {
      throw new Forbidden('只有超级管理员可以管理共享 Codex 连接');
    }
    return context;
  };
  app.use('/check-auth', createCheckAuthService(db, config));
  app.service('/check-auth').hooks({
    before: {
      create: [
        ctx.requireAuth,
        (context: HookContext) => {
          const data = context.data as { tool?: string; validateNative?: boolean } | undefined;
          return data?.tool === 'codex' && data.validateNative
            ? requireSharedCodexSuperadmin(context)
            : context;
        },
      ],
    },
  });

  // Imports a pasted Codex CLI auth.json into the server-wide credential home.
  // Only superadmins may replace this shared login; token material never leaves the
  // daemon after submission.
  app.use('/codex-auth/import', createCodexAuthImportService(app, db));
  app
    .service('/codex-auth/import')
    .hooks({ before: { create: [ctx.requireAuth, requireSharedCodexSuperadmin] } });

  // ChatGPT device-code sign-in: a superadmin starts an attempt (code + verification
  // URL back to the UI, daemon polls OpenAI for approval). Tokens stay
  // daemon-side end to end.
  app.use('/codex-auth/device', createCodexDeviceAuthService(app, db));
  app.service('/codex-auth/device').hooks({
    before: {
      create: [ctx.requireAuth, requireSharedCodexSuperadmin],
      find: [ctx.requireAuth, requireSharedCodexSuperadmin],
    },
  });

  // Removes the server-wide Codex login. Superadmin-only and server-local; this does
  // not revoke the ChatGPT grant on other machines.
  app.use('/codex-auth/logout', createCodexAuthLogoutService(app, db));
  app
    .service('/codex-auth/logout')
    .hooks({ before: { create: [ctx.requireAuth, requireSharedCodexSuperadmin] } });

  const catalog = createCodexModelsService(app, db);
  app.use('/codex-models', catalog, { methods: ['find'] });
  const tenancy = resolveMultiTenancyConfig(config);
  await configureModelRoutes(
    db,
    usesServerSharedCodexAuth(config) && tenancy.mode === 'static'
      ? tenancy.static_tenant_id
      : undefined
  );
  app.use(
    '/background-models',
    backgroundModelsService((params) => catalog.find({ user: params.user })),
    { methods: ['find', 'patch'] }
  );
  app.service('/background-models').hooks({ before: { all: [ctx.requireAuth] } });
  app.service('/background-models').publish(() => []);
  app.service('/codex-models').hooks({ before: { find: [ctx.requireAuth] } });

  const usersRepository = new UsersRepository(db);
  const sessionsRepository = new SessionRepository(db);
  app.use('/files', createFilesService(db, app));

  // Server-side Handlebars renderer. UI calls POST /templates so the browser
  // bundle can stay free of Handlebars (which uses `new Function` and would
  // require CSP `script-src 'unsafe-eval'`).
  app.use('/templates', createTemplatesService());
  app.service('/templates').hooks({ before: { create: [ctx.requireAuth] } });

  // ============================================================================
  // Session MCP Servers (top-level for WebSocket events)
  // ============================================================================

  const sessionMCPServersService = createSessionMCPServersService(db);
  const sessionEnvSelectionsService = createSessionEnvSelectionsService(db);
  // Top-level /session-env-selections — event channel ONLY.
  //
  // Unlike /session-mcp-servers, selection NAMES are a confidentiality
  // concern (they reveal which of the session creator's private env vars
  // are wired into a session), so we deliberately do NOT surface a
  // queryable read here — a branch collaborator with `view`/`prompt`
  // must not see another user's selection names.
  //
  // Reads go exclusively through `/sessions/:id/env-selections`, which
  // enforces session-creator / admin RBAC (see register-routes.ts). This
  // service exists only so FeathersJS can emit `created` / `removed` /
  // `patched` events to socket clients that need to refresh.
  app.use('/session-env-selections', {
    // Empty find() — clients can still subscribe to events, but cannot
    // query rows via this top-level service.
    async find() {
      return [];
    },
  });
  app.use('/session-mcp-servers', {
    async find(params?: {
      query?: {
        session_id?: string | { $in?: string[] };
        mcp_server_id?: string;
        enabled?: boolean;
      };
      _discoSqlSessionAccessUserId?: UUID;
    }) {
      const conditions: ReturnType<typeof eq>[] = [];
      // session_id may be a scalar string or `{ $in: [...] }` from callers.
      // RBAC scoping is composed below via `_discoSqlSessionAccessUserId`.
      const sessionIdFilter = params?.query?.session_id;
      if (typeof sessionIdFilter === 'string') {
        conditions.push(eq(sessionMcpServers.session_id, sessionIdFilter));
      } else if (
        sessionIdFilter &&
        typeof sessionIdFilter === 'object' &&
        Array.isArray(sessionIdFilter.$in)
      ) {
        if (sessionIdFilter.$in.length === 0) {
          return [];
        }
        conditions.push(inArray(sessionMcpServers.session_id, sessionIdFilter.$in));
      }
      if (params?.query?.mcp_server_id) {
        conditions.push(eq(sessionMcpServers.mcp_server_id, params.query.mcp_server_id));
      }
      if (params?.query?.enabled !== undefined) {
        conditions.push(eq(sessionMcpServers.enabled, params.query.enabled));
      }
      if (params?._discoSqlSessionAccessUserId) {
        conditions.push(
          visibleSessionReferenceAccessExists(
            db,
            params._discoSqlSessionAccessUserId,
            sessionMcpServers.session_id
          )
        );
      }
      let query = select(db, {
        session_id: sessionMcpServers.session_id,
        mcp_server_id: sessionMcpServers.mcp_server_id,
        enabled: sessionMcpServers.enabled,
        added_at: sessionMcpServers.added_at,
        owner_user_id: mcpServers.owner_user_id,
        session_created_by: sessions.created_by,
      })
        .from(sessionMcpServers)
        .innerJoin(mcpServers, eq(sessionMcpServers.mcp_server_id, mcpServers.mcp_server_id))
        .innerJoin(sessions, eq(sessionMcpServers.session_id, sessions.session_id));
      if (conditions.length > 0) {
        query = query.where(and(...conditions)) as typeof query;
      }
      const rows = (await query.all()) as Array<{
        session_id: string;
        mcp_server_id: string;
        enabled: boolean;
        added_at: Date | number | string;
        owner_user_id: string | null;
        session_created_by: string;
      }>;
      return rows
        .filter((row) =>
          isSessionMcpServerLinkVisibleToCaller(
            {
              owner_user_id: row.owner_user_id,
              session_created_by: row.session_created_by,
            },
            params as unknown as AuthenticatedParams
          )
        )
        .map((row) => ({
          session_id: row.session_id,
          mcp_server_id: row.mcp_server_id,
          enabled: Boolean(row.enabled),
          added_at: new Date(row.added_at),
        }));
    },
  });

  // ============================================================================
  // Users service
  // ============================================================================

  const usersService = createUsersService(db, app);
  // UsersService implements find/get/create/patch/remove (no `update`), plus
  // custom RPCs like `getGitEnvironment` and avatar sync helpers. Listing `update` here makes Feathers' hook
  // wiring throw "Can not apply hooks. 'update' is not a function" at startup.
  app.use('/users', usersService, {
    methods: [...USERS_SERVICE_TRANSPORT_METHODS],
  });

  // Bootstrap superadmin users
  await bootstrapSuperadminUsers(config, usersService, allowSuperadmin);

  // Store oauthCallbackHandler on app for boot.ts to wire up
  appRecord.oauthCallbackHandler = oauthCallbackHandler;

  // Store sessionTokenService for auth setup
  appRecord.sessionTokenServiceInstance = sessionTokenService;

  return {
    sessionsService,
    messagesService,
    usersRepository,
    sessionsRepository,
    sessionMCPServersService,
    sessionEnvSelectionsService,
    configService,
  };
}

// ============================================================================
// Bootstrap Superadmin Users
// ============================================================================

async function bootstrapSuperadminUsers(
  config: DiscoConfig,
  usersService: ReturnType<typeof createUsersService>,
  allowSuperadmin: boolean
): Promise<void> {
  const { ROLES } = await import('@disco/core/types');
  const bootstrapUsers = config.execution?.bootstrap_superadmin_users ?? [];
  if (bootstrapUsers.length === 0) return;

  if (!allowSuperadmin) {
    console.warn(
      '[RBAC] execution.bootstrap_superadmin_users is set but allow_superadmin=false; skipping bootstrap promotions'
    );
    return;
  }

  let promotedCount = 0;
  for (const rawUserId of bootstrapUsers) {
    const userId = rawUserId?.trim();
    if (!userId) continue;
    try {
      // biome-ignore lint/suspicious/noExplicitAny: userId is a branded UserID at runtime
      const user = await usersService.get(userId as any);
      if (user.role === ROLES.SUPERADMIN) continue;
      // biome-ignore lint/suspicious/noExplicitAny: userId is a branded UserID at runtime
      await usersService.patch(userId as any, { role: ROLES.SUPERADMIN });
      promotedCount++;
      console.log(
        `[RBAC] Bootstrap promoted user ${shortId(userId)} (${user.username}) to superadmin`
      );
    } catch (error) {
      console.warn(
        `[RBAC] Failed to bootstrap superadmin for user ${shortId(userId)}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  console.log(
    `[RBAC] Bootstrap superadmin sync complete (${promotedCount}/${bootstrapUsers.length} promoted)`
  );
}
