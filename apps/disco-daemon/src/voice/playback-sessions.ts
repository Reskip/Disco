import { randomBytes } from 'node:crypto';

export const VOICE_PLAYBACK_COOKIE = 'disco_voice_playback';
export const VOICE_PLAYBACK_TTL_MS = 15 * 60_000;
const MAX_PLAYBACK_SESSIONS = 2048;

interface PlaybackOwner {
  tenantId: string;
  userId: string;
}

interface PlaybackGrant extends PlaybackOwner {
  recordingId: string;
  authorization: string;
  expiresAt: number;
}

/** Process-local, recording-only capabilities; original auth is rechecked on every read. */
export class VoicePlaybackSessions {
  private readonly grants = new Map<string, PlaybackGrant>();

  constructor(private readonly now = Date.now) {}

  private prune(): void {
    const now = this.now();
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
    }
  }

  create(recordingId: string, authorization: string, owner: PlaybackOwner) {
    this.prune();
    // Renewing one recording replaces its previous capability for this bearer.
    for (const [token, grant] of this.grants) {
      if (grant.recordingId === recordingId && grant.authorization === authorization)
        this.grants.delete(token);
    }
    while (this.grants.size >= MAX_PLAYBACK_SESSIONS)
      this.grants.delete(this.grants.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + VOICE_PLAYBACK_TTL_MS;
    this.grants.set(token, { recordingId, authorization, ...owner, expiresAt });
    return { token, expiresAt };
  }

  resolve(recordingId: string, cookies: string | undefined): PlaybackGrant | undefined {
    this.prune();
    const values = (cookies ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${VOICE_PLAYBACK_COOKIE}=`))
      .map((part) => part.slice(VOICE_PLAYBACK_COOKIE.length + 1));
    if (values.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(values[0])) return undefined;
    const grant = this.grants.get(values[0]);
    return grant?.recordingId === recordingId ? grant : undefined;
  }

  clear(): void {
    this.grants.clear();
  }
}
