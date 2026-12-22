import {
  ArrowLeftOutlined,
  DeleteOutlined,
  EditOutlined,
  LockOutlined,
  ReloadOutlined,
  SearchOutlined,
  UnlockOutlined,
} from '@ant-design/icons';
import type {
  AgentCapabilityEntry,
  AgentCapabilityPatch,
  AgentMemoryView,
  MemoryChange,
  MemoryUse,
} from '@disco/core/types';
import {
  Button,
  Empty,
  Flex,
  Input,
  Modal,
  Popconfirm,
  Select,
  Spin,
  Switch,
  Tooltip,
  Typography,
} from 'antd';
import { useState } from 'react';
import { getDiscoPortalContainer } from '../../utils/portalContainer';
import { MarkdownRenderer } from '../MarkdownRenderer';

type Entry = AgentCapabilityEntry & { memory: AgentMemoryView };
type Patch = (
  entry: AgentCapabilityEntry,
  data: AgentCapabilityPatch,
  options?: { silent?: boolean }
) => Promise<boolean>;
const labels = {
  active: '常用规则',
  reference: '按需资料',
  archived: '历史记录',
  disabled: '已停用',
  proposal: '待确认',
};
const groups = ['proposal', 'active', 'reference', 'archived', 'disabled'] as const;
const formatTime = (time?: string) =>
  time && Number.isFinite(Date.parse(time))
    ? new Date(time).toLocaleDateString('zh-CN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : '';
const groupOf = (entry: Entry) =>
  !entry.enabled
    ? 'disabled'
    : entry.memory.proposal || entry.memory.pendingProfile
      ? 'proposal'
      : entry.memory.use;
// Imported notes can carry source labels inside the prose as well as the
// structured metadata. Preserve the editable text and any following caveats.
function readingText(name: string, text: string) {
  return text
    .split(/\r?\n/u)
    .map((line) => {
      if (line.trim() === '# ' + name) return '';
      return line
        .replace(
          /^\s*(?:(?:来源(?:编号)?|原文(?:摘录)?|引用(?:原文)?)[：:]|来源\s+https?:\/\/|学习日期[：:]?\s*\d{4}-\d{2}-\d{2})[^。；;]*(?:[。；;]|$)/u,
          ''
        )
        .replace(/^\s*(?:https?:\/\/|[a-z]:[\\/])\S+\s*$/iu, '');
    })
    .join('\n')
    .trim();
}
const preview = ({ name, memory: m }: Entry) =>
  (m.scope || readingText(name, m.brief || m.body))
    .replace(/^(?:#+|[-*>])\s*/gmu, '')
    .replace(/[*`]/gu, '')
    .replace(/\s+/gu, ' ')
    .slice(0, 90);

function ChangePreview({
  change,
  undo,
  busy,
  act,
}: {
  change: MemoryChange;
  undo: boolean;
  busy: boolean;
  act: (action: 'accept' | 'dismiss' | 'undo') => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const apply = async (action: 'accept' | 'dismiss' | 'undo') => {
    if (await act(action)) setOpen(false);
  };
  return (
    <>
      <Button
        type={undo ? 'text' : 'default'}
        size="small"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        {undo ? '查看上次修改' : '查看整理建议'}
      </Button>
      <Modal
        getContainer={getDiscoPortalContainer}
        open={open}
        styles={{
          body: {
            maxHeight: '60dvh',
            overflow: 'auto',
            overflowWrap: 'anywhere',
            paddingInlineEnd: 8,
          },
        }}
        title={undo ? '上次修改' : '整理建议'}
        onCancel={() => setOpen(false)}
        footer={
          <Flex justify="end" gap="small" wrap>
            {!undo && (
              <Button disabled={busy} onClick={() => void apply('dismiss')}>
                保留现状
              </Button>
            )}
            <Button
              type="primary"
              loading={busy}
              onClick={() => void apply(undo ? 'undo' : 'accept')}
            >
              {undo ? '撤销这次修改' : '确认修改'}
            </Button>
          </Flex>
        }
      >
        <Typography.Paragraph>{change.reason}</Typography.Paragraph>
        {change.items.map((item, index) => (
          <div key={item.id}>
            <Typography.Title level={5}>
              {item.name}
              {item.name !== item.topic ? ' → ' + item.topic : ''}
            </Typography.Title>
            <Typography.Text type="secondary">
              修改后 · {labels[item.use]}
              {item.scope ? ' · ' + item.scope : ''}
            </Typography.Text>
            {index > 0 ? (
              <Typography.Paragraph>
                并入「{change.items[0]?.topic}」，旧条目保留在历史记录。
              </Typography.Paragraph>
            ) : (
              <MarkdownRenderer
                content={readingText(item.topic, item.after)}
                showControls={false}
              />
            )}
            {item.brief && (
              <Typography.Paragraph>下次使用的摘要　{item.brief}</Typography.Paragraph>
            )}
          </div>
        ))}
      </Modal>
    </>
  );
}

function Reader({
  entry,
  all,
  openProfile,
  busy,
  onPatch,
  onDelete,
  back,
  select,
  editing,
  setEditing,
}: {
  entry: Entry;
  all: Entry[];
  openProfile?: (id: string) => void;
  busy: boolean;
  onPatch: Patch;
  onDelete: (item: AgentCapabilityEntry) => Promise<void>;
  back: () => void;
  select: (id: string) => void;
  editing: boolean;
  setEditing: (value: boolean) => void;
}) {
  const m = entry.memory;
  const [body, setBody] = useState(m.body);
  const [topic, setTopic] = useState(entry.name);
  const [scope, setScope] = useState(m.scope);
  const [use, setUse] = useState<MemoryUse>(m.use);
  const expiryDay =
    m.expiresAt && Number.isFinite(Date.parse(m.expiresAt))
      ? new Date(m.expiresAt).toLocaleDateString('sv-SE')
      : '';
  const [expires, setExpires] = useState(expiryDay);
  const successor = all.find((x) => x.id === (m.successor ?? m.pendingWith));
  const save = (patch: AgentCapabilityPatch) => onPatch(entry, { ...patch, revision: m.revision });
  const reset = () => {
    setBody(m.body);
    setTopic(entry.name);
    setScope(m.scope);
    setUse(m.use);
    setExpires(expiryDay);
    setEditing(false);
  };
  const submit = async () => {
    const expiresAt =
      expires === expiryDay
        ? m.expiresAt
        : expires
          ? new Date(expires + 'T23:59:59').toISOString()
          : null;
    if (await save({ topic, scope, use, expiresAt, content: body })) {
      setEditing(false);
      select(entry.id);
    }
  };
  const info = !entry.enabled
    ? '已停用，不参与后续任务。'
    : m.expired
      ? '已到期，不参与后续任务。'
      : m.use === 'archived'
        ? '仅保留历史，不参与后续任务。'
        : m.use === 'reference'
          ? '只在任务相关时查阅。'
          : '新任务会参考这条规则。';
  return (
    <section className="memory-detail" aria-label="记忆详情">
      <div className="memory-toolbar">
        <Button
          type="text"
          size="small"
          className="disco-agent-document-mobile-back"
          aria-label="返回记忆列表"
          disabled={busy || editing}
          icon={<ArrowLeftOutlined />}
          onClick={back}
        />
        <Typography.Text className="memory-kind" type="secondary">
          {labels[m.use]}
        </Typography.Text>
        <Flex align="center" gap="small" style={{ marginInlineStart: 'auto' }}>
          {m.use !== 'archived' && (
            <>
              <Typography.Text type="secondary">{entry.enabled ? '启用' : '停用'}</Typography.Text>
              <Switch
                size="small"
                aria-label="启用记忆"
                checked={entry.enabled}
                disabled={busy || editing}
                onChange={(enabled) => void save({ enabled })}
              />
            </>
          )}
          <Tooltip title={m.locked ? '解锁后允许智能体整理' : '锁定后只允许自己修改'}>
            <Button
              size="small"
              type="text"
              icon={m.locked ? <LockOutlined /> : <UnlockOutlined />}
              disabled={busy || editing}
              aria-label={m.locked ? '解锁记忆' : '锁定记忆'}
              onClick={() => void save({ locked: !m.locked })}
            >
              {m.locked ? '已锁定' : ''}
            </Button>
          </Tooltip>
          {!editing && (
            <Button
              size="small"
              type="text"
              icon={<EditOutlined />}
              aria-label={'编辑' + entry.name}
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              编辑
            </Button>
          )}
        </Flex>
      </div>
      {editing ? (
        <>
          <div className="memory-scroll memory-form">
            <label htmlFor="memory-topic">
              标题
              <Input
                id="memory-topic"
                aria-label="记忆标题"
                value={topic}
                maxLength={120}
                onChange={(e) => setTopic(e.target.value)}
              />
            </label>
            <label htmlFor="memory-scope">
              适用范围
              <Input
                id="memory-scope"
                aria-label="适用范围"
                value={scope}
                maxLength={500}
                placeholder="在哪些任务或条件下适用"
                onChange={(e) => setScope(e.target.value)}
              />
            </label>
            <label htmlFor="memory-body">
              正文
              <Input.TextArea
                id="memory-body"
                aria-label="记忆正文"
                value={body}
                rows={7}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
            <Flex gap="small" wrap>
              <label htmlFor="memory-use">
                用途
                <Select
                  id="memory-use"
                  aria-label="记忆用途"
                  value={use}
                  disabled={Boolean(m.successor)}
                  onChange={setUse}
                  options={(['active', 'reference', 'archived'] as const).map((value) => ({
                    value,
                    label: labels[value],
                  }))}
                />
              </label>
              <label htmlFor="memory-expiry">
                有效至（可选）
                <Input
                  type="date"
                  id="memory-expiry"
                  aria-label="有效至"
                  value={expires}
                  onChange={(e) => setExpires(e.target.value)}
                />
              </label>
            </Flex>
            <Typography.Text type="secondary">
              手动修改标题、范围或正文后会自动锁定，防止智能体改写。
            </Typography.Text>
          </div>
          <Flex gap="small" align="center">
            <Popconfirm
              title="删除这条记忆和相关版本？"
              description="删除后无法恢复。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={async () => {
                await onDelete(entry);
                setEditing(false);
                back();
              }}
            >
              <Button
                type="text"
                danger
                icon={<DeleteOutlined />}
                disabled={busy}
                aria-label="删除记忆"
              />
            </Popconfirm>
            <Button style={{ marginInlineStart: 'auto' }} disabled={busy} onClick={reset}>
              取消
            </Button>
            <Button
              type="primary"
              loading={busy}
              disabled={!body.trim() || !topic.trim()}
              onClick={() => void submit()}
            >
              保存
            </Button>
          </Flex>
        </>
      ) : (
        <div className="memory-scroll">
          <Typography.Title level={4}>{entry.name}</Typography.Title>
          <div className="memory-byline">
            {formatTime(entry.updated_at)} 更新
            {m.expiresAt ? ' · ' + formatTime(m.expiresAt) + ' 到期' : ''}
          </div>
          {m.proposal && (
            <Flex className="memory-proposal" align="center" wrap gap="small">
              <span className="memory-reason">{m.proposal.reason}</span>
              <ChangePreview
                change={m.proposal}
                busy={busy}
                undo={false}
                act={(action) => save({ action, changeId: m.proposal?.id })}
              />
            </Flex>
          )}
          {m.scope && <div className="memory-scope">适用范围　{m.scope}</div>}
          {successor && (
            <Button type="link" onClick={() => select(successor.id)}>
              {m.pendingWith ? '查看合并建议 · ' : '已并入 '}
              {successor.name}
            </Button>
          )}
          {m.pendingProfile && (
            <div className="memory-scope">
              建议将其中的职责或原则归入核心设定。采纳前，这条记忆仍然有效。
              {openProfile && (
                <Button
                  type="link"
                  size="small"
                  disabled={busy}
                  onClick={() => m.pendingProfile && openProfile(m.pendingProfile)}
                >
                  查看核心设定建议
                </Button>
              )}
            </div>
          )}
          <article>
            <MarkdownRenderer
              content={readingText(entry.name, m.brief || m.body) || '暂无整理后的正文。'}
              showControls={false}
            />
          </article>
          <div className="memory-notes">
            <div>{info}</div>
            {m.undo && (
              <ChangePreview
                change={m.undo}
                undo
                busy={busy}
                act={(action) => save({ action, changeId: m.undo?.id })}
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
}
export function MemoryPanel({
  legacy,
  openProfile,
  entries,
  loading,
  busyId,
  onRefresh,
  onPatch,
  onDelete,
}: {
  legacy?: React.ReactNode;
  openProfile?: (id: string) => void;
  entries: AgentCapabilityEntry[];
  loading: boolean;
  busyId: string | null;
  onRefresh: () => void;
  onPatch: Patch;
  onDelete: (entry: AgentCapabilityEntry) => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState(false);
  const all = entries.filter((x): x is Entry => x.kind === 'memory' && Boolean(x.memory));
  const term = query.trim().toLowerCase();
  const rows = groups.map((group) => ({
    group,
    items: all.filter(
      (x) =>
        groupOf(x) === group &&
        (!term ||
          [x.name, readingText(x.name, x.memory.brief || x.memory.body), x.memory.scope]
            .join(' ')
            .toLowerCase()
            .includes(term))
    ),
  }));
  const visible = rows.flatMap((row) => row.items);
  const selected = visible.find((x) => x.id === chosen) ?? visible[0];
  const select = (id: string) => {
    setQuery('');
    setChosen(id);
    setDetail(true);
  };
  const busy = busyId !== null || loading;
  return (
    <div
      className={
        'disco-agent-document-manager memory-panel ' +
        (detail && selected ? 'is-mobile-detail' : 'is-mobile-list')
      }
    >
      <aside aria-label="记忆列表" className="disco-agent-document-list">
        <div className="disco-agent-document-list-head">
          <Input
            allowClear
            aria-label="搜索记忆"
            prefix={<SearchOutlined />}
            value={query}
            disabled={editing}
            placeholder="搜索偏好、事实和适用条件"
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            type="text"
            aria-label="刷新记忆"
            disabled={editing || busy || loading}
            icon={<ReloadOutlined />}
            onClick={onRefresh}
          />
        </div>
        {legacy}
        {loading && <Spin />}
        {rows.map(
          ({ group, items }) =>
            items.length > 0 && (
              <section key={group}>
                <div className="memory-group">
                  {labels[group]} · {items.length}
                </div>
                {items.map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    aria-current={selected?.id === x.id}
                    disabled={editing || busy}
                    className={selected?.id === x.id ? 'is-active' : ''}
                    onClick={() => {
                      setChosen(x.id);
                      setDetail(true);
                    }}
                  >
                    <span>
                      <strong>{x.name}</strong>
                      <small>
                        {x.memory.pendingProfile ? '归入核心设定 · ' : ''}
                        {preview(x)}
                      </small>
                    </span>
                    {x.memory.locked ? (
                      <LockOutlined aria-label="已锁定" />
                    ) : x.memory.expired ? (
                      <em>到期</em>
                    ) : null}
                  </button>
                ))}
              </section>
            )
        )}
        {!visible.length && !loading && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={term ? '未找到相关记忆' : '暂无长期记忆'}
          />
        )}
      </aside>
      {selected ? (
        <Reader
          key={selected.id + selected.memory.revision}
          entry={selected}
          all={all}
          openProfile={openProfile}
          onPatch={onPatch}
          onDelete={onDelete}
          busy={busy}
          editing={editing}
          setEditing={setEditing}
          back={() => setDetail(false)}
          select={select}
        />
      ) : (
        <div />
      )}
    </div>
  );
}
