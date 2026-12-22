import type { User } from '@disco-live/client';
import { theme } from 'antd';
import { Tag } from '../Tag';
import { UserAvatar } from './UserAvatar';

export interface CreatedByTagProps {
  createdBy: string; // user_id
  currentUserId?: string; // logged-in user's ID
  userById: Map<string, User>; // all users for lookup
  prefix?: string; // e.g., "Created by" or "Prompted by"
}

/**
 * CreatedByTag - Shows user metadata tag when creator differs from current user
 *
 * Only renders if createdBy !== currentUserId (or if currentUserId is undefined)
 * Used in SessionCard, SessionDrawer, and task views to show multiplayer attribution
 */
export const CreatedByTag: React.FC<CreatedByTagProps> = ({
  createdBy,
  currentUserId,
  userById,
  prefix = 'Created by',
}) => {
  const { token } = theme.useToken();
  // Don't show tag if current user created it
  if (createdBy === currentUserId) {
    return null;
  }

  // Look up the user
  const user = userById.get(createdBy);

  // If user not found or is anonymous, show minimal tag
  if (!user || createdBy === 'anonymous') {
    return (
      <Tag color="default" style={{ fontSize: token.fontSizeSM }}>
        {createdBy === 'anonymous' ? 'Anonymous' : 'Unknown User'}
      </Tag>
    );
  }

  return (
    <Tag color="blue" style={{ fontSize: token.fontSizeSM }}>
      <UserAvatar user={user} showName={true} size="small" />
    </Tag>
  );
};
