import collections
import datetime as dt
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

from .store import utc_now
from .speech_gate import SileroSpeechGate

SAMPLE_RATE = 16000
FRAME_MS = 30
FRAME_BYTES = SAMPLE_RATE * FRAME_MS // 1000 * 2


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


class Segmenter:
    """Wait across brief pauses; retain only bounded trailing silence in saved PCM."""
    def __init__(self, vad, callback, pre_ms=510, tail_ms=5010, max_seconds=120, min_speech_ms=300, keep_tail_ms=510):
        self.vad, self.callback = vad, callback
        self.pre = collections.deque(maxlen=max(1, pre_ms // FRAME_MS))
        self.tail_frames = max(1, tail_ms // FRAME_MS)
        self.keep_tail_frames = max(0, keep_tail_ms // FRAME_MS)
        self.max_frames = max(1, int(max_seconds * 1000 // FRAME_MS))
        self.min_speech_frames = max(1, math.ceil(min_speech_ms / FRAME_MS))
        self.speech_frames, self.last_speech_frames = 0, 0
        self.frames, self.start, self.offset, self.silence = [], 0, 0, 0

    def feed(self, frame):
        if len(frame) != FRAME_BYTES:
            raise ValueError("VAD expects complete 30 ms PCM frames")
        speech = self.vad.is_speech(frame, SAMPLE_RATE)
        if not self.frames and speech:
            self.start = self.offset - len(self.pre) * (FRAME_BYTES // 2)
            self.frames = list(self.pre)
            self.pre.clear()
        if self.frames or speech:
            self.frames.append(frame)
            if speech:
                self.speech_frames += 1
            self.silence = 0 if speech else self.silence + 1
            if self.silence >= self.tail_frames or len(self.frames) >= self.max_frames:
                self.flush()
        else:
            self.pre.append(frame)
        self.offset += FRAME_BYTES // 2

    def flush(self):
        if self.frames:
            frames, start = self.frames, self.start
            speech_frames = self.speech_frames
            trim = max(0, self.silence - self.keep_tail_frames)
            if trim:
                # Only the final non-speech suffix is shortened. Interior gaps
                # and the capture's sample offset retain their real timeline.
                # Reuse discarded silence as the next pre-roll, never speech
                # duplicated across a maximum-duration boundary.
                self.pre.extend(frames[-min(trim, self.pre.maxlen):])
                frames = frames[:-trim]
            self.frames, self.silence = [], 0
            self.speech_frames = 0
            if speech_frames >= self.min_speech_frames:
                self.last_speech_frames = speech_frames
                self.callback(start, b"".join(frames))


class Archive:
    def __init__(self, store, ffmpeg="ffmpeg", min_free_bytes=1024 ** 3, speech_gate=None):
        self.store, self.ffmpeg, self.min_free_bytes = store, ffmpeg, min_free_bytes
        self.speech_gate = speech_gate if speech_gate is not None else SileroSpeechGate()

    def has_space(self):
        return shutil.disk_usage(self.store.root).free >= self.min_free_bytes

    def write(self, camera_id, session_id, anchor, sample_offset, pcm, speech_frames=None):
        if not self.has_space():
            raise OSError("存储空间不足，停止采集")
        try:
            decision = self.speech_gate.evaluate_pcm(pcm)
        except Exception:
            return None
        if not isinstance(decision, dict) or decision.get("accepted") is not True:
            # Cheap VAD candidates, including sparse noises, are not archives.
            # Model errors must never authorize a WebRTC-only fallback.
            return None
        recording_id = str(uuid.uuid4())
        start = dt.datetime.fromisoformat(anchor) + dt.timedelta(seconds=sample_offset / SAMPLE_RATE)
        duration = len(pcm) / (SAMPLE_RATE * 2)
        relative = "audio/" + start.astimezone(self.store.timezone).strftime("%Y/%m/%d/") + recording_id + ".flac"
        destination = self.store.root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix(".flac.partial")
        command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "s16le",
                   "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0", "-c:a", "flac", "-f", "flac", "-y", str(temporary)]
        try:
            completed = subprocess.run(command, input=pcm, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
            if completed.returncode:
                raise OSError("encoder failed")
        except (OSError, subprocess.SubprocessError):
            # Retain the PCM for recovery when the encoder fails; it is never submitted.
            recovery = self.store.root / "spool" / (recording_id + ".pcm")
            with recovery.open("wb") as stream:
                stream.write(pcm)
                stream.flush()
                os.fsync(stream.fileno())
            atomic_json(recovery.with_suffix(".json"), {"cameraId": camera_id, "sessionId": session_id, "anchor": anchor,
                                                       "sampleOffset": sample_offset, "format": "s16le/16000/mono", "state": "encode_failed"})
            raise OSError("音频编码失败，PCM 已保留在恢复目录")
        # Windows FlushFileBuffers requires a writable descriptor, even when the
        # encoder has already closed the file. No content is changed here.
        with temporary.open("r+b") as stream:
            os.fsync(stream.fileno())
            checksum = hashlib.file_digest(stream, "sha256").hexdigest() if hasattr(hashlib, "file_digest") else hashlib.sha256(stream.read()).hexdigest()
        metadata = {"id": recording_id, "camera_id": camera_id, "session_id": session_id,
                    "started_at": start.isoformat(timespec="milliseconds"),
                    "ended_at": (start + dt.timedelta(seconds=duration)).isoformat(timespec="milliseconds"),
                    "duration": duration, "sample_offset": sample_offset, "path": relative,
                    "sha256": checksum, "created_at": utc_now(), "vad_speech_frames": speech_frames,
                    "speech_gate": decision}
        # Sidecar makes the file->SQLite handoff recoverable after a process crash.
        atomic_json(destination.with_suffix(".json"), metadata)
        os.replace(temporary, destination)
        self.store.register_recording(metadata)
        return recording_id

    def recover(self):
        report = {"restoredPartial": 0, "registeredRecordings": 0, "issues": []}
        for path in (self.store.root / "audio").rglob("*.json"):
            try:
                metadata = json.loads(path.read_text(encoding="utf-8"))
                self.validate_recovery_metadata(metadata)
                if path.is_symlink() or Path(metadata["path"]).is_absolute():
                    raise ValueError("metadata_mismatch")
                audio = (self.store.root / metadata["path"]).resolve()
                audio.relative_to(self.store.root / "audio")
                if (audio.relative_to(self.store.root).as_posix() != metadata["path"]
                        or audio.suffix != ".flac" or audio.stem != metadata["id"]
                        or audio.with_suffix(".json") != path.resolve()):
                    raise ValueError("metadata_mismatch")
                existing = self.store.rows("SELECT * FROM recordings WHERE id=? OR path=?", (metadata["id"], metadata["path"]))
                immutable = ("id", "camera_id", "session_id", "started_at", "ended_at", "duration", "sample_offset", "path", "sha256", "created_at", "vad_speech_frames")
                if any(any(row[key] != metadata.get(key) for key in immutable) for row in existing):
                    raise ValueError("index_conflict")
                partial = audio.with_suffix(".flac.partial")
                candidate = audio if audio.exists() else partial
                if candidate.is_symlink() or not candidate.is_file():
                    raise ValueError("audio_missing_or_unsafe")
                if self.file_sha256(candidate) != metadata["sha256"]:
                    raise ValueError("sha256_mismatch")
                if candidate == partial:
                    # POSIX rename/replace can overwrite a concurrently appearing
                    # final file. A same-directory hard link publishes atomically
                    # and fails if final already exists; unlink then completes the
                    # move. A crash between these leaves two identical links.
                    os.link(partial, audio)
                    partial.unlink()
                    report["restoredPartial"] += 1
                elif partial.is_file() and not partial.is_symlink() and os.path.samefile(audio, partial):
                    # Finish a recovery interrupted between link and unlink.
                    partial.unlink()
                    report["restoredPartial"] += 1
                self.store.register_recording(metadata)
                if not existing:
                    report["registeredRecordings"] += 1
            except (ValueError, KeyError, TypeError) as error:
                reason = str(error) if str(error) in ("metadata_mismatch", "index_conflict", "audio_missing_or_unsafe", "sha256_mismatch") else "invalid_metadata"
                report["issues"].append({"sidecar": path.relative_to(self.store.root).as_posix(), "reason": reason})
            except OSError:
                report["issues"].append({"sidecar": path.relative_to(self.store.root).as_posix(), "reason": "filesystem_conflict_or_unavailable"})
        atomic_json(self.store.root / "state" / "recovery-report.json", report)
        if report["issues"]:
            print("[voice-worker] archive recovery: %d item(s) preserved for manual review; see state/recovery-report.json" % len(report["issues"]), file=sys.stderr, flush=True)
        return report

    @staticmethod
    def file_sha256(path):
        checksum = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(block)
        return checksum.hexdigest()

    @staticmethod
    def validate_recovery_metadata(metadata):
        if not isinstance(metadata, dict):
            raise ValueError("metadata_mismatch")
        for key in ("id", "camera_id", "session_id", "path", "sha256", "started_at", "ended_at", "created_at"):
            if not isinstance(metadata.get(key), str) or not metadata[key]:
                raise ValueError("metadata_mismatch")
        if not re.fullmatch(r"[a-f0-9]{64}", metadata["sha256"]):
            raise ValueError("metadata_mismatch")
        duration, offset = metadata.get("duration"), metadata.get("sample_offset")
        if (isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(duration)
                or duration <= 0 or isinstance(offset, bool) or not isinstance(offset, int) or offset < 0):
            raise ValueError("metadata_mismatch")
        speech_frames = metadata.get("vad_speech_frames")
        if speech_frames is not None and (isinstance(speech_frames, bool) or not isinstance(speech_frames, int)
                                         or not 0 <= speech_frames <= math.ceil(duration * 1000 / FRAME_MS)):
            raise ValueError("metadata_mismatch")
        timestamps = [dt.datetime.fromisoformat(metadata[key]) for key in ("started_at", "ended_at", "created_at")]
        if any(value.tzinfo is None for value in timestamps) or abs((timestamps[1] - timestamps[0]).total_seconds() - duration) > 0.0011:
            raise ValueError("metadata_mismatch")


class Capture:
    def __init__(self, store, archive, camera, shutdown, vad_factory=None, min_speech_ms=300):
        self.store, self.archive, self.camera, self.shutdown = store, archive, camera, shutdown
        self.process, self.process_lock = None, threading.Lock()
        self.quiescent = threading.Event()
        self.quiescent.set()
        self.vad_factory = vad_factory
        self.min_speech_ms = min_speech_ms
        self.thread = threading.Thread(target=self.run, name="capture-" + camera["id"], daemon=True)

    def terminate_process(self):
        with self.process_lock:
            process = self.process
            if process and process.poll() is None:
                process.terminate()

    def run(self):
        while not self.shutdown.is_set():
            desired = self.store.one("SELECT desired_state FROM cameras WHERE id=?", (self.camera["id"],))["desired_state"]
            if desired != "recording":
                self.store.camera_status(self.camera["id"], "paused")
                self.shutdown.wait(1)
                continue
            if self.vad_factory is None:
                self.store.camera_status(self.camera["id"], "unavailable", "本地 VAD 依赖尚未安装")
                self.shutdown.wait(5)
                continue
            if not self.archive.speech_gate.ready:
                self.store.camera_status(self.camera["id"], "unavailable", "本地神经人声检测未就绪，采集未保存")
                self.shutdown.wait(5)
                continue
            if not self.archive.has_space():
                self.store.camera_status(self.camera["id"], "storage_full", "存储空间不足，采集已暂停")
                self.shutdown.wait(5)
                continue
            self.capture_once()
            self.shutdown.wait(2)

    def capture_once(self):
        camera_id = self.camera["id"]
        session_id, anchor = self.store.new_session(camera_id)
        segmenter = Segmenter(self.vad_factory(), lambda offset, pcm: self.archive.write(
            camera_id, session_id, anchor, offset, pcm, speech_frames=segmenter.last_speech_frames), min_speech_ms=self.min_speech_ms)
        reason, last_status = "stream_ended", 0
        command = [self.archive.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-rtsp_transport", "tcp",
                   "-timeout", "10000000", "-i", self.camera["rtspUrl"], "-map", "0:a:0", "-vn",
                   "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"]
        try:
            with self.process_lock:
                if self.shutdown.is_set() or self.store.one("SELECT desired_state FROM cameras WHERE id=?", (camera_id,))["desired_state"] != "recording":
                    reason = "paused"
                    return
                self.quiescent.clear()
                self.store.camera_status(camera_id, "connecting")
                self.process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
            buffer = b""
            first_audio = True
            while not self.shutdown.is_set():
                if not self.archive.speech_gate.ready:
                    reason = "speech_gate_unavailable"
                    break
                if self.store.one("SELECT desired_state FROM cameras WHERE id=?", (camera_id,))["desired_state"] != "recording":
                    reason = "paused"
                    break
                chunk = self.process.stdout.read(FRAME_BYTES - len(buffer))
                if not chunk:
                    break
                buffer += chunk
                if len(buffer) < FRAME_BYTES:
                    continue
                if first_audio:
                    # Anchor to the first received frame; RTSP setup latency is not audio time.
                    anchor = utc_now()
                    with self.store.tx() as db:
                        db.execute("UPDATE sessions SET started_at=? WHERE id=?", (anchor, session_id))
                    first_audio = False
                segmenter.feed(buffer)
                buffer = b""
                if time.monotonic() - last_status >= 5:
                    last_status = time.monotonic()
                    self.store.camera_status(camera_id, "recording", last_audio_at=utc_now())
                    if not self.archive.has_space():
                        reason = "storage_full"
                        break
        except (OSError, subprocess.SubprocessError):
            reason = "capture_error"
        finally:
            with self.process_lock:
                process, self.process = self.process, None
            if process:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=3)
                if process.stdout:
                    process.stdout.close()
            try:
                segmenter.flush()
            except (OSError, subprocess.SubprocessError):
                reason = "archive_error"
            self.store.finish_session(session_id, segmenter.offset, reason)
            desired = self.store.one("SELECT desired_state FROM cameras WHERE id=?", (camera_id,))["desired_state"]
            self.store.camera_status(camera_id, "paused" if desired == "paused" else "reconnecting",
                                     None if desired == "paused" else "音频流中断，正在重连；缺失区间已记录")
            self.quiescent.set()
