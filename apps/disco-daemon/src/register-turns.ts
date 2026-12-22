import { resolveSdkWatchdogConfig } from '@disco/core/config';
import {
  assertTenantWritable,
  bindRepositoryToTenantUnitOfWork,
  getCurrentTenantId,
  MessagesRepository,
  runWithTenantDatabaseScope,
  shortId,
  type TaskRepository,
  UsersRepository,
} from '@disco/core/db';
import { BadRequest, Conflict, Forbidden } from '@disco/core/feathers';
import type {
  Message,
  MessageID,
  MessageSource,
  Session,
  SessionID,
  Task,
} from '@disco/core/types';
import {
  isTaskPendingDispatch,
  MessageRole,
  ROLES,
  SessionStatus,
  TaskStatus,
} from '@disco/core/types';
import { NotFoundError } from '@disco/core/utils/errors';
import type { SessionsServiceImpl } from './declarations.js';
import type { RegisterRoutesContext, RouteBindings, RouteParams } from './register-routes.js';
import {
  REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE,
  requireActiveAgenticTool,
} from './utils/agentic-tool-runtime.js';
import { appendSystemMessage } from './utils/append-system-message.js';
import { buildInitialUserMessage } from './utils/build-initial-user-message.js';
import { buildPrompterPrefixedPrompt } from './utils/build-prompter-prefix.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import { archiveSessionNow } from './utils/session-archive.js';
import { stopSessionPreserveQueue } from './utils/session-stop.js';
import { shouldReconcileSessionPromptState } from './utils/session-task-state.js';
import { findActiveTasksForSession } from './utils/session-tasks.js';
import { type SessionTurnLocks, withSessionTurnLock } from './utils/session-turn-lock.js';
import { formatStructuredLog, structuredLogErrorCode } from './utils/structured-log.js';
import {
  shouldReconcileStableInitialMessage,
  stableInitialMessageIdForTask,
} from './utils/task-initial-message.js';
import { buildTaskLaunchState } from './utils/task-launch-state.js';
import { isAgenticToolEnabledForTenant } from './utils/tenant-agentic-tool-validation.js';
/** Compatibility tombstone retained for stale Claude CLI restart clients. */
export function rejectRemovedClaudeCliRestart(): never {
  throw new BadRequest(REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE);
}

