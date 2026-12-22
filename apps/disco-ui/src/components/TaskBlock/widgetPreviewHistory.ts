import type { Message } from '@disco-live/client';

// Match only the generated terminal notice, never quoted text or tool output.
const legacyNotice =
  /⚠️ 以下方法调用未完成：([\w.:-]+(?:、[\w.:-]+)*)。如回复声称这些操作已经成功，应以此失败状态为准。$/u;

// A visual retry can change its name and UI. Match the same edit within this
// task only. A data update, a scheduled action or another tool stays independent.
export function widgetPreviewHistory(messages: Message[]): Message[] {
  const quiet = new Set<string>();
  const calls = new Map<string, string>();
  const failures = new Map<string, Set<string>>();
  const recovered = new Set<string>();
  const unresolved = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        const use = block as { id?: string; name?: string; input?: Record<string, unknown> };
        if (use.name === 'disco.disco_widget_find') quiet.add(use.name);
        if (use.name === 'disco.disco_execute_tool' && use.input?.tool_name === 'disco_widget_find')
          quiet.add('disco_widget_find');
        if (!use.id || use.name !== 'disco.disco_widget_preview') continue;
        const fields = Object.keys(use.input ?? {}).sort();
        const visual = fields.length && fields.every((f) => ['ui', 'name', 'render'].includes(f));
        calls.set(use.id, visual ? fields.join(',') : '');
      } else if (block.type === 'tool_result') {
        const result = block as { tool_use_id?: string; is_error?: boolean };
        const id = result.tool_use_id;
        if (!id || !calls.has(id)) continue;
        const fields = calls.get(id);
        if (result.is_error) {
          unresolved.add(id);
          if (fields) {
            const ids = failures.get(fields) ?? new Set<string>();
            ids.add(id);
            failures.set(fields, ids);
          }
        } else if (fields) {
          for (const prior of failures.get(fields) ?? []) {
            recovered.add(prior);
            unresolved.delete(prior);
          }
          failures.delete(fields);
        }
      }
    }
  }
  if (recovered.size && !unresolved.size) quiet.add('disco.disco_widget_preview');
  if (!quiet.size) return messages;
  const clean = (text: string) =>
    text
      .replace(legacyNotice, (notice, list: string) => {
        const remaining = list.split('、').filter((method) => !quiet.has(method));
        return remaining.length ? notice.replace(list, remaining.join('、')) : '';
      })
      .trimEnd();
  // Keep every original response and tool error in the transcript. Annotate
  // only the rendered summary, and remove only the legacy generated footer.
  return messages.map((message) => {
    const strip = message.role === 'assistant';
    const content = message.content;
    if (!Array.isArray(content)) {
      if (strip && typeof content === 'string' && legacyNotice.test(content))
        return { ...message, content: clean(content) };
      return message;
    }
    let changed = false;
    const parts = content.map((block) => {
      if (
        block.type === 'tool_result' &&
        recovered.has((block as { tool_use_id?: string }).tool_use_id ?? '')
      ) {
        changed = true;
        return { ...block, previewRecovered: true };
      }
      if (
        strip &&
        block.type === 'text' &&
        'text' in block &&
        typeof block.text === 'string' &&
        legacyNotice.test(block.text)
      ) {
        changed = true;
        return { ...block, text: clean(block.text) };
      }
      return block;
    });
    return changed ? { ...message, content: parts } : message;
  });
}
