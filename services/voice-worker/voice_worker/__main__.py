import json
import os
import shutil
import signal
import threading
import time
from pathlib import Path

from .asr import ASRQueue, configured_provider
from .audio import Archive, Capture
from .server import make_server
from .store import Store
from .speakers import SpeakerService
from .speech_gate import SileroSpeechGate


def load_secret(name):
    if os.environ.get(name + "_FILE"):
        return Path(os.environ[name + "_FILE"]).read_text(encoding="utf-8").strip()
    return os.environ.get(name, "").strip()


class Application:
    def __init__(self, store, token, cameras, ffmpeg="ffmpeg", min_free_bytes=1024 ** 3, provider=None, speech_gate=None):
        if len(token) < 24:
            raise ValueError("WORKER_API_TOKEN 至少需要 24 个字符")
        self.store, self.token = store, token
        min_speech_ms = int(os.environ.get("VAD_MIN_SPEECH_MS", "300"))
        if not 300 <= min_speech_ms <= 5000:
            raise ValueError("VAD_MIN_SPEECH_MS 必须为 300 至 5000 毫秒")
        self.shutdown = threading.Event()
        self.provider = provider or configured_provider()
        self.speech_gate = speech_gate if speech_gate is not None else SileroSpeechGate()
        self.archive = Archive(store, ffmpeg, min_free_bytes, self.speech_gate)
        self.archive.recover()
        try:
            import webrtcvad
            vad_factory = lambda: webrtcvad.Vad(2)
        except ImportError:
            vad_factory = None
        self.capture_available = vad_factory is not None and shutil.which(ffmpeg) is not None and self.speech_gate.ready
        self.captures = {camera["id"]: Capture(store, self.archive, camera, self.shutdown,
                                             vad_factory if self.capture_available else None, min_speech_ms) for camera in cameras}
        self.control_locks = {camera["id"]: threading.Lock() for camera in cameras}
        self.speakers = SpeakerService(store, ffmpeg, self.shutdown)
        self.queue = ASRQueue(store, self.provider, self.shutdown, min_speech_ms, self.speech_gate, ffmpeg,
                              result_preparer=self.speakers.prepare_result)

    def start(self):
        for capture in self.captures.values():
            capture.thread.start()
        self.queue.thread.start()
        self.speakers.thread.start()

    def stop(self):
        self.shutdown.set()
        for capture in self.captures.values():
            capture.terminate_process()
        for capture in self.captures.values():
            if capture.thread.is_alive():
                capture.thread.join(timeout=10)
        if self.queue.thread.is_alive():
            self.queue.thread.join(timeout=50)
        if self.speakers.thread.is_alive():
            self.speakers.thread.join(timeout=50)

    def status(self):
        cameras = [{"id": row["id"], "name": row["name"], "desiredState": row["desired_state"],
                    "state": row["state"], "lastAudioAt": row["last_audio_at"], "error": row["error"]}
                   for row in self.store.rows("SELECT * FROM cameras ORDER BY id")]
        queue = {row["state"]: row["n"] for row in self.store.rows("SELECT state,COUNT(*) AS n FROM recordings GROUP BY state")}
        queue["cleanup_pending"] = self.store.one("SELECT COUNT(*) AS n FROM cleanup_queue")["n"]
        speaker_ready = self.speakers.status()["available"]
        gate_ready = self.speech_gate.ready
        return {"capabilities": {"capture": self.capture_available and gate_ready, "asr": self.provider.ready and gate_ready, "speakerMatching": speaker_ready},
                "cameras": cameras, "usage": self.store.usage(), "queue": queue,
                "speakerMatchingStatus": "ready" if speaker_ready else "unavailable", "asrStatus": "ready" if self.provider.ready and gate_ready else "not_configured",
                "vadEngine": "webrtc-candidate+silero-v5" if self.capture_available and gate_ready else "unavailable"}

    def control(self, camera_id, action, command_id):
        if camera_id not in self.control_locks:
            raise KeyError(camera_id)
        # Serialize through the actual acknowledgement. A second authorized user
        # cannot resume halfway through a pause and receive a stale pause ack.
        with self.control_locks[camera_id]:
            return self._control(camera_id, action, command_id)

    def _control(self, camera_id, action, command_id):
        response = self.store.control(camera_id, action, command_id)
        current = self.store.one("SELECT desired_state,state FROM cameras WHERE id=?", (camera_id,))
        if current["desired_state"] != response["desiredState"]:
            response["acknowledged"] = False
            return response
        if action == "pause" and camera_id in self.captures:
            capture = self.captures[camera_id]
            capture.terminate_process()
            if capture.quiescent.wait(timeout=8):
                self.store.camera_status(camera_id, "paused")
                response["acknowledged"] = True
        else:
            row = self.store.one("SELECT state FROM cameras WHERE id=?", (camera_id,))
            response["acknowledged"] = row["state"] == "recording"
        return response


def main():
    token = load_secret("WORKER_API_TOKEN")
    if len(token) < 24:
        raise SystemExit("WORKER_API_TOKEN 至少需要 24 个字符；请通过环境变量或 _FILE 注入")
    cameras = json.loads(os.environ.get("CAMERAS_JSON", '[{"id":"bedroom","name":"卧室","rtspUrl":"rtsp://go2rtc:8554/bedroom"},{"id":"livingroom","name":"客厅","rtspUrl":"rtsp://go2rtc:8554/livingroom"}]'))
    if not cameras or len(cameras) > 16 or len({camera["id"] for camera in cameras}) != len(cameras):
        raise SystemExit("摄像头配置无效")
    for camera in cameras:
        if not camera["rtspUrl"].startswith(("rtsp://", "rtsps://")):
            raise SystemExit("摄像头输入必须是 RTSP")
    root = os.environ.get("VOICE_DATA_ROOT", "/data")
    store = Store(root, cameras, utc_offset=float(os.environ.get("LOCAL_UTC_OFFSET", "8")))
    application = Application(store, token, cameras, os.environ.get("FFMPEG_PATH", "ffmpeg"), int(os.environ.get("MIN_FREE_BYTES", str(1024 ** 3))))
    server = make_server(application, os.environ.get("HTTP_HOST", "0.0.0.0"), int(os.environ.get("HTTP_PORT", "1985")))

    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    application.start()
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        application.stop()
        store.close()


if __name__ == "__main__":
    main()
