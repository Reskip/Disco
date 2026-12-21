/**
 * Widget submission / dismissal route handlers.
 *
 * Two custom REST routes:
 *   POST /widgets/:widget_id/submit
 *   POST /widgets/:widget_id/dismiss
 *
 * Both follow the same resolution path:
 *   1. Load the widget message row by `widget_id` (message_id == widget_id).
 *   2. Authorize: caller owns the Session.
 *   3. Idempotency: status MUST be 'pending'.
 *   4. Durably claim `pending -> resolving` with an opaque token.
 *   5. The sole claimant dispatches to the registry (`applySubmit` for
 *      submit; no external side-effect for dismiss).
 *   6. Queue a system-authored auto-resume task via the existing
 *      `/sessions/:id/prompt` route (the "Never lose a prompt" #1068 path),
 *      unless `auto_resume === false`.
 *   7. Token-check `resolving -> submitted|dismissed` with result metadata.
 *   8. Broadcast `widget:resolved` on the per-session Feathers room.
 *
 * Critical security invariant: the `applySubmit` handler is the ONLY place
 * the raw submit body reaches; from `result_meta` onward, no
 * submitted secrets flow back into the agent context. Ordinary question answers
 * intentionally travel in result_meta. See §5.1 of the
 * design doc for the path-by-path enumeration.
 */

