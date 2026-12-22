import type { Message, QuestionsParams } from '@disco-live/client';

// Snapshot the proposal before uploading attachments. Never apply an answer
// to a newer proposal received in a different tab or during the upload.
export function visibleWidgetPlanId(
  sid: string,
  groups?: Iterable<readonly Message[]>
): string | undefined {
  let latest: Message | undefined;
  for (const messages of groups ?? []) {
    for (const message of messages) {
      if (message.session_id !== sid || (latest && latest.index >= message.index)) continue;
      const legacy = message.metadata?.widget;
      if (
        (message.type === 'assistant' && message.metadata?.widget_plan) ||
        (message.type === 'widget_request' &&
          legacy?.widget_type === 'questions' &&
          (legacy.params as QuestionsParams)?.widgetPlan)
      )
        latest = message;
    }
  }
  if (latest?.metadata?.widget && latest.metadata.widget.status !== 'pending') return;
  return latest?.message_id;
}
