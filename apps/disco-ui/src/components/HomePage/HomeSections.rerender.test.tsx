import type { Session, User } from '@disco-live/client';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_MAPS } from '../../store/discoMaps';
import { discoStore } from '../../store/discoStore';
import { getSessionDisplayTitle } from '../../utils/sessionTitle';
import { ExtraCard } from './HomeCards';
import type { HomePageProps } from './types';

vi.mock('../../utils/sessionTitle', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../utils/sessionTitle')>();
  return { ...mod, getSessionDisplayTitle: vi.fn(mod.getSessionDisplayTitle) };
});

const page: HomePageProps = {
  currentUser: { user_id: 'me' } as User,
  client: null,
  connected: true,
  onSessionClick: vi.fn(),
  onNewSession: vi.fn(),
};
const makeSession = (id: string, status: string, owner = 'me', archived = false) =>
  ({
    session_id: id,
    title: 'Session ' + id,
    created_by: owner,
    status,
    archived,
    last_updated: '2026-07-01T10:00:00Z',
  }) as Session;
const change = (...entries: Session[]) =>
  act(() => {
    discoStore.setState({ sessionById: new Map(entries.map((s) => [s.session_id, s])) });
  });
const rendersFor = (s: Session) =>
  vi.mocked(getSessionDisplayTitle).mock.calls.filter(([arg]) => arg === s).length;
beforeEach(() => {
  vi.clearAllMocks();
  discoStore.setState({ ...EMPTY_MAPS });
});

// The dashboard now exposes recent, running and pending sessions as independent
// cards. A streamed message in one row should never re-render the other rows.
describe.each([
  ['recent', 'completed'],
  ['running', 'running'],
  ['pending', 'awaiting_permission'],
])('%s session widget', (id, status) => {
  it('renders the updated session but leaves its siblings untouched', () => {
    const a = makeSession('a', status),
      b = makeSession('b', status);
    change(a, b);
    render(<ExtraCard id={id} page={page} />);
    const calls = rendersFor(b);
    expect(calls).toBeGreaterThan(0);
    const edited = { ...a, title: 'Changed title' };
    change(edited, b);
    expect(rendersFor(edited)).toBeGreaterThan(0);
    expect(rendersFor(b)).toBe(calls);
    fireEvent.click(screen.getByText('Changed title'));
    expect(page.onSessionClick).toHaveBeenCalledWith('a');
  });
  it('never renders other users or archived conversations even during account switches', () => {
    change(
      makeSession('a', status),
      makeSession('b', status, 'other'),
      makeSession('c', status, 'me', true)
    );
    const { rerender } = render(<ExtraCard id={id} page={page} />);
    expect(screen.getByText('Session a')).toBeInTheDocument();
    expect(screen.queryByText('Session b')).toBeNull();
    expect(screen.queryByText('Session c')).toBeNull();
    rerender(<ExtraCard id={id} page={{ ...page, currentUser: { user_id: 'other' } as User }} />);
    expect(screen.queryByText('Session a')).toBeNull();
    expect(screen.getByText('Session b')).toBeInTheDocument();
  });
});
