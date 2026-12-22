import {
  bindRepositoryToTenantUnitOfWork,
  getCurrentTenantId,
  MessagesRepository,
  runWithTenantDatabaseScope,
  ScheduleRepository,
  shortId,
} from '@disco/core/db';
import { BadRequest, Conflict, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type {
  AuthenticatedParams,
  HookContext,
  ScheduleID,
  SessionID,
  UUID,
} from '@disco/core/types';
import { ROLES } from '@disco/core/types';
import { requireExecutorRuntimeToken } from './auth/executor-runtime-scope.js';
import type { TasksServiceImpl } from './declarations.js';
import { latestWidgetPlan } from './home-widgets/confirmation.js';
import {
  deliverPermissionDecision,
  type PermissionDecisionSubmission,
} from './permissions/deliver-permission-decision.js';
import type { RegisterRoutesContext, RouteBindings, RouteParams } from './register-routes.js';
import {
  ScheduleBusyError,
  ScheduleNotReadyError,
  type SchedulerService,
} from './services/scheduler.js';
import { MESSAGE_STREAM_EVENTS, TASK_STREAM_EVENTS } from './services/tasks-events.js';
import { createUserApiKeysService } from './services/user-api-keys.js';
import { requireMinimumRole } from './utils/authorization.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import { ensureScheduleRunsAsCaller } from './utils/schedule-hooks.js';
import { WidgetResolutionStore } from './widgets/resolution-store.js';
import { resolveWidget } from './widgets/submissions.js';
export async function authorizeTaskTerminalRoute(input: {
  id: string;
  params: RouteParams;
  tasksService: Pick<TasksServiceImpl, 'get'>;
}): Promise<RouteParams> {
  const internalParams = { ...input.params, provider: undefined };
  const userId = input.params.user?.user_id as UUID | undefined;
  if (!userId) throw new NotAuthenticated('Authentication required to update tasks');
  const task = await input.tasksService.get(input.id, internalParams);
  if (task.created_by !== userId) {
    throw new Forbidden('Only the Task owner can update this Task');
  }
  return internalParams;
}

export function registerSessionActions(
  { app, requireAuth, sessionsService }: RegisterRoutesContext,
  { registerAuthenticatedRoute }: RouteBindings
) {
  // ============================================================================
  // Message streaming routes
  // ============================================================================

  for (const [path, events] of [
    ['messages', MESSAGE_STREAM_EVENTS],
    ['tasks', TASK_STREAM_EVENTS],
  ] as const) {
    const route = `/${path}/streaming` as const;
    const allowed = new Set<string>(events);
    registerAuthenticatedRoute(
      app,
      route,
      {
        async create(data: { event: string; data: Record<string, unknown> }, params: RouteParams) {
          if (!allowed.has(data.event)) throw new BadRequest('Unknown streaming event');
          emitServiceEvent(app, { path, event: data.event, data: data.data, params });
          return { success: true };
        },
      },
      { create: { role: ROLES.MEMBER, action: 'broadcast streaming events' } },
      requireAuth
    );
    // Publish the canonical event once, after commit.
    app.service(route).hooks({ before: { create: [requireExecutorRuntimeToken()] } });
    app.service(route).publish(() => []);
  }

  // ============================================================================
  // Sessions custom routes (fork, spawn, genealogy, prompt, stop, queue)
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/fork',
    {
      async create(data: { prompt: string; task_id?: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        console.log(`🔀 Forking session: ${shortId(id)}`);
        const forkedSession = await sessionsService.fork(id, data, params);
        console.log(`✅ Fork created: ${shortId(forkedSession.session_id)}`);

        // fork() persists through an internal service call, so emit the
        // standard event explicitly with its tenant/auth context. A raw
        // app.io.emit would bypass Feathers publication authorization and, in
        // HA, the Redis adapter would fan it out cluster-wide.
        emitServiceEvent(app, {
          path: 'sessions',
          event: 'created',
          data: forkedSession,
          params,
          id: forkedSession.session_id,
        });

        return forkedSession;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'fork sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/spawn',
    {
      async create(data: Partial<import('@disco/core/types').SpawnConfig>, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        console.log(`🌱 Spawning session from: ${shortId(id)}`);
        const spawnedSession = await sessionsService.spawn(id, data, params);
        console.log(`✅ Spawn created: ${shortId(spawnedSession.session_id)}`);

        emitServiceEvent(app, {
          path: 'sessions',
          event: 'created',
          data: spawnedSession,
          params,
          id: spawnedSession.session_id,
        });

        return spawnedSession;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'spawn sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/genealogy',
    {
      async find(params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        return sessionsService.getGenealogy(id, params);
      },
      // biome-ignore lint/suspicious/noExplicitAny: FeathersJS route handler type mismatch with Express RouteParams
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session genealogy' },
    },
    requireAuth
  );
}
export function registerTaskActions(
  { app, db, requireAuth }: RegisterRoutesContext,
  {
    registerAuthenticatedRoute,
    registerLongAuthenticatedRoute,
    tasksService,
    inCurrentTenantDatabaseScope,
    tenantIdentityAround,
    inTenantDatabaseScope,
  }: RouteBindings,
  userApiKeysRepo: import('@disco/core/db').UserApiKeysRepository
) {
  // ============================================================================
  // Permission decision endpoint
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/permission-decision',
    {
      async create(data: PermissionDecisionSubmission, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        return deliverPermissionDecision({
          app,
          sessionId: id as SessionID,
          data,
          params,
        });
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'respond to permission requests' },
    },
    requireAuth
  );

  // ============================================================================
  // Widget submission / dismissal endpoints
  //
  // See `docs/internal/in-conversation-widgets-design-2026-05-19.md`. The
  // resolver handles auth, idempotency, registry dispatch, message patching,
  // auto-resume task queueing, and the `widget:resolved` broadcast.
  // ============================================================================

  const widgetResolutionMessages = bindRepositoryToTenantUnitOfWork(db, new MessagesRepository(db));
  const widgetResolverDeps = {
    // biome-ignore lint/suspicious/noExplicitAny: Feathers Application shape
    app: app as any,
    runInTenantDatabaseScope: inCurrentTenantDatabaseScope,
    latestPlanId: (sid: string) =>
      runWithTenantDatabaseScope(
        db,
        getCurrentTenantId(),
        async (tx) => (await latestWidgetPlan(tx, sid))?.id
      ),
    resolutionStore: new WidgetResolutionStore(widgetResolutionMessages, (message) =>
      emitServiceEvent(app, {
        path: 'messages',
        event: 'patched',
        data: message,
        id: message.message_id,
      })
    ),
    publishResolved: (payload: Record<string, unknown>) =>
      emitServiceEvent(app, {
        path: 'messages',
        event: 'widget:resolved',
        data: payload,
        method: 'patch',
        id: payload.widget_id as string,
      }),
  };

  registerLongAuthenticatedRoute(
    app,
    '/widgets/:id/submit',
    {
      async create(data: Record<string, unknown>, params: RouteParams) {
        const widgetId = params.route?.id;
        if (!widgetId) throw new Error('Widget ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to submit a widget');
        }
        return resolveWidget(
          widgetId,
          { kind: 'submit', body: data ?? {} },
          { user_id: params.user.user_id as UUID, role: params.user.role as string | undefined },
          widgetResolverDeps
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'submit widgets' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/widgets/:id/dismiss',
    {
      async create(_data: unknown, params: RouteParams) {
        const widgetId = params.route?.id;
        if (!widgetId) throw new Error('Widget ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to dismiss a widget');
        }
        return resolveWidget(
          widgetId,
          { kind: 'dismiss' },
          { user_id: params.user.user_id as UUID, role: params.user.role as string | undefined },
          widgetResolverDeps
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'dismiss widgets' },
    },
    requireAuth
  );

  // ============================================================================
  // Tasks custom routes
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/complete',
    {
      async create(
        data: { git_state?: { sha_at_end?: string; commit_message?: string } },
        params: RouteParams
      ) {
        const id = params.route?.id;
        if (!id) throw new Error('Task ID required');
        const internalParams = await authorizeTaskTerminalRoute({
          id,
          params,
          tasksService,
        });
        return tasksService.complete(id, data, internalParams);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'complete tasks' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/fail',
    {
      async create(data: { error?: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Task ID required');
        const internalParams = await authorizeTaskTerminalRoute({
          id,
          params,
          tasksService,
        });
        return tasksService.fail(id, data, internalParams);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'fail tasks' },
    },
    requireAuth
  );

  // ============================================================================
  // User API Keys routes
  // ============================================================================

  const userApiKeysService = createUserApiKeysService(userApiKeysRepo);

  registerAuthenticatedRoute(
    app,
    '/api/v1/user/api-keys',
    {
      async find(params: AuthenticatedParams) {
        return userApiKeysService.find(params);
      },
      async create(data: { name: string }, params: AuthenticatedParams) {
        return userApiKeysService.create(data, params);
      },
      async patch(id: string, data: { name?: string }, params: AuthenticatedParams) {
        if (!id) throw new BadRequest('API key ID required');
        return userApiKeysService.patch(id, data, params);
      },
      async remove(id: string, params: AuthenticatedParams) {
        if (!id) throw new BadRequest('API key ID required');
        return userApiKeysService.remove(id, params);
      },
    },
    {
      find: { role: ROLES.MEMBER, action: 'list API keys' },
      create: { role: ROLES.MEMBER, action: 'create API keys' },
      patch: { role: ROLES.MEMBER, action: 'update API keys' },
      remove: { role: ROLES.MEMBER, action: 'delete API keys' },
    },
    requireAuth
  );

  // ============================================================================
  // Run-now (canonical): manually trigger a scheduled run for a schedule.
  // ============================================================================
  // Reuses the scheduler's spawn code path so scheduled and manual triggers
  // produce indistinguishable sessions (beyond a triggered_manually marker).
  // Requires branch-level 'all' permission on the schedule's parent branch
  // (same tier as editing the schedule); see `4.4 of the design doc.
  const scheduleRepository = new ScheduleRepository(db);
  registerAuthenticatedRoute(
    app,
    '/schedules/system/status',
    {
      async find(params: RouteParams) {
        if (params.user?.role !== ROLES.SUPERADMIN) throw new Forbidden('仅限系统管理员');
        return (app.get('scheduler') as SchedulerService | undefined)?.background.status() ?? [];
      },
    },
    { find: { role: ROLES.SUPERADMIN, action: 'view system schedules' } },
    requireAuth
  );

  app.use('/schedules/:id/run-now', {
    async create(_data: unknown, params: RouteParams) {
      const id = params.route?.id;
      if (!id) throw new BadRequest('Schedule ID required');

      const scheduler = app.get('scheduler') as SchedulerService | undefined;
      if (!scheduler) {
        throw new NotFound('Scheduler service is not enabled on this instance.');
      }

      const triggeredBy = params.user?.user_id;
      if (!triggeredBy) {
        throw new NotAuthenticated('Authentication required to trigger schedule.');
      }

      try {
        const session = await scheduler.executeScheduleNow({
          scheduleId: id as ScheduleID,
          triggeredBy: triggeredBy as UUID,
        });
        return {
          session_id: session.session_id,
          schedule_id: session.schedule_id,
          scheduled_run_at: session.scheduled_run_at,
          triggered_manually: true,
        };
      } catch (err) {
        if (err instanceof ScheduleBusyError) {
          throw new Conflict(err.message, { code: err.code });
        }
        if (err instanceof ScheduleNotReadyError) {
          throw new BadRequest(err.message, { code: err.code });
        }
        throw err;
      }
    },
  });

  app.service('/schedules/:id/run-now').hooks({
    around: { all: [tenantIdentityAround] },
    before: {
      create: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'run schedule'),
        inTenantDatabaseScope(async (context: HookContext) => {
          const id = context.params.route?.id;
          if (!id) throw new BadRequest('Schedule ID required');
          const schedule = await scheduleRepository.findById(id);
          if (!schedule) throw new NotFound(`Schedule not found: ${id}`);
          context.params.schedule = schedule;
          return context;
        }),
        ensureScheduleRunsAsCaller(),
      ],
    },
  });
}
