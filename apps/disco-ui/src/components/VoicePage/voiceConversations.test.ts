import type { VoiceRecording } from '@disco/core/types';
import { describe, expect, it } from 'vitest';
import { groupVoiceConversations } from './voiceConversations';

function recording(
  id: string,
  seconds: number,
  duration = 3,
  extra: Partial<VoiceRecording> = {}
): VoiceRecording {
  const base = Date.parse('2026-10-30T06:35:00.000Z');
  return {
    id,
    cameraId: 'bedroom',
    cameraName: '卧室',
    startedAt: new Date(base + seconds * 1000).toISOString(),
    endedAt: new Date(base + (seconds + duration) * 1000).toISOString(),
    durationSeconds: duration,
    utteranceCount: 1,
    state: 'completed',
    taskId: null,
    error: null,
    createdAt: new Date(base + seconds * 1000).toISOString(),
    ...extra,
  };
}

describe('camera conversation presentation', () => {
  it('places the two same-minute fragments in one chronological conversation without altering originals', () => {
    const first = recording('first', 32.273, 4.95, { utteranceCount: 2 });
    const second = recording('second', 39.293, 3.99);
    const input = [second, first];
    const [group] = groupVoiceConversations(input);
    expect(group).toMatchObject({
      id: 'first',
      startAt: first.startedAt,
      endAt: second.endedAt,
      utteranceCount: 3,
      cameraNames: ['卧室'],
    });
    expect(group.durationSeconds).toBeCloseTo(8.94);
    expect(group.recordings).toEqual([first, second]);
    expect(input).toEqual([second, first]);
  });

  it('merges across cameras using the latest end of overlapping fragments', () => {
    const long = recording('long', 0, 120);
    const overlap = recording('overlap', 10, 1, { cameraId: 'livingroom', cameraName: '客厅' });
    const next = recording('next', 175, 2);
    const groups = groupVoiceConversations([next, overlap, long]);
    expect(groups).toHaveLength(1);
    expect(groups[0].recordings.map((row) => row.id)).toEqual(['long', 'overlap', 'next']);
    expect(groups[0].cameraNames).toEqual(['卧室', '客厅']);
    expect(groups[0].durationSeconds).toBe(123);
  });

  it('includes an exact sixty-second gap and returns separate groups newest first', () => {
    const groups = groupVoiceConversations([
      recording('third', 140, 1),
      recording('second', 70, 1),
      recording('first', 0, 10),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['third', 'first']);
    expect(groups[1].recordings.map((row) => row.id)).toEqual(['first', 'second']);
    expect(
      groupVoiceConversations([recording('first', 0, 10), recording('second', 70.001)])
    ).toHaveLength(2);
  });

  it('keeps the first original ID stable when a later fragment joins the group', () => {
    const first = recording('anchor', 0);
    expect(groupVoiceConversations([first])[0].id).toBe('anchor');
    expect(groupVoiceConversations([recording('later', 30), first])[0].id).toBe('anchor');
  });

  it('hides non-speech and untranscribed clips and uses only the latest duplicate projection', () => {
    const old = recording('duplicate', 0);
    expect(
      groupVoiceConversations([
        old,
        recording('empty', 5, 2, { utteranceCount: 0 }),
        recording('noise', 10, 2, { state: 'not_speech' }),
        { ...old, utteranceCount: 0 },
      ])
    ).toEqual([]);
  });

  it('falls back to file duration for missing end times and excludes invalid timestamps', () => {
    const valid = recording('valid', 0, 4, { endedAt: null });
    const groups = groupVoiceConversations([
      valid,
      recording('bad-time', 5, 4, { startedAt: 'invalid' }),
      recording('bad-duration', 10, 2, { durationSeconds: Number.NaN }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].endAt).toBe('2026-10-30T06:35:04.000Z');
  });
});
