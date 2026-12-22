import type { Agent } from '@disco-live/client';
import { fireEvent, render as renderView, screen, waitFor } from '@testing-library/react';
import { App as AntApp, ConfigProvider } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { MemoryPanel } from './MemoryPanel';
import { WorkspaceAgentEditModal } from './WorkspaceAgentEditModal';

const render = (node: React.ReactNode) =>
  renderView(node, {
    wrapper: ({ children }) => (
      <ConfigProvider theme={{ zeroRuntime: true, token: { motion: false } }}>
        {children}
      </ConfigProvider>
    ),
  });

describe('WorkspaceAgentEditModal', () => {
  const agent = {
    agent_id: 'agent-1',
    created_by: 'user-1',
    display_name: '测试智能体',
    description: '',
    emoji: '🤖',
    avatar_url: null,
    workspace_path: 'C:\\Disco\\users\\user-1\\agents\\agent-1',
    state: 'ready',
    error_message: null,
    archived: false,
    created_at: '2026-08-23T09:00:00.000Z',
    updated_at: '2026-08-23T09:00:00.000Z',
  } as Agent;

  it('searches readable memory, keeps technical headers out and submits only the inspected version', async () => {
    const entry = {
      id: 'm',
      agent_id: agent.agent_id,
      kind: 'memory' as const,
      name: '通知',
      description: '',
      relative_path: 'memory/a.md',
      content: '---\nprovenance: []\n---\n# 通知\n\n完成后汇报',
      enabled: true,
      editable: true,
      removable: true,
      updated_at: agent.updated_at,
      memory: {
        scope: '工作日',
        body: '# 通知\n来源：内部摘录。仅在工作日。\n完成后汇报',
        revision: 'rev',
      },
    };
    const patch = vi.fn().mockResolvedValue(true);
    // jsdom cannot compute Ant's CSS variable border shorthand on the switch.
    render(
      <ConfigProvider theme={{ zeroRuntime: true }}>
        <AntApp>
          <MemoryPanel
            entries={[
              entry,
              {
                ...entry,
                id: 'r',
                name: '手册',
                enabled: false,
                memory: { ...entry.memory, body: '另一段文字' },
              },
            ]}
            loading={false}
            busyId={null}
            onRefresh={vi.fn()}
            onPatch={patch}
            onDelete={vi.fn()}
          />
        </AntApp>
      </ConfigProvider>
    );
    expect(screen.getByText('已停用')).toBeVisible();
    expect(screen.getByText('常用记忆')).toBeVisible();
    expect(screen.queryByText(/按需资料|历史记录|早期用户偏好/)).toBeNull();
    fireEvent.click(screen.getByText('手册'));
    expect(screen.getByRole('switch', { name: '启用记忆' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: '启用记忆' }));
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }), {
      enabled: true,
      revision: 'rev',
    });
    fireEvent.change(screen.getByLabelText('搜索记忆'), { target: { value: '汇报' } });
    expect(screen.queryByText('手册')).toBeNull();
    expect(screen.queryByText(/provenance/)).toBeNull();
    expect(screen.queryByText(/来源记录|完成后告诉我|内部摘录|展开完整内容/)).toBeNull();
    expect(screen.getByText(/仅在工作日/)).toBeVisible();
    fireEvent.click(screen.getByLabelText('编辑通知'));
    expect(screen.queryByLabelText('记忆用途')).toBeNull();
    expect(screen.getByLabelText('记忆正文')).toHaveValue(entry.memory.body);
    fireEvent.change(screen.getByLabelText('记忆正文'), { target: { value: '汇报一次' } });
    fireEvent.click(screen.getByRole('button', { name: /保\s*存/u }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        entry,
        expect.objectContaining({ revision: 'rev', content: '汇报一次', scope: '工作日' })
      )
    );
  });
  it('closes from the modal close button', async () => {
    const onClose = vi.fn();
    const onDeleteAgent = vi.fn();
    const find = vi.fn().mockResolvedValue([]);
    const client = {
      service: vi.fn(() => ({ find })),
    } as any;
    render(
      <WorkspaceAgentEditModal
        open
        client={client}
        agent={agent}
        onDeleteAgent={onDeleteAgent}
        onClose={onClose}
      />
    );

    await waitFor(() => expect(find).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('requires typed confirmation and a final confirmation before deleting', async () => {
    const onClose = vi.fn();
    const onDeleteAgent = vi.fn().mockResolvedValue(undefined);
    const find = vi.fn().mockResolvedValue([]);
    const client = {
      service: vi.fn(() => ({ find })),
    } as any;
    render(
      <WorkspaceAgentEditModal
        open
        client={client}
        agent={agent}
        onDeleteAgent={onDeleteAgent}
        onClose={onClose}
      />
    );

    fireEvent.click(screen.getByRole('tab', { name: '删除智能体' }));
    expect(screen.getByRole('heading', { name: '永久删除「测试智能体」' })).toBeInTheDocument();
    const deleteButton = screen.getByRole('button', { name: /删除智能体/ });
    fireEvent.change(screen.getByLabelText('请输入以下文字确认删除'), {
      target: { value: '删除智能体 其他智能体' },
    });
    expect(deleteButton).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText('删除智能体 测试智能体'), {
      target: { value: '删除智能体 测试智能体' },
    });
    expect(deleteButton).toBeEnabled();
    fireEvent.click(deleteButton);
    expect(onDeleteAgent).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: '永久删除' }));
    await waitFor(() =>
      expect(onDeleteAgent).toHaveBeenCalledWith('agent-1', '删除智能体 测试智能体')
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('locks basic and capability fields until the user explicitly starts editing', async () => {
    const profileEntry = {
      id: 'profile-1',
      agent_id: 'agent-1',
      kind: 'profile',
      name: '身份',
      relative_path: '.disco/IDENTITY.md',
      content: '# 身份\n\n- 名称：测试智能体',
      profile: {
        body: '负责跨团队协作',
        summary: '测试智能体',
        field: 'identity',
        revision: 'v1',
      },
      description: '智能体身份',
      enabled: true,
      removable: false,
    };
    const find = vi.fn().mockResolvedValue([profileEntry]);
    const patch = vi.fn().mockResolvedValue(profileEntry);
    const client = {
      service: vi.fn((name: string) => {
        if (name === 'agent-capabilities') return { find, patch };
        if (name === 'agents') return { patch: vi.fn() };
        return { find };
      }),
    } as any;
    const editor = () => (
      <AntApp>
        <LocaleProvider>
          <WorkspaceAgentEditModal
            open
            client={client}
            agent={{ ...agent }}
            onDeleteAgent={vi.fn()}
            onClose={vi.fn()}
          />
        </LocaleProvider>
      </AntApp>
    );

    const { rerender } = render(editor());
    expect(await screen.findByText('智能体名称')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '编辑基础资料' }));
    expect(screen.getByLabelText('智能体名称')).toBeEnabled();
    fireEvent.change(screen.getByLabelText('职责摘要'), { target: { value: '临时修改' } });
    rerender(editor());
    expect(screen.getByLabelText('职责摘要')).toHaveValue('临时修改');
    fireEvent.click(screen.getByLabelText('取消编辑基础资料'));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('临时修改')).toBeNull();
    fireEvent.click(screen.getByLabelText('编辑基础资料'));
    fireEvent.change(screen.getByLabelText('职责摘要'), { target: { value: '长期分工' } });
    fireEvent.click(screen.getByRole('button', { name: '保存基础资料' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(screen.getByText('长期分工', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: '核心设定' }));
    rerender(editor());
    expect(await screen.findByLabelText('编辑身份')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByLabelText('编辑身份'));
    expect(screen.getByText('测试智能体', { selector: 'p' })).toBeVisible();
    expect(screen.getByLabelText('身份内容')).toHaveValue('负责跨团队协作');
    fireEvent.click(screen.getByLabelText('取消编辑身份'));
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows current role and memory with no review footer or lock', async () => {
    const common = {
      agent_id: agent.agent_id,
      enabled: true,
      updated_at: agent.updated_at,
      description: '',
      content: '',
    };
    const find = vi.fn().mockResolvedValue([
      {
        ...common,
        kind: 'profile',
        id: 'i',
        relative_path: '.disco/IDENTITY.md',
        name: '身份',
        profile: { field: 'identity', body: '', summary: '校对助手', revision: 'i1' },
      },
      {
        ...common,
        kind: 'profile',
        id: 'r',
        relative_path: '.disco/RESPONSIBILITIES.md',
        name: '长期职责',
        profile: {
          field: 'responsibilities',
          body: '',
          summary: '负责文字校对',
          revision: 'p1',
        },
      },
      {
        ...common,
        kind: 'memory',
        id: 'm',
        relative_path: 'a.md',
        name: '校对',
        memory: {
          body: '校对标点，默认全角。',
          scope: '',
          undo: { id: 'recent', at: agent.updated_at },
          revision: 'v1',
        },
      },
    ]);
    const patch = vi.fn();
    const client = { service: () => ({ find, patch }) } as any;
    render(
      <AntApp>
        <LocaleProvider>
          <WorkspaceAgentEditModal
            open
            client={client}
            agent={agent}
            onDeleteAgent={vi.fn()}
            onClose={vi.fn()}
          />
        </LocaleProvider>
      </AntApp>
    );
    fireEvent.click(await screen.findByRole('tab', { name: '核心设定' }));
    fireEvent.click(await screen.findByRole('button', { name: /^身份/u }));
    expect(await screen.findByLabelText('编辑身份')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /长期职责/u }));
    expect(await screen.findByText('负责文字校对', { selector: 'p' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '长期职责', level: 4 })).toBeVisible();
    expect(screen.getByRole('heading', { name: '职责摘要', level: 5 })).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '长期记忆' }));
    expect(await screen.findByText('常用记忆')).toBeVisible();
    expect(screen.getByLabelText('撤销上次修改')).toBeVisible();
    expect(screen.queryByText(/新任务会参考|参与后续任务|待确认|锁定/)).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });

  it('shows only the selected Agent skill and supports disable plus confirmed uninstall', async () => {
    const skillEntry = {
      id: 'capability-skill-1',
      agent_id: 'agent-1',
      kind: 'skill',
      name: 'agent-private-helper',
      relative_path: 'skills/agent-private-helper/SKILL.md',
      content:
        '---\nname: agent-private-helper\ndescription: Agent private helper\n---\n\n# Helper\n',
      description: 'Agent private helper',
      enabled: true,
      editable: true,
      removable: true,
      updated_at: '2026-08-27T00:00:00.000Z',
      lifecycle: {
        id: 'skill-agent-1',
        name: 'Agent Private Helper',
        slug: 'agent-private-helper',
        description: 'Agent private helper',
        scope: 'agent',
        owner_user_id: 'user-1',
        agent_id: 'agent-1',
        source: 'agent-installed',
        source_session_id: 'session-1',
        relative_path: 'skills/agent-private-helper/SKILL.md',
        status: 'enabled',
        version: 1,
        fingerprint: 'a'.repeat(64),
        installed_at: '2026-08-27T00:00:00.000Z',
        updated_at: '2026-08-27T00:00:00.000Z',
        uninstalled_at: null,
      },
    };
    const find = vi.fn().mockResolvedValue([skillEntry]);
    const patch = vi.fn(async (_id: string, data: { enabled?: boolean; action?: string }) => ({
      ...skillEntry,
      enabled: data.action === 'uninstall' ? false : (data.enabled ?? skillEntry.enabled),
      lifecycle: {
        ...skillEntry.lifecycle,
        status:
          data.action === 'uninstall'
            ? 'uninstalled'
            : data.enabled === false
              ? 'disabled'
              : 'enabled',
      },
    }));
    const client = {
      service: vi.fn((name: string) => {
        if (name === 'agent-capabilities') return { find, patch };
        if (name === 'agents') return { patch: vi.fn() };
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as any;

    render(
      <AntApp>
        <LocaleProvider>
          <WorkspaceAgentEditModal
            open
            client={client}
            agent={agent}
            onDeleteAgent={vi.fn()}
            onClose={vi.fn()}
          />
        </LocaleProvider>
      </AntApp>
    );

    fireEvent.click(screen.getByRole('tab', { name: '技能' }));
    expect(await screen.findByText('智能体技能')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Helper' })).toBeInTheDocument();
    expect(screen.queryByText('agent-private-helper')).toBeNull();
    expect(find).toHaveBeenCalledWith({ query: { agent_id: 'agent-1' } });

    expect(screen.getByText('启用')).toBeVisible();
    fireEvent.click(screen.getByRole('switch', { name: '启用Helper' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        'capability-skill-1',
        { enabled: false },
        { query: { agent_id: 'agent-1' } }
      )
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑Helper' }));
    fireEvent.click(screen.getByRole('button', { name: /卸载/ }));
    fireEvent.click(await screen.findByRole('button', { name: '继续卸载' }));
    const permanentUninstall = await screen.findByRole('button', { name: '永久卸载' });
    expect(permanentUninstall).toBeDisabled();
    fireEvent.change(screen.getByLabelText('输入智能体技能名称以确认卸载'), {
      target: { value: 'Agent Private Helper' },
    });
    expect(permanentUninstall).toBeEnabled();
    fireEvent.click(permanentUninstall);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        'capability-skill-1',
        { action: 'uninstall', confirmation: 'Agent Private Helper' },
        { query: { agent_id: 'agent-1' } }
      )
    );
  });
});
