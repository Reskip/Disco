import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearViewOwner,
  dropView,
  dropViews,
  peekView,
  readView,
  setViewOwner,
  viewScope,
  writeView,
} from './viewCache';

afterEach(() => {
  clearViewOwner();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('authenticated view snapshots', () => {
  it('fails closed before sign-in, and distinguishes token renewal, sign-out and tenant switches', async () => {
    await writeView('chat:1', 'untrusted');
    setViewOwner('origin', 'tenant', 'owner');
    expect(peekView('chat:1')).toBeUndefined();
    const original = viewScope('owner');
    expect(original).toBeDefined();
    expect(viewScope('other')).toBeUndefined();
    await writeView('chat:1', 'private');
    setViewOwner('origin', 'tenant', 'owner');
    expect(viewScope()).toBe(original);
    expect(await readView('chat:1')).toBe('private');
    setViewOwner('origin', 'tenant2', 'owner');
    expect(viewScope()).not.toBe(original);
    expect(peekView('chat:1')).toBeUndefined();
    await writeView('chat:1', 'another');
    clearViewOwner();
    expect(await readView('chat:1')).toBeUndefined();
  });

  it('keeps invalidation selective even when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('storage disabled');
      },
    });
    setViewOwner('origin', 'tenant', 'owner');
    await writeView('wiki:search:A', { title: 'A' });
    await writeView('wiki:directory', [1]);
    await writeView('chat:19', 19);
    await dropViews('wiki:search:');
    await dropView('chat:19');
    expect(await readView('wiki:search:A')).toBeUndefined();
    expect(await readView('chat:19')).toBeUndefined();
    expect(await readView('wiki:directory')).toEqual([1]);
  });

  it('drops expired data and obsolete snapshots replaced by oversized data', async () => {
    vi.useFakeTimers();
    setViewOwner('origin', 'tenant', 'owner');
    await writeView('chat:1', 'before');
    await writeView('chat:1', 'x'.repeat(4 * 1024 * 1024));
    expect(peekView('chat:1')).toBeUndefined();
    await writeView('chat:1', 'after');
    vi.advanceTimersByTime(8 * 86400_000);
    expect(peekView('chat:1')).toBeUndefined();
  });
});
