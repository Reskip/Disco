import { DISCO_MCP_METHOD_NAMES } from '@disco/core';
import type { AgentLearningStatus } from '@disco/core/agent-runtime';
import type { TokenUsage } from '../../types/token-usage.js';
import { ReviewFailure } from './memory-consolidation.js';
import type { CodexStreamEvent } from './prompt-service.js';

export function buildAgentLearningInstruction(taskId?: string): string {
  return `## 主动学习

先判断这条信息能否改变以后的选择或行动。不会就不记。角色、长期分工和行为边界归核心设定。只有稳定偏好、持续约定和必要的个人事实归记忆。临时行程、交接材料、附件和文件索引、操作史、教程、版本日志留在原会话，追溯细节时主动检索本账号原会话。
普通问答直接作答，不主动翻阅旧库或提交空复盘。有依据的稳定偏好、约定、必要事实、设定、纠正或撤回应当轮处理。整理出的记忆同等使用，不区分来源或置信度。仅在有这类变化时用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="inspect"）读完所有页。按对象、适用任务、时间和证据比较语义，合并同义项，用自己的话直接写现行做法，分段写例外。持续约定保留完整触发条件、动作、目标、核验及例外。不转述历史，不追加。旧条优先 decisions，确有新主题才用 ${DISCO_MCP_METHOD_NAMES.agentMemorySave} 新建。纠正携带 expectedUpdatedAt 更新，引用本轮完整原句。停用用 disable 保留原文，撤回用 withdraw 删除，两者均须引用完整指令。尊重停用和删除，记忆不代表授权，权限和冲突标 sensitive。profileDecisions 提完整设定，原约束保留，旧记忆迁入标 fromMemories，混合时 remaining 保留其余内容。

复杂任务、排错或重复流程中，可复用方法得到实际验证后，用 ${DISCO_MCP_METHOD_NAMES.skillsInstall} 保存或更新技能，优先完善已有技能，勿启用停用项。generatedByAgent=true，默认仅当前智能体。写明条件、步骤、验证、常见失败和边界。排除普通问答、流水账、私人事实和未验证方法。
${taskId ? `本轮 taskId：${taskId}。只有本轮确实更新了记忆、设定或技能，才调用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="complete"），分别说明记忆与技能的评估结果。` : ''}
整理提交当前 fingerprint、所有唯一编号 checkedIds 和 decisions（无变化用空数组）。未完成用 deferReason。只有 applied 已生效，skipped 保留原状。

只读、不要记录或暂停学习时不持久化。无需交付文件仅限制交付。学习不得触发外部操作、凑数或重复汇报日志。`;
}

// A rejected rewrite must not cost a full reread on every ordinary turn.
// New or corrected memories automatically change the fingerprint.
const RETRY_DELAY_MS = 60 * 60_000;

function reviewNeeded(
  prompt: string,
  toolNames: string[],
  status: AgentLearningStatus,
  taskId: string
): 'supplement' | 'editorial' | undefined {
  if (status.reviews.some((review) => review.taskId === taskId)) return;
  if (
    /(只读|read[- ]only|不要.{0,12}(记录|保存|记住)|别.{0,8}(记录|保存|记住)|暂停学习|不(?:要|用)复盘|do not (remember|save|record|learn))/iu.test(
      prompt
    )
  )
    return;
  if (
    !toolNames.some((name) => /(agent_memory_save|skills_install)/u.test(name)) &&
    /(?:请|帮我|你要|务必|一定要|^)(?:记住|记下|牢记|忘掉|忘记|撤回(?:我的|这条|之前的)?(?:偏好|约定)|更新(?:你的|我的)?(?:人设|职责|记忆|偏好))|(?:以后|今后|从现在起|往后).{0,24}(?:一律|默认|都要|都用|都按|别再|不要再|不再|每次|只用)|每(?:次|当).{1,40}(?:之后|后|时).{0,12}(?:都|自动|请|要|记得)|\b(?:please remember|remember that|from now on|forget my)\b/iu.test(
      prompt
    )
  )
    return 'supplement';
  if (
    status.organizationDue &&
    status.reviews.some(
      (review) =>
        review.deferredFingerprint === status.fingerprint &&
        Date.now() - Date.parse(review.completedAt) < RETRY_DELAY_MS
    )
  )
    return;
  return status.organizationDue ? 'editorial' : undefined;
}

function combinedUsage(base: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  const result: TokenUsage = {};
  for (const key of [
    'input_tokens',
    'output_tokens',
    'total_tokens',
    'cache_read_tokens',
    'cache_creation_tokens',
  ] as const) {
    if (base?.[key] !== undefined || next[key] !== undefined)
      result[key] = (base?.[key] ?? 0) + (next[key] ?? 0);
  }
  return result;
}

