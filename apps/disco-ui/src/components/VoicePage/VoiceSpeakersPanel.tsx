import { DeleteOutlined, DownOutlined, ReloadOutlined, UpOutlined } from '@ant-design/icons';
import type { VoiceSpeaker, VoiceSpeakers } from '@disco/core/types';
import {
  Alert,
  Button,
  Card,
  ColorPicker,
  Empty,
  Flex,
  Popconfirm,
  Space,
  Spin,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { VoiceSpeakerReferences } from './VoiceSpeakerReferences';
import { voiceApi, voiceError } from './voiceApi';

export function VoiceSpeakersPanel({
  refreshKey,
  onChanged,
}: {
  refreshKey: number;
  onChanged: () => void;
}) {
  const { token } = theme.useToken();
  const [speakers, setSpeakers] = useState<VoiceSpeakers | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [colors, setColors] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const update = useCallback(() => setRefresh((value) => value + 1), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit refreshes reload versions while preserving color drafts.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void voiceApi
      .speakers(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setSpeakers(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setLoadError(voiceError(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refresh, refreshKey]);

  const mutate = async (person: VoiceSpeaker, action: 'color' | 'delete') => {
    setSavingId(person.id);
    setError('');
    setSaved('');
    try {
      if (action === 'color') {
        await voiceApi.updateSpeakerColor(person.id, {
          expectedVersion: person.version,
          color: colors[person.id] ?? person.color,
        });
        setColors((value) => {
          const next = { ...value };
          delete next[person.id];
          return next;
        });
        setSaved(`已保存「${person.name}」的文字颜色。`);
      } else {
        await voiceApi.deleteSpeaker(person.id, person.version);
        setSaved(`已删除「${person.name}」的声纹模板。`);
      }
      update();
      onChanged();
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <Card
      size="small"
      title="已标注人物"
      extra={
        <Button
          icon={<ReloadOutlined />}
          aria-label="刷新人物列表"
          onClick={update}
          loading={loading}
        >
          刷新
        </Button>
      }
    >
      <Flex vertical gap={token.marginSM}>
        {loading && !speakers && <Spin aria-label="正在加载人物" />}
        {loadError && <Alert type="error" showIcon title={loadError} />}
        {error && <Alert type="error" showIcon title={error} />}
        {saved && <Alert type="success" showIcon title={saved} />}
        {speakers?.items.length === 0 && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="尚无已标注人物，在录音或原话旁点击“标注人物”。"
          />
        )}
        {speakers?.items.map((person) => (
          <Card key={person.id} size="small">
            <Flex justify="space-between" align="center" gap={token.marginSM} wrap>
              <Flex vertical gap={token.marginXXS} style={{ minWidth: 0, flex: '1 1 140px' }}>
                <Typography.Text strong style={{ overflowWrap: 'anywhere' }}>
                  {person.name}
                </Typography.Text>
                <Button
                  type="text"
                  size="small"
                  icon={expandedId === person.id ? <UpOutlined /> : <DownOutlined />}
                  aria-label={`管理${person.name}的参考音频`}
                  aria-expanded={expandedId === person.id}
                  onClick={() => setExpandedId((value) => (value === person.id ? null : person.id))}
                  style={{ alignSelf: 'flex-start' }}
                >
                  {person.sampleCount} 段参考音频
                </Button>
              </Flex>
              <Space wrap>
                <ColorPicker
                  value={colors[person.id] ?? person.color}
                  format="hex"
                  disabledAlpha
                  disabled={Boolean(loadError || loading || savingId)}
                  onChange={(color) =>
                    setColors((value) => ({ ...value, [person.id]: color.toHexString() }))
                  }
                >
                  <Button aria-label={`设置${person.name}的颜色`}>
                    <Space size="small">
                      <span
                        aria-hidden="true"
                        style={{
                          display: 'inline-block',
                          width: token.sizeSM,
                          height: token.sizeSM,
                          borderRadius: token.borderRadiusSM,
                          background: colors[person.id] ?? person.color,
                        }}
                      />
                      颜色
                    </Space>
                  </Button>
                </ColorPicker>
                {colors[person.id] && colors[person.id] !== person.color && (
                  <Button
                    aria-label={`保存${person.name}的颜色`}
                    loading={savingId === person.id}
                    disabled={Boolean(loadError || loading || savingId)}
                    onClick={() => void mutate(person, 'color')}
                  >
                    保存颜色
                  </Button>
                )}
                <Popconfirm
                  title={`删除「${person.name}」的声纹模板？`}
                  description="原录音与手动姓名保留，自动匹配的姓名会恢复为未知。"
                  okText="删除声纹"
                  cancelText="取消"
                  onConfirm={() => mutate(person, 'delete')}
                  disabled={Boolean(loadError || loading || savingId)}
                >
                  <Button
                    danger
                    icon={<DeleteOutlined />}
                    loading={savingId === person.id}
                    disabled={Boolean(loadError || loading || savingId)}
                    aria-label={`删除${person.name}的声纹`}
                  >
                    删除
                  </Button>
                </Popconfirm>
              </Space>
            </Flex>
            {expandedId === person.id && (
              <Flex vertical style={{ marginTop: token.marginSM }}>
                <VoiceSpeakerReferences
                  speakerId={person.id}
                  version={person.version}
                  onChanged={() => {
                    update();
                    onChanged();
                  }}
                />
              </Flex>
            )}
          </Card>
        ))}
      </Flex>
    </Card>
  );
}
