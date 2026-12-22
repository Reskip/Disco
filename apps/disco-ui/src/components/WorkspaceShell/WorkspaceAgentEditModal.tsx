import {
  ArrowLeftOutlined,
  DeleteOutlined,
  EditOutlined,
  ReloadOutlined,
  SaveOutlined,
  SmileOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { AgentCapabilityPatch } from '@disco/core/types';
import type {
  Agent,
  AgentCapabilityEntry,
  AgentCapabilityKind,
  DiscoClient,
} from '@disco-live/client';
import {
  Avatar,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Spin,
  Switch,
  Tabs,
  Tooltip,
  Typography,
  Upload,
} from 'antd';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { getDiscoPortalContainer } from '@/utils/portalContainer';
import { cropAvatarImage } from '../../utils/avatarImage';
import { useThemedMessage } from '../../utils/message';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { COMMON_AGENT_EMOJIS } from './agentEmojis';
import { MemoryPanel } from './MemoryPanel';
import './WorkspaceAgentEditModal.css';

interface BasicFormValues {
  displayName: string;
  description?: string;
}

export interface WorkspaceAgentEditModalProps {
  open: boolean;
  client: DiscoClient | null;
  agent: Agent | null;
  onDeleteAgent: (agentId: string, confirmation: string) => void | Promise<void>;
  onClose: () => void;
}

const PROFILE_LABELS: Record<string, string> = {
  'AGENTS.md': '工作区规则',
  '.disco/IDENTITY.md': '身份',
  '.disco/RESPONSIBILITIES.md': '长期职责',
  '.disco/SOUL.md': '性格与原则',
  '.disco/USER.md': '用户偏好',
};

const hints: Record<string, string> = {
  identity: '说明智能体扮演的角色和定位。',
  responsibilities: '补充长期分工和职责边界。名称与职责摘要可在基础资料里修改。',
  soul: '说明智能体应怎样沟通、判断和做事。',
  user_preferences: '早期记录的用户偏好，仍会随长期记忆一起使用。',
};

function documentParts(entry: AgentCapabilityEntry | null) {
  if (!entry) return { body: '', prefix: '' };
  if (entry.profile) return { body: entry.profile.body, prefix: '' };
  const prefix =
    entry.kind === 'skill'
      ? (entry.content.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)\s*/u)?.[0] ?? '')
      : '';
  const body = entry.content
    .slice(prefix.length)
    .replace(/<!--\s*disco:[\s\S]*?-->/gu, '')
    .trim();
  return { body, prefix };
}

const skillHeading = /^#[ \t]+([^\r\n]+)(?:\r?\n|$)\s*/u;

function entryLabel(entry: AgentCapabilityEntry): string {
  if (entry.kind === 'skill') {
    return documentParts(entry).body.match(skillHeading)?.[1]?.trim() || entry.name;
  }
  return PROFILE_LABELS[entry.relative_path] || entry.name;
}

function skillConfirmationName(entry: AgentCapabilityEntry | null): string {
  return entry?.lifecycle?.name || entry?.name || '';
}

