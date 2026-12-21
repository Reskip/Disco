import { resolveDiscoUserWorkspaceDirectory } from '@disco/core';

import { resolveDeploymentAgenticToolPolicy } from '@disco/core/config';
import {
  getCurrentTenantId,
  runWithoutTenantDatabaseScope,
  runWithTenantDatabaseScope,
  shortId,
  UsersRepository,
} from '@disco/core/db';
import type { AuthenticatedParams, MessageSource, SessionID, UserID } from '@disco/core/types';
import { TaskStatus } from '@disco/core/types';
import type { UnixUserMode } from '@disco/core/unix';
import type { SessionsServiceImpl, TasksServiceImpl } from './declarations.js';
import { markExecutorProcessExited, trackExecutorProcess } from './executor-tracking.js';
import { assertHaTaskPermissionSupported } from './ha-support.js';
import type { RegisterServicesContext } from './register-services.js';
import { resolveCodexSkillRuntimeEntries } from './services/codex-skills.js';
import { prepareSessionForExecutorStart } from './services/executor-startup.js';
import { requestExecutorTermination } from './termination-coordinator.js';
import { appendSystemMessage } from './utils/append-system-message.js';
import { resolveOwnerHomeStore, resolveSandboxStoragePaths } from './utils/sandbox-context.js';
import { type SpawnExecutorOptions, spawnExecutor } from './utils/spawn-executor.js';
import { classifyExecutorExit } from './utils/task-launch-state.js';
// ============================================================================
// Execute Handler (spawns executor processes)
// ============================================================================

