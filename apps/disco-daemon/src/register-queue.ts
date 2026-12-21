import {
  bindRepositoryToTenantUnitOfWork,
  getCurrentTenantId,
  runWithTenantDatabaseScope,
  shortId,
  TaskRepository,
  UsersRepository,
} from '@disco/core/db';
import { BadRequest, Conflict, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type { MessageID, Session, SessionID, Task } from '@disco/core/types';
import { ROLES, TaskStatus } from '@disco/core/types';
import type { SessionsServiceImpl } from './declarations.js';
import type { RegisterRoutesContext, RouteBindings, RouteParams } from './register-routes.js';
import type { SessionTurns } from './register-turns.js';
import { forceFailUnverifiedTask } from './termination-coordinator.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import {
  deferWithSessionQueueTenantScope,
  runWithSessionQueueTenantScope,
} from './utils/session-queue-tenant-scope.js';
import { stopSessionPreserveQueue } from './utils/session-stop.js';
import { sessionCanStartTask } from './utils/session-task-state.js';
import { findActiveTasksForSession } from './utils/session-tasks.js';
import { withSessionTurnLock } from './utils/session-turn-lock.js';
import { stableInitialMessageIdForTask } from './utils/task-initial-message.js';

const DEBUG_TASK_QUEUE =
  process.env.DISCO_DEBUG_TASK_QUEUE === '1' || process.env.DEBUG?.includes('task-queue');

function taskQueueDebug(...args: unknown[]): void {
  if (DEBUG_TASK_QUEUE) {
    console.debug(...args);
  }
}

export function findMatchingUnverifiedTerminationTask(
  tasks: readonly Task[],
  expected: { taskId: string; terminationRequestedAt: string }
): Task | undefined {
  return tasks.find(
    (task) =>
      task.task_id === expected.taskId &&
      task.status === TaskStatus.STOPPING &&
      task.sdk_failure?.termination === 'unverified' &&
      task.termination_request?.requested_at === expected.terminationRequestedAt
  );
}

export async function authorizeForceFailRoute(input: {
  session: Pick<Session, 'session_id' | 'created_by'>;
  params: RouteParams;
  body: Record<string, unknown>;
  findTask: (taskId: string) => Promise<Task | undefined>;
}): Promise<{ task: Task; confirmation: string; terminationRequestedAt: string }> {
  const userId = input.params.user?.user_id;
  if (!userId || input.session.created_by !== userId) {
    throw new Forbidden('Only the Session owner may force-fail a Task.');
  }
  if (typeof input.body.confirmation !== 'string') {
    throw new BadRequest('Type STOP to confirm force-fail.');
  }
  if (
    typeof input.body.task_id !== 'string' ||
    typeof input.body.termination_requested_at !== 'string'
  ) {
    throw new BadRequest('Force-fail requires the exact Task termination request.');
  }
  const candidate = await input.findTask(input.body.task_id);
  const task =
    candidate?.session_id === input.session.session_id
      ? findMatchingUnverifiedTerminationTask([candidate], {
          taskId: input.body.task_id,
          terminationRequestedAt: input.body.termination_requested_at,
        })
      : undefined;
  if (!task) {
    throw new Conflict(
      'The Task termination state changed. Review the current Task before force-failing.'
    );
  }
  return {
    task,
    confirmation: input.body.confirmation,
    terminationRequestedAt: input.body.termination_requested_at,
  };
}

