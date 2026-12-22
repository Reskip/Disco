import { PublicBaseUrlNotConfiguredError } from '@disco/core/config';
import {
  isPostgresDatabaseHandle,
  MCPServerRepository,
  UserMCPOAuthTokenRepository,
  UsersRepository,
} from '@disco/core/db';
import { Forbidden, NotAuthenticated } from '@disco/core/feathers';
import { OAuthDCRFailure } from '@disco/core/tools/mcp/oauth-mcp-transport';
import type {
  AuthenticatedParams,
  HookContext,
  MCPOAuthAttemptID,
  MCPOAuthDCRMode,
  MCPOAuthStartFailure,
  MCPServerID,
  UserID,
} from '@disco/core/types';
import { hasMinimumRole, ROLES } from '@disco/core/types';
import {
  createOAuthFlows,
  type PendingOAuthFlow,
  type StartTwoPhaseOAuthAndAwaitResult,
  type StartTwoPhaseOAuthResult,
} from './mcp-oauth-flows.js';
import { runInOAuthTenantScope, runInOAuthTenantWriteScope } from './oauth-auth-helpers.js';
import {
  emitHaNativeSocketEvent,
  tenantChannelName,
  tenantUserChannelName,
} from './realtime/routing.js';
import { registerMcpDiscovery } from './register-mcp-discovery.js';
import { registerMcpTokenServices } from './register-mcp-tokens.js';
import type { RegisterServicesContext } from './register-services.js';
import { backgroundSchedules } from './services/background-schedules.js';
import { createMCPCatalogService } from './services/mcp-catalog.js';
import { classifyMCPOAuthCompletionFailure } from './services/mcp-oauth-exchange-classification.js';
import {
  hasMCPOAuthRelevantServerConfigurationChanged,
  isMCPOAuthGrantBoundToServer,
  lockMCPOAuthGrantConfiguration,
} from './services/mcp-oauth-grant-binding.js';
import { resolveAuthenticatedServerIds } from './services/mcp-oauth-status.js';
import { createMCPServersService } from './services/mcp-servers.js';
import { performOAuthDisconnect } from './services/oauth-disconnect.js';
import { loadMcpServerForCaller } from './utils/mcp-server-authorization.js';
export function registerMCPServices(ctx: RegisterServicesContext) {
  const { app, db } = ctx;
  const flows = createOAuthFlows(ctx);
  backgroundSchedules(app).register('oauth', '授权请求清理', 60_000, flows.maintainOAuth);
  const {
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
    oauthCallbackHandler,
  } = flows;
  app.use('/mcp-servers', createMCPServersService(db));
  const invalidateOAuthGrantsAfterServerChange = async (
    context: HookContext,
    next: () => Promise<void>
  ) => {
    const tenantId = tenantIdFromParams(context.params as AuthenticatedParams);
    const serverId = String(context.id ?? '');
    await runInOAuthTenantWriteScope(db, tenantId, async () => {
      if (durableOAuthFlows && tenantId && serverId) {
        await lockMCPOAuthGrantConfiguration(db, tenantId, serverId as MCPServerID);
      }
      const before = serverId ? await new MCPServerRepository(db).findById(serverId) : null;
      await next();
      const after = serverId ? await new MCPServerRepository(db).findById(serverId) : null;
      if (!hasMCPOAuthRelevantServerConfigurationChanged(before, after)) return;
      await new UserMCPOAuthTokenRepository(db).deleteAllForServer(serverId as MCPServerID);
      if (durableOAuthFlows && tenantId) {
        await durableOAuthFlows.invalidateForServer(tenantId, serverId as MCPServerID);
      } else {
        for (const [state, flow] of pendingOAuthFlows) {
          if (flow.mcpServerId !== serverId) continue;
          pendingOAuthFlows.delete(state);
          markLocalOAuthAttempt(flow, 'failed', 'server_configuration_changed');
          flow.tokenReject?.(new Error('MCP OAuth server configuration changed'));
        }
      }
      console.log('[MCP OAuth Grant] grants_invalidated category=server_configuration_changed');
    });
  };
  app.service('mcp-servers').hooks({
    around: {
      patch: [invalidateOAuthGrantsAfterServerChange],
      update: [invalidateOAuthGrantsAfterServerChange],
    },
  });

  // Read-only marketplace browse surface. Only find/get are exposed; the
  // catalog is a file in this repository and has no writers at runtime.
  app.use('/mcp-catalog', createMCPCatalogService(), { methods: ['find', 'get'] });

  // JWT test endpoint
  app.use('/mcp-servers/test-jwt', {
    async create(data: {
      api_url: string;
      api_token: string;
      api_secret: string;
      mcp_url?: string;
    }) {
      try {
        const response = await oauthFetch(data.api_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: data.api_token, secret: data.api_secret }),
        });
        if (!response.ok) {
          const errorText = await response.text();
          return {
            success: false,
            error: `JWT fetch failed: HTTP ${response.status}: ${errorText}`,
          };
        }
        const result = (await response.json()) as {
          access_token?: string;
          payload?: { access_token?: string };
        };
        const token = result.access_token || result.payload?.access_token;
        if (!token) return { success: false, error: 'Response missing access_token' };
        return { success: true, tokenValid: true };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  app.service('mcp-servers/test-jwt').hooks({ before: { create: [ctx.requireAuth] } });

  /**
   * Some MCP servers (e.g. Google's Gmail/Calendar remote MCP servers) allow
   * unauthenticated `initialize`/`tools/list` and only return 401 once a real
   * tool is invoked (auth is enforced per tool-call, not at the handshake).
   * A bare `initialize` probe misreads these as "no auth required". Before
   * giving up, retry against a tool the server itself marks safe to call
   * (`readOnlyHint: true`) so we don't risk side effects on write tools.
   * Returns the 401 Response if one is found this way, otherwise null.
   */
  async function probeMcpAuthViaReadOnlyToolCall(mcpUrl: string): Promise<Response | null> {
    try {
      const listResponse = await oauthFetch(mcpUrl, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!listResponse.ok) return null;

      const listBody = (await listResponse.json()) as {
        result?: { tools?: Array<{ name?: string; annotations?: { readOnlyHint?: boolean } }> };
      };
      const readOnlyTool = listBody.result?.tools?.find(
        (tool) => tool.annotations?.readOnlyHint === true && typeof tool.name === 'string'
      );
      if (!readOnlyTool?.name) return null;

      const callResponse = await oauthFetch(mcpUrl, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 2,
          params: { name: readOnlyTool.name, arguments: {} },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      return callResponse.status === 401 ? callResponse : null;
    } catch (probeError) {
      console.log(
        '[OAuth Probe] Read-only tool-call fallback probe failed:',
        probeError instanceof Error ? probeError.message : String(probeError)
      );
      return null;
    }
  }

  // OAuth 2.0/2.1 test endpoint (large — kept inline for now)
  app.use('/mcp-servers/test-oauth', {
    async create(
      data: {
        mcp_url: string;
        mcp_server_id?: string;
        token_url?: string;
        client_id?: string;
        client_secret?: string;
        scope?: string;
        grant_type?: string;
        start_browser_flow?: boolean;
        compatibility_mode?: 'strict' | 'legacy';
        dcr_mode?: MCPOAuthDCRMode;
      },
      params?: AuthenticatedParams & { connection?: { id?: string } }
    ) {
      try {
        // Completing this flow writes a shared token onto the named row and
        // backfills its token endpoint, so the same rule the other flow-start
        // endpoints apply has to apply here. Testing a not-yet-created server
        // passes no id and is unaffected.
        if (data.mcp_server_id) {
          await runInOAuthTenantScope(
            db,
            tenantIdFromParams(params as AuthenticatedParams | undefined),
            () =>
              loadMcpServerForCaller(
                db,
                data.mcp_server_id as string,
                params as AuthenticatedParams | undefined
              )
          );
        }

        console.log('[OAuth Test] Probing configured MCP server');

        let probeResponse: Response;
        try {
          probeResponse = await oauthFetch(data.mcp_url, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch (fetchError) {
          return {
            success: false,
            error: `Failed to connect to MCP server: ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
          };
        }

        if (probeResponse.status !== 401) {
          const fallbackProbe = await probeMcpAuthViaReadOnlyToolCall(data.mcp_url);
          if (fallbackProbe) {
            console.log(
              '[OAuth Test] Handshake-level probe returned no auth requirement; ' +
                'a read-only tool call did — server defers auth to tool invocation.'
            );
            probeResponse = fallbackProbe;
          }
        }

        const wwwAuthenticate = probeResponse.headers.get('www-authenticate');
        const allHeaders: Record<string, string> = {};
        probeResponse.headers.forEach((value, key) => {
          allHeaders[key] = value;
        });
        console.log(`[OAuth Test] Probe response status=${probeResponse.status}`);

        const compatibilityMode = data.compatibility_mode ?? 'strict';
        let metadataUrl: string | null = null;
        let prefetchedAuthServerMetadata:
          | import('@disco/core/tools/mcp/oauth-mcp-transport').AuthorizationServerMetadata
          | null = null;
        let discoverySource: string | null = null;
        if (probeResponse.status === 401) {
          const { resolveMCPOAuthDiscovery } = await import(
            '@disco/core/tools/mcp/oauth-mcp-transport'
          );
          const discovery = await resolveMCPOAuthDiscovery(wwwAuthenticate, data.mcp_url, {
            compatibilityMode,
            allowLocalhostHttp: !durableOAuthFlows,
          });
          if (discovery?.kind === 'resource-metadata') {
            metadataUrl = discovery.metadataUrl;
            discoverySource = `RFC 9728 ${discovery.source}`;
            console.log(`[OAuth Test] Resolved resource metadata source=${discovery.source}`);
          } else if (discovery?.kind === 'authorization-server') {
            prefetchedAuthServerMetadata = discovery.authServerMetadata;
            discoverySource = `AS-direct (${discovery.discoveredAt})`;
            console.log('[OAuth Test] Resolved authorization-server metadata directly');
          }
        }

        if (probeResponse.status === 401 && (metadataUrl || prefetchedAuthServerMetadata)) {
          console.log('[OAuth Test] OAuth 2.1 auto-discovery detected');

          if (data.start_browser_flow) {
            if (!hasMinimumRole((params as AuthenticatedParams)?.user?.role, ROLES.ADMIN)) {
              throw new Forbidden('Shared MCP OAuth grants can only be started by an admin');
            }
            console.log('[OAuth Test] Starting browser-based OAuth 2.1 flow...');

            try {
              const connection = (params as AuthenticatedParams)?.connection as
                | { id?: string }
                | undefined;

              // Route through the daemon's two-phase flow so the redirect_uri
              // is the daemon's public base URL (browser-reachable for any
              // user) rather than a 127.0.0.1 callback server bound to the
              // daemon process.
              let started: StartTwoPhaseOAuthAndAwaitResult;
              try {
                started = await startTwoPhaseMCPOAuthFlowAndAwaitToken({
                  mcpUrl: data.mcp_url,
                  wwwAuthenticate: wwwAuthenticate || '',
                  resourceMetadataUrl: metadataUrl ?? undefined,
                  prefetchedAuthServerMetadata: prefetchedAuthServerMetadata ?? undefined,
                  mcpServerId: data.mcp_server_id,
                  userId: (params as AuthenticatedParams)?.user?.user_id,
                  // Test endpoint mirrors the previous saveOAuth21TokenToDB
                  // call (writes to the shared MCP server row, not per-user).
                  oauthMode: 'shared',
                  clientId: data.client_id,
                  tenantId: tenantIdFromParams(params as AuthenticatedParams | undefined),
                  socketId: connection?.id,
                  clientSecret: data.client_secret,
                  scope: data.scope,
                  compatibilityMode,
                  dcrMode: data.dcr_mode,
                });
              } catch (err) {
                if (err instanceof PublicBaseUrlNotConfiguredError) {
                  return { success: false, error: err.message, oauthType: 'oauth2.1' };
                }
                throw err;
              }

              const tokenResponse = await started.awaitToken();

              const testResponse = await oauthFetch(data.mcp_url, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${tokenResponse.access_token}`,
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
                signal: AbortSignal.timeout(15_000),
              });

              return {
                success: true,
                oauthType: 'oauth2.1',
                message: 'OAuth 2.1 authentication successful!',
                tokenValid: true,
                mcpStatus: testResponse.status,
                mcpStatusText: testResponse.statusText,
              };
            } catch (flowError) {
              console.error(
                `[OAuth Test] Browser flow failed category=${
                  flowError instanceof Error ? flowError.name : 'unknown'
                }`
              );
              return {
                success: false,
                error: `OAuth 2.1 browser flow failed: ${flowError instanceof Error ? flowError.message : String(flowError)}`,
                oauthType: 'oauth2.1',
              };
            }
          }

          // Just validate metadata without browser flow
          try {
            // AS-direct path: we already have AS metadata, no resource metadata
            // to fetch. Short-circuit with what we discovered.
            if (prefetchedAuthServerMetadata) {
              return {
                success: true,
                oauthType: 'oauth2.1',
                message: prefetchedAuthServerMetadata.registration_endpoint
                  ? `OAuth 2.1 auto-discovery successful via ${discoverySource} (DCR supported). Click "Start OAuth Flow" to authenticate.`
                  : `OAuth 2.1 auto-discovery successful via ${discoverySource}. Click "Start OAuth Flow" to authenticate.`,
                authServerMetadata: {
                  authorizationEndpoint: prefetchedAuthServerMetadata.authorization_endpoint,
                  tokenEndpoint: prefetchedAuthServerMetadata.token_endpoint,
                  registrationEndpoint: prefetchedAuthServerMetadata.registration_endpoint,
                },
                supportsDynamicClientRegistration:
                  !!prefetchedAuthServerMetadata.registration_endpoint,
                requiresBrowserFlow: true,
                discoverySource,
              };
            }

            // RFC 9728 path: fetch resource metadata to get the AS URL.
            // (Above guard ensures `metadataUrl` is set when we reach here.)
            const rfc9728Url = metadataUrl as string;
            const metadataResponse = await oauthFetch(rfc9728Url);
            if (!metadataResponse.ok) {
              return {
                success: false,
                error: `OAuth resource metadata endpoint returned ${metadataResponse.status}`,
                oauthType: 'oauth2.1',
                metadataUrl: rfc9728Url,
                requiresBrowserFlow: true,
              };
            }

            const metadata = (await metadataResponse.json()) as {
              authorization_servers?: string[];
              scopes_supported?: string[];
            };
            if (!metadata.authorization_servers || metadata.authorization_servers.length === 0) {
              return {
                success: false,
                error: 'OAuth resource metadata missing authorization_servers',
                oauthType: 'oauth2.1',
                metadataUrl: rfc9728Url,
                metadata,
              };
            }

            const authServerUrl = metadata.authorization_servers[0];
            // Reuse core's fetchAuthorizationServerMetadata so we get RFC 8414
            // path-aware insertion + OIDC path-append fallback. The previous
            // hand-rolled `${authServerUrl}${wellKnownPath}` loop only worked
            // for root-issuer servers and silently mis-reported "no metadata"
            // for path-bearing issuers.
            const { fetchAuthorizationServerMetadata } = await import(
              '@disco/core/tools/mcp/oauth-mcp-transport'
            );
            let authServerMetadata: {
              authorization_endpoint?: string;
              token_endpoint?: string;
              registration_endpoint?: string;
            } | null = null;
            try {
              authServerMetadata = await fetchAuthorizationServerMetadata(authServerUrl);
              console.log('[OAuth Test] Authorization-server metadata resolved');
            } catch {
              console.log('[OAuth Test] Authorization-server metadata unavailable');
            }

            return {
              success: true,
              oauthType: 'oauth2.1',
              message: authServerMetadata?.registration_endpoint
                ? 'OAuth 2.1 auto-discovery successful (DCR supported). Click "Start OAuth Flow" to authenticate.'
                : 'OAuth 2.1 auto-discovery successful. Click "Start OAuth Flow" to authenticate.',
              metadataUrl: rfc9728Url,
              authorizationServers: metadata.authorization_servers,
              scopesSupported: metadata.scopes_supported,
              authServerMetadata: authServerMetadata
                ? {
                    authorizationEndpoint: authServerMetadata.authorization_endpoint,
                    tokenEndpoint: authServerMetadata.token_endpoint,
                    registrationEndpoint: authServerMetadata.registration_endpoint,
                  }
                : null,
              supportsDynamicClientRegistration: !!authServerMetadata?.registration_endpoint,
              requiresBrowserFlow: true,
            };
          } catch (metadataError) {
            return {
              success: false,
              error: `Failed to fetch OAuth metadata: ${metadataError instanceof Error ? metadataError.message : String(metadataError)}`,
              oauthType: 'oauth2.1',
              metadataUrl: metadataUrl ?? undefined,
            };
          }
        }

        if (probeResponse.ok) {
          return {
            success: true,
            oauthType: 'none',
            message: 'MCP server accessible without authentication',
            mcpStatus: probeResponse.status,
          };
        }

        if (probeResponse.status === 401) {
          let responseBody = '';
          try {
            responseBody = await probeResponse.text();
          } catch {
            /* Ignore */
          }

          if (data.client_id && data.client_secret) {
            console.log('[OAuth Test] Using Client Credentials flow');
            const { fetchOAuthToken, inferOAuthTokenUrl } = await import(
              '@disco/core/tools/mcp/oauth-auth'
            );
            let tokenUrl = data.token_url;
            let tokenUrlSource: 'provided' | 'auto-detected' = 'provided';
            if (!tokenUrl) {
              tokenUrl = inferOAuthTokenUrl(data.mcp_url);
              tokenUrlSource = 'auto-detected';
              if (!tokenUrl)
                return {
                  success: false,
                  error: 'Could not auto-detect OAuth token URL. Please provide it explicitly.',
                  oauthType: 'client_credentials',
                };
            }
            const { token, debugInfo } = await fetchOAuthToken(
              {
                token_url: tokenUrl,
                client_id: data.client_id,
                client_secret: data.client_secret,
                scope: data.scope,
                grant_type: data.grant_type || 'client_credentials',
                allowLocalhostHttp: !durableOAuthFlows,
                cacheNamespace: [
                  tenantIdFromParams(params as AuthenticatedParams | undefined) ?? '<standalone>',
                  data.mcp_server_id ?? '<unsaved>',
                  (params as AuthenticatedParams | undefined)?.user?.user_id ?? '<unknown-user>',
                ].join(':'),
                cache: !durableOAuthFlows,
              },
              true
            );
            let mcpStatus: number | undefined;
            let mcpStatusText: string | undefined;
            try {
              const mcpResponse = await oauthFetch(data.mcp_url, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
              });
              mcpStatus = mcpResponse.status;
              mcpStatusText = mcpResponse.statusText;
            } catch (mcpError) {
              mcpStatusText = mcpError instanceof Error ? mcpError.message : 'Connection failed';
            }
            return {
              success: true,
              oauthType: 'client_credentials',
              tokenValid: true,
              tokenUrlSource,
              mcpStatus,
              mcpStatusText,
              debugInfo,
            };
          }

          return {
            success: false,
            error:
              'Server requires authentication (401) but OAuth 2.1 auto-discovery failed at every step.',
            oauthType: 'unknown',
            mcpStatus: probeResponse.status,
            wwwAuthenticate: wwwAuthenticate || '<not present>',
            responseHeaders: allHeaders,
            responseBody: responseBody.substring(0, 500),
            hint:
              `${DISCOVERY_CASCADE_TRIED} ` +
              'None returned valid metadata. Options: (a) provide Client Credentials with explicit token URL, ' +
              '(b) ask the MCP server operator to publish OAuth metadata, or (c) configure manual OAuth URLs in the server settings.',
          };
        }

        return {
          success: false,
          error: `MCP server returned ${probeResponse.status} ${probeResponse.statusText}`,
          mcpStatus: probeResponse.status,
        };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  app.service('mcp-servers/test-oauth').hooks({ before: { create: [ctx.requireAuth] } });

  // OAuth start endpoint
  app.use('/mcp-servers/oauth-start', {
    async create(
      data: { mcp_url?: string; mcp_server_id?: string; client_id?: string },
      params?: AuthenticatedParams
    ) {
      try {
        console.log('[OAuth Start] Starting two-phase OAuth flow');
        const userId = params?.user?.user_id;
        const tenantId = tenantIdFromParams(params);

        let oauthMode: 'per_user' | 'shared' | undefined;
        let authorizationUrlOverride: string | undefined;
        let tokenUrlOverride: string | undefined;
        let clientSecretOverride: string | undefined;
        let clientIdFromConfig: string | undefined;
        let scopeOverride: string | undefined;
        let compatibilityMode: 'strict' | 'legacy' = 'strict';
        let dcrMode: MCPOAuthDCRMode | undefined;
        const savedServerId = data.mcp_server_id;
        // Its stored OAuth client configuration belongs to whoever owns the
        // row; a caller who may not use the server may not borrow it either.
        const savedServer = savedServerId
          ? await runInOAuthTenantScope(db, tenantId, () => {
              return loadMcpServerForCaller(db, savedServerId, params);
            })
          : null;

        if (
          savedServerId &&
          (!savedServer?.enabled || !savedServer.url || savedServer.auth?.type !== 'oauth')
        ) {
          return {
            success: false,
            error:
              'OAuth requires an enabled, saved MCP server in the current tenant. Save changes, then restart OAuth.',
          } satisfies MCPOAuthStartFailure;
        }

        // Once an ID is supplied, its tenant-scoped row is authoritative for
        // the provider URL and client configuration. The duplicate payload
        // fields remain accepted only for older callers.
        const effectiveMcpUrl = savedServer?.url ?? data.mcp_url;
        if (!effectiveMcpUrl) {
          return {
            success: false,
            error: 'OAuth requires a saved MCP server URL. Save changes, then restart OAuth.',
          } satisfies MCPOAuthStartFailure;
        }

        // PostgreSQL is the shared authority, so reject transient or stale
        // server input before the first outbound probe. Doing this only in the
        // later flow helper would still let any authenticated caller use
        // mcp_url as an arbitrary pre-validation network destination.
        if (
          durableOAuthFlows &&
          (!savedServer?.enabled ||
            savedServer.url !== effectiveMcpUrl ||
            savedServer.auth?.type !== 'oauth')
        ) {
          return {
            success: false,
            error:
              'PostgreSQL OAuth requires an enabled, saved MCP server matching this request. Save changes, then restart OAuth.',
          } satisfies MCPOAuthStartFailure;
        }

        if (savedServer?.auth?.type === 'oauth') {
          oauthMode = savedServer.auth.oauth_mode || 'per_user';
          authorizationUrlOverride = savedServer.auth.oauth_authorization_url;
          tokenUrlOverride = savedServer.auth.oauth_token_url;
          clientIdFromConfig = savedServer.auth.oauth_client_id;
          clientSecretOverride = savedServer.auth.oauth_client_secret;
          scopeOverride = savedServer.auth.oauth_scope;
          compatibilityMode = savedServer.auth.oauth_compatibility_mode ?? 'strict';
          dcrMode = savedServer.auth.oauth_dcr_mode;
          if (oauthMode === 'shared') {
            const currentUser =
              durableOAuthFlows && tenantId && userId
                ? await runInOAuthTenantScope(db, tenantId, () =>
                    new UsersRepository(db).findById(userId)
                  )
                : params?.user;
            if (!hasMinimumRole(currentUser?.role, ROLES.ADMIN)) {
              throw new Forbidden('Shared MCP OAuth grants can only be started by an admin');
            }
          }
        }

        let probeResponse = await oauthFetch(effectiveMcpUrl, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
          signal: AbortSignal.timeout(15_000),
        });

        if (probeResponse.status !== 401) {
          const fallbackProbe = await probeMcpAuthViaReadOnlyToolCall(effectiveMcpUrl);
          if (fallbackProbe) {
            console.log(
              '[OAuth Start] Handshake-level probe returned no auth requirement; ' +
                'a read-only tool call did — server defers auth to tool invocation.'
            );
            probeResponse = fallbackProbe;
          }
        }

        if (probeResponse.status !== 401) {
          return {
            success: false,
            error: 'Server did not return 401 — OAuth 2.1 authentication may not be required',
          } satisfies MCPOAuthStartFailure;
        }

        const wwwAuthenticate = probeResponse.headers.get('www-authenticate') || '';
        const { resolveMCPOAuthDiscovery } = await import(
          '@disco/core/tools/mcp/oauth-mcp-transport'
        );
        const discovery = await resolveMCPOAuthDiscovery(wwwAuthenticate, effectiveMcpUrl, {
          compatibilityMode,
          allowLocalhostHttp: !durableOAuthFlows,
        });
        if (!discovery) {
          return {
            success: false,
            error: `Server returned 401 but does not advertise OAuth metadata. ${DISCOVERY_CASCADE_TRIED} None succeeded.`,
          } satisfies MCPOAuthStartFailure;
        }

        const connection = params?.connection as { id?: string } | undefined;
        const socketId = connection?.id;

        let result: StartTwoPhaseOAuthResult;
        try {
          result = await startTwoPhaseMCPOAuthFlow({
            mcpUrl: effectiveMcpUrl,
            wwwAuthenticate,
            resourceMetadataUrl:
              discovery.kind === 'resource-metadata' ? discovery.metadataUrl : undefined,
            prefetchedAuthServerMetadata:
              discovery.kind === 'authorization-server' ? discovery.authServerMetadata : undefined,
            mcpServerId: savedServerId,
            userId,
            oauthMode,
            clientId: savedServer ? clientIdFromConfig : data.client_id,
            clientSecret: clientSecretOverride,
            authorizationUrlOverride,
            tokenUrlOverride,
            scope: scopeOverride,
            tenantId,
            socketId,
            compatibilityMode,
            dcrMode,
          });
        } catch (err) {
          if (err instanceof PublicBaseUrlNotConfiguredError) {
            console.error('[OAuth Start]', err.message);
            return {
              success: false,
              error: err.message,
            } satisfies MCPOAuthStartFailure;
          }
          throw err;
        }

        return {
          success: true,
          authorizationUrl: result.authorizationUrl,
          attempt_id: result.attemptId,
          state: result.state,
          message:
            'Browser opened for authentication. After signing in, copy the callback URL and paste it below.',
        };
      } catch (error) {
        console.error(
          `[OAuth Start] Failed category=${error instanceof Error ? error.name : 'unknown'}`
        );
        const diagnostic = error instanceof OAuthDCRFailure ? error.diagnostic : undefined;
        const redirectUri = diagnostic
          ? await resolveMCPOAuthRedirectUri().catch(() => null)
          : null;
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          ...(diagnostic ? { diagnostic } : {}),
          ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        } satisfies MCPOAuthStartFailure;
      }
    },
  });

  app.service('mcp-servers/oauth-start').hooks({ before: { create: [ctx.requireAuth] } });

  // OAuth complete endpoint
  app.use('/mcp-servers/oauth-complete', {
    async create(
      data: { callback_url: string } | { code: string; state: string; iss?: string },
      params?: AuthenticatedParams
    ) {
      let pendingFlow: PendingOAuthFlow | undefined;
      let completionStatus: 'failed' | 'ambiguous' | undefined;
      try {
        const { completeMCPOAuthFlow, parseOAuthCallback } = await import(
          '@disco/core/tools/mcp/oauth-mcp-transport'
        );
        let code: string;
        let state: string;
        let issuer: string | undefined;
        if ('callback_url' in data) {
          const parsed = parseOAuthCallback(data.callback_url);
          code = parsed.code;
          state = parsed.state;
          issuer = parsed.issuer;
        } else {
          code = data.code;
          state = data.state;
          issuer = data.iss;
        }

        const activeTenantId = tenantIdFromParams(params);
        const activeUserId = params?.user?.user_id as UserID | undefined;
        if (durableOAuthFlows) {
          if (!activeTenantId || !activeUserId) {
            throw new Error('OAuth completion is missing authenticated tenant/user context');
          }
          const claimed = await durableOAuthFlows.claimForUser(activeTenantId, activeUserId, state);
          if (claimed.outcome === 'not_claimed') {
            return {
              success: claimed.flow?.status === 'succeeded',
              error:
                claimed.flow?.status === 'succeeded'
                  ? undefined
                  : terminalMessageForStatus(claimed.flow?.status ?? 'expired'),
              tokenObtained: claimed.flow?.status === 'succeeded',
            };
          }
          pendingFlow = pendingFromDurableClaim(durableOAuthFlows.openClaim(claimed.flow, state));
        } else {
          pendingFlow = pendingOAuthFlows.get(state);
          if (!pendingFlow) {
            return {
              success: false,
              error: 'OAuth flow expired or not found. Please start the flow again.',
            };
          }
          if (pendingFlow.tenantId && activeTenantId && pendingFlow.tenantId !== activeTenantId) {
            return {
              success: false,
              error: 'OAuth flow belongs to a different tenant. Please restart the OAuth flow.',
            };
          }
          if (pendingFlow.userId && activeUserId && pendingFlow.userId !== activeUserId) {
            return {
              success: false,
              error: 'OAuth flow belongs to a different user. Please restart the OAuth flow.',
            };
          }
          pendingOAuthFlows.delete(state);
          markLocalOAuthAttempt(pendingFlow, 'exchanging');
        }

        await assertDurableFlowStillAuthorized(pendingFlow);
        const tokenResponse = await completeMCPOAuthFlow(pendingFlow.context, code, state, {
          cacheToken: false,
          issuer,
        });
        await persistOAuthTokenForPendingFlow(tokenResponse, pendingFlow, 'OAuth Complete');
        if (!pendingFlow.durableRecord) markLocalOAuthAttempt(pendingFlow, 'succeeded');
        emitOAuthCompletion(pendingFlow, true);
        return { success: true, message: 'OAuth authentication successful!', tokenObtained: true };
      } catch (error) {
        if (pendingFlow) {
          const classification = classifyMCPOAuthCompletionFailure(error);
          const { ambiguous, failureCode } = classification;
          completionStatus = classification.status;
          if (pendingFlow.durableRecord) {
            try {
              await durableOAuthFlows!.finish(
                pendingFlow.durableRecord,
                completionStatus,
                failureCode
              );
            } catch {}
          } else {
            markLocalOAuthAttempt(pendingFlow, completionStatus, failureCode);
          }
          emitOAuthCompletion(pendingFlow, false);
          pendingFlow.tokenReject?.(
            new Error(
              ambiguous
                ? 'OAuth exchange outcome is ambiguous. Start a new OAuth flow.'
                : 'OAuth provider rejected the authorization. Start a new OAuth flow.'
            )
          );
        }
        console.error(
          `[OAuth Complete] Failed category=${error instanceof Error ? error.name : 'unknown'}`
        );
        return {
          success: false,
          error: pendingFlow
            ? terminalMessageForStatus(completionStatus ?? 'failed')
            : 'OAuth completion could not be validated. Start a new OAuth flow.',
        };
      }
    },
  });
  app.service('mcp-servers/oauth-complete').hooks({ before: { create: [ctx.requireAuth] } });

  // OAuth disconnect
  app.use('/mcp-servers/oauth-disconnect', {
    async create(data: { mcp_server_id: string }, params?: AuthenticatedParams) {
      await loadMcpServerForCaller(db, data.mcp_server_id, params);
      const tenantId = tenantIdFromParams(params);
      const currentUser =
        tenantId && params?.user?.user_id
          ? await runInOAuthTenantScope(db, tenantId, () =>
              new UsersRepository(db).findById(params.user!.user_id)
            )
          : params?.user;
      const result = await performOAuthDisconnect({
        userId: params?.user?.user_id,
        isAdmin: hasMinimumRole(currentUser?.role, ROLES.ADMIN),
        mcpServerId: data.mcp_server_id,
        userTokenRepo: new UserMCPOAuthTokenRepository(db),
        mcpServerRepo: new MCPServerRepository(db),
      });

      // Tenant-qualified hint only; every receiving tab refetches durable
      // status before changing its auth UI.
      if (result.success && params?.user?.user_id && tenantId) {
        const room =
          result.oauthMode === 'shared'
            ? tenantChannelName(tenantId)
            : tenantUserChannelName(tenantId, params.user.user_id);
        emitHaNativeSocketEvent(app.io.to(room), 'oauth:disconnected', {
          mcp_server_id: data.mcp_server_id as MCPServerID,
        });
      }

      return result;
    },
  });
  app.service('mcp-servers/oauth-disconnect').hooks({ before: { create: [ctx.requireAuth] } });

  // OAuth status
  app.use('/mcp-servers/oauth-status', {
    async find(params?: AuthenticatedParams) {
      const userId = params?.user?.user_id;
      if (!userId) return { authenticated_server_ids: [] };
      try {
        const userTokenRepo = new UserMCPOAuthTokenRepository(db);
        const serverRepo = new MCPServerRepository(db);
        const authenticatedServerIds = await resolveAuthenticatedServerIds({
          viewer: { user_id: userId as UserID, role: params?.user?.role },
          listForUser: (id) => userTokenRepo.listForUser(id),
          listShared: () => userTokenRepo.listShared(),
          findServer: (serverId) => serverRepo.findById(serverId),
          requireGrantBinding: isPostgresDatabaseHandle(db),
          isGrantBoundToServer: (server, grant) =>
            isMCPOAuthGrantBoundToServer(process.env.DISCO_MASTER_SECRET!, server, grant),
        });
        return { authenticated_server_ids: authenticatedServerIds };
      } catch (error) {
        console.error(
          `[OAuth Status] Token lookup failed category=${
            error instanceof Error ? error.name : 'unknown'
          }`
        );
        return { authenticated_server_ids: [] };
      }
    },
  });
  app.service('mcp-servers/oauth-status').hooks({ before: { find: [ctx.requireAuth] } });

  // Authoritative, user-bound pending-attempt status. The UI polls this after
  // opening the provider page; realtime completion is only a latency hint.
  const oauthAttemptStatusService = {
    async get(attemptId: string, params?: AuthenticatedParams) {
      const tenantId = tenantIdFromParams(params);
      const userId = params?.user?.user_id as UserID | undefined;
      if (!tenantId || !userId) throw new NotAuthenticated('OAuth status requires authentication');

      if (durableOAuthFlows) {
        const attempt = await durableOAuthFlows.getForUser(
          tenantId,
          userId,
          attemptId as MCPOAuthAttemptID
        );
        if (!attempt) return { status: 'not_found' as const };
        return {
          status: attempt.status,
          mcp_server_id: attempt.mcpServerId,
          oauth_mode: attempt.oauthMode,
          failure_code: attempt.failureCode ?? undefined,
        };
      }

      const attempt = localOAuthAttemptStatuses.get(attemptId as MCPOAuthAttemptID);
      if (
        !attempt ||
        attempt.userId !== userId ||
        (attempt.tenantId && attempt.tenantId !== tenantId)
      ) {
        return { status: 'not_found' as const };
      }
      return {
        status: attempt.status,
        mcp_server_id: attempt.mcpServerId,
        oauth_mode: attempt.oauthMode,
        failure_code: attempt.failureCode,
      };
    },
  };
  app.use('/mcp-servers/oauth-attempt-status', oauthAttemptStatusService, {
    methods: ['get'],
    docs: { idType: 'string' },
    // biome-ignore lint/suspicious/noExplicitAny: feathers-swagger docs option not typed in FeathersJS
  } as any);
  app.service('mcp-servers/oauth-attempt-status').hooks({
    before: { get: [ctx.requireAuth] },
  });

  registerMcpTokenServices(ctx, flows);
  registerMcpDiscovery(ctx, flows);
  return { oauthCallbackHandler };
}
