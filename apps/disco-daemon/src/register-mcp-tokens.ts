import {
  isPostgresDatabaseHandle,
  MCPServerRepository,
  SessionMCPServerRepository,
  UserMCPOAuthTokenRepository,
  UsersRepository,
} from '@disco/core/db';
import { Forbidden, NotAuthenticated } from '@disco/core/feathers';
import type { AuthenticatedParams, MCPServerID, SessionID, UserID } from '@disco/core/types';
import { hasMinimumRole, ROLES } from '@disco/core/types';
import type { OAuthFlows } from './mcp-oauth-flows.js';
import { runInOAuthTenantScope, runInOAuthTenantWriteScope } from './oauth-auth-helpers.js';
import type { RegisterServicesContext } from './register-services.js';
import { isMCPOAuthGrantBoundToServer } from './services/mcp-oauth-grant-binding.js';
import {
  shouldExposeMCPServerSecrets,
  shouldExposeMCPServerSecretsForSessionToken,
} from './utils/mcp-header-secrets.js';
import { loadMcpServerForCaller } from './utils/mcp-server-authorization.js';
export function registerMcpTokenServices(
  ctx: RegisterServicesContext,
  { tenantIdFromParams, sessionsRepository }: OAuthFlows
) {
  const { db, app } = ctx;
  // --------------------------------------------------------------------------
  // OAuth auth-headers service
  //
  // Returns a map of { [mcp_server_id]: { authorization?, error? } } for the
  // caller. Used by the executor to attach JIT-refreshed Bearer tokens only
  // to in-scope MCP servers without ever exposing raw refresh_tokens or
  // letting callers ask for someone else's token.
  //
  // Access control:
  //   - per_user tokens are keyed on params.user.user_id — a caller cannot
  //     request another user's row (no forUserId override here).
  //   - shared tokens (user_id = NULL) are returned to any authenticated
  //     caller who can see the server, matching existing shared-mode semantics.
  //
  // The caller is expected to pass only the server IDs it already resolved
  // as in-scope for the session (see `getMcpServersForSession`).
  // --------------------------------------------------------------------------
  app.use('/mcp-servers/oauth-auth-headers', {
    async create(
      data: { mcp_server_ids: string[]; executorSessionToken?: string },
      params?: AuthenticatedParams
    ): Promise<{
      headers: Record<string, { authorization?: string; error?: string }>;
    }> {
      const userId = params?.user?.user_id;
      if (!userId && params?.provider) {
        throw new NotAuthenticated('oauth-auth-headers requires authentication');
      }

      const serverIds = Array.isArray(data?.mcp_server_ids) ? data.mcp_server_ids : [];
      const headers: Record<string, { authorization?: string; error?: string }> = {};

      if (serverIds.length === 0) {
        return { headers };
      }

      const sessionId = (params as (AuthenticatedParams & { session_id?: string }) | undefined)
        ?.session_id;
      const trustedInternalOrService = shouldExposeMCPServerSecrets(params);
      let trustedSessionExecutor = shouldExposeMCPServerSecretsForSessionToken(params, {
        sessionId,
      });
      let executorSessionId = sessionId;
      if (!trustedSessionExecutor && params?.provider && data.executorSessionToken) {
        const executorTokenService = (
          app as unknown as {
            sessionTokenService?: {
              validateToken: (
                token: string,
                expected?: { sessionId?: string; taskId?: string }
              ) => Promise<{ session_id: string } | null>;
            };
          }
        ).sessionTokenService;
        const sessionInfo = await executorTokenService?.validateToken(
          data.executorSessionToken,
          {}
        );
        if (sessionInfo?.session_id) {
          executorSessionId = sessionInfo.session_id;
          trustedSessionExecutor = true;
        }
      }
      if (!trustedInternalOrService && !trustedSessionExecutor) {
        throw new Forbidden('oauth-auth-headers is only available to trusted executor paths');
      }
      const tenantId = tenantIdFromParams(params);
      if (!tenantId) throw new NotAuthenticated('oauth-auth-headers requires tenant identity');
      if (trustedSessionExecutor) {
        if (!executorSessionId) {
          throw new Forbidden('oauth-auth-headers requires executor session scope');
        }
        const { attachedServers, globalServers } = await runInOAuthTenantScope(
          db,
          tenantId,
          async () => {
            const executorSession = await sessionsRepository.findById(executorSessionId);
            if (!executorSession) {
              throw new Forbidden('oauth-auth-headers requires a resolvable executor session');
            }
            return {
              attachedServers: await new SessionMCPServerRepository(db).listServers(
                executorSessionId as SessionID,
                true
              ),
              globalServers: await new MCPServerRepository(db).findAll({
                scope: 'global',
                enabled: true,
                usableByUserId: executorSession.created_by,
              }),
            };
          }
        );
        const allowedServerIds = new Set([
          ...globalServers.map((server) => server.mcp_server_id),
          ...attachedServers.map((server) => server.mcp_server_id),
        ]);
        for (const serverId of serverIds) {
          if (!allowedServerIds.has(serverId as MCPServerID)) {
            headers[serverId] = { error: 'server_not_in_session_scope' };
          }
        }
      }
      const { needsRefresh, refreshAndPersistToken, InvalidGrantError } = await import(
        '@disco/core/tools/mcp/oauth-refresh'
      );

      await Promise.all(
        serverIds.map(async (serverId) => {
          if (headers[serverId]) return;
          try {
            const server = await runInOAuthTenantScope(db, tenantId, () =>
              new MCPServerRepository(db).findById(serverId)
            );
            if (!server) {
              headers[serverId] = { error: 'server_not_found' };
              return;
            }
            if (server.auth?.type !== 'oauth') {
              headers[serverId] = { error: 'not_oauth_server' };
              return;
            }

            const mode = server.auth.oauth_mode ?? 'per_user';
            if (mode === 'per_user' && !userId) {
              headers[serverId] = { error: 'needs_user_context' };
              return;
            }
            const tokenUserId: UserID | null = mode === 'per_user' ? (userId as UserID) : null;

            const row = await runInOAuthTenantScope(db, tenantId, () =>
              new UserMCPOAuthTokenRepository(db).getToken(tokenUserId, serverId as MCPServerID)
            );
            if (!row) {
              headers[serverId] = { error: 'needs_reauth' };
              return;
            }
            if (
              isPostgresDatabaseHandle(db) &&
              !isMCPOAuthGrantBoundToServer(process.env.DISCO_MASTER_SECRET!, server, row)
            ) {
              await runInOAuthTenantWriteScope(db, tenantId, () =>
                new UserMCPOAuthTokenRepository(db).deleteGrantVersion(
                  tokenUserId,
                  serverId as MCPServerID,
                  row.grant_generation,
                  row.grant_binding_fingerprint
                )
              );
              console.warn('[OAuth AuthHeaders] grant_rejected category=binding_mismatch');
              headers[serverId] = { error: 'needs_reauth' };
              return;
            }
            if (row.refresh_status === 'ambiguous') {
              headers[serverId] = { error: 'needs_reauth' };
              return;
            }
            if (row.refresh_status === 'refreshing') {
              try {
                const observed = await refreshAndPersistToken({
                  db,
                  tenantId,
                  userId: tokenUserId,
                  mcpServerId: serverId as MCPServerID,
                  observedRefreshVersion: {
                    grantGeneration: row.grant_generation,
                    refreshGeneration: row.refresh_generation,
                  },
                });
                headers[serverId] = { authorization: `Bearer ${observed}` };
              } catch {
                headers[serverId] = { error: 'needs_reauth' };
              }
              return;
            }

            let accessToken = row.oauth_access_token;
            if (needsRefresh(row.oauth_token_expires_at) && row.oauth_refresh_token) {
              try {
                accessToken = await refreshAndPersistToken({
                  db,
                  tenantId,
                  userId: tokenUserId,
                  mcpServerId: serverId as MCPServerID,
                  observedRefreshVersion: {
                    grantGeneration: row.grant_generation,
                    refreshGeneration: row.refresh_generation,
                  },
                });
              } catch (refreshErr) {
                if (refreshErr instanceof InvalidGrantError) {
                  headers[serverId] = { error: 'needs_reauth' };
                  return;
                }
                // A failed/ambiguous rotating-token exchange must not fall back
                // to a stale token that may already be invalid.
                console.warn('[OAuth AuthHeaders] refresh_failed category=reauth_or_retry');
                headers[serverId] = { error: 'needs_reauth' };
                return;
              }
            } else if (
              !accessToken ||
              (row.oauth_token_expires_at && row.oauth_token_expires_at <= new Date())
            ) {
              // Expired with no refresh_token → must re-auth.
              headers[serverId] = { error: 'needs_reauth' };
              return;
            }

            headers[serverId] = { authorization: `Bearer ${accessToken}` };
          } catch (err) {
            console.error(
              `[OAuth AuthHeaders] request_failed category=${
                err instanceof Error ? err.name : 'unknown_error'
              }`
            );
            headers[serverId] = { error: 'unknown_error' };
          }
        })
      );

      return { headers };
    },
  });
  app.service('mcp-servers/oauth-auth-headers').hooks({
    before: { create: [ctx.requireAuth] },
  });

  // --------------------------------------------------------------------------
  // OAuth manual refresh
  //
  // POST { mcp_server_id } → force a refresh regardless of needsRefresh().
  // Used by the UI "refresh now" action on the MCP pill so operators can
  // probe / extend a token's lifetime on demand.
  //
  // Per-user rows are keyed on params.user.user_id (the caller cannot refresh
  // someone else's token). Shared-grant mutation is admin-only in v1, and the
  // role is reloaded from durable user state immediately before the refresh.
  // --------------------------------------------------------------------------
  app.use('/mcp-servers/oauth-refresh', {
    async create(
      data: { mcp_server_id: string },
      params?: AuthenticatedParams
    ): Promise<{
      success: boolean;
      expires_at?: number;
      error?: 'needs_reauth' | 'not_oauth_server' | 'server_not_found' | string;
    }> {
      const userId = params?.user?.user_id;
      if (!userId) {
        throw new NotAuthenticated('oauth-refresh requires authentication');
      }

      const serverId = data?.mcp_server_id;
      if (!serverId) {
        return { success: false, error: 'mcp_server_id is required' };
      }

      const tenantId = tenantIdFromParams(params);
      if (!tenantId) throw new NotAuthenticated('oauth-refresh requires tenant identity');
      const {
        refreshAndPersistToken,
        InvalidGrantError,
        MissingRefreshTokenError,
        MissingTokenEndpointError,
        MissingClientIdError,
        AmbiguousRefreshError,
        FailedRefreshError,
      } = await import('@disco/core/tools/mcp/oauth-refresh');

      try {
        // In `shared` mode this refreshes a token nobody in particular owns,
        // so the server row is the only thing that says who may ask.
        const server = await runInOAuthTenantScope(db, tenantId, () =>
          loadMcpServerForCaller(db, serverId, params)
        );
        if (server.auth?.type !== 'oauth') return { success: false, error: 'not_oauth_server' };

        const mode = server.auth.oauth_mode ?? 'per_user';
        if (mode === 'shared') {
          const currentUser = await runInOAuthTenantScope(db, tenantId, () =>
            new UsersRepository(db).findById(userId)
          );
          if (!hasMinimumRole(currentUser?.role, ROLES.ADMIN)) {
            throw new Forbidden('Shared MCP OAuth grants can only be refreshed by an admin');
          }
        }
        const tokenUserId: UserID | null = mode === 'per_user' ? (userId as UserID) : null;

        let observedRefreshVersion:
          | { grantGeneration: number; refreshGeneration: number }
          | undefined;
        if (isPostgresDatabaseHandle(db)) {
          const currentGrant = await runInOAuthTenantScope(db, tenantId, () =>
            new UserMCPOAuthTokenRepository(db).getToken(tokenUserId, serverId as MCPServerID)
          );
          if (
            !currentGrant ||
            !isMCPOAuthGrantBoundToServer(process.env.DISCO_MASTER_SECRET!, server, currentGrant)
          ) {
            if (currentGrant) {
              await runInOAuthTenantWriteScope(db, tenantId, () =>
                new UserMCPOAuthTokenRepository(db).deleteGrantVersion(
                  tokenUserId,
                  serverId as MCPServerID,
                  currentGrant.grant_generation,
                  currentGrant.grant_binding_fingerprint
                )
              );
            }
            return { success: false, error: 'needs_reauth' };
          }
          observedRefreshVersion = {
            grantGeneration: currentGrant.grant_generation,
            refreshGeneration: currentGrant.refresh_generation,
          };
        }

        await refreshAndPersistToken({
          db,
          tenantId,
          userId: tokenUserId,
          mcpServerId: serverId as MCPServerID,
          observedRefreshVersion,
        });

        const fresh = await runInOAuthTenantScope(db, tenantId, () =>
          new UserMCPOAuthTokenRepository(db).getToken(tokenUserId, serverId as MCPServerID)
        );
        const expiresAt =
          fresh?.oauth_token_expires_at instanceof Date
            ? fresh.oauth_token_expires_at.getTime()
            : undefined;

        return { success: true, expires_at: expiresAt };
      } catch (err) {
        if (
          err instanceof InvalidGrantError ||
          err instanceof MissingRefreshTokenError ||
          err instanceof AmbiguousRefreshError
        ) {
          return { success: false, error: 'needs_reauth' };
        }
        // A peer observed a known, non-ambiguous owner failure. Match the
        // owner's retryable response rather than forcing one daemon's caller
        // to reconnect for the same refresh generation.
        if (err instanceof FailedRefreshError) {
          return { success: false, error: 'token_refresh_failed' };
        }
        if (err instanceof MissingTokenEndpointError) {
          return { success: false, error: 'missing_token_endpoint' };
        }
        if (err instanceof MissingClientIdError) {
          return { success: false, error: 'missing_client_id' };
        }
        console.error(
          `[OAuth Refresh] refresh_failed category=${
            err instanceof Error ? err.name : 'unknown_error'
          }`
        );
        return {
          success: false,
          error: 'token_refresh_failed',
        };
      }
    },
  });
  app.service('mcp-servers/oauth-refresh').hooks({
    before: { create: [ctx.requireAuth] },
  });
}
