"""Bounded, read-only concatenation of archived PCM into one seekable WAV."""
import math
import datetime as dt
import re
import struct
import subprocess
import threading
import time

SAMPLE_RATE = 16000
MAX_RECORDINGS = 1024
MAX_SECONDS = 7200
MAX_RENDER_SECONDS = 180


class ConversationAudioError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def flac_samples(path):
    # STREAMINFO is the mandatory first FLAC metadata block. No audio is read.
    with path.open("rb") as source:
        header = source.read(42)
    if len(header) != 42 or header[:4] != b"fLaC" or header[4] & 127 or header[5:8] != b"\0\0\x22":
        raise ConversationAudioError(422, "录音格式不可用")
    packed = int.from_bytes(header[18:26], "big")
    rate, channels, bits = packed >> 44, ((packed >> 41) & 7) + 1, ((packed >> 36) & 31) + 1
    samples = packed & ((1 << 36) - 1)
    if (rate, channels, bits) != (SAMPLE_RATE, 1, 16) or not samples:
        raise ConversationAudioError(422, "录音格式不可用")
    return samples


def plan_conversation(store, ids):
    if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_RECORDINGS:
        raise ValueError("录音数量无效")
    if any(not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) for value in ids):
        raise ValueError("录音标识无效")
    if len(set(ids)) != len(ids):
        raise ValueError("重复录音标识")
    plan, total, previous_start, latest_end, day = [], 0, None, None, None
    audio_root = (store.root / "audio").resolve()
    for ident in ids:
        row = store.recording(ident)
        if not row:
            raise KeyError(ident)
        if row["state"] == "not_speech" or not any(item["text"].strip() for item in store.utterances(ident)):
            raise ConversationAudioError(422, "录音没有可用谈话")
        path = (store.root / row["path"]).resolve()
        path.relative_to(audio_root)
        if not path.is_file():
            raise ConversationAudioError(404, "录音文件不可用")
        samples = flac_samples(path)
        duration = float(row["duration"])
        # The UI uses these exact stored durations for utterance offsets.
        # Refuse mismatching files instead of silently shifting later speech.
        if not math.isfinite(duration) or duration <= 0 or abs(duration * SAMPLE_RATE - samples) > 0.01:
            raise ConversationAudioError(409, "录音时长已变化，请刷新后重试")
        start = dt.datetime.fromisoformat(row["started_at"])
        if start.tzinfo is None:
            raise ValueError("录音时间无效")
        local_day = start.astimezone(store.timezone).date()
        if day is not None and local_day != day:
            raise ValueError("录音不属于同一天")
        day = local_day
        if previous_start is not None and (start < previous_start or start > latest_end + dt.timedelta(seconds=60)):
            raise ValueError("录音不属于连续对话")
        previous_start = start
        end = start + dt.timedelta(seconds=duration)
        latest_end = max(end, latest_end) if latest_end is not None else end
        total += samples
        if total > MAX_SECONDS * SAMPLE_RATE:
            raise ConversationAudioError(413, "对话音频超过单次加载范围")
        plan.append((path, samples))
    return plan, total


def wav_header(samples):
    size = samples * 2
    return struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", size + 36, b"WAVE", b"fmt ", 16,
                       1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16, b"data", size)


def pcm_blocks(plan, ffmpeg="ffmpeg", deadline=None):
    deadline = deadline if deadline is not None else time.monotonic() + MAX_RENDER_SECONDS
    for path, samples in plan:
        remaining_time = deadline - time.monotonic()
        if remaining_time <= 0:
            raise TimeoutError("conversation rendering timeout")
        process = subprocess.Popen(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1",
             "-i", str(path), "-vn", "-threads", "1", "-ac", "1", "-ar", str(SAMPLE_RATE),
             "-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        def kill(target=process):
            try:
                target.kill()
            except ProcessLookupError:
                pass
        timer = threading.Timer(min(30, remaining_time), kill)
        timer.daemon = True
        timer.start()
        try:
            remaining = samples * 2
            while remaining:
                if time.monotonic() >= deadline:
                    raise TimeoutError("conversation rendering timeout")
                block = process.stdout.read(min(65536, remaining))
                if not block:
                    raise OSError("incomplete recording decode")
                remaining -= len(block)
                yield block
            if process.stdout.read(1) or process.wait(timeout=2) != 0:
                raise OSError("recording sample count mismatch")
        finally:
            timer.cancel()
            try:
                if process.poll() is None:
                    kill()
                process.wait(timeout=5)
            finally:
                process.stdout.close()
