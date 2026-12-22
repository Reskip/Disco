import importlib.util
import datetime as dt
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .audio import atomic_json
from .speech_gate import SileroSpeechGate


class RejectedSubmission(Exception):
    """The provider explicitly rejected a request without issuing a task ID."""


class LocalPreparationError(Exception):
    """A local payload failed validation before any paid request."""


class ResultUncertain(Exception):
    """Task/result identity or completeness cannot be confirmed; do not resubmit."""


def configured_provider(environment=None):
    environment = dict(os.environ if environment is None else environment)
    name = environment.get("ASR_PROVIDER", "tencent").lower()
    if name == "tencent":
        from .tencent_asr import TencentASR
        return TencentASR(environment)
    if name == "paraformer":
        return Paraformer(environment)
    raise ValueError("ASR_PROVIDER 必须为 tencent 或 paraformer")


class Paraformer:
    name = "paraformer"

    def __init__(self, environment=None):
        self.env = dict(os.environ if environment is None else environment)
        self.enabled = self.env.get("ASR_ENABLED", "false").lower() == "true"
        self.upload_enabled = self.env.get("CLOUD_UPLOAD_ENABLED", "false").lower() == "true"
        self.base = self.env.get("DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com").rstrip("/")
        if not self.base.startswith("https://"):
            raise ValueError("云识别地址必须使用 HTTPS")
        self.required = ("DASHSCOPE_API_KEY", "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET", "OSS_ENDPOINT", "OSS_BUCKET")
        self.ready = self.enabled and self.upload_enabled and all(self.env.get(key) for key in self.required) and importlib.util.find_spec("oss2") is not None
        self.bucket = None

    def require_ready(self):
        if not self.ready:
            raise RuntimeError("云识别未启用或授权不完整")

    def _bucket(self):
        self.require_ready()
        if self.bucket is None:
            import oss2
            auth = oss2.Auth(self.env["OSS_ACCESS_KEY_ID"], self.env["OSS_ACCESS_KEY_SECRET"])
            self.bucket = oss2.Bucket(auth, self.env["OSS_ENDPOINT"], self.env["OSS_BUCKET"], connect_timeout=30)
        return self.bucket

    def object_key(self, recording):
        prefix = self.env.get("OSS_PREFIX", "disco-voice/").strip("/")
        return prefix + "/" + recording["id"] + "-" + recording["sha256"] + ".flac"

    def upload(self, recording, path):
        bucket = self._bucket()
        key = self.object_key(recording)
        bucket.put_object_from_file(key, str(path), headers={"x-oss-object-acl": "private"})
        return bucket.sign_url("GET", key, 86400)

    def request(self, path, data=None, method="POST"):
        self.require_ready()
        body = json.dumps(data).encode() if data is not None else None
        headers = {"Authorization": "Bearer " + self.env["DASHSCOPE_API_KEY"]}
        if method == "POST":
            headers.update({"Content-Type": "application/json", "X-DashScope-Async": "enable"})
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
        with urllib.request.urlopen(request, timeout=45) as response:
            return json.load(response)

    def submit(self, signed_url):
        try:
            data = self.request("/api/v1/services/audio/asr/transcription", {
                "model": "paraformer-v2", "input": {"file_urls": [signed_url]},
                "parameters": {"channel_id": [0], "diarization_enabled": True,
                               "disfluency_removal_enabled": False, "timestamp_alignment_enabled": True,
                               "language_hints": ["zh", "en"]}})
        except urllib.error.HTTPError as error:
            if 400 <= error.code < 500 and error.code != 408:
                raise RejectedSubmission("云服务明确拒绝提交（HTTP " + str(error.code) + "）") from None
            raise
        task_id = data.get("output", {}).get("task_id")
        if not task_id:
            # A successful HTTP response without a task ID is still ambiguous.
            raise RuntimeError("云服务未返回任务编号")
        return str(task_id)

    def poll(self, task_id):
        return self.request("/api/v1/tasks/" + urllib.parse.quote(task_id, safe=""), method="GET")

    def result(self, url):
        if not url.startswith("https://"):
            raise ValueError("识别结果下载地址必须使用 HTTPS")
        # Provider-signed result URLs do not need our API key.
        with urllib.request.urlopen(url, timeout=45) as response:
            if int(response.headers.get("Content-Length", "0")) > 20 * 1024 * 1024:
                raise ValueError("识别结果过大")
            payload = response.read(20 * 1024 * 1024 + 1)
            if len(payload) > 20 * 1024 * 1024:
                raise ValueError("识别结果过大")
            return json.loads(payload)

    def cleanup(self, recording):
        self._bucket().delete_object(self.object_key(recording))


