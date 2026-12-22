import {
  type ContentBlock,
  isTerminalTaskStatus,
  type Message,
  type Task,
} from '@disco/core/types';
import type { ReactiveSessionState } from '@disco-live/client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { dropView, peekView, readView, viewScope, writeView } from '../../utils/viewCache';

type Turn = { task: Task; messages: Message[] };
type Snapshot = { owner: string; turns: Turn[] };
const CHAR_BUDGET = 1024 * 1024; // viewCache accounts for two bytes per code unit.

// The socket can supply full tool payloads, even in the lightweight conversation view.
// Preserve the collapsed timeline and file references without storing executors' data.
function previewBlock(block: ContentBlock, message: Message, index: number): ContentBlock[] {
  const deferred = { message_id: message.message_id, block_index: index };
  switch (block.type) {
    case 'tool_use':
      return [{ type: block.type, id: block.id, name: block.name, input: {}, deferred }];
    case 'tool_result':
      return [
        {
          type: block.type,
          tool_use_id: block.tool_use_id,
          is_error: block.is_error,
          content: '',
          deferred,
        },
      ];
    case 'text':
      return [{ type: block.type, text: block.text }];
    case 'file_citation':
      return [block];
    default:
      return [];
  }
}

function previewMessage(message: Message): Message | undefined {
  const { type, content, metadata } = message;
  const widget = metadata?.widget;
  const answered =
    type === 'widget_request' &&
    widget?.widget_type === 'questions' &&
    (widget.status === 'submitted' || widget.status === 'dismissed');
  if (type !== 'user' && type !== 'assistant' && !answered) return;
  const visible = Array.isArray(content)
    ? content.flatMap((block, index) => previewBlock(block, message, index))
    : typeof content === 'string'
      ? content
      : '';
  if (!visible.length && !answered) return;
  return {
    message_id: message.message_id,
    task_id: message.task_id,
    session_id: message.session_id,
    type,
    role: message.role,
    index: message.index,
    timestamp: message.timestamp,
    content_preview: '',
    content: visible,
    parent_tool_use_id: message.parent_tool_use_id,
    tool_uses: message.tool_uses?.map(({ id, name }) => ({ id, name, input: {} })),
    metadata: {
      widget: answered ? widget : undefined,
      widget_plan: metadata?.widget_plan,
      source: metadata?.source,
      is_disco_callback: metadata?.is_disco_callback,
      is_steering_hint: metadata?.is_steering_hint,
      steering_failed: metadata?.steering_failed,
    },
  };
}

function previewTask(task: Task): Task {
  return {
    task_id: task.task_id,
    session_id: task.session_id,
    created_by: task.created_by,
    created_at: task.created_at,
    started_at: task.started_at,
    completed_at: task.completed_at,
    status: task.status,
    duration_ms: task.duration_ms,
    tool_use_count: task.tool_use_count,
    message_range: task.message_range,
    git_state: { ref_at_start: '', sha_at_start: '' },
    // Simple mode displays the user message. Only reply matching needs the hidden header prompt.
    full_prompt: task.full_prompt?.startsWith('[Disco]') ? task.full_prompt : '',
    metadata: {
      source: task.metadata?.source,
      widget_id: task.metadata?.widget_id,
      system_authored: task.metadata?.system_authored,
    },
  };
}

function snapshot(owner: string, turns: Turn[]): Snapshot {
  const tail: Turn[] = [];
  let left = CHAR_BUDGET;
  for (let i = turns.length - 1; i >= 0 && left > 0; i--) {
    const { task, messages } = turns[i];
    const header = previewTask(task);
    left -= JSON.stringify(header).length + 32;
    const saved: Message[] = [];
    for (let j = messages.length - 1; j >= 0 && left > 0; j--) {
      const message = previewMessage(messages[j]);
      if (!message) continue;
      left -= JSON.stringify(message).length + 1;
      if (left >= 0) saved.push(message);
    }
    if (saved.length) tail.push({ task: header, messages: saved.reverse() });
  }
  return { owner, turns: tail.reverse() };
}

function restore(value: Snapshot | undefined, owner: string, sessionId: string) {
  if (value?.owner !== owner || !Array.isArray(value.turns) || !value.turns.length) return;
  const tasks: Task[] = [];
  const messagesByTask = new Map<string, Message[]>();
  for (const turn of value.turns) {
    const task = turn?.task;
    if (
      !task ||
      task.session_id !== sessionId ||
      !isTerminalTaskStatus(task.status) ||
      !Array.isArray(turn.messages) ||
      turn.messages.some((m) => m?.session_id !== sessionId || m.task_id !== task.task_id)
    )
      return;
    tasks.push(task);
    messagesByTask.set(task.task_id, turn.messages);
  }
  return { tasks, messagesByTask };
}

// A read-only fallback for ConversationView. It never enters the reactive session,
// composer, queue, or permission handlers. A successful empty sync wins too.
export function useTranscriptPreview(
  sessionId: string | null,
  owner: string | undefined,
  live: ReactiveSessionState | null
) {
  const scope = viewScope(owner);
  const key = scope && owner && sessionId ? `chat:${sessionId}` : undefined;
  const denied =
    live?.terminal ||
    live?.session?.archived ||
    (live?.session && live.session.created_by !== owner);
  const needsPreview = !denied && (!live || live.loading || (live.error && !live.tasks.length));
  const request = useMemo(() => {
    if (!key || !needsPreview || !sessionId || !owner) return;
    return {
      scope,
      key,
      sessionId,
      owner,
      immediate: restore(peekView<Snapshot>(key), owner, sessionId),
    };
  }, [key, needsPreview, sessionId, owner, scope]);
  const [hit, setHit] = useState<{ request: typeof request; data: ReturnType<typeof restore> }>();
  useEffect(() => {
    if (!request || request.immediate) {
      setHit(undefined);
      return;
    }
    let disposed = false;
    void readView<Snapshot>(request.key).then((value) => {
      if (disposed || request.scope !== viewScope()) return;
      const data = restore(value, request.owner, request.sessionId);
      if (data) setHit({ request, data });
    });
    return () => {
      disposed = true;
    };
  }, [request]);

  const previous = useRef<{ scope: object; key: string; turns: Turn[] } | null>(null);
  const { tasks, messagesByTask, loading, error, session } = live ?? {};
  useEffect(() => {
    if (!key || !scope || viewScope() !== scope || !owner) return;
    if (denied) {
      previous.current = null;
      void dropView(key);
      return;
    }
    if (loading || error || !tasks || !messagesByTask || session?.session_id !== sessionId) return;
    const turns: Turn[] = [];
    for (const task of tasks) {
      const messages = messagesByTask.get(task.task_id);
      if (isTerminalTaskStatus(task.status) && messages?.length) turns.push({ task, messages });
    }
    // Task heartbeats and in-progress patches should not serialize the entire transcript.
    const last = previous.current;
    if (
      last?.scope === scope &&
      last.key === key &&
      last.turns.length === turns.length &&
      turns.every(
        ({ task, messages }, i) =>
          last.turns[i].task === task && last.turns[i].messages === messages
      )
    )
      return;
    previous.current = { scope, key, turns };
    const value = snapshot(owner, turns);
    if (value.turns.length) void writeView(key, value);
    else void dropView(key);
  }, [scope, key, sessionId, owner, denied, loading, error, tasks, messagesByTask, session]);

  if (!request) return;
  return request.immediate ?? (hit?.request === request ? hit.data : undefined);
}
