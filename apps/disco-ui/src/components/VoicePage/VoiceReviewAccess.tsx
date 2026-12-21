import type { VoiceReviewRequest } from '@disco/core/types';
import { Alert, Button, Card, Drawer, Empty, Flex, Space, Spin, Typography, theme } from 'antd';
import { type ReactNode, useEffect, useState } from 'react';
import { voiceApi, voiceError } from './voiceApi';

function ReviewRequest({
  request,
  onChanged,
}: {
  request: VoiceReviewRequest;
  onChanged: () => void;
}) {
  const { token } = theme.useToken();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const decide = async (approved: boolean) => {
    setBusy(true);
    setError('');
    try {
      await voiceApi.decideReviewAccess(request.id, approved);
      onChanged();
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card size="small">
      <Flex vertical gap={token.marginSM}>
        <Typography.Text strong>回看语音档案</Typography.Text>
        <Space wrap>
          {request.decisions.map((decision) => (
            <Typography.Text key={decision.userId}>
              {decision.name}：
              {decision.approved === true
                ? '已同意'
                : decision.approved === false
                  ? '已拒绝'
                  : '待同意'}
            </Typography.Text>
          ))}
        </Space>
        {error && <Alert type="error" showIcon title={error} />}
        {request.status === 'pending' && request.canApprove && (
          <Space>
            <Button
              type="primary"
              disabled={busy || request.myDecision === true}
              loading={busy}
              onClick={() => void decide(true)}
            >
              {request.myDecision === true ? '已同意' : '同意回看'}
            </Button>
            <Button danger disabled={busy} onClick={() => void decide(false)}>
              拒绝
            </Button>
          </Space>
        )}
        {request.status === 'approved' && request.canApprove && (
          <Button danger loading={busy} onClick={() => void decide(false)}>
            结束回看
          </Button>
        )}
        {request.status === 'rejected' && (
          <Typography.Text type="secondary">已拒绝</Typography.Text>
        )}
        {request.status === 'revoked' && <Typography.Text type="secondary">已撤回</Typography.Text>}
      </Flex>
    </Card>
  );
}

export function VoiceReviewInbox({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { token } = theme.useToken();
  const [items, setItems] = useState<VoiceReviewRequest[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Decisions explicitly refresh the inbox.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setLoading(true);
    const load = async () => {
      try {
        const result = await voiceApi.reviewAccess(controller.signal);
        if (!controller.signal.aborted) {
          setItems(result.items);
          setError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(voiceError(cause));
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          timer = setTimeout(() => void load(), 5000);
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, revision]);
  return (
    <Drawer title="回看审批" open={open} onClose={onClose} size={560} destroyOnHidden>
      <Flex vertical gap={token.margin}>
        {loading && <Spin aria-label="正在加载回看审批" />}
        {error && <Alert type="error" showIcon title={error} />}
        {!loading && !error && !items.length && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无回看申请" />
        )}
        {items.map((request) => (
          <ReviewRequest
            key={request.id}
            request={request}
            onChanged={() => setRevision((value) => value + 1)}
          />
        ))}
      </Flex>
    </Drawer>
  );
}

/** One shared replay entrance; recordings never need another application. */
export function VoiceReviewGate({
  activationKey,
  onClose,
  children,
  inline = false,
}: {
  activationKey: string | null;
  onClose: () => void;
  children: ReactNode;
  inline?: boolean;
}) {
  const { token } = theme.useToken();
  const key = activationKey ?? '';
  const [state, setState] = useState<{
    key: string;
    approved: boolean;
    request: VoiceReviewRequest | null;
  } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each visible entrance checks the shared server-side gate again.
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setError('');
    const load = async () => {
      try {
        const access = await voiceApi.checkReviewAccess(controller.signal);
        const requests = access.approved
          ? []
          : (await voiceApi.reviewAccess(controller.signal)).items;
        const request =
          requests.find((item) => item.scope === 'entry' && item.status === 'pending') ?? null;
        if (!controller.signal.aborted) {
          setState({ key, approved: access.approved, request });
          setError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setState({ key, approved: false, request: null });
          setError(voiceError(cause));
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void load(), 5000);
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, revision]);
  if (!key) return null;
  const current = state?.key === key ? state : null;
  if (current?.approved) return children;
  const request = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await voiceApi.requestReviewAccess();
      setState({ key, approved: false, request: result });
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(voiceError(cause));
    } finally {
      setBusy(false);
    }
  };
  const content = (
    <Flex vertical gap={token.margin}>
      {!current && !error && <Spin aria-label="正在核对回看权限" />}
      {error && <Alert type="error" showIcon title={error} />}
      {current?.request ? (
        <ReviewRequest
          request={current.request}
          onChanged={() => setRevision((value) => value + 1)}
        />
      ) : (
        current &&
        !error && (
          <Button type="primary" loading={busy} onClick={() => void request()}>
            申请回看
          </Button>
        )
      )}
    </Flex>
  );
  return inline ? (
    content
  ) : (
    <Drawer title="回看审批" open onClose={onClose} size={560}>
      {content}
    </Drawer>
  );
}
