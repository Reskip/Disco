import { describe, expect, it } from 'vitest';
import {
  VOICE_PLAYBACK_COOKIE,
  VOICE_PLAYBACK_TTL_MS,
  VoicePlaybackSessions,
} from './playback-sessions.js';

const owner = { tenantId: 'tenant-a', userId: 'user-a' };
const cookie = (token: string) => `${VOICE_PLAYBACK_COOKIE}=${token}`;

describe('recording playback capabilities', () => {
  it('issues opaque, recording-bound credentials and replaces a renewal', () => {
    const sessions = new VoicePlaybackSessions(() => 1000);
    const first = sessions.create('rec-1', 'Bearer jwt-a', owner);
    expect(Buffer.from(first.token, 'base64url')).toHaveLength(32);
    expect(first.expiresAt).toBe(1000 + VOICE_PLAYBACK_TTL_MS);
    expect(sessions.resolve('rec-1', cookie(first.token))).toMatchObject({
      ...owner,
      authorization: 'Bearer jwt-a',
    });
    expect(sessions.resolve('rec-2', cookie(first.token))).toBeUndefined();
    const renewed = sessions.create('rec-1', 'Bearer jwt-a', owner);
    expect(renewed.token).not.toBe(first.token);
    expect(sessions.resolve('rec-1', cookie(first.token))).toBeUndefined();
    expect(
      sessions.resolve('rec-1', `${cookie(renewed.token)}; ${cookie(renewed.token)}`)
    ).toBeUndefined();
  });

  it('rejects forged and expired grants and removes them on use', () => {
    let now = 0;
    const sessions = new VoicePlaybackSessions(() => now);
    const grant = sessions.create('rec-1', 'Bearer jwt-a', owner);
    expect(sessions.resolve('rec-1', cookie('x'.repeat(43)))).toBeUndefined();
    now = VOICE_PLAYBACK_TTL_MS;
    expect(sessions.resolve('rec-1', cookie(grant.token))).toBeUndefined();
    now = 0;
    expect(sessions.resolve('rec-1', cookie(grant.token))).toBeUndefined();
  });

  it('bounds live grants and clears all capabilities when the runtime stops', () => {
    const sessions = new VoicePlaybackSessions(() => 1000);
    const first = sessions.create('rec-0', 'Bearer jwt-a', owner);
    let last = first;
    for (let index = 1; index <= 2048; index++)
      last = sessions.create(`rec-${index}`, 'Bearer jwt-a', owner);
    expect(sessions.resolve('rec-0', cookie(first.token))).toBeUndefined();
    expect(sessions.resolve('rec-2048', cookie(last.token))).toBeDefined();
    sessions.clear();
    expect(sessions.resolve('rec-2048', cookie(last.token))).toBeUndefined();
  });
});
