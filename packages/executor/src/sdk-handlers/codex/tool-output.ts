// Both ordinary and block-form tool output may carry JSON. Parsing alone
// grants no authority: each caller must validate the declaration it expects.
export function parsedOutputValues(output: unknown): unknown[] {
  if (typeof output === 'string') {
    try {
      return [JSON.parse(output) as unknown];
    } catch {
      return [];
    }
  }
  if (!Array.isArray(output)) return [];
  const values: unknown[] = [];
  for (const block of output) {
    if (!block || typeof block !== 'object') continue;
    const text = (block as Record<string, unknown>).text;
    if (typeof text !== 'string') continue;
    try {
      values.push(JSON.parse(text) as unknown);
    } catch {
      // Dynamic-tool text is not an artifact declaration unless it is JSON.
    }
  }
  return values;
}
