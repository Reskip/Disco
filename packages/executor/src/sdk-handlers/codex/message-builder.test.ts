import { generateId } from '@disco/core';
import type { Message, MessageID, SessionID, TaskID } from '@disco/core/types';
import { MessageRole } from '@disco/core/types';
import { describe, expect, it, vi } from 'vitest';
import type { MessagesService } from '../base/index.js';
import { createSystemMessage, createUserMessage } from './message-builder.js';

describe('createSystemMessage', () => {
  it('preserves the provider failure marker without allowing reserved metadata overrides', async () => {
    const messagesService = {
      create: vi.fn(async (data: Partial<Message>) => data as Message),
    } as unknown as MessagesService;
    const sessionId = generateId() as SessionID;
    const messageId = generateId() as MessageID;

    const result = await createSystemMessage(
      sessionId,
      messageId,
      [
        {
          type: 'text',
          text: 'Agent SDK error (error_during_execution): Credit balance is too low',
        },
      ],
      undefined,
      0,
      'claude-sonnet-4-6',
      messagesService,
      {
        is_provider_failure_result: true,
        is_meta: false,
        model: 'spoofed-model',
      } as NonNullable<import('@disco/core/types').Message['metadata']>
    );

    expect(result.metadata).toMatchObject({
      is_meta: true,
      is_provider_failure_result: true,
      model: 'claude-sonnet-4-6',
    });
  });

  it('returns the daemon-confirmed system message after message hooks transform it', async () => {
    const messagesService = {
      create: vi.fn(
        async (data: Partial<Message>) =>
          ({
            ...data,
            content: 'safe provider recovery message',
            content_preview: 'safe provider recovery message',
            metadata: { ...data.metadata, error_kind: 'provider_credit_exhausted' },
          }) as Message
      ),
    } as unknown as MessagesService;

    const result = await createSystemMessage(
      generateId() as SessionID,
      generateId() as MessageID,
      [{ type: 'text', text: 'raw provider body' }],
      undefined,
      0,
      'claude-sonnet-4-6',
      messagesService
    );

    expect(result.content).toBe('safe provider recovery message');
    expect(result.metadata?.error_kind).toBe('provider_credit_exhausted');
  });
});

