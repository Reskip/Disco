import type { Branch, Session } from '@disco-live/client';
import { fireEvent, render, screen } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppActionsProvider } from '../../contexts/AppActionsContext';
import { ConnectionProvider } from '../../contexts/ConnectionContext';
import { discoStore } from '../../store/discoStore';
import SessionPanel from './SessionPanel';

vi.mock('../AutocompleteTextarea', () => ({
  AutocompleteTextarea: () => <textarea aria-label="Prompt" />,
}));

vi.mock('../FileUpload', () => ({
  FileUpload: () => null,
  FileUploadButton: (props: { onClick?: () => void; disabled?: boolean }) => (
    <button type="button" disabled={props.disabled} onClick={props.onClick}>
      Upload Files
    </button>
  ),
}));

vi.mock('../ForkSpawnModal/ForkSpawnModal', () => ({
  ForkSpawnModal: () => null,
}));

vi.mock('../ToolIcon', () => ({
  ToolIcon: () => <span>Tool icon</span>,
}));

vi.mock('./SessionPanelContent', () => ({
  SessionPanelContent: () => <div>Session content</div>,
}));

const connected = {
  connected: true,
  connecting: false,
  outOfSync: false,
  capturedSha: null,
  currentSha: null,
};

const branch = {
  branch_id: 'branch-1',
  board_id: 'board-1',
  name: 'feature/same-name',
  path: '/tmp/feature-same-name',
  filesystem_status: 'ready',
  archived: false,
} as unknown as Branch;

beforeEach(() => {
  discoStore.getState().setAgenticToolSettings([]);
});

afterEach(() => {
  discoStore.getState().reset();
});

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    session_id: 'session-1',
    branch_id: 'branch-1',
    agentic_tool: 'codex',
    status: 'idle',
    archived: false,
    tasks: [],
    created_at: '2026-06-24T00:00:00.000Z',
    last_updated: '2026-06-24T00:00:00.000Z',
    ...overrides,
  } as unknown as Session;
}

function renderPanel(
  session: Session,
  actions: {
    onUpdateSession?: ReturnType<typeof vi.fn>;
  } = {}
) {
  render(
    <ConnectionProvider value={connected}>
      <AppActionsProvider
        value={{
          onUpdateSession: actions.onUpdateSession,
        }}
      >
        <AntApp>
          <SessionPanel client={null} session={session} branch={branch} open onClose={vi.fn()} />
        </AntApp>
      </AppActionsProvider>
    </ConnectionProvider>
  );
}

describe('SessionPanel inline title edit', () => {
  it('shows the localized untitled placeholder for a session with no title or description', () => {
    renderPanel(makeSession());
    expect(screen.getByText('未命名对话')).toBeInTheDocument();
  });

  it('click-to-edit saves a new title on Enter', () => {
    const onUpdateSession = vi.fn();
    renderPanel(makeSession(), { onUpdateSession });

    fireEvent.click(screen.getByText('未命名对话'));
    const input = screen.getByRole('textbox', { name: '编辑当前对话标题' });
    expect(input).toHaveAttribute('maxlength', '100');
    expect(input).toHaveClass('disco-session-title-input');
    fireEvent.change(input, { target: { value: 'My renamed session' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onUpdateSession).toHaveBeenCalledWith('session-1', { title: 'My renamed session' });
  });

  it('Escape cancels without saving', () => {
    const onUpdateSession = vi.fn();
    renderPanel(makeSession({ title: 'Original title' }), { onUpdateSession });

    fireEvent.click(screen.getByText('Original title'));
    const input = screen.getByDisplayValue('Original title');
    fireEvent.change(input, { target: { value: 'Discard me' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(onUpdateSession).not.toHaveBeenCalled();
    expect(screen.getByText('Original title')).toBeInTheDocument();
  });
});
