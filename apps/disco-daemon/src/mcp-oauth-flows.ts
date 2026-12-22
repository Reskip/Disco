import { requirePublicBaseUrl } from '@disco/core/config';
import {
  generateId,
  getCurrentTenantId,
  isPostgresDatabaseHandle,
  type MCPOAuthPendingFlowRecord,
  MCPServerRepository,
  runWithoutTenantDatabaseScope,
  SessionRepository,
  UserMCPOAuthTokenRepository,
  UsersRepository,
} from '@disco/core/db';
import { Forbidden } from '@disco/core/feathers';
import type {
  OAuthFlowContext,
  OAuthTokenResponse,
} from '@disco/core/tools/mcp/oauth-mcp-transport';
import type {
  AuthenticatedParams,
  MCPOAuthAttemptID,
  MCPOAuthDCRMode,
  MCPOAuthPendingFlowStatus,
  MCPServerID,
  UserID,
} from '@disco/core/types';
import { hasMinimumRole, isMCPOAuthGrantBindingVersion, ROLES } from '@disco/core/types';
import { safeOutboundFetch } from '@disco/core/utils/safe-outbound-fetch';
import type express from 'express';
import { runInOAuthTenantScope, runInOAuthTenantWriteScope } from './oauth-auth-helpers.js';
import { persistOAuthToken } from './oauth-cache.js';
import {
  emitHaNativeSocketEvent,
  tenantChannelName,
  tenantUserChannelName,
} from './realtime/routing.js';
import type { RegisterServicesContext } from './register-services.js';
import {
  classifyMCPOAuthCompletionFailure,
  OAuthFlowAuthorizationChangedError,
} from './services/mcp-oauth-exchange-classification.js';
import {
  fingerprintMCPOAuthGrantConfiguration,
  hasMCPOAuthRelevantServerConfigurationChanged,
  lockMCPOAuthGrantConfiguration,
} from './services/mcp-oauth-grant-binding.js';
import { MCPOAuthPendingFlowAuthority } from './services/mcp-oauth-pending-flow-authority.js';
import { escapeHtml } from './utils/html.js';
export type PendingOAuthFlow = {
  attemptId: MCPOAuthAttemptID;
  context: OAuthFlowContext;
  mcpServerId?: string;
  userId?: string;
  oauthMode?: 'per_user' | 'shared';
  /** Tenant captured when the flow starts; browser callbacks have no auth headers. */
  tenantId?: string;
  socketId?: string;
  createdAt: number;
  /**
   * Resolver wired up by `startTwoPhaseMCPOAuthFlowAndAwaitToken` when the
   * caller wants to block on token acquisition (discover / test-oauth).
   * The daemon-side `oauthCallbackHandler` calls these after the token has
   * been exchanged + persisted so the original HTTP request can complete.
   */
  tokenResolve?: (tokenResponse: OAuthTokenResponse) => void;
  tokenReject?: (err: Error) => void;
  /** Present only for a PostgreSQL one-shot claim. */
  durableRecord?: MCPOAuthPendingFlowRecord;
};
export type StartTwoPhaseOAuthResult = {
  attemptId: MCPOAuthAttemptID;
  state: string;
  authorizationUrl: string;
  redirectUri: string;
};
export type StartTwoPhaseOAuthAndAwaitResult = StartTwoPhaseOAuthResult & {
  awaitToken: () => Promise<OAuthTokenResponse>;
};

