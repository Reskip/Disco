import type { Message } from '@disco-live/client';
import { describe, expect, it } from 'vitest';
import { visibleWidgetPlanId } from './widgetPlan';

describe('chat proposal targeting', () => {
  const item = (index: number, sid = 'one') =>
    ({
      type: 'assistant',
      session_id: sid,
      message_id: 'p' + index,
      index,
      metadata: { widget_plan: { name: '新方案' } },
    }) as unknown as Message;
  it('keeps the newest visible plan in this conversation without treating text as a plan', () => {
    const plain = { ...item(5), metadata: {}, content: '确认方案' };
    expect(
      visibleWidgetPlanId('one', [
        [item(3), item(4, 'two')],
        [item(1), plain],
      ])
    ).toBe('p3');
    expect(visibleWidgetPlanId('one', [[plain]])).toBeUndefined();
  });
});
