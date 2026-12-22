import { PublicBaseUrlNotConfiguredError } from '@disco/core/config';
import { isPostgresDatabaseHandle, UserMCPOAuthTokenRepository } from '@disco/core/db';
import { Forbidden, NotAuthenticated } from '@disco/core/feathers';
import type {
  AuthenticatedParams,
  MCPAuth,
  MCPServer,
  MCPServerID,
  UserID,
} from '@disco/core/types';
import { hasMinimumRole, ROLES } from '@disco/core/types';
import type { OAuthFlows } from './mcp-oauth-flows.js';
import { runInOAuthTenantScope } from './oauth-auth-helpers.js';
import type { RegisterServicesContext } from './register-services.js';
import { isMCPOAuthGrantBoundToServer } from './services/mcp-oauth-grant-binding.js';
import { persistDiscoveredMCPCapabilities } from './utils/mcp-discovered-capabilities.js';
import { loadMcpServerForCaller } from './utils/mcp-server-authorization.js';
export function registerMcpDiscovery(
  ctx: RegisterServicesContext,
  {
    tenantIdFromParams,
    durableOAuthFlows,
    oauthFetch,
    startTwoPhaseMCPOAuthFlowAndAwaitToken,
  }: OAuthFlows
) {
  const { db, app } = ctx;

  /**
   * Discovery refreshes a server's capability list, which means opening its
   * transport with its stored credential and then writing `tools` / `resources`
   * / `prompts` back onto the row. That is a narrow mutation of its own, not
   * ordinary configuration CRUD, so it does not run through
   * `authorizeMcpServerWrite` — but it still needs an answer to "whose server
   * is this?".
   *
   * Admins keep the reach they had. Members gain exactly one thing: a server
   * they own, whatever its scope — which is what a marketplace install is.
   * Shared servers stay admin-only here, as they were before ownership
   * existed; nothing in this phase asks to widen an endpoint that makes an
   * outbound request on a shared credential.
   *
   * Ownership, not scope, is the discriminator, and the `scope === 'session'
   * → admin only` line this replaced is not a rule to restore. That line dates
   * from #960, when every row was shared and scope was the only thing there
   * was to key on; it was never a decision about a session-scoped row somebody
   * owns, because none existed. A marketplace install is exactly that row, so
   * keying on scope would mean the member who installed a server could never
   * refresh its capabilities.
   *
   * Nothing that existed before this loosens: a pre-ownership row has
   * `owner_user_id = NULL`, so the owner test fails and it falls through to
   * the admin check exactly as it used to. The caller-visibility gate in front
   * of this (`loadMcpServerForCaller`) is a separate question and still runs —
   * it answers whether the row may be named at all.
   */
  const denyDiscoverOfAnotherUsersServer = (
    server: MCPServer,
    params?: AuthenticatedParams
  ): { success: false; error: string } | null => {
    if (!params?.provider || !params.user) return null;
    if (hasMinimumRole(params.user.role?.toLowerCase(), ROLES.ADMIN)) return null;
    if (server.owner_user_id && server.owner_user_id === params.user.user_id) return null;
    return {
      success: false,
      error: 'Access denied: only an admin or the server owner can discover this MCP server',
    };
  };

  // Discover endpoint
  app.use('/mcp-servers/discover', {
    async create(
      data: {
        mcp_server_id?: string;
        url?: string;
        transport?: 'http' | 'sse';
        auth?: {
          type: 'none' | 'bearer' | 'jwt' | 'oauth';
          token?: string;
          api_url?: string;
          api_token?: string;
          api_secret?: string;
          oauth_token_url?: string;
          oauth_client_id?: string;
          oauth_client_secret?: string;
          oauth_scope?: string;
          oauth_grant_type?: string;
          oauth_mode?: 'per_user' | 'shared';
        };
        headers?: Record<string, string>;
      },
      params?: AuthenticatedParams
    ) {
      try {
        const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
        const { StreamableHTTPClientTransport } = await import(
          '@modelcontextprotocol/sdk/client/streamableHttp.js'
        );
        const { restoreRedactedMCPAuthSecrets } = await import(
          '@disco/core/tools/mcp/auth-secrets'
        );
        const { resolveMCPAuthHeaders } = await import('@disco/core/tools/mcp/jwt-auth');
        const { mergeMCPRemoteHeaders, restoreRedactedMCPCustomHeaders } = await import(
          '@disco/core/tools/mcp/http-headers'
        );
        const tenantId = tenantIdFromParams(params);

        const validateUrl = (url: string): { valid: boolean; error?: string } => {
          try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              return { valid: false, error: 'Only HTTP and HTTPS protocols are allowed' };
            }
            return { valid: true };
          } catch {
            return { valid: false, error: 'Invalid URL format' };
          }
        };

        // Skip pre-resolution URL validation for templated URLs — `new URL()`
        // rejects whitespace inside `{{ user.env.X }}` (and full-URL templates
        // like `{{ user.env.MCP_URL }}` have no scheme yet), so validating
        // pre-resolution would block legitimate templates from ever reaching
        // the resolver. The resolved URL is re-validated below before use.
        const isTemplated = (url: string): boolean => url.includes('{{');

        const hasInlineConfig = !!data.url;
        // `auth` is typed as the canonical MCPAuth (rather than narrowing to
        // `typeof data.auth`) so the resolved auth from
        // `resolveProbeServerTemplates` flows back in without casts.
        let serverConfig: {
          url: string;
          transport: 'http' | 'sse' | 'stdio';
          auth?: MCPAuth;
          headers?: Record<string, string>;
          name?: string;
          scope?: string;
          owner_user_id?: string;
        };
        let serverId: string | undefined;

        if (hasInlineConfig) {
          if (!isTemplated(data.url!)) {
            const urlValidation = validateUrl(data.url!);
            if (!urlValidation.valid) return { success: false, error: urlValidation.error };
          }
          serverConfig = {
            url: data.url!,
            transport: data.transport || 'http',
            auth: data.auth,
            headers: data.headers,
            name: 'inline-test',
          };
          if (data.mcp_server_id) {
            const server = await runInOAuthTenantScope(db, tenantId, () =>
              loadMcpServerForCaller(db, data.mcp_server_id as string, params)
            );
            const denial = denyDiscoverOfAnotherUsersServer(server, params);
            if (denial) return denial;
            serverConfig.auth = restoreRedactedMCPAuthSecrets({
              current: server.auth,
              next: data.auth,
            });
            serverConfig.headers = restoreRedactedMCPCustomHeaders({
              current: server.headers,
              next: data.headers,
            });
            serverId = data.mcp_server_id;
          }
        } else if (data.mcp_server_id) {
          const server = await runInOAuthTenantScope(db, tenantId, () =>
            loadMcpServerForCaller(db, data.mcp_server_id as string, params)
          );
          const denial = denyDiscoverOfAnotherUsersServer(server, params);
          if (denial) return denial;
          if (server.url && !isTemplated(server.url)) {
            const urlValidation = validateUrl(server.url);
            if (!urlValidation.valid) return { success: false, error: urlValidation.error };
          }
          serverConfig = {
            url: server.url || '',
            transport: (server.transport as 'http' | 'sse') || (server.url ? 'http' : 'stdio'),
            auth: server.auth,
            headers: server.headers,
            name: server.name,
            scope: server.scope,
            owner_user_id: server.owner_user_id,
          };
          serverId = data.mcp_server_id;
        } else {
          return { success: false, error: 'Either mcp_server_id or url is required' };
        }

        if (serverConfig.transport === 'stdio' || !serverConfig.url) {
          return {
            success: false,
            error: `Connection test not supported for stdio servers (requires active session)`,
          };
        }

        // Resolve {{ user.env.X }} templates in url/auth using the caller's
        // user env vars. The executor does this at session runtime via
        // process.env + DISCO_USER_ENV_KEYS, but the daemon's process.env
        // never holds user secrets — so we pull them from the DB here. Without
        // this, Test Connection sends the literal `Bearer {{ user.env.X }}`
        // string and the MCP server returns 401, even though the server works
        // fine in real sessions.
        //
        // The endpoint is gated by `requireAuth` (see hook registration
        // below), so a missing user_id here means the auth contract was
        // bypassed somewhere upstream — fail loud rather than silently
        // skip resolution and ship literal templates upstream.
        const userId = params?.user?.user_id as UserID | undefined;
        if (!userId) {
          throw new NotAuthenticated('MCP discover requires an authenticated user');
        }

        const { resolveUserEnvironment } = await import('@disco/core/config');
        const { resolveProbeServerTemplates } = await import('./utils/mcp-probe-templates.js');

        const userEnv = await runInOAuthTenantScope(db, tenantId, () =>
          resolveUserEnvironment(userId, db)
        );
        const resolution = resolveProbeServerTemplates(
          {
            url: serverConfig.url,
            transport: serverConfig.transport,
            auth: serverConfig.auth,
            headers: serverConfig.headers,
            name: serverConfig.name,
            mcpServerId: serverId,
          },
          userEnv
        );

        if (!resolution.ok) {
          return { success: false, error: resolution.error };
        }

        serverConfig.auth = resolution.resolved.auth;
        serverConfig.headers = resolution.resolved.headers;
        // Re-validate whenever the input URL was templated, even if the
        // resolved string happens to match the input (e.g., a user env
        // value that itself looks like the template). Pre-resolution
        // validation is skipped for templated URLs, so this is the only
        // gate that runs for them.
        if (resolution.resolved.url !== serverConfig.url || isTemplated(serverConfig.url)) {
          const recheck = validateUrl(resolution.resolved.url);
          if (!recheck.valid) return { success: false, error: recheck.error };
          serverConfig.url = resolution.resolved.url;
        }

        console.log('[MCP Discovery] Starting test for:', serverConfig.name || 'inline-config');

        let authHeaders = await resolveMCPAuthHeaders(serverConfig.auth, serverConfig.url, {
          allowLocalhostHttp: !durableOAuthFlows,
          cacheNamespace: [tenantId ?? '<standalone>', serverId ?? '<unsaved>', userId].join(':'),
          disableProcessTokenCache: !!durableOAuthFlows,
        });

        const probeAndAcquireOAuthToken = async (mcpUrl: string): Promise<string | undefined> => {
          try {
            const probeResponse = await oauthFetch(mcpUrl, {
              method: 'GET',
              headers: mergeMCPRemoteHeaders({
                base: { Accept: 'application/json' },
                custom: serverConfig.headers,
              }) ?? { Accept: 'application/json' },
            });
            const wwwAuthenticate = probeResponse.headers.get('www-authenticate');
            if (probeResponse.status !== 401) return undefined;
            const { resolveMCPOAuthDiscovery } = await import(
              '@disco/core/tools/mcp/oauth-mcp-transport'
            );
            const compatibilityMode = serverConfig.auth?.oauth_compatibility_mode ?? 'strict';
            const discovery = await resolveMCPOAuthDiscovery(wwwAuthenticate, mcpUrl, {
              compatibilityMode,
              allowLocalhostHttp: !durableOAuthFlows,
            });
            if (!discovery) return undefined;

            // Route through the daemon's two-phase flow (callback → daemon's
            // public URL) instead of the legacy 127.0.0.1 callback server, so
            // remote browsers can complete the redirect on a deployed Disco.
            const connection = params?.connection as { id?: string } | undefined;
            if (
              (serverConfig.auth?.oauth_mode ?? 'per_user') === 'shared' &&
              !hasMinimumRole(params?.user?.role, ROLES.ADMIN)
            ) {
              throw new Forbidden('Shared MCP OAuth grants can only be started by an admin');
            }
            const started = await startTwoPhaseMCPOAuthFlowAndAwaitToken({
              mcpUrl,
              wwwAuthenticate: wwwAuthenticate || '',
              resourceMetadataUrl:
                discovery.kind === 'resource-metadata' ? discovery.metadataUrl : undefined,
              prefetchedAuthServerMetadata:
                discovery.kind === 'authorization-server'
                  ? discovery.authServerMetadata
                  : undefined,
              mcpServerId: serverId,
              userId: params?.user?.user_id,
              // PostgreSQL requires this saved server binding. SQLite retains
              // the historical inline/standalone path for compatibility.
              oauthMode: serverConfig.auth?.oauth_mode ?? 'per_user',
              clientId: serverConfig.auth?.oauth_client_id,
              clientSecret: serverConfig.auth?.oauth_client_secret,
              authorizationUrlOverride: serverConfig.auth?.oauth_authorization_url,
              tokenUrlOverride: serverConfig.auth?.oauth_token_url,
              scope: serverConfig.auth?.oauth_scope,
              compatibilityMode,
              dcrMode: serverConfig.auth?.oauth_dcr_mode,
              tenantId,
              socketId: connection?.id,
            });

            const tokenResponse = await started.awaitToken();
            // The callback durably persisted the token row. The access token
            // is returned only to this in-flight request and is never cached
            // in an origin-only process namespace.
            return tokenResponse.access_token;
          } catch (error) {
            // Misconfigured public base URL is a daemon-level problem, not a
            // missing-token signal — re-throw so the discover endpoint can
            // surface it to the caller instead of silently falling through to
            // an unauthenticated MCP probe.
            if (error instanceof PublicBaseUrlNotConfiguredError) throw error;
            console.error(
              `[MCP Discovery] OAuth token acquisition failed category=${
                error instanceof Error ? error.name : 'unknown'
              }`
            );
            return undefined;
          }
        };

        if (!authHeaders && serverConfig.auth?.type === 'oauth' && serverConfig.url) {
          // Durable token rows are the only daemon authority. The old cache
          // keyed solely by MCP origin could cross tenant/server/user grants.
          let oauthToken: string | undefined;
          if (serverId) {
            oauthToken = await runInOAuthTenantScope(db, tenantId, async () => {
              const tokenRepo = new UserMCPOAuthTokenRepository(db);
              const lookupUserId =
                serverConfig.auth?.oauth_mode === 'shared'
                  ? null
                  : ((params?.user?.user_id as UserID | undefined) ?? null);
              const grant = await tokenRepo.getToken(lookupUserId, serverId as MCPServerID);
              if (!grant) return undefined;
              if (
                isPostgresDatabaseHandle(db) &&
                !isMCPOAuthGrantBoundToServer(
                  process.env.DISCO_MASTER_SECRET!,
                  {
                    mcp_server_id: serverId as MCPServerID,
                    enabled: true,
                    transport: serverConfig.transport,
                    url: serverConfig.url,
                    auth: serverConfig.auth,
                  },
                  grant
                )
              ) {
                return undefined;
              }
              if (grant.oauth_token_expires_at && grant.oauth_token_expires_at <= new Date()) {
                return undefined;
              }
              return grant.oauth_access_token;
            });
          }
          if (!oauthToken) {
            const freshToken = await probeAndAcquireOAuthToken(serverConfig.url);
            if (freshToken) oauthToken = freshToken;
          }
          if (oauthToken) authHeaders = { Authorization: `Bearer ${oauthToken}` };
        }

        const headers = mergeMCPRemoteHeaders({
          base: { Accept: 'application/json, text/event-stream' },
          custom: serverConfig.headers,
          auth: authHeaders,
        }) ?? { Accept: 'application/json, text/event-stream' };

        const createMCPConnection = (connHeaders: Record<string, string>) => {
          let sessionId: string | undefined;
          const connSessionAwareFetch: typeof fetch = async (input, init) => {
            if (sessionId && init?.headers) {
              const headersObj =
                init.headers instanceof Headers
                  ? Object.fromEntries(init.headers.entries())
                  : (init.headers as Record<string, string>);
              if (!headersObj['mcp-session-id']) {
                init = { ...init, headers: { ...headersObj, 'mcp-session-id': sessionId } };
              }
            }
            const response = await oauthFetch(input, init);
            const respSessionId = response.headers.get('mcp-session-id');
            if (respSessionId) sessionId = respSessionId;
            return response;
          };
          const transport = new StreamableHTTPClientTransport(new URL(serverConfig.url!), {
            fetch: connSessionAwareFetch,
            requestInit: { headers: connHeaders },
          });
          const mcpClient = new Client(
            { name: 'disco-discovery', version: '1.0.0' },
            { capabilities: {} }
          );
          return { transport, client: mcpClient };
        };

        const hadCachedOAuthToken = !!(authHeaders && serverConfig.auth?.type === 'oauth');
        let { transport: httpTransport, client } = createMCPConnection(headers);
        let connected = false;

        try {
          const connectWithTimeout = async (
            mcpClient: InstanceType<typeof Client>,
            mcpTransport: InstanceType<typeof StreamableHTTPClientTransport>
          ) => {
            const timeout = new Promise<never>((_, reject) => {
              setTimeout(() => reject(new Error('Connection timeout after 10 seconds')), 10000);
            });
            await Promise.race([mcpClient.connect(mcpTransport), timeout]);
          };

          try {
            await connectWithTimeout(client, httpTransport);
          } catch (connectError) {
            if (hadCachedOAuthToken && serverConfig.url && serverConfig.auth?.type === 'oauth') {
              const freshToken = await probeAndAcquireOAuthToken(serverConfig.url);
              if (freshToken) {
                const freshHeaders = mergeMCPRemoteHeaders({
                  base: { Accept: 'application/json, text/event-stream' },
                  custom: serverConfig.headers,
                  auth: { Authorization: `Bearer ${freshToken}` },
                }) ?? { Accept: 'application/json, text/event-stream' };
                const retry = createMCPConnection(freshHeaders);
                httpTransport = retry.transport;
                client = retry.client;
                await connectWithTimeout(client, httpTransport);
              } else {
                throw connectError;
              }
            } else {
              throw connectError;
            }
          }
          connected = true;

          const listTimeout = new Promise<never>((_, reject) => {
            setTimeout(
              () => reject(new Error('List capabilities timeout after 10 seconds')),
              10000
            );
          });

          interface MCPListResult<T> {
            [key: string]: T[];
          }
          type ToolsResult = MCPListResult<{
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
          }>;
          type ResourcesResult = MCPListResult<{ uri: string; name: string; mimeType?: string }>;
          type PromptsResult = MCPListResult<{
            name: string;
            description?: string;
            arguments?: Array<{ name: string; description?: string; required?: boolean }>;
          }>;

          const toolsResult = (await Promise.race([
            client.listTools(),
            listTimeout,
          ])) as ToolsResult;
          const resourcesResult = (await Promise.race([
            client.listResources().catch(() => ({ resources: [] })),
            listTimeout,
          ])) as ResourcesResult;
          const promptsResult = (await Promise.race([
            client.listPrompts().catch(() => ({ prompts: [] })),
            listTimeout,
          ])) as PromptsResult;

          if (serverId) {
            await persistDiscoveredMCPCapabilities(db, tenantId, serverId as MCPServerID, {
              tools: toolsResult.tools.map((t) => ({
                name: t.name,
                description: t.description || '',
                input_schema: t.inputSchema,
              })),
              resources: resourcesResult.resources.map((r) => ({
                uri: r.uri,
                name: r.name,
                mimeType: r.mimeType,
              })),
              prompts: promptsResult.prompts.map((p) => ({
                name: p.name,
                description: p.description || '',
                arguments: p.arguments?.map((a) => ({
                  name: a.name,
                  description: a.description || '',
                  required: a.required,
                })),
              })),
            });
          }

          return {
            success: true,
            capabilities: {
              tools: toolsResult.tools.length,
              resources: resourcesResult.resources.length,
              prompts: promptsResult.prompts.length,
            },
            tools: toolsResult.tools.map((t) => ({
              name: t.name,
              description: t.description || '',
            })),
            resources: resourcesResult.resources.map((r) => ({
              name: r.name,
              uri: r.uri,
              mimeType: r.mimeType,
            })),
            prompts: promptsResult.prompts.map((p) => ({
              name: p.name,
              description: p.description || '',
            })),
          };
        } finally {
          if (connected) {
            try {
              await client.close();
            } catch {
              /* ignore */
            }
          }
        }
      } catch (error) {
        if (error instanceof PublicBaseUrlNotConfiguredError) {
          console.error('[MCP Discovery]', error.message);
          return { success: false, error: error.message };
        }
        console.error(
          `[MCP Discovery] Failed category=${error instanceof Error ? error.name : 'unknown'}`
        );
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  app.service('mcp-servers/discover').hooks({ before: { create: [ctx.requireAuth] } });
}