export function createOAuthFlows(ctx: RegisterServicesContext) {
  const { db, app } = ctx;
  const sessionsRepository = new SessionRepository(db);
  const durableOAuthFlows = isPostgresDatabaseHandle(db)
    ? new MCPOAuthPendingFlowAuthority(db)
    : null;
  const oauthFetch = async (
    input: string | URL | Request,
    init: RequestInit = {}
  ): Promise<Response> => {
    const requestInput = input instanceof Request ? input : undefined;
    const target: string | URL = input instanceof Request ? input.url : input;
    const { signal: _signal, redirect: _redirect, ...safeInit } = init;
    const method = (safeInit.method ?? requestInput?.method ?? 'GET').toUpperCase();
    const body =
      safeInit.body ??
      (requestInput?.body ? new Uint8Array(await requestInput.arrayBuffer()) : undefined);
    return safeOutboundFetch(target, {
      ...safeInit,
      method,
      headers: safeInit.headers ?? requestInput?.headers,
      body,
      redirect: method === 'GET' ? 'follow' : 'error',
      timeoutMs: 15_000,
      // Loopback HTTP is retained only for standalone/SQLite development.
      // PostgreSQL is the multi-daemon/hosted authority and must never turn
      // an admin-supplied endpoint into daemon-local egress.
      allowLocalhostHttp: !durableOAuthFlows,
    });
  };

  // Helper to generate a simple HTML page for OAuth callback results
  function oauthResultPage(success: boolean, message: string): string {
    const color = success ? '#52c41a' : '#ff4d4f';
    const icon = success ? '&#10003;' : '&#10007;';
    const safeMessage = escapeHtml(message);
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Disco OAuth</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#1a1a1a;color:#fff}
.card{text-align:center;padding:2rem;border-radius:8px;background:#2a2a2a;max-width:400px}
.icon{font-size:3rem;color:${color}}</style></head>
<body><div class="card"><div class="icon">${icon}</div><p>${safeMessage}</p></div></body></html>`;
  }

  // Store pending OAuth flow contexts
  const pendingOAuthFlows = new Map<string, PendingOAuthFlow>();
  const localOAuthAttemptStatuses = new Map<
    MCPOAuthAttemptID,
    {
      status: MCPOAuthPendingFlowStatus;
      userId?: string;
      tenantId?: string;
      mcpServerId?: string;
      oauthMode?: 'per_user' | 'shared';
      failureCode?: string;
      updatedAt: number;
    }
  >();

  /**
   * Hard ceiling on how long an inbound HTTP request will block waiting for
   * the user to complete the browser-side OAuth flow. The 10-minute sweeper
   * below is the *cleanup* upper bound; this is the *request* upper bound.
   * Most reverse proxies time out long before 10 minutes, so we surface a
   * clear error sooner than that and free the pending entry.
   */
  const AWAIT_TOKEN_TIMEOUT_MS = 5 * 60 * 1000;

  // Standalone cleanup remains process-local. PostgreSQL cleanup is a
  // fleet-safe, idempotent state-machine transition plus terminal retention.
  const oauthCleanupTimer = setInterval(() => {
    const now = Date.now();
    const tenMinutes = 10 * 60 * 1000;
    for (const [state, flow] of pendingOAuthFlows.entries()) {
      if (now - flow.createdAt > tenMinutes) {
        pendingOAuthFlows.delete(state);
        localOAuthAttemptStatuses.set(flow.attemptId, {
          status: 'expired',
          userId: flow.userId,
          tenantId: flow.tenantId,
          mcpServerId: flow.mcpServerId,
          oauthMode: flow.oauthMode,
          failureCode: 'authorization_timed_out',
          updatedAt: now,
        });
        flow.tokenReject?.(new Error('OAuth flow expired before callback was received'));
      }
    }
    for (const [attemptId, attempt] of localOAuthAttemptStatuses) {
      if (attempt.status !== 'pending' && now - attempt.updatedAt > 24 * 60 * 60 * 1000) {
        localOAuthAttemptStatuses.delete(attemptId);
      }
    }

    if (durableOAuthFlows) {
      runWithoutTenantDatabaseScope(() => durableOAuthFlows.maintain()).catch(() => {
        // PostgreSQL remains authoritative; another daemon or the next sweep
        // retries. Never log DB errors that may carry bound sealed material.
        console.warn('[OAuth Maintenance] Pending-flow maintenance failed');
      });
    }
  }, 60_000);
  oauthCleanupTimer.unref();

  /**
   * Shared helper for starting the daemon's two-phase MCP OAuth flow.
   *
   * All daemon-side OAuth paths (Settings "Start OAuth Flow", discover probe,
   * test-oauth `start_browser_flow`) MUST go through one of these two helpers
   * so that:
   *   1. The `redirect_uri` is always the daemon's PUBLIC base URL, not
   *      `127.0.0.1:<random>` — the browser completing the flow may be on a
   *      different machine than the daemon (e.g. any remotely-deployed Disco).
   *   2. The authorization URL is returned only to the initiating request;
   *      it is never broadcast over a shared realtime channel.
   *   3. PostgreSQL deployments persist a sealed, tenant/user/server-bound
   *      attempt before returning the URL. SQLite keeps the local Map path.
   *
   * Two flavors:
   *   - {@link startTwoPhaseMCPOAuthFlow} — fire-and-forget. Used by
   *     `oauth-start`, where the UI completes the flow asynchronously and the
   *     daemon emits a tenant-qualified `oauth:completed` latency hint; the
   *     UI refetches durable attempt/grant state for correctness.
   *   - {@link startTwoPhaseMCPOAuthFlowAndAwaitToken} — blocks on a Promise
   *     that resolves once `oauthCallbackHandler` finishes exchanging + persisting
   *     the token. Used by `discover` and `test-oauth start_browser_flow`,
   *     which need to return the token-validation result in the same HTTP
   *     response. Bounded by {@link AWAIT_TOKEN_TIMEOUT_MS}.
   */
  /**
   * Human-readable enumeration of every discovery strategy
   * `resolveMCPOAuthDiscovery` walks. Kept in sync with the cascade in
   * `@disco/core/tools/mcp/oauth-mcp-transport.ts` so error messages don't
   * drift when strategies are added or reordered.
   */
  const DISCOVERY_CASCADE_TRIED =
    'Tried: (1) WWW-Authenticate resource_metadata hint, ' +
    '(2) /.well-known/oauth-protected-resource (RFC 9728), ' +
    '(3) /.well-known/oauth-authorization-server at MCP origin (RFC 8414), ' +
    '(4) /.well-known/openid-configuration at MCP origin (OIDC).';

  async function resolveMCPOAuthRedirectUri(): Promise<string> {
    const baseUrl = await requirePublicBaseUrl();
    return new URL('/mcp-servers/oauth-callback', baseUrl).toString();
  }

  type StartTwoPhaseOAuthOptions = {
    mcpUrl: string;
    wwwAuthenticate: string;
    /**
     * RFC 9728 Protected Resource Metadata URL. Set when discovery hit the
     * standard MCP spec path. Mutually exclusive with
     * `prefetchedAuthServerMetadata` — exactly one must be provided.
     */
    resourceMetadataUrl?: string;
    /**
     * Pre-discovered Authorization Server metadata, set when discovery hit the
     * AS-direct fallback (`<mcp-origin>/.well-known/oauth-authorization-server`).
     * Mutually exclusive with `resourceMetadataUrl` — exactly one must be
     * provided.
     */
    prefetchedAuthServerMetadata?: import('@disco/core/tools/mcp/oauth-mcp-transport').AuthorizationServerMetadata;
    mcpServerId?: string;
    userId?: string;
    oauthMode?: 'per_user' | 'shared';
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
    authorizationUrlOverride?: string;
    tokenUrlOverride?: string;
    scope?: string;
    compatibilityMode?: 'strict' | 'legacy';
    dcrMode?: MCPOAuthDCRMode;
    socketId?: string;
  };

  async function startTwoPhaseMCPOAuthFlow(
    opts: StartTwoPhaseOAuthOptions
  ): Promise<StartTwoPhaseOAuthResult> {
    return startTwoPhaseMCPOAuthFlowInternal(opts, false);
  }

  async function startTwoPhaseMCPOAuthFlowAndAwaitToken(
    opts: StartTwoPhaseOAuthOptions
  ): Promise<StartTwoPhaseOAuthAndAwaitResult> {
    return (await startTwoPhaseMCPOAuthFlowInternal(
      opts,
      true
    )) as StartTwoPhaseOAuthAndAwaitResult;
  }

  async function startTwoPhaseMCPOAuthFlowInternal(
    opts: StartTwoPhaseOAuthOptions,
    awaitToken: boolean
  ): Promise<StartTwoPhaseOAuthResult | StartTwoPhaseOAuthAndAwaitResult> {
    const { startMCPOAuthFlow } = await import('@disco/core/tools/mcp/oauth-mcp-transport');

    // Strict public base URL — see oauth-start endpoint for the rationale.
    const redirectUri = await resolveMCPOAuthRedirectUri();

    const hasRfc9728 = !!opts.resourceMetadataUrl;
    const hasAsDirect = !!opts.prefetchedAuthServerMetadata;
    if (hasRfc9728 === hasAsDirect) {
      // Both set → ambiguous; neither set → no path forward.
      throw new Error(
        'startTwoPhaseMCPOAuthFlow requires exactly one of resourceMetadataUrl ' +
          '(RFC 9728) or prefetchedAuthServerMetadata (AS-direct discovery), ' +
          `received resourceMetadataUrl=${hasRfc9728}, prefetchedAuthServerMetadata=${hasAsDirect}.`
      );
    }

    let durableServer: import('@disco/core/types').MCPServer | undefined;
    let durableBinding:
      | {
          tenantId: string;
          userId: UserID;
          mcpServerId: MCPServerID;
          oauthMode: 'per_user' | 'shared';
        }
      | undefined;
    if (durableOAuthFlows) {
      if (!opts.tenantId || !opts.userId || !opts.mcpServerId) {
        throw new Error(
          'PostgreSQL OAuth requires a saved MCP server and authenticated tenant/user binding. Save the server, then restart OAuth.'
        );
      }
      const server = await runInOAuthTenantScope(db, opts.tenantId, () =>
        new MCPServerRepository(db).findById(opts.mcpServerId!)
      );
      if (!server?.enabled || server.url !== opts.mcpUrl || server.auth?.type !== 'oauth') {
        throw new Error(
          'The saved MCP server no longer matches this OAuth request. Save changes, then restart OAuth.'
        );
      }
      if ((server.auth.oauth_mode ?? 'per_user') === 'shared') {
        const initiatingUser = await runInOAuthTenantScope(db, opts.tenantId, () =>
          new UsersRepository(db).findById(opts.userId!)
        );
        if (!hasMinimumRole(initiatingUser?.role, ROLES.ADMIN)) {
          throw new Forbidden('Shared MCP OAuth grants can only be started by an admin');
        }
      }
      durableServer = server;
      durableBinding = {
        tenantId: opts.tenantId,
        userId: opts.userId as UserID,
        mcpServerId: opts.mcpServerId as MCPServerID,
        oauthMode: server.auth.oauth_mode ?? 'per_user',
      };
    }

    const context = await startMCPOAuthFlow(opts.wwwAuthenticate, opts.clientId, redirectUri, {
      authorizationUrlOverride: opts.authorizationUrlOverride,
      tokenUrlOverride: opts.tokenUrlOverride,
      clientSecret: opts.clientSecret,
      scope: opts.scope,
      resourceMetadataUrl: opts.resourceMetadataUrl,
      prefetchedAuthServerMetadata: opts.prefetchedAuthServerMetadata,
      // The core helper still needs a stable metadata key for its standalone
      // flow context. Daemon callers never read or populate its origin-only
      // bearer cache.
      cacheKey: opts.prefetchedAuthServerMetadata ? opts.mcpUrl : undefined,
      // Process-global DCR credentials are not a tenant/user/server namespace.
      // Daemon flows never share them, including in SQLite deployments.
      reuseDynamicClientRegistration: false,
      resourceUri: opts.mcpUrl,
      compatibilityMode: opts.compatibilityMode,
      dcrMode: opts.dcrMode,
      allowLocalhostHttp: !durableOAuthFlows,
    });

    const attemptId = durableBinding
      ? await runInOAuthTenantWriteScope(db, durableBinding.tenantId, async () => {
          await lockMCPOAuthGrantConfiguration(
            db,
            durableBinding.tenantId,
            durableBinding.mcpServerId
          );
          const currentServer = await new MCPServerRepository(db).findById(
            durableBinding.mcpServerId
          );
          if (
            !currentServer ||
            hasMCPOAuthRelevantServerConfigurationChanged(durableServer, currentServer)
          ) {
            throw new Error(
              'The MCP server changed while OAuth metadata was being resolved. Restart OAuth.'
            );
          }
          return durableOAuthFlows!.create({
            context,
            ...durableBinding,
            configFingerprint: fingerprintMCPOAuthGrantConfiguration(
              process.env.DISCO_MASTER_SECRET!,
              currentServer,
              {
                resourceUri: context.resourceUri,
                metadataUrl: context.metadataUrl,
                issuer: context.issuer,
                authorizationEndpoint: context.authorizationEndpoint,
                tokenEndpoint: context.tokenEndpoint,
                redirectUri: context.redirectUri,
                clientId: context.clientId,
                clientSecret: context.clientSecret,
              }
            ),
          });
        })
      : (generateId() as MCPOAuthAttemptID);

    let tokenPromise: Promise<OAuthTokenResponse> | undefined;
    let tokenResolve: ((t: OAuthTokenResponse) => void) | undefined;
    let tokenReject: ((err: Error) => void) | undefined;
    let timeoutHandle: NodeJS.Timeout | undefined;
    if (awaitToken && !durableOAuthFlows) {
      tokenPromise = new Promise<OAuthTokenResponse>((resolve, reject) => {
        // Wrap resolve/reject to also clear the per-request timeout so it
        // can't fire after a fast success/error path.
        tokenResolve = (t) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          resolve(t);
        };
        tokenReject = (err) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          reject(err);
        };
        timeoutHandle = setTimeout(() => {
          // Drop the pending entry so the eventual callback (if any) sees
          // "expired or not found" instead of double-resolving.
          if (!durableOAuthFlows) {
            const pending = pendingOAuthFlows.get(context.state);
            if (pending) {
              pendingOAuthFlows.delete(context.state);
              localOAuthAttemptStatuses.set(attemptId, {
                status: 'expired',
                userId: opts.userId,
                tenantId: opts.tenantId,
                mcpServerId: opts.mcpServerId,
                oauthMode: opts.oauthMode,
                failureCode: 'authorization_timed_out',
                updatedAt: Date.now(),
              });
            }
          }
          reject(
            new Error(
              `Timed out after ${Math.round(AWAIT_TOKEN_TIMEOUT_MS / 1000)}s waiting for OAuth callback. ` +
                'The user may not have completed the browser sign-in.'
            )
          );
        }, AWAIT_TOKEN_TIMEOUT_MS);
      });
    }

    if (!durableOAuthFlows) {
      for (const [olderState, older] of pendingOAuthFlows) {
        const sameSubject =
          older.tenantId === (opts.tenantId ?? getCurrentTenantId()) &&
          older.mcpServerId === opts.mcpServerId &&
          (older.oauthMode ?? 'per_user') === (opts.oauthMode ?? 'per_user') &&
          ((opts.oauthMode ?? 'per_user') === 'shared' || older.userId === opts.userId);
        if (!sameSubject) continue;
        pendingOAuthFlows.delete(olderState);
        markLocalOAuthAttempt(older, 'failed', 'superseded_by_newer_attempt');
        older.tokenReject?.(new Error('A newer OAuth attempt replaced this flow'));
      }
      pendingOAuthFlows.set(context.state, {
        attemptId,
        context,
        mcpServerId: opts.mcpServerId,
        userId: opts.userId,
        oauthMode: opts.oauthMode,
        tenantId: opts.tenantId ?? getCurrentTenantId(),
        socketId: opts.socketId,
        createdAt: Date.now(),
        tokenResolve,
        tokenReject,
      });
      localOAuthAttemptStatuses.set(attemptId, {
        status: 'pending',
        userId: opts.userId,
        tenantId: opts.tenantId,
        mcpServerId: opts.mcpServerId,
        oauthMode: opts.oauthMode,
        updatedAt: Date.now(),
      });
    }

    if (awaitToken && opts.socketId && app.io) {
      // Compatibility hint for blocking discover/test callers, which cannot
      // return the URL before their callback arrives. Target the exact
      // authenticated initiating socket only — never a user/tenant/global
      // room — and keep durable status as the completion authority.
      app.io.local.to(opts.socketId).emit('oauth:open_browser', {
        authUrl: context.authorizationUrl,
        attempt_id: attemptId,
      });
    }

    const base: StartTwoPhaseOAuthResult = {
      attemptId,
      state: context.state,
      authorizationUrl: context.authorizationUrl,
      redirectUri,
    };
    if (awaitToken) {
      if (durableBinding) {
        const awaitDurableToken = async (): Promise<OAuthTokenResponse> => {
          const deadline = Date.now() + AWAIT_TOKEN_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const attempt = await durableOAuthFlows!.getForUser(
              durableBinding.tenantId,
              durableBinding.userId,
              attemptId
            );
            if (!attempt) throw new Error('OAuth attempt is no longer available. Restart OAuth.');
            if (attempt.status === 'succeeded') {
              const tokenUserId: UserID | null =
                durableBinding.oauthMode === 'per_user' ? durableBinding.userId : null;
              const token = await runInOAuthTenantScope(db, durableBinding.tenantId, () =>
                new UserMCPOAuthTokenRepository(db).getToken(
                  tokenUserId,
                  durableBinding.mcpServerId
                )
              );
              if (!token) {
                throw new Error('OAuth completed without a durable token. Restart OAuth.');
              }
              return {
                access_token: token.oauth_access_token,
                token_type: 'bearer',
                ...(token.oauth_token_expires_at
                  ? {
                      expires_in: Math.max(
                        0,
                        Math.floor((token.oauth_token_expires_at.getTime() - Date.now()) / 1000)
                      ),
                    }
                  : {}),
              };
            }
            if (['failed', 'ambiguous', 'expired'].includes(attempt.status)) {
              throw new Error(
                attempt.status === 'ambiguous'
                  ? 'OAuth exchange outcome is ambiguous. Start a new OAuth flow; the previous authorization code will not be replayed.'
                  : 'OAuth did not complete. Start a new OAuth flow.'
              );
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          throw new Error(
            'Timed out waiting for OAuth callback. Restart OAuth if it completes later.'
          );
        };
        return { ...base, awaitToken: awaitDurableToken };
      }
      return { ...base, awaitToken: () => tokenPromise! };
    }
    return base;
  }

  const tenantIdFromParams = (params?: AuthenticatedParams): string | undefined =>
    (params as (AuthenticatedParams & { tenant?: { tenant_id?: string } }) | undefined)?.tenant
      ?.tenant_id ?? getCurrentTenantId();

  const assertDurableFlowStillAuthorized = async (
    pendingFlow: PendingOAuthFlow,
    afterProviderExchange = false
  ): Promise<void> => {
    const record = pendingFlow.durableRecord;
    if (!record) return;
    try {
      await runInOAuthTenantScope(db, record.tenantId, async () => {
        const [server, user] = await Promise.all([
          new MCPServerRepository(db).findById(record.mcpServerId),
          new UsersRepository(db).findById(record.userId),
        ]);
        if (
          !server?.enabled ||
          !user ||
          server.auth?.type !== 'oauth' ||
          (server.auth.oauth_mode ?? 'per_user') !== record.oauthMode ||
          server.url !== pendingFlow.context.resourceUri ||
          !isMCPOAuthGrantBindingVersion(record.configFingerprintVersion)
        ) {
          throw new Error('MCP OAuth server configuration changed; restart authorization');
        }
        if (record.oauthMode === 'shared' && !hasMinimumRole(user.role, ROLES.ADMIN)) {
          throw new Error('Shared MCP OAuth grant requires current admin access');
        }
        const fingerprint = fingerprintMCPOAuthGrantConfiguration(
          process.env.DISCO_MASTER_SECRET!,
          server,
          {
            resourceUri: pendingFlow.context.resourceUri,
            metadataUrl: pendingFlow.context.metadataUrl,
            issuer: pendingFlow.context.issuer,
            authorizationEndpoint: pendingFlow.context.authorizationEndpoint,
            tokenEndpoint: pendingFlow.context.tokenEndpoint,
            redirectUri: pendingFlow.context.redirectUri,
            clientId: pendingFlow.context.clientId,
            clientSecret: pendingFlow.context.clientSecret,
          },
          record.configFingerprintVersion
        );
        if (fingerprint !== record.configFingerprint) {
          throw new Error('MCP OAuth grant binding changed; restart authorization');
        }
      });
    } catch {
      throw new OAuthFlowAuthorizationChangedError(afterProviderExchange);
    }
  };

  const persistOAuthTokenForPendingFlow = async (
    tokenResponse: OAuthTokenResponse,
    pendingFlow: PendingOAuthFlow,
    logPrefix: string
  ): Promise<void> => {
    const durableRecord = pendingFlow.durableRecord;
    const durableGrantBindingVersion = durableRecord
      ? (() => {
          const version = durableRecord.configFingerprintVersion;
          if (!isMCPOAuthGrantBindingVersion(version)) {
            throw new Error('Unsupported MCP OAuth grant binding version');
          }
          return version;
        })()
      : undefined;
    const work = () =>
      persistOAuthToken(
        db,
        tokenResponse,
        {
          ...pendingFlow,
          clientId: pendingFlow.context.clientId,
          clientSecret: pendingFlow.context.clientSecret,
          tokenEndpoint: pendingFlow.context.tokenEndpoint,
          resourceUri: pendingFlow.context.resourceUri,
          ...(pendingFlow.durableRecord
            ? {
                grantBinding: {
                  generation: pendingFlow.durableRecord.grantGeneration,
                  version: durableGrantBindingVersion!,
                  fingerprint: pendingFlow.durableRecord.configFingerprint,
                  metadataUri: pendingFlow.context.metadataUrl,
                  resourceUri: pendingFlow.context.resourceUri,
                  issuer: pendingFlow.context.issuer,
                  authorizationEndpoint: pendingFlow.context.authorizationEndpoint,
                  tokenEndpoint: pendingFlow.context.tokenEndpoint,
                  redirectUri: pendingFlow.context.redirectUri,
                },
              }
            : {}),
        },
        logPrefix
      );

    const persistAndFinish = async () => {
      // Recheck role and the complete server/config fingerprint inside the same
      // transaction that persists the grant and consumes the success fence.
      if (pendingFlow.durableRecord) {
        await lockMCPOAuthGrantConfiguration(
          db,
          pendingFlow.durableRecord.tenantId,
          pendingFlow.durableRecord.mcpServerId
        );
      }
      await assertDurableFlowStillAuthorized(pendingFlow, true);
      await work();
      if (pendingFlow.durableRecord) {
        const transitioned = await durableOAuthFlows!.finish(
          pendingFlow.durableRecord,
          'succeeded'
        );
        if (!transitioned) {
          throw new Error('OAuth pending-flow success claim was lost');
        }
      }
    };

    if (pendingFlow.tenantId) {
      await runInOAuthTenantWriteScope(db, pendingFlow.tenantId, persistAndFinish);
      return;
    }

    // OAuth callbacks arrive as unauthenticated browser redirects, so they
    // cannot re-resolve tenant scope from request auth. In Postgres/multitenant
    // deployments, a flow without captured tenant metadata is unsafe to persist:
    // fail closed and ask the user to restart the OAuth flow. SQLite/single-user
    // installs do not have tenant DB scope, so they keep the legacy direct path.
    if (isPostgresDatabaseHandle(db) && pendingFlow.mcpServerId) {
      throw new Error(
        'Missing tenant context for MCP OAuth callback. Please restart the OAuth flow.'
      );
    }

    await persistAndFinish();
  };

  const markLocalOAuthAttempt = (
    pendingFlow: PendingOAuthFlow,
    status: MCPOAuthPendingFlowStatus,
    failureCode?: string
  ) => {
    localOAuthAttemptStatuses.set(pendingFlow.attemptId, {
      status,
      userId: pendingFlow.userId,
      tenantId: pendingFlow.tenantId,
      mcpServerId: pendingFlow.mcpServerId,
      oauthMode: pendingFlow.oauthMode,
      failureCode,
      updatedAt: Date.now(),
    });
  };

  const emitOAuthCompletion = (pendingFlow: PendingOAuthFlow, success: boolean) => {
    if (!app.io) return;
    const event = {
      attempt_id: pendingFlow.attemptId,
      success,
      mcp_server_id: pendingFlow.mcpServerId,
      oauth_mode: pendingFlow.oauthMode || 'per_user',
    };
    if (pendingFlow.tenantId) {
      const room =
        event.oauth_mode === 'per_user' && pendingFlow.userId
          ? tenantUserChannelName(pendingFlow.tenantId, pendingFlow.userId)
          : tenantChannelName(pendingFlow.tenantId);
      emitHaNativeSocketEvent(app.io.to(room), 'oauth:completed', event);
    } else if (pendingFlow.socketId) {
      // Standalone defensive fallback: exact originating socket only. Never
      // globally broadcast OAuth attempt metadata or authorization URLs.
      app.io.local.to(pendingFlow.socketId).emit('oauth:completed', event);
    }
  };

  const pendingFromDurableClaim = (
    claimed: ReturnType<MCPOAuthPendingFlowAuthority['openClaim']>
  ): PendingOAuthFlow => ({
    attemptId: claimed.record.attemptId,
    context: claimed.context,
    mcpServerId: claimed.record.mcpServerId,
    userId: claimed.record.userId,
    oauthMode: claimed.record.oauthMode,
    tenantId: claimed.record.tenantId,
    createdAt: claimed.record.createdAt.getTime(),
    durableRecord: claimed.record,
  });

  const terminalMessageForStatus = (status: MCPOAuthPendingFlowStatus): string => {
    if (status === 'succeeded') {
      return 'OAuth authentication already completed. You can close this tab.';
    }
    if (status === 'ambiguous' || status === 'exchanging') {
      return 'OAuth exchange outcome is uncertain. Start a new OAuth flow; the previous authorization code will not be replayed.';
    }
    return 'OAuth flow did not complete. Please start a new flow.';
  };

  // Set the OAuth callback handler
  const oauthCallbackHandler = async (req: express.Request, res: express.Response) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const code = req.query.code as string | undefined;
      const state = req.query.state as string | undefined;
      const issuer = req.query.iss as string | undefined;
      const error = req.query.error as string | undefined;

      if (error) {
        console.warn('[OAuth Callback] Provider authorization was not completed');
        // Reject any awaitToken() promise from the originating flow so the
        // caller (discover / test-oauth) can surface the failure.
        if (state) {
          if (durableOAuthFlows) {
            await durableOAuthFlows.failPendingCallback(state, 'authorization_denied');
          } else {
            const pending = pendingOAuthFlows.get(state);
            pending?.tokenReject?.(new Error('Authorization was not completed'));
            if (pending) markLocalOAuthAttempt(pending, 'failed', 'authorization_denied');
            pendingOAuthFlows.delete(state);
          }
        }
        res
          .status(400)
          .send(oauthResultPage(false, 'Authorization was not completed. Please restart OAuth.'));
        return;
      }

      if (!code || !state) {
        res.status(400).send(oauthResultPage(false, 'Missing code or state parameter'));
        return;
      }

      let pendingFlow: PendingOAuthFlow | undefined;
      if (durableOAuthFlows) {
        const claimed = await durableOAuthFlows.claimForCallback(state);
        if (claimed.outcome === 'not_claimed') {
          if (claimed.flow?.status === 'succeeded') {
            res.send(oauthResultPage(true, terminalMessageForStatus('succeeded')));
            return;
          }
          res
            .status(409)
            .send(
              oauthResultPage(
                false,
                claimed.flow
                  ? terminalMessageForStatus(claimed.flow.status)
                  : 'OAuth flow expired or not found. Please start the flow again.'
              )
            );
          return;
        }
        try {
          pendingFlow = pendingFromDurableClaim(durableOAuthFlows.openClaim(claimed.flow, state));
        } catch {
          await durableOAuthFlows.finish(claimed.flow, 'failed', 'sealed_material_unavailable');
          res
            .status(409)
            .send(oauthResultPage(false, 'OAuth flow cannot be resumed. Please start again.'));
          return;
        }
      } else {
        pendingFlow = pendingOAuthFlows.get(state);
        if (pendingFlow) {
          // Consume before the provider call. A second callback can never run
          // the single-use authorization code concurrently.
          pendingOAuthFlows.delete(state);
          markLocalOAuthAttempt(pendingFlow, 'exchanging');
        }
      }
      if (!pendingFlow) {
        res
          .status(400)
          .send(
            oauthResultPage(false, 'OAuth flow expired or not found. Please start the flow again.')
          );
        return;
      }

      try {
        await assertDurableFlowStillAuthorized(pendingFlow);
        const { completeMCPOAuthFlow } = await import('@disco/core/tools/mcp/oauth-mcp-transport');
        const tokenResponse = await completeMCPOAuthFlow(pendingFlow.context, code, state, {
          cacheToken: false,
          issuer,
        });

        await persistOAuthTokenForPendingFlow(tokenResponse, pendingFlow, 'OAuth Callback');
        if (!pendingFlow.durableRecord) markLocalOAuthAttempt(pendingFlow, 'succeeded');
        emitOAuthCompletion(pendingFlow, true);

        // Notify any awaitToken() callers (discover / test-oauth) that the
        // token has been exchanged + persisted so their HTTP request can
        // complete with a real result instead of timing out.
        pendingFlow.tokenResolve?.(tokenResponse);

        console.log('[OAuth Callback] Flow completed successfully');
        res.send(oauthResultPage(true, 'OAuth authentication successful! You can close this tab.'));
      } catch (innerErr) {
        const classification = classifyMCPOAuthCompletionFailure(innerErr);
        const { ambiguous } = classification;
        if (pendingFlow.durableRecord) {
          try {
            await durableOAuthFlows!.finish(
              pendingFlow.durableRecord,
              classification.status,
              classification.failureCode
            );
          } catch {
            // The durable row remains exchanging and maintenance will age it
            // to ambiguous. Never claim the authorization code is replayable.
          }
        } else {
          markLocalOAuthAttempt(pendingFlow, classification.status, classification.failureCode);
        }
        emitOAuthCompletion(pendingFlow, false);
        pendingFlow.tokenReject?.(
          new Error(
            ambiguous
              ? 'OAuth exchange outcome is ambiguous. Start a new OAuth flow.'
              : 'OAuth provider rejected the authorization. Start a new OAuth flow.'
          )
        );
        res
          .status(ambiguous ? 409 : 400)
          .send(
            oauthResultPage(false, terminalMessageForStatus(ambiguous ? 'ambiguous' : 'failed'))
          );
        return;
      }
    } catch (err) {
      console.error(
        `[OAuth Callback] Failed category=${err instanceof Error ? err.name : 'unknown'}`
      );
      res
        .status(500)
        .send(
          oauthResultPage(
            false,
            'Authentication could not be completed. Please start a new OAuth flow.'
          )
        );
    }
  };

  return {
    tenantIdFromParams,
    durableOAuthFlows,
    pendingOAuthFlows,
    markLocalOAuthAttempt,
    oauthFetch,
    startTwoPhaseMCPOAuthFlowAndAwaitToken,
    DISCOVERY_CASCADE_TRIED,
    startTwoPhaseMCPOAuthFlow,
    resolveMCPOAuthRedirectUri,
    terminalMessageForStatus,
    pendingFromDurableClaim,
    assertDurableFlowStillAuthorized,
    persistOAuthTokenForPendingFlow,
    emitOAuthCompletion,
    localOAuthAttemptStatuses,
    sessionsRepository,
    oauthCallbackHandler,
  };
}
export type OAuthFlows = ReturnType<typeof createOAuthFlows>;
