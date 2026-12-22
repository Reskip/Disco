import type { VoiceRecording } from '@disco/core/types';

export interface VoiceConversation {
  id: string;
  recordings: VoiceRecording[];
  startAt: string;
  endAt: string;
  durationSeconds: number;
  utteranceCount: number;
  cameraNames: string[];
}

/** Presentation groups keep every original recording and replay offset intact. */
export function groupVoiceConversations(
  recordings: readonly VoiceRecording[],
  maxGapSeconds = 60
): VoiceConversation[] {
  const gap = Number.isFinite(maxGapSeconds) && maxGapSeconds >= 0 ? maxGapSeconds : 60;
  const ordered = [...new Map(recordings.map((recording) => [recording.id, recording])).values()]
    .filter(
      (recording) =>
        recording.state !== 'not_speech' &&
        Number.isFinite(recording.utteranceCount) &&
        recording.utteranceCount > 0 &&
        Number.isFinite(recording.durationSeconds) &&
        recording.durationSeconds >= 0 &&
        Number.isFinite(Date.parse(recording.startedAt))
    )
    .map((recording) => {
      const start = Date.parse(recording.startedAt);
      const reportedEnd = recording.endedAt ? Date.parse(recording.endedAt) : Number.NaN;
      return {
        recording,
        start,
        end:
          Number.isFinite(reportedEnd) && reportedEnd >= start
            ? reportedEnd
            : start + recording.durationSeconds * 1000,
      };
    })
    .sort(
      (left, right) =>
        left.start - right.start || left.recording.id.localeCompare(right.recording.id)
    );
  const groups: VoiceConversation[] = [];
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const item of ordered) {
    let group = groups.at(-1);
    if (!group || item.start - lastEnd > gap * 1000) {
      group = {
        id: item.recording.id,
        recordings: [],
        startAt: new Date(item.start).toISOString(),
        endAt: new Date(item.end).toISOString(),
        durationSeconds: 0,
        utteranceCount: 0,
        cameraNames: [],
      };
      groups.push(group);
      lastEnd = item.end;
    }
    group.recordings.push(item.recording);
    group.durationSeconds += item.recording.durationSeconds;
    group.utteranceCount += item.recording.utteranceCount;
    if (!group.cameraNames.includes(item.recording.cameraName))
      group.cameraNames.push(item.recording.cameraName);
    lastEnd = Math.max(lastEnd, item.end);
    group.endAt = new Date(lastEnd).toISOString();
  }
  return groups.reverse();
}