import { generateId } from '@disco/core/db';
import { Conflict, Forbidden, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type {
  Message,
  MessageID,
  Session,
  SessionID,
  UserID,
  WidgetMessageMetadata,
} from '@disco/core/types';
import { widgetAutoResumeTaskId } from '../utils/durable-task-id.js';
import { structuredLogErrorCode } from '../utils/structured-log.js';
import { getWidget, type WidgetSubmitCtx } from './registry.js';
import type { WidgetResolutionStore } from './resolution-store.js';

/**
 * Minimal Feathers-like surface the resolver needs. Typed against a subset
 * so the resolver is trivially mockable in unit tests.
 */
export interface WidgetResolverApp {
  service(name: string): {
    get(id: string, params?: unknown): Promise<unknown>;
    patch(id: string, data: unknown, params?: unknown): Promise<unknown>;
    create(data: unknown, params?: unknown): Promise<unknown>;
    emit?(event: string, payload: unknown): void;
  };
}

export interface WidgetResolverDeps {
  app: WidgetResolverApp;
  /** Required short database unit for the initial, consistent authorization snapshot. */
  runInTenantDatabaseScope<T>(work: () => Promise<T>): Promise<T>;
  /** Durable, short-transaction state machine shared by every daemon. */
  resolutionStore: WidgetResolutionStore;
  latestPlanId?: (sessionId: string) => Promise<string | undefined>;
  /** Tenant-scoped custom-event publisher; production must not emit globally. */
  publishResolved?(payload: Record<string, unknown>): void;
}

export interface AuthenticatedCaller {
  user_id: UserID;
  role?: string;
}

export type WidgetResolutionAction =
  | { kind: 'submit'; body: Record<string, unknown> }
  | { kind: 'dismiss' };

export interface WidgetResolutionResult {
  widget_id: MessageID;
  status: 'submitted' | 'dismissed';
  auto_resume_queued: boolean;
}

/**
 * Check whether the caller owns the Session that requested the widget.
 */
export function canResolveWidget(
  caller: AuthenticatedCaller,
  session: Pick<Session, 'created_by'>
): boolean {
  return session.created_by === caller.user_id;
}

/**
 * Per-widget in-process coalescing. Correctness comes from the durable
 * `WidgetResolutionStore` claim; this map only avoids needless same-process
 * contention and duplicate auth/config reads.
 */
const inFlightResolutions = new Map<string, Promise<WidgetResolutionResult>>();

/**
 * Resolve a widget (submit or dismiss). Pure-ish: side effects all go
 * through `deps.app` so tests can supply a mock surface. Throws Feathers
 * standard errors (NotFound, Forbidden, NotAuthenticated) that the caller
 * wraps into HTTP responses.
 */
export async function resolveWidget(
  widgetId: string,
  action: WidgetResolutionAction,
  caller: AuthenticatedCaller | undefined,
  deps: WidgetResolverDeps
): Promise<WidgetResolutionResult> {
  if (!caller) {
    throw new NotAuthenticated('Authentication required to resolve a widget');
  }

  // Coalesce same-process resolutions. Another daemon can still race here;
  // the durable pending → resolving claim below elects the sole side-effect
  // owner across the fleet.
  const existing = inFlightResolutions.get(widgetId);
  if (existing) {
    await existing.catch(() => {}); // swallow — we re-check status below
  }
  const promise = (async () => doResolveWidget(widgetId, action, caller, deps))();
  inFlightResolutions.set(widgetId, promise);
  try {
    return await promise;
  } finally {
    if (inFlightResolutions.get(widgetId) === promise) {
      inFlightResolutions.delete(widgetId);
    }
  }
}

async function doResolveWidget(
  widgetId: string,
  action: WidgetResolutionAction,
  caller: AuthenticatedCaller,
  deps: WidgetResolverDeps
): Promise<WidgetResolutionResult> {
  // 1. Load the widget and authorization context in one short database unit.
  const { message, session, widget } = await deps.runInTenantDatabaseScope(async () => {
    let message: Message;
    try {
      message = (await deps.app.service('messages').get(widgetId)) as Message;
    } catch (error) {
      if (error instanceof NotFound) throw new NotFound(`Widget ${widgetId} not found`);
      throw error;
    }

    if (message.type !== 'widget_request') {
      throw new NotFound(`Message ${widgetId} is not a widget request`);
    }
    const widget = message.metadata?.widget;
    if (!widget) throw new NotFound(`Widget ${widgetId} has no widget metadata`);

    const session = (await deps.app.service('sessions').get(message.session_id)) as Session;
    return { message, session, widget };
  });

  // 2. Authorize using the context loaded above.
  if (!canResolveWidget(caller, session)) {
    throw new Forbidden('Only the Session owner may resolve this widget.');
  }

  if (
    widget.widget_type === 'questions' &&
    (widget.params as { widgetPlan?: unknown })?.widgetPlan &&
    (await deps.latestPlanId?.(message.session_id)) !== widgetId
  ) {
    throw new Conflict('方案已更新，请使用最新的确认表。');
  }

  // 3. Idempotency: only 'pending' widgets can be resolved.
  if (widget.status !== 'pending') {
    throw new Forbidden(
      `Widget ${widgetId} is already ${widget.status}; cannot ${action.kind} again.`
    );
  }

  // 4. Dispatch to the registry. Unknown widget types fail loudly — the
  //    client should know the daemon doesn't speak this widget type.
  const entry = getWidget(widget.widget_type);
  // (We tolerate a missing registry entry for the dismiss path because
  // dismissal needs no side-effect — but we still need the entry for the
  // dismissed-prompt builder. If no entry exists, fall back to a generic
  // user-visible prompt.)

  let resultMeta: unknown | undefined;
  let autoResumePrompt: string | undefined;
  let parsedSubmit: unknown;

  // Context for the registry hooks, built for BOTH paths so a widget can gate
  // who may dismiss it (authorizeDismiss), not just who may submit.
  const ctx: WidgetSubmitCtx = {
    // biome-ignore lint/suspicious/noExplicitAny: Pass-through Feathers Application
    app: deps.app as any,
    sessionId: message.session_id as SessionID,
    submitterUserId: caller.user_id,
    submitterRole: caller.role,
    sessionCreatorUserId: session.created_by as UserID,
  };

  if (action.kind === 'submit') {
    if (!entry) {
      throw new NotFound(
        `Widget type '${widget.widget_type}' is not registered on this daemon. ` +
          `Update the daemon or use a known widget type.`
      );
    }
    const parsed = entry.submitSchema.safeParse(action.body);
    if (!parsed.success) {
      throw new Forbidden(`Invalid submit payload: ${parsed.error.message}`);
    }
    parsedSubmit = parsed.data;
  } else {
    // dismiss — an admin-only widget gates this so a member-level dismissal
    // can't terminally decline a flow its submit path would have rejected.
    if (entry?.authorizeDismiss) {
      await entry.authorizeDismiss(ctx, widget.params);
    }
    autoResumePrompt = entry
      ? entry.buildDismissedPrompt(widget.params)
      : `[Disco] User dismissed a widget request. Do not re-request immediately — ask whether to proceed without, or move on to other work.`;
  }

  // 5. Commit the cross-daemon ownership claim before any submit side effect.
  // No DB transaction remains open while the registry handler, prompt
  // admission, or any other external/service work runs.
  const claimToken = generateId();
  const claim = await deps.resolutionStore.claim(widget.widget_id, {
    token: claimToken,
    action: action.kind,
    claimedAt: new Date().toISOString(),
    claimedBy: caller.user_id,
  });
  if (claim.outcome !== 'claimed') {
    const status = claim.message.metadata?.widget?.status ?? 'unavailable';
    throw new Forbidden(`Widget ${widgetId} is already ${status}; cannot ${action.kind} again.`);
  }

  if (action.kind === 'submit') {
    // The registry entry and parsed payload are established before the claim;
    // only the durable winner reaches this external-work boundary. A handler
    // that explicitly reports failure is the sole safe case for reopening the
    // widget: no later admission/completion failure may replay this effect.
    try {
      await entry!.applySubmit(ctx, parsedSubmit, widget.params);
    } catch (error) {
      await deps.resolutionStore.fail(widget.widget_id, claimToken, {
        failedAt: new Date().toISOString(),
        errorCode: structuredLogErrorCode(error),
      });
      throw error;
    }
    resultMeta = entry!.buildResultMeta(parsedSubmit);
    autoResumePrompt = entry!.buildAutoResumePrompt(resultMeta, widget.params);
  }

  // 6. Admit auto-resume before publishing terminal widget state. If this
  // process dies or any downstream operation fails after admission, the
  // stable Task remains recoverable while this claim stays `resolving`; never
  // reopen it and replay an already-completed external effect.
  let autoResumeQueued = false;
  if (widget.auto_resume !== false && autoResumePrompt) {
    await deps.app.service('/sessions/:id/prompt').create(
      {
        prompt: autoResumePrompt,
        messageSource: 'disco',
        idempotencyTaskId: widgetAutoResumeTaskId(widget.widget_id),
        metadata: {
          system_authored: true,
          widget_id: widget.widget_id,
          widget_resolved_by_user_id: caller.user_id,
        },
      },
      {
        // Stable widget identity must also have stable Task attribution.
        // The widget row records the actual resolver separately.
        user: { user_id: session.created_by },
        route: { id: message.session_id },
      }
    );
    autoResumeQueued = true;
  }

  // 7. Only the claim token can publish the terminal resolution.
  const newStatus: WidgetMessageMetadata['status'] =
    action.kind === 'submit' ? 'submitted' : 'dismissed';
  const resolvedAt = new Date().toISOString();
  const finished = await deps.resolutionStore.complete(widget.widget_id, claimToken, {
    status: newStatus,
    resolvedAt,
    submittedBy: caller.user_id,
    resultMeta,
  });
  if (finished.outcome !== 'updated') {
    throw new Conflict(`Widget ${widgetId} resolution claim was lost before completion`);
  }

  // 8. Broadcast on the messages service's room (per-session subscribers
  // are already wired up to that channel — see register-services.ts).
  const resolvedPayload = {
    widget_id: widget.widget_id,
    session_id: message.session_id,
    status: newStatus,
    result_meta: resultMeta,
    resolved_at: resolvedAt,
    submitted_by: caller.user_id,
  };
  if (deps.publishResolved) deps.publishResolved(resolvedPayload);
  else deps.app.service('messages').emit?.('widget:resolved', resolvedPayload);

  return {
    widget_id: widget.widget_id,
    status: newStatus,
    auto_resume_queued: autoResumeQueued,
  };
}
