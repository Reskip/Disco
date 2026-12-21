import { getAgenticToolIntegration } from '@disco/agentic-tools';
import type { ResolvedSdkWatchdogConfig } from '@disco/core/config';
import type { AgenticToolName, ExecutorPulseKind, SdkHealthFailureInput } from '@disco/core/types';
import { hasDiscoAbortCause, markDiscoAbortCause } from './termination-state.js';

export type SdkActivityAdapter = 'codex';
export type SdkActivityCallback = (kind: ExecutorPulseKind, detail?: string) => void;

export const SDK_ACTIVITY_VERSION_MANIFEST: Record<SdkActivityAdapter, string> = {
  codex: '@openai/codex-sdk@0.177.3',
};

export function getSdkActivityVersion(tool: AgenticToolName): string | undefined {
  return (
    getAgenticToolIntegration(tool).sdkVersion ??
    SDK_ACTIVITY_VERSION_MANIFEST[tool as SdkActivityAdapter]
  );
}

const STARTED = new Set([
  'codex:thread.started',
  'codex:turn.started',
  'codex:event_msg.turn_context',
]);
const PROGRESS = new Set([
  'codex:item.started',
  'codex:item.updated',
  'codex:item.completed',
  'codex:turn.completed',
  'codex:event_msg.agent_message',
  'codex:event_msg.task_complete',
  'codex:event_msg.turn_complete',
]);

function boundedDetail(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'unknown';
}

export function mapSdkActivity(
  adapter: SdkActivityAdapter,
  discriminator: string
): { kind: ExecutorPulseKind; detail: string } | undefined {
  const detail = boundedDetail(discriminator);
  const key = `${adapter}:${detail}`;
  if (STARTED.has(key)) return { kind: 'sdk_started', detail };
  if (PROGRESS.has(key)) return { kind: 'progress', detail };
  return { kind: 'unknown_activity', detail };
}

export function reportSdkActivity(
  callback: SdkActivityCallback | undefined,
  adapter: SdkActivityAdapter,
  discriminator: string
): void {
  const pulse = mapSdkActivity(adapter, discriminator);
  if (pulse) callback?.(pulse.kind, pulse.detail);
}

type WatchdogEvidence = Omit<SdkHealthFailureInput, 'task_id'>;
export function markSdkHealthAbort(controller: AbortController): void {
  markDiscoAbortCause(controller, 'sdk_health_failure');
  controller.abort();
}

export function isSdkHealthAbort(controller: AbortController): boolean {
  return hasDiscoAbortCause(controller, 'sdk_health_failure');
}

interface WatchdogState {
  startedAt?: number;
  lastRawAt?: number;
  firstProgressAt?: number;
  pausedAt?: number;
  unknownCount: number;
  unknownReported: boolean;
}

type WatchdogReason = 'no_first_progress' | 'unknown_activity';

function inspectSdkWatchdog(
  state: Readonly<WatchdogState>,
  now: number,
  config: ResolvedSdkWatchdogConfig
): { reason?: WatchdogReason; nextCheckAt?: number } {
  if (config.mode === 'disabled' || state.startedAt === undefined || state.pausedAt !== undefined) {
    return {};
  }
  if (state.firstProgressAt === undefined) {
    const firstDeadline = state.startedAt + config.first_progress_timeout_ms;
    const silenceDeadline = (state.lastRawAt ?? state.startedAt) + config.first_progress_timeout_ms;
    if (now >= firstDeadline) {
      if (now >= silenceDeadline) return { reason: 'no_first_progress' };
      if (!state.unknownReported && state.unknownCount > 0) {
        return { reason: 'unknown_activity' };
      }
    }
    return {
      nextCheckAt: now < firstDeadline && !state.unknownReported ? firstDeadline : silenceDeadline,
    };
  }

  return {};
}

export class SdkWatchdog {
  private state: WatchdogState = {
    unknownCount: 0,
    unknownReported: false,
  };
  private timer?: ReturnType<typeof setTimeout>;
  private decided = false;

  constructor(
    private readonly options: {
      tool: string;
      config: ResolvedSdkWatchdogConfig;
      sdkVersion?: string;
      onDecision(evidence: WatchdogEvidence): void | Promise<void>;
      now?: () => number;
    }
  ) {}

  record(kind: ExecutorPulseKind, detail?: string): void {
    if (this.decided || this.options.config.mode === 'disabled') return;
    const now = this.now();
    if (kind === 'waiting') {
      if (this.state.startedAt !== undefined && this.state.pausedAt === undefined) {
        this.state.pausedAt = now;
      }
      this.schedule();
      return;
    }
    const pausedAt = this.state.pausedAt;
    if (pausedAt !== undefined && !(kind === 'sdk_started' && detail === 'permission.resolved')) {
      return;
    }
    const resumed = pausedAt !== undefined;
    if (pausedAt !== undefined) {
      const pausedFor = now - pausedAt;
      for (const key of ['startedAt', 'lastRawAt', 'firstProgressAt'] as const) {
        if (this.state[key] !== undefined) this.state[key]! += pausedFor;
      }
      this.state.pausedAt = undefined;
    }
    this.state.startedAt ??= now;
    if (!(resumed && kind === 'sdk_started' && detail === 'permission.resolved')) {
      this.state.lastRawAt = now;
    }
    if (kind === 'unknown_activity') this.state.unknownCount++;
    if (kind === 'progress') {
      this.state.firstProgressAt ??= now;
    }
    this.check();
  }

  stop(): void {
    this.decided = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private now(): number {
    return (this.options.now ?? performance.now.bind(performance))();
  }

  private check(): void {
    if (this.decided) return;
    const now = this.now();
    const { reason } = inspectSdkWatchdog(this.state, now, this.options.config);
    if (!reason) {
      this.schedule();
      return;
    }
    const action =
      reason === 'unknown_activity' || this.options.config.mode !== 'enforce'
        ? 'would_fire'
        : 'enforced';
    const evidence: WatchdogEvidence = {
      reason,
      elapsed_ms: Math.max(0, Math.round(now - (this.state.startedAt ?? now))),
      watchdog_action: action,
      unknown_event_count: this.state.unknownCount,
      sdk_version: this.options.sdkVersion,
    };
    if (reason === 'unknown_activity') {
      this.state.unknownReported = true;
      void this.options.onDecision(evidence);
      this.schedule();
      return;
    }
    this.stop();
    void this.options.onDecision(evidence);
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.decided) return;
    const now = this.now();
    const { nextCheckAt } = inspectSdkWatchdog(this.state, now, this.options.config);
    if (nextCheckAt === undefined) return;
    this.timer = setTimeout(() => this.check(), Math.max(0, nextCheckAt - now));
    this.timer.unref?.();
  }
}
