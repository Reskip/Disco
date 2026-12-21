import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type {
  VoiceRecording,
  VoiceRecordingDetail,
  VoiceSpeaker,
  VoiceSpeakerSample,
  VoiceSpeakers,
  VoiceUtterance,
} from '@disco/core/types';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Flex,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Spin,
  Typography,
  theme,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { VoiceReferencePreview } from './VoiceReferencePreview';
import { voiceApi, voiceError } from './voiceApi';

export interface VoiceAnnotationTarget {
  recording: VoiceRecording;
  utterance?: VoiceUtterance;
}

type ReferenceRange = { key: number; startSeconds: number | null; endSeconds: number | null };

export function VoiceAnnotationModal({
  target,
  onClose,
  onChanged,
}: {
  target: VoiceAnnotationTarget;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { token } = theme.useToken();
  const { recording, utterance } = target;
  const [speakers, setSpeakers] = useState<VoiceSpeakers | null>(null);
  const [detail, setDetail] = useState<VoiceRecordingDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [personId, setPersonId] = useState(utterance?.personId ?? 'new');
  const [name, setName] = useState('');
  const [addReferences, setAddReferences] = useState(!utterance);
  const [ranges, setRanges] = useState<ReferenceRange[]>([
    {
      key: 0,
      startSeconds: utterance?.startSeconds ?? 0,
      endSeconds: utterance?.endSeconds ?? Math.min(30, recording.durationSeconds),
    },
  ]);
  const rangeKey = useRef(1);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedPerson, setSavedPerson] = useState<VoiceSpeaker | null>(null);
  const patchedIds = useRef(new Set<string>());
  const [revision, setRevision] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit version reload keeps identity, ranges, and any partially saved work.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void Promise.all([
      voiceApi.speakers(controller.signal),
      voiceApi.detail(recording.id, controller.signal),
    ])
      .then(([people, value]) => {
        if (!controller.signal.aborted) {
          setSpeakers(people);
          setDetail(value);
          setError('');
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setLoadError(voiceError(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [recording.id, revision]);

  const person = speakers?.items.find((item) => item.id === personId);
  const isNew = personId === 'new';
  const reference = isNew || addReferences;
  const limit = isNew ? 20 : Math.max(0, 20 - (person?.sampleCount ?? 0));
  const validRanges =
    ranges.length > 0 &&
    ranges.every(
      (range) =>
        range.startSeconds !== null &&
        range.endSeconds !== null &&
        Number.isFinite(range.startSeconds) &&
        Number.isFinite(range.endSeconds) &&
        range.startSeconds >= 0 &&
        range.endSeconds <= recording.durationSeconds &&
        range.endSeconds > range.startSeconds
    );
  const duplicate =
    new Set(ranges.map((range) => `${range.startSeconds}:${range.endSeconds}`)).size !==
    ranges.length;
  const validReferences =
    validRanges &&
    !duplicate &&
    ranges.length <= limit &&
    ranges.every((range) => {
      const length = (range.endSeconds ?? 0) - (range.startSeconds ?? 0);
      return length >= 5 && length <= 30;
    });
  const targets = (detail?.utterances ?? []).filter((item) =>
    utterance
      ? item.id === utterance.id
      : ranges.some(
          (range) =>
            range.startSeconds !== null &&
            range.endSeconds !== null &&
            item.startSeconds >= range.startSeconds &&
            item.endSeconds <= range.endSeconds
        )
  );
  const needsConfirmation = reference || !utterance;
  const canSave =
    !loading &&
    !loadError &&
    (savedPerson ||
      ((isNew ? Boolean(name.trim()) : Boolean(person)) &&
        (reference ? Boolean(speakers?.available && validReferences) : validRanges) &&
        (!needsConfirmation || confirmed) &&
        (reference || targets.length > 0)));

  const changeRange = (key: number, field: 'startSeconds' | 'endSeconds', value: number | null) => {
    setRanges((items) =>
      items.map((item) => (item.key === key ? { ...item, [field]: value } : item))
    );
    setConfirmed(false);
    setError('');
  };

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setError('');
    try {
      let selected = savedPerson ?? person;
      if (!savedPerson) {
        const samples: VoiceSpeakerSample[] = ranges.map((range) => ({
          recordingId: recording.id,
          startSeconds: range.startSeconds ?? 0,
          endSeconds: range.endSeconds ?? 0,
        }));
        if (isNew) {
          selected = await voiceApi.enrollSpeaker({
            name: name.trim(),
            samples,
            confirmedSingleSpeaker: true,
          });
        } else if (reference && selected) {
          selected = await voiceApi.addSpeakerSamples(selected.id, {
            expectedVersion: selected.version,
            samples,
            confirmedSingleSpeaker: true,
          });
        }
        if (!selected) throw new Error('请选择一个已登记人物。');
        setSavedPerson(selected);
      }
      if (!selected) return;
      for (const item of targets) {
        if (patchedIds.current.has(item.id)) continue;
        await voiceApi.save(item.id, { expectedVersion: item.version, personId: selected.id });
        patchedIds.current.add(item.id);
      }
      onChanged();
      onClose();
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="标注人物"
      open
      onCancel={() => {
        if (!saving) onClose();
      }}
      onOk={() => void save()}
      okText={savedPerson ? '重试人物标注' : '保存标注'}
      cancelText="取消"
      okButtonProps={{ disabled: !canSave }}
      confirmLoading={saving}
      mask={{ closable: !saving }}
      destroyOnHidden
    >
      <Flex vertical gap={token.marginSM}>
        {loading && <Spin aria-label="正在加载可标注人物" />}
        {loadError && <Alert type="error" showIcon title={loadError} />}
        <label htmlFor="voice-annotate-person">
          标注给谁
          <Select
            id="voice-annotate-person"
            aria-label="选择标注人物"
            style={{ width: '100%' }}
            value={personId}
            disabled={saving || Boolean(savedPerson) || loading}
            options={[
              { value: 'new', label: '新人物' },
              ...(speakers?.items ?? []).map((item) => ({ value: item.id, label: item.name })),
            ]}
            onChange={(id) => {
              setPersonId(id);
              setConfirmed(false);
              setError('');
            }}
          />
        </label>
        {isNew && (
          <Input
            aria-label="新人物姓名"
            placeholder="输入姓名，例如 A、B"
            maxLength={100}
            value={name}
            disabled={saving || Boolean(savedPerson)}
            onChange={(event) => setName(event.target.value)}
          />
        )}
        {!isNew && (
          <Checkbox
            checked={addReferences}
            disabled={saving || Boolean(savedPerson) || !speakers?.available}
            onChange={(event) => {
              setAddReferences(event.target.checked);
              setConfirmed(false);
            }}
          >
            同时补充声纹参考
          </Checkbox>
        )}
        {reference && speakers && !speakers.available && (
          <Alert
            type="info"
            showIcon
            title="本地声纹识别尚未就绪"
            description={speakers.message || '暂时无法保存声纹参考；已有人物仍可直接标注原话。'}
          />
        )}
        {(reference || !utterance) &&
          ranges.map((range, index) => (
            <Card
              key={range.key}
              size="small"
              title={`片段 ${index + 1}`}
              extra={
                ranges.length > 1 && (
                  <Button
                    aria-label={`删除片段${index + 1}`}
                    type="text"
                    icon={<DeleteOutlined />}
                    disabled={saving || Boolean(savedPerson)}
                    onClick={() => {
                      setRanges((items) => items.filter((item) => item.key !== range.key));
                      setConfirmed(false);
                    }}
                  />
                )
              }
            >
              <Flex vertical gap={token.marginXS}>
                <Space wrap>
                  <label htmlFor={`voice-range-${range.key}-start`}>
                    起始秒数{' '}
                    <InputNumber
                      id={`voice-range-${range.key}-start`}
                      aria-label={`片段${index + 1}起始秒数`}
                      min={0}
                      max={recording.durationSeconds}
                      precision={1}
                      value={range.startSeconds}
                      disabled={saving || Boolean(savedPerson)}
                      onChange={(value) => changeRange(range.key, 'startSeconds', value)}
                    />
                  </label>
                  <label htmlFor={`voice-range-${range.key}-end`}>
                    结束秒数{' '}
                    <InputNumber
                      id={`voice-range-${range.key}-end`}
                      aria-label={`片段${index + 1}结束秒数`}
                      min={0}
                      max={recording.durationSeconds}
                      precision={1}
                      value={range.endSeconds}
                      disabled={saving || Boolean(savedPerson)}
                      onChange={(value) => changeRange(range.key, 'endSeconds', value)}
                    />
                  </label>
                </Space>
                <VoiceReferencePreview
                  recordingId={recording.id}
                  startSeconds={range.startSeconds ?? 0}
                  endSeconds={range.endSeconds ?? 0}
                  disabled={
                    range.startSeconds === null ||
                    range.startSeconds < 0 ||
                    range.startSeconds >= recording.durationSeconds
                  }
                />
              </Flex>
            </Card>
          ))}
        {reference && (
          <Button
            icon={<PlusOutlined />}
            aria-label="再加一段"
            disabled={saving || Boolean(savedPerson) || ranges.length >= limit}
            onClick={() => {
              const previous = ranges.at(-1)?.endSeconds ?? 0;
              const start = previous + 5 <= recording.durationSeconds ? previous : 0;
              setRanges((items) => [
                ...items,
                {
                  key: rangeKey.current++,
                  startSeconds: start,
                  endSeconds: Math.min(start + 30, recording.durationSeconds),
                },
              ]);
              setConfirmed(false);
            }}
          >
            再加一段
          </Button>
        )}
        {reference && !validReferences && (
          <Alert
            type="warning"
            showIcon
            title={
              duplicate
                ? '参考区间重复，请调整或删除。'
                : limit === 0
                  ? '该人物已有 20 段参考，可取消补充参考后直接标注。'
                  : '请选择录音范围内的 5–30 秒片段。'
            }
          />
        )}
        {!reference && !utterance && targets.length === 0 && !loading && (
          <Typography.Text type="secondary">此范围没有可标注的完整句子。</Typography.Text>
        )}
        {utterance && !reference && (
          <Typography.Paragraph style={{ margin: 0 }}>「{utterance.text}」</Typography.Paragraph>
        )}
        {needsConfirmation && (
          <Checkbox
            checked={confirmed}
            disabled={
              saving || Boolean(savedPerson) || (reference ? !validReferences : !validRanges)
            }
            onChange={(event) => setConfirmed(event.target.checked)}
          >
            我已回听，确认这些片段只有该人物讲话{reference ? '，并在 NAS 保存参考声纹' : ''}。
          </Checkbox>
        )}
        {savedPerson && error && (
          <Alert
            type="info"
            showIcon
            title="人物已选定，尚未完成全部原话标注。重试不会重复添加参考。"
          />
        )}
        {error && <Alert type="error" showIcon title={error} />}
        {(error || loadError) && (
          <Button disabled={saving || loading} onClick={() => setRevision((value) => value + 1)}>
            加载最新版本，保留标注草稿
          </Button>
        )}
      </Flex>
    </Modal>
  );
}
