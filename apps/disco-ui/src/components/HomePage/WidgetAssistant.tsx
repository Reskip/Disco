import type { HomeWidget, HomeWidgetPlan } from '@disco/core/types';
import { scheduleText } from '@disco/core/utils/cron';
import { Alert, Button, Input, Modal, Typography } from 'antd';
import { useState } from 'react';
import { homeAPI, type Workspace } from './homeLayout';

type Props = {
  user: string;
  card: HomeWidget;
  draft: Workspace;
  onChange: (value: Workspace) => void;
};

function replace(d: Workspace, w: HomeWidget): Workspace {
  const prev = d.widgets.find((c) => c.id === w.id);
  const widgets = d.widgets.map((c) => (c.id === w.id ? w : c));
  const imports = Object.fromEntries(
    Object.entries(d.imports).filter(([key]) => widgets.some((c) => !c.source && c.dataset === key))
  );
  const importBases = Object.fromEntries(
    Object.entries(d.importBases).filter(([key]) => Object.hasOwn(imports, key))
  );
  const awaiting = { ...d.awaiting };
  const sameTarget = (key: string) => {
    const url = w.plans.find((p) => p.key === key)?.request?.url;
    return url && url === prev?.plans.find((old) => old.key === key)?.request?.url;
  };
  if (!sameTarget(awaiting[w.id])) delete awaiting[w.id];
  const credentials = Object.fromEntries(
    Object.entries(d.credentials).filter(
      ([key]) => !key.startsWith(w.id + ':') || sameTarget(key.slice(w.id.length + 1))
    )
  );
  return { ...d, widgets, imports, importBases, credentials, awaiting };
}

function planAccess(plan: HomeWidgetPlan) {
  if (plan.agent) return '使用普通会话权限，可访问我的文件和已授权服务';
  const source = plan.source;
  const label = source
    ? {
        chats: '聊天记录',
        sessions: '会话列表',
        agents: '智能体列表',
        schedules: '计划任务',
        usage: '用量记录',
        datasets: '个人数据',
        uploads: '上传文件',
        knowledge: '知识库',
        files: '工作目录文件',
      }[source.from]
    : '控件数据';
  const period = source?.days === 1 ? '今天的' : source?.days ? `近 ${source.days} 天的` : '';
  if (plan.request) {
    const host = new URL(plan.request.url).host;
    const direction =
      plan.request.method === 'POST' ? `向 ${host} 发送请求数据` : `从 ${host} 获取数据`;
    return plan.prompt ? `${direction}，由模型分析控件数据和返回结果` : direction;
  }
  return (plan.prompt ? '模型分析' : '本地统计') + (source ? '我' + (period || '的') : '') + label;
}

// Only describe the permission and cadence. Never render the model's instructions,
// filters, paths, query parameters or request payload in a confirmation dialog.
export function WidgetPlanSummary({ card, plan }: { card: HomeWidget; plan: HomeWidgetPlan }) {
  return (
    <div>
      <Typography.Text strong>
        {card.name}
        {card.plans.length > 1 && ` · ${plan.name}`}
      </Typography.Text>
      <div>{plan.paused ? '已暂停' : scheduleText(plan.cron, { dailyCount: true })}</div>
      {!plan.paused && (plan.prompt || plan.source || plan.request) && (
        <Typography.Text type="secondary">{planAccess(plan)}</Typography.Text>
      )}
    </div>
  );
}

export function ChatRebuildNotice({
  card,
  user,
  done,
}: {
  card: HomeWidget;
  user: string;
  done: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [modal, context] = Modal.useModal();
  const pending = card.rebuild;
  const plan = card.plans.find((p) => p.key === pending?.action);
  if (!pending || plan?.source?.from !== 'chats') return null;
  const source = plan.source;
  const days = source.days === 1 ? '今天' : source.days ? `近 ${source.days} 天` : '全部时间';
  const role =
    source.role === 'user' ? '我的发言' : source.role === 'assistant' ? '助手发言' : '双方发言';
  const archive =
    source.archived === true ? '仅归档' : source.archived === false ? '不含归档' : '含归档';
  const estimate = [pending.low, pending.high].map((n) => n.toLocaleString('zh-CN')).join('–');
  return (
    <section className="home-extra" style={{ overflowY: 'auto', alignItems: 'start' }}>
      {context}
      <strong>{card.name}</strong>
      <Typography.Text type="secondary">历史数据已变化，自动分析已暂停。</Typography.Text>
      <Button
        size="small"
        loading={busy}
        onClick={() => {
          modal.confirm({
            title: '重新整理' + card.name + '？',
            content: (
              <div style={{ display: 'grid', gap: 8 }}>
                <div>按原范围重新分析 Disco 聊天记录，完成后继续增量更新。</div>
                <div>
                  {[days, role, archive, source.title && '会话标题含“' + source.title + '”']
                    .filter(Boolean)
                    .join(' · ')}
                </div>
                <div>
                  约 {pending.count.toLocaleString('zh-CN')} 条发言，本次预计 {estimate} Token。
                </div>
                <Typography.Text type="secondary">
                  下次计划运行时开始，{scheduleText(plan.cron, { dailyCount: true })}。
                </Typography.Text>
              </div>
            ),
            okText: '确认重新整理',
            cancelText: '暂不处理',
            onOk: async () => {
              setBusy(true);
              try {
                await homeAPI.confirmRebuild(user, card.id, pending.action, pending.token);
                done();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            },
          });
        }}
      >
        查看范围与用量
      </Button>
      {error && <Typography.Text type="danger">{error}</Typography.Text>}
    </section>
  );
}

export function WidgetSettings({
  user,
  card,
  draft,
  close,
  onChange,
}: Props & {
  close: () => void;
}) {
  const [name, setName] = useState(card.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function apply() {
    const next = { ...card, name: name.trim() };
    if (
      !next.name ||
      draft.widgets.some(
        (w) => w.id !== card.id && w.name.toLowerCase() === next.name.toLowerCase()
      )
    ) {
      setError('请填写唯一的控件名称');
      return;
    }
    setBusy(true);
    try {
      if (card.render) await homeAPI.preview(user, next, draft.imports[card.dataset]);
      onChange(replace(draft, next));
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="重命名控件"
      open
      okText="应用到草稿"
      cancelText="取消"
      confirmLoading={busy}
      onCancel={() => {
        if (!busy) close();
      }}
      onOk={() => void apply()}
    >
      <Input
        aria-label="控件名称"
        maxLength={48}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onPressEnter={() => {
          if (!busy) void apply();
        }}
      />
      {error && <Alert type="error" title={error} />}
    </Modal>
  );
}
