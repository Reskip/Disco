import { resolveMultiTenancyConfig } from '@disco/core/config';
import { generateId } from '@disco/core/db';
import {
  AuthenticationService,
  BadRequest,
  Forbidden,
  LocalStrategy,
  NotAuthenticated,
  NotFound,
} from '@disco/core/feathers';
import type { AuthenticatedParams, Params, User } from '@disco/core/types';
import { hasMinimumRole, ROLES } from '@disco/core/types';
import type { Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { BROWSER_ACCESS_TOKEN_TTL, BROWSER_REFRESH_TOKEN_TTL } from './auth/browser-token-ttl.js';
import { createIssueBrowserTokensHook } from './auth/issue-browser-tokens-hook.js';
import { createRefreshTokenService } from './auth/refresh-token-service.js';
import {
  issueRuntimeToken,
  RUNTIME_JWT_AUDIENCE,
  RUNTIME_JWT_ISSUER,
} from './auth/runtime-tokens.js';
import { authTokenIssuedAtClaim } from './auth/token-invalidation.js';
import type { RegisterRoutesContext } from './register-routes.js';
import { markAuthenticationUserLookup, markLocalAuthenticationLookup } from './services/users.js';
import { buildAuthRateLimitKey } from './utils/auth-rate-limit-key.js';

const DEBUG_AUTH_EVENTS =
  process.env.DISCO_DEBUG_AUTH_EVENTS === '1' || process.env.DEBUG?.includes('auth-events');

function authEventDebug(...args: unknown[]): void {
  if (DEBUG_AUTH_EVENTS) {
    console.debug(...args);
  }
}

export class DiscoLocalStrategy extends LocalStrategy {
  async findEntity(username: string, params: Params) {
    markLocalAuthenticationLookup(params);
    return super.findEntity(username, params);
  }

  async getEntity(result: unknown, params: Params) {
    // Local login's final entity lookup also needs backend-only auth metadata
    // so freshly issued tokens can be bumped past a just-written invalidation
    // marker. The authentication hook redacts the metadata before returning.
    markAuthenticationUserLookup(params);
    return super.getEntity(result, params);
  }

  async authenticate(data: Parameters<LocalStrategy['authenticate']>[0], params: Params) {
    const { passwordField, usernameField, entity, entityPasswordField } = this.configuration;
    const fields = data as Record<string, unknown>;
    const username = fields[usernameField];
    const password = fields[passwordField];
    if (typeof password !== 'string' || password.length === 0) {
      throw new NotAuthenticated('密码错误');
    }

    const { provider, ...paramsWithoutProvider } = params;
    let result: unknown;
    try {
      result = await this.findEntity(String(username ?? ''), paramsWithoutProvider);
    } catch (error) {
      if (!(error instanceof NotAuthenticated)) throw error;

      // Match the bcrypt work performed for an existing username so the new
      // user-facing distinction does not also become a cheap timing oracle.
      const dummyEntity = {
        [entityPasswordField]: '$2b$10$dvw.HmmAraFDh31ufH/YdeyjaM0rNWERYXAQksDrGQImpUlmCFliS',
      };
      try {
        await this.comparePassword(dummyEntity, password);
      } catch {
        // Expected: the supplied password should not match the dummy hash.
      }
      throw new NotAuthenticated('用户名不存在', { code: 'USERNAME_NOT_FOUND' });
    }

    try {
      await this.comparePassword(result, password);
    } catch (error) {
      if (!(error instanceof NotAuthenticated)) throw error;
      throw new NotAuthenticated('密码错误', { code: 'PASSWORD_INCORRECT' });
    }

    return {
      authentication: { strategy: this.name ?? 'local' },
      [entity]: await this.getEntity(result, { ...params, provider }),
    };
  }
}

export async function registerAuthentication({
  app,
  db,
  config,
  jwtSecret,
  requireAuth,
}: RegisterRoutesContext) {
  const usersService = app.service('users');
  // Get sessionTokenService from app record
  const appRecord = app as unknown as Record<string, unknown>;
  const sessionTokenService = appRecord.sessionTokenService as
    | import('./services/session-token-service.js').SessionTokenService
    | undefined;

  // ============================================================================
  // Authentication Configuration
  // ============================================================================

  const authStrategiesArray = ['api-key', 'jwt', 'local'];
  const multiTenancy = resolveMultiTenancyConfig(config);
  const tenantTokenClaim = multiTenancy.auth_claim ?? 'tenant_id';

  // Browser tokens use one shared lifetime definition. A one-hour access
  // token is long enough to tolerate mobile browser suspension without making
  // the 30-day refresh token redundant. Automatic refresh still happens
  // before expiry; the longer TTL is a safety margin, not the refresh policy.
  const ACCESS_TOKEN_TTL = BROWSER_ACCESS_TOKEN_TTL;
  const REFRESH_TOKEN_TTL = BROWSER_REFRESH_TOKEN_TTL;

  app.set('authentication', {
    secret: jwtSecret,
    entity: 'user',
    entityId: 'user_id',
    service: 'users',
    authStrategies: authStrategiesArray,
    jwtOptions: {
      header: { typ: 'access' },
      audience: RUNTIME_JWT_AUDIENCE,
      issuer: RUNTIME_JWT_ISSUER,
      algorithm: 'HS256',
      expiresIn: ACCESS_TOKEN_TTL,
    },
    local: {
      usernameField: 'username',
      passwordField: 'password',
    },
  });

  // Configure authentication
  const authentication = new AuthenticationService(app);

  // Import custom JWT strategy that handles service tokens
  const { ServiceJWTStrategy } = await import('./auth/service-jwt-strategy.js');

  // Register authentication strategies
  authentication.register('jwt', new ServiceJWTStrategy(sessionTokenService, tenantTokenClaim));
  authentication.register('local', new DiscoLocalStrategy());

  // Register API key authentication strategy
  const { ApiKeyStrategy } = await import('./auth/api-key-strategy.js');
  const apiKeyStrategy = new ApiKeyStrategy();
  authentication.register('api-key', apiKeyStrategy);

  // Initialize API key strategy with dependencies
  const { UserApiKeysRepository } = await import('@disco/core/db');
  const userApiKeysRepo = new UserApiKeysRepository(db);
  apiKeyStrategy.setDependencies(userApiKeysRepo, usersService);

  // SECURITY: Stack two failed-attempt limiters on authentication + refresh:
  // a tighter IP+username bucket blocks targeted password guessing, while a
  // wider IP bucket prevents one client from rotating usernames indefinitely.
  //
  // express-rate-limit gives us standardized response headers
  // (`RateLimit-Limit/Remaining/Reset`, IETF draft-7) and `Retry-After` for
  // free, plus battle-tested concurrency / clock-skew handling. The default
  // in-memory MemoryStore is fine for solo/team deployments; multi-instance
  // operators can plug in a distributed store (redis, memcached) later
  // without touching this call site.
  //
  // Both are mounted at `/authentication`, covering the Feathers login service
  // and the custom refresh endpoint. Successful requests do not consume either
  // budget; standards-based response headers expose the retry window.
  const AUTH_IDENTITY_RATE_LIMIT_MAX = 10;
  const AUTH_IP_RATE_LIMIT_MAX = 100;
  const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

  const authIpRateLimiter = rateLimit({
    windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
    limit: AUTH_IP_RATE_LIMIT_MAX,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: {
      name: 'TooManyRequests',
      message: '登录尝试过多，请 15 分钟后再试',
      code: 429,
      className: 'too-many-requests',
    },
  });

  const authIdentityRateLimiter = rateLimit({
    windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
    limit: AUTH_IDENTITY_RATE_LIMIT_MAX,
    // Modern IETF draft-7 headers (RateLimit-*) — clients can back off.
    standardHeaders: 'draft-7',
    // Drop the legacy X-RateLimit-* set; they're noisy and non-standard.
    legacyHeaders: false,
    // Composite key on (ip, username). For the refresh sub-path the body has
    // no username, so we bucket purely by IP. Trust only Express's resolved
    // `req.ip` (which respects `app.set('trust proxy', n)`) — never
    // X-Forwarded-For directly.
    // express-rate-limit can resolve Feathers' Express 4 declaration copy
    // alongside the daemon's Express 5 declarations. The runtime request is
    // the same object; infer the middleware signature and narrow at our edge.
    keyGenerator: (req): string => buildAuthRateLimitKey(req as unknown as Request),
    skipSuccessfulRequests: true,
    message: {
      name: 'TooManyRequests',
      message: '用户名或当前网络的登录失败次数过多，请 15 分钟后再试',
      code: 429,
      className: 'too-many-requests',
    },
  });

  // Mount BEFORE the auth service so the limiter intercepts first. The same
  // middleware also covers /authentication/refresh below thanks to Express
  // path-prefix matching.
  // biome-ignore lint/suspicious/noExplicitAny: Feathers Application vs Express middleware overload
  app.use('/authentication', authIpRateLimiter as any);
  // biome-ignore lint/suspicious/noExplicitAny: Feathers Application vs Express middleware overload
  app.use('/authentication', authIdentityRateLimiter as any);

  app.use('/authentication', authentication);

  // Initialize SessionTokenService with JWT secret
  if (sessionTokenService) {
    sessionTokenService.setJwtSecret(jwtSecret);
    console.log('✅ SessionTokenService initialized with JWT secret (will generate JWTs)');
  }

  // Configure docs for authentication service
  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const authService = app.service('authentication') as any;
  authService.docs = {
    description: 'Authentication service for user login and token management',
    security: [],
  };

  // Hook: Issue browser access + refresh tokens with millisecond issue time.
  // Machine-token logins (executor-session / service) keep their original
  // token — see createIssueBrowserTokensHook for why.
  // Rate limiting is enforced by express-rate-limit middleware mounted on
  // `/authentication` above — by the time we reach this hook the limiter
  // has already 429'd any over-quota request.
  authService.hooks({
    after: {
      create: [
        createIssueBrowserTokensHook({
          jwtSecret,
          accessTokenTtl: ACCESS_TOKEN_TTL,
          refreshTokenTtl: REFRESH_TOKEN_TTL,
          tenantClaim: tenantTokenClaim,
          debug: authEventDebug,
        }),
      ],
    },
  });

  // ============================================================================
  // Refresh token endpoint
  // ============================================================================

  app.use(
    '/authentication/refresh',
    createRefreshTokenService({
      jwtSecret,
      accessTokenTtl: ACCESS_TOKEN_TTL,
      refreshTokenTtl: REFRESH_TOKEN_TTL,
      tenantClaim: tenantTokenClaim,
      usersService,
    })
  );

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const refreshService = app.service('authentication/refresh') as any;
  refreshService.docs = {
    description: 'Token refresh endpoint - obtain a new access token using a refresh token',
    security: [],
  };

  // ============================================================================
  // Impersonation endpoint
  // ============================================================================

  const MAX_IMPERSONATION_EXPIRY_MS = 3_600_000; // 1 hour hard cap

  app.use('/authentication/impersonate', {
    async create(data: { user_id?: string; expiry_ms?: number }, params?: Params) {
      // 1. Caller must be authenticated
      const authParams = params as AuthenticatedParams;
      if (!authParams?.user?.user_id) {
        throw new NotAuthenticated('Authentication required');
      }

      const caller = authParams.user;

      // 2. Caller must have role: superadmin
      if (!hasMinimumRole(caller.role, ROLES.SUPERADMIN)) {
        throw new Forbidden('Superadmin role required for impersonation');
      }

      // 3. Caller token must NOT be an impersonated token (block recursive impersonation)
      // biome-ignore lint/suspicious/noExplicitAny: JWT payload has dynamic fields
      const authPayload = (authParams as any).authentication?.payload;
      if (authPayload?.is_impersonated === true) {
        throw new Forbidden('Cannot impersonate from an already-impersonated token');
      }

      // 4. user_id must be provided
      if (!data?.user_id) {
        throw new BadRequest('user_id is required');
      }

      // 5. Validate expiry_ms if provided
      if (data.expiry_ms != null) {
        if (typeof data.expiry_ms !== 'number' || !Number.isFinite(data.expiry_ms)) {
          throw new BadRequest('expiry_ms must be a finite number');
        }
        if (data.expiry_ms <= 0) {
          throw new BadRequest('expiry_ms must be a positive number');
        }
      }

      // 6. Target user must exist (uses usersService for consistency with refresh endpoint)
      let targetUser: User;
      try {
        targetUser = await usersService.get(data.user_id as import('@disco/core/types').UUID);
      } catch {
        throw new NotFound(`User not found: ${data.user_id}`);
      }

      // 8. Compute expiry (default 1h, capped at 1h)
      const configuredMax =
        config.daemon?.impersonation_token_expiry_ms ?? MAX_IMPERSONATION_EXPIRY_MS;
      const maxExpiry = Math.min(configuredMax, MAX_IMPERSONATION_EXPIRY_MS);
      const requestedExpiry = data.expiry_ms ?? maxExpiry;
      const expiryMs = Math.min(requestedExpiry, maxExpiry);

      // 9. Generate token
      const jti = generateId();
      const expiresAt = new Date(Date.now() + expiryMs);

      const accessToken = issueRuntimeToken(
        {
          sub: targetUser.user_id,
          type: 'access',
          impersonated_by: caller.user_id,
          is_impersonated: true,
          jti,
          ...authTokenIssuedAtClaim(Date.now(), targetUser),
        },
        jwtSecret,
        Math.ceil(expiryMs / 1000)
      );

      // 10. Audit log
      console.log(
        `[auth] impersonation issued: caller=${caller.user_id} target=${targetUser.user_id} jti=${jti} exp=${expiresAt.toISOString()}`
      );

      return {
        accessToken,
        user: {
          user_id: targetUser.user_id,
          username: targetUser.username,
          name: targetUser.name,
          emoji: targetUser.emoji,
          role: targetUser.role,
        },
      };
    },
  });

  // Apply auth hooks to impersonation endpoint
  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const impersonateService = app.service('authentication/impersonate') as any;
  impersonateService.docs = {
    description:
      'Impersonation endpoint - superadmins can issue short-lived tokens scoped to any user',
  };
  impersonateService.hooks({
    before: {
      create: [requireAuth],
    },
  });

  return { multiTenancy, userApiKeysRepo };
}
