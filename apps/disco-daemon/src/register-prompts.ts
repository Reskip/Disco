import {
  assertTenantWritable,
  bindRepositoryToTenantUnitOfWork,
  generateId,
  getCurrentTenantId,
  runWithTenantDatabaseScope,
  shortId,
  TaskRepository,
} from '@disco/core/db';
import { BadRequest, Conflict, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type { MessageID, MessageSource, SessionID, Task, UUID } from '@disco/core/types';
import {
  isTaskExecuting,
  isTaskPendingDispatch,
  ROLES,
  SessionStatus,
  TaskStatus,
} from '@disco/core/types';
import { latestWidgetPlan } from './home-widgets/confirmation.js';
import type { RegisterRoutesContext, RouteBindings, RouteParams } from './register-routes.js';
import type { SessionTurns } from './register-turns.js';
import { requireActiveAgenticTool } from './utils/agentic-tool-runtime.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import {
  buildPromptTaskMetadata,
  type InternalPromptTaskMetadataInput,
} from './utils/prompt-task-metadata.js';
import { assertSessionOwnedByActor } from './utils/session-authorization.js';
import { sessionCanStartTask } from './utils/session-task-state.js';
import { findActiveTasksForSession } from './utils/session-tasks.js';
import { withSessionTurnLock } from './utils/session-turn-lock.js';
import { normalizeMessageSource, runExistingTask } from './utils/task-runner.js';
import { isAgenticToolEnabledForTenant } from './utils/tenant-agentic-tool-validation.js';
export function registerPromptRoutes(
  { app, db, requireAuth, sessionsService }: RegisterRoutesContext,
  {
    registerAuthenticatedRoute,
    registerLongAuthenticatedRoute,
    tasksService,
    deferInFreshTenantScope,
  }: RouteBindings,
  {
    sessionTurnLocks,
    reconcileSessionPromptStateIfStuck,
    spawnTaskExecutor,
    reconcileStableInitialUserMessage,
  }: SessionTurns
) {
  // ============================================================================
  // Prompt endpoint
  // ============================================================================

  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/prompt',
    {
      async create(
        data: {
          prompt: string;
          permissionMode?: import('@disco/core/types').PermissionMode;
          stream?: boolean;
          steer?: boolean;
          widgetPlanId?: string;
          messageSource?: MessageSource;
          /**
           * Internal-only task metadata merged onto the queued/created task.
           * Used by daemon callers (e.g. widget submissions) to stamp
           * traceability fields like `system_authored` / `widget_id`.
           * External transports are rejected, and the metadata builder also
           * strips every internal field defensively for untrusted callers.
           */
          metadata?: InternalPromptTaskMetadataInput;
          /**
           * Internal-only stable task identity for idempotent producers such
           * as the scheduler. External callers may not set this field.
           */
          idempotencyTaskId?: UUID;
        },
        params: RouteParams
      ) {
        console.log(
          `📨 [Daemon] Prompt request for session ${params.route?.id ? shortId(params.route.id) : 'unknown'}`
        );
        console.log(`   Permission mode: ${data.permissionMode || 'not specified'}`);
        console.log(`   Streaming: ${data.stream !== false}`);
        console.log(`   Message source: ${data.messageSource || 'not specified'}`);

        let id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!data.prompt) throw new Error('Prompt required');
        if (data.idempotencyTaskId && params.provider) {
          throw new Forbidden('idempotencyTaskId is internal-only');
        }
        if (data.metadata !== undefined && params.provider) {
          throw new Forbidden('Task metadata is internal-only');
        }
        const promptTenantId = getCurrentTenantId();
        if (!promptTenantId) throw new Error('Missing active tenant context for prompt admission');
        await runWithTenantDatabaseScope(db, promptTenantId, (tenantDb) =>
          assertTenantWritable(tenantDb, promptTenantId)
        );

        // Derive external provenance server-side. Only provider-less,
        // daemon-internal producers may preserve an explicit gateway source.
        const messageSource = normalizeMessageSource(data.messageSource, params);
        if (messageSource !== data.messageSource && data.messageSource !== undefined) {
          console.warn(
            `[Daemon] Ignored caller-supplied messageSource: ${data.messageSource}; using ${messageSource ?? 'no source'}`
          );
        }

        const requestedSessionId = id;
        let session = await runWithTenantDatabaseScope(db, promptTenantId, () =>
          sessionsService.get(requestedSessionId, params)
        );
        id = session.session_id;
        const taskRepo = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));

        // Admission uses direct Session ownership. Repository/Branch sharing
        // never grants one Disco user access to another user's conversation.
        const isInternalPrompt = !params.provider;
        const isPromptServiceAccount =
          (params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount === true;
        if (!isInternalPrompt && !isPromptServiceAccount) {
          assertSessionOwnedByActor(params.user, session);
        }

        // The ID only binds a human reply to the proposal visible in that tab.
        // A proposal may have changed while the composer was open.
        const planReply: { widget_plan_id?: string } =
          !isInternalPrompt &&
          !isPromptServiceAccount &&
          session.custom_context?.homeWidgetId &&
          session.created_by === params.user?.user_id &&
          typeof data.widgetPlanId === 'string' &&
          data.widgetPlanId
            ? { widget_plan_id: data.widgetPlanId }
            : {};
        if (planReply.widget_plan_id) {
          const latest = await runWithTenantDatabaseScope(db, promptTenantId, (tx) =>
            latestWidgetPlan(tx, session.session_id)
          );
          if (latest?.id !== planReply.widget_plan_id) {
            throw new Conflict('方案已更新，请查看最新消息后再回复。');
          }
          if (latest.status !== 'pending') delete planReply.widget_plan_id;
        }

        const reconcileDurablyDispatchedTask = async (): Promise<Task | null> => {
          if (!data.idempotencyTaskId) return null;
          const prior = await taskRepo.findById(data.idempotencyTaskId);
          if (!prior) return null;
          if (prior.session_id !== id) {
            throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
          }
          const expectedCreator = params.user?.user_id ?? session.created_by;
          if (prior.created_by !== expectedCreator || prior.full_prompt !== data.prompt) {
            throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
          }
          if (isTaskPendingDispatch(prior)) return null;

          await reconcileStableInitialUserMessage(
            prior,
            params,
            prior.metadata?.initial_message_id ?? (data.idempotencyTaskId as MessageID)
          );
          return prior;
        };

        // Scheduled recovery is reconciliation, not a fresh launch admission,
        // once its stable Task has crossed the durable dispatch fence. Return
        // that Task before consulting mutable tool/preset/user configuration.
        const durableTask = await reconcileDurablyDispatchedTask();
        if (durableTask) return durableTask;

        try {
          const activeAgenticTool = requireActiveAgenticTool(session.agentic_tool);
          if (!(await isAgenticToolEnabledForTenant(db, promptTenantId, activeAgenticTool))) {
            throw new Forbidden(`${activeAgenticTool} is disabled for this workspace`);
          }
          session = await runWithTenantDatabaseScope(db, promptTenantId, () =>
            sessionsService.materializeAgenticToolPreset(session, params)
          );
          if (
            session.agentic_tool_preset_id &&
            data.permissionMode !== undefined &&
            data.permissionMode !== session.permission_config?.mode
          ) {
            throw new Forbidden('Preset-backed sessions cannot override permission mode per task');
          }
        } catch (error) {
          // Another daemon can cross the dispatch fence between the first
          // stable-Task read and launch admission. Re-check before surfacing a
          // mutable configuration failure; the winner no longer needs launch.
          const concurrentlyDurableTask = await reconcileDurablyDispatchedTask();
          if (concurrentlyDurableTask) return concurrentlyDurableTask;
          throw error;
        }

        if (data.steer) {
          if (session.agentic_tool !== 'codex') {
            throw new BadRequest('追加提示目前仅支持正在运行的 Codex 会话');
          }
          if (!params.user?.user_id) {
            throw new NotAuthenticated('Authentication required to steer a session');
          }
          const steeringUserId = params.user.user_id;

          const steeringResult = await withSessionTurnLock(
            sessionTurnLocks,
            id as SessionID,
            async () => {
              const lockedSession = await runWithTenantDatabaseScope(db, promptTenantId, () =>
                sessionsService.get(id, params)
              );
              if (lockedSession.status === SessionStatus.STOPPING) {
                throw new Conflict('当前任务正在停止，无法追加提示');
              }

              const activeTask = (
                await findActiveTasksForSession(app, id as SessionID, params)
              ).find((task) => task.status !== TaskStatus.STOPPING);
              if (!activeTask) {
                // The task may have crossed its terminal boundary after the UI
                // rendered the non-interrupting hint state but before this
                // request acquired the session lock. Treat that race as a new
                // turn instead of failing a perfectly valid user message.
                return null;
              }

              const hint = {
                hint_id: generateId(),
                message_id: generateId() as MessageID,
                prompt: data.prompt,
                created_at: new Date().toISOString(),
                created_by: steeringUserId,
                ...planReply,
              };
              let patched: Task;
              try {
                patched = (await tasksService.patch(
                  activeTask.task_id,
                  {
                    metadata: {
                      ...activeTask.metadata,
                      steering_hints: [...(activeTask.metadata?.steering_hints ?? []), hint],
                    },
                  },
                  // This route has already authenticated the user and verified
                  // prompt access. Publish the server-owned metadata mutation as
                  // an internal call so the external task-write guard continues
                  // to reject arbitrary client patches.
                  { ...params, provider: undefined }
                )) as Task;
              } catch (error) {
                // Completion does not take the process-local Session turn lock.
                // If it won between the active-task read and metadata patch,
                // fall through to ordinary prompt admission. Preserve genuine
                // patch failures while another Task still owns the turn.
                const stillActive = (
                  await findActiveTasksForSession(app, id as SessionID, params)
                ).some((task) => task.status !== TaskStatus.STOPPING);
                if (!stillActive) return null;
                throw error;
              }

              if (!isTaskExecuting(patched) || patched.status === TaskStatus.STOPPING) {
                // The terminal write won concurrently. The user text must not
                // disappear into metadata that no executor can consume; admit
                // it below as a fresh Task instead.
                return null;
              }

              emitServiceEvent(app, {
                path: 'tasks',
                event: 'steering_requested',
                data: patched,
                id: patched.task_id,
                method: 'patch',
                params,
              });

              return {
                success: true,
                taskId: patched.task_id,
                status: patched.status,
                streaming: true,
                queued: false,
                steered: true,
                messageId: hint.message_id,
              };
            },
            { waiterTimeoutMs: 30_000 }
          );
          if (steeringResult) return steeringResult;
        }

        // Auto-unarchive on prompt
        if (session.archived) {
          console.log(
            `📦 [Prompt] Auto-unarchiving session ${shortId(id)} (was archived: ${session.archived_reason || 'unknown reason'})`
          );
          session = (await runWithTenantDatabaseScope(db, promptTenantId, () =>
            sessionsService.patch(id, { archived: false, archived_reason: undefined }, params)
          )) as typeof session;
        }

        if (session.status === SessionStatus.STOPPING) {
          throw new Error('Cannot send prompt: session is currently stopping');
        }

        // Every prompt first takes one durable queue position. The subsequent
        // Session+Task database claim decides whether this Task leaves the
        // queue immediately or remains queued. This avoids a split
        // read-session/create-CREATED race: two daemons can admit concurrently,
        // but only the durable head can claim the idle Session.
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to prompt a session');
        }
        const createdBy = params.user.user_id;

        return await withSessionTurnLock(
          sessionTurnLocks,
          id as SessionID,
          async () => {
            let lockedSession = await runWithTenantDatabaseScope(db, promptTenantId, () =>
              sessionsService.get(id, params)
            );
            if (lockedSession.status === SessionStatus.STOPPING) {
              // The earlier STOPPING check was against pre-lock state — re-check
              // here so a session that entered STOPPING while we waited for our
              // turn doesn't accept a prompt.
              throw new Error('Cannot send prompt: session is currently stopping');
            }
            lockedSession = await reconcileSessionPromptStateIfStuck(
              lockedSession,
              taskRepo,
              params
            );

            const prior = data.idempotencyTaskId
              ? await taskRepo.findById(data.idempotencyTaskId)
              : null;
            if (prior && prior.session_id !== id) {
              throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
            }

            const taskMetadata = buildPromptTaskMetadata(data.metadata, messageSource, createdBy, {
              trustedInternalMetadata: !params.provider,
            });
            Object.assign(taskMetadata, planReply);
            if (data.idempotencyTaskId) {
              taskMetadata.initial_message_id = data.idempotencyTaskId as MessageID;
            }
            if (params._taskCompletionCallback) {
              taskMetadata.completion_callback = params._taskCompletionCallback;
            }
            const task = await taskRepo.createPending({
              task_id: data.idempotencyTaskId,
              session_id: id as SessionID,
              full_prompt: data.prompt,
              created_by: createdBy,
              status: TaskStatus.QUEUED,
              metadata: Object.keys(taskMetadata).length > 0 ? taskMetadata : undefined,
            });
            await tasksService.autoTitleSession(task, params);

            if (!prior) {
              // Repository admission bypasses TasksService.create. Publish the
              // entity before its possible patched/dispatch event so reactive
              // clients observe a coherent lifecycle.
              emitServiceEvent(app, {
                path: 'tasks',
                event: 'created',
                data: task,
                params,
                id: task.task_id,
              });
            }

            const admitted = await spawnTaskExecutor(
              task,
              {
                permissionMode: data.permissionMode,
                stream: data.stream !== false,
                messageSource,
                ...(data.idempotencyTaskId
                  ? { stableInitialMessageId: data.idempotencyTaskId as MessageID }
                  : {}),
              },
              params
            );

            if (admitted.status === TaskStatus.QUEUED) {
              console.log(
                `📬 [Prompt] Queued task for session ${shortId(id)} at position ${admitted.queue_position} ` +
                  `(observed session status: ${lockedSession.status})`
              );
              emitServiceEvent(app, { path: 'tasks', event: 'queued', data: admitted, params });

              // Immediate triggers are a latency hint. Durable all-daemon
              // discovery remains the recovery path if this process dies or
              // another claim changes the Session after our observation.
              deferInFreshTenantScope(params, async () => {
                try {
                  await sessionsService.triggerQueueProcessing(id as SessionID, params);
                } catch (error) {
                  console.error(`❌ [Prompt] Failed to trigger queued Task processing:`, error);
                }
              });
            }

            // Uniform response: QUEUED means durable wait; DISPATCHING/RUNNING
            // means this or another daemon already won the launch claim.
            return admitted;
          },
          { waiterTimeoutMs: 30_000 }
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'execute prompts' },
    },
    requireAuth
  );

  // ============================================================================
  // Task run endpoint
  //
  // Explicit executor trigger for an already-created task. Lets pure-REST
  // harnesses (Python, Go, shell+curl — anything without an MCP client) drive
  // the executor by POSTing a Task row first (`POST /tasks`) and then poking
  // it awake here. Wraps `spawnTaskExecutor` via `runExistingTask` (status
  // revalidation) under `withSessionTurnLock` — the same shared session-level
  // mutex that `/sessions/:id/prompt`'s idle branch and the queue drainer
  // also acquire — so the on-the-wire effect is identical to "create a task
  // and run it now."
  //
  // Only CREATED tasks on IDLE sessions are accepted. QUEUED tasks are
  // rejected with a hint to wait for the queue drainer (running them out of
  // order would violate the queue-position invariant); busy sessions are
  // rejected with a hint to use `POST /sessions/:id/prompt` (which owns the
  // atomic create-and-queue path). Splitting the two responsibilities keeps
  // this endpoint a narrow "run this thing now" trigger.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/run',
    {
      async create(
        data: {
          permissionMode?: import('@disco/core/types').PermissionMode;
          stream?: boolean;
          messageSource?: MessageSource;
        },
        params: RouteParams
      ) {
        const taskId = params.route?.id;
        if (!taskId) throw new BadRequest('Task ID required');

        const taskRepo = new TaskRepository(db);
        const task = await taskRepo.findById(taskId);
        if (!task) {
          throw new NotFound(`Task ${taskId} not found`);
        }

        // Only CREATED tasks may be triggered. QUEUED tasks must drain in
        // queue-position order via the queue processor — running them out of
        // order would violate the invariant documented in
        // `context/concepts/task-queueing.md`. Terminal/in-flight states are
        // rejected so the caller doesn't try to revive a finished task or
        // race a live executor.
        if (task.status !== TaskStatus.CREATED) {
          const hint =
            task.status === TaskStatus.QUEUED
              ? `Queued tasks drain automatically in queue-position order ` +
                `when the session becomes idle — wait for it, or stop the ` +
                `currently running task to free the queue.`
              : `Only 'created' tasks may be triggered.`;
          throw new Conflict(
            `Task ${shortId(taskId)} cannot be run: status is '${task.status}'. ${hint}`
          );
        }

        // Direct Session ownership is the execution boundary. Internal daemon
        // calls and the scoped executor service account retain their narrow
        // bypass; ordinary users may only run their own Session's tasks.
        const isInternalCall = !params.provider;
        const isServiceAccount =
          (params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount === true;
        if (task.session_id && !isInternalCall && !isServiceAccount) {
          const session = await sessionsService.get(task.session_id, params);
          assertSessionOwnedByActor(params.user, session);
        }

        // The local lock coalesces same-process contenders. The repository's
        // Session-first dispatch claim is authoritative against other daemons
        // and also refuses to jump a durable prompt queue.
        return await withSessionTurnLock(
          sessionTurnLocks,
          task.session_id,
          async () => {
            // Re-read session state inside the lock — it may have flipped to
            // RUNNING while we waited for our turn.
            const session = await reconcileSessionPromptStateIfStuck(
              await sessionsService.get(task.session_id, params),
              taskRepo,
              params,
              { ignoredTaskIds: [task.task_id] }
            );

            if (session.status === SessionStatus.STOPPING) {
              throw new BadRequest('Cannot run task: session is currently stopping');
            }
            if (!sessionCanStartTask(session.status, session.ready_for_prompt)) {
              throw new Conflict(
                `Cannot run task ${shortId(taskId)}: session is '${session.status}'. ` +
                  `To enqueue a prompt on a busy session, POST to /sessions/:id/prompt instead — ` +
                  `it creates and queues a task atomically.`
              );
            }

            const result = await runExistingTask(
              task,
              {
                permissionMode: data.permissionMode,
                stream: data.stream !== false,
                messageSource: normalizeMessageSource(data.messageSource, params),
              },
              params,
              {
                findTaskById: (id) => taskRepo.findById(id),
                spawnFn: spawnTaskExecutor,
              }
            );
            if (result.status === TaskStatus.CREATED) {
              throw new Conflict(
                `Cannot run task ${shortId(taskId)}: another Task or queued prompt owns the Session turn.`
              );
            }
            return result;
          },
          { waiterTimeoutMs: 30_000 }
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'execute prompts' },
    },
    requireAuth
  );

  // ============================================================================
  // Spawn-subsession prompt endpoint
  //
  // Renders the bundled spawn-subsession meta-prompt server-side and forwards
  // it to /sessions/:id/prompt in a single round-trip. Clients send raw
  // `{userPrompt, config}` instead of doing the render-then-prompt dance.
  // The daemon owns the meta-prompt template, so the UI bundle stays
  // Handlebars-free.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/spawn-prompt',
    {
      async create(
        data: {
          userPrompt?: string;
          /**
           * Permission mode for the *parent* session's prompt. The spawn
           * config's `permissionMode` (child's intended mode) is rendered into
           * the meta-prompt; this field governs how the parent prompt is sent.
           */
          parentPermissionMode?: import('@disco/core/types').PermissionMode;
          // Remaining fields are spawn-subsession context (incl. the *child*
          // session's permissionMode/modelConfig/etc) — see
          // `SpawnSubsessionContext` in @disco/core for the shape.
          [key: string]: unknown;
        },
        params: RouteParams
      ) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (typeof data?.userPrompt !== 'string') {
          throw new BadRequest('userPrompt (string) is required');
        }

        const { renderSpawnSubsessionPrompt } = await import(
          '@disco/core/templates/spawn-subsession-template'
        );
        // Render the meta-prompt against the child-session config (the rest
        // of `data`). `parentPermissionMode` is intentionally excluded — it's
        // the parent's send-mode, not part of the template.
        const { parentPermissionMode, ...spawnContext } = data;
        const metaPrompt = renderSpawnSubsessionPrompt(
          spawnContext as unknown as import('@disco/core/templates/spawn-subsession-template').SpawnSubsessionContext
        );

        const promptService = app.service('/sessions/:id/prompt');
        return promptService.create(
          { prompt: metaPrompt, permissionMode: parentPermissionMode, messageSource: 'disco' },
          { ...params, route: { id } }
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'send spawn-subsession prompts' },
    },
    requireAuth
  );
}