function AgentDocumentManager({
  focusProfile,
  kind,
  entries,
  loading,
  busyId,
  onRefresh,
  onPatch,
  onDelete,
}: {
  focusProfile?: { id: string };
  kind: AgentCapabilityKind;
  entries: AgentCapabilityEntry[];
  loading: boolean;
  busyId: string | null;
  onRefresh: () => void;
  onPatch: (
    entry: AgentCapabilityEntry,
    patch: AgentCapabilityPatch,
    options?: { silent?: boolean }
  ) => Promise<boolean>;
  onDelete: (entry: AgentCapabilityEntry) => Promise<void>;
}) {
  const filtered = useMemo(() => entries.filter((entry) => entry.kind === kind), [entries, kind]);
  const [selectedId, setSelectedId] = useState<string | null>(focusProfile?.id ?? null);
  const selected =
    filtered.find((entry) => entry.id === selectedId) ??
    filtered.find((entry) => entry.profile?.proposal) ??
    filtered[0] ??
    null;
  const { body, prefix } = documentParts(selected);
  const readingBody = selected?.kind === 'skill' ? body.replace(skillHeading, '') : body;
  const profile = selected?.profile;
  const [draft, setDraft] = useState(body);
  const [revision, setRevision] = useState(profile?.revision);
  const proposal = profile?.proposal;
  const summaryLabel = profile?.field === 'identity' ? '智能体名称' : '职责摘要';
  const [editing, setEditing] = useState(false);
  const [mobileListOpen, setMobileListOpen] = useState(true);

  const focusSuggestion = useEffectEvent((id: string) => {
    if (editing || !filtered.some((entry) => entry.id === id)) return;
    setSelectedId(id);
    setMobileListOpen(false);
  });
  useEffect(() => {
    if (focusProfile) focusSuggestion(focusProfile.id);
  }, [focusProfile]);

  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id);
  }, [selected, selectedId]);

  useEffect(() => {
    if (selected?.id !== selectedId || !editing) {
      setDraft(body);
      setRevision(profile?.revision);
      if (selected?.id !== selectedId) setEditing(false);
    }
  }, [body, selected?.id, selectedId, editing, profile?.revision]);

  return (
    <div
      className={`disco-agent-document-manager ${
        mobileListOpen ? 'is-mobile-list' : 'is-mobile-detail'
      }`}
    >
      <aside className="disco-agent-document-list" aria-label={`${kind} 文件列表`}>
        <div className="disco-agent-document-list-head">
          <Typography.Text type="secondary">
            {kind === 'profile' ? '角色、分工与做事原则' : '智能体技能'}
          </Typography.Text>
          <Button
            type="text"
            size="small"
            aria-label="刷新智能体资料"
            icon={<ReloadOutlined />}
            disabled={editing || loading || busyId !== null}
            onClick={onRefresh}
          />
        </div>
        <Spin spinning={loading}>
          {filtered.length === 0 && !loading ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无内容" />
          ) : (
            filtered.map((entry) => (
              <button
                key={entry.id}
                disabled={editing || busyId !== null}
                type="button"
                className={entry.id === selected?.id ? 'is-active' : ''}
                onClick={() => {
                  setSelectedId(entry.id);
                  setMobileListOpen(false);
                }}
              >
                <span>
                  <strong>{entryLabel(entry)}</strong>
                  {entry.profile?.proposal ? (
                    <em>有更新建议</em>
                  ) : (
                    <small>
                      {entry.description || (entry.profile && hints[entry.profile.field])}
                    </small>
                  )}
                </span>
                {!entry.enabled && <em>停用</em>}
              </button>
            ))
          )}
        </Spin>
      </aside>
      <section className="disco-agent-document-editor">
        {selected ? (
          <>
            <header>
              <Button
                type="text"
                aria-label="返回列表"
                icon={<ArrowLeftOutlined />}
                className="disco-agent-document-mobile-back"
                disabled={editing}
                onClick={() => setMobileListOpen(true)}
              >
                返回列表
              </Button>
              <div className="disco-agent-document-title">
                <Typography.Title level={5}>{entryLabel(selected)}</Typography.Title>
              </div>
              <div className="disco-agent-document-enable">
                <span>{selected.enabled ? '参与后续任务' : '当前已停用'}</span>
                <Switch
                  size="small"
                  aria-label="参与后续任务"
                  checked={selected.enabled}
                  loading={busyId === selected.id}
                  disabled={editing || busyId !== null}
                  onChange={(checked) =>
                    void onPatch(
                      selected,
                      { enabled: checked, ...(profile && { revision: profile.revision }) },
                      { silent: true }
                    )
                  }
                />
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  aria-label={`编辑${entryLabel(selected)}`}
                  aria-hidden={editing}
                  tabIndex={editing ? -1 : 0}
                  className={editing ? 'disco-edit-trigger is-placeholder' : 'disco-edit-trigger'}
                  disabled={loading || busyId !== null}
                  onClick={() => setEditing(true)}
                >
                  编辑
                </Button>
              </div>
            </header>
            {editing ? (
              <div className="disco-document-draft">
                {profile?.summary && (
                  <div>
                    <Typography.Text type="secondary">
                      {summaryLabel} · 在基础资料中修改
                    </Typography.Text>
                    <p className="disco-document-summary">{profile.summary}</p>
                    <Typography.Text type="secondary">
                      {profile.field === 'identity' ? '角色定位' : '职责补充与边界'}
                    </Typography.Text>
                  </div>
                )}
                <Input.TextArea
                  autoFocus
                  aria-label={`${entryLabel(selected)}内容`}
                  placeholder={profile ? hints[profile.field] : '填写适用场景、操作步骤和验证方法'}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  spellCheck={false}
                />
              </div>
            ) : (
              <article key={selected.id} className="disco-document-reader">
                {profile?.summary && (
                  <>
                    <Typography.Text type="secondary">{summaryLabel}</Typography.Text>
                    <p className="disco-document-summary">{profile.summary}</p>
                  </>
                )}
                {!profile && selected.description && selected.description !== body && (
                  <p className="disco-skill-summary">{selected.description}</p>
                )}
                {readingBody && <MarkdownRenderer content={readingBody} showControls={false} />}
                {profile && (
                  <div className="disco-profile-note">
                    <span>{hints[profile.field]}</span>
                    {profile.field !== 'user_preferences' && (
                      <Button
                        type="link"
                        size="small"
                        disabled={busyId !== null}
                        onClick={() =>
                          void onPatch(selected, {
                            revision: profile.revision,
                            locked: !profile.locked,
                          })
                        }
                      >
                        {profile.locked ? '已锁定 · 允许更新建议' : '锁定设定'}
                      </Button>
                    )}
                  </div>
                )}
                {proposal && (
                  <div className="memory-proposal">
                    <Typography.Text strong>核心设定更新建议</Typography.Text>
                    <p>{proposal.reason}</p>
                    <MarkdownRenderer content={proposal.content} showControls={false} />
                    {proposal.transfers?.map((move) => (
                      <div key={move.id} className="disco-profile-transfer">
                        <Typography.Text strong>
                          {move.remaining
                            ? '长期记忆保留 · ' + move.topic
                            : '归入核心设定 · ' + move.name}
                        </Typography.Text>
                        {move.remaining ? (
                          <MarkdownRenderer content={move.remaining} showControls={false} />
                        ) : (
                          <p>采纳后，旧记忆转入历史记录。</p>
                        )}
                      </div>
                    ))}
                    <Button
                      type="text"
                      disabled={busyId !== null}
                      onClick={() =>
                        void onPatch(selected, {
                          revision: profile?.revision,
                          action: 'dismiss',
                          changeId: proposal.id,
                        })
                      }
                    >
                      保留现状
                    </Button>
                    <Button
                      type="primary"
                      disabled={busyId !== null}
                      onClick={() =>
                        void onPatch(selected, {
                          revision: profile?.revision,
                          action: 'accept',
                          changeId: proposal.id,
                        })
                      }
                    >
                      采纳建议
                    </Button>
                  </div>
                )}
              </article>
            )}
            <footer className={editing ? 'is-editing' : 'is-placeholder'} aria-hidden={!editing}>
              {editing && (
                <>
                  <Typography.Text type="secondary">
                    {profile && profile.field !== 'user_preferences'
                      ? '手动保存后锁定此项，下一次任务生效。'
                      : '修改从下一次任务开始生效。'}
                  </Typography.Text>
                  <div>
                    {selected.removable && (
                      <Popconfirm
                        title={`${selected.kind === 'skill' ? '卸载' : '删除'}“${entryLabel(selected)}”？`}
                        okText={selected.kind === 'skill' ? '继续卸载' : '删除'}
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => onDelete(selected)}
                      >
                        <Button
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          disabled={busyId !== null}
                        >
                          {selected.kind === 'skill' ? '卸载' : '删除'}
                        </Button>
                      </Popconfirm>
                    )}
                    <Button
                      aria-label={`取消编辑${entryLabel(selected)}`}
                      disabled={busyId !== null}
                      onClick={() => {
                        setDraft(body);
                        setEditing(false);
                      }}
                    >
                      取消
                    </Button>
                    <Button
                      type="primary"
                      icon={<SaveOutlined />}
                      loading={busyId === selected.id}
                      disabled={busyId !== null && busyId !== selected.id ? true : draft === body}
                      onClick={() =>
                        void onPatch(selected, {
                          content: prefix + draft,
                          revision,
                        }).then((saved) => {
                          if (saved) setEditing(false);
                        })
                      }
                    >
                      保存
                    </Button>
                  </div>
                </>
              )}
            </footer>
          </>
        ) : (
          <Empty description="选择一项进行查看和编辑" />
        )}
      </section>
    </div>
  );
}

