import type { VoiceTopicSearchResult } from '@disco/core/types';

type TopicResult = VoiceTopicSearchResult['items'][number];

/** Legacy servers cite individual sentences; current servers already provide topic groups. */
export function voiceTopicResults(items: readonly TopicResult[]): TopicResult[] {
  const result: TopicResult[] = [];
  const legacy = new Map<
    string,
    { item: TopicResult; lastStart: number; summaries: Set<string> }
  >();
  for (const item of [...items].sort((a, b) => a.startAt.localeCompare(b.startAt))) {
    if (item.sourceIds !== undefined) {
      result.push(item);
      continue;
    }
    const start = Date.parse(item.startAt);
    const key = `${item.date}:${item.recordingId}`;
    const previous = legacy.get(key);
    if (
      previous &&
      Number.isFinite(start) &&
      start - previous.lastStart >= 0 &&
      start - previous.lastStart <= 60_000
    ) {
      previous.summaries.add(item.summary);
      previous.item.summary = [...previous.summaries].join(' ');
      previous.item.endAt = item.endAt ?? item.startAt;
      previous.lastStart = start;
    } else {
      const group = { ...item };
      legacy.set(key, { item: group, lastStart: start, summaries: new Set([item.summary]) });
      result.push(group);
    }
  }
  return result;
}
