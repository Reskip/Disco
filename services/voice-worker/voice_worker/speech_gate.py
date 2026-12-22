"""Fail-closed offline Silero v5 speech evidence for archive and cloud submission.

WebRTC remains a cheap candidate detector. Only this independent neural check
can authorize saving a candidate or sending an existing recording to ASR.
"""
import array
import hashlib
import math
import os
import subprocess
import sys
import threading
from pathlib import Path

SAMPLE_RATE = 16000
WINDOW_SAMPLES = 512
MAX_AUDIO_SECONDS = 130
MODEL_SHA256 = "6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396"
MODEL_NAME = "silero-vad-v5.0"


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def number(env, name, default, minimum, maximum):
    result = float(env.get(name, default))
    if not math.isfinite(result) or not minimum <= result <= maximum:
        raise ValueError("本地人声检测参数无效")
    return result


def rms_dbfs(samples):
    """PCM16 full-scale RMS for a neural speech interval, never a VAD itself."""
    if not samples:
        return None
    energy = sum(int(sample) * int(sample) for sample in samples)
    if not energy:
        return None  # Silence is -infinity; JSON stores it safely as null.
    return 10 * math.log10(energy / len(samples) / (32768.0 * 32768.0))


class SileroBackend:
    """One hashed v5 ONNX session, CPU only, reset between independent clips."""
    def __init__(self, env, policy):
        self.ready = False
        self.model_hash = env.get("SPEECH_GATE_MODEL_SHA256", "").lower()
        self.detector = None
        self.lock = threading.Lock()
        model_path = env.get("SPEECH_GATE_MODEL_PATH")
        # This integration uses the immutable, officially published v5.0 model.
        # A new model requires an intentional code/config update and evaluation.
        if not model_path or self.model_hash != MODEL_SHA256:
            return
        model = Path(model_path)
        try:
            if not model.is_file() or model.is_symlink() or sha256_file(model) != self.model_hash:
                return
            import numpy as np
            import sherpa_onnx
            config = sherpa_onnx.VadModelConfig()
            config.silero_vad.model = str(model)
            config.silero_vad.threshold = policy["threshold"]
            config.silero_vad.min_speech_duration = policy["minContinuousSeconds"]
            config.silero_vad.min_silence_duration = 0.10
            config.silero_vad.window_size = WINDOW_SAMPLES
            config.silero_vad.max_speech_duration = MAX_AUDIO_SECONDS
            config.sample_rate = SAMPLE_RATE
            config.num_threads = 1
            config.provider = "cpu"
            config.debug = False
            if not config.validate():
                return
            self.detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=MAX_AUDIO_SECONDS + 2)
            self.np = np
            self.ready = True
        except Exception:
            # Native errors/paths and the source audio are never logged.
            self.detector = None

    def segments(self, pcm):
        samples = self.np.frombuffer(pcm, dtype="<i2").astype(self.np.float32) / 32768.0
        segments = []
        with self.lock:
            detector = self.detector
            detector.reset()
            try:
                def drain():
                    while not detector.empty():
                        segment = detector.front
                        start, count = int(segment.start), len(segment.samples)
                        segments.append((start / SAMPLE_RATE, (start + count) / SAMPLE_RATE))
                        detector.pop()
                for offset in range(0, len(samples), WINDOW_SAMPLES):
                    block = samples[offset:offset + WINDOW_SAMPLES]
                    if len(block) < WINDOW_SAMPLES:
                        block = self.np.pad(block, (0, WINDOW_SAMPLES - len(block)))
                    # sherpa handles v5's 64-sample context internally; feed 512.
                    detector.accept_waveform(block)
                    drain()
                # Finalize the last 64-sample look-ahead; decisions are clipped
                # to real audio below, so padding can never add speech evidence.
                detector.accept_waveform(self.np.zeros(WINDOW_SAMPLES, dtype=self.np.float32))
                drain()
                detector.flush()
                drain()
            finally:
                detector.reset()
        return segments