class ASRQueue:
    def __init__(self, store, provider, shutdown, min_speech_ms=300, speech_gate=None, ffmpeg="ffmpeg", result_preparer=None):
        self.store, self.provider, self.shutdown = store, provider, shutdown
        self.provider_name = getattr(provider, "name", "paraformer")
        self.min_speech_ms = max(300, min_speech_ms)
        self.speech_gate = speech_gate if speech_gate is not None else SileroSpeechGate()
        self.ffmpeg = ffmpeg
        self.result_preparer = result_preparer
        self.thread = threading.Thread(target=self.run, name="asr-queue", daemon=True)

    def run(self):
        while not self.shutdown.is_set():
            if self.provider.ready:
                try:
                    self.tick()
                except Exception:
                    # Do not log provider exceptions: signed URLs may contain credentials.
                    self.shutdown.wait(10)
            self.shutdown.wait(3)

    def tick(self):
        if not self.provider.ready:
            return
        if not getattr(self.provider, "direct_upload", False):
            self.cleanup_one()
        submitted = self.store.one("SELECT * FROM recordings WHERE state='submitted' AND asr_provider=? AND next_poll<=? ORDER BY next_poll LIMIT 1", (self.provider_name, time.time()))
        if submitted:
            self.poll_one(submitted)
        waiting = self.store.one("SELECT * FROM recordings r WHERE state='saved' AND (asr_provider IS NULL OR asr_provider=?) AND NOT EXISTS(SELECT 1 FROM cleanup_queue q WHERE q.recording_id=r.id) ORDER BY created_at LIMIT 1", (self.provider_name,))
        if not waiting:
            return
        if not self.speech_gate.ready:
            # Polling already accepted cloud jobs above remains possible. New
            # submissions wait locally until the neural gate is available.
            return
        try:
            audio_path = (self.store.root / waiting["path"]).resolve()
            audio_path.relative_to(self.store.root / "audio")
            decision = self.speech_gate.evaluate_file(waiting, audio_path, self.ffmpeg)
        except Exception:
            return
        if not isinstance(decision, dict) or decision.get("accepted") is not True:
            reason = decision.get("reason") if isinstance(decision, dict) else None
            if reason in ("no_speech", "too_quiet"):
                message = "本地神经语音段响度过低，未送云识别" if reason == "too_quiet" else "本地神经检测未发现连续讲话，未送云识别"
                self.store.set_state(waiting["id"], "not_speech", message)
            elif reason in ("integrity_error", "invalid_audio", "decode_error"):
                # No cloud object exists: do not enqueue legacy cleanup merely
                # because a never-submitted row has no provider assigned yet.
                with self.store.tx() as db:
                    db.execute("UPDATE recordings SET state='upload_failed',error=? WHERE id=? AND state='saved'",
                               ("本地音频校验或解码失败，未上传", waiting["id"]))
            return
        direct = getattr(self.provider, "direct_upload", False)
        if not self.store.prepare_submission(waiting["id"], self.provider_name, direct):
            return
        # Every attempt rechecks the actual FLAC through Silero. Legacy WebRTC
        # counters or a prior sidecar assertion can never authorize uploading.
        try:
            if direct:
                payload = self.provider.prepare(waiting, self.store.root / waiting["path"])
            else:
                payload = self.provider.upload(waiting, self.store.root / waiting["path"])
        except LocalPreparationError as error:
            self.store.set_state(waiting["id"], "upload_failed", str(error))
            return
        except Exception:
            self.store.set_state(waiting["id"], "upload_failed", "本地音频准备失败，未上传" if direct else "临时对象上传失败，可重试")
            return
        attempt = self.store.reserve_submission(waiting["id"], self.provider_name)
        if attempt is None:
            if not direct:
                self.store.enqueue_cleanup(waiting["id"])
            return
        try:
            task_id = self.provider.submit(payload)
        except RejectedSubmission as error:
            self.store.set_state(waiting["id"], "failed", str(error))
        except Exception:
            self.store.set_state(waiting["id"], "submission_unknown", "提交结果不明，须核查云任务；不会自动重提")
        else:
            self.store.set_state(waiting["id"], "submitted", task_id=task_id, next_poll=time.time() + 10)

    def cleanup_one(self):
        recording = self.store.one("SELECT r.* FROM recordings r JOIN cleanup_queue q ON q.recording_id=r.id WHERE r.asr_provider=? AND q.next_attempt<=? LIMIT 1", (self.provider_name, time.time()))
        if not recording:
            return
        try:
            self.provider.cleanup(recording)
        except Exception:
            with self.store.tx() as db:
                db.execute("UPDATE cleanup_queue SET next_attempt=?,failures=failures+1 WHERE recording_id=?", (time.time() + 60, recording["id"]))
        else:
            with self.store.tx() as db:
                db.execute("DELETE FROM cleanup_queue WHERE recording_id=?", (recording["id"],))

    def poll_one(self, recording):
        if recording.get("asr_provider") != self.provider_name:
            return
        recording_id = recording["id"]
        result_path = self.store.root / "transcripts" / recording_id / (str(recording["attempt"]) + ".json")
        if result_path.exists():
            cached = json.loads(result_path.read_text(encoding="utf-8"))
            if cached.get("provider", "paraformer") != self.provider_name or (cached.get("taskId") and cached["taskId"] != recording["task_id"]):
                self.store.set_state(recording_id, "result_unknown", "缓存结果与云任务不一致，禁止重新提交")
                return
            result = self.prepare_result(recording, cached["result"])
            if result != cached["result"]:
                cached["result"] = result
                atomic_json(result_path, cached)
            self.store.save_result(recording_id, result, cached.get("usage"))
            return
        max_age = getattr(self.provider, "max_task_age_seconds", None)
        if max_age:
            attempt = self.store.one("SELECT created_at,provider FROM attempts WHERE recording_id=? AND attempt=?", (recording_id, recording["attempt"]))
            try:
                created = dt.datetime.fromisoformat(attempt["created_at"])
                age = (dt.datetime.now(dt.timezone.utc) - created).total_seconds()
                expired = attempt["provider"] != self.provider_name or age < 0 or age >= max_age
            except (KeyError, TypeError, ValueError):
                expired = True
            if expired:
                self.store.set_state(recording_id, "result_unknown", "腾讯云任务超过 24 小时或提交时间不明，停止查询且禁止重提")
                return
        try:
            response = self.provider.poll(recording["task_id"])
            output = response.get("output", {})
            state = output.get("task_status")
            if state in ("FAILED", "CANCELED"):
                self.store.set_state(recording_id, "failed", "云识别明确失败，可手动重试")
                return
            if state in ("PENDING", "RUNNING"):
                self.store.set_state(recording_id, "submitted", task_id=recording["task_id"], next_poll=time.time() + 15)
                return
            if state != "SUCCEEDED":
                self.store.set_state(recording_id, "result_unknown", "云任务状态未知，请核查；禁止自动重新提交")
                return
            if getattr(self.provider, "direct_upload", False):
                result = response.get("inline_result")
                if not isinstance(result, dict):
                    raise ResultUncertain("云结果不完整，禁止重新提交")
            else:
                results = output.get("results", [])
                if results and results[0].get("subtask_status") in ("FAILED", "CANCELED"):
                    self.store.set_state(recording_id, "failed", "云子任务失败，可手动重试")
                    return
                if not results or results[0].get("subtask_status") != "SUCCEEDED" or not results[0].get("transcription_url"):
                    self.store.set_state(recording_id, "result_unknown", "云结果不完整，需核查；禁止重新提交")
                    return
                result = self.provider.result(results[0]["transcription_url"])
            usage = response.get("usage", {}).get("duration")
            # Persist the paid result before local inference. A failed native
            # model must never cause another CreateRecTask or cloud re-download.
            cached = {"provider": self.provider_name, "taskId": recording["task_id"], "result": result,
                      "usage": usage, "providerResult": response.get("provider_result")}
            atomic_json(result_path, cached)
            result = self.prepare_result(recording, result)
            if result != cached["result"]:
                cached["result"] = result
                atomic_json(result_path, cached)
            self.store.save_result(recording_id, result, usage)
            if not getattr(self.provider, "direct_upload", False):
                self.cleanup_one()
        except ResultUncertain as error:
            self.store.set_state(recording_id, "result_unknown", str(error))
        except urllib.error.HTTPError as error:
            if error.code in (404, 410):
                self.store.set_state(recording_id, "result_unknown", "任务或结果已过期，需核查；禁止自动重提")
            else:
                self.store.set_state(recording_id, "submitted", "查询暂时失败，将继续查询同一任务", next_poll=time.time() + 30)
        except Exception:
            self.store.set_state(recording_id, "submitted", "查询或下载失败，将继续查询同一任务", next_poll=time.time() + 30)

    def prepare_result(self, recording, result):
        return self.result_preparer(recording, result) if self.result_preparer else result
