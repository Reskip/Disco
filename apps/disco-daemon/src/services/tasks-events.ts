import type { StreamingEventType } from '@disco/core/types';

export const MESSAGE_STREAM_EVENTS = [
  'streaming:start',
  'streaming:chunk',
  'streaming:end',
  'streaming:error',
  'thinking:start',
  'thinking:chunk',
  'thinking:end',
] as const satisfies readonly StreamingEventType[];
export const TASK_STREAM_EVENTS = ['tool:start', 'tool:complete', 'thinking:chunk'] as const;

/**
 * Custom task events that must cross the Feathers transport boundary.
 *
 * Keep this list in sync with every custom `tasks.emit(...)` call. Standard
 * service events such as `patched` are registered by Feathers automatically.
 */
export const TASKS_SERVICE_CUSTOM_EVENTS = [
  'queued',
  ...TASK_STREAM_EVENTS,
  'failed',
  'termination_requested',
  'steering_requested',
] as const;