describe('createUserMessage', () => {
  function createMockMessagesService(): MessagesService {
    return {
      create: vi.fn().mockResolvedValue(undefined),
    } as unknown as MessagesService;
  }

  it('should create user message with basic fields', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;
    const taskId = generateId() as TaskID;
    const prompt = 'Hello, Claude!';

    const result = await createUserMessage(sessionId, prompt, taskId, 0, messagesService);

    expect(result.session_id).toBe(sessionId);
    expect(result.task_id).toBe(taskId);
    expect(result.type).toBe('user');
    expect(result.role).toBe(MessageRole.USER);
    expect(result.index).toBe(0);
    expect(result.content).toBe(prompt);
    expect(result.content_preview).toBe(prompt);
    expect(messagesService.create).toHaveBeenCalledWith(result);
  });

  it('should generate valid message ID', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;

    const result = await createUserMessage(sessionId, 'test', undefined, 0, messagesService);

    expect(result.message_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it('should truncate long prompts in preview', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;
    const longPrompt = 'a'.repeat(300);

    const result = await createUserMessage(sessionId, longPrompt, undefined, 0, messagesService);

    expect(result.content_preview).toBe('a'.repeat(200));
    expect(result.content).toBe(longPrompt);
  });

  it('should handle short prompts without truncation', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;
    const shortPrompt = 'Short prompt';

    const result = await createUserMessage(sessionId, shortPrompt, undefined, 0, messagesService);

    expect(result.content_preview).toBe(shortPrompt);
    expect(result.content).toBe(shortPrompt);
  });

  it('should handle empty prompt', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;

    const result = await createUserMessage(sessionId, '', undefined, 0, messagesService);

    expect(result.content).toBe('');
    expect(result.content_preview).toBe('');
  });

  it('should handle undefined task_id', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;

    const result = await createUserMessage(sessionId, 'test', undefined, 0, messagesService);

    expect(result.task_id).toBeUndefined();
  });

  it('should handle various index values', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;

    const result0 = await createUserMessage(sessionId, 'msg0', undefined, 0, messagesService);
    const result5 = await createUserMessage(sessionId, 'msg5', undefined, 5, messagesService);
    const result100 = await createUserMessage(sessionId, 'msg100', undefined, 100, messagesService);

    expect(result0.index).toBe(0);
    expect(result5.index).toBe(5);
    expect(result100.index).toBe(100);
  });

  it('should set ISO timestamp', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;
    const before = new Date().toISOString();

    const result = await createUserMessage(sessionId, 'test', undefined, 0, messagesService);

    const after = new Date().toISOString();
    expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(result.timestamp >= before).toBe(true);
    expect(result.timestamp <= after).toBe(true);
  });

  it('should handle multiline prompts', async () => {
    const messagesService = createMockMessagesService();
    const sessionId = generateId() as SessionID;
    const multilinePrompt = 'Line 1\nLine 2\nLine 3';

    const result = await createUserMessage(
      sessionId,
      multilinePrompt,
      undefined,
      0,
      messagesService
    );

    expect(result.content).toBe(multilinePrompt);
    expect(result.content_preview).toBe(multilinePrompt);
  });

  describe('skip-if-exists guard (Alt D — never-lose-prompt)', () => {
    it('should skip create and return existing user message when one exists for taskId', async () => {
      const messagesService = createMockMessagesService();
      const sessionId = generateId() as SessionID;
      const taskId = generateId() as TaskID;
      const existingId = generateId() as MessageID;

      const existingMessages = [
        {
          message_id: existingId,
          session_id: sessionId,
          type: 'user' as const,
          role: MessageRole.USER,
          index: 5,
          timestamp: '2026-04-24T00:00:00.000Z',
          content_preview: 'Daemon wrote this',
          content: 'Daemon wrote this',
          task_id: taskId,
        },
      ];

      const result = await createUserMessage(
        sessionId,
        'Executor would re-write this',
        taskId,
        99, // would-be next index — should be ignored when skipping
        messagesService,
        { existingMessages }
      );

      // Returned the existing row, not a new insert
      expect(result.message_id).toBe(existingId);
      expect(result.index).toBe(5);
      expect(result.content).toBe('Daemon wrote this');
      // No second insert happened
      expect(messagesService.create).not.toHaveBeenCalled();
    });

    it('should skip create for callback-shaped row (type:system, role:user) — blocker regression', async () => {
      // Daemon writes Disco callback prompts as `type:'system', role:'user'`
      // so the UI applies callback styling. The skip-if-exists guard MUST
      // match by role only — a type-strict predicate would miss this row,
      // causing the executor to double-insert the callback prompt.
      const messagesService = createMockMessagesService();
      const sessionId = generateId() as SessionID;
      const taskId = generateId() as TaskID;
      const existingId = generateId() as MessageID;

      const existingMessages = [
        {
          message_id: existingId,
          session_id: sessionId,
          type: 'system' as const, // <-- callback shape
          role: MessageRole.USER,
          index: 3,
          timestamp: '2026-04-24T00:00:00.000Z',
          content_preview: 'Callback prompt from parent',
          content: 'Callback prompt from parent',
          task_id: taskId,
          metadata: { is_disco_callback: true },
        },
      ];

      const result = await createUserMessage(
        sessionId,
        'Executor would re-write this',
        taskId,
        99,
        messagesService,
        { existingMessages }
      );

      expect(result.message_id).toBe(existingId);
      expect(result.type).toBe('system');
      expect(messagesService.create).not.toHaveBeenCalled();
    });

    it('should still create when existingMessages has no row for taskId', async () => {
      const messagesService = createMockMessagesService();
      const sessionId = generateId() as SessionID;
      const taskId = generateId() as TaskID;
      const otherTaskId = generateId() as TaskID;

      const existingMessages = [
        {
          message_id: generateId() as MessageID,
          session_id: sessionId,
          type: 'user' as const,
          role: MessageRole.USER,
          index: 0,
          timestamp: '2026-04-24T00:00:00.000Z',
          content_preview: 'Other task',
          content: 'Other task',
          task_id: otherTaskId,
        },
      ];

      const result = await createUserMessage(sessionId, 'New prompt', taskId, 1, messagesService, {
        existingMessages,
      });

      expect(result.task_id).toBe(taskId);
      expect(result.index).toBe(1);
      expect(result.content).toBe('New prompt');
      expect(messagesService.create).toHaveBeenCalledWith(result);
    });

    it('should still create when no taskId is provided (skip guard requires taskId)', async () => {
      const messagesService = createMockMessagesService();
      const sessionId = generateId() as SessionID;

      const existingMessages = [
        {
          message_id: generateId() as MessageID,
          session_id: sessionId,
          type: 'user' as const,
          role: MessageRole.USER,
          index: 0,
          timestamp: '2026-04-24T00:00:00.000Z',
          content_preview: 'old',
          content: 'old',
          task_id: generateId() as TaskID,
        },
      ];

      const result = await createUserMessage(
        sessionId,
        'No task id',
        undefined,
        1,
        messagesService,
        { existingMessages }
      );

      expect(result.task_id).toBeUndefined();
      expect(result.index).toBe(1);
      expect(messagesService.create).toHaveBeenCalledWith(result);
    });
  });
});
