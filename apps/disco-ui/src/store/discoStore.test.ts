import type { Session, TenantAgenticToolSettings } from '@disco-live/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_MAPS } from './discoMaps';
import { sessionMcpCreated, sessionMcpRemoved } from './discoRealtimeActions';
import { discoStore } from './discoStore';

// Reset the singleton before each test so cases don't bleed into each other.
beforeEach(() => {
  discoStore.getState().reset();
});

describe('discoStore scaffold', () => {
  it('applies duplicate MCP events once and keeps other session links intact', () => {
    const link = { session_id: 's1', mcp_server_id: 'm1' };
    sessionMcpCreated(link);
    sessionMcpCreated({ ...link, session_id: 's2' });
    const created = discoStore.getState();
    sessionMcpCreated(link);
    expect(discoStore.getState()).toBe(created);
    expect(created.sessionMcpServerIds.get('s1')).toEqual(['m1']);
    sessionMcpRemoved(link);
    const removed = discoStore.getState();
    sessionMcpRemoved(link);
    expect(discoStore.getState()).toBe(removed);
    expect(removed.sessionMcpServerIds.has('s1')).toBe(false);
    expect(removed.sessionMcpServerIds.get('s2')).toEqual(['m1']);
  });

  it('initializes with empty maps and the loading defaults', () => {
    const state = discoStore.getState();

    // Every data map starts empty (matching EMPTY_MAPS), and the meta fields
    // match useDiscoData's useState defaults.
    for (const key of Object.keys(EMPTY_MAPS) as (keyof typeof EMPTY_MAPS)[]) {
      expect(state[key]).toEqual(EMPTY_MAPS[key]);
    }
    expect(state.loading).toBe(true);
    expect(state.loadingStage).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.itemCounts).toEqual({});
  });

  it('reset() restores empty maps and initial meta after mutation', () => {
    const populated = new Map<string, Session>([['s1', { session_id: 's1' } as Session]]);
    discoStore.getState().setMap('sessionById', populated);
    discoStore.getState().setLoading(false);
    discoStore.getState().setError('boom');

    discoStore.getState().reset();

    const state = discoStore.getState();
    expect(state.sessionById.size).toBe(0);
    expect(state.loading).toBe(true);
    expect(state.loadingStage).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.itemCounts).toEqual({});
  });

  it('setLoading / setMap update their fields', () => {
    discoStore.getState().setLoading(false);
    expect(discoStore.getState().loading).toBe(false);

    const next = new Map<string, Session>([['s1', { session_id: 's1' } as Session]]);
    discoStore.getState().setMap('sessionById', next);
    expect(discoStore.getState().sessionById).toBe(next);

    // Functional-updater form mirrors setMapSlice's signature.
    discoStore.getState().setMap('sessionById', (prev) => {
      const copy = new Map(prev);
      copy.set('s2', { session_id: 's2' } as Session);
      return copy;
    });
    expect(discoStore.getState().sessionById.size).toBe(2);
  });

  it('no-op setMap (same reference) preserves the outer state reference', () => {
    const before = discoStore.getState();
    // Writing back the identical map reference must short-circuit (Object.is),
    // leaving the whole state object untouched so no subscriber is notified.
    discoStore.getState().setMap('sessionById', before.sessionById);
    expect(discoStore.getState()).toBe(before);

    // A genuine change DOES allocate a new state object.
    discoStore.getState().setMap('sessionById', new Map());
    expect(discoStore.getState()).not.toBe(before);
  });

  it('replaceMaps writes changed slices and skips unchanged ones', () => {
    const sessions = new Map<string, Session>([['s1', { session_id: 's1' } as Session]]);
    const before = discoStore.getState();

    // userById is written back as its current (unchanged) reference, so only
    // sessionById should actually change.
    discoStore.getState().replaceMaps({
      sessionById: sessions,
      userById: before.userById,
    });

    expect(discoStore.getState().sessionById).toBe(sessions);
    expect(discoStore.getState().userById).toBe(before.userById);

    // An all-no-op replaceMaps preserves the outer state reference.
    const stable = discoStore.getState();
    discoStore.getState().replaceMaps({ sessionById: sessions });
    expect(discoStore.getState()).toBe(stable);
  });
});

describe('workspace execution settings', () => {
  it('updates the Codex policy and clears it on a tenant switch', () => {
    const row = { tool: 'codex', enabled: true } as TenantAgenticToolSettings;
    discoStore.getState().setAgenticToolSettings([row]);
    discoStore.getState().upsertAgenticToolSetting({ ...row, enabled: false });
    expect(discoStore.getState().agenticToolSettingsByName.get('codex')?.enabled).toBe(false);
    discoStore.getState().markHydrated('mcpServersHydrated');
    discoStore.getState().resetMaps();
    expect(discoStore.getState().mcpServersHydrated).toBe(false);
    expect(discoStore.getState().agenticToolSettingsByName.size).toBe(0);
  });
});
