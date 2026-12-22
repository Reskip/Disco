# MCP 会话工具

[会话工具定义](../../apps/disco-daemon/src/mcp/tools/sessions.ts)和[注册入口](../../apps/disco-daemon/src/mcp/server.ts)决定可调用范围。

## Built-in transport boundary

`apps/disco-daemon/src/mcp/server.ts` exposes one stateless Streamable HTTP
endpoint using the stable TypeScript MCP SDK v2. Each `POST /mcp` authenticates
and reconstructs tenant, user, and optional Disco Session context, creates a
fresh request-local SDK server/transport, and closes it when that exchange
finishes. Shared immutable tool metadata is cached; authenticated context is
never cached. The endpoint issues no `Mcp-Session-Id`, retains no transport
Map/timer, and returns 405 for authenticated GET and DELETE requests
(authentication runs first).
User-configured external MCP servers are a separate capability passed to
executors and are not proxied by this endpoint.

One SDK handler serves both protocol eras from the same server factory:

- `2026-07-28` clients use the modern, handshake-free per-request metadata
  contract and may call `server/discover`. Ordinary results are bounded JSON.
- Initialization-era clients through `2025-11-25` use the SDK's stateless
  compatibility arm. `initialize`/`notifications/initialized` still work, but
  no transport Session is created. A request result may use one bounded,
  request-scoped SSE response to preserve the legacy wire contract.

The modern protocol's `server/discover` and cache hints improve protocol and
catalog discovery, but they do not define semantic search across a large tool
catalog. With `mcp_tool_search` enabled, Disco therefore still exposes only
`disco_search_tools`, `disco_get_tool_details`, and `disco_execute_tool` through
`tools/list`; domain tools live in a request-local Disco dispatcher behind that
facade. This preserves domain filtering and concise schemas without reaching
into SDK-private registration state.

## 常用操作

- `disco_sessions_list`、`disco_sessions_get` 和 `disco_sessions_get_current` 读取可见会话。返回前会过滤凭据及旧版工作区字段。
- `disco_sessions_spawn` 和 `disco_sessions_prompt` 处理派生会话与提问。`disco_models_list` 返回当前账号可见的 Codex 模型。传入 `modelConfig` 时可用模型 ID 或带有 `model`、`mode`、`effort` 的配置。
- `disco_session_relationships_list` 和 `disco_session_relationships_set_callback` 管理会话关系及回调。
- `disco_sessions_update`、`disco_sessions_archive`、`disco_sessions_unarchive` 和 `disco_sessions_stop` 通过会话服务执行。操作前校验会话归属。
