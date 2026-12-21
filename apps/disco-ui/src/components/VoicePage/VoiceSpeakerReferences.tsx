import { DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import type { VoiceSpeakerReferences as ReferenceList } from '@disco/core/types';
import { Alert, Button, Empty, Flex, List, Popconfirm, Spin, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { VoiceReferencePreview } from './VoiceReferencePreview';
import { voiceApi, voiceDate, voiceDuration, voiceError } from './voiceApi';

export function VoiceSpeakerReferences({
  speakerId,
  version,
  onChanged,
}: {
  speakerId: string;
  version: number;
  onChanged: () => void;
}) {
  const { token } = theme.useToken();
  const [data, setData] = useState<ReferenceList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Profile versions and explicit refresh invalidate the reference list.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void voiceApi
      .speakerReferences(speakerId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(voiceError(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [speakerId, version, refresh]);
  const remove = async (sampleId: string) => {
    if (!data) return;
    setDeleting(sampleId);
    setError('');
    if (active === sampleId) setActive(null);
    try {
      const speaker = await voiceApi.deleteSpeakerReference(
        speakerId,
        sampleId,
        data.speaker.version
      );
      setData(
        (value) =>
          value && { speaker, items: value.items.filter((sample) => sample.id !== sampleId) }
      );
      onChanged();
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setDeleting(null);
    }
  };
  return (
    <Flex vertical gap={token.marginSM}>
      {loading && !data && <Spin aria-label="正在加载参考音频" />}
      {error && (
        <Alert
          type="error"
          showIcon
          title={error}
          action={
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => setRefresh((value) => value + 1)}
            >
              刷新
            </Button>
          }
        />
      )}
      {data?.items.length === 0 && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无参考音频" />
      )}
      {data && data.items.length > 0 && (
        <List
          dataSource={data?.items ?? []}
          locale={{ emptyText: null }}
          renderItem={(sample) => (
            <List.Item
              actions={[
                <Popconfirm
                  key="delete"
                  title="删除这段声纹参考？"
                  description="原始录音保留。"
                  okText="删除参考"
                  cancelText="取消"
                  disabled={Boolean(loading || deleting || error)}
                  onConfirm={() => remove(sample.id)}
                >
                  <Button
                    danger
                    type="text"
                    icon={<DeleteOutlined />}
                    aria-label={`删除参考音频 ${voiceDate(sample.recordedAt)}`}
                    disabled={Boolean(loading || deleting || error)}
                    loading={deleting === sample.id}
                  />
                </Popconfirm>,
              ]}
            >
              <Flex vertical gap={token.marginXS} style={{ flex: 1, minWidth: 0 }}>
                <Typography.Text>
                  {voiceDate(sample.recordedAt)} · {sample.cameraName} ·{' '}
                  {voiceDuration(sample.endSeconds - sample.startSeconds)}
                </Typography.Text>
                <VoiceReferencePreview
                  requireConsent
                  recordingId={sample.recordingId}
                  startSeconds={sample.startSeconds}
                  endSeconds={sample.endSeconds}
                  active={active === sample.id}
                  onActivate={() => setActive(sample.id)}
                  disabled={Boolean(loading || deleting)}
                />
              </Flex>
            </List.Item>
          )}
        />
      )}
    </Flex>
  );
}
