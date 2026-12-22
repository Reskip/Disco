import { getCurrentTenantId, resolveMcpMemberPolicy, setMcpMemberPolicy } from '@disco/core/db';
import { BadRequest, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import {
  filterMCPServersForSession,
  isMCPServerUsableInSession,
  MCPServerNotUsableError,
} from '@disco/core/mcp';
import type {
  MCPMemberPolicy,
  MCPMemberPolicySetting,
  Session,
  SessionID,
  SessionMCPServer,
} from '@disco/core/types';
import { MCP_MEMBER_POLICIES, ROLES } from '@disco/core/types';
import { resolveForUserIdWithGate } from './oauth-auth-helpers.js';
import type { RegisterRoutesContext, RouteBindings, RouteParams } from './register-routes.js';
import { createMCPCatalogConnectService } from './services/mcp-catalog-connect.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import {
  redactMCPServerSecrets,
  shouldExposeMCPServerSecrets,
} from './utils/mcp-header-secrets.js';
import { canConfigureMcpServers } from './utils/mcp-server-authorization.js';
import { assertSessionOwnedByActor } from './utils/session-authorization.js';
export function registerSessionSettings(
  {
    app,
    db,
    requireAuth,
    sessionsService,
    sessionMCPServersService,
    sessionEnvSelectionsService,
  }: RegisterRoutesContext,
  { registerAuthenticatedRoute, registerLongAuthenticatedRoute }: RouteBindings
) {
  // Session-scoped runtime configuration is private to the Session owner.
  const requireSessionScopedConfigOwner = async (
    sessionId: string,
    // biome-ignore lint/suspicious/noExplicitAny: FeathersJS params type
    params: any
  ): Promise<void> => {
    const user = params?.user;
    if (!user) {
      throw new NotAuthenticated('Authentication required');
    }
    // Fast-path for service accounts — skip the session lookup entirely.
    if (user._isServiceAccount) return;

    const session = await sessionsService.get(sessionId, { provider: undefined });
    if (!session) {
      throw new NotFound(`Session not found: ${sessionId}`);
    }
    assertSessionOwnedByActor(user, session);
  };

  // Same authorization, but returns the session. MCP routes need its
  // `created_by`: that identity, not the caller's, decides which private
  // servers the session may see, so it has to be loaded for service-account
  // callers too rather than short-circuited.
  const authorizeAndLoadSessionForMcpConfig = async (
    sessionId: string,
    // biome-ignore lint/suspicious/noExplicitAny: FeathersJS params type
    params: any
  ): Promise<Session> => {
    const user = params?.user;
    if (!user) throw new NotAuthenticated('Authentication required');
    const session = (await sessionsService.get(sessionId, { provider: undefined })) as
      | Session
      | undefined;
    if (!session) throw new NotFound(`Session not found: ${sessionId}`);
    assertSessionOwnedByActor(user, session);
    return session;
  };

  // ============================================================================
  // Session MCP servers routes
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/mcp-servers',
    {
      async find(params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        const session = await authorizeAndLoadSessionForMcpConfig(id, params);
        const enabledOnly =
          params.query?.enabledOnly === 'true' || params.query?.enabledOnly === true;
        const includeGlobal =
          params.query?.includeGlobal === 'true' || params.query?.includeGlobal === true;
        const includeMetadata =
          params.query?.includeMetadata === 'true' || params.query?.includeMetadata === true;
        const mcpService = app.service('mcp-servers');
        const queryForUserId =
          typeof params.query?.forUserId === 'string' ? params.query.forUserId : undefined;
        const authPayloadType = (
          params as RouteParams & { authentication?: { payload?: { type?: unknown } } }
        ).authentication?.payload?.type;
        const routeUser = params.user as
          | (NonNullable<RouteParams['user']> & { _isServiceAccount?: boolean })
          | undefined;
        const userId = resolveForUserIdWithGate({
          queryForUserId,
          isServiceAccount: routeUser?._isServiceAccount,
          authPayloadType,
          callerUserId: params.user?.user_id,
        });
        const rawLookupParams = {
          ...params,
          provider: undefined,
          query: {
            ...(userId ? { forUserId: userId } : {}),
          },
        };
        if (includeMetadata) {
          const linksResult = await app.service('session-mcp-servers').find({
            ...params,
            provider: undefined,
            query: {
              session_id: id,
              ...(enabledOnly ? { enabled: true } : {}),
              $limit: 1000,
            },
          });
          const links = (Array.isArray(linksResult) ? linksResult : linksResult.data) as Array<
            SessionMCPServer & { added_at: Date | string | number }
          >;
          const withMetadata = await Promise.all(
            links.map(async (link) => {
              try {
                const server = await mcpService.get(link.mcp_server_id, rawLookupParams);
                return {
                  server,
                  added_at: new Date(link.added_at).getTime(),
                  enabled: Boolean(link.enabled),
                };
              } catch (_error) {
                return null;
              }
            })
          );
          const entries = withMetadata
            .filter(
              (entry): entry is Exclude<(typeof withMetadata)[number], null> => entry !== null
            )
            .filter((entry) => isMCPServerUsableInSession(entry.server, session));
          return shouldExposeMCPServerSecrets(params, {
            allowSessionToken: true,
            sessionId: id,
          })
            ? entries
            : entries.map((entry) => ({
                ...entry,
                server: redactMCPServerSecrets(entry.server),
              }));
        }
        const sessionServerRefs = await sessionMCPServersService.listServers(
          id as import('@disco/core/types').SessionID,
          enabledOnly,
          params
        );
        const sessionServers = await Promise.all(
          sessionServerRefs.map(async (server) => {
            try {
              return await mcpService.get(server.mcp_server_id, rawLookupParams);
            } catch (_error) {
              return server;
            }
          })
        );
        const globalQuery = {
          scope: 'global',
          ...(enabledOnly ? { enabled: true } : {}),
          ...(userId ? { forUserId: userId } : {}),
          // Global scope means "every session of everyone who may use it", not
          // "every session in the tenant": a private server belongs to its
          // owner's sessions only. Keyed on the session's creator rather than
          // the caller or the query's `forUserId`, neither of which is the
          // identity the session runs as.
          usableByUserId: session.created_by,
          $limit: 1000,
        };
        const globalResult = includeGlobal
          ? await mcpService.find({
              ...params,
              provider: undefined,
              query: globalQuery,
            })
          : [];
        const globalServers = Array.isArray(globalResult) ? globalResult : globalResult.data;
        const servers = filterMCPServersForSession(
          includeGlobal
            ? [
                ...new Map(
                  [...globalServers, ...sessionServers].map((server) => [
                    server.mcp_server_id,
                    server,
                  ])
                ).values(),
              ]
            : sessionServers,
          session
        );
        return shouldExposeMCPServerSecrets(params, {
          allowSessionToken: true,
          sessionId: id,
        })
          ? servers
          : servers.map(redactMCPServerSecrets);
      },
      async create(data: { mcpServerId: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!data.mcpServerId) throw new Error('MCP Server ID required');
        await authorizeAndLoadSessionForMcpConfig(id, params);

        try {
          await sessionMCPServersService.addServer(
            id as import('@disco/core/types').SessionID,
            data.mcpServerId as import('@disco/core/types').MCPServerID,
            params
          );
        } catch (error) {
          if (error instanceof MCPServerNotUsableError) {
            throw new Forbidden('That MCP server is private to another user');
          }
          throw error;
        }

        const relationship = {
          session_id: id,
          mcp_server_id: data.mcpServerId,
          enabled: true,
          added_at: new Date(),
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'created',
          data: relationship,
          params,
        });

        return relationship;
      },
      async update(_id: string | null, data: { mcpServerIds?: unknown }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!Array.isArray(data?.mcpServerIds)) {
          throw new BadRequest('mcpServerIds (array) required');
        }
        if (
          !data.mcpServerIds.every((serverId): serverId is string => typeof serverId === 'string')
        ) {
          throw new BadRequest('mcpServerIds must contain strings');
        }

        await authorizeAndLoadSessionForMcpConfig(id, params);
        const serverIds = [...new Set(data.mcpServerIds)] as Array<
          import('@disco/core/types').MCPServerID
        >;
        try {
          await sessionMCPServersService.setServers(
            id as import('@disco/core/types').SessionID,
            serverIds,
            params
          );
        } catch (error) {
          if (error instanceof MCPServerNotUsableError) {
            throw new Forbidden('That MCP server is private to another user');
          }
          throw error;
        }

        const replacement = {
          session_id: id,
          mcp_server_ids: serverIds,
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'patched',
          data: replacement,
          params,
        });
        return replacement;
      },
      async remove(mcpId: string, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!mcpId) throw new Error('MCP Server ID required');
        await requireSessionScopedConfigOwner(id, params);

        await sessionMCPServersService.removeServer(
          id as import('@disco/core/types').SessionID,
          mcpId as import('@disco/core/types').MCPServerID,
          params
        );

        const relationship = {
          session_id: id,
          mcp_server_id: mcpId,
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'removed',
          data: relationship,
          params,
        });

        return relationship;
      },
      async patch(mcpId: string, data: { enabled: boolean }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!mcpId) throw new Error('MCP Server ID required');
        if (typeof data.enabled !== 'boolean') throw new Error('enabled field required');
        await requireSessionScopedConfigOwner(id, params);
        return sessionMCPServersService.toggleServer(
          id as import('@disco/core/types').SessionID,
          mcpId as import('@disco/core/types').MCPServerID,
          data.enabled,
          params
        );
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session MCP servers' },
      create: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
      update: { role: ROLES.MEMBER, action: 'replace session MCP servers' },
      remove: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
      patch: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
    },
    requireAuth
  );

  // ============================================================================
  // MCP member policy
  //
  // Routes:
  //   GET   /mcp-member-policy   — the policy in force for the caller
  //   PATCH /mcp-member-policy   — set the tenant-wide value (admin)
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/mcp-member-policy',
    {
      async find(params: RouteParams): Promise<MCPMemberPolicySetting> {
        const policy = await resolveMcpMemberPolicy(db, params.user?.user_id, getCurrentTenantId());
        // The policy alone does not answer "may I add one?" — the role floor
        // beneath it does too. Answering here keeps a client from rebuilding
        // the rule out of `isAdmin` and a policy value, which is the shape that
        // loses the floor. Advisory: the write path still decides.
        return {
          policy,
          can_configure: canConfigureMcpServers(params.user?.role, policy),
        };
      },
      async patch(
        _id: unknown,
        data: { policy: MCPMemberPolicy },
        params: RouteParams
      ): Promise<MCPMemberPolicySetting> {
        if (!MCP_MEMBER_POLICIES.includes(data?.policy)) {
          throw new BadRequest(`policy must be one of: ${MCP_MEMBER_POLICIES.join(', ')}`);
        }
        await setMcpMemberPolicy(db, data.policy, getCurrentTenantId(), params.user?.user_id);
        return {
          policy: data.policy,
          can_configure: canConfigureMcpServers(params.user?.role, data.policy),
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      // Readable by any authenticated caller, because what it answers is
      // partly about the caller: `can_configure` is their own capability, and
      // the role floor means the interesting answer is the one a below-member
      // caller gets. Gating this at member would leave that answer unreachable
      // by the only people it refuses, who would then be shown a control that
      // fails instead of a reason it is off.
      find: { role: ROLES.VIEWER, action: 'read the MCP member policy' },
      patch: { role: ROLES.ADMIN, action: 'change the MCP member policy' },
    },
    requireAuth
  );

  // ============================================================================
  // MCP marketplace connect
  // ============================================================================

  // A "long" route: it probes a remote endpoint before writing anything, so it
  // carries tenant identity without holding a transaction open across the
  // network call. Every write it makes goes through a service that opens its
  // own unit of work.
  registerLongAuthenticatedRoute(
    app,
    '/mcp-catalog/connect',
    createMCPCatalogConnectService(app),
    { create: { role: ROLES.MEMBER, action: 'connect MCP catalog entries' } },
    requireAuth
  );

  // ============================================================================
  // Session env selections (v0.5 env-var-access)
  //
  // Routes:
  //   GET    /sessions/:id/env-selections           — list selected env var names
  //   POST   /sessions/:id/env-selections           — add one: { envVarName }
  //   DELETE /sessions/:id/env-selections/:name     — remove one
  //   PATCH  /sessions/:id/env-selections           — replace all: { envVarNames: [] }
  //
  // RBAC: only the session's creator or a global admin/superadmin may mutate.
  // Branch `all` permission does NOT grant access — selections expose the
  // creator's private credentials to the executor process.
  // ============================================================================

  // Validate + normalize an `envVarNames` payload: every entry must be a
  // non-empty string, with leading/trailing whitespace trimmed and duplicates
  // removed (first occurrence wins).
  const normalizeEnvVarNames = (value: unknown): string[] => {
    if (!Array.isArray(value)) {
      throw new BadRequest('envVarNames (array of strings) required');
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') {
        throw new BadRequest('envVarNames entries must be strings');
      }
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new BadRequest('envVarNames entries must be non-empty');
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  };

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/env-selections',
    {
      // GET returns the selected env var names as a plain `string[]` — both
      // the comment above and the UI consumer expect names, not full rows.
      async find(params: RouteParams): Promise<string[]> {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        // Read permission: session creator OR admin (no branch tier).
        await requireSessionScopedConfigOwner(id, params);
        const rows = await sessionEnvSelectionsService.list(id as SessionID, params);
        return rows.map((r) => r.env_var_name);
      },
      async create(data: { envVarName: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (!data?.envVarName || typeof data.envVarName !== 'string') {
          throw new BadRequest('envVarName required');
        }
        const name = data.envVarName.trim();
        if (!name) throw new BadRequest('envVarName must be non-empty');
        await requireSessionScopedConfigOwner(id, params);
        await sessionEnvSelectionsService.add(id as SessionID, name, params);
        const relationship = {
          session_id: id,
          env_var_name: name,
        };
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'created',
            data: relationship,
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return relationship;
      },
      async remove(name: string, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (!name) throw new BadRequest('env var name required');
        await requireSessionScopedConfigOwner(id, params);
        await sessionEnvSelectionsService.remove(id as SessionID, name, params);
        const relationship = {
          session_id: id,
          env_var_name: name,
        };
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'removed',
            data: relationship,
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return relationship;
      },
      async patch(_nullId: null, data: { envVarNames: string[] }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        const envVarNames = normalizeEnvVarNames(data?.envVarNames);
        await requireSessionScopedConfigOwner(id, params);
        await sessionEnvSelectionsService.setAll(id as SessionID, envVarNames, params);
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'patched',
            data: { session_id: id, env_var_names: envVarNames },
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return { session_id: id, env_var_names: envVarNames };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session env selections' },
      create: { role: ROLES.MEMBER, action: 'modify session env selections' },
      remove: { role: ROLES.MEMBER, action: 'modify session env selections' },
      patch: { role: ROLES.MEMBER, action: 'modify session env selections' },
    },
    requireAuth
  );
}
