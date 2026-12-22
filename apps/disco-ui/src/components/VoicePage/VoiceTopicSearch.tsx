import { ArrowLeftOutlined, ArrowRightOutlined, CloseCircleOutlined } from '@ant-design/icons';
import type { VoiceRecording, VoiceTopicSearchResult } from '@disco/core/types';
import { Alert, Button, Empty, Flex, Input, Space, Spin, Typography, theme } from 'antd';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { voiceApi, voiceError, voiceTime } from './voiceApi';
import { voiceTopicResults } from './voiceTopicResults';

/** Natural-language search has its own cross-date scope; the daily filters stay on the timeline. */
export function VoiceTopicSearch({
  children,
  onOpenRecording,
  onOpenConversation,
}: {
  children: ReactNode;
  onOpenRecording: (id: string, seconds: number) => void;
  onOpenConversation?: (recordings: VoiceRecording[], id: string, seconds: number) => void;
}) {
  const { token } = theme.useToken();
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<VoiceTopicSearchResult | null>(null);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const reset = () => {
    request.current?.abort();
    setSearched(false);
    setLoading(false);
    setResult(null);
    setError('');
    setQuery('');
  };
  const search = async (value: string) => {
    const text = value.trim();
    if (!text) {
      reset();
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSearched(true);
    setLoading(true);
    setResult(null);
    setError('');
    try {
      const value = await voiceApi.topicSearch(text, controller.signal);
      if (!controller.signal.aborted) setResult(value);
    } catch (cause) {
      if (!controller.signal.aborted) setError(voiceError(cause));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  const topics = voiceTopicResults(result?.items ?? []);
  const days = [...new Set(topics.map((item) => item.date))].sort().reverse();

  return (
    <Flex vertical gap={token.margin}>
      <Input.Search
        aria-label="跨日期智能检索谈话"
        placeholder="找找之前聊过的 NAS 扩容"
        enterButton={
          <Button type="primary" aria-label="查找历史谈话">
            查找
          </Button>
        }
        size="middle"
        styles={{
          input: {
            fontSize: token.fontSize,
            fontWeight: 'normal',
            fontFamily: token.fontFamily,
            lineHeight: token.lineHeight,
          },
        }}
        maxLength={500}
        allowClear={{ clearIcon: <CloseCircleOutlined aria-label="清空检索" /> }}
        loading={loading}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          if (!event.target.value) reset();
        }}
        onSearch={(value) => void search(value)}
      />
      {searched ? (
        <Flex vertical gap={token.margin}>
          <Space wrap>
            <Button type="text" icon={<ArrowLeftOutlined />} onClick={reset}>
              返回每日谈话
            </Button>
          </Space>
          {loading && (
            <Flex vertical align="center" gap={token.marginSM}>
              <Spin aria-label="正在智能查找谈话" />
            </Flex>
          )}
          {error && <Alert type="error" showIcon title={error} />}
          {result && (
            <>
              {!topics.length && (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={result.answer || '没有找到相关谈话。'}
                />
              )}
              {days.map((day) => (
                <Flex key={day} vertical gap={token.marginSM}>
                  <Typography.Title level={5} style={{ margin: 0 }}>
                    {day}
                  </Typography.Title>
                  {topics
                    .filter((item) => item.date === day)
                    .map((item) => {
                      const start = voiceTime(item.startAt);
                      const end = item.endAt ? voiceTime(item.endAt) : start;
                      const time = start === end ? start : `${start}–${end}`;
                      return (
                        <Flex
                          key={`${item.sourceIds?.join(':') ?? item.utteranceId}:${item.summary}`}
                          align="flex-start"
                          justify="space-between"
                          gap={token.margin}
                          style={{
                            paddingBlock: token.paddingSM,
                            borderBottom: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
                          }}
                        >
                          <Flex vertical gap={token.marginXS} style={{ flex: 1, minWidth: 0 }}>
                            <Typography.Text>{item.summary}</Typography.Text>
                            <Typography.Text type="secondary">
                              {time} · {item.cameraName}
                            </Typography.Text>
                          </Flex>
                          <Button
                            type="text"
                            icon={<ArrowRightOutlined />}
                            iconPlacement="end"
                            aria-label={`查看${day} ${time}的对话`}
                            onClick={() => {
                              if (item.recordings?.length && onOpenConversation) {
                                onOpenConversation(
                                  item.recordings,
                                  item.recordingId,
                                  item.startSeconds
                                );
                              } else {
                                onOpenRecording(item.recordingId, item.startSeconds);
                              }
                            }}
                          >
                            查看对话
                          </Button>
                        </Flex>
                      );
                    })}
                </Flex>
              ))}
            </>
          )}
        </Flex>
      ) : (
        children
      )}
    </Flex>
  );
}