export function registerTurnRoutes(
  { app, db, requireAuth, sessionsService, config, sessionsRepository }: RegisterRoutesContext,
  {
    registerAuthenticatedRoute,
    registerLongAuthenticatedRoute,
    tasksService,
    deferInFreshTenantScope,
    inCurrentTenantDatabaseScope,
    stopRouteTaskRepository,
  }: RouteBindings
) {
  /** Serialize prompt, stop and archive decisions for one Session. */
  const sessionTurnLocks: SessionTurnLocks = new Map();

  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/archive',
    {
      async create(data: { includeChildren?: boolean } | undefined, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        const sessionsServiceWithHooks = app.service('sessions') as unknown as SessionsServiceImpl;

        return withSessionTurnLock(sessionTurnLocks, id as SessionID, async () => {
          return archiveSessionNow({
            stop: () =>
              stopSessionPreserveQueue(
                {
                  app,
                  taskRepo: stopRouteTaskRepository,
                  sessionsService: sessionsServiceWithHooks,
                  findActiveTasks: (stopApp, sessionId, stopParams) =>
                    inCurrentTenantDatabaseScope(() =>
                      findActiveTasksForSession(stopApp, sessionId, stopParams)
                    ),
                },
                id as SessionID,
                params,
                { reason: 'Archived by user.' }
              ),
            // Archiving leaves the working set immediately. A queued prompt
            // must not restart this Session after the route has returned.
            findQueuedTasks: () => stopRouteTaskRepository.findQueued(id as SessionID),
            removeQueuedTask: (taskId) => tasksService.remove(taskId, params),
            archive: () =>
              inCurrentTenantDatabaseScope(() => sessionsService.archive(id, data, params)),
          });
        });
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'archive sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/unarchive',
    {
      async create(data: { includeChildren?: boolean } | undefined, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        return sessionsService.unarchive(id, data, params);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'unarchive sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/restart-cli',
    {
      async create() {
        return rejectRemovedClaudeCliRestart();
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'restart sessions' },
    },
    requireAuth
  );

  /**
   * Per-session local turn coalescing. This reduces redundant preparatory
   * reads and duplicate drain triggers inside one daemon; it is not a
   * correctness authority. Queue-position admission and the Session+Task
   * dispatch fence in PostgreSQL are authoritative across daemons.
   */
  /**
   * Helper: Safely patch an entity, returning false if it was deleted mid-execution
   */
  async function safePatch<T>(
    serviceName: string,
    id: string,
    data: Partial<T>,
    entityType: string,
    params?: RouteParams
  ): Promise<boolean> {
    try {
      await app.service(serviceName).patch(id, data, params || {});
      return true;
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        (error instanceof Error && error.message.includes('No record found'))
      ) {
        console.log(`⚠️  ${entityType} ${shortId(id)} was deleted mid-execution - skipping update`);
        return false;
      }
      throw error;
    }
  }

  async function reconcileSessionPromptStateIfStuck(
    session: Session,
    taskRepo: TaskRepository,
    params: RouteParams,
    options: { ignoredTaskIds?: readonly string[] } = {}
  ): Promise<Session> {
    if (session.status !== SessionStatus.FAILED || session.ready_for_prompt === true) {
      return session;
    }

    const sessionTasks = await taskRepo.findBySession(session.session_id);
    if (!shouldReconcileSessionPromptState(session, sessionTasks, options)) return session;

    console.warn(
      `🧹 [PromptState] Repairing stuck session ${shortId(session.session_id)} ` +
        `(status=${session.status}, ready_for_prompt=${session.ready_for_prompt})`
    );
    return inCurrentTenantDatabaseScope(
      async () =>
        (await app.service('sessions').patch(
          session.session_id,
          {
            status: SessionStatus.IDLE,
            ready_for_prompt: true,
          },
          params
        )) as Session
    );
  }

  /**
   * Persist the first transcript row for a Task. Scheduled/idempotent prompts
   * pass a stable message ID, so a replacement daemon can repair a kill after
   * the dispatch claim without duplicating the prompt. Ordinary prompts retain
   * the historical best-effort/random-ID behavior and executor fallback.
   */
  async function ensureInitialUserMessage(
    task: Task,
    params: RouteParams,
    input: {
      messageStartIndex: number;
      startTimestamp: string;
      messageSource?: MessageSource;
      stableMessageId?: MessageID;
    }
  ): Promise<void> {
    if (config.execution?.daemon_writes_user_message === false) return;

    const messageRepo = bindRepositoryToTenantUnitOfWork(db, new MessagesRepository(db));
    if (input.stableMessageId) {
      const existing = await messageRepo.findById(input.stableMessageId);
      if (existing) {
        if (existing.session_id !== task.session_id || existing.task_id !== task.task_id) {
          throw new Conflict(
            `Stable initial message identity ${input.stableMessageId} is already in use`
          );
        }
        return;
      }
    }

    const isCallback = task.metadata?.is_disco_callback === true;
    const messageMetadata: Message['metadata'] = {};
    if (isCallback) messageMetadata.is_disco_callback = true;
    if (input.messageSource === 'disco') {
      messageMetadata.source = input.messageSource;
    }
    const userMessage = buildInitialUserMessage({
      messageId: input.stableMessageId,
      sessionId: task.session_id,
      taskId: task.task_id,
      index: input.messageStartIndex,
      timestamp: input.startTimestamp,
      content: task.full_prompt,
      type: isCallback ? 'system' : 'user',
      metadata: Object.keys(messageMetadata).length > 0 ? messageMetadata : undefined,
    });

    try {
      await app.service('messages').create(userMessage, params);
    } catch (error) {
      if (input.stableMessageId) {
        const winner = await messageRepo.findById(input.stableMessageId);
        if (winner?.session_id === task.session_id && winner.task_id === task.task_id) return;
        throw error;
      }
      // Don't fail the spawn — the executor's createUserMessage fallback
      // (with skip-if-exists) will write the row when it connects.
      console.warn(
        formatStructuredLog('[messages.initial]', {
          event: 'write_failed',
          task_id: task.task_id,
          outcome: 'executor_retry',
          error_code: structuredLogErrorCode(error),
        })
      );
    }
  }

  /** Repair one stable initial transcript row from durable Task state. */
  async function reconcileStableInitialUserMessage(
    task: Task,
    params: RouteParams,
    stableMessageId: MessageID,
    fallback: {
      messageStartIndex?: number;
      startTimestamp?: string;
      messageSource?: MessageSource;
    } = {}
  ): Promise<void> {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for message reconciliation');
    const persistedStartIndex = task.message_range?.start_index;
    const hasPersistedStartIndex =
      typeof persistedStartIndex === 'number' && persistedStartIndex >= 0;
    const fallbackStartIndex =
      typeof fallback.messageStartIndex === 'number' && fallback.messageStartIndex >= 0
        ? fallback.messageStartIndex
        : undefined;
    const messageStartIndex = hasPersistedStartIndex
      ? persistedStartIndex
      : (fallbackStartIndex ??
        (await runWithTenantDatabaseScope(db, tenantId, () =>
          sessionsRepository.countMessages(task.session_id)
        )));
    const startTimestamp =
      (hasPersistedStartIndex ? task.message_range?.start_timestamp : undefined) ??
      task.started_at ??
      fallback.startTimestamp ??
      new Date().toISOString();
    const persistedSource = task.metadata?.source ?? fallback.messageSource;
    const messageSource = persistedSource === 'disco' ? persistedSource : undefined;

    await ensureInitialUserMessage(task, params, {
      messageStartIndex,
      startTimestamp,
      messageSource,
      stableMessageId,
    });
  }

  /**
   * spawnTaskExecutor — sole transition point for `tasks.status` going from
   * `created` / `queued` → `dispatching`.
   *
   * Both POST /sessions/:id/prompt's immediate queue-head attempt and the
   * queued-task drainer call this helper. Centralising the transition
   * guarantees that:
   *
   *   - `message_range.start_index`, `git_state.{ref,sha}_at_start`, and
   *     `started_at` are recomputed against fresh state right before the
   *     executor is spawned (sentinels on the stored row are only ever
   *     visible while `status='queued'`).
   *   - The initial user-message row is written by the daemon synchronously,
   *     before the executor process is forked. Without this, any crash
   *     during executor startup loses the prompt from the chat transcript
   *     even though `tasks.full_prompt` still has the text. Gated by
   *     `config.execution.daemon_writes_user_message` (kill switch — see
   *     §5.E of `docs/never-lose-prompt-design.md`).
   *   - `task.metadata.is_disco_callback` / `task.metadata.source` are
   *     re-stamped onto the new message so the UI's callback styling
   *     (`MessageBlock.tsx`) survives the queue → run transition.
   *   - Spawn failures synthesise a `type:'system'` error message so the
   *     chat surfaces *why* the assistant didn't respond, instead of silently
   *     leaving a ghost task in FAILED with no transcript trace.
   *
   * The session.tasks list is appended here too, so callers don't have to
   * remember to do it themselves.
   */
  async function spawnTaskExecutor(
    task: Task,
    options: {
      permissionMode?: import('@disco/core/types').PermissionMode;
      stream?: boolean;
      messageSource?: MessageSource;
      stableInitialMessageId?: MessageID;
    },
    params: RouteParams
  ): Promise<Task> {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for task executor startup');
    const stableInitialMessageId = stableInitialMessageIdForTask(
      task,
      options.stableInitialMessageId
    );
    const persistedMessageSource = task.metadata?.source ?? options.messageSource;
    const runtimeMessageSource =
      persistedMessageSource === 'disco' ? persistedMessageSource : undefined;

    // A stable scheduled Task that has crossed the dispatch fence needs only
    // deterministic projection repair. Do not make that reconciliation depend
    // on mutable launch-time state (tool enablement, preset validity, or user
    // defaults): no new executor launch will occur on this path.
    if (shouldReconcileStableInitialMessage(task, stableInitialMessageId)) {
      await reconcileStableInitialUserMessage(task, params, stableInitialMessageId, {
        messageSource: runtimeMessageSource,
      });
      return task;
    }

    const {
      agenticToolEnabled,
      messageStartIndex,
      session: loadedSession,
    } = await runWithTenantDatabaseScope(db, tenantId, async () => {
      const session = await sessionsService.get(task.session_id, params);
      const agenticTool = requireActiveAgenticTool(session.agentic_tool);
      return {
        session,
        agenticToolEnabled: await isAgenticToolEnabledForTenant(db, tenantId, agenticTool),
        // Recompute message_range.start_index against the live message count.
        messageStartIndex: await sessionsRepository.countMessages(task.session_id),
      };
    });
    if (!agenticToolEnabled) {
      throw new Forbidden(`${loadedSession.agentic_tool} is disabled for this workspace`);
    }
    const session = await runWithTenantDatabaseScope(db, tenantId, () =>
      sessionsService.materializeAgenticToolPreset(loadedSession, params)
    );
    const startTimestamp = new Date().toISOString();

    // The daemon persists launch intent and writes required sentinel git fields
    // before executor spawn. Executors claim DISPATCHING → RUNNING after
    // authenticating.
    const gitStateAtStart = 'unknown';
    const refAtStart = 'unknown';

    const launchState = buildTaskLaunchState(
      startTimestamp,
      config.execution?.executor_command_template ? 'templated' : 'local'
    );

    if (!isTaskPendingDispatch(task)) return task;

    // Atomically claim queued/created → launch status. Process-local session
    // locks reduce contention, but this expected-state transition is the
    // cross-daemon fence that prevents duplicate executor launches.
    const dispatchClaim = await runWithTenantDatabaseScope(db, tenantId, async (tenantDb) => {
      await assertTenantWritable(tenantDb, tenantId);
      return tasksService.claimDispatchAndProjectSession(
        task.task_id,
        task.status,
        {
          ...launchState,
          ...(launchState.executor_mode
            ? { sdk_watchdog_mode: resolveSdkWatchdogConfig(config.execution).mode }
            : {}),
          queue_position: undefined,
          message_range: {
            start_index: messageStartIndex,
            end_index: messageStartIndex + 1,
            start_timestamp: startTimestamp,
            end_timestamp: startTimestamp,
          },
          git_state: {
            ref_at_start: refAtStart,
            sha_at_start: gitStateAtStart,
          },
        },
        { ...params, provider: undefined }
      );
    });
    if (dispatchClaim.outcome !== 'claimed') {
      const workIdentity = app.get('distributedWorkIdentity');
      console.info(
        formatStructuredLog('[distributed-work.task-dispatch]', {
          event: 'claim_lost',
          instance_id: workIdentity?.instanceId,
          boot_id: workIdentity?.bootId,
          tenant_id: tenantId,
          task_id: task.task_id,
          session_id: task.session_id,
          observed_status: dispatchClaim.task.status,
        })
      );
      if (shouldReconcileStableInitialMessage(dispatchClaim.task, stableInitialMessageId)) {
        await reconcileStableInitialUserMessage(
          dispatchClaim.task,
          params,
          stableInitialMessageId,
          {
            messageStartIndex,
            startTimestamp,
            messageSource: runtimeMessageSource,
          }
        );
      }
      return dispatchClaim.task;
    }
    const updatedTask = dispatchClaim.task;

    // Alt D — write the user-message row before spawning. Gated by kill switch.
    // The executor's createUserMessage has a skip-if-exists guard so a duplicate
    // write is harmless if the daemon path is enabled.
    // Prefer task.metadata.source (set when the task was queued) over the
    // request's messageSource — the latter applies only to this drain tick.
    if (stableInitialMessageId) {
      await reconcileStableInitialUserMessage(updatedTask, params, stableInitialMessageId, {
        messageStartIndex,
        startTimestamp,
        messageSource: runtimeMessageSource,
      });
    } else {
      await ensureInitialUserMessage(task, params, {
        messageStartIndex,
        startTimestamp,
        messageSource: runtimeMessageSource,
      });
    }

    // Re-apply the Session projection through Feathers so hooks/realtime see
    // the transition. TaskRepository.claimDispatchAndProjectSession already
    // committed the same projection atomically with the Task fence; this
    // service patch is no longer correctness-critical on SQLite and is
    // intentionally idempotent.
    //
    // The session-status flip used to fall out of `TasksService.create` when
    // the IDLE path created a task with `status: RUNNING` directly. Now the
    // IDLE path creates `status: CREATED` and we patch the task here, which
    // `TasksService.patch` does NOT mirror onto the session. Without this
    // explicit patch, `session.status` stays IDLE while a task is RUNNING,
    // causing the queue gate in the prompt route to wave subsequent prompts
    // through instead of queuing them.
    await runWithTenantDatabaseScope(db, tenantId, () =>
      app.service('sessions').patch(
        task.session_id,
        {
          status: SessionStatus.RUNNING,
          ready_for_prompt: false,
          tasks: [...session.tasks, task.task_id],
        },
        params
      )
    );

    // Tag the bytes shipped to the executor with `[Prompted by: ...]` when a
    // non-owner is prompting. The prompter identity comes from `task.created_by`
    // (NOT `params.user`): every persisted Task row requires `created_by`
    // (`createPending` for the prompt/queue/callback paths and `create` for
    // pre-created tasks run via `/tasks/:id/run`), so it survives the queue
    // / hook / drain hop intact. `params.user` can drop on hook-triggered drains
    // that don't carry `queued_by_user_id` and is therefore not authoritative.
    // See `./utils/build-prompter-prefix.ts` for the helper + tests.
    const { prompt: promptForExecutor } = await buildPrompterPrefixedPrompt({
      rawPrompt: task.full_prompt,
      sessionCreatedBy: session.created_by,
      prompterUserId: task.created_by,
      usersRepo: bindRepositoryToTenantUnitOfWork(db, new UsersRepository(db)),
    });

    const useStreaming = options.stream !== false;
    const sessionId = task.session_id;
    const taskId = task.task_id;

    // Background spawn + failure handling. Returning the patched Task to the
    // caller before this resolves matches the previous behavior — the HTTP
    // response should not block on the executor process being live.
    // deferInFreshTenantScope uses a fresh DB connection and tenant RLS scope
    // instead of inheriting a stale committed transaction.
    deferInFreshTenantScope(params, async () => {
      try {
        console.log(
          `🚀 [Daemon] Routing ${session.agentic_tool} to Feathers/WebSocket executor (task ${shortId(taskId)})`
        );

        await sessionsService.executeTask(
          sessionId,
          {
            taskId,
            prompt: promptForExecutor,
            permissionMode: options.permissionMode,
            stream: useStreaming,
            messageSource: runtimeMessageSource,
          },
          params
        );

        console.log(
          `✅ [Daemon] Executor spawned for session ${shortId(sessionId)}, waiting for task completion`
        );
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(
          `❌ [Daemon] Executor spawn failed for session=${shortId(sessionId)} task=${shortId(taskId)} agent=${session.agentic_tool} unix_username=${session.unix_username ?? 'null'}: ${errorMessage}`,
          error
        );
        await safePatch(
          'tasks',
          taskId,
          {
            status: TaskStatus.FAILED,
            completed_at: new Date().toISOString(),
            error_message: errorMessage,
          },
          'Task',
          params
        );

        // Synthesize a system message so the chat surfaces *why* the agent
        // didn't respond. Without this the transcript shows only the user
        // prompt and silence even though the task list reads FAILED.
        try {
          // Recompute the next index instead of trusting `messageStartIndex
          // + 1` — the daemon-write user-message above is wrapped in a
          // try/catch and may have been swallowed, leaving a gap at
          // `messageStartIndex`. countMessages always reports the live row
          // count, so it lands the system error at the true tail whether
          // the user-message row exists or not (no gap, no collision).
          const errorContent = `⚠️ The agent failed to start.\n\n${errorMessage}`;
          await appendSystemMessage({
            app,
            db,
            sessionId,
            taskId,
            content: errorContent,
            role: MessageRole.ASSISTANT,
            metadata: { is_meta: true },
            params,
          });
        } catch (sysErr) {
          console.warn(
            '[Daemon] Failed to write system error message after spawn failure:',
            sysErr
          );
        }

        try {
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'failed',
            params,
            data: { task_id: taskId, session_id: sessionId, error_message: errorMessage },
          });
        } catch (emitErr) {
          console.warn('[Daemon] Failed to emit tasks:failed event:', emitErr);
        }
      }
    });

    return updatedTask;
  }

  return {
    sessionTurnLocks,
    reconcileSessionPromptStateIfStuck,
    spawnTaskExecutor,
    reconcileStableInitialUserMessage,
  };
}
export type SessionTurns = ReturnType<typeof registerTurnRoutes>;
