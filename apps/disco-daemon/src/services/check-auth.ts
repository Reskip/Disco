/**
 * Check-Auth Service
 *
 * Validates credentials for a given agentic tool without spawning a session.
 * Used by the onboarding wizard's "Test Connection" button, User Settings, and
 * the post-onboarding banners.
 *
 * Returns a tri-state `status`:
 * - `authenticated`: a working credential was positively confirmed.
 * - `unauthenticated`: no usable scoped credential, or provider rejection.
 * - `unknown`: could NOT determine — transport error, provider timeout/5xx, or a
 *   credential class with no reliable probe. Callers must fail safe.
 *
 * Resolution follows the tenant's explicit policy and selects one complete
 * user or workspace connection. Native CLI state, YAML, and environment
 * variables are not credential fallbacks.
 */

import { TOOL_API_KEY_NAMES } from '@disco/agentic-tools';
import { type DiscoConfig, isTenantAgenticToolEnabled, resolveApiKey } from '@disco/core/config';
import {
  getCurrentTenantId,
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
} from '@disco/core/db';
import type {
  AuthCheckResult,
  AuthCheckStatus,
  AuthenticatedParams,
  DeepReadonly,
  UserID,
} from '@disco/core/types';
import { isAgenticToolName } from '@disco/core/types';
import { inspectCodexAuthViaExecutor } from '../utils/executor-codex-auth.js';
import { resolveCodexCredentialRoute, usesServerSharedCodexAuth } from './codex-auth-shared.js';

const FETCH_TIMEOUT_MS = 8_000;

const authed = (method: AuthCheckResult['method'], hint?: string): AuthCheckResult => ({
  status: 'authenticated',
  authenticated: true,
  method,
  hint,
});

const unauthenticated = (method: AuthCheckResult['method'], hint?: string): AuthCheckResult => ({
  status: 'unauthenticated',
  authenticated: false,
  method,
  hint,
});

const unknown = (hint?: string): AuthCheckResult => ({
  status: 'unknown',
  authenticated: false,
  method: 'none',
  hint,
});

async function validateApiKey(
  tool: string,
  key: string,
  connection: Record<string, string | undefined> = {}
): Promise<AuthCheckStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    if (tool !== 'codex') return 'unknown';
    const url = `${(connection.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/models`;
    const headers = { Authorization: `Bearer ${key}` };

    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    if (res.ok) return 'authenticated';
    if (res.status === 401 || res.status === 403) return 'unauthenticated';
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** Map a validated API-key status into a full result, preserving the caller's rejection hint. */
function resultFromKeyStatus(status: AuthCheckStatus, rejectedHint: string): AuthCheckResult {
  if (status === 'authenticated') return authed('api-key');
  if (status === 'unauthenticated') return unauthenticated('api-key', rejectedHint);
  return unknown('Could not reach the provider to verify this key.');
}

/**
 * Probe the Codex `auth.json` selected by this user's credential route (the
 * local daemon home or a delegated execution-home key). File contents stay on the
 * daemon side; only shape/metadata drive the result.
 *
 * An embedded API key is verified against the provider; ChatGPT login tokens
 * cannot be verified without consuming a refresh, so a well-formed token set
 * counts as authenticated — Codex refreshes it at session start.
 */
