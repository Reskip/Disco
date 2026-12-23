import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { McpContext } from '../server.js';
import { textResult } from '../server.js';

export function registerMemoryTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    'disco_agent_memory_save',
    {
      description:
        '仅标记本轮有值得记住的变化。任务成功结束后，后台会根据本轮用户消息检查、合并和更新记忆。无需检查旧库，不代表已经写入。只读或暂停学习时不要调用。',
      annotations: { destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({ taskId: z.string().min(1).max(128) }),
    },
    async ({ taskId }) => {
      if (!ctx.authenticatedSession?.agent_id || !ctx.sessionId) {
        throw new Error('Long-term memory is only available in a persistent agent conversation');
      }
      // The ordinary tool-use record is the signal. No library access or write during the turn.
      const task = await ctx.app.service('tasks').get(taskId, ctx.baseServiceParams);
      if (
        task.session_id !== ctx.sessionId ||
        task.status !== 'running' ||
        !task.created_by ||
        task.created_by !== ctx.baseServiceParams.user?.user_id
      ) {
        throw new Error('只能标记本会话正在处理的消息');
      }
      return textResult({ saved: false, pendingAfterReply: true });
    }
  );

  server.registerTool(
    'disco_agent_learning_review',
    {
      description:
        '只按需读取启用的记忆。先用 recall 获取目录和 fingerprint，再携带原 fingerprint 和 targetId 读取所需正文，有 nextCursor 时携带原 fingerprint 续读。无需为记忆整理调用。',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({
        taskId: z.string().min(1).max(128),
        phase: z.literal('recall'),
        targetId: z.string().min(1).optional(),
        cursor: z.number().int().nonnegative().optional(),
        fingerprint: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      }),
    },
    async (args) => {
      const agentId = ctx.authenticatedSession?.agent_id;
      if (!agentId || !ctx.sessionId)
        throw new Error('Long-term learning is only available in a persistent agent conversation');
      if (args.phase !== 'recall') throw new Error('记忆整理由后台执行');
      const review = await ctx.app.service('agent-capabilities').create(
        {
          taskId: args.taskId,
          phase: 'recall',
          targetId: args.targetId,
          cursor: args.cursor,
          fingerprint: args.fingerprint,
          kind: 'learning-review',
          source_session_id: ctx.sessionId,
        },
        {
          ...ctx.baseServiceParams,
          query: { agent_id: agentId },
        }
      );
      return textResult({ ...review, reviews: undefined });
    }
  );
}
