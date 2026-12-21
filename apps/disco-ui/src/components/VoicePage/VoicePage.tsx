import {
  ArrowLeftOutlined,
  MoreOutlined,
  ReloadOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import type {
  VoiceRecording,
  VoiceRecordingFilters,
  VoiceRecordingList,
  VoiceSpeaker,
  VoiceStatus,
} from '@disco/core/types';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Flex,
  Input,
  Pagination,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { VoiceActivityCalendar } from './VoiceActivityCalendar';
import { VoiceAnnotationModal, type VoiceAnnotationTarget } from './VoiceAnnotationModal';
import { VoiceCameraControl } from './VoiceCameraControl';
import { VoiceDailySummaryCard, voiceShanghaiDate } from './VoiceDailySummaryCard';
import { VoiceRecordingDrawer } from './VoiceRecordingDrawer';
import { VoiceReviewGate, VoiceReviewInbox } from './VoiceReviewAccess';
import { VoiceSpeakersPanel } from './VoiceSpeakersPanel';
import { VoiceTopicSearch } from './VoiceTopicSearch';
import { voiceApi, voiceDate, voiceDuration, voiceError, voiceState, voiceTime } from './voiceApi';
import { groupVoiceConversations } from './voiceConversations';

export function VoicePage({ mobile, onGoHome }: { mobile?: boolean; onGoHome: () => void }) {
  const { token } = theme.useToken();
  const today = voiceShanghaiDate();
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [checking, setChecking] = useState(true);
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [date, setDate] = useState(today);
  const [archiveTab, setArchiveTab] = useState('timeline');
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<VoiceRecordingList | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [selected, setSelected] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get('recording')
  );
  const [selectedSeconds, setSelectedSeconds] = useState<number | undefined>();
  const [playlist, setPlaylist] = useState<VoiceRecording[]>([]);
  const [manageOpen, setManageOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [manageTab, setManageTab] = useState('people');
  const [annotation, setAnnotation] = useState<VoiceAnnotationTarget | null>(null);
  const [people, setPeople] = useState<VoiceSpeaker[]>([]);
  const enabled = status?.enabled === true;
  const validDate = /^\d{4}-\d{2}-\d{2}$/u.test(date) && date <= today;
  const update = useCallback(() => setRefresh((value) => value + 1), []);
  const openRecording = (id: string, seconds?: number) => {
    setPlaylist([]);
    setSelected(id);
    setSelectedSeconds(seconds);
  };
  const filters = useMemo<VoiceRecordingFilters>(
    () => ({
      date_from: date,
      date_to: date,
      q: keyword || undefined,
      has_text: true,
      limit: 100,
      offset: 0,
    }),
    [date, keyword]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh restarts the status poll after a command or correction.
  useEffect(() => {
    let controller: AbortController;
    let timer: number | undefined;
    let cancelled = false;
    const load = () => {
      if (cancelled) return;
      controller = new AbortController();
      const current = controller;
      setChecking(true);
      void voiceApi
        .status(current.signal)
        .then((value) => {
          if (!current.signal.aborted) {
            setStatus(value);
            setStatusError('');
            setLastChecked(new Date().toISOString());
          }
        })
        .catch((cause) => {
          if (!current.signal.aborted) setStatusError(voiceError(cause));
        })
        .finally(() => {
          if (!current.signal.aborted) {
            setChecking(false);
            // Let the NAS request finish or time out before scheduling another poll.
            timer = window.setTimeout(load, 10_000);
          }
        });
    };
    load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller?.abort();
    };
  }, [refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh reloads the shared daily scope after edits.
  useEffect(() => {
    setList(null);
    if (!enabled || !validDate) return;
    const controller = new AbortController();
    setListLoading(true);
    setListError('');
    const loadDay = async () => {
      const first = await voiceApi.list(filters, controller.signal);
      const recordings = new Map(first.items.map((item) => [item.id, item]));
      let offset = first.items.length;
      while (offset < first.total && !controller.signal.aborted) {
        const batch = await voiceApi.list({ ...filters, offset }, controller.signal);
        if (!batch.items.length) break;
        for (const item of batch.items) recordings.set(item.id, item);
        offset += batch.items.length;
      }
      return { ...first, items: [...recordings.values()], total: recordings.size };
    };
    void loadDay()
      .then((value) => {
        if (!controller.signal.aborted) setList(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setListError(voiceError(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setListLoading(false);
      });
    return () => controller.abort();
  }, [enabled, validDate, filters, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Annotation or color changes refresh the identity palette.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void voiceApi
      .speakers(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setPeople(value.items);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPeople([]);
      });
    return () => controller.abort();
  }, [enabled, refresh]);

  const exportText = async (format: 'txt' | 'jsonl') => {
    setExporting(true);
    setExportError('');
    try {
      await voiceApi.export(format, filters);
    } catch (cause) {
      setExportError(voiceError(cause));
    } finally {
      setExporting(false);
    }
  };
  const conversations = useMemo(() => groupVoiceConversations(list?.items ?? []), [list]);
  const recordingFiles = (
    <Flex vertical gap={token.margin}>
      <Flex justify="flex-end" gap={token.marginSM} wrap>
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'txt', label: '导出 TXT', disabled: exporting || !list?.total },
              { key: 'jsonl', label: '导出 JSONL', disabled: exporting || !list?.total },
            ],
            onClick: ({ key }) => void exportText(key === 'txt' ? 'txt' : 'jsonl'),
          }}
        >
          <Button icon={<MoreOutlined />} aria-label="录音更多操作" loading={exporting}>
            更多
          </Button>
        </Dropdown>
      </Flex>
      <Input.Search
        aria-label="筛选当天原话"
        placeholder="筛选当天原话（关键词）"
        value={keywordDraft}
        allowClear
        onChange={(event) => {
          setKeywordDraft(event.target.value);
          if (!event.target.value) {
            setKeyword('');
            setPage(1);
          }
        }}
        onSearch={(value) => {
          setKeyword(value.trim());
          setPage(1);
        }}
      />
      {(listError || exportError) && (
        <Alert type="error" showIcon title={listError || exportError} />
      )}
      {listLoading ? (
        <Spin aria-label="正在读取录音" />
      ) : !conversations.length ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这一天还没有谈话文字" />
      ) : (
        conversations.slice((page - 1) * 20, page * 20).map((conversation) => {
          const roomRecordings = new Map<string, VoiceRecording[]>();
          for (const recording of conversation.recordings) {
            const room = roomRecordings.get(recording.cameraId) ?? [];
            room.push(recording);
            roomRecordings.set(recording.cameraId, room);
          }
          return (
            <Flex
              key={conversation.id}
              justify="space-between"
              align="center"
              gap={token.marginSM}
              wrap
              style={{
                paddingBlock: token.paddingSM,
                borderBottom: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
              }}
            >
              <Space wrap>
                <Typography.Text strong>
                  {voiceTime(conversation.startAt)}
                  {voiceTime(conversation.endAt) !== voiceTime(conversation.startAt)
                    ? `–${voiceTime(conversation.endAt)}`
                    : ''}
                  {' · '}
                  {conversation.cameraNames.join('、')}
                </Typography.Text>
                <Typography.Text type="secondary">
                  {voiceDuration(conversation.durationSeconds)}
                </Typography.Text>
              </Space>
              <Space wrap>
                {[...roomRecordings.entries()].map(([cameraId, recordings]) => (
                  <Button
                    key={cameraId}
                    autoInsertSpace={false}
                    onClick={() => {
                      setPlaylist(recordings);
                      setSelected(recordings[0].id);
                      setSelectedSeconds(undefined);
                    }}
                  >
                    {recordings[0].cameraName}
                  </Button>
                ))}
              </Space>
            </Flex>
          );
        })
      )}
      {conversations.length > 20 && (
        <Pagination
          current={page}
          pageSize={20}
          total={conversations.length}
          showSizeChanger={false}
          size={mobile ? 'small' : undefined}
          onChange={setPage}
        />
      )}
    </Flex>
  );

  return (
    <div
      style={{
        height: '100%',
        overflowY: 'auto',
        background: token.colorBgLayout,
        padding: mobile ? token.paddingSM : token.paddingLG,
      }}
    >
      <Flex vertical gap={token.margin} style={{ maxWidth: 960, margin: '0 auto' }}>
        <Flex justify="space-between" align="center" gap={token.marginSM}>
          <Space>
            <Button icon={<ArrowLeftOutlined />} onClick={onGoHome} aria-label="返回首页" />
            <Typography.Title level={mobile ? 4 : 3} style={{ margin: 0 }}>
              语音档案
            </Typography.Title>
          </Space>
          <Space>
            <Button disabled={!enabled} onClick={() => setReviewOpen(true)}>
              回看审批
            </Button>
            <Button
              icon={<SettingOutlined />}
              aria-label="管理语音档案"
              onClick={() => {
                setManageTab('people');
                setManageOpen(true);
              }}
              disabled={!enabled}
            >
              管理
            </Button>
          </Space>
        </Flex>
        {statusError && (
          <Alert type="warning" showIcon title="NAS 连接暂时不可用，正在自动重连。" />
        )}
        {checking && !status && (
          <Flex justify="center">
            <Spin aria-label="正在连接语音档案" />
          </Flex>
        )}
        {status && !status.enabled && (
          <Alert type="info" showIcon title="语音档案尚未开放" description={status.message} />
        )}
        {status?.enabled && (
          <VoiceTopicSearch
            onOpenRecording={openRecording}
            onOpenConversation={(recordings, id, seconds) => {
              setPlaylist(recordings);
              setSelected(id);
              setSelectedSeconds(seconds);
            }}
          >
            <Card size="small">
              <Flex gap={token.marginLG} wrap>
                {status.cameras.map((camera) => (
                  <VoiceCameraControl
                    key={camera.id}
                    camera={camera}
                    connected={!statusError}
                    captureAvailable={status.capabilities.capture}
                    onRefresh={update}
                  />
                ))}
              </Flex>
            </Card>
            <Card size="small">
              <Flex vertical gap={token.margin}>
                <VoiceActivityCalendar
                  date={date}
                  refreshKey={refresh}
                  onChange={(day) => {
                    setDate(day);
                    setPage(1);
                  }}
                />
                <Tabs
                  activeKey={archiveTab}
                  onChange={setArchiveTab}
                  items={[
                    {
                      key: 'timeline',
                      label: date === today ? '今天的谈话' : '谈话时间线',
                      children: <VoiceDailySummaryCard date={date} refreshKey={refresh} />,
                    },
                    {
                      key: 'files',
                      label: '录音文件',
                      children: (
                        <VoiceReviewGate
                          activationKey={archiveTab === 'files' ? 'files' : null}
                          inline
                          onClose={() => setArchiveTab('timeline')}
                        >
                          {recordingFiles}
                        </VoiceReviewGate>
                      ),
                    },
                  ]}
                />
              </Flex>
            </Card>
          </VoiceTopicSearch>
        )}
      </Flex>
      <Drawer
        title="语音档案管理"
        open={manageOpen}
        onClose={() => setManageOpen(false)}
        size={mobile ? '100%' : 640}
        destroyOnHidden
      >
        {status?.enabled && (
          <Tabs
            activeKey={manageTab}
            onChange={setManageTab}
            items={[
              {
                key: 'people',
                label: '人物声纹',
                children: <VoiceSpeakersPanel refreshKey={refresh} onChanged={update} />,
              },
              {
                key: 'runtime',
                label: '运行状态',
                children: (
                  <Flex vertical gap={token.margin}>
                    <Descriptions
                      column={1}
                      size="small"
                      items={[
                        {
                          key: 'nas',
                          label: 'NAS',
                          children: statusError ? '连接待确认' : '已连接',
                        },
                        {
                          key: 'asr',
                          label: '语音转写',
                          children: status.capabilities.asr ? '已开启' : '已暂停',
                        },
                        {
                          key: 'speaker',
                          label: '本地人物匹配',
                          children: status.capabilities.speakerMatching ? '就绪' : '准备中',
                        },
                        {
                          key: 'usage',
                          label: '今日提交音频',
                          children: `${Math.round(status.usage.submittedSeconds / 60)} 分钟`,
                        },
                        { key: 'checked', label: '最近更新', children: voiceDate(lastChecked) },
                        ...status.cameras.map((camera) => ({
                          key: camera.id,
                          label: camera.name,
                          children: camera.error || voiceState(camera.state),
                        })),
                      ]}
                    />
                    <Space wrap>
                      {Object.entries(status.queue)
                        .filter(([, count]) => count > 0)
                        .map(([state, count]) => (
                          <Tag key={state}>
                            {voiceState(state)} {count}
                          </Tag>
                        ))}
                    </Space>
                    <Button icon={<ReloadOutlined />} onClick={update} loading={checking}>
                      刷新连接
                    </Button>
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Drawer>
      <VoiceReviewInbox open={reviewOpen} onClose={() => setReviewOpen(false)} />
      <VoiceReviewGate activationKey={enabled ? selected : null} onClose={() => setSelected(null)}>
        <VoiceRecordingDrawer
          id={enabled ? selected : null}
          playlist={playlist}
          initialSeconds={selectedSeconds}
          refreshKey={refresh}
          mobile={mobile}
          onClose={() => {
            setSelected(null);
            setSelectedSeconds(undefined);
            setPlaylist([]);
          }}
          onChanged={update}
          people={people}
          onAnnotate={(recording, utterance) => setAnnotation({ recording, utterance })}
        />
      </VoiceReviewGate>
      {annotation && (
        <VoiceAnnotationModal
          key={`${annotation.recording.id}:${annotation.utterance?.id ?? 'recording'}`}
          target={annotation}
          onClose={() => setAnnotation(null)}
          onChanged={update}
        />
      )}
    </div>
  );
}
