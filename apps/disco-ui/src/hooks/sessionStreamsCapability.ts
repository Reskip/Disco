import type { DiscoClient } from '@disco-live/client';

/** Session-streams capability marker: no session id, joins no room. */
interface SessionStreamsCapabilityAnnounce {
  capability: true;
}

/**
 * Called after authentication for full-access users, including idle tabs.
 * Password-change-only accounts cannot use session services. If the marker
 * fails, the server can still fall back to the session owner.
 */
export function announceSessionStreamsCapability(client: DiscoClient): void {
  void (
    client.service('session-streams') as {
      create: (data: SessionStreamsCapabilityAnnounce) => Promise<unknown>;
    }
  )
    .create({ capability: true })
    .catch(() => {});
}
