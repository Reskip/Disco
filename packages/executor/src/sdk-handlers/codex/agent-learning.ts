import { DISCO_MCP_METHOD_NAMES } from '@disco/core';
import type { AgentLearningStatus } from '@disco/core/agent-runtime';
import type { TokenUsage } from '../../types/token-usage.js';
import type { CodexStreamEvent } from './prompt-service.js';

export function buildAgentLearningInstruction(taskId?: string): string {
  return `## 主动学习

每次整理对照全部旧记忆和本轮明确要求。持续定义智能体是谁、负责什么、如何做事的角色、分工和行为边界归核心设定，用户事实、偏好、项目条件与例外归记忆，已验证的方法归技能。各归一处。profileDecisions 提完整设定，保留原约束，不提升推断、临时要求、权限或凭据。转旧记忆标 fromMemories，混合时 remaining 保留其余内容，整条转移才省略。自动生效，同主题重写，不拼接。
用户明确表达的稳定偏好、纠正、撤回和已核实的长期事实应当轮处理。用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="inspect"）读完所有页，按对象、适用任务、时间和证据比较语义。同义归并，分条件保留例外，推断不能覆盖明确要求。权限和冲突标 sensitive，涉及新增权限先询问。纠正和撤回引用完整用户句子，不摘取否定、举例中的片段。教程、案例和有日期的单次记录转按需资料。持续约定保留完整触发条件、动作、核验和例外，不能转按需。只写清适用条件和做法，排除自评、进度、凭据和猜测。旧条优先 decisions，无法容纳才用 ${DISCO_MCP_METHOD_NAMES.agentMemorySave} 新建。纠正时携带 expectedUpdatedAt 更新。写后重查，尊重停用和删除。

复杂任务、排错或重复流程中，可复用方法得到实际验证后，用 ${DISCO_MCP_METHOD_NAMES.skillsInstall} 保存或更新技能，优先完善已有技能，勿启用停用项。generatedByAgent=true，默认仅当前智能体。写明条件、步骤、验证、常见失败和边界。排除普通问答、流水账、私人事实和未验证方法。
${taskId ? `本轮 taskId：${taskId}。有学习价值或复杂任务结束前，调用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="complete"），分别说明记忆与技能的评估结果。` : ''}
整理提交当前 fingerprint、所有唯一编号 checkedIds 和 decisions（无变化用空数组）。未完成用 deferReason。只有 applied 已生效，skipped 保留原状。

只读、不要记录或暂停学习时不持久化。无需交付文件仅限制交付。学习不得触发外部操作、凑数或重复汇报日志。`;
}

export function shouldSupplementAgentReview(
  prompt: string,
  toolNames: string[],
  status: AgentLearningStatus,
  taskId: string
): boolean {
  if (status.reviews.some((review) => review.taskId === taskId)) return false;
  if (
    /(只读|read[- ]only|不要.{0,12}(记录|保存|记住)|别.{0,8}(记录|保存|记住)|do not (remember|save))/iu.test(
      prompt
    )
  )
    return false;
  const workTools = toolNames.filter(
    (name) => !/(search_tools|get_tool_details|learning_review|TodoWrite)/u.test(name)
  );
  return (
    status.organizationDue ||
    workTools.length >= 3 ||
    workTools.some((name) => /(agent_memory_save|skills_install)/u.test(name)) ||
    (workTools.length > 0 &&
      /(核验|校验|验证|修复|实现|流程|重复使用|validation|workflow)/iu.test(prompt)) ||
    /(人设|职责|负责|角色|每当|每次|一律|约定|记住|偏好|我喜欢|我习惯|以后|今后|不要再|排查|调试|反复|复用|remember|preference|from now on|debug)/iu.test(
      prompt
    ) ||
    prompt.length >= 600
  );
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

/** One bounded continuation, in the same task, so admission/stop/queue semantics stay intact. */
export async function* withAgentLearningReview(options: {
  prompt: string;
  taskId?: string;
  run: (prompt: string, signal?: AbortController) => AsyncGenerator<CodexStreamEvent>;
  loadStatus: () => Promise<AgentLearningStatus | null>;
  stopped: () => boolean;
  onReviewStart?: () => void;
  onReviewEnd?: () => void;
  wasReviewSteered?: () => boolean;
  abortController?: AbortController;
  timeoutMs?: number;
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
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await options.loadStatus();
    if (!status || !shouldSupplementAgentReview(options.prompt, toolNames, status, options.taskId))
      return;
    if (options.stopped() || options.abortController?.signal.aborted) return;
    options.abortController?.signal.addEventListener('abort', abort, { once: true });
    options.onReviewStart?.();
    timeout = setTimeout(() => {
      // User steering turns this continuation back into user work.
      if (!options.wasReviewSteered?.()) abort();
    }, options.timeoutMs ?? 90_000);
    yield {
      type: 'complete',
      threadId,
      content: [{ type: 'thinking', text: '正在检查本次任务的长期记忆和可复用技能。' }],
    };
    const reviewPrompt = `Disco 任务收尾检查（taskId=${options.taskId}）。用户任务已作答，本次仅补做尚未完成的学习评估，最多一次。\n先检查用户是否禁止记录或要求只读；如果明确禁止，立即结束且不写入。否则依据刚才的对话评估人设、记忆和技能。对照 profiles 逐条检查旧记忆和本轮信息的归属。角色、长期分工、行为边界用 profileDecisions，旧记忆中符合的用 fromMemories，混合内容在 remaining 保留偏好、事实和条件。按主题整合后自动更新，不追加流水。持续约定留在常用记忆，不省略前提、操作、目标、核验与例外。若已得到可重复使用、包含具体经验且已实际验证的方法，应主动保存或更新当前智能体技能。不得重复用户任务、执行新的外部操作或进行额外实验。${status.organizationDue ? `当前已达到记忆整理条件，先用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="inspect"）遍历全部页，比较同一对象、适用条件、有效期和用户纠正。按主动学习规则整理同义项，分开常用规则和按需资料，完成时带 fingerprint、全部 checkedIds 和 decisions。` : '没有可复用信息时不创建记忆。保存前必须检查完整快照。'}完成后调用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview}（phase="complete"）记录两个判断。不能完成整理时提供 deferReason，不得声称已完成。无需再给用户一份最终回答。`;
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
    const after = await options.loadStatus();
    if (
      !after?.reviews.some((review) => review.taskId === options.taskId) &&
      !options.stopped() &&
      !options.abortController?.signal.aborted
    ) {
      console.warn('[agent.learning] Supplementary review incomplete; retained for a later task');
    }
  } catch (error) {
    if (options.wasReviewSteered?.()) throw error;
    // A successful user task must not be rewritten as failed because optional learning failed.
    console.warn(
      '[agent.learning] Supplementary review unavailable; original task result preserved'
    );
  } finally {
    if (timeout) clearTimeout(timeout);
    options.abortController?.signal.removeEventListener('abort', abort);
    options.onReviewEnd?.();
  }
}
