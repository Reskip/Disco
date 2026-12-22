/* biome-ignore-all lint/suspicious/noArrayIndexKey: positions in the chart and read-only value rows may have duplicate labels and carry no state. */
import { ClockCircleOutlined, PlusOutlined } from '@ant-design/icons';
import type { HomeWidget, HomeWidgetView } from '@disco/core/types';
import type { Schedule, Session } from '@disco-live/client';
import { Button, Empty, Typography, theme } from 'antd';
import { memo, useEffect, useState } from 'react';
import { useDiscoStore } from '../../store/discoStore';
import { selectSessionById } from '../../store/selectors';
import { getSessionDisplayTitle } from '../../utils/sessionTitle';
import {WidgetScene,type SceneFeedback} from './WidgetScene';
import { tileName } from './homeLayout';
import type { HomePageProps } from './types';

const SessionRow = memo(function SessionRow({
  session,
  onOpen,
}: {
  session: Session;
  onOpen: HomePageProps['onSessionClick'];
}) {
  return (
    <Button type="text" onClick={() => onOpen(session.session_id)}>
      <Typography.Text ellipsis>
        {getSessionDisplayTitle(session, { includeAgentFallback: false }) || '未命名对话'}
      </Typography.Text>
    </Button>
  );
});
export function ExtraCard({ id, page }: { id: string; page: HomePageProps }) {
  const { client, currentUser, connected, onSessionClick } = page;
  const owner = currentUser?.user_id;
  const sessions = useDiscoStore((state) => (id === 'next' ? undefined : selectSessionById(state)));
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!client || !owner || !connected || id !== 'next') return;
    let live = true;
    const read = async () => {
      if (document.hidden) return;
      try {
        const result = await client
          .service('schedules')
          .find({ query: { enabled: true, $sort: { next_run_at: 1 } } });
        if (live) {
          setSchedules(
            (Array.isArray(result) ? result : result.data)
              .filter((s) => s.created_by === owner && s.enabled && s.next_run_at)
              .sort((a, b) => (a.next_run_at ?? 0) - (b.next_run_at ?? 0))
          );
          setFailed(false);
        }
      } catch {
        if (live) setFailed(true);
      }
    };
    void read();
    const t = setInterval(read, 60000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id, owner, connected, client]);
  const list = Array.from(sessions?.values() ?? [])
    .filter(
      (s) =>
        owner &&
        s.created_by === owner &&
        !s.archived &&
        (id === 'pending'
          ? s.status === 'awaiting_permission' || s.status === 'awaiting_input'
          : id === 'running'
            ? s.status === 'running' || s.status === 'stopping'
            : id === 'recent')
    )
    .sort(
      (a, b) =>
        Date.parse(b.last_updated || b.created_at) - Date.parse(a.last_updated || a.created_at)
    )
    .slice(0, 5);
  return (
    <section className="home-extra">
      <strong>{tileName(id, [])}</strong>
      {id === 'next'
        ? schedules
            .filter((s) => s.created_by === owner)
            .slice(0, 5)
            .map((s) => (
              <div key={s.schedule_id} className="home-pair">
                <Typography.Text ellipsis>{s.name}</Typography.Text>
                <span>
                  <ClockCircleOutlined />{' '}
                  {new Date(s.next_run_at ?? 0).toLocaleString('zh-CN', {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
            ))
        : list.map((s) => <SessionRow key={s.session_id} session={s} onOpen={onSessionClick} />)}
      {!(id === 'next' ? schedules : list).length && (
        <Typography.Text type="secondary">
          {failed
            ? '计划读取失败'
            : id === 'next'
              ? '暂无计划'
              : id === 'pending'
                ? '暂无待处理事项'
                : id === 'running'
                  ? '暂无运行中的任务'
                  : '暂无对话'}
        </Typography.Text>
      )}
    </section>
  );
}

function MiniChart({ points, chart }: HomeWidgetView) {
  const { token } = theme.useToken();
  if (!points?.length) return null;
  const values = points.map((p) => p.value),
    hi = Math.max(...values, 0),
    lo = Math.min(...values, 0);
  const step = 480 / points.length;
  const ticks = Math.min(7, points.length);
  const tickIndices = Array.from({ length: ticks }, (_, i) =>
    Math.round((i * (points.length - 1)) / Math.max(1, ticks - 1))
  );
  const y = (n: number) => 6 + (100 * (hi - n)) / (hi - lo || 1);
  return (
    <>
      <svg
        width="100%"
        height="112"
        role="img"
        aria-label={points.map((p) => p.label + ' ' + p.value).join('，')}
        viewBox="0 0 480 112"
        preserveAspectRatio="none"
      >
        <line x1={0} x2={480} y1={y(0)} y2={y(0)} stroke={token.colorBorderSecondary} />
        {chart === 'line' && (
          <polyline
            fill="none"
            stroke={token.colorPrimary}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            points={points.map((p, i) => [(i + 0.5) * step, y(p.value)].join(',')).join(' ')}
          />
        )}
        {points.map((p, i) => (
          <g key={p.label + i} fill={token.colorPrimary}>
            <title>{p.label + ' · ' + p.value}</title>
            {chart === 'line' ? (
              <circle cx={(i + 0.5) * step} cy={y(p.value)} r="3" />
            ) : (
              <rect
                rx={Math.min(4, step * 0.2)}
                x={(i + 0.18) * step}
                width={step * 0.64}
                y={Math.min(y(0), y(p.value))}
                height={Math.abs(y(p.value) - y(0))}
              />
            )}
          </g>
        ))}
      </svg>
      <div className="home-axis">
        {tickIndices.map((i) => (
          <span
            key={i}
            style={{ '--tick': `${(100 * (i + 0.5)) / points.length}%` } as React.CSSProperties}
          >
            {points[i].label}
          </span>
        ))}
      </div>
    </>
  );
}

export function PrivateCard({ card, feedback }: { card?: HomeWidget;feedback?:(result:SceneFeedback)=>void }) {
  const v = card?.view;
  if (card && ((card.ui && v?.props !== undefined) || 'cachedScene' in card))
    return <WidgetScene card={card} feedback={feedback} />;
  return (
    <section className="home-extra">
      <strong>{card?.name || '自定义显示'}</strong>
      {!v ? (
        <Empty
          image={<PlusOutlined />}
          styles={{ image: { height: 26 } }}
          description="编辑控件"
        />
      ) : (
        <>
          {v.value !== undefined && (
            <div className="home-value-row">
              <b className="home-value">
                {typeof v.value === 'number'
                  ? v.value.toLocaleString('zh-CN', { maximumFractionDigits: 10 })
                  : v.value}
              </b>{' '}
              {v.unit}
            </div>
          )}
          <MiniChart {...v} />
          {v.rows?.map((row, i) => (
            <div className="home-pair" key={row.label + i}>
              <span>{row.label}</span>
              <strong>{row.value}</strong>
            </div>
          ))}
          {v.text && <div style={{ whiteSpace: 'pre-wrap' }}>{v.text}</div>}
        </>
      )}
      {card?.error && <Typography.Text type="warning">{card.error}</Typography.Text>}
    </section>
  );
}
