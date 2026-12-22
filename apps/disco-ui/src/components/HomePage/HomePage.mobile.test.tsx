import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { EMPTY_MAPS } from '../../store/discoMaps';
import { discoStore } from '../../store/discoStore';
import { HomePage } from './HomePage';

vi.mock('./HomeTokenUsageCard', () => ({
  HomeTokenUsageCard: ({
    renderWidgets,
  }: {
    renderWidgets: (content: object) => React.ReactNode;
  }) => <div data-testid="token-dashboard">{renderWidgets({})}</div>,
}));

describe('HomePage widget library on desktop and mobile', () => {
  beforeEach(() => discoStore.setState({ ...EMPTY_MAPS }));

  it('opens the editor from the desktop footer beside the hint', () => {
    const onEditHome = vi.fn();
    render(
      <MemoryRouter>
        <LocaleProvider>
          <HomePage
            connected
            client={null}
            onSessionClick={vi.fn()}
            onNewSession={vi.fn()}
            onEditHome={onEditHome}
          />
        </LocaleProvider>
      </MemoryRouter>
    );
    const button = screen.getByRole('button', { name: '编辑主页' });
    expect(button.parentElement).toHaveTextContent('从左侧随时打开智能体或最近对话。');
    fireEvent.click(button);
    expect(onEditHome).toHaveBeenCalledWith(true);
  });
  it('labels the desktop library action as creating a new widget', () => {
    const shelfHost = document.createElement('div');
    render(
      <MemoryRouter>
        <LocaleProvider>
          <HomePage
            client={null}
            connected
            editingHome
            shelfHost={shelfHost}
            onSessionClick={() => {}}
            onNewSession={vi.fn()}
            onEditHome={vi.fn()}
          />
        </LocaleProvider>
      </MemoryRouter>
    );
    expect(shelfHost.querySelector('button.home-add')).toHaveTextContent('创建新控件');
  });

  it('keeps the mobile widget library without a create widget action', async () => {
    render(
      <MemoryRouter>
        <LocaleProvider>
          <HomePage
            client={null}
            connected
            mobileMinimal
            editingHome
            onSessionClick={() => {}}
            onNewSession={vi.fn()}
            onEditHome={vi.fn()}
          />
        </LocaleProvider>
      </MemoryRouter>
    );
    // A cached layout is visible while the editable definitions are still loading.
    const handle = screen.getByLabelText('选择今日用量');
    const grip = screen.getByLabelText('调整今日用量大小');
    expect(handle).toBeDisabled();
    const remove = screen.getByLabelText('从主页移除今日用量');
    expect(remove).toBeDisabled();
    expect(remove.closest('.home-edit-layer')).toContainElement(handle);
    expect(remove.closest('.home-edit-layer')).toContainElement(grip);
    expect(screen.queryByLabelText('调整控件')).toBeNull();
    expect(grip).toBeDisabled();
    for (const target of [handle, grip]) {
      fireEvent.pointerDown(target, { pointerId: 1, button: 0, isPrimary: true });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 1, clientY: 72 });
      expect(document.querySelector('[data-slot]')).toBeNull();
      fireEvent.pointerUp(window, { pointerId: 1 });
    }
    fireEvent.click(screen.getByLabelText('控件管理'));
    expect(await screen.findByPlaceholderText('搜索控件')).toBeInTheDocument();
    expect(screen.queryByText('创建新控件')).not.toBeInTheDocument();
    expect(document.querySelector('.home-add')).toBeNull();
    expect(screen.getByLabelText('定位本周额度')).toBeInTheDocument();
  });

  it('keeps the home dashboard while hiding mobile-only management actions', () => {
    const onNewSession = vi.fn();
    render(
      <MemoryRouter basename="/ui" initialEntries={['/ui/']}>
        <LocaleProvider>
          <HomePage
            client={null}
            connected
            mobileMinimal
            onSessionClick={() => {}}
            onNewSession={onNewSession}
            onOpenKnowledge={vi.fn()}
            onCreateTeammate={vi.fn()}
          />
        </LocaleProvider>
      </MemoryRouter>
    );

    expect(screen.queryByText('新建智能体')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /知识库/u })).toBeVisible();
    expect(screen.queryByRole('button', { name: /语音档案/u })).not.toBeInTheDocument();
    expect(screen.getByTestId('token-dashboard')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /京ICP备2026058667号/ })).toHaveAttribute(
      'href',
      'https://beian.miit.gov.cn/'
    );
    fireEvent.click(screen.getByRole('button', { name: /新建独立对话/ }));
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });
});
