interface JsonRpcToolCallResult {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface JsonRpcResponse {
  result?: JsonRpcToolCallResult;
  error?: { code?: number; message?: string; data?: unknown };
}

function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return Boolean(value && typeof value === 'object' && ('result' in value || 'error' in value));
}

/**
 * Disco's MCP endpoint supports both modern bounded JSON responses and the
 * request-scoped SSE response used by legacy/stateless clients. The executor
 * bridge deliberately avoids retaining an MCP client session, so
 * a direct tools/call may validly take either form.
 */
async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('text/event-stream')) {
    const payload = (await response.json()) as unknown;
    if (isJsonRpcResponse(payload)) return payload;
    throw new Error('Disco 服务返回了无效 JSON-RPC 结果');
  }

  const body = await response.text();
  for (const event of body.split(/\r?\n\r?\n/u)) {
    const data = event
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') continue;
    try {
      const payload = JSON.parse(data) as unknown;
      if (isJsonRpcResponse(payload)) return payload;
    } catch {
      // Ignore comments, keep-alives and unrelated events; a bounded MCP
      // response must still contain one valid JSON-RPC message below.
    }
  }
  throw new Error('Disco 服务未返回有效的 MCP 事件');
}

function payloadFromRpc(result: JsonRpcToolCallResult): unknown {
  if (result.structuredContent) return result.structuredContent;
  for (const block of result.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      return JSON.parse(block.text) as unknown;
    } catch {
      // Keep looking for the structured tool result.
    }
  }
  return undefined;
}

export async function callSessionTool(input: {
  daemonUrl: string;
  sessionToken: string;
  id: string;
  name: string;
  args: object;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const response = await (input.fetchImpl ?? fetch)(`${input.daemonUrl.replace(/\/$/u, '')}/mcp`, {
    method: 'POST',
    redirect: 'error',
    signal: input.signal,
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${input.sessionToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: input.id,
      method: 'tools/call',
      params: { name: input.name, arguments: input.args },
    }),
  });
  if (!response.ok) throw new Error(`Disco MCP HTTP ${response.status}`);
  const rpc = await readJsonRpcResponse(response);
  if (rpc.error || !rpc.result || rpc.result.isError)
    throw new Error(rpc.error?.message || 'Disco MCP 调用失败');
  return payloadFromRpc(rpc.result);
}
