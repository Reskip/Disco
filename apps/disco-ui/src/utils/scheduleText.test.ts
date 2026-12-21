import { scheduleText } from '@disco/core/utils/cron';
import { describe, expect, it } from 'vitest';

describe('scheduleText', () => {
  it.each([
    ['*/10 * * * *', '每 10 分钟', 144],
    ['*/30 * * * *', '每 30 分钟', 48],
    ['*/40 * * * *', '每小时的第 0、40 分钟', 48],
    ['0 * * * *', '每小时', 24],
    ['* * * * *', '每分钟', 1440],
  ])('describes %s consistently on the schedule and the widget', (cron, label, count) => {
    expect(scheduleText(cron)).toBe(label);
    expect(scheduleText(cron, { dailyCount: true })).toBe(`${label}，每天 ${count} 次`);
  });
  it('keeps fixed times precise and does not guess invalid schedules', () => {
    expect(scheduleText('0  9 * * 1')).toBe('每周一 09:00');
    expect(scheduleText('5 22 * * *')).toBe('每天 22:05');
    expect(scheduleText('*/0 * * * *')).toBe('*/0 * * * *');
    expect(scheduleText('0 9 * * 1-5', { dailyCount: true })).not.toContain('每天');
  });
});
