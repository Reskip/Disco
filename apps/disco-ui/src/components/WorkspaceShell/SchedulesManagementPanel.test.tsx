import type { Agent, DiscoClient, Schedule, User } from '@disco-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { nextExecution } from '../ScheduleRunsPanel/NextScheduledRun';
import { SchedulesManagementPanel } from './SchedulesManagementPanel';

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    Button: ({
      children,
      icon,
      onClick,
      disabled,
      'aria-label': ariaLabel,
    }: {
      children?: React.ReactNode;
      icon?: React.ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      'aria-label'?: string;
    }) => (
      <button type="button" aria-label={ariaLabel} disabled={disabled} onClick={onClick}>
        {icon}
        {children}
      </button>
    ),
    Switch: ({
      disabled,
      checked,
      onChange,
      'aria-label': ariaLabel,
    }: {
      checked?: boolean;
      disabled?: boolean;
      onChange?: (checked: boolean) => void;
      'aria-label'?: string;
    }) => (
      <button
        type="button"
        role="switch"
        disabled={disabled}
        aria-checked={checked}
        aria-label={ariaLabel}
        onClick={() => onChange?.(!checked)}
      />
    ),
  };
});

vi.mock('../ScheduleModal', () => ({
  ScheduleModal: ({ open, agents }: { open: boolean; agents: Agent[] }) =>
    open ? (
      <div data-testid="schedule-modal">{agents.map((agent) => agent.display_name).join(',')}</div>
    ) : null,
}));

vi.mock('../ScheduleRunsPanel', () => ({
  ScheduleRunsPanel: () => null,
}));

const user = {
  user_id: '00000000-0000-7000-8000-000000000001',
  username: 'tester',
  name: 'Tester',
  role: 'member',
} as User;

const agent = {
  agent_id: '00000000-0000-7000-8000-000000000002',
  created_by: user.user_id,
  display_name: '研究员',
  description: null,
  emoji: '🔎',
  avatar_url: null,
  workspace_path: '/tmp/researcher',
  state: 'ready',
  error_message: null,
  archived: false,
  created_at: '2026-08-29T00:00:00.000Z',
  updated_at: '2026-08-29T00:00:00.000Z',
} as Agent;

function makeSchedule(overrides: Partial<Schedule>): Schedule {
  return {
    schedule_id: crypto.randomUUID(),
    agent_id: null,
    name: '独立日报',
    cron_expression: '0 9 * * *',
    timezone_mode: 'utc',
    prompt: '总结今天',
    agentic_tool_config: { agentic_tool: 'codex' },
    enabled: true,
    allow_concurrent_runs: false,
    retention: 5,
    created_by: user.user_id,
    created_at: '2026-08-29T00:00:00.000Z',
    updated_at: '2026-08-29T00:00:00.000Z',
    ...overrides,
  } as Schedule;
}

function makeClient(schedules: Schedule[]) {
  const scheduleFind = vi.fn(async () => ({ data: schedules }));
  const schedulePatch = vi.fn(async (id: string, patch: Partial<Schedule>) => ({
    ...schedules.find((schedule) => schedule.schedule_id === id)!,
    ...patch,
  }));
  const services = {
    schedules: {
      find: scheduleFind,
      get: vi.fn(async (id: string) => schedules.find((s) => s.schedule_id === id)),
      patch: schedulePatch,
      remove: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    },
    agents: { find: vi.fn(async () => ({ data: [agent] })) },
    'mcp-servers': { find: vi.fn(async () => ({ data: [] })) },
  };
  const client = {
    service: (name: keyof typeof services) => services[name],
  } as unknown as DiscoClient;
  return { client, services, scheduleFind, schedulePatch };
}

function renderPanel(client: DiscoClient) {
  return render(
    <ConfigProvider wave={{ disabled: true }}>
      <SchedulesManagementPanel client={client} currentUser={user} />
    </ConfigProvider>
  );
}

