import { DISCO_MCP_METHOD_NAMES } from '@disco/core';

export function buildAgentLearningInstruction(): string {
  return `## 主动学习

先判断这条信息能否改变以后的选择或行动。不会就不记。角色、长期分工和行为边界归核心设定。只有稳定偏好、持续约定和必要的个人事实归记忆。临时行程、交接材料、附件和文件索引、操作史、教程、版本日志留在原会话，追溯细节时主动检索本账号原会话。
直接处理当前任务。不在对话里检查全库、整理或写入记忆。需要补充某一条的细节时才用 ${DISCO_MCP_METHOD_NAMES.agentLearningReview} 的 recall。若本轮确有值得保留的新增、纠正或撤回，用 ${DISCO_MCP_METHOD_NAMES.agentMemorySave} 标记本轮交给后台处理，只提交 taskId。整理出的记忆同等使用，不区分来源或置信度。不要等待或声称已写入。只读、不要记录或暂停学习时不标记。

复杂任务、排错或重复流程中，可复用方法得到实际验证后，用 ${DISCO_MCP_METHOD_NAMES.skillsInstall} 保存或更新技能，优先完善已有技能，勿启用停用项。generatedByAgent=true，默认仅当前智能体。写明条件、步骤、验证、常见失败和边界。排除普通问答、流水账、私人事实和未验证方法。
只读、不要记录或暂停学习时不持久化。学习不得触发外部操作。`;
}
