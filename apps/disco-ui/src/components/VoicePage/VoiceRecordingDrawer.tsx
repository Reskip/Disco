import {
  EditOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  UserOutlined,
  UserSwitchOutlined,
} from '@ant-design/icons';
import type {
  VoiceRecording,
  VoiceRecordingDetail,
  VoiceSpeaker,
  VoiceUtterance,
} from '@disco/core/types';
import {
  Alert,
  Avatar,
  Button,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VoiceConversationPlayer } from './VoiceConversationPlayer';
import { voiceApi, voiceDate, voiceDuration, voiceError } from './voiceApi';
import { voiceIdentityColor } from './voiceIdentityColor';
import './VoiceRecordingDrawer.css';

export function VoiceRecordingDrawer({
  id,
  initialSeconds,
  refreshKey = 0,
  mobile,
  onClose,
  onChanged,
  people = [],
  onAnnotate,
  playlist = [],
}: {
  id: string | null;
  initialSeconds?: number;
  refreshKey?: number;
  mobile?: boolean;
  onClose: () => void;
  onChanged: () => void;
  people?: VoiceSpeaker[];
  onAnnotate?: (recording: VoiceRecording, utterance: VoiceUtterance) => void;
  playlist?: VoiceRecording[];
}) {
  const { token } = theme.useToken();
  const recordingKey = JSON.stringify(
    id
      ? playlist.some((recording) => recording.id === id)
        ? [...new Map(playlist.map((recording) => [recording.id, recording])).values()]
            .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
            .map((recording) => recording.id)
        : [id]
      : []
  );
  const recordingIds = useMemo(() => JSON.parse(recordingKey) as string[], [recordingKey]);
  const [details, setDetails] = useState<VoiceRecordingDetail[]>([]);
  const [loadedRecordingKey, setLoadedRecordingKey] = useState('');
  const detail = loadedRecordingKey === recordingKey ? details[0] : undefined;
  const playback = useMemo(() => {
    const known = new Map(playlist.map((recording) => [recording.id, recording]));
    if (loadedRecordingKey === recordingKey)
      for (const item of details) known.set(item.recording.id, item.recording);
    const recordings = recordingIds.flatMap((recordingId) => {
      const recording = known.get(recordingId);
      return recording ? [recording] : [];
    });
    if (recordings.length !== recordingIds.length)
      return { recordings: [], offsets: new Map<string, number>(), duration: 0 };
    let duration = 0;
    const offsets = new Map<string, number>();
    for (const recording of recordings) {
      offsets.set(recording.id, duration);
      duration += recording.durationSeconds;
    }
    return { recordings, offsets, duration };
  }, [playlist, details, loadedRecordingKey, recordingKey, recordingIds]);
  const conversation = useMemo(() => {
    let duration = 0;
    const offsets = new Map<string, number>();
    const utterances = details.flatMap((item) => {
      const offset = duration;
      offsets.set(item.recording.id, offset);
      duration += item.recording.durationSeconds;
      return [...item.utterances]
        .sort((a, b) => a.startSeconds - b.startSeconds)
        .map((utterance) => ({
          recording: item.recording,
          utterance,
          start: offset + utterance.startSeconds,
          end: offset + utterance.endSeconds,
        }));
    });
    return { duration, offsets, utterances };
  }, [details]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [seekRequest, setSeekRequest] = useState<{ sequence: number; seconds: number } | null>(
    null
  );
  const [activeUtteranceId, setActiveUtteranceId] = useState<string | null>(null);
  const activeUtteranceRef = useRef<string | null>(null);
  const [editing, setEditing] = useState<VoiceUtterance | null>(null);
  const [draftText, setDraftText] = useState('');
  const [draftPerson, setDraftPerson] = useState('');
  const [draftPersonId, setDraftPersonId] = useState<string | null>(null);
  const [identityChanged, setIdentityChanged] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [latestText, setLatestText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [contextUtteranceId, setContextUtteranceId] = useState<string | null>(null);
  const sourcePlayback = useRef<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A different conversation owns different private audio bytes and drafts.
  useEffect(() => {
    setSeekRequest(null);
    setActiveUtteranceId(null);
    activeUtteranceRef.current = null;
    setEditing(null);
    setContextUtteranceId(null);
    sourcePlayback.current = null;
  }, [recordingKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Revision is an explicit detail reload after edits or retries.
  useEffect(() => {
    setError('');
    if (!recordingIds.length) return;
    const controller = new AbortController();
    setLoading(true);
    const loadDetails = async () => {
      const result: VoiceRecordingDetail[] = [];
      for (let index = 0; index < recordingIds.length; index += 6) {
        if (controller.signal.aborted) return [];
        result.push(
          ...(await Promise.all(
            recordingIds
              .slice(index, index + 6)
              .map((recordingId) => voiceApi.detail(recordingId, controller.signal))
          ))
        );
        if (!controller.signal.aborted) {
          setDetails([...result]);
          setLoadedRecordingKey(recordingKey);
        }
      }
      return result;
    };
    void loadDetails()
      .catch((cause) => {
        if (!controller.signal.aborted) setError(voiceError(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [recordingIds, recordingKey, revision, refreshKey]);

  const loadAudio = useCallback((seconds = 0) => {
    setSeekRequest((current) => ({ sequence: (current?.sequence ?? 0) + 1, seconds }));
  }, []);
  const onPlaybackPosition = useCallback(
    (seconds: number) => {
      const next =
        conversation.utterances.find((item) => seconds >= item.start && seconds < item.end)
          ?.utterance.id ?? null;
      if (activeUtteranceRef.current !== next) {
        activeUtteranceRef.current = next;
        setActiveUtteranceId(next);
      }
    },
    [conversation.utterances]
  );

  useEffect(() => {
    if (!id || !playback.offsets.has(id) || initialSeconds === undefined) return;
    const seconds =
      (playback.offsets.get(id) ?? 0) +
      (Number.isFinite(initialSeconds) ? Math.max(0, initialSeconds) : 0);
    const key = `${id}:${seconds}`;
    if (sourcePlayback.current === key) return;
    sourcePlayback.current = key;
    void loadAudio(seconds);
  }, [playback.offsets, id, initialSeconds, loadAudio]);

  const edit = (utterance: VoiceUtterance) => {
    setContextUtteranceId(null);
    setEditing(utterance);
    setDraftText(utterance.displayText ?? utterance.text);
    setDraftPerson(utterance.person);
    setDraftPersonId(utterance.personId ?? null);
    setIdentityChanged(false);
    setSaveError('');
    setLatestText(null);
  };
  const save = async () => {
    if (!editing) return;
    setSaving(true);
    setSaveError('');
    try {
      await voiceApi.save(editing.id, {
        text: draftText,
        ...(identityChanged
          ? { personId: draftPersonId }
          : editing.personId
            ? {}
            : { person: draftPerson.trim() || '未知' }),
        expectedVersion: editing.version,
      });
      setEditing(null);
      setRevision((value) => value + 1);
      onChanged();
    } catch (cause) {
      setSaveError(voiceError(cause));
    } finally {
      setSaving(false);
    }
  };

  const retry = async () => {
    if (!id) return;
    setRetrying(true);
    try {
      await voiceApi.retry(id);
      setRevision((value) => value + 1);
      onChanged();
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setRetrying(false);
    }
  };

  const loadLatestEdit = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      const latest = await voiceApi.detail(editing.recordingId);
      const utterance = latest.utterances.find((item) => item.id === editing.id);
      if (!utterance) throw new Error('这句话已不存在，请先复制并保留当前草稿。');
      setDetails((current) =>
        current.map((item) => (item.recording.id === latest.recording.id ? latest : item))
      );
      setEditing(utterance);
      setLatestText(`${utterance.person || '未知'}：${utterance.text}`);
      setSaveError('');
    } catch (cause) {
      setSaveError(voiceError(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Drawer
        title={
          playback.recordings.length &&
          playback.recordings.every((item) => item.cameraId === playback.recordings[0].cameraId)
            ? `${playback.recordings[0].cameraName} · 原话与回听`
            : '对话原文与录音'
        }
        open={Boolean(id)}
        onClose={onClose}
        size={mobile ? '100%' : 720}
        extra={
          <Button
            icon={<ReloadOutlined />}
            aria-label="重新加载录音"
            disabled={loading}
            onClick={() => setRevision((value) => value + 1)}
          />
        }
        footer={
          playback.recordings.length > 0 ? (
            <Flex vertical role="region" aria-label="对话播放器">
              <VoiceConversationPlayer
                key={recordingKey}
                recordings={playback.recordings}
                seekRequest={seekRequest}
                onPosition={onPlaybackPosition}
              />
            </Flex>
          ) : undefined
        }
      >
        <Flex vertical gap={token.margin}>
          {playback.recordings.length > 0 && (
            <Typography.Text type="secondary">
              {voiceDate(playback.recordings[0].startedAt)} · {voiceDuration(playback.duration)}
            </Typography.Text>
          )}
          {loading && (
            <Flex justify="center">
              <Spin aria-label={playback.recordings.length ? '正在加载原话' : '正在加载录音'} />
            </Flex>
          )}
          {error && <Alert type="error" showIcon title={error} />}
          {detail && (
            <>
              {detail.recording.error && (
                <Alert type="warning" showIcon title={detail.recording.error} />
              )}
              {['submission_unknown', 'result_unknown'].includes(detail.recording.state) && (
                <Alert
                  type="warning"
                  showIcon
                  title="请核对原云端任务及识别结果；当前不能直接重试。"
                />
              )}
              {['failed', 'upload_failed'].includes(detail.recording.state) && (
                <Button loading={retrying} onClick={() => void retry()}>
                  重试识别
                </Button>
              )}
              {!conversation.utterances.length && (
                <Empty
                  description="暂无转写文本；录音保存后可等待识别。"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                />
              )}
              <Flex vertical gap={token.marginSM}>
                {conversation.utterances.map(({ recording, utterance, start }) => {
                  const person = people.find((item) => item.id === utterance.personId);
                  const name = (person?.name ?? utterance.person).trim();
                  const known = Boolean(name && name !== '未知');
                  const active = activeUtteranceId === utterance.id;
                  const background = active ? token.colorPrimaryBg : token.colorBgLayout;
                  // Identity colors are user-selected data, keyed by stable person ID.
                  const color = voiceIdentityColor(person?.color, background);
                  return (
                    <Flex
                      key={utterance.id}
                      className="voice-chat-message"
                      align="start"
                      gap={token.marginSM}
                    >
                      <Avatar
                        shape="square"
                        size={token.controlHeight}
                        icon={known ? undefined : <UserOutlined />}
                        aria-label={known ? name : '未标记说话人'}
                        style={{
                          flexShrink: 0,
                          background: token.colorFillSecondary,
                          color:
                            voiceIdentityColor(person?.color, token.colorBgContainer) ??
                            token.colorTextSecondary,
                        }}
                      >
                        {known ? Array.from(name)[0].toLocaleUpperCase() : undefined}
                      </Avatar>
                      <Flex vertical gap={token.marginXXS} style={{ minWidth: 0, flex: 1 }}>
                        {known && (
                          <Typography.Text
                            type="secondary"
                            style={{ fontSize: token.fontSizeSM, lineHeight: token.lineHeightSM }}
                          >
                            {name}
                          </Typography.Text>
                        )}
                        <Flex align="center" gap={token.marginXS} style={{ minWidth: 0 }}>
                          <Dropdown
                            trigger={['contextMenu']}
                            autoFocus
                            open={contextUtteranceId === utterance.id}
                            onOpenChange={(open) =>
                              setContextUtteranceId(open ? utterance.id : null)
                            }
                            menu={{
                              items: [{ key: 'edit', icon: <EditOutlined />, label: '修正原文' }],
                              onClick: () => edit(utterance),
                            }}
                          >
                            <Typography.Paragraph
                              className="voice-chat-bubble"
                              tabIndex={0}
                              aria-label="对话原文"
                              aria-haspopup="menu"
                              aria-expanded={contextUtteranceId === utterance.id}
                              onKeyDown={(event) => {
                                if (
                                  event.key === 'ContextMenu' ||
                                  (event.shiftKey && event.key === 'F10')
                                ) {
                                  event.preventDefault();
                                  setContextUtteranceId(utterance.id);
                                } else if (event.key === 'Escape') {
                                  setContextUtteranceId(null);
                                }
                              }}
                              style={{
                                minWidth: 0,
                                maxWidth: '100%',
                                width: 'fit-content',
                                margin: 0,
                                padding: `${token.paddingXS}px ${token.paddingSM}px`,
                                borderRadius: token.borderRadiusLG,
                                background,
                                whiteSpace: 'pre-wrap',
                                overflowWrap: 'anywhere',
                                color,
                              }}
                            >
                              {utterance.displayText ?? utterance.text}
                            </Typography.Paragraph>
                          </Dropdown>
                          <Space
                            className="voice-chat-message-actions"
                            size={0}
                            style={{ flexShrink: 0 }}
                          >
                            <Button
                              type="text"
                              size="small"
                              icon={<PlayCircleOutlined />}
                              aria-label="播放这句话"
                              onClick={() => void loadAudio(start)}
                            >
                              播放
                            </Button>
                            {onAnnotate && (
                              <Button
                                type="text"
                                size="small"
                                icon={<UserSwitchOutlined />}
                                aria-label="标记这句话"
                                onClick={() => onAnnotate(recording, utterance)}
                              >
                                标记
                              </Button>
                            )}
                          </Space>
                        </Flex>
                      </Flex>
                    </Flex>
                  );
                })}
              </Flex>
            </>
          )}
        </Flex>
      </Drawer>
      <Modal
        title="修正这句话"
        open={Boolean(editing)}
        onCancel={() => {
          if (!saving) setEditing(null);
        }}
        onOk={() => void save()}
        okText="保存修正"
        cancelText="取消"
        confirmLoading={saving}
        mask={{ closable: !saving }}
      >
        <Flex vertical gap={token.margin}>
          <label htmlFor="voice-edit-person">
            说话人
            <Select
              id="voice-edit-person"
              aria-label="修正说话人"
              style={{ width: '100%' }}
              value={draftPersonId ?? 'unknown'}
              options={[
                { value: 'unknown', label: '未知' },
                ...people.map((person) => ({ value: person.id, label: person.name })),
              ]}
              onChange={(value) => {
                setDraftPersonId(value === 'unknown' ? null : value);
                setIdentityChanged(true);
              }}
            />
          </label>
          <label htmlFor="voice-edit-text">
            文本
            <Input.TextArea
              id="voice-edit-text"
              aria-label="修正文本"
              value={draftText}
              autoSize={{ minRows: 4, maxRows: 12 }}
              maxLength={20000}
              onChange={(event) => setDraftText(event.target.value)}
            />
          </label>
          {saveError && (
            <Alert
              type="error"
              showIcon
              title={saveError}
              action={
                <Button size="small" loading={saving} onClick={() => void loadLatestEdit()}>
                  加载最新版本，保留草稿
                </Button>
              }
            />
          )}
          {latestText !== null && (
            <Alert
              type="info"
              showIcon
              title="已加载最新版本，请核对后保存。"
              description={latestText}
            />
          )}
        </Flex>
      </Modal>
    </>
  );
}