describe('SchedulesManagementPanel', () => {
  it.each([true, false])(
    'shows only history for owner widget schedules (removed=%s)',
    async (removed) => {
      const target = {
        id: 'w-a',
        action: 'sync',
        widgetName: '运动',
        hidden: removed,
        pausedByRemoval: removed,
        digest: 'x',
        runs: [
          {
            at: 1000,
            state: 'done' as const,
            usage: { model: 'model', inputTokens: 100, outputTokens: 15, costUsd: 0.1 },
            output: '输出示例',
            summary: '判断依据',
          },
        ],
      };
      const schedule = makeSchedule({
        name: '运动 · 同步',
        cron_expression: '*/10 * * * *',
        enabled: !removed,
        agentic_tool_config: { agentic_tool: 'codex', widget: target },
      });
      const { client } = makeClient([
        schedule,
        makeSchedule({ name: 'hidden', created_by: 'someone' as Schedule['created_by'] }),
      ]);
      renderPanel(client);
      await screen.findByText('运动 · 同步');
      expect(screen.queryByText('hidden')).toBeNull();
      expect(screen.getByText(/每 10 分钟.*主页控件「运动」/)).toBeInTheDocument();
      expect(screen.queryByRole('switch')).toBeNull();
      expect(screen.queryByRole('button', { name: /立即运行|编辑 |删除 / })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '查看运行记录 运动 · 同步' }));
      fireEvent.click(await screen.findByText(/已完成/));
      expect(screen.getByText('判断依据')).toBeInTheDocument();
      expect(screen.getByText('输出示例')).toBeInTheDocument();
      expect(screen.getByText(/100 .*15 Token/)).toBeInTheDocument();
      expect(screen.getByText('预计下次运行')).toBeInTheDocument();
      if (removed) {
        expect(screen.getByText('已移出主页，计划已暂停')).toBeInTheDocument();
        expect(document.querySelector('time')).toBeNull();
      } else {
        expect(document.querySelector('time')).toBeInTheDocument();
      }
    }
  );
  it('shows the fresh scheduled time even before the first run', async () => {
    const fresh = Date.now() + 1200000;
    const schedule = makeSchedule({
      name: '个人汇总',
      next_run_at: fresh + 3600000,
      agentic_tool_config: {
        agentic_tool: 'codex',
        widget: {
          id: 'w-1',
          action: 'sync',
          hidden: false,
          pausedByRemoval: false,
          digest: 'x',
          runs: [],
        },
      },
    });
    const { client, services } = makeClient([schedule]);
    services.schedules.get.mockResolvedValue({ ...schedule, next_run_at: fresh });
    renderPanel(client);
    fireEvent.click(await screen.findByRole('button', { name: '查看运行记录 个人汇总' }));
    expect(await screen.findByText('暂无运行记录')).toBeInTheDocument();
    expect(document.querySelector('time')).toHaveAttribute(
      'datetime',
      new Date(fresh).toISOString()
    );
    expect(screen.getByText('预计下次运行')).toBeInTheDocument();
  });

  it('uses the schedule timezone for missing or stale timestamps and no time for disabled jobs', () => {
    const now = Date.parse('2026-12-20T16:15:00Z');
    const schedule = makeSchedule({ timezone_mode: 'local', timezone: 'Asia/Shanghai' });
    const expected = Date.parse('2026-12-21T01:00:00Z');
    expect(nextExecution(schedule, now)).toBe(expected);
    expect(nextExecution({ ...schedule, next_run_at: now - 3600 }, now)).toBe(expected);
    expect(nextExecution({ ...schedule, next_run_at: expected, enabled: false }, now)).toBeNull();
    expect(nextExecution({ ...schedule, cron_expression: 'invalid' }, now)).toBeNull();
  });

  it('loads user-owned schedules without a Branch query and labels direct targets', async () => {
    const standalone = makeSchedule({ name: '独立日报', agent_id: null });
    const targeted = makeSchedule({ name: '研究任务', agent_id: agent.agent_id });
    const { client, scheduleFind } = makeClient([standalone, targeted]);

    renderPanel(client);

    expect(await screen.findByText('独立日报')).toBeInTheDocument();
    expect(screen.getByText('研究任务')).toBeInTheDocument();
    expect(screen.getAllByText(/独立会话/)).not.toHaveLength(0);
    expect(screen.getByText(/研究员/)).toBeInTheDocument();
    expect(scheduleFind).toHaveBeenCalledWith({ query: { $sort: { created_at: -1 } } });
    expect(scheduleFind.mock.calls[0][0].query).not.toHaveProperty('branch_id');
  });

  it('toggles through the user-owned Schedule service and opens creation with Agents', async () => {
    const schedule = makeSchedule({ name: '独立日报', enabled: true });
    const { client, schedulePatch } = makeClient([schedule]);

    renderPanel(client);
    await screen.findByText('独立日报');

    fireEvent.click(screen.getByRole('switch', { name: '停用 独立日报' }));
    await waitFor(() =>
      expect(schedulePatch).toHaveBeenCalledWith(schedule.schedule_id, { enabled: false })
    );

    fireEvent.click(screen.getByRole('button', { name: /新建/ }));
    expect(screen.getByTestId('schedule-modal')).toHaveTextContent('研究员');
  });
});
