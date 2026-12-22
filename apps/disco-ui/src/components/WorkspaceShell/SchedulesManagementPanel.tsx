import {
  DeleteOutlined,
  EditOutlined,
  HistoryOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { scheduleText } from '@disco/core/utils/cron';
import type { Agent, DiscoClient, MCPServer, Schedule, User } from '@disco-live/client';
import {
  Alert,
  Button,
  Empty,
  Modal,
  Popconfirm,
  Space,
  Spin,
  Switch,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ScheduleModal } from '../ScheduleModal';
import { ScheduleRunsPanel } from '../ScheduleRunsPanel';
import { NextScheduledRun, nextExecution } from '../ScheduleRunsPanel/NextScheduledRun';

const localTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function runTime(at?: number | null, fallback = '—') {
  if (!at || !Number.isFinite(new Date(at).getTime())) return fallback;
  const date = new Date(at);
  return (
    <time title={date.toLocaleString()} dateTime={date.toISOString()}>
      {localTime.format(date)}
    </time>
  );
}

function intervalLabel(interval: number) {
  if (interval % 3600000 === 0) return interval / 3600000 + ' 小时';
  if (interval % 60000 === 0) return interval / 60000 + ' 分钟';
  return interval / 1000 + ' 秒';
}

interface SystemSchedule {
  id: string;
  name: string;
  interval: number;
  next?: number;
  last?: number;
  state: 'idle' | 'running' | 'error';
}

interface SchedulesManagementPanelProps {
  client?: DiscoClient | null;
  currentUser?: User | null;
}

function rows<T>(result: T[] | { data: T[] }): T[] {
  return Array.isArray(result) ? result : result.data;
}

export const SchedulesManagementPanel: React.FC<SchedulesManagementPanelProps> = ({
  client,
  currentUser,
}) => {
  const { token } = theme.useToken();
  const [jobs, setJobs] = useState<SystemSchedule[] | null>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [mcpServers, setMcpServers] = useState<MCPServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [runsFor, setRunsFor] = useState<Schedule | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyId = runsFor?.schedule_id;
  const historyOwner = runsFor?.created_by;
  useEffect(() => {
    if (!historyId || !client || historyOwner !== currentUser?.user_id) return;
    let cancelled = false;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const row = await client.service('schedules').get(historyId);
        if (cancelled) return;
        if (row.schedule_id !== historyId || row.created_by !== historyOwner) {
          setRunsFor(null);
          return;
        }
        setRunsFor(row);
        setSchedules((current) =>
          current.map((item) => (item.schedule_id === historyId ? row : item))
        );
        setHistoryError(false);
        const now = Date.now();
        const next = nextExecution(row, now);
        if (!next) return;
        const running = row.agentic_tool_config.widget?.runs[0]?.state === 'running';
        const due = row.next_run_at && row.next_run_at <= now;
        // Refresh when a tick arrives, and while a widget is still updating.
        timer = window.setTimeout(
          refresh,
          Math.min(next - now + 1500, running || due ? 10000 : 3600000)
        );
      } catch {
        if (!cancelled) setHistoryError(true);
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    };
    setHistoryError(false);
    setHistoryLoading(true);
    void refresh();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [client, currentUser?.user_id, historyId, historyOwner]);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    setError(null);
    try {
      const [scheduleResult, agentResult, mcpResult, status] = await Promise.all([
        client.service('schedules').find({ query: { $sort: { created_at: -1 } } }),
        client.service('agents').find({ query: { archived: false } }),
        client.service('mcp-servers').find(),
        currentUser?.role === 'superadmin'
          ? client
              .service('schedules/system/status')
              .find()
              .catch(() => null)
          : [],
      ]);
      setSchedules(rows(scheduleResult).filter((s) => s.created_by === currentUser?.user_id));
      setAgents(rows(agentResult));
      setMcpServers(rows(mcpResult));
      setJobs(status as SystemSchedule[] | null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '计划任务加载失败');
    } finally {
      setLoading(false);
    }
  }, [client, currentUser?.user_id, currentUser?.role]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!client) return;
    const service = client.service('schedules');
    const onCreated = (schedule: Schedule) =>
      schedule.created_by === currentUser?.user_id &&
      setSchedules((current) => [
        schedule,
        ...current.filter((item) => item.schedule_id !== schedule.schedule_id),
      ]);
    const onPatched = (schedule: Schedule) =>
      schedule.created_by === currentUser?.user_id &&
      setSchedules((current) =>
        current.map((item) => (item.schedule_id === schedule.schedule_id ? schedule : item))
      );
    const onRemoved = (schedule: Schedule) => {
      setSchedules((current) =>
        current.filter((item) => item.schedule_id !== schedule.schedule_id)
      );
      setRunsFor((row) => (row?.schedule_id === schedule.schedule_id ? null : row));
    };
    service.on('created', onCreated);
    service.on('patched', onPatched);
    service.on('removed', onRemoved);
    return () => {
      service.off('created', onCreated);
      service.off('patched', onPatched);
      service.off('removed', onRemoved);
    };
  }, [client, currentUser?.user_id]);

  const agentById = useMemo(
    () => new Map(agents.map((agent) => [agent.agent_id, agent])),
    [agents]
  );

  const mcpServerById = useMemo(
    () => new Map(mcpServers.map((server) => [server.mcp_server_id, server])),
    [mcpServers]
  );

  const patchEnabled = async (schedule: Schedule, enabled: boolean) => {
    if (!client) return;
    setTogglingId(schedule.schedule_id);
    setError(null);
    try {
      const updated = await client.service('schedules').patch(schedule.schedule_id, { enabled });
      setSchedules((current) =>
        current.map((item) => (item.schedule_id === updated.schedule_id ? updated : item))
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '计划任务状态更新失败');
    } finally {
      setTogglingId(null);
    }
  };

  const runNow = async (schedule: Schedule) => {
    if (!client) return;
    setRunningId(schedule.schedule_id);
    setError(null);
    try {
      await client.service(`schedules/${schedule.schedule_id}/run-now`).create({});
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '计划任务启动失败');
    } finally {
      setRunningId(null);
    }
  };

  const remove = async (schedule: Schedule) => {
    if (!client) return;
    setError(null);
    try {
      await client.service('schedules').remove(schedule.schedule_id);
      setSchedules((current) =>
        current.filter((item) => item.schedule_id !== schedule.schedule_id)
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '计划任务删除失败');
    }
  };

  return (
    <div className="disco-schedules">
      <div className="disco-settings-panel-heading">
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>
            计划任务
          </Typography.Title>
        </div>
        <Space className="disco-schedule-toolbar">
          <Button icon={<ReloadOutlined />} onClick={() => void load()} disabled={loading}>
            刷新
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
          >
            新建
          </Button>
        </Space>
      </div>
      <section className="disco-settings-scroll-pane disco-schedule-scroll" aria-label="任务列表">
        {error && (
          <Alert
            type="error"
            showIcon
            closable
            title={error}
            style={{ margin: '14px 0' }}
            onClose={() => setError(null)}
          />
        )}
        {loading ? (
          <div style={{ display: 'grid', placeItems: 'center', minHeight: 260 }}>
            <Spin />
          </div>
        ) : schedules.length === 0 ? (
          <Empty description="还没有计划任务" style={{ marginTop: 72 }} />
        ) : (
          <ul className="disco-schedule-list" aria-label="个人任务">
            {schedules
              .filter((s) => s.created_by === currentUser?.user_id)
              .map((schedule) => {
                const origin = schedule.agentic_tool_config.widget;
                const agent = schedule.agent_id ? agentById.get(schedule.agent_id) : null;
                const background = schedule.agentic_tool_config.background === 'knowledge';
                const name = background ? '知识百科自动整理' : schedule.name;
                const next = background
                  ? schedule.next_run_at
                  : nextExecution(schedule, Date.now());
                const paused = !schedule.enabled || origin?.hidden;
                return (
                  <li key={schedule.schedule_id} className="disco-schedule-item">
                    <div className="disco-schedule-copy">
                      <div className="disco-schedule-title">
                        {origin ? (
                          <Tooltip
                            title={
                              origin.hidden
                                ? '已移出主页，计划已暂停'
                                : '由主页控件管理，无法在此更改'
                            }
                            trigger={['hover', 'focus', 'click']}
                          >
                            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: native disabled controls cannot focus the explanatory tooltip. */}
                            <span className="disco-widget-schedule-lock" tabIndex={0}>
                              <Switch
                                size="small"
                                disabled
                                checked={!paused}
                                aria-label={`${name}，由主页控件管理`}
                              />
                              {/* The solid body puts the ink center at (7, 9.1). Center it on each round track end. */}
                              <svg aria-hidden="true" viewBox="-4 -1.9 22 22">
                                <path
                                  d="M3.5 7V5a3.5 3.5 0 0 1 7 0v2"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2.3"
                                />
                                <rect
                                  x="1"
                                  y="6"
                                  width="12"
                                  height="9.5"
                                  rx="2.5"
                                  fill="currentColor"
                                />
                              </svg>
                            </span>
                          </Tooltip>
                        ) : (
                          <Switch
                            size="small"
                            checked={schedule.enabled}
                            loading={togglingId === schedule.schedule_id}
                            aria-label={`${schedule.enabled ? '停用' : '启用'} ${name}`}
                            onChange={(enabled) => void patchEnabled(schedule, enabled)}
                          />
                        )}
                        <Typography.Text strong>{name}</Typography.Text>
                      </div>
                      <Typography.Text type="secondary">
                        {background ? (
                          '每小时检查新增和变更的会话'
                        ) : (
                          <>
                            {scheduleText(schedule.cron_expression)} ·{' '}
                            {origin
                              ? '主页控件「' +
                                (origin.widgetName ?? schedule.name.split(' · ')[0]) +
                                '」' +
                                (origin.hidden ? ' · 已移出' : '')
                              : agent
                                ? `${agent.emoji ? `${agent.emoji} ` : ''}${agent.display_name}`
                                : '独立会话'}
                          </>
                        )}
                      </Typography.Text>
                    </div>
                    <div className="disco-schedule-times">
                      <span>上次运行</span>
                      {runTime(schedule.last_run_at, '尚未运行')}
                      <span>下次运行</span>
                      {paused
                        ? '已停用'
                        : background && (!next || next <= Date.now())
                          ? '等待检查'
                          : runTime(next, '待计算')}
                    </div>
                    {!background && (
                      <div className="disco-schedule-actions">
                        {!origin && (
                          <Button
                            type="text"
                            title="立即运行"
                            aria-label={`立即运行 ${schedule.name}`}
                            icon={<PlayCircleOutlined />}
                            loading={runningId === schedule.schedule_id}
                            disabled={!schedule.enabled}
                            onClick={() => void runNow(schedule)}
                          />
                        )}
                        <Button
                          type="text"
                          aria-label={`查看运行记录 ${schedule.name}`}
                          icon={<HistoryOutlined />}
                          onClick={() => setRunsFor(schedule)}
                        >
                          运行记录
                        </Button>
                        {!origin && (
                          <>
                            {' '}
                            <Button
                              type="text"
                              aria-label={`编辑 ${schedule.name}`}
                              title="编辑"
                              icon={<EditOutlined />}
                              onClick={() => {
                                setEditing(schedule);
                                setModalOpen(true);
                              }}
                            />
                            <Popconfirm
                              title={`删除“${schedule.name}”？`}
                              description="已产生的会话会保留，但计划任务本身将永久删除。"
                              okText="删除"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              onConfirm={() => void remove(schedule)}
                            >
                              <Button
                                type="text"
                                danger
                                aria-label={`删除 ${schedule.name}`}
                                title="删除"
                                icon={<DeleteOutlined />}
                              />
                            </Popconfirm>
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
          </ul>
        )}
        {jobs === null && currentUser?.role === 'superadmin' && (
          <Typography.Paragraph type="secondary">
            暂时无法读取系统任务，可稍后刷新。
          </Typography.Paragraph>
        )}
        {!!jobs?.length && currentUser?.role === 'superadmin' && (
          <details style={{ marginTop: 24 }}>
            <summary style={{ cursor: 'pointer', color: token.colorTextSecondary }}>
              系统任务 · {jobs.length}
            </summary>
            <ul className="disco-schedule-list" aria-label="系统任务">
              {jobs.map((job) => (
                <li key={job.id} className="disco-system-job">
                  <div className="disco-schedule-copy">
                    <Typography.Text strong>{job.name}</Typography.Text>
                    <Typography.Text type="secondary">
                      每 {intervalLabel(job.interval)} ·{' '}
                      {job.state === 'running'
                        ? '执行中'
                        : job.state === 'error'
                          ? '等待重试'
                          : job.last
                            ? '等待下次执行'
                            : '等待首次执行'}
                    </Typography.Text>
                  </div>
                  <div className="disco-schedule-times">
                    <span>上次结束</span>
                    {runTime(job.last)}
                    <span>下次执行</span>
                    {runTime(job.next)}
                  </div>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <ScheduleModal
        open={modalOpen}
        onClose={() => {
          setModalOpen(false);
          setEditing(null);
        }}
        schedule={editing}
        agents={agents}
        mcpServerById={mcpServerById}
        client={client ?? null}
        executionOwner={currentUser}
        currentUser={currentUser}
        onSaved={(saved) =>
          setSchedules((current) => [
            saved,
            ...current.filter((item) => item.schedule_id !== saved.schedule_id),
          ])
        }
      />
      {runsFor &&
      runsFor.created_by === currentUser?.user_id &&
      runsFor.agentic_tool_config.widget ? (
        <Modal
          title={runsFor.name + ' · 运行记录'}
          open
          footer={null}
          onCancel={() => setRunsFor(null)}
        >
          <NextScheduledRun schedule={runsFor} />
          {historyLoading ? (
            <Spin />
          ) : historyError ? (
            <Alert type="warning" title="运行详情读取失败" />
          ) : !runsFor.agentic_tool_config.widget.runs.length ? (
            <Empty description="暂无运行记录" />
          ) : (
            runsFor.agentic_tool_config.widget.runs.slice(0, 10).map((run) => {
              const usage = run.usage;
              const state = {
                done: '已完成',
                running: '更新中',
                failed: '失败',
                skipped: '已跳过',
              }[run.state];
              const row = (
                <span>
                  {new Date(run.startedAt ?? run.at).toLocaleString()}　{state}
                  {run.durationMs !== undefined && ` · ${(run.durationMs / 1000).toFixed(1)} 秒`}
                </span>
              );
              return (
                <div
                  key={run.at}
                  style={{
                    borderTop: `1px solid ${token.colorBorderSecondary}`,
                    paddingBlock: 10,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {usage || run.output || run.summary ? (
                    <details>
                      <summary style={{ cursor: 'pointer' }}>{row}</summary>
                      {usage && (
                        <p>
                          {usage.model} · 输入 {usage.inputTokens.toLocaleString()} / 输出{' '}
                          {usage.outputTokens.toLocaleString()} Token
                        </p>
                      )}
                      {run.summary && <p>{run.summary}</p>}
                      {run.output && (
                        <div>
                          <strong>模型输出</strong>
                          <pre
                            style={{ whiteSpace: 'pre-wrap', fontSize: 'inherit', marginBottom: 0 }}
                          >
                            {run.output}
                          </pre>
                        </div>
                      )}
                    </details>
                  ) : (
                    row
                  )}
                  {run.message && <div>{run.message}</div>}
                </div>
              );
            })
          )}
        </Modal>
      ) : (
        <ScheduleRunsPanel
          open={Boolean(runsFor && runsFor.created_by === currentUser?.user_id)}
          schedule={runsFor?.created_by === currentUser?.user_id ? runsFor : null}
          client={client ?? null}
          onClose={() => setRunsFor(null)}
        />
      )}
    </div>
  );
};
