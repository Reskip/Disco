import type { User } from '@disco-live/client';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getUserInitials, UserIdentityAvatar } from './UserIdentityAvatar';

const makeUser = (overrides: Partial<User> = {}): User =>
  ({ user_id: 'u1', name: 'Ada Lovelace', username: 'ada', ...overrides }) as User;

describe('getUserInitials', () => {
  it('uses first and last name initials for multi-word names', () => {
    expect(getUserInitials({ name: 'Ada Lovelace', username: 'xyz' } as User)).toBe('AL');
  });

  it('falls back to the first two letters of a single name', () => {
    expect(getUserInitials({ name: 'Rusty', username: 'xyz' } as User)).toBe('RU');
  });

  it('derives initials from the username when there is no name', () => {
    expect(getUserInitials({ username: 'scout' } as User)).toBe('SC');
  });

  it('returns a placeholder when there is no identity', () => {
    expect(getUserInitials(null)).toBe('?');
  });
});

describe('UserIdentityAvatar fallback', () => {
  it('renders initials when there is no profile photo', () => {
    render(<UserIdentityAvatar user={makeUser()} />);
    expect(screen.getByText('AL')).toBeInTheDocument();
  });

  it('renders initials — never the emoji — for a human user who has one set', () => {
    render(<UserIdentityAvatar user={makeUser({ emoji: '🦊' })} />);
    expect(screen.getByText('AL')).toBeInTheDocument();
    expect(screen.queryByText('🦊')).not.toBeInTheDocument();
  });

  it('renders the profile photo when available', () => {
    render(
      <UserIdentityAvatar
        user={makeUser({ avatar_url: 'https://img/avatar.png', avatar_source: 'slack' })}
      />
    );
    expect(screen.getByRole('img')).toHaveAttribute('src', 'https://img/avatar.png');
  });

  it('renders users on a circle so they are never mistaken for boards', () => {
    const { container } = render(<UserIdentityAvatar user={makeUser()} />);
    expect(container.querySelector('.ant-avatar-circle')).toBeInTheDocument();
  });
});
