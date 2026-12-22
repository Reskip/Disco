import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { useAppNavigation } from './useAppNavigation';

const sessionId = '019e9999-0000-7000-8000-000000000001';
const path = '/s/019e99990000700080000000/';

function setup(initialEntry = '/') {
  return renderHook(
    () => ({ nav: useAppNavigation(), location: useLocation(), action: useNavigationType() }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
      ),
    }
  ).result;
}

describe('conversation navigation', () => {
  it('opens a just-created session before its realtime row arrives', () => {
    const result = setup();
    act(() => result.current.nav.goToSession(sessionId));
    expect(result.current.location.pathname).toBe(path);
    expect(result.current.action).toBe('PUSH');
  });

  it.each([path, path.slice(0, -1)])('preserves an existing deep link at %s', (entry) => {
    const result = setup(entry + '?from=wiki#message');
    const previous = result.current.location;
    act(() => result.current.nav.goToSession(sessionId));
    expect(result.current.location).toBe(previous);
  });

  it('can replace the session and return home without adding duplicate entries', () => {
    const result = setup();
    act(() => result.current.nav.goToSession(sessionId, { replace: true }));
    expect(result.current.action).toBe('REPLACE');
    act(() => result.current.nav.goHome({ replace: true }));
    expect(result.current.action).toBe('REPLACE');
    expect(result.current.location.pathname).toBe('/');
    const previous = result.current.location;
    act(() => result.current.nav.goHome());
    expect(result.current.location).toBe(previous);
  });
});