export function registerQueueRoutes(
  { app, db, requireAuth, sessionsService, config }: RegisterRoutesContext,
  {
    registerAuthenticatedRoute,
    registerLongAuthenticatedRoute,
    tasksService,
    deferInFreshTenantScope,
    inCurrentTenantDatabaseScope,
    stopRouteTaskRepository,
  }: RouteBindings,
  { sessionTurnLocks, reconcileSessionPromptStateIfStuck, spawnTaskExecutor }: SessionTurns
) {
  // ============================================================================
  // Stop endpoint
  // ============================================================================

  // Stop coordinates durable state with an external executor and may wait for
  // its socket acknowledgement. It must not hold the route-wide tenant DB
  // transaction while waiting: emitServiceEvent correctly defers realtime
  // publication until commit, so a long transaction here would withhold the
  // Stop event until after the cooperative grace expired and containment had
  // already fallen back to SIGTERM. Internal service calls still use their
  // normal short tenant transactions.
  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/stop',
    {
      async create(data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
        const sessionsServiceWithHooks = app.service('sessions') as unknown as SessionsServiceImpl;
        const triggerPreservedQueue = () => {
          deferInFreshTenantScope(params, async () => {
            try {
              await sessionsServiceWithHooks.triggerQueueProcessing(id as SessionID, params);
            } catch (error) {
              console.error(
                `❌ [Stop] Failed to process queue after stopping session ${shortId(id)}:`,
                error
              );
            }
          });
        };
        if (body.force_unverified === true) {
          const result = await withSessionTurnLock(sessionTurnLocks, id as SessionID, async () => {
            const target = await inCurrentTenantDatabaseScope(async () => {
              const session = await app.service('sessions').get(id, params);
              return authorizeForceFailRoute({
                session,
                params,
                body,
                findTask: async (taskId) => {
                  try {
                    return await app.service('tasks').get(taskId, params);
                  } catch (error) {
                    if ((error as { code?: number }).code === 404) return undefined;
                    throw error;
                  }
                },
              });
            });
            const failedTask = await forceFailUnverifiedTask({
              app,
              taskId: target.task.task_id,
              terminationRequestedAt: target.terminationRequestedAt,
              confirmation: target.confirmation,
              params,
            });
            return {
              success: true,
              status: failedTask.status,
              stoppedTaskId: failedTask.task_id,
            };
          });
          triggerPreservedQueue();
          return result;
        }

        const stopReason = typeof body.reason === 'string' ? body.reason : undefined;
        const result = await withSessionTurnLock(sessionTurnLocks, id as SessionID, async () =>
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
            { reason: stopReason }
          )
        );

        if (result.success) {
          triggerPreservedQueue();
        }

        return result;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'stop sessions' },
    },
    requireAuth
  );

  // ============================================================================
  // Queue listing — task-centric (was message-centric pre-never-lose-prompt).
  // The queue is the set of tasks with status='queued', ranked by
  // queue_position. Each queued task carries the full prompt + metadata; on
  // drain it transitions queued → dispatching via spawnTaskExecutor.
  //
  // Enqueueing goes through `POST /sessions/:id/prompt`: every admission first
  // takes a durable position, then the database claim decides whether it may
  // leave the queue immediately and reports the actual status to the caller.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/tasks/queue',
    {
      async find(params: RouteParams) {
        const sessionId = params.route?.id;
        if (!sessionId) throw new Error('Session ID required');

        // Reuse the canonical session read so the queue cannot become a side
        // channel for another user's prompts (including for admins).
        await app.service('sessions').get(sessionId, params);

        const taskQueueRepo = new TaskRepository(db);
        const queued = await taskQueueRepo.findQueued(sessionId as SessionID);

        return {
          total: queued.length,
          data: queued,
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view queue' },
    },
    requireAuth
  );

  // Convert one durable queued prompt into non-interrupting guidance for the
  // currently running Codex turn. The queued row is removed on the server
  // first, so a page refresh or a second browser can never execute both the
  // queued turn and the steering hint. The canonical prompt route then owns
  // the completion race: if the prior turn ended in the meantime, `steer:true`
  // falls back to ordinary prompt admission and starts/queues a fresh turn.
  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/tasks/queue-steer',
    {
      async create(data: { taskId?: string }, params: RouteParams) {
        const sessionId = params.route?.id;
        if (!sessionId) throw new BadRequest('Session ID required');
        if (!data?.taskId) throw new BadRequest('Queued task ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to change a queued prompt');
        }

        const session = await sessionsService.get(sessionId, params);
        if (session.agentic_tool !== 'codex') {
          throw new BadRequest('追加提示目前仅支持 Codex 会话');
        }

        const queuedTask = (await tasksService.get(data.taskId, params)) as Task;
        if (queuedTask.session_id !== session.session_id) {
          throw new NotFound('Queued task does not belong to this session');
        }
        if (queuedTask.created_by !== params.user.user_id) {
          throw new Forbidden('You can only change your own queued prompts');
        }
        if (queuedTask.status !== TaskStatus.QUEUED) {
          throw new Conflict('这条消息已经开始执行，无法再改为追加提示');
        }

        // TaskRepository.delete has a status='queued' predicate, so a worker
        // that already won dispatch makes this remove fail instead of causing a
        // duplicate steer + new turn.
        await tasksService.remove(queuedTask.task_id, params);

        try {
          const promptRoute = app.service('/sessions/:id/prompt') as unknown as {
            create(
              promptData: { prompt: string; stream: boolean; steer: boolean },
              promptParams: RouteParams
            ): Promise<unknown>;
          };
          const result = await promptRoute.create(
            { prompt: queuedTask.full_prompt, stream: true, steer: true },
            {
              ...params,
              route: { ...params.route, id: session.session_id },
            }
          );
          return {
            success: true,
            sourceTaskId: queuedTask.task_id,
            result,
          };
        } catch (error) {
          // Preserve the user's prompt if validation/executor admission fails
          // after the queued row was removed. Recreate it with the same stable
          // identity; createPending allocates a fresh durable queue position.
          const restoreRepo = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));
          const restored = await restoreRepo.createPending({
            task_id: queuedTask.task_id,
            session_id: queuedTask.session_id,
            full_prompt: queuedTask.full_prompt,
            created_by: queuedTask.created_by,
            status: TaskStatus.QUEUED,
            metadata: queuedTask.metadata,
          });
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'created',
            data: restored,
            params,
            id: restored.task_id,
          });
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'queued',
            data: restored,
            params,
            id: restored.task_id,
            method: 'patch',
          });
          throw error;
        }
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'change queued prompts' },
    },
    requireAuth
  );

  // Queue processing implementation — task-centric. `sessionTurnLocks` and
  // `queueRetryScheduled` only coalesce duplicate work inside this daemon.
  // They may disappear on process death without losing correctness: the
  // durable queue head plus Session-first dispatch claim are authoritative,
  // and the all-daemon queue worker rediscovers missed work.
  const queueRetryScheduled = new Set<SessionID>();

  async function processNextQueuedTask(sessionId: SessionID, params: RouteParams): Promise<void> {
    await runWithSessionQueueTenantScope(
      {
        db,
        config,
        sessionId,
        params,
        label: 'processNextQueuedTask',
      },
      async (scopedParams) => processNextQueuedTaskInTenantScope(sessionId, scopedParams)
    );
  }

  async function processNextQueuedTaskInTenantScope(
    sessionId: SessionID,
    params: RouteParams
  ): Promise<void> {
    const existingLock = sessionTurnLocks.get(sessionId);
    if (existingLock) {
      console.log(`⏳ [Queue] Session turn in progress for ${shortId(sessionId)}, waiting...`);

      // Race the lock against a timeout. A half-open TCP connection can leave
      // a DB query pending forever, which holds the lock indefinitely and
      // deadlocks all subsequent prompts for this session. statement_timeout
      // (60s) handles normal cases; this is the client-side backstop.
      const LOCK_WAIT_TIMEOUT_MS = 65_000;
      const outcome = await Promise.race([
        existingLock.catch(() => undefined).then(() => 'released' as const),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), LOCK_WAIT_TIMEOUT_MS)
        ),
      ]);

      if (outcome === 'timeout') {
        console.error(
          `❌ [Queue] Session ${shortId(sessionId)}: turn lock held >${LOCK_WAIT_TIMEOUT_MS / 1000}s — ` +
            `holder may be stuck on a broken DB connection. Skipping this drain trigger; ` +
            `the next natural trigger (user prompt or task completion) will retry.`
        );
        return;
      }

      if (!queueRetryScheduled.has(sessionId)) {
        queueRetryScheduled.add(sessionId);
        deferWithSessionQueueTenantScope(
          {
            db,
            config,
            sessionId,
            params,
            label: 'processNextQueuedTask retry',
          },
          async (retryParams) => {
            queueRetryScheduled.delete(sessionId);
            try {
              await processNextQueuedTask(sessionId, retryParams);
            } catch (error) {
              console.error(`❌ [Queue] Retry failed for session ${shortId(sessionId)}:`, error);
            }
          },
          (error) => {
            queueRetryScheduled.delete(sessionId);
            console.error(`❌ [Queue] Retry failed for session ${shortId(sessionId)}:`, error);
          }
        );
      } else {
        console.log(
          `⏭️  [Queue] Retry already scheduled for session ${shortId(sessionId)}, not queueing another`
        );
      }
      return;
    }

    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    sessionTurnLocks.set(sessionId, lockPromise);

    // Race the drain against a holder timeout. A half-open TCP connection can
    // keep spawnTaskExecutor waiting indefinitely on a DB query that never
    // completes on the Node.js side (statement_timeout only fires if Postgres
    // actually received the query). Releasing the lock after 30s lets waiting
    // prompts make progress; the background drain will eventually fail and DB
    // state will be reconciled by reconcileSessionPromptStateIfStuck.
    const HOLDER_TIMEOUT_MS = 30_000;
    try {
      await Promise.race([
        processNextQueuedTaskInternal(sessionId, params),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `processNextQueuedTaskInternal timed out for ${shortId(sessionId)} after ${HOLDER_TIMEOUT_MS / 1000}s`
                )
              ),
            HOLDER_TIMEOUT_MS
          )
        ),
      ]);
    } catch (err) {
      console.error(
        `❌ [Queue] processNextQueuedTask holder error for ${shortId(sessionId)}:`,
        err instanceof Error ? err.message : err
      );
    } finally {
      sessionTurnLocks.delete(sessionId);
      resolveLock();
    }
  }

  async function processNextQueuedTaskInternal(
    sessionId: SessionID,
    params: RouteParams
  ): Promise<void> {
    const taskRepo = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));
    const nextTask = await taskRepo.getNextQueued(sessionId);

    if (!nextTask) {
      taskQueueDebug(`📭 No queued tasks for session ${shortId(sessionId)}`);
      return;
    }

    // Recovery triggers carry trusted tenant routing but no request user. Restore
    // the durable enqueuer identity before entering hooked Session reads/repairs
    // so Session authorization applies exactly as it did at admission time.
    const userId = nextTask.metadata?.queued_by_user_id ?? nextTask.created_by;
    const userRepo = bindRepositoryToTenantUnitOfWork(db, new UsersRepository(db));
    const queuedByUser = userId ? await userRepo.findById(userId) : undefined;
    const taskParams: RouteParams = queuedByUser
      ? ({ ...params, user: queuedByUser } as RouteParams)
      : params;

    const queuedSession = await runWithTenantDatabaseScope(db, getCurrentTenantId(), () =>
      sessionsService.get(sessionId, taskParams)
    );
    const session = await reconcileSessionPromptStateIfStuck(queuedSession, taskRepo, taskParams);

    if (!sessionCanStartTask(session.status, session.ready_for_prompt)) {
      return;
    }

    // Re-read the task — defend against the case where it was already drained
    // by a concurrent caller, or removed by an admin via DELETE /tasks/:id.
    const stillQueued = await taskRepo.findById(nextTask.task_id);
    if (!stillQueued || stillQueued.status !== TaskStatus.QUEUED) {
      console.log(`⚠️  Queued task ${shortId(nextTask.task_id)} no longer queued, skipping`);
      return;
    }

    // spawnTaskExecutor handles the QUEUED → DISPATCHING claim (recomputes
    // message_range/git_state, writes the user-message row, appends to
    // session.tasks, spawns the executor). We pass the messageSource from
    // task.metadata so callback styling survives the queue → run hop.
    const persistedSource = nextTask.metadata?.source;
    const source = persistedSource === 'disco' ? persistedSource : undefined;
    const scheduledInitialTaskId = queuedSession.custom_context?.scheduled_run?.initial_task_id;
    const stableInitialMessageId = stableInitialMessageIdForTask(
      stillQueued,
      scheduledInitialTaskId === stillQueued.task_id
        ? (scheduledInitialTaskId as MessageID)
        : undefined
    );
    const admitted = await spawnTaskExecutor(
      stillQueued,
      {
        stream: true,
        messageSource: source,
        ...(stableInitialMessageId ? { stableInitialMessageId } : {}),
      },
      taskParams
    );
    if (admitted.status === TaskStatus.QUEUED) {
      taskQueueDebug(
        `⏸️  Queue head ${shortId(admitted.task_id)} remains queued after a lost/changed claim`
      );
      return;
    }
    console.log(
      `[task-queue] event=dispatched session_id=${JSON.stringify(sessionId)} task_id=${JSON.stringify(admitted.task_id)} status=${JSON.stringify(admitted.status)}`
    );
  }

  // Inject queue processor into sessions service.
  sessionsService.setQueueProcessor(async (sessionId: SessionID, params?: RouteParams) => {
    try {
      await processNextQueuedTask(sessionId, params || {});
    } catch (error) {
      console.error(`❌ [Sessions] Failed to process queued task:`, error);
    }
  });
}
