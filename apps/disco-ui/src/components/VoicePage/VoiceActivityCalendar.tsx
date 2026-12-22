import { Button, Flex, Typography, theme } from 'antd';
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { voiceShanghaiDate } from './VoiceDailySummaryCard';
import { voiceApi } from './voiceApi';

const weekdayNames = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
const weekdayLabels = ['一', '二', '三', '四', '五', '六', '日'];
const shiftDay = (date: string, days: number) =>
  voiceShanghaiDate(new Date(new Date(`${date}T12:00:00+08:00`).valueOf() + days * 86400000));

export function VoiceActivityCalendar({
  date,
  refreshKey,
  onChange,
}: {
  date: string;
  refreshKey: number;
  onChange: (date: string) => void;
}) {
  const { token } = theme.useToken();
  const today = voiceShanghaiDate();
  const weekday = (new Date(`${today}T12:00:00+08:00`).getUTCDay() + 6) % 7;
  const firstDay = shiftDay(today, -weekday - 77);
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [focusDate, setFocusDate] = useState(date);
  const buttons = useRef(new Map<string, HTMLElement>());
  const viewport = useRef<HTMLFieldSetElement>(null);
  const weeks = useMemo(
    () =>
      Array.from({ length: 12 }, (_, week) =>
        Array.from({ length: 7 }, (_, day) => shiftDay(firstDay, week * 7 + day))
      ),
    [firstDay]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: Corrections reload the per-day activity counts.
  useEffect(() => {
    let cancelled = false;
    let controller: AbortController;
    const load = async () => {
      controller?.abort();
      controller = new AbortController();
      const current = controller;
      try {
        const result = await voiceApi.activity(firstDay, today, current.signal);
        if (!cancelled && !current.signal.aborted) {
          setCounts(new Map(result.items.map((item) => [item.date, item.count])));
          setFailed(false);
        }
      } catch {
        if (!cancelled && !current.signal.aborted) setFailed(true);
      } finally {
        if (!cancelled && !current.signal.aborted) setLoading(false);
      }
    };
    setLoading(true);
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => {
      cancelled = true;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [firstDay, today, refreshKey]);

  const revealDate = useCallback(
    (day: string) => {
      const container = viewport.current;
      const button = buttons.current.get(day);
      if (!container || !button || container.clientWidth === 0) return;
      const bounds = container.getBoundingClientRect();
      const item = button.getBoundingClientRect();
      const left = bounds.left + container.clientLeft;
      const right = left + container.clientWidth;
      const padding = token.marginXXS;
      if (item.left < left + padding)
        container.scrollLeft = Math.max(0, container.scrollLeft + item.left - left - padding);
      else if (item.right > right - padding) container.scrollLeft += item.right - right + padding;
    },
    [token.marginXXS]
  );

  useLayoutEffect(() => {
    setFocusDate(date);
    let frame = 0;
    const schedule = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        revealDate(date);
      });
    };
    schedule();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    if (viewport.current) observer?.observe(viewport.current);
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [date, revealDate]);

  const colors = [
    token.colorFillTertiary,
    token.colorPrimaryBg,
    token.colorPrimaryBgHover,
    token.colorPrimaryBorder,
    token.colorPrimaryActive,
  ];
  const level = (count: number) =>
    count === 0 ? 0 : count < 3 ? 1 : count < 10 ? 2 : count < 30 ? 3 : 4;
  const moveFocus = (event: KeyboardEvent, day: string) => {
    const offset = (
      { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 } as Record<string, number>
    )[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = shiftDay(day, offset);
    if (next >= firstDay && next <= today) {
      setFocusDate(next);
      buttons.current.get(next)?.focus({ preventScroll: true });
      revealDate(next);
    }
  };
  const selected = new Date(`${date}T12:00:00+08:00`);
  const selectedLabel = `${Number(date.slice(0, 4))}年${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;

  return (
    <Flex vertical gap={token.marginSM} style={{ minWidth: 0 }}>
      <Typography.Text strong>
        {selectedLabel} · {weekdayNames[(selected.getUTCDay() + 6) % 7]}
      </Typography.Text>
      <fieldset
        ref={viewport}
        style={{
          overflowX: 'auto',
          minWidth: 0,
          maxWidth: '100%',
          margin: 0,
          border: 0,
          paddingInline: 0,
          paddingBlock: token.paddingXXS,
        }}
        aria-label="近12周谈话日期"
      >
        <div
          style={{
            width: '100%',
            minWidth: 24 + 12 * 32 + 12 * token.marginXXS,
            display: 'grid',
            gridTemplateColumns: '24px repeat(12, minmax(32px, 1fr))',
            gap: token.marginXXS,
          }}
        >
          <span />
          {weeks.map((week, index) => {
            const monthStart = week.find((day) => day <= today && day.slice(8) === '01');
            return (
              <Typography.Text
                key={`month:${week[0]}`}
                type="secondary"
                style={{ fontSize: token.fontSizeSM, whiteSpace: 'nowrap' }}
              >
                {monthStart
                  ? `${Number(monthStart.slice(5, 7))}月`
                  : index === 0
                    ? `${Number(week[0].slice(5, 7))}月`
                    : ''}
              </Typography.Text>
            );
          })}
          {weekdayLabels.map((label, row) => (
            <Flex key={`row:${label}`} style={{ display: 'contents' }}>
              <Typography.Text
                type="secondary"
                style={{ alignSelf: 'center', fontSize: token.fontSizeSM }}
              >
                {label}
              </Typography.Text>
              {weeks.map((week) => {
                const day = week[row];
                if (day > today) return <span key={day} />;
                const count = counts.get(day) ?? 0;
                const intensity = level(count);
                return (
                  <Button
                    key={day}
                    ref={(button) => {
                      if (button) buttons.current.set(day, button);
                      else buttons.current.delete(day);
                    }}
                    aria-label={`${day} ${weekdayNames[row]} ${loading ? '谈话量加载中' : failed ? '谈话量未读取' : `${count}句谈话`}`}
                    aria-pressed={day === date}
                    aria-current={day === today ? 'date' : undefined}
                    tabIndex={day === focusDate ? 0 : -1}
                    onFocus={() => setFocusDate(day)}
                    onKeyDown={(event) => moveFocus(event, day)}
                    onClick={() => onChange(day)}
                    style={{
                      width: '100%',
                      height: 32,
                      padding: 0,
                      fontSize: token.fontSizeSM,
                      borderRadius: token.borderRadiusSM,
                      background: colors[intensity],
                      color: intensity === 4 ? token.colorTextLightSolid : token.colorText,
                      border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
                      outline:
                        day === date ? `2px ${token.lineType} ${token.colorText}` : undefined,
                    }}
                  >
                    {Number(day.slice(8))}
                  </Button>
                );
              })}
            </Flex>
          ))}
        </div>
      </fieldset>
    </Flex>
  );
}
