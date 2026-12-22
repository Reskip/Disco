import { PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import type { VoicePlaybackSession } from '@disco/core/types';
import { Alert, Button, Flex, Slider, Typography, theme } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { VoiceReviewGate } from './VoiceReviewAccess';
import { voiceApi, voiceDuration, voiceError } from './voiceApi';

function ReferencePlayer({
  recordingId,
  startSeconds,
  endSeconds,
  disabled,
  active = true,
  onActivate,
}: {
  recordingId: string;
  startSeconds: number;
  endSeconds: number;
  disabled?: boolean;
  active?: boolean;
  onActivate?: () => void;
}) {
  const { token } = theme.useToken();
  const duration = endSeconds - startSeconds;
  const [session, setSession] = useState<VoicePlaybackSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [error, setError] = useState('');
  const audio = useRef<HTMLAudioElement | null>(null);
  const request = useRef<AbortController | null>(null);
  const wanted = useRef(false);
  const target = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const audioRef = useCallback((element: HTMLAudioElement | null) => {
    const previous = audio.current;
    audio.current = element;
    if (previous && previous !== element) {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    }
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Source intervals own their stream and cancellation.
  useEffect(() => {
    request.current?.abort();
    wanted.current = false;
    target.current = 0;
    setSession(null);
    setLoading(false);
    setPlaying(false);
    setPosition(0);
    setError('');
    return () => {
      request.current?.abort();
      wanted.current = false;
      clearTimeout(timer.current);
    };
  }, [recordingId, startSeconds, endSeconds]);
  useEffect(() => {
    if (!active || disabled) {
      request.current?.abort();
      wanted.current = false;
      audio.current?.pause();
      clearTimeout(timer.current);
      setLoading(false);
      setPlaying(false);
    }
  }, [active, disabled]);
  const play = () => {
    if (!audio.current || !wanted.current) return;
    void audio.current.play().catch(() => {
      wanted.current = false;
      setPlaying(false);
      setLoading(false);
      setError('音频已就绪，请点击播放。');
    });
  };
  const load = async () => {
    if (wanted.current) {
      wanted.current = false;
      request.current?.abort();
      audio.current?.pause();
      clearTimeout(timer.current);
      setPlaying(false);
      setLoading(false);
      return;
    }
    onActivate?.();
    wanted.current = true;
    setError('');
    if (target.current >= duration) target.current = 0;
    if (
      session &&
      Date.parse(session.expiresAt) > Date.now() + 15_000 &&
      audio.current?.readyState
    ) {
      audio.current.currentTime = startSeconds + target.current;
      play();
      return;
    }
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setLoading(true);
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
    });
    const deadline = setTimeout(
      () => controller.abort(new Error('录音连接超时，请重试。')),
      15_000
    );
    try {
      const grant = await Promise.race([
        voiceApi.audioStream(recordingId, controller.signal),
        aborted,
      ]);
      if (controller.signal.aborted || request.current !== controller || !wanted.current) return;
      setSession(grant);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (request.current !== controller || !wanted.current) return;
        wanted.current = false;
        setLoading(false);
        setPlaying(false);
        setSession(null);
        setError('录音传输停滞，请重试。');
      }, 15_000);
    } catch (cause) {
      if (request.current !== controller || !wanted.current) return;
      setError(voiceError(cause));
      wanted.current = false;
      setLoading(false);
    } finally {
      clearTimeout(deadline);
    }
  };
  return (
    <Flex vertical gap={token.marginXS}>
      <Flex align="center" gap={token.marginSM} wrap>
        <Button
          aria-label={playing ? '暂停' : '播放'}
          icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
          loading={loading}
          disabled={disabled || !Number.isFinite(duration) || duration <= 0}
          onClick={() => void load()}
        >
          {playing ? '暂停' : '播放'}
        </Button>
        {session && (
          <>
            <Slider
              ariaLabelForHandle="参考音频进度"
              ariaValueTextFormatterForHandle={(value) => voiceDuration(value ?? 0)}
              min={0}
              max={duration}
              step={0.01}
              value={position}
              style={{ flex: '1 1 180px', minWidth: token.sizeXXL }}
              tooltip={{ formatter: (value) => voiceDuration(value ?? 0) }}
              onChange={(value) => {
                target.current = value;
                setPosition(value);
                if (audio.current?.readyState) audio.current.currentTime = startSeconds + value;
              }}
            />
            <Typography.Text type="secondary">
              {voiceDuration(position)} / {voiceDuration(duration)}
            </Typography.Text>
          </>
        )}
      </Flex>
      {session && (
        // biome-ignore lint/a11y/useMediaCaption: Explicit controls bound the selected reference on an authenticated range stream.
        <audio
          key={session.expiresAt}
          ref={audioRef}
          src={session.url}
          preload="metadata"
          aria-label="参考片段播放器"
          onLoadedMetadata={() => {
            clearTimeout(timer.current);
            if (audio.current) audio.current.currentTime = startSeconds + target.current;
            setLoading(false);
            play();
          }}
          onPlaying={() => {
            clearTimeout(timer.current);
            setLoading(false);
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onWaiting={() => {
            if (!wanted.current) return;
            setLoading(true);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              wanted.current = false;
              audio.current?.pause();
              setLoading(false);
              setPlaying(false);
              setError('录音传输停滞，请重试。');
            }, 15_000);
          }}
          onTimeUpdate={() => {
            const element = audio.current;
            if (!element) return;
            const next = Math.max(0, Math.min(duration, element.currentTime - startSeconds));
            target.current = next;
            setPosition(next);
            if (element.currentTime >= endSeconds) {
              wanted.current = false;
              element.pause();
              clearTimeout(timer.current);
              setLoading(false);
              setPlaying(false);
            }
          }}
          onError={() => {
            wanted.current = false;
            clearTimeout(timer.current);
            setLoading(false);
            setPlaying(false);
            setSession(null);
            setError('这段参考音频暂时无法播放，请重试。');
          }}
        />
      )}
      {error && <Alert type="warning" showIcon title={error} />}
    </Flex>
  );
}

export function VoiceReferencePreview(
  props: Parameters<typeof ReferencePlayer>[0] & { requireConsent?: boolean }
) {
  const [reviewing, setReviewing] = useState(false);
  if (!props.requireConsent) return <ReferencePlayer {...props} />;
  if (!reviewing)
    return (
      <Button
        aria-label="播放参考"
        disabled={props.disabled}
        icon={<PlayCircleOutlined />}
        onClick={() => {
          props.onActivate?.();
          setReviewing(true);
        }}
      >
        播放参考
      </Button>
    );
  return (
    <VoiceReviewGate activationKey={props.recordingId} onClose={() => setReviewing(false)}>
      <ReferencePlayer {...props} />
    </VoiceReviewGate>
  );
}
