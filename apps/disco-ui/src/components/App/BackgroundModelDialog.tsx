import type { BackgroundModelNotice, DiscoClient } from '@disco-live/client';
import { Button, Modal, Select, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';

export function BackgroundModelDialog({ client }: { client: DiscoClient }) {
  const [notice, setNotice] = useState<BackgroundModelNotice>();
  const [choice, setChoice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [deferred, setDeferred] = useState<string[]>([]);
  const { token } = theme.useToken();

  useEffect(() => {
    if (notice) return;
    let disposed = false,
      loading = false;
    const check = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const next = (await client.service('background-models').find()).find(
          (item) => !deferred.includes(item.revision)
        );
        if (!disposed && next) {
          setNotice(next);
          setChoice(next.active ?? undefined);
          setError(false);
        }
      } catch {
        // Losing the connection must never dismiss an unacknowledged switch.
      } finally {
        loading = false;
      }
    };
    void check();
    const interval = window.setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    return () => {
      disposed = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', check);
    };
  }, [client, notice, deferred]);

  if (!notice) return null;
  const current = notice;
  const dismiss = () => {
    setDeferred((old) => [...old, current.revision]);
    setNotice(undefined);
  };
  const save = async () => {
    if (!choice || saving) return;
    setSaving(true);
    try {
      await client
        .service('background-models')
        .patch(current.job, { revision: current.revision, model: choice });
      dismiss();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  const choices = Array.from(
    new Set([...(current.active ? [current.active] : []), ...current.options])
  );
  return (
    <Modal
      open
      centered
      width={456}
      title={current.active ? '已切换备用模型' : '后台模型不可用'}
      closable={!saving}
      mask={{ closable: false }}
      keyboard={!saving}
      onCancel={dismiss}
      footer={[
        <Button key="later" disabled={saving} onClick={dismiss}>
          稍后处理
        </Button>,
        <Button key="save" type="primary" disabled={!choice} loading={saving} onClick={save}>
          {choice === current.active ? '保留当前模型' : '保存更改'}
        </Button>,
      ]}
    >
      <div
        style={{
          display: 'grid',
          gap: token.marginSM,
          paddingBlock: token.paddingSM,
          overflowWrap: 'anywhere',
        }}
      >
        <div>
          <Typography.Text strong>{current.label}</Typography.Text> 使用的{' '}
          {current.failed.join('、')} 已不可用。
          {current.active ? (
            <>
              Disco 已自动切换到 <Typography.Text strong>{current.active}</Typography.Text>。
            </>
          ) : (
            '备用模型也暂时无法使用，请选择其他模型。'
          )}
        </div>
        <label htmlFor="disco-background-model">后续使用的模型</label>
        <Select
          id="disco-background-model"
          value={choice}
          placeholder="选择模型"
          options={choices.map((value) => ({ value, label: value }))}
          onChange={setChoice}
          style={{ width: '100%' }}
        />
        <Typography.Text type="secondary">
          仅影响{current.label}，思考深度保持 {current.effort}。聊天模型不变。
        </Typography.Text>
        {error && (
          <Typography.Text role="alert" type="danger">
            保存失败，请检查连接后重试。
          </Typography.Text>
        )}
      </div>
    </Modal>
  );
}
