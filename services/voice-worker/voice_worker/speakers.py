"""Offline speaker identity; model/biometric templates never leave the NAS."""
import hashlib
import datetime as dt
import json
import math
import os
import re
import subprocess
import threading
import uuid
from pathlib import Path

from .audio import Archive, FRAME_BYTES, SAMPLE_RATE
from .store import Conflict, utc_now
from .speaker_turns import refine_result

MODEL_NAME = "WeSpeaker 中文 CNCeleb ResNet34"
MAX_SAMPLE_SECONDS = 30
MIN_ENROLL_SECONDS = 5
MIN_ENROLL_SPEECH_SECONDS = 3
MIN_MATCH_SPEECH_SECONDS = 1.5
MAX_PROFILES = 20
MAX_REFERENCES_PER_PROFILE = 20
DEFAULT_COLORS = ("#2563EB", "#D97706", "#7C3AED", "#059669", "#DB2777", "#0891B2")


class SpeakerReferenceError(ValueError):
    """Stable public reason code; native exception text stays on the NAS."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def profile_color(ident, used=()):
    start = int(hashlib.sha256(ident.encode("utf-8")).hexdigest()[:8], 16) % len(DEFAULT_COLORS)
    used = set(used)
    return next((DEFAULT_COLORS[(start + step) % len(DEFAULT_COLORS)] for step in range(len(DEFAULT_COLORS))
                 if DEFAULT_COLORS[(start + step) % len(DEFAULT_COLORS)] not in used), DEFAULT_COLORS[start])


def normalized(vector):
    if not isinstance(vector, (list, tuple)) or not 2 <= len(vector) <= 4096:
        raise ValueError("声纹特征无效")
    if any(isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) for value in vector):
        raise ValueError("声纹特征无效")
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 1e-12:
        raise ValueError("声纹特征无效")
    return [value / norm for value in vector]


def cosine(left, right):
    if len(left) != len(right):
        raise ValueError("声纹模型不一致")
    return max(-1.0, min(1.0, sum(a * b for a, b in zip(left, right))))


class OfflineEmbedding:
    """Explicit, hashed ONNX file, CPU-only and one inference thread."""
    name = MODEL_NAME

    def __init__(self, environment=None):
        env = dict(os.environ if environment is None else environment)
        self.ready = False
        self.model_hash = env.get("SPEAKER_MODEL_SHA256", "").lower()
        self.extractor = None
        self.lock = threading.Lock()
        path = env.get("SPEAKER_MODEL_PATH")
        if not path or not re.fullmatch(r"[0-9a-f]{64}", self.model_hash):
            return
        model = Path(path)
        try:
            if model.is_symlink() or not model.is_file() or Archive.file_sha256(model) != self.model_hash:
                return
            import numpy as np
            import sherpa_onnx
            config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(model), num_threads=1, debug=False, provider="cpu")
            if not config.validate():
                return
            self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
            self.np = np
            self.ready = True
        except (ImportError, OSError, ValueError, RuntimeError):
            # Paths and native exception diagnostics are not public API data.
            self.extractor = None

    def embed(self, pcm):
        if not self.ready:
            raise ValueError("本地声纹模型不可用")
        samples = self.np.frombuffer(pcm, dtype="<i2").astype(self.np.float32) / 32768.0
        with self.lock:
            stream = self.extractor.create_stream()
            stream.accept_waveform(SAMPLE_RATE, samples)
            stream.input_finished()
            if not self.extractor.is_ready(stream):
                raise ValueError("有效讲话太短，无法提取声纹")
            embedding = self.extractor.compute(stream)
            return normalized(embedding.tolist() if hasattr(embedding, "tolist") else list(embedding))


class SpeakerService:
    def __init__(self, store, ffmpeg="ffmpeg", shutdown=None, engine=None, vad_factory=None,
                 decoder=None, threshold=0.70, margin=0.08):
        if not 0.50 <= threshold <= 0.99 or not 0.01 <= margin <= 0.50:
            raise ValueError("声纹匹配门槛无效")
        self.store, self.ffmpeg = store, ffmpeg
        self.shutdown = shutdown or threading.Event()
        self.engine = engine if engine is not None else OfflineEmbedding()
        self.lock = threading.RLock()
        self.threshold, self.margin = threshold, margin
        self.decoder = decoder or self.decode
        if vad_factory is None:
            try:
                import webrtcvad
                vad_factory = lambda: webrtcvad.Vad(2)
            except ImportError:
                pass
        self.vad_factory = vad_factory
        self.ready = bool(self.engine.ready and self.vad_factory)
        self.thread = threading.Thread(target=self.run, name="speaker-identity", daemon=True)
        with store.lock:
            store.db.executescript("""
            CREATE TABLE IF NOT EXISTS speaker_profiles (
              id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, model_hash TEXT NOT NULL,
              embedding_json TEXT NOT NULL, sample_count INTEGER NOT NULL,
              version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS speaker_samples (
              id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES speaker_profiles(id) ON DELETE CASCADE,
              recording_id TEXT NOT NULL REFERENCES recordings(id), start_seconds REAL NOT NULL,
              end_seconds REAL NOT NULL, embedding_json TEXT NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS speaker_events (
              id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, operation TEXT NOT NULL,
              actor_user_id TEXT, created_at TEXT NOT NULL);
            """)
            if "color" not in {row[1] for row in store.db.execute("PRAGMA table_info(speaker_profiles)")}:
                store.db.execute("ALTER TABLE speaker_profiles ADD COLUMN color TEXT")
        with store.tx() as db:
            db.execute("INSERT OR IGNORE INTO settings VALUES ('speakerProfileRevision', '0')")
            profiles = [dict(row) for row in db.execute("SELECT id,color FROM speaker_profiles ORDER BY id")]
            used = {row["color"].upper() for row in profiles if isinstance(row["color"], str) and re.fullmatch(r"#[0-9a-fA-F]{6}", row["color"])}
            for row in profiles:
                if not isinstance(row["color"], str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", row["color"]):
                    color = profile_color(row["id"], used)
                    used.add(color)
                    db.execute("UPDATE speaker_profiles SET color=? WHERE id=?", (color, row["id"]))

    @staticmethod
    def public_profile(row):
        return {"id": row["id"], "name": row["name"], "version": row["version"],
                "sampleCount": row["sample_count"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
                "color": row.get("color") or profile_color(row["id"])}

    def status(self):
        profiles = self.store.rows("SELECT * FROM speaker_profiles ORDER BY created_at,id")
        compatible = all(row["model_hash"] == self.engine.model_hash for row in profiles)
        available = self.ready and compatible
        return {"available": available, "items": [self.public_profile(row) for row in profiles],
                "model": {"name": MODEL_NAME, "ready": available},
                "message": "本地匹配保留不确定人物，手动修正优先" if available else "本地声纹模型未就绪或与已有模板不匹配；可逐句手动修正人物"}

    def require_ready(self):
        if not self.status()["available"]:
            raise ValueError("本地声纹模型不可用；未登记或上传任何样本")

    def references(self, ident):
        with self.store.lock:
            profile = self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,))
            if profile is None:
                raise KeyError(ident)
            rows = self.store.rows("""SELECT s.id,s.recording_id,s.start_seconds,s.end_seconds,s.created_at,
                r.started_at,c.name AS camera_name FROM speaker_samples s
                JOIN recordings r ON r.id=s.recording_id JOIN cameras c ON c.id=r.camera_id
                WHERE s.profile_id=? ORDER BY s.created_at,s.id""", (ident,))
            return {"speaker": self.public_profile(profile), "items": [
                {"id": row["id"], "recordingId": row["recording_id"], "startSeconds": row["start_seconds"],
                 "endSeconds": row["end_seconds"], "cameraName": row["camera_name"],
                 "recordedAt": (dt.datetime.fromisoformat(row["started_at"]) + dt.timedelta(seconds=row["start_seconds"])).isoformat(),
                 "createdAt": row["created_at"]} for row in rows]}

    def delete_sample(self, ident, sample_id, body):
        if not isinstance(body, dict):
            raise ValueError("参考样本参数无效")
        expected = body.get("expectedVersion")
        actor = self.actor(body.get("actorUserId"))
        if isinstance(expected, bool) or not isinstance(expected, int) or expected < 1:
            raise ValueError("需要有效 expectedVersion")
        with self.lock, self.store.tx() as db:
            profile = db.execute("SELECT * FROM speaker_profiles WHERE id=?", (ident,)).fetchone()
            if profile is None:
                raise KeyError(ident)
            if profile["version"] != expected:
                raise Conflict("人物参考已更新，请刷新后再删除")
            references = [dict(row) for row in db.execute("SELECT * FROM speaker_samples WHERE profile_id=? ORDER BY created_at,id", (ident,))]
            if not any(row["id"] == sample_id for row in references):
                raise KeyError(sample_id)
            if len(references) != profile["sample_count"]:
                raise Conflict("已有声纹参考信息不完整，未删除样本")
            remaining = [row for row in references if row["id"] != sample_id]
            vectors = [normalized(json.loads(row["embedding_json"])) for row in remaining]
            if vectors and any(len(vector) != len(vectors[0]) for vector in vectors):
                raise ValueError("参考样本的声纹模型不一致，未删除样本")
            vector = normalized([sum(values) / len(vectors) for values in zip(*vectors)]) if vectors else []
            now = utc_now()
            db.execute("DELETE FROM speaker_samples WHERE id=? AND profile_id=?", (sample_id, ident))
            db.execute("UPDATE speaker_profiles SET embedding_json=?,sample_count=?,version=version+1,updated_at=? WHERE id=? AND version=?",
                       (json.dumps(vector), len(remaining), now, ident, expected))
            db.execute("UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key='speakerProfileRevision'")
            db.execute("INSERT INTO speaker_events VALUES (?,?,?,?,?)", (str(uuid.uuid4()), ident, "delete_sample", actor, now))
            # References calibrate future first-time matches only. Keep original
            # recordings, processed identities and the person's name/color.
        return self.public_profile(self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,)))

    @staticmethod
    def actor(value):
        if value is not None and (not isinstance(value, str) or not 1 <= len(value) <= 256):
            raise ValueError("修订者标识无效")
        return value

    def sample(self, specification, enrolling=False, minimum_speech=None):
        if not isinstance(specification, dict):
            raise ValueError("样本参数无效")
        ident = specification.get("recordingId")
        if not isinstance(ident, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", ident):
            raise ValueError("样本录音编号无效")
        row = self.store.recording(ident)
        if row is None:
            raise KeyError(ident)
        start, end = specification.get("startSeconds"), specification.get("endSeconds")
        if any(isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) for value in (start, end)):
            raise ValueError("样本起止时间无效")
        if not 0 <= start < end <= row["duration"] + 0.001 or end - start > MAX_SAMPLE_SECONDS:
            raise SpeakerReferenceError("sample_range_invalid", "样本范围超出录音或最长 30 秒限制")
        if enrolling and end - start < MIN_ENROLL_SECONDS:
            raise SpeakerReferenceError("sample_range_invalid", "单个登记样本需 5 至 30 秒，且仅包含一人讲话")
        if enrolling:
            # Unknown IDs deliberately differ per sentence to prevent borrowed
            # identities. Their number is not evidence of multiple people.
            # Keep rejecting distinct positively clustered/legacy speakers.
            known = self.store.rows("SELECT DISTINCT speaker_local_id FROM utterances WHERE recording_id=? AND start_seconds<? AND end_seconds>? AND speaker_local_id IS NOT NULL AND speaker_local_id<>'' AND speaker_local_id NOT LIKE 'local:unknown:%'",
                                    (ident, end, start))
            if len(known) > 1:
                raise SpeakerReferenceError("sample_multiple_speakers", "样本范围包含多个发言人，请缩小为单人讲话片段")
        pcm = self.decoder(row, float(start), float(end))
        if not isinstance(pcm, bytes) or len(pcm) > int(MAX_SAMPLE_SECONDS * SAMPLE_RATE * 2) + FRAME_BYTES or len(pcm) % 2:
            raise ValueError("音频样本格式无效")
        vad = self.vad_factory()
        frames = [pcm[offset:offset + FRAME_BYTES] for offset in range(0, len(pcm) - FRAME_BYTES + 1, FRAME_BYTES)]
        voiced = b"".join(frame for frame in frames if vad.is_speech(frame, SAMPLE_RATE))
        minimum = MIN_ENROLL_SPEECH_SECONDS if enrolling else (MIN_MATCH_SPEECH_SECONDS if minimum_speech is None else minimum_speech)
        if len(voiced) / (SAMPLE_RATE * 2) < minimum:
            if enrolling:
                raise SpeakerReferenceError("sample_speech_too_short", "有效讲话不足 3 秒，无法可靠登记")
            raise ValueError("有效讲话不足 %g 秒，无法可靠匹配" % minimum)
        return voiced

    def decode(self, row, start, end):
        path = (self.store.root / row["path"]).resolve()
        path.relative_to(self.store.root / "audio")
        if not path.is_file() or path.is_symlink() or Archive.file_sha256(path) != row["sha256"]:
            raise ValueError("样本录音完整性校验失败")
        command = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-i", str(path),
                   "-ss", "%.6f" % start, "-t", "%.6f" % (end - start), "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"]
        try:
            completed = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=40)
        except (OSError, subprocess.SubprocessError):
            raise ValueError("样本解码失败，请选择可播放的录音") from None
        if completed.returncode:
            raise ValueError("样本解码失败，请选择可播放的录音")
        return completed.stdout

    def enroll(self, body):
        if not isinstance(body, dict):
            raise ValueError("登记参数无效")
        name, samples = body.get("name"), body.get("samples")
        actor = self.actor(body.get("actorUserId"))
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 100 or name.strip() == "未知" or any(ord(char) < 32 for char in name):
            raise ValueError("人物名称需为 1 至 100 字且不能为“未知”")
        name = name.strip()
        if body.get("confirmedSingleSpeaker") is not True:
            raise ValueError("请确认样本只包含该人物讲话并同意在 NAS 保存声纹")
        if not isinstance(samples, list) or not 1 <= len(samples) <= MAX_REFERENCES_PER_PROFILE:
            raise ValueError("每次登记需提供 1 至 20 个单人讲话参考样本")
        keys = [self.reference_key(sample) for sample in samples]
        if len(keys) != len(set(keys)):
            raise Conflict("本次参考包含重复区间，请选择不同录音或区间；未登记人物")
        with self.lock:
            self.require_ready()
            profiles = self.store.rows("SELECT * FROM speaker_profiles")
            if len(profiles) >= MAX_PROFILES:
                raise ValueError("本地人物数量已达 20 人上限")
            if any(profile["name"] == name for profile in profiles):
                raise Conflict("人物名称已存在；如需重新登记请先删除旧声纹")
            vectors = [self.engine.embed(self.sample(sample, enrolling=True)) for sample in samples]
            if any(cosine(vectors[0], vector) < self.threshold for vector in vectors[1:]):
                raise ValueError("多个样本的声音不一致，请确认来自同一人物")
            vector = normalized([sum(values) / len(vectors) for values in zip(*vectors)])
            # Refuse accidental duplicate enrolment; close candidates would be
            # ambiguous during matching rather than proof of a new person.
            if any(cosine(vector, json.loads(profile["embedding_json"])) >= 0.95 for profile in profiles):
                raise Conflict("样本与已有声纹过于接近，请确认是否重复登记")
            ident, now = str(uuid.uuid4()), utc_now()
            with self.store.tx() as db:
                color = profile_color(ident, [row[0] for row in db.execute("SELECT color FROM speaker_profiles")])
                db.execute("INSERT INTO speaker_profiles(id,name,model_hash,embedding_json,sample_count,created_at,updated_at,color) VALUES (?,?,?,?,?,?,?,?)",
                           (ident, name, self.engine.model_hash, json.dumps(vector), len(samples), now, now, color))
                for sample, embedding in zip(samples, vectors):
                    db.execute("INSERT INTO speaker_samples VALUES (?,?,?,?,?,?,?)", (str(uuid.uuid4()), ident, sample["recordingId"],
                               sample["startSeconds"], sample["endSeconds"], json.dumps(embedding), now))
                db.execute("UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key='speakerProfileRevision'")
                db.execute("INSERT INTO speaker_events VALUES (?,?,?,?,?)", (str(uuid.uuid4()), ident, "enroll", actor, now))
            return self.public_profile(self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,)))

    @staticmethod
    def reference_key(sample):
        if not isinstance(sample, dict) or not isinstance(sample.get("recordingId"), str):
            raise ValueError("样本参数无效")
        start, end = sample.get("startSeconds"), sample.get("endSeconds")
        if any(isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) for value in (start, end)):
            raise ValueError("样本起止时间无效")
        if not 0 <= start < end or end - start > MAX_SAMPLE_SECONDS or end - start < MIN_ENROLL_SECONDS:
            raise ValueError("单个登记样本需 5 至 30 秒，且仅包含一人讲话")
        # PCM-sample resolution rejects duplicate intervals submitted with
        # insignificant floating-point differences instead of weighting twice.
        return sample["recordingId"], round(start * SAMPLE_RATE), round(end * SAMPLE_RATE)

    def add_samples(self, ident, body):
        if not isinstance(body, dict):
            raise ValueError("参考样本参数无效")
        expected, samples = body.get("expectedVersion"), body.get("samples")
        actor = self.actor(body.get("actorUserId"))
        if isinstance(expected, bool) or not isinstance(expected, int) or expected < 1:
            raise ValueError("需要有效 expectedVersion")
        if body.get("confirmedSingleSpeaker") is not True:
            raise ValueError("请确认新增样本只包含该人物讲话并同意在 NAS 保存声纹")
        if not isinstance(samples, list) or not 1 <= len(samples) <= MAX_REFERENCES_PER_PROFILE:
            raise ValueError("每次需提供 1 至 20 个单人讲话参考样本")
        with self.lock:
            self.require_ready()
            profile = self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,))
            if profile is None:
                raise KeyError(ident)
            if profile["version"] != expected:
                raise Conflict("人物参考已更新，请刷新后核对再保存；本次样本未添加")
            references = self.store.rows("SELECT * FROM speaker_samples WHERE profile_id=? ORDER BY created_at,id", (ident,))
            if len(references) != profile["sample_count"]:
                raise Conflict("已有声纹参考信息不完整，请核对或重新登记")
            if len(references) + len(samples) > MAX_REFERENCES_PER_PROFILE:
                raise SpeakerReferenceError("reference_limit", "每个人最多保留 20 个参考样本，请减少本次新增数量")
            keys = {self.reference_key({"recordingId": row["recording_id"], "startSeconds": row["start_seconds"],
                                        "endSeconds": row["end_seconds"]}) for row in references}
            for sample in samples:
                key = self.reference_key(sample)
                if key in keys:
                    raise Conflict("该参考区间已添加，请选择其他录音或区间；本次样本未添加")
                keys.add(key)
            new_vectors = [normalized(self.engine.embed(self.sample(sample, enrolling=True))) for sample in samples]
            old_vectors = [normalized(json.loads(row["embedding_json"])) for row in references]
            vectors = old_vectors + new_vectors
            if any(len(vector) != len(vectors[0]) for vector in vectors):
                raise ValueError("参考样本的声纹模型不一致，未更新模板")
            # Each confirmed reference contributes once; averaging an old
            # aggregate as a single sample would underweight older references.
            vector = normalized([sum(values) / len(vectors) for values in zip(*vectors)])
            # This is a user's explicit identity annotation. Do not require a
            # current matcher score to accept a reference: those low-score
            # conditions are precisely what confirmed calibration improves.
            now = utc_now()
            with self.store.tx() as db:
                current = db.execute("SELECT version,model_hash,sample_count FROM speaker_profiles WHERE id=?", (ident,)).fetchone()
                if current is None:
                    raise KeyError(ident)
                if (current["version"] != expected or current["model_hash"] != self.engine.model_hash
                        or current["sample_count"] != len(references)):
                    raise Conflict("人物参考已更新，请刷新后核对再保存；本次样本未添加")
                if {row[0] for row in db.execute("SELECT id FROM speaker_samples WHERE profile_id=?", (ident,))} != {row["id"] for row in references}:
                    raise Conflict("人物参考已更新，请刷新后核对再保存；本次样本未添加")
                db.execute("UPDATE speaker_profiles SET embedding_json=?,sample_count=?,version=version+1,updated_at=? WHERE id=? AND version=?",
                           (json.dumps(vector), len(vectors), now, ident, expected))
                for sample, embedding in zip(samples, new_vectors):
                    db.execute("INSERT INTO speaker_samples VALUES (?,?,?,?,?,?,?)", (str(uuid.uuid4()), ident, sample["recordingId"],
                               sample["startSeconds"], sample["endSeconds"], json.dumps(embedding), now))
                db.execute("UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key='speakerProfileRevision'")
                db.execute("INSERT INTO speaker_events VALUES (?,?,?,?,?)", (str(uuid.uuid4()), ident, "add_samples", actor, now))
            return self.public_profile(self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,)))

    def update_color(self, ident, body):
        if not isinstance(body, dict):
            raise ValueError("人物颜色参数无效")
        expected, color = body.get("expectedVersion"), body.get("color")
        actor = self.actor(body.get("actorUserId"))
        if isinstance(expected, bool) or not isinstance(expected, int) or expected < 1:
            raise ValueError("需要有效 expectedVersion")
        if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
            raise ValueError("人物颜色必须为 #RRGGBB 格式")
        color = color.upper()
        with self.lock, self.store.tx() as db:
            profile = db.execute("SELECT * FROM speaker_profiles WHERE id=?", (ident,)).fetchone()
            if profile is None:
                raise KeyError(ident)
            if profile["version"] != expected:
                raise Conflict("人物信息已更新，请刷新后核对颜色；本次未保存")
            if profile["color"] != color:
                db.execute("UPDATE speaker_profiles SET color=?,version=version+1,updated_at=? WHERE id=? AND version=?",
                           (color, utc_now(), ident, expected))
                db.execute("INSERT INTO speaker_events VALUES (?,?,?,?,?)", (str(uuid.uuid4()), ident, "set_color", actor, utc_now()))
            # Display metadata must not invalidate templates or resubmit audio.
        return self.public_profile(self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (ident,)))

    def delete(self, ident, expected_version, actor=None):
        actor = self.actor(actor)
        if isinstance(expected_version, bool) or not isinstance(expected_version, int):
            raise ValueError("需要 expectedVersion")
        with self.lock, self.store.tx() as db:
            row = db.execute("SELECT version FROM speaker_profiles WHERE id=?", (ident,)).fetchone()
            if row is None:
                raise KeyError(ident)
            if row["version"] != expected_version:
                raise Conflict("人物信息已变更，请刷新后再删除")
            db.execute("UPDATE utterances SET person='未知',person_id=NULL,identity_source='unknown',match_score=NULL,version=version+1 WHERE person_id=? AND identity_source='voiceprint'", (ident,))
            db.execute("DELETE FROM speaker_profiles WHERE id=?", (ident,))
            db.execute("UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key='speakerProfileRevision'")
            db.execute("INSERT INTO speaker_events VALUES (?,?,?,?,?)", (str(uuid.uuid4()), ident, "delete", actor, utc_now()))
        return {"deleted": True, "id": ident}

    def identify(self, vector, profiles):
        ranked = sorted(((cosine(vector, json.loads(profile["embedding_json"])), profile) for profile in profiles),
                        key=lambda item: item[0], reverse=True)
        if not ranked or ranked[0][0] < self.threshold:
            return None, ranked[0][0] if ranked else None
        if len(ranked) > 1 and ranked[0][0] - ranked[1][0] < self.margin:
            return None, ranked[0][0]
        return ranked[0][1], ranked[0][0]

    def prepare_result(self, recording, result):
        """Before first persistence, refine turns without touching old matches."""
        if result.get("local_speaker_turns_version") == 1:
            return result
        with self.lock:
            profiles = self.store.rows("SELECT * FROM speaker_profiles WHERE model_hash=? AND sample_count>0", (self.engine.model_hash,)) if self.ready else []
            try:
                pcm = self.decoder(recording, 0, recording["duration"]) if profiles else b""
            except (ValueError, OSError):
                pcm = b""  # Preserve the ASR result, with no shared identity evidence.
            vectors = [(profile["id"], json.loads(profile["embedding_json"])) for profile in profiles]
            cache = {}

            def candidate(start, end):
                key = (start, end)
                if key not in cache:
                    piece = pcm[round(start * SAMPLE_RATE / 1000) * 2:round(end * SAMPLE_RATE / 1000) * 2]
                    winner = None
                    if len(piece) >= 0.6 * SAMPLE_RATE * 2 and vectors:
                        try:
                            vector = self.engine.embed(piece)
                        except (ValueError, RuntimeError):
                            cache[key] = None
                            return None
                        ranked = sorted(((cosine(vector, reference), ident) for ident, reference in vectors), reverse=True)
                        # These weaker, provisional gates only propose cuts and
                        # compatible groups; the final 0.70/0.08 match and 1.5 s
                        # voiced-audio minimum still decide the displayed name.
                        if ranked[0][0] >= 0.60 and (len(ranked) == 1 or ranked[0][0] - ranked[1][0] >= 0.15):
                            winner = ranked[0][1]
                    cache[key] = winner
                return cache[key]

            return refine_result(result, candidate)

    def match_recording(self, recording_id):
        with self.lock:
            self.require_ready()
            row = self.store.recording(recording_id)
            if row is None:
                raise KeyError(recording_id)
            if row["state"] != "completed":
                return
            revision = int(self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"])
            profiles = self.store.rows("SELECT * FROM speaker_profiles WHERE model_hash=? AND sample_count>0", (self.engine.model_hash,))
            utterances = self.store.rows("SELECT * FROM utterances WHERE recording_id=? ORDER BY start_seconds,id", (recording_id,))
            groups = {}
            for utterance in utterances:
                # Only locally checked acoustic groups may share evidence.
                # Cloud IDs can merge different voices even inside one sentence.
                local = utterance["speaker_local_id"] or ""
                group = local if local.startswith("local:") else ("utterance:" + utterance["id"])
                groups.setdefault(group, []).append(utterance)
            updates = []
            for group in groups.values():
                automatic = [item for item in group if item["identity_source"] != "manual"]
                if not automatic:
                    continue
                pcm, bad = b"", False
                if profiles:
                    for sentence in group:
                        if sentence["end_seconds"] <= sentence["start_seconds"]:
                            continue
                        other = [item for item in utterances if item not in group and item["start_seconds"] < sentence["end_seconds"] - 0.05
                                 and item["end_seconds"] > sentence["start_seconds"] + 0.05]
                        if other:
                            bad = True
                            break
                        remaining = MAX_SAMPLE_SECONDS - len(pcm) / (SAMPLE_RATE * 2)
                        if remaining < MIN_MATCH_SPEECH_SECONDS:
                            break
                        try:
                            piece = self.sample({"recordingId": recording_id, "startSeconds": sentence["start_seconds"],
                                                 "endSeconds": min(sentence["end_seconds"], sentence["start_seconds"] + remaining)}, minimum_speech=0.3)
                            pcm += piece
                        except ValueError:
                            # Too-short/noisy phrases can contribute no identity
                            # evidence. They must not turn a neighbour into top1.
                            continue
                profile, score = None, None
                if profiles and len(pcm) / (SAMPLE_RATE * 2) >= MIN_MATCH_SPEECH_SECONDS and not bad:
                    profile, score = self.identify(self.engine.embed(pcm), profiles)
                for sentence in automatic:
                    updates.append((sentence, profile, score))
            with self.store.tx() as db:
                for sentence, profile, score in updates:
                    person, person_id, source = (profile["name"], profile["id"], "voiceprint") if profile else ("未知", None, "unknown")
                    if (sentence["person"], sentence["person_id"], sentence["identity_source"], sentence["match_score"]) == (person, person_id, source, score):
                        continue
                    db.execute("UPDATE utterances SET person=?,person_id=?,identity_source=?,match_score=?,version=version+1 WHERE id=? AND version=? AND identity_source<>'manual'",
                               (person, person_id, source, score, sentence["id"], sentence["version"]))
                db.execute("UPDATE recordings SET identity_revision=? WHERE id=?", (revision, recording_id))

    def tick(self):
        if not self.ready:
            return
        # Template changes apply to first-time matches only. A completed unknown
        # result is still processed history, including matches with no profiles.
        row = self.store.one("SELECT id FROM recordings WHERE state='completed' AND identity_revision=-1 ORDER BY created_at LIMIT 1")
        if row:
            self.match_recording(row["id"])

    def run(self):
        while not self.shutdown.is_set():
            try:
                self.tick()
            except Exception:
                # Inference exceptions may contain private paths; fail closed.
                self.shutdown.wait(10)
            self.shutdown.wait(3)