export function createExecuteHandler(
  ctx: RegisterServicesContext,
  sessionsService: SessionsServiceImpl,
  sessionTokenService: import('./services/session-token-service.js').SessionTokenService
) {
  const { db, app, config, daemonUrl } = ctx;
  const deploymentAgenticToolPolicy = resolveDeploymentAgenticToolPolicy(config);
  return async (
    sessionId: string,
    data: {
      taskId: string;
      prompt: string;
      permissionMode?: import('@disco/core/types').PermissionMode;
      stream?: boolean;
      messageSource?: MessageSource;
    },
    // biome-ignore lint/suspicious/noExplicitAny: FeathersJS params type varies by context
    params: any
  ) => {
    const tenantId = getCurrentTenantId();
    const session = await prepareSessionForExecutorStart(
      db,
      sessionsService,
      sessionId,
      params,
      deploymentAgenticToolPolicy
    );
    assertHaTaskPermissionSupported(ctx.deployment, {
      session,
      requestedMode: data.permissionMode,
    });
    const userId = (params as AuthenticatedParams).user?.user_id as UserID | undefined;
    if (
      session.agentic_tool_preset_id &&
      data.permissionMode !== undefined &&
      data.permissionMode !== session.permission_config?.mode
    ) {
      throw new Error('Preset-backed sessions cannot override permission mode per task');
    }
    if (session.agentic_tool !== 'codex') {
      throw new Error('此会话的执行引擎已停用，仍可查看历史记录。');
    }

    // Generate session token for executor authentication
    const appWithExecutor = app as unknown as {
      sessionTokenService?: import('./services/session-token-service.js').SessionTokenService;
    };
    if (!appWithExecutor.sessionTokenService) {
      throw new Error('Session token service not initialized');
    }
    // Hook chain enforces auth before we get here.
    const sessionToken = await appWithExecutor.sessionTokenService.generateToken(
      sessionId,
      (params as AuthenticatedParams).user!.user_id,
      {
        taskId: data.taskId,
        // Executor JWTs authenticate on every daemon API call over the runtime
        // connection, so low per-call max-use limits make normal execution
        // fail after startup. Keep expiry + revocation for these scoped runtime
        // credentials; reconnect reuses the same token and does not consume a
        // separate connection allowance. Bounded tokens retain per-validation
        // use counting for compatibility.
        maxUses: -1,
      }
    );

    const taskId = data.taskId;

    // The Session row is the execution authority. Its working directory is
    // stamped at creation time from either `standalone/<session-id>` or the
    // selected Agent workspace.
    const sandboxCfg = config.execution?.sandbox;
    const cwd = session.working_directory?.trim();
    if (!cwd) {
      throw new Error(`Session ${sessionId} has no working directory`);
    }
    const sandboxStorage =
      sandboxCfg?.enabled === true ? resolveSandboxStoragePaths(config, tenantId) : undefined;
    if (sandboxCfg?.enabled === true && !session.created_by) {
      throw new Error(
        `Sandboxed Session ${sessionId} has no owner; refusing to expose an unscoped workspace.`
      );
    }
    const sandboxUserWorkspaceRoot =
      sandboxStorage && session.created_by
        ? resolveDiscoUserWorkspaceDirectory(sandboxStorage.worktreesRoot, session.created_by)
        : undefined;

    // Per-owner home store for `sandbox.home_mode: per_user` — a private,
    // persistent home overlaid at the passwd home inside the sandbox. Keyed by
    // the SESSION OWNER (not the prompter): the home carries the owner's tool
    // auth/state, so prompting another user's session runs against the owner's
    // home. The SOURCE is the owner's `filesystem_home`
    // if set (the migration points it at their existing /home/<user> so no files
    // move), else the canonical store (see resolveOwnerHomeStore). Only computed
    // when the mode is active — and FAIL CLOSED if the owner can't be resolved.
    let sandboxHomeStore: string | undefined;
    if (sandboxCfg?.enabled === true && sandboxCfg?.home_mode === 'per_user') {
      if (!session.created_by) {
        throw new Error(
          'sandbox home_mode=per_user requires a resolvable session owner; refusing to spawn ' +
            'with a shared home (fail closed).'
        );
      }
      const ownerFilesystemHome = await runWithTenantDatabaseScope(db, tenantId, (tenantDb) =>
        new UsersRepository(tenantDb)
          .findById(session.created_by as string)
          .then((u) => u?.filesystem_home?.trim() || undefined)
      );
      sandboxHomeStore = resolveOwnerHomeStore({
        config,
        tenantId,
        ownerUserId: session.created_by,
        filesystemHome: ownerFilesystemHome,
      });
    }

    // Resolve the optional delegated home key reported to an external launcher.
    // Local execution always runs as the daemon user.
    const { resolveDelegatedHomeKey } = await import('@disco/core/unix');

    const unixUserMode = (config.execution?.unix_user_mode ?? 'simple') as UnixUserMode;
    const sessionUnixUser = session.unix_username;

    const delegatedHomeKeyResolution = resolveDelegatedHomeKey({
      mode: unixUserMode,
      executionHomeKey: sessionUnixUser,
    });

    const effectivePermissionMode =
      data.permissionMode || session.permission_config?.mode || undefined;
    const permissionModeForPayload =
      effectivePermissionMode === 'default' ? undefined : effectivePermissionMode;

    // Resolve user environment variables
    const { createUserProcessEnvironment } = await import('@disco/core/config');
    const executorEnv = await runWithTenantDatabaseScope(db, tenantId, async (tenantDb) => {
      // Provider connections are resolved once by the executor through the
      // task-scoped daemon API. Generic process environment never carries them.
      return createUserProcessEnvironment(userId, tenantDb, undefined, sessionId as SessionID);
    });
    if (session.agentic_tool === 'codex') {
      executorEnv.DISCO_CODEX_SKILLS_CONFIG = JSON.stringify(
        await runWithTenantDatabaseScope(db, tenantId, (tenantDb) =>
          resolveCodexSkillRuntimeEntries(tenantDb, {
            ownerUserId: session.created_by ?? '',
            agentId: session.agent_id ?? undefined,
          })
        )
      );
    }

    // Validate required user environment variables
    const requiredUserEnvVars = config.execution?.required_user_env_vars;
    if (requiredUserEnvVars && requiredUserEnvVars.length > 0) {
      const missingVars = requiredUserEnvVars.filter((v: string) => !executorEnv[v]);
      if (missingVars.length > 0) {
        const missingList = missingVars.map((v: string) => `\`${v}\``).join(', ');
        const errorContent = [
          `**Missing required environment variables:** ${missingList}`,
          '',
          'Your administrator requires these variables to be set before running prompts.',
          '',
          `**To fix:** Click your user avatar (top-right) → **Settings** → **Environment Variables**, then add values for: ${missingList}`,
          '',
          'This is a one-time setup — once configured, this message will not appear again.',
        ].join('\n');
        await runWithTenantDatabaseScope(db, tenantId, (_tenantDb) =>
          appendSystemMessage({
            app,
            db,
            sessionId,
            taskId: data.taskId,
            content: errorContent,
            contentPreview: `Missing required env vars: ${missingVars.join(', ')}`,
          })
        );
        throw new Error(`Missing required environment variables: ${missingVars.join(', ')}`);
      }
    }

    executorEnv.DAEMON_URL = daemonUrl;

    // Build executor payload
    const executorPayload = {
      command: 'prompt' as const,
      sessionToken,
      daemonUrl,
      env: executorEnv,
      params: {
        sessionId,
        taskId,
        prompt: data.prompt,
        tool: session.agentic_tool,
        permissionMode: permissionModeForPayload as 'ask' | 'auto' | 'allow-all' | undefined,
        cwd,
        messageSource: data.messageSource,
        sandboxHomeStore,
        sandboxUserWorkspaceRoot,
      },
    };

    const logPrefix = `[Executor ${shortId(sessionId)}]`;

    let localExecutorPid: number | undefined;
    const executorOptions: SpawnExecutorOptions = {
      delegatedHomeKey: delegatedHomeKeyResolution.delegatedHomeKey || undefined,
      preparedEnv: executorEnv,
      logPrefix,
      templateVariables: {
        session_id: sessionId,
        task_id: taskId,
        agent_id: session.agent_id ?? undefined,
        workspace_path: cwd,
        user_id: userId,
      },
      onSpawn: (child, spawnContext) => {
        if (spawnContext.mode === 'local' && child.pid) {
          localExecutorPid = child.pid;
          trackExecutorProcess(
            {
              sessionId,
              taskId,
              pid: child.pid,
            },
            app
          );
          console.log(`${logPrefix} PID: ${child.pid}`);
        }
      },
      onExit: async (code, spawnContext) => {
        console.log(`${logPrefix} Exited with code ${code}`);

        if (spawnContext.mode === 'local') {
          markExecutorProcessExited(sessionId, localExecutorPid, app);
        }

        let templatedLauncherAbsenceVerified = false;
        if (spawnContext.mode === 'templated') {
          const disposition = classifyExecutorExit({
            mode: spawnContext.mode,
            code,
            nonzeroMayHaveDispatched:
              config.execution?.executor_command_nonzero_may_have_dispatched === true,
          });
          if (disposition !== 'authoritative') {
            if (disposition === 'ambiguous') {
              try {
                await (
                  app.service('tasks') as unknown as TasksServiceImpl
                ).recordExecutorStartupWarning(
                  taskId,
                  `Executor launcher exited with code ${code ?? 'unknown'}, but configuration says remote work may have been dispatched.`,
                  { ...params, provider: undefined }
                );
              } catch (error) {
                console.warn(`${logPrefix} Failed to record ambiguous launcher exit:`, error);
              }
            }
            console.log(
              `${logPrefix} Launcher exit is passive; awaiting remote executor lifecycle`
            );
            return;
          }
          templatedLauncherAbsenceVerified = true;
        }

        try {
          const termination = await requestExecutorTermination({
            app,
            taskId,
            cause: 'heartbeat_lost',
            errorMessage: `Executor exited unexpectedly with code ${code ?? 'unknown'}.`,
            params,
            // Missing a local process handle is never absence proof. A
            // configured authoritative templated-launcher failure is the one
            // launch path that can prove no remote executor was created.
            absenceVerified: templatedLauncherAbsenceVerified,
            sdkFailure: {
              reason: 'heartbeat_lost',
              detected_at: new Date().toISOString(),
              tool: session.agentic_tool,
              termination: 'requested',
            },
            // A remote executor may connect while its launcher is exiting.
            // Resolve that race only at the row-locked claim.
            ...(spawnContext.mode === 'templated'
              ? {
                  expectedStatus: TaskStatus.DISPATCHING,
                  requireExecutorDisconnected: true,
                }
              : {}),
          });
          if (termination.status === 'condition_changed') {
            console.log(`${logPrefix} Connected executor won the launcher-exit race`);
            return;
          }
        } catch (error) {
          console.error(`❌ [Executor] Failed to coordinate executor exit:`, error);
        }

        // Launcher callbacks can outlive the tenant transaction that spawned
        // them. Leave any inherited DB scope before opening the fresh
        // tenant scope derived from the verified token claim.
        await runWithoutTenantDatabaseScope(() =>
          appWithExecutor.sessionTokenService?.revokeToken(sessionToken)
        );
      },
    };

    spawnExecutor(executorPayload, executorOptions);

    return {
      success: true,
      taskId: taskId,
      status: 'running',
      streaming: data.stream !== false,
    };
  };
}
