import { LoadingOutlined, PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import type { VoicePlaybackSession, VoiceRecording } from '@disco/core/types';
import { Alert, Button, Flex, Slider, Typography, theme } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { voiceApi, voiceDuration, voiceError } from './voiceApi';

interface PlaybackGrant {
  session: VoicePlaybackSession | null;
  controller: AbortController;
  pending: Promise<VoicePlaybackSession>;
}

export function VoiceConversationPlayer({
  recordings,
  seekRequest,
  onPosition,
}: {
  recordings: VoiceRecording[];
  seekRequest?: { sequence: number; seconds: number } | null;
  onPosition?: (seconds: number) => void;
}) {
  const { token } = theme.useToken();
  const timeline = useMemo(() => {
    let total = 0;
    const items = [...new Map(recordings.map((recording) => [recording.id, recording])).values()]
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
      .map((recording) => {
        const start = total;
        total += recording.durationSeconds;
        return { recording, start, end: total };
      });
    return { items, total };
  }, [recordings]);
  const valid =
    timeline.items.length > 0 &&
    timeline.items.every((item) => Number.isFinite(item.end) && item.end > item.start);
  const timelineKey = JSON.stringify(
    timeline.items.map((item) => [item.recording.id, item.recording.durationSeconds])
  );
  const [position, setPosition] = useState(0);
  const [dragging, setDragging] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [source, setSource] = useState<{
    id: string;
    index: number;
    key: number;
    session: VoicePlaybackSession;
  } | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const grants = useRef(new Map<string, PlaybackGrant>());
  const generation = useRef(0);
  const wantedPlayback = useRef(false);
  const logicalPosition = useRef(0);
  const currentSource = useRef<typeof source>(null);
  const pendingSeek = useRef<{ generation: number; id: string; seconds: number } | null>(null);
  const positionCallback = useRef(onPosition);
  const bufferingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const streamRetries = useRef(0);
  useEffect(() => {
    positionCallback.current = onPosition;
  }, [onPosition]);

  const audioRef = useCallback((element: HTMLAudioElement | null) => {
    const previous = audio.current;
    audio.current = element;
    if (previous && previous !== element) {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    }
  }, []);
  const updatePosition = useCallback((seconds: number) => {
    logicalPosition.current = seconds;
    setPosition(seconds);
    positionCallback.current?.(seconds);
  }, []);
  const removeGrant = useCallback((id: string) => {
    const entry = grants.current.get(id);
    if (!entry) return;
    grants.current.delete(id);
    entry.controller.abort();
  }, []);
  const detachAudio = useCallback(() => {
    currentSource.current = null;
    const element = audio.current;
    if (element) {
      element.pause();
      element.removeAttribute('src');
      element.load();
    }
    setSource(null);
  }, []);

  // Metadata refreshes retain the same native stream and buffered ranges.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a different audio timeline resets playback ownership.
  useEffect(() => {
    generation.current += 1;
    wantedPlayback.current = false;
    pendingSeek.current = null;
    clearTimeout(bufferingTimer.current);
    detachAudio();
    for (const id of grants.current.keys()) removeGrant(id);
    setPlaying(false);
    setLoading(false);
    setError('');
    setDragging(null);
    updatePosition(0);
    return () => {
      generation.current += 1;
      wantedPlayback.current = false;
      pendingSeek.current = null;
      clearTimeout(bufferingTimer.current);
      for (const id of grants.current.keys()) removeGrant(id);
    };
  }, [timelineKey]);

  const ensureGrant = useCallback(
    (id: string) => {
      const existing = grants.current.get(id);
      if (
        existing &&
        (!existing.session || Date.parse(existing.session.expiresAt) > Date.now() + 15_000)
      )
        return existing.pending;
      removeGrant(id);
      const controller = new AbortController();
      const entry: PlaybackGrant = {
        session: null,
        controller,
        pending: Promise.resolve({ url: '', expiresAt: '' }),
      };
      grants.current.set(id, entry);
      let rejectAbort: (reason: unknown) => void = () => undefined;
      const cancelled = new Promise<never>((_, reject) => {
        rejectAbort = reject;
      });
      const abort = () => rejectAbort(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('录音连接超时，请重试。')), 15_000);
      entry.pending = Promise.race([voiceApi.audioStream(id, controller.signal), cancelled])
        .then((session) => {
          if (controller.signal.aborted || grants.current.get(id) !== entry)
            throw new DOMException('已取消加载', 'AbortError');
          entry.session = session;
          return session;
        })
        .catch((cause) => {
          if (grants.current.get(id) === entry) grants.current.delete(id);
          throw cause;
        })
        .finally(() => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abort);
        });
      return entry.pending;
    },
    [removeGrant]
  );

  const playAudio = useCallback(() => {
    const element = audio.current;
    if (!element || !wantedPlayback.current) return;
    const request = generation.current;
    void element.play().catch(() => {
      if (generation.current !== request) return;
      wantedPlayback.current = false;
      clearTimeout(bufferingTimer.current);
      setLoading(false);
      setPlaying(false);
      setError('音频已就绪，请点击播放。');
    });
  }, []);
  const watchBuffering = useCallback(() => {
    clearTimeout(bufferingTimer.current);
    const request = generation.current;
    bufferingTimer.current = setTimeout(() => {
      if (generation.current !== request) return;
      generation.current += 1;
      pendingSeek.current = null;
      wantedPlayback.current = false;
      detachAudio();
      setLoading(false);
      setPlaying(false);
      setError('录音传输停滞，请重试。');
    }, 15_000);
  }, [detachAudio]);

  const loadAt = useCallback(
    async (seconds: number, resume: boolean, renew = false) => {
      if (!valid) return;
      const target = Math.min(timeline.total, Math.max(0, Number.isFinite(seconds) ? seconds : 0));
      const index = Math.max(
        0,
        timeline.items.findIndex((item, itemIndex) =>
          itemIndex === timeline.items.length - 1 ? true : target < item.end
        )
      );
      const item = timeline.items[index];
      const request = ++generation.current;
      const local = target - item.start;
      if (!renew) streamRetries.current = 0;
      wantedPlayback.current = resume && target < timeline.total;
      pendingSeek.current = { generation: request, id: item.recording.id, seconds: local };
      clearTimeout(bufferingTimer.current);
      audio.current?.pause();
      setPlaying(wantedPlayback.current);
      setLoading(true);
      setError('');
      updatePosition(target);
      const keep = new Set([item.recording.id, timeline.items[index + 1]?.recording.id]);
      // Prefetch only the next small authorization response, never its audio bytes.
      for (const id of grants.current.keys()) if (!keep.has(id)) removeGrant(id);
      if (renew) removeGrant(item.recording.id);
      if (
        !renew &&
        currentSource.current?.id === item.recording.id &&
        Date.parse(currentSource.current.session.expiresAt) > Date.now() + 15_000 &&
        audio.current?.readyState
      ) {
        audio.current.currentTime = local;
        pendingSeek.current = null;
        setLoading(false);
        playAudio();
        return;
      }
      detachAudio();
      try {
        const session = await ensureGrant(item.recording.id);
        if (generation.current !== request) return;
        const nextSource = { id: item.recording.id, index, key: request, session };
        currentSource.current = nextSource;
        setSource(nextSource);
        watchBuffering();
        const next = timeline.items[index + 1];
        if (next && resume) void ensureGrant(next.recording.id).catch(() => undefined);
      } catch (cause) {
        if (generation.current !== request) return;
        pendingSeek.current = null;
        wantedPlayback.current = false;
        setLoading(false);
        setPlaying(false);
        setError(voiceError(cause));
      }
    },
    [
      detachAudio,
      ensureGrant,
      playAudio,
      removeGrant,
      timeline,
      updatePosition,
      valid,
      watchBuffering,
    ]
  );

  const pause = () => {
    generation.current += 1;
    wantedPlayback.current = false;
    pendingSeek.current = null;
    clearTimeout(bufferingTimer.current);
    if (loading) detachAudio();
    else audio.current?.pause();
    setPlaying(false);
    setLoading(false);
    for (const [id, entry] of grants.current) if (!entry.session) removeGrant(id);
  };
  const seekSequence = seekRequest?.sequence;
  // biome-ignore lint/correctness/useExhaustiveDependencies: A sequence is an explicit user seek, including repeated requests for the same sentence.
  useEffect(() => {
    if (seekSequence !== undefined && seekRequest && valid) void loadAt(seekRequest.seconds, true);
  }, [seekSequence, timelineKey]);

  return (
    <Flex vertical gap={token.marginXS}>
      <Flex align="center" gap={token.marginSM}>
        <Button
          type="text"
          shape="circle"
          aria-label={loading ? '取消音频加载' : playing ? '暂停对话录音' : '播放对话录音'}
          disabled={!valid}
          icon={
            loading ? (
              <LoadingOutlined spin />
            ) : playing ? (
              <PauseCircleOutlined />
            ) : (
              <PlayCircleOutlined />
            )
          }
          onClick={() => {
            if (loading || playing) pause();
            else
              void loadAt(
                logicalPosition.current >= timeline.total ? 0 : logicalPosition.current,
                true
              );
          }}
        />
        <Slider
          style={{ flex: 1, minWidth: 0 }}
          min={0}
          max={valid ? timeline.total : 1}
          step={0.1}
          value={dragging ?? position}
          disabled={!valid}
          ariaLabelForHandle="对话播放进度"
          ariaValueTextFormatterForHandle={(value) => voiceDuration(value ?? 0)}
          tooltip={{ formatter: (value) => voiceDuration(value ?? 0) }}
          onChange={setDragging}
          onChangeComplete={(value) => {
            setDragging(null);
            void loadAt(value, wantedPlayback.current);
          }}
        />
        <Typography.Text style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          {voiceDuration(dragging ?? position)} / {voiceDuration(valid ? timeline.total : 0)}
        </Typography.Text>
      </Flex>
      {error && <Alert type="warning" showIcon title={error} />}
      {!valid && recordings.length > 0 && (
        <Alert type="warning" showIcon title="录音时长无效，请重新加载。" />
      )}
      {/* biome-ignore lint/a11y/useMediaCaption: The parent renders the complete transcript; visible controls represent the whole conversation. */}
      <audio
        key={source?.key ?? 'idle'}
        ref={audioRef}
        hidden
        preload="metadata"
        crossOrigin="use-credentials"
        src={source?.session.url}
        aria-label="录音播放器"
        onLoadedMetadata={(event) => {
          const element = event.currentTarget;
          const requested = pendingSeek.current;
          if (
            element !== audio.current ||
            !requested ||
            requested.generation !== generation.current ||
            requested.id !== currentSource.current?.id
          )
            return;
          clearTimeout(bufferingTimer.current);
          element.currentTime = Number.isFinite(element.duration)
            ? Math.min(requested.seconds, element.duration)
            : requested.seconds;
          pendingSeek.current = null;
          setLoading(false);
          playAudio();
        }}
        onTimeUpdate={(event) => {
          const current = currentSource.current;
          if (!current || event.currentTarget !== audio.current || pendingSeek.current) return;
          const item = timeline.items[current.index];
          if (item)
            updatePosition(Math.min(item.end, item.start + event.currentTarget.currentTime));
        }}
        onWaiting={(event) => {
          if (
            event.currentTarget !== audio.current ||
            !currentSource.current ||
            !wantedPlayback.current
          )
            return;
          setLoading(true);
          watchBuffering();
        }}
        onStalled={(event) => {
          if (
            event.currentTarget !== audio.current ||
            !currentSource.current ||
            !wantedPlayback.current
          )
            return;
          setLoading(true);
          watchBuffering();
        }}
        onProgress={(event) => {
          if (event.currentTarget === audio.current && currentSource.current && loading)
            watchBuffering();
        }}
        onCanPlay={(event) => {
          if (
            event.currentTarget !== audio.current ||
            !currentSource.current ||
            pendingSeek.current
          )
            return;
          clearTimeout(bufferingTimer.current);
          setLoading(false);
        }}
        onPlaying={(event) => {
          if (event.currentTarget !== audio.current) return;
          clearTimeout(bufferingTimer.current);
          setLoading(false);
          if (wantedPlayback.current) setPlaying(true);
          else event.currentTarget.pause();
        }}
        onEnded={(event) => {
          const current = currentSource.current;
          if (
            !current ||
            pendingSeek.current ||
            event.currentTarget !== audio.current ||
            !event.currentTarget.ended
          )
            return;
          const item = timeline.items[current.index];
          const next = timeline.items[current.index + 1];
          updatePosition(item.end);
          if (next && wantedPlayback.current) void loadAt(next.start, true);
          else {
            wantedPlayback.current = false;
            setPlaying(false);
          }
        }}
        onError={(event) => {
          const current = currentSource.current;
          if (!current || event.currentTarget !== audio.current) return;
          clearTimeout(bufferingTimer.current);
          const item = timeline.items[current.index];
          const local = pendingSeek.current?.seconds ?? event.currentTarget.currentTime;
          if (streamRetries.current < 1) {
            streamRetries.current += 1;
            void loadAt(item.start + local, wantedPlayback.current, true);
            return;
          }
          generation.current += 1;
          pendingSeek.current = null;
          wantedPlayback.current = false;
          detachAudio();
          removeGrant(current.id);
          setLoading(false);
          setPlaying(false);
          setError('录音暂时无法播放，请重试。');
        }}
      />
    </Flex>
  );
}
