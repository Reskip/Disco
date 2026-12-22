import { requireDeploymentId } from '@disco/core/config';
import type { AuthenticatedParams } from '@disco/core/types';
import { probeDatabase, probePendingMigrations } from './health/db-probe.js';
import {
  authenticatedHealthDb,
  healthMigrations,
  healthStatus,
  publicHealthDb,
} from './health/payload.js';
import { registerHealthProbeRoutes } from './health/routes.js';
import type { RegisterRoutesContext } from './register-routes.js';
import { getUploadLimits } from './utils/upload.js';
export function registerSystemHealth({
  app,
  db,
  config,
  realtimeRuntime,
  DAEMON_VERSION,
  DAEMON_BUILD_INFO,
  DB_PATH,
  deployment,
  distributedWorkIdentity,
  resolvedSecurity,
}: RegisterRoutesContext) {
  // ============================================================================
  // Health endpoint
  // ============================================================================

  app.use('/health', {
    async find(params?: AuthenticatedParams) {
      // `/health` stays 200 always (pre-login UI fetches must not throw), so the
      // DB signal rides on `status`: ok | degraded. /readyz is the one that 503s.
      // Only { ok, latencyMs } is public; the raw error is authenticated-only below.
      const dbProbe = await probeDatabase(db);
      const publicResponse = {
        service: 'disco-daemon',
        deploymentId: requireDeploymentId(config),
        // Present only for daemons detached by `disco daemon start`. The CLI
        // compares this opaque ID with its local ownership record before it
        // sends a signal, preventing a stale/recycled PID from being killed.
        managedInstanceId: process.env.DISCO_MANAGED_DAEMON_INSTANCE_ID,
        status:
          healthStatus(dbProbe) === 'ok' && (!realtimeRuntime || realtimeRuntime.isReady())
            ? 'ok'
            : 'degraded',
        db: publicHealthDb(dbProbe),
        timestamp: Date.now(),
        version: DAEMON_VERSION,
        // Build identity for the version-sync banner (apps/disco-ui ConnectionStatus).
        // SHA precedence is resolved at startup — see setup/build-info.ts.
        // Tabs capture this SHA on first connect and prompt a refresh whenever
        // a later handshake reports a different value. 'dev' disables the check.
        buildSha: DAEMON_BUILD_INFO.sha,
        builtAt: DAEMON_BUILD_INFO.builtAt,
        auth: {
          requireAuth: true,
        },
        instance: {
          label: config.daemon?.instanceLabel,
          description: config.daemon?.instanceDescription,
        },
        realtime: realtimeRuntime
          ? { required: true, ready: realtimeRuntime.isReady() }
          : { required: false, ready: true },
        features: {
          // True when the daemon runs in a multi-user Unix isolation mode
          // (sandbox). UI hides "trust everyone on this instance"
          // surfaces when true. Server-side gates (e.g. ArtifactsService.
          // grantTrust) are the source of truth and reject regardless.
          multiUser: (config.execution?.unix_user_mode ?? 'simple') !== 'simple',
          // Tenant agentic-tool settings provide the authoritative availability gate.
          cursorSdk: true,
          uploadPolicy: getUploadLimits(),
        },
      };

      const isAuthenticated = params?.user !== undefined;

      if (isAuthenticated) {
        const dialect = process.env.DISCO_DB_DIALECT === 'postgresql' ? 'postgresql' : 'sqlite';
        let databaseInfo: { dialect: string; url?: string; path?: string };

        if (dialect === 'postgresql') {
          const maskedUrl = DB_PATH.replace(/:([^:@]+)@/, ':****@');
          databaseInfo = { dialect, url: maskedUrl };
        } else {
          databaseInfo = { dialect, path: DB_PATH };
        }

        // Diagnostic only; not in the public payload, doesn't gate readiness.
        // Gated behind auth like the rest of this block (any authenticated
        // user, matching the existing `database`/`execution` fields below —
        // not admin-only).
        const migrations = await probePendingMigrations(db);

        return {
          ...publicResponse,
          // Full DB probe detail, including the raw error, is authenticated-only
          // (never in the public payload).
          db: authenticatedHealthDb(dbProbe),
          migrations: healthMigrations(migrations),
          database: databaseInfo,
          auth: {
            ...publicResponse.auth,
            user: params?.user?.username,
            role: params?.user?.role,
          },
          encryption: {
            enabled: !!process.env.DISCO_MASTER_SECRET,
            method: process.env.DISCO_MASTER_SECRET ? 'AES-256-GCM' : null,
          },
          mcp: {
            enabled: config.daemon?.mcpEnabled !== false,
          },
          // Execution mode surfaced so admins can confirm which security tier
          // the daemon booted under. Docker env overrides (DISCO_SET_RBAC_FLAG,
          // DISCO_SET_UNIX_MODE) are written into ~/.disco/config.yaml by the
          // entrypoint before boot, so `config.execution` reflects them.
          execution: {
            unixUserMode: config.execution?.unix_user_mode ?? 'simple',
          },
          deployment: {
            mode: deployment.mode,
            ...(deployment.mode === 'ha'
              ? {
                  // @disco/core's source owns these fields. The daemon package's
                  // no-build typecheck can temporarily see the previous core
                  // dist declaration while watch mode catches up.
                  supportProfile: (deployment as typeof deployment & { supportProfile: string })
                    .supportProfile,
                  capabilities: (
                    deployment as typeof deployment & {
                      capabilities: Record<string, boolean>;
                    }
                  ).capabilities,
                }
              : {}),
            instanceId: distributedWorkIdentity.instanceId,
            bootId: distributedWorkIdentity.bootId,
            realtime: realtimeRuntime?.health() ?? { required: false, ready: true },
          },
          // Resolved security posture — admins can confirm in Settings → About
          // which CSP/CORS policy the daemon booted with, without tailing logs
          // or reading response headers by hand. Keep the shape tight: the
          // full CSP header value is the one piece operators actually need
          // when debugging a blocked resource.
          security: {
            csp: {
              enabled: !resolvedSecurity.csp.disabled,
              reportOnly: resolvedSecurity.csp.reportOnly,
              reportUri: resolvedSecurity.csp.reportUri,
              header: resolvedSecurity.csp.headerValue,
            },
            cors: {
              mode: resolvedSecurity.cors.mode,
              credentials: resolvedSecurity.cors.credentials,
              originCount: resolvedSecurity.cors.origins.length,
            },
          },
        };
      }

      return publicResponse;
    },
  });

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const healthService = app.service('health') as any;
  healthService.docs = {
    description: 'Health check endpoint (always public)',
    security: [],
  };

  // Liveness (/livez) and readiness (/readyz) probes — see health/routes.ts.
  registerHealthProbeRoutes(app, db, [
    ...(realtimeRuntime ? [{ name: 'redis', isReady: () => realtimeRuntime.isReady() }] : []),
  ]);
}
