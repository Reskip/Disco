import type { User } from '@disco-live/client';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { EMPTY_MAPS } from '../../store/discoMaps';
import { discoStore } from '../../store/discoStore';
import { App } from './App';

const state = vi.hoisted(() => ({ mobile: false, knowledge: vi.fn(), voice: vi.fn() }));
vi.mock('../../hooks/useMediaQuery', async (original) => ({
  ...(await original<typeof import('../../hooks/useMediaQuery')>()),
  useMediaQuery: () => state.mobile,
}));
vi.mock('../HomePage/HomeTokenUsageCard', () => ({
  HomeTokenUsageCard: () => <div data-testid="token-dashboard">Token dashboard</div>,
}));
vi.mock('../HomePage/useDailyHomeGreeting', () => ({
  useDailyHomeGreeting: () => ['欢迎回来', '聊聊你的想法。'],
}));
vi.mock('../SessionPanel', () => ({ SessionPanel: () => null }));
vi.mock('../KnowledgePage/KnowledgePage', () => ({
  KnowledgePage: () => {
    state.knowledge();
    return <div data-testid="knowledge-page">知识内容</div>;
  },
}));
vi.mock('../VoicePage/VoicePage', () => ({
  VoicePage: () => {
    state.voice();
    return <div data-testid="voice-page">语音内容</div>;
  },
}));
vi.mock('../WorkspaceShell', () => ({
  WorkspaceSidebar: ({ onOpenSettings }: { onOpenSettings: () => void }) => (
    <button type="button" onClick={onOpenSettings}>
      打开设置
    </button>
  ),
  WorkspaceSettingsModal: ({
    open,
    onOpenKnowledge,
  }: {
    open: boolean;
    onOpenKnowledge?: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="测试设置">
        {onOpenKnowledge && (
          <button type="button" onClick={onOpenKnowledge}>
            打开知识库
          </button>
        )}
      </div>
    ) : null,
  WorkspaceSessionSearchModal: () => null,
  WorkspaceAgentEditModal: () => null,
}));

const USER = { user_id: 'mobile-disposable', name: '测试', username: 'mobile' } as User;
function LocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return (
    <output data-testid="location" data-navigation={navigationType}>
      {location.pathname + location.search}
    </output>
  );
}
function workspace(path = '/') {
  return (
    <MemoryRouter initialEntries={[path]}>
      <LocaleProvider>
        <AntApp>
          <App client={null} user={USER} connected />
          <LocationProbe />
        </AntApp>
      </LocaleProvider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  state.mobile = false;
  vi.clearAllMocks();
  discoStore.setState({ ...EMPTY_MAPS });
});
afterEach(cleanup);

describe('knowledge and desktop-only voice surfaces', () => {
  it('keeps the mobile home dashboard and conversation action with a wiki link but no mobile settings or voice action', () => {
    state.mobile = true;
    render(workspace());
    expect(screen.getByTestId('token-dashboard')).toBeVisible();
    expect(screen.getByRole('button', { name: /新建独立对话/u })).toBeVisible();
    expect(screen.getByRole('button', { name: /知识库/u })).toBeVisible();
    expect(screen.queryByRole('button', { name: /语音档案/u })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
    expect(within(screen.getByRole('dialog')).queryByText('打开知识库')).not.toBeInTheDocument();
    expect(state.knowledge).not.toHaveBeenCalled();
    expect(state.voice).not.toHaveBeenCalled();
  });
  it('opens the knowledge page from the mobile dashboard', () => {
    state.mobile = true;
    render(workspace());
    fireEvent.click(screen.getByRole('button', { name: /知识库/u }));
    expect(screen.getByTestId('knowledge-page')).toBeVisible();
    expect(screen.getByTestId('token-dashboard')).not.toBeVisible();
    expect(screen.queryByLabelText('打开导航栏')).not.toBeInTheDocument();
  });
  it('preserves the current article on mobile and when crossing the desktop breakpoint', () => {
    const path = '/knowledge?entry=saved-entry';
    state.mobile = true;
    const { rerender } = render(workspace(path));
    expect(screen.getByTestId('knowledge-page')).toBeVisible();
    state.mobile = false;
    rerender(workspace(path));
    expect(screen.getByTestId('location')).toHaveTextContent(path);
    expect(screen.getByTestId('knowledge-page')).toBeVisible();
  });
  it.each([
    '/voice?recording=saved-recording',
    '/VOICE/?recording=saved-recording',
    '/knowledge/old-link?entry=saved-entry',
  ])('replaces a mobile deep link %s with home before archive content mounts', async (path) => {
    state.mobile = true;
    render(workspace(path));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/));
    expect(screen.getByTestId('location')).toHaveAttribute('data-navigation', 'REPLACE');
    expect(screen.getByTestId('token-dashboard')).toBeVisible();
    expect(state.knowledge).not.toHaveBeenCalled();
    expect(state.voice).not.toHaveBeenCalled();
  });
  it.each([
    ['/knowledge?entry=saved-entry', 'knowledge-page'],
    ['/voice?recording=saved-recording', 'voice-page'],
  ])('preserves desktop deep links %s', (path, page) => {
    render(workspace(path));
    expect(screen.getByTestId(page)).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent(path);
  });
  it('hides the desktop voice button and keeps the home and settings knowledge entries', () => {
    render(workspace());
    expect(screen.getByRole('button', { name: /知识库/u })).toBeVisible();
    expect(screen.queryByRole('button', { name: /语音档案/u })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /新建独立对话/u })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByText('打开知识库'));
    expect(screen.getByTestId('knowledge-page')).toBeVisible();
  });
  it('returns an open desktop archive to home when the viewport becomes mobile', async () => {
    const { rerender } = render(workspace('/voice?recording=saved-recording'));
    expect(screen.getByTestId('voice-page')).toBeVisible();
    state.mobile = true;
    rerender(workspace('/voice?recording=saved-recording'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/));
    expect(screen.queryByTestId('voice-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('token-dashboard')).toBeVisible();
  });
});
