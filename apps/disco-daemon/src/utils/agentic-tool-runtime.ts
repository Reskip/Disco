import { BadRequest } from '@disco/core/feathers';
import {
  type AgenticToolName,
  isAgenticToolName,
  type PersistedAgenticToolName,
} from '@disco/core/types';

export const REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE =
  '此会话使用的执行引擎已停用。历史记录仍可查看，如需继续，请新建 Codex 会话。';

/**
 * Narrow a persisted session tool to one that may be used for new work.
 *
 * The persisted type deliberately includes removed identifiers so historical
 * rows can be read without rewriting their attribution. Runtime entry points
 * must call this guard rather than interpreting a removed tool as another
 * adapter.
 */
export function requireActiveAgenticTool(tool: PersistedAgenticToolName): AgenticToolName {
  if (!isAgenticToolName(tool)) {
    throw new BadRequest(REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE);
  }
  return tool;
}