export function WorkspaceAgentEditModal({
  open,
  client,
  agent,
  onDeleteAgent,
  onClose,
}: WorkspaceAgentEditModalProps) {
  const [form] = Form.useForm<BasicFormValues>();
  const { showError, showSuccess } = useThemedMessage();
  const [activeTab, setActiveTab] = useState('basic');
  const [focusProfile, setFocusProfile] = useState<{ id: string }>();
  const [entries, setEntries] = useState<AgentCapabilityEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [savingBasic, setSavingBasic] = useState(false);
  const [basicEditing, setBasicEditing] = useState(false);
  const [emoji, setEmoji] = useState('🤖');
  const [avatarUrl, setAvatarUrl] = useState<string>();
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [deletingAgent, setDeletingAgent] = useState(false);
  const [pendingSkillUninstall, setPendingSkillUninstall] = useState<AgentCapabilityEntry | null>(
    null
  );
  const [skillUninstallConfirmation, setSkillUninstallConfirmation] = useState('');
  const [uninstallingSkill, setUninstallingSkill] = useState(false);

  const agentId = agent?.agent_id;
  const listVersion = useRef(0);
  const loadEntries = useCallback(async () => {
    if (!client || !agentId) return;
    const request = ++listVersion.current;
    setLoading(true);
    try {
      const result = await client.service('agent-capabilities').find({
        query: { agent_id: agentId },
      });
      if (request !== listVersion.current) return;
      setEntries(
        Array.isArray(result)
          ? (result as AgentCapabilityEntry[]).filter((x) => x.agent_id === agentId)
          : []
      );
    } catch (error) {
      if (request === listVersion.current)
        showError(`加载智能体资料失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (request === listVersion.current) setLoading(false);
    }
  }, [agentId, client, showError]);

  const resetBasicDraft = useCallback(() => {
    if (!agent) return;
    form.setFieldsValue({
      displayName: agent.display_name,
      description: agent.description || undefined,
    });
    setEmoji(agent.emoji || '🤖');
    setAvatarUrl(agent.avatar_url || undefined);
  }, [agent, form]);

  // A cached sidebar snapshot can be replaced while the user is typing.
  // Only opening or switching agents should reset the whole editor.
  const initializeDraft = useEffectEvent(resetBasicDraft);
  useEffect(() => {
    if (!open || !agentId) return;
    initializeDraft();
    setEntries([]);
    setBasicEditing(false);
    setActiveTab('basic');
    setFocusProfile(undefined);
    setEmojiPickerOpen(false);
    setDeleteConfirmation('');
    setLegacyOpen(false);
    setPendingSkillUninstall(null);
    setSkillUninstallConfirmation('');
  }, [agentId, open]);

  const draftInUse = useEffectEvent(() => basicEditing || savingBasic);
  useEffect(() => {
    if (open && !draftInUse()) resetBasicDraft();
  }, [open, resetBasicDraft]);

  useEffect(() => {
    if (!open) return;
    void loadEntries();
    return () => {
      listVersion.current++;
    };
  }, [loadEntries, open]);

  const saveBasic = useCallback(async () => {
    if (!client || !agent) return;
    const values = await form.validateFields();

    setSavingBasic(true);
    try {
      await client.service('agents').patch(agent.agent_id, {
        display_name: values.displayName.trim(),
        description: values.description?.trim() || null,
        avatar_url: avatarUrl || null,
        emoji: avatarUrl ? null : emoji,
      });
      form.setFieldsValue({
        displayName: values.displayName.trim(),
        description: values.description?.trim(),
      });
      await loadEntries();
      showSuccess('智能体资料已保存');
      setBasicEditing(false);
    } catch (error) {
      showError(`保存智能体失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSavingBasic(false);
    }
  }, [agent, avatarUrl, client, emoji, loadEntries, form, showError, showSuccess]);

  const patchEntry = useCallback(
    async (
      entry: AgentCapabilityEntry,
      patch: AgentCapabilityPatch,
      options?: { silent?: boolean }
    ) => {
      if (!client || !agent) return false;
      const previousVersion = listVersion.current;
      setBusyId(entry.id);
      try {
        const updated = (await client.service('agent-capabilities').patch(entry.id, patch, {
          query: { agent_id: agent.agent_id },
        })) as AgentCapabilityEntry;
        if (previousVersion !== listVersion.current) return false;
        setEntries((previous) => previous.map((item) => (item.id === entry.id ? updated : item)));
        if (
          (entry.kind === 'profile' && entry.profile?.proposal?.transfers?.length) ||
          (entry.kind === 'memory' &&
            (patch.action ||
              entry.memory?.pendingProfile ||
              entry.memory?.pendingWith ||
              entry.memory?.proposal ||
              entry.memory?.successor))
        )
          await loadEntries();
        if (!options?.silent)
          showSuccess(
            patch.action === 'dismiss'
              ? '已保留现状'
              : patch.action === 'undo'
                ? '已撤销'
                : '已保存'
          );
        return true;
      } catch (error) {
        showError(`保存失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [agent, client, showError, showSuccess, loadEntries]
  );

  const deleteEntry = useCallback(
    async (entry: AgentCapabilityEntry) => {
      if (!client || !agent) return;
      if (entry.kind === 'skill' && entry.lifecycle) {
        setSkillUninstallConfirmation('');
        setPendingSkillUninstall(entry);
        return;
      }
      setBusyId(entry.id);
      try {
        await client.service('agent-capabilities').remove(entry.id, {
          query: {
            agent_id: agent.agent_id,
            ...(entry.memory ? { revision: entry.memory.revision } : {}),
          },
        });
        setEntries((previous) => previous.filter((item) => item.id !== entry.id));
        if (entry.memory?.pendingProfile) await loadEntries();
        showSuccess('已删除');
      } catch (error) {
        showError(`删除失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setBusyId(null);
      }
    },
    [agent, client, loadEntries, showError, showSuccess]
  );

  const uninstallAgentSkill = useCallback(async () => {
    if (
      !client ||
      !agent ||
      !pendingSkillUninstall?.lifecycle ||
      skillUninstallConfirmation.trim() !== skillConfirmationName(pendingSkillUninstall)
    ) {
      return;
    }
    setUninstallingSkill(true);
    setBusyId(pendingSkillUninstall.id);
    try {
      await client.service('agent-capabilities').patch(
        pendingSkillUninstall.id,
        {
          action: 'uninstall',
          confirmation: skillConfirmationName(pendingSkillUninstall),
        },
        { query: { agent_id: agent.agent_id } }
      );
      setEntries((previous) => previous.filter((item) => item.id !== pendingSkillUninstall.id));
      setPendingSkillUninstall(null);
      setSkillUninstallConfirmation('');
      showSuccess('技能已卸载，审计记录已保留');
    } catch (error) {
      showError(`卸载失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusyId(null);
      setUninstallingSkill(false);
    }
  }, [agent, client, pendingSkillUninstall, showError, showSuccess, skillUninstallConfirmation]);

  const profileTab = entries.some((entry) => entry.profile?.proposal)
    ? '核心设定 · 待确认'
    : '核心设定';
  const legacy = entries.find((e) => e.profile?.field === 'user_preferences' && e.profile.body);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const documentPanel = (kind: AgentCapabilityKind) =>
    kind === 'memory' ? (
      <MemoryPanel
        openProfile={(id) => {
          setFocusProfile({ id });
          setActiveTab('profile');
        }}
        legacy={
          legacy ? (
            <Button type="text" disabled={busyId !== null} onClick={() => setLegacyOpen(true)}>
              查看早期用户偏好
            </Button>
          ) : undefined
        }
        key={agent?.agent_id}
        entries={entries}
        loading={loading}
        busyId={busyId}
        onRefresh={() => void loadEntries()}
        onPatch={patchEntry}
        onDelete={deleteEntry}
      />
    ) : (
      <AgentDocumentManager
        focusProfile={kind === 'profile' ? focusProfile : undefined}
        kind={kind}
        entries={entries.filter((e) => e.relative_path !== '.disco/USER.md')}
        loading={loading}
        busyId={busyId}
        onRefresh={() => void loadEntries()}
        onPatch={patchEntry}
        onDelete={deleteEntry}
      />
    );

  const title = agent?.display_name || '智能体';
  const requiredDeleteConfirmation = `删除智能体 ${title}`;
  const deleteConfirmationMatches = deleteConfirmation.trim() === requiredDeleteConfirmation;

  const deleteAgent = useCallback(async () => {
    if (!agent || deletingAgent || !deleteConfirmationMatches) return;
    setDeletingAgent(true);
    try {
      await onDeleteAgent(agent.agent_id, requiredDeleteConfirmation);
      setDeleteConfirmation('');
      onClose();
    } catch (error) {
      showError(`删除智能体失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDeletingAgent(false);
    }
  }, [
    agent,
    deleteConfirmationMatches,
    deletingAgent,
    onClose,
    onDeleteAgent,
    requiredDeleteConfirmation,
    showError,
  ]);

  return (
    <>
      <Modal
        getContainer={getDiscoPortalContainer}
        title={`编辑智能体 · ${title}`}
        open={open && Boolean(agent)}
        centered
        width="min(920px, calc(var(--disco-effective-vw, 100vw) - 32px))"
        footer={null}
        onCancel={onClose}
        destroyOnHidden
        className="disco-agent-edit-modal"
        styles={{
          body: {
            height: 'min(540px, calc(var(--disco-effective-vh, 100vh) - 112px))',
            minHeight: 0,
            overflow: 'hidden',
          },
        }}
      >
        <div className="disco-agent-mobile-nav">
          <Typography.Text type="secondary">智能体设置页面</Typography.Text>
          <Select
            aria-label="智能体设置页面"
            value={activeTab}
            options={[
              { value: 'basic', label: '基础资料' },
              { value: 'profile', label: profileTab },
              { value: 'memory', label: '长期记忆' },
              { value: 'skill', label: '技能' },
              { value: 'danger', label: '删除智能体' },
            ]}
            onChange={setActiveTab}
          />
        </div>
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: 'basic',
              label: '基础资料',
              children: (
                <div className="disco-agent-basic-panel">
                  <div className="disco-agent-edit-section-heading">
                    <div>
                      <Typography.Title level={5}>基础资料</Typography.Title>
                      <Typography.Text type="secondary">
                        {basicEditing ? '编辑头像、名称和职责摘要。' : '头像、名称和职责摘要'}
                      </Typography.Text>
                    </div>
                    <Button
                      type="text"
                      icon={<EditOutlined />}
                      aria-label="编辑基础资料"
                      aria-hidden={basicEditing}
                      tabIndex={basicEditing ? -1 : 0}
                      className={
                        basicEditing ? 'disco-edit-trigger is-placeholder' : 'disco-edit-trigger'
                      }
                      onClick={() => setBasicEditing(true)}
                    >
                      编辑
                    </Button>
                  </div>
                  <Form<BasicFormValues> form={form} layout="vertical" requiredMark={false}>
                    {!basicEditing ? (
                      <Form.Item noStyle shouldUpdate>
                        {() => (
                          <div className="disco-basic-reader">
                            <Avatar size={74} src={avatarUrl} className="disco-agent-avatar-circle">
                              {!avatarUrl && emoji}
                            </Avatar>
                            <dl>
                              <dt>智能体名称</dt>
                              <dd>{form.getFieldValue('displayName') ?? agent?.display_name}</dd>
                              <dt>职责摘要</dt>
                              <dd>{form.getFieldValue('description') || '尚未填写'}</dd>
                            </dl>
                          </div>
                        )}
                      </Form.Item>
                    ) : (
                      <>
                        <div className="disco-agent-edit-avatar-row">
                          <Avatar size={74} src={avatarUrl} className="disco-agent-avatar-circle">
                            {!avatarUrl && emoji}
                          </Avatar>
                          <div>
                            <Typography.Text strong>头像</Typography.Text>
                            <Typography.Text type="secondary">
                              使用 Emoji，或上传后自动居中裁剪成圆形图片。
                            </Typography.Text>
                            <div>
                              <Button
                                icon={<SmileOutlined />}
                                onClick={() => setEmojiPickerOpen(true)}
                              >
                                选择 Emoji
                              </Button>
                              <Upload
                                accept="image/*"
                                showUploadList={false}
                                beforeUpload={(file) => {
                                  setUploadingAvatar(true);
                                  void cropAvatarImage(file)
                                    .then(setAvatarUrl)
                                    .catch((error) =>
                                      showError(
                                        error instanceof Error ? error.message : '头像处理失败'
                                      )
                                    )
                                    .finally(() => setUploadingAvatar(false));
                                  return Upload.LIST_IGNORE;
                                }}
                              >
                                <Button icon={<UploadOutlined />} loading={uploadingAvatar}>
                                  上传图片
                                </Button>
                              </Upload>
                            </div>
                          </div>
                        </div>
                        <Form.Item
                          name="displayName"
                          label="智能体名称"
                          rules={[
                            { required: true, whitespace: true, message: '请输入智能体名称' },
                          ]}
                        >
                          <Input autoFocus maxLength={64} autoComplete="off" />
                        </Form.Item>
                        <Form.Item name="description" label="职责摘要">
                          <Input.TextArea autoSize={{ minRows: 3, maxRows: 5 }} />
                        </Form.Item>
                        <div
                          className={`disco-agent-basic-actions${basicEditing ? ' is-editing' : ''}`}
                          aria-hidden={!basicEditing}
                        >
                          {basicEditing && (
                            <div>
                              <Button
                                aria-label="取消编辑基础资料"
                                disabled={savingBasic}
                                onClick={() => {
                                  resetBasicDraft();
                                  setBasicEditing(false);
                                }}
                              >
                                取消
                              </Button>
                              <Button
                                type="primary"
                                loading={savingBasic}
                                onClick={() => void saveBasic()}
                              >
                                保存基础资料
                              </Button>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </Form>
                </div>
              ),
            },
            { key: 'profile', label: profileTab, children: documentPanel('profile') },
            { key: 'memory', label: '长期记忆', children: documentPanel('memory') },
            { key: 'skill', label: '技能', children: documentPanel('skill') },
            {
              key: 'danger',
              label: '删除智能体',
              children: (
                <div className="disco-agent-danger-panel">
                  <div className="disco-agent-danger-content">
                    <Typography.Title level={4}>永久删除“{title}”</Typography.Title>
                    <Typography.Paragraph type="secondary">
                      删除后，这个智能体的全部对话、长期记忆、能力资料和工作区文件都会一并移除，且无法恢复。
                    </Typography.Paragraph>
                    <Typography.Text strong>请输入以下确认文本：</Typography.Text>
                    <Typography.Text code copyable>
                      {requiredDeleteConfirmation}
                    </Typography.Text>
                    <Input
                      value={deleteConfirmation}
                      status={
                        deleteConfirmation && !deleteConfirmationMatches ? 'error' : undefined
                      }
                      placeholder={requiredDeleteConfirmation}
                      autoComplete="off"
                      disabled={deletingAgent}
                      onChange={(event) => setDeleteConfirmation(event.target.value)}
                    />
                    <Popconfirm
                      title="最终确认删除这个智能体？"
                      description="此操作不可撤销。"
                      okText="永久删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true, loading: deletingAgent }}
                      disabled={!deleteConfirmationMatches || deletingAgent}
                      onConfirm={() => void deleteAgent()}
                    >
                      <Button
                        danger
                        type="primary"
                        icon={<DeleteOutlined />}
                        loading={deletingAgent}
                        disabled={!deleteConfirmationMatches || deletingAgent}
                      >
                        删除智能体
                      </Button>
                    </Popconfirm>
                  </div>
                </div>
              ),
            },
          ]}
        />
      </Modal>
      {legacy && (
        <Modal
          title="早期用户偏好"
          open={open && legacyOpen}
          onCancel={() => setLegacyOpen(false)}
          footer={null}
          width={760}
          destroyOnHidden
        >
          <div style={{ height: 'min(420px,60dvh)' }}>
            <AgentDocumentManager
              kind="profile"
              entries={[legacy]}
              loading={loading}
              busyId={busyId}
              onRefresh={() => void loadEntries()}
              onPatch={patchEntry}
              onDelete={deleteEntry}
            />
          </div>
        </Modal>
      )}
      <Modal
        getContainer={getDiscoPortalContainer}
        title={`卸载技能 · ${pendingSkillUninstall?.name ?? ''}`}
        open={open && Boolean(pendingSkillUninstall)}
        centered
        destroyOnHidden
        okText="永久卸载"
        cancelText="取消"
        okButtonProps={{
          danger: true,
          loading: uninstallingSkill,
          disabled:
            !pendingSkillUninstall ||
            skillUninstallConfirmation.trim() !== skillConfirmationName(pendingSkillUninstall),
        }}
        onCancel={() => {
          if (uninstallingSkill) return;
          setPendingSkillUninstall(null);
          setSkillUninstallConfirmation('');
        }}
        onOk={() => void uninstallAgentSkill()}
      >
        <Typography.Paragraph type="secondary">
          运行文件会被删除；技能名称、版本、来源、操作者和时间会继续保留在审计记录中。
        </Typography.Paragraph>
        <Typography.Paragraph>
          请输入技能名称{' '}
          <Typography.Text code>{skillConfirmationName(pendingSkillUninstall)}</Typography.Text>{' '}
          以确认：
        </Typography.Paragraph>
        <Input
          autoFocus
          aria-label="输入智能体技能名称以确认卸载"
          value={skillUninstallConfirmation}
          disabled={uninstallingSkill}
          status={
            skillUninstallConfirmation &&
            skillUninstallConfirmation.trim() !== skillConfirmationName(pendingSkillUninstall)
              ? 'error'
              : undefined
          }
          onChange={(event) => setSkillUninstallConfirmation(event.target.value)}
        />
      </Modal>
      <Modal
        getContainer={getDiscoPortalContainer}
        title="选择智能体头像"
        open={open && emojiPickerOpen}
        centered
        width={430}
        footer={null}
        onCancel={() => setEmojiPickerOpen(false)}
        destroyOnHidden
        className="disco-agent-emoji-modal"
      >
        <ul className="disco-agent-emoji-grid" aria-label="选择智能体头像">
          {COMMON_AGENT_EMOJIS.map((candidate) => (
            <li key={candidate}>
              <Tooltip title={`使用 ${candidate}`} mouseEnterDelay={0.2}>
                <button
                  type="button"
                  aria-label={`使用 ${candidate} 作为头像`}
                  aria-pressed={!avatarUrl && emoji === candidate}
                  className={`disco-agent-emoji-option${
                    !avatarUrl && emoji === candidate ? ' is-selected' : ''
                  }`}
                  onClick={() => {
                    setEmoji(candidate);
                    setAvatarUrl(undefined);
                    setEmojiPickerOpen(false);
                  }}
                >
                  {candidate}
                </button>
              </Tooltip>
            </li>
          ))}
        </ul>
      </Modal>
    </>
  );
}
