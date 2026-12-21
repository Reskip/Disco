// Read-only filtering for previously persisted activity, independent of any SDK.
type ClaudeSystemSubtype = string;
type ClaudeSystemStatus = string | null;

/**
 * System subtypes we suppress on sight — pure lifecycle telemetry that has no
 * user-meaningful content on its own.
 *
 * Task failure visibility note: `task_*` events are suppressed wholesale,
 * including `task_updated` rows where `patch.error` is set. The Task tool's
 * own `tool_result` block (with `is_error: true`) is the authoritative surface
 * for subagent task failures; the parallel `task_*` telemetry stream is
 * redundant. If that invariant ever breaks, revisit this set.
 *
 * Hook lifecycle events (`hook_started`, `hook_progress`) are emitted around
 * Claude Code hook execution and are usually adjacent, repeated chrome-only
 * rows. `hook_response` is handled conditionally below so failed hooks still
 * have a diagnostic surface.
 */
export const SUPPRESSED_CLAUDE_SYSTEM_SUBTYPES: ReadonlySet<ClaudeSystemSubtype> = new Set([
  'files_persisted',
  'hook_started',
  'hook_progress',
  'session_state_changed',
  'task_started',
  'task_progress',
  'task_updated',
  'task_notification',
  'thinking_tokens',
] as const);

/**
 * `SDKStatusMessage.status` values we suppress. `requesting` fires on every
 * API call; `compacting` is handled separately in the executor (it renders as
 * a real SYSTEM "Compacting…" message). Other status values — `null` (the SDK's
 * "no active status" sentinel, often co-occurring with `permissionMode` or
 * `compact_result` fields) and any future additions — are intentionally allowed
 * to fall through to the generic sdk_event surfacer.
 */
export const SUPPRESSED_CLAUDE_STATUSES: ReadonlySet<NonNullable<ClaudeSystemStatus>> = new Set([
  'requesting',
] as const);

/**
 * Block shape persisted on `sdk_event` content blocks. Loose by design: this
 * helper is consumed by the UI from message rows that may predate any given
 * schema revision.
 */
interface PersistedSdkEventBlock {
  type?: string;
  sdkType?: string;
  sdkSubtype?: string;
  metadata?: unknown;
}

function getObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function isFailedHookResponse(metadata: unknown): boolean {
  const event = getObject(metadata);
  if (!event) return false;

  if (event.outcome === 'error') return true;
  return typeof event.exit_code === 'number' && event.exit_code !== 0;
}

/**
 * Runtime filter for Claude SDK `type:'system'` events before they are
 * converted into persisted Disco `sdk_event` blocks.
 */
export function shouldSuppressClaudeSystemEvent(event: {
  subtype?: string;
  [key: string]: unknown;
}): boolean {
  const subtype = event.subtype;
  if (!subtype) return false;

  if ((SUPPRESSED_CLAUDE_SYSTEM_SUBTYPES as ReadonlySet<string>).has(subtype)) {
    return true;
  }

  // Successful/cancelled hook responses are repeated lifecycle chrome. Keep
  // failed hook responses visible because they may be the only clue that a
  // configured hook is broken.
  if (subtype === 'hook_response') {
    return !isFailedHookResponse(event);
  }

  if (subtype === 'status') {
    const status = event.status;
    if (
      typeof status === 'string' &&
      (SUPPRESSED_CLAUDE_STATUSES as ReadonlySet<string>).has(status)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Defensive UI filter: returns true when an already-persisted `sdk_event`
 * block matches one of our suppression rules and should be hidden from the
 * transcript. Catches rows written before the executor learned to drop them.
 */
export function shouldHidePersistedClaudeSdkEvent(block: PersistedSdkEventBlock): boolean {
  if (block.type !== 'sdk_event') return false;
  if (block.sdkType !== 'system') return false;
  if (!block.sdkSubtype) return false;

  const metadata = getObject(block.metadata);
  return shouldSuppressClaudeSystemEvent({
    ...(metadata ?? {}),
    subtype: block.sdkSubtype,
  });
}