async function probeCodexAuthFile(
  userId: UserID | undefined,
  withTenantDatabase: <T>(work: (tenantDb: TenantScopedDatabase) => Promise<T>) => Promise<T>,
  config: DeepReadonly<DiscoConfig>
): Promise<AuthCheckResult> {
  const identity = await resolveCodexCredentialRoute(userId, withTenantDatabase, config);
  if (!identity.ok) {
    // A missing unix_username is a real configuration gap (no credential can
    // exist for this user yet). An unsupported mode means the daemon cannot
    // see the credential at all (it lives in the execution substrate) — pass
    // that explanation through. Any other resolution failure is inconclusive.
    if (identity.reason === 'missing-username') {
      return unauthenticated(
        'none',
        'Codex subscription login needs an execution home — ask an admin to set your execution home key.'
      );
    }
    if (identity.reason === 'unsupported-mode') {
      return unknown(identity.message);
    }
    return unknown('Could not resolve the execution home that holds the Codex login.');
  }

  const inspection = await inspectCodexAuthViaExecutor({
    delegatedHomeKey: identity.delegatedHomeKey,
    userId: identity.userId,
    codexHome: identity.codexHome,
  });
  if (!inspection.ok) {
    // Only a genuinely absent file proves "no login". Permission/launcher/
    // transport failures mean we could not LOOK, which must never surface as
    // the persistent "credentials aren't working" state.
    return inspection.reason === 'not-found'
      ? unauthenticated(
          'none',
          'No Codex login found on this server — import your auth.json or run `codex login` from a branch terminal.'
        )
      : inspection.reason === 'malformed'
        ? unauthenticated(
            'none',
            'The Codex auth file on this server is malformed — import a fresh auth.json or run `codex login` again.'
          )
        : unknown(
            'Could not inspect the Codex auth file — check executor availability and permissions.'
          );
  }

  if (inspection.authMode === 'api_key') {
    if (inspection.apiKeyStatus === 'authenticated') return authed('api-key');
    if (inspection.apiKeyStatus === 'unauthenticated') {
      return unauthenticated(
        'api-key',
        'The API key inside the Codex auth file was rejected — import a fresh auth.json.'
      );
    }
    return unknown(
      'Could not reach the provider to verify the API key inside the Codex auth file.'
    );
  }

  return authed(
    'oauth',
    inspection.planType
      ? `ChatGPT login found (${inspection.planType} plan).`
      : 'ChatGPT login found.'
  );
}

export function createCheckAuthService(
  db: TenantScopeAwareDatabase,
  config: DeepReadonly<DiscoConfig>
) {
  return {
    async create(
      data: { tool: string; apiKey?: string; validateNative?: boolean },
      params?: AuthenticatedParams
    ): Promise<AuthCheckResult> {
      const { tool, apiKey: rawKey } = data;
      if (!isAgenticToolName(tool)) return unknown('Unsupported tool');

      const userId = params?.user?.user_id as UserID | undefined;
      const tenantId = getCurrentTenantId();
      if (!tenantId) throw new Error('Missing active tenant context for agent authentication');
      const withTenantDatabase = <T>(work: (tenantDb: TenantScopedDatabase) => Promise<T>) =>
        runWithTenantDatabaseScope(db, tenantId, work);

      if (!(await withTenantDatabase((tenantDb) => isTenantAgenticToolEnabled(tool, tenantDb)))) {
        return unauthenticated('none', `${tool} is disabled for this workspace.`);
      }

      const keyName = TOOL_API_KEY_NAMES[tool];
      if (!keyName) {
        return unknown('Unsupported tool');
      }

      // Caller provided a raw key (wizard / settings "Test Connection") — validate directly.
      if (rawKey?.trim()) {
        return resultFromKeyStatus(
          await validateApiKey(tool, rawKey.trim()),
          'Key rejected by provider — double-check and try again.'
        );
      }

      // Otherwise resolve from the tenant's explicit user/workspace policy.
      const { apiKey, decryptionFailed, connection, useNativeAuth } = await withTenantDatabase(
        (tenantDb) =>
          resolveApiKey(keyName, {
            userId,
            db: tenantDb,
            tool,
          })
      );

      if (decryptionFailed) {
        return unauthenticated(
          'none',
          'Stored key could not be decrypted (master-secret mismatch). Re-enter it in Settings → Agent Setup.'
        );
      }

      if (apiKey) {
        return resultFromKeyStatus(
          await validateApiKey(tool, apiKey, connection as Record<string, string | undefined>),
          'Stored key was rejected by provider — update it in Settings → Agent Setup.'
        );
      }

      if (tool === 'codex' && (useNativeAuth || (!apiKey && usesServerSharedCodexAuth(config)))) {
        // The persisted method is the cheap default used by app-shell banners.
        // Filesystem validation can require an ephemeral Cloud executor, so it
        // is reserved for an explicit user action.
        return data.validateNative
          ? probeCodexAuthFile(userId, withTenantDatabase, config)
          : unknown('The server-wide ChatGPT login is configured but has not been validated.');
      }

      return unauthenticated('none', `No usable ${keyName} is available under workspace policy.`);
    },
  };
}
