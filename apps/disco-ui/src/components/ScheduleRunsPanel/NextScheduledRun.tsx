import { ClockCircleOutlined } from '@ant-design/icons';
import { getNextRunTime, resolveScheduleTz, type Schedule } from '@disco-live/client';
import { Space, Typography, theme } from 'antd';

export function nextExecution(schedule: Schedule, now: number) {
  if (!schedule.enabled || schedule.agentic_tool_config.widget?.hidden) return null;
  const next = schedule.next_run_at;
  if (next && next > now && Number.isFinite(new Date(next).getTime())) return next;
  // The scheduler writes its next timestamp on the tick. Use its own calendar
  // calculation during the brief gap between the due time and that update.
  try {
    return getNextRunTime(
      schedule.cron_expression,
      new Date(now),
      resolveScheduleTz(schedule.timezone_mode, schedule.timezone)
    );
  } catch {
    return null;
  }
}

const localTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function NextScheduledRun({ schedule }: { schedule: Schedule }) {
  const { token } = theme.useToken();
  const next = nextExecution(schedule, Date.now());
  const status = schedule.agentic_tool_config.widget?.hidden
    ? '已移出主页，计划已暂停'
    : !schedule.enabled
      ? '已暂停'
      : '暂时无法预计';
  return (
    <Space wrap size={token.marginXS} style={{ marginBlock: token.marginSM }}>
      <ClockCircleOutlined style={{ color: token.colorPrimary }} />
      <Typography.Text type="secondary">预计下次运行</Typography.Text>
      <Typography.Text strong>
        {next ? (
          <time dateTime={new Date(next).toISOString()}>{localTime.format(next)}</time>
        ) : (
          status
        )}
      </Typography.Text>
    </Space>
  );
}
