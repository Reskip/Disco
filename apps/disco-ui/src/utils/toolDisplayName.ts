/**
 * Utility for resolving human-friendly display names for MCP proxy tools.
 *
 * Different SDKs format MCP tool names differently:
 * - Claude Code: mcp__{server}__{tool}  (e.g., mcp__disco__disco_execute_tool)
 * - Codex:       {server}.{tool}        (e.g., disco.disco_execute_tool)
 *
 * With FastMCP's progressive discovery pattern, all tool calls go through
 * two proxy tools (execute_tool and search_tools), making the raw names
 * uninformative. This utility extracts the actual inner tool name from
 * the call arguments when available.
 */

/**
 * Parse an MCP-namespaced tool name into its server and tool parts.
 * Supports both Claude Code (mcp__server__tool) and Codex (server.tool) formats.
 *
 * @example parseMcpToolName("mcp__disco__disco_execute_tool") → { server: "disco", tool: "disco_execute_tool" }
 * @example parseMcpToolName("disco.disco_execute_tool") → { server: "disco", tool: "disco_execute_tool" }
 * @example parseMcpToolName("Read") → null
 */
function parseMcpToolName(rawName: string): { server: string; tool: string } | null {
  // Claude Code format: mcp__{server}__{tool}
  // Splits on the first __ after "mcp__" — server names should not contain "__"
  if (rawName.startsWith('mcp__')) {
    const rest = rawName.slice(5); // Remove "mcp__"
    const sepIndex = rest.indexOf('__');
    if (sepIndex === -1) return null;

    return {
      server: rest.slice(0, sepIndex),
      tool: rest.slice(sepIndex + 2),
    };
  }

  // Codex format: {server}.{tool}
  // Only match if there's exactly one dot and the tool part looks like a tool name
  const dotIndex = rawName.indexOf('.');
  if (dotIndex > 0 && dotIndex < rawName.length - 1) {
    return {
      server: rawName.slice(0, dotIndex),
      tool: rawName.slice(dotIndex + 1),
    };
  }

  return null;
}

// Fixed operations have a stable meaning. Do not send their arguments to a model.
const actions = new Map([
  ['image_generation', '生成图片'],
  ['disco_files_publish', '交付文件'],
  ['disco_ask_questions', '确认需求'],
  ['disco_widget_confirm', '确认控件方案'],
  ['disco_widget_current', '检查控件与预览'],
  ['disco_widget_find', '查找我的数据'],
  ['disco_widget_preview', '生成控件预览'],
  ['disco_agent_learning_review', '整理智能体记忆'],
  ['disco_agent_memory_save', '保存智能体记忆'],
  ['disco_execute_tool', '调用工具'],
  ['disco_get_tool_details', '查看工具用法'],
  ['disco_search_tools', '查找可用工具'],
  ['disco_knowledge_delete', '删除知识库内容'],
  ['disco_knowledge_read', '阅读知识库内容'],
  ['disco_knowledge_save', '保存到知识库'],
  ['disco_knowledge_search', '搜索知识库'],
  ['disco_mcp_servers_auth_status', '检查工具授权'],
  ['disco_mcp_servers_create', '添加工具连接'],
  ['disco_mcp_servers_list', '查看工具连接'],
  ['disco_mcp_servers_update', '更新工具连接'],
  ['disco_messages_list', '读取聊天记录'],
  ['disco_models_list', '查看可用模型'],
  ['disco_session_relationships_list', '查看关联会话'],
  ['disco_session_relationships_set_callback', '设置会话回调'],
  ['disco_sessions_add_mcp_server', '为会话添加工具'],
  ['disco_sessions_archive', '归档会话'],
  ['disco_sessions_get', '查看会话信息'],
  ['disco_sessions_get_current', '查看当前会话'],
  ['disco_sessions_list', '查找会话'],
  ['disco_sessions_prompt', '发送消息'],
  ['disco_sessions_remove_mcp_server', '移除会话工具'],
  ['disco_sessions_set_mcp_servers', '设置会话工具'],
  ['disco_sessions_spawn', '新建会话'],
  ['disco_sessions_stop', '停止会话任务'],
  ['disco_sessions_unarchive', '恢复归档会话'],
  ['disco_sessions_update', '更新会话信息'],
  ['disco_skills_install', '安装技能'],
  ['disco_skills_list', '查看可用技能'],
  ['disco_skills_set_enabled', '调整技能启用状态'],
  ['disco_skills_uninstall', '卸载技能'],
  ['disco_tasks_get', '查看任务详情'],
  ['disco_tasks_list', '查看任务列表'],
  ['disco_user_create', '创建账号'],
  ['disco_users_find', '查找用户'],
  ['disco_users_get', '查看用户资料'],
  ['disco_users_get_current', '查看当前账号'],
  ['disco_users_list', '查看用户列表'],
  ['disco_users_update', '更新用户资料'],
  ['disco_users_update_current', '更新个人资料'],
  ['disco_widgets_request_env_vars', '请求填写授权信息'],
]);

export function getToolDisplayName(rawName: string, input?: Record<string, unknown>): string {
  const parsed = parseMcpToolName(rawName);
  const tool = parsed?.tool ?? rawName;
  if (parsed && parsed.server !== 'disco') return tool;
  const action =
    tool === 'disco_execute_tool' && typeof input?.tool_name === 'string' ? input.tool_name : tool;
  return actions.get(action) ?? action;
}

/**
 * Check if a tool name is an MCP tool (has the mcp__ prefix or server.tool format).
 */
export function isMcpTool(rawName: string): boolean {
  return rawName.startsWith('mcp__') || parseMcpToolName(rawName) !== null;
}