/** Use the active task so billing, user cancellation and queue semantics stay intact. */
export async function* withAgentLearningReview(options: {
  prompt: string;
  taskId?: string;
  run: (prompt: string, signal?: AbortController) => AsyncGenerator<CodexStreamEvent>;
  loadStatus: () => Promise<AgentLearningStatus | null>;
  consolidate?: (
    taskId: string,
    fingerprint: string,
    signal: AbortSignal,
    account: (usage: TokenUsage) => void
  ) => Promise<void>;
  deferConsolidation?: (taskId: string, fingerprint: string, reason: string) => Promise<void>;
  stopped: () => boolean;
  onReviewStart?: () => void;
  onReviewEnd?: () => void;
  wasReviewSteered?: () => boolean;
  abortController?: AbortController;
}): AsyncGenerator<CodexStreamEvent> {
  let stopped = false;
  let usage: TokenUsage | undefined;
  let threadId = '';
  const toolNames: string[] = [];
  for await (const event of options.run(options.prompt, options.abortController)) {
    if (event.type === 'stopped') stopped = true;
    if ('usage' in event && event.usage) usage = event.usage;
    if (event.threadId) threadId = event.threadId;
    if (event.type === 'tool_complete') {
      toolNames.push(
        String(
          event.toolUse.input.tool_name ??
            event.toolUse.input.name ??
            event.toolUse.input.method ??
            event.toolUse.name
        )
      );
    }
    yield event;
  }
  if (!options.taskId || stopped || options.stopped() || options.abortController?.signal.aborted)
    return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  try {
    const status = await options.loadStatus();
    const kind = status && reviewNeeded(options.prompt, toolNames, status, options.taskId);
    if (!status || !kind) return;
    if (options.stopped() || options.abortController?.signal.aborted) return;
    options.abortController?.signal.addEventListener('abort', abort, { once: true });
    const isolated = kind === 'editorial' && options.consolidate;
    if (kind === 'editorial' && !isolated) return;
    options.onReviewStart?.();
    yield {
      type: 'complete',
      threadId,
      content: [{ type: 'thinking', text: isolated ? '正在复核长期记忆。' : '正在核对本次约定。' }],
    };
    if (isolated) {
      // Keep long legacy histories out of the interactive thread and bill this
      // maintenance work to the same task, even when its plan is rejected.
      let spent: TokenUsage | undefined;
      try {
        await isolated(options.taskId, status.fingerprint, controller.signal, (stats) => {
          spent = combinedUsage(spent, stats);
        });
      } catch (error) {
        if (
          !options.stopped() &&
          !options.abortController?.signal.aborted &&
          !options.wasReviewSteered?.()
        ) {
          const reason = error instanceof ReviewFailure ? error.reason : '记忆整理启动失败';
          console.warn('[agent.learning]', options.taskId, reason);
          await options.deferConsolidation?.(options.taskId, status.fingerprint, reason);
        }
        throw error;
      } finally {
        if (spent)
          yield { type: 'complete', threadId, content: [], usage: combinedUsage(usage, spent) };
      }
      return;
    }
    const reviewPrompt = `Disco 收尾（taskId=${options.taskId}）。仅核查本轮是否遗漏明确的长期偏好、约定、设定、纠正或撤回。只读、禁止记录、已处理、一次性指示均直接结束。不要重复任务或进行外部操作。需要变更时用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="inspect"）读完全部页，按主动学习规则核对、合并和提交本轮变化。不要另给用户一份答复。`;
    for await (const event of options.run(reviewPrompt, controller)) {
      // Maintenance text is not a second answer. Managed tool calls remain visible and audited.
      if (event.type === 'partial' && !options.wasReviewSteered?.()) continue;
      if (event.type === 'stopped') {
        if (options.abortController?.signal.aborted || options.stopped()) yield event;
        break;
      }
      if (event.type === 'complete') {
        yield {
          ...event,
          content: options.wasReviewSteered?.()
            ? event.content
            : event.content.filter((block) => block.type !== 'text' && block.type !== 'thinking'),
          ...(event.usage ? { usage: combinedUsage(usage, event.usage) } : {}),
        };
      } else if (event.type === 'usage_snapshot') {
        yield { ...event, usage: combinedUsage(usage, event.usage) };
      } else {
        yield event;
      }
    }
  } catch (error) {
    if (options.wasReviewSteered?.()) throw error;
    // A successful user task must not be rewritten as failed because optional learning failed.
    console.warn(
      '[agent.learning] Supplementary review unavailable; original task result preserved'
    );
  } finally {
    options.abortController?.signal.removeEventListener('abort', abort);
    options.onReviewEnd?.();
  }
}
