import { generateId } from '@disco/core';
import type { Message, MessageID, MessageSource, SessionID, TaskID } from '@disco/core/types';
import { MessageRole } from '@disco/core/types';
import type { MessagesService } from '../base/index.js';
export async function createUserMessage(
  sessionId: SessionID,
  prompt: string,
  taskId: TaskID | undefined,
  nextIndex: number,
  messagesService: MessagesService,
  options?: {
    messageSource?: MessageSource;
    /**
     * Pre-fetched messages for this session. When provided, used to detect a
     * pre-existing user-message row for `taskId` and skip the insert.
     */
    existingMessages?: ReadonlyArray<Message>;
  }
): Promise<Message> {
  const { messageSource, existingMessages } = options ?? {};

  // Skip-if-exists guard (Alt D): if the daemon already wrote the initial
  // prompt row for this task, return it instead of inserting a duplicate.
  //
  // Match on `role === USER` regardless of `type`, because the daemon writes
  // callback prompts as `type:'system', role:'user'` (so the UI can apply the
  // Disco-callback styling) while normal prompts are `type:'user', role:'user'`.
  // A `type`-strict predicate misses callback rows and double-inserts the
  // prompt. Tool-result rows (also role:USER) cannot exist yet at executor
  // startup — this guard runs before any agent turn has produced output —
  // so role-only matching is safe here.
  if (taskId && existingMessages) {
    const existing = existingMessages.find(
      (m) => m.task_id === taskId && m.role === MessageRole.USER
    );
    if (existing) {
      return existing;
    }
  }

  const userMessage: Message = {
    message_id: generateId() as MessageID,
    session_id: sessionId,
    type: 'user',
    role: MessageRole.USER,
    index: nextIndex,
    timestamp: new Date().toISOString(),
    content_preview: prompt.substring(0, 200),
    content: prompt,
    task_id: taskId,
    metadata: messageSource ? { source: messageSource } : undefined,
  };

  await messagesService.create(userMessage);
  return userMessage;
}
/**
 * Extract content preview from content blocks
 */
function extractContentPreview(
  content: Array<{
    type: string;
    text?: string;
    status?: string;
  }>
): string {
  // For system_status blocks, return status-specific preview
  const statusBlock = content.find((b) => b.type === 'system_status');
  if (statusBlock?.status === 'compacting') {
    return 'Compacting conversation context...';
  }

  // For any block with a text field, return text preview
  const textContent = content
    .filter((b) => b.text)
    .map((b) => b.text || '')
    .join('');
  return textContent.substring(0, 200);
}

/**
 * Create system message in database (for compaction, etc.)
 */
export async function createSystemMessage(
  sessionId: SessionID,
  messageId: MessageID,
  content: Array<{
    type: string;
    text?: string;
    status?: string;
    [key: string]: unknown; // Allow additional properties for system_complete, etc.
  }>,
  taskId: TaskID | undefined,
  nextIndex: number,
  resolvedModel: string | undefined,
  messagesService: MessagesService,
  metadata?: Pick<NonNullable<Message['metadata']>, 'is_provider_failure_result'>
): Promise<Message> {
  const message: Message = {
    message_id: messageId,
    session_id: sessionId,
    type: 'system',
    role: MessageRole.SYSTEM,
    index: nextIndex,
    timestamp: new Date().toISOString(),
    content_preview: extractContentPreview(content),
    content: content as Message['content'],
    task_id: taskId,
    metadata: {
      ...metadata,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      is_meta: true, // Mark as synthetic system message
    },
  };

  return await messagesService.create(message);
}