class SileroSpeechGate:
    def __init__(self, environment=None, backend=None):
        env = dict(os.environ if environment is None else environment)
        self.policy = {
            "threshold": number(env, "SPEECH_GATE_THRESHOLD", 0.75, 0.4, 0.95),
            "minContinuousSeconds": number(env, "SPEECH_GATE_MIN_CONTINUOUS_SECONDS", 0.30, 0.2, 3),
            "minSegmentSeconds": number(env, "SPEECH_GATE_MIN_SEGMENT_SECONDS", 0.40, 0.25, 5),
            "minTotalSeconds": number(env, "SPEECH_GATE_MIN_TOTAL_SECONDS", 0.40, 0.25, 10),
            "minRatio": number(env, "SPEECH_GATE_MIN_RATIO", 0, 0, 0.8),
            "minRmsDbfs": number(env, "SPEECH_GATE_MIN_RMS_DBFS", -42, -96, -6),
        }
        self.backend = backend if backend is not None else SileroBackend(env, self.policy)
        self.ready = bool(self.backend.ready)
        self.model_hash = getattr(self.backend, "model_hash", MODEL_SHA256)

    def result(self, accepted, reason, duration=0, segments=None, levels=None):
        segments = segments or []
        levels = levels or [None] * len(segments)
        total = sum(end - start for start, end in segments)
        audible = [(start, end) for (start, end), level in zip(segments, levels)
                   if level is not None and level >= self.policy["minRmsDbfs"]]
        maximum_level = max((level for level in levels if level is not None), default=None)
        return {"accepted": accepted, "reason": reason, "engine": MODEL_NAME,
                "modelSha256": self.model_hash, "policy": dict(self.policy),
                "durationSeconds": duration, "speechSeconds": round(total, 6),
                "longestSpeechSeconds": round(max((end - start for start, end in segments), default=0), 6),
                "speechRatio": round(total / duration, 6) if duration else 0,
                "maxSpeechRmsDbfs": round(maximum_level, 3) if maximum_level is not None else None,
                "audibleSpeechSeconds": round(sum(end - start for start, end in audible), 6),
                "longestAudibleSpeechSeconds": round(max((end - start for start, end in audible), default=0), 6),
                "segments": [{"startSeconds": round(start, 6), "endSeconds": round(end, 6),
                              "rmsDbfs": round(level, 3) if level is not None else None}
                             for (start, end), level in zip(segments, levels)]}

    def evaluate_pcm(self, pcm):
        if not self.ready:
            return self.result(False, "model_unavailable")
        if (not isinstance(pcm, bytes) or not pcm or len(pcm) % 2
                or len(pcm) > MAX_AUDIO_SECONDS * SAMPLE_RATE * 2):
            return self.result(False, "invalid_audio")
        duration = len(pcm) / (SAMPLE_RATE * 2)
        if duration < self.policy["minSegmentSeconds"]:
            return self.result(False, "no_speech", duration)
        try:
            raw = self.backend.segments(pcm)
            intervals = []
            for item in raw:
                if not isinstance(item, (tuple, list)) or len(item) != 2:
                    raise ValueError("invalid model segments")
                start, end = item
                if any(isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) for value in (start, end)):
                    raise ValueError("invalid model segments")
                start, end = max(0.0, start), min(duration, end)
                if start < end:
                    intervals.append((start, end))
            merged = []
            for start, end in sorted(intervals):
                if merged and start <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(merged[-1][1], end))
                else:
                    merged.append((start, end))
            total = sum(end - start for start, end in merged)
            longest = max((end - start for start, end in merged), default=0)
            neural_duration_ok = (longest >= self.policy["minSegmentSeconds"]
                                  and total >= self.policy["minTotalSeconds"]
                                  and total / duration >= self.policy["minRatio"])
            samples = array.array("h")
            samples.frombytes(pcm)
            if sys.byteorder != "little":
                samples.byteswap()
            levels = [rms_dbfs(samples[max(0, int(round(start * SAMPLE_RATE))):min(len(samples), int(round(end * SAMPLE_RATE)))])
                      for start, end in merged]
            audible = [(start, end) for (start, end), level in zip(merged, levels)
                       if level is not None and level >= self.policy["minRmsDbfs"]]
            audible_total = sum(end - start for start, end in audible)
            audible_longest = max((end - start for start, end in audible), default=0)
            # Quiet neural false positives cannot lend their duration to a
            # separate loud click. Enough evidence must be both speech and
            # audible in the same interval; full-clip silence is irrelevant.
            audible_duration_ok = (audible_longest >= self.policy["minSegmentSeconds"]
                                   and audible_total >= self.policy["minTotalSeconds"]
                                   and audible_total / duration >= self.policy["minRatio"])
            accepted = neural_duration_ok and audible_duration_ok
            reason = "speech" if accepted else ("too_quiet" if neural_duration_ok else "no_speech")
            return self.result(accepted, reason, duration, merged, levels)
        except Exception:
            # An inference failure revokes readiness. Neither archive nor queue
            # may fall back to the cheaper WebRTC detector after this point.
            self.ready = False
            return self.result(False, "model_error", duration)

    def evaluate_file(self, recording, path, ffmpeg="ffmpeg"):
        if not self.ready:
            return self.result(False, "model_unavailable")
        path = Path(path)
        try:
            if path.is_symlink() or not path.is_file() or sha256_file(path) != recording.get("sha256"):
                return self.result(False, "integrity_error")
            command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-i", str(path), "-vn",
                       "-t", str(MAX_AUDIO_SECONDS + 0.032), "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"]
            completed = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45)
            if completed.returncode or not completed.stdout:
                return self.result(False, "decode_error")
            return self.evaluate_pcm(completed.stdout)
        except Exception:
            return self.result(False, "decode_error")
