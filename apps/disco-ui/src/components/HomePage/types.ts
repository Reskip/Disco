import type { DiscoClient, User } from '@disco-live/client';
import type { WorkspaceTeammateCreateInput } from '../WorkspaceShell/WorkspaceTeammateCreateModal';

export interface HomePageProps {
  client: DiscoClient | null;
  connected?: boolean;
  guideAvailable?: boolean;
  currentUser?: User | null;
  creating?: boolean;
  mobileMinimal?: boolean;
  editingHome?: boolean;
  onEditHome?: (editing: boolean) => void;
  shelfHost?: HTMLElement | null;
  studio?: {
    sid: string;
    id: string;
    close?: () => void;
    nameDraft?: (value: string) => void;
    host: HTMLElement;
    status: string;
    authorize: (value?: { url: string; enter: (value: string) => boolean }) => void;
  };
  openStudio?: (id: string, name: string, fresh?: boolean) => Promise<void>;
  onPublished?: () => void;
  onSessionClick: (sessionId: string) => void;
  onNewSession: () => void;
  onCreateTeammate?: (input: WorkspaceTeammateCreateInput) => Promise<void>;
  onOpenKnowledge?: () => void;
}
