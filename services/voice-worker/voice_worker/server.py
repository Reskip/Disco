import hmac
import json
import re
import shutil
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .store import Conflict
from .speakers import SpeakerReferenceError
from .summary_store import SummaryStore
from .review_store import ReviewStore
from .review_access import ReviewAccessStore
from .conversation_audio import ConversationAudioError, MAX_RENDER_SECONDS, pcm_blocks, plan_conversation, wav_header


def byte_range(header, size):
    if not header:
        return 0, size - 1, False
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", header)
    if not match or not any(match.groups()) or size == 0:
        raise ValueError("无效音频范围")
    first, last = match.groups()
    if first:
        start = int(first)
        end = min(size - 1, int(last)) if last else size - 1
    else:
        if int(last) <= 0:
            raise ValueError("无效音频范围")
        start, end = max(0, size - int(last)), size - 1
    if start > end or start >= size:
        raise ValueError("音频范围超出文件大小")
    return start, end, True


def make_server(application, host="0.0.0.0", port=1985):
    summaries = SummaryStore(application.store)
    reviews = ReviewStore(application.store)
    review_access = ReviewAccessStore(application.store)
    conversation_slot = threading.BoundedSemaphore(1)
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            self.connection.settimeout(30)

        def log_message(self, *_args):
            # Request paths, query terms and authorization headers are private.
            pass

        def send_bytes(self, status, payload, mime="application/json; charset=utf-8", extra=None):
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)

        def send_json(self, status, value, extra=None):
            self.send_bytes(status, json.dumps(value, ensure_ascii=False).encode("utf-8"), extra=extra)

        def read_json(self, maximum=65536):
            declared = self.headers.get_all("Content-Length", [])
            if len(declared) != 1 or not re.fullmatch(r"[0-9]+", declared[0]) or self.headers.get("Transfer-Encoding"):
                raise ValueError("请求体长度无效")
            length = int(declared[0])
            if length <= 0 or maximum is not None and length > maximum:
                raise ValueError("请求体大小无效")
            # Only the authenticated summary route passes maximum=None.
            # Read actual bytes incrementally instead of preallocating an
            # arbitrary declared Content-Length before the client sends it.
            payload = bytearray()
            remaining = length
            while remaining:
                block = self.rfile.read(min(65536, remaining))
                if not block:
                    raise ValueError("请求体不完整")
                payload.extend(block)
                remaining -= len(block)
            data = json.loads(payload)
            if not isinstance(data, dict):
                raise ValueError("请求必须是 JSON 对象")
            return data

        def dispatch(self):
            url = urllib.parse.urlsplit(self.path)
            path = url.path.rstrip("/")
            if self.command in ("GET", "HEAD") and path == "/health":
                self.send_json(200, {"status": "ok", "service": "disco-voice-worker", "version": "0.1.0"})
                return
            expected = "Bearer " + application.token
            if not hmac.compare_digest(self.headers.get("Authorization", ""), expected):
                self.close_connection = True
                self.send_json(401, {"error": "需要设备授权"})
                return
            params = {key: values[-1] for key, values in urllib.parse.parse_qs(url.query).items()}
            store = application.store
            if self.command == "GET" and path == "/v1/status":
                self.send_json(200, application.status())
            elif self.command == "GET" and path == "/v1/recordings":
                self.send_json(200, store.search(params))
            elif self.command == "GET" and path == "/v1/activity":
                self.send_json(200, store.activity(params))
            elif self.command == 'POST' and path in ('/v1/review-access/check','/v1/review-access/requests','/v1/review-access/list'):
                action = path.rsplit('/',1)[1]
                self.send_json(200, getattr(review_access, {'requests':'request'}.get(action,action))(self.read_json(180*1024)))
            elif self.command == 'POST' and re.fullmatch(r'/v1/review-access/[A-Za-z0-9_-]+/decision', path):
                self.send_json(200, review_access.decide(path.split('/')[-2], self.read_json()))
            elif self.command == 'POST' and path == '/v1/review-access/export':
                body = self.read_json()
                # Keep the export set fixed while checking and collecting text.
                with store.lock:
                    review_access.require_export(body)
                    self.export(body.get('filters') or {})
            elif self.command == "GET" and path == "/v1/reviews/pending":
                self.send_json(200, reviews.pending(params.get("limit", 1)))
            elif self.command == "POST" and path == "/v1/reviews/enqueue":
                self.send_json(200, reviews.enqueue(self.read_json().get("recordingIds")))
            elif self.command == "GET" and re.fullmatch(r"/v1/reviews/[a-f0-9]{64}", path):
                self.send_json(200, reviews.get(path.rsplit("/", 1)[1]))
            elif self.command == "POST" and re.fullmatch(r"/v1/reviews/[a-f0-9]{64}/(claim|complete|fail)", path):
                parts = path.split("/")
                self.send_json(200, getattr(reviews, parts[-1])(parts[-2], self.read_json(320 * 1024)))
            elif self.command == "GET" and path == "/v1/speakers":
                service = getattr(application, "speakers", None)
                self.send_json(200, service.status() if service else {"available": False, "items": [], "message": "声纹模型尚未安装；可逐句手动修正人物"})
            elif self.command == "POST" and path == "/v1/speakers":
                service = getattr(application, "speakers", None)
                if not service:
                    self.close_connection = True
                    self.send_json(501, {"error": "声纹登记尚未实现"})
                else:
                    self.send_json(201, service.enroll(self.read_json()))
            elif self.command == "GET" and re.fullmatch(r"/v1/speakers/[A-Za-z0-9_-]+/samples", path):
                service = getattr(application, "speakers", None)
                if not service:
                    raise KeyError("speaker")
                self.send_json(200, service.references(path.split("/")[-2]))
            elif self.command == "DELETE" and re.fullmatch(r"/v1/speakers/[A-Za-z0-9_-]+/samples/[A-Za-z0-9_-]+", path):
                service = getattr(application, "speakers", None)
                if not service:
                    raise KeyError("speaker")
                parts = path.split("/")
                self.send_json(200, service.delete_sample(parts[-3], parts[-1], self.read_json()))
            elif self.command == "POST" and re.fullmatch(r"/v1/speakers/[A-Za-z0-9_-]+/samples", path):
                service = getattr(application, "speakers", None)
                if not service:
                    raise KeyError("speaker")
                self.send_json(200, service.add_samples(path.split("/")[-2], self.read_json()))
            elif self.command == "PATCH" and re.fullmatch(r"/v1/speakers/[A-Za-z0-9_-]+", path):
                service = getattr(application, "speakers", None)
                if not service:
                    raise KeyError("speaker")
                self.send_json(200, service.update_color(path.rsplit("/", 1)[1], self.read_json()))
            elif self.command == "DELETE" and re.fullmatch(r"/v1/speakers/[A-Za-z0-9_-]+", path):
                service = getattr(application, "speakers", None)
                if not service:
                    raise KeyError("speaker")
                body = self.read_json()
                self.send_json(200, service.delete(path.rsplit("/", 1)[1], body.get("expectedVersion"), body.get("actorUserId")))
            elif self.command == "GET" and re.fullmatch(r"/v1/summary-source/\d{4}-\d{2}-\d{2}", path):
                self.send_json(200, summaries.snapshot(path.rsplit("/", 1)[1], params.get("camera_id") or None))
            elif re.fullmatch(r"/v1/summaries/\d{4}-\d{2}-\d{2}", path) and self.command in ("GET", "PUT"):
                day = path.rsplit("/", 1)[1]
                camera = params.get("camera_id") or None
                if self.command == "GET":
                    self.send_json(200, summaries.get(day, camera))
                else:
                    self.send_json(200, summaries.put(day, camera, self.read_json(None)))
            elif self.command == "GET" and path == "/v1/export":
                self.export(params)
            elif self.command == "POST" and path == "/v1/conversations/audio":
                self.conversation_audio(self.read_json(160 * 1024))
            else:
                self.dispatch_item(path)

        def dispatch_item(self, path):
            store = application.store
            match = re.fullmatch(r"/v1/recordings/([A-Za-z0-9_-]+)(/audio|/retry)?", path)
            if match:
                recording_id, action = match.groups()
                row = store.recording(recording_id)
                if not row:
                    raise KeyError(recording_id)
                if action == "/audio" and self.command in ("GET", "HEAD"):
                    self.audio(row)
                elif action == "/retry" and self.command == "POST":
                    # Drain the optional small JSON body for keep-alive clients.
                    if int(self.headers.get("Content-Length", "0")):
                        self.read_json()
                    self.send_json(200, store.retry(recording_id))
                elif action is None and self.command == "GET":
                    utterances = store.utterances(recording_id)
                    public = store.public_recording(row)
                    public["utteranceCount"] = len(utterances)
                    self.send_json(200, {"recording": public, "utterances": utterances, "reviewTopics": reviews.topics([recording_id])})
                else:
                    self.send_json(405, {"error": "不支持此操作"})
                return
            match = re.fullmatch(r"/v1/utterances/([A-Za-z0-9_-]+)", path)
            if match and self.command == "PATCH":
                self.send_json(200, store.correct(match[1], self.read_json()))
                return
            match = re.fullmatch(r"/v1/cameras/([A-Za-z0-9_-]+)/control", path)
            if match and self.command == "POST":
                body = self.read_json()
                self.send_json(200, application.control(match[1], body.get("action"), body.get("commandId")))
                return
            self.close_connection = True
            self.send_json(404, {"error": "未找到接口"})

        def conversation_audio(self, body):
            if not conversation_slot.acquire(blocking=False):
                raise ConversationAudioError(429, "正在准备另一段录音，请稍后再试")
            blocks = None
            started = False
            try:
                plan, samples = plan_conversation(application.store, body.get("recordingIds"))
                ffmpeg = getattr(getattr(application, "archive", None), "ffmpeg", "ffmpeg")
                if not shutil.which(ffmpeg):
                    raise ConversationAudioError(503, "音频处理暂时不可用")
                blocks = pcm_blocks(plan, ffmpeg, time.monotonic() + MAX_RENDER_SECONDS)
                # Validate and decode the first block before committing a response.
                first = next(blocks)
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(44 + samples * 2))
                self.send_header("Cache-Control", "private, no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                started = True
                self.wfile.write(wav_header(samples))
                self.wfile.write(first)
                for block in blocks:
                    self.wfile.write(block)
            except Exception:
                if not started:
                    raise
                # A failed/aborted stream must not become a short but valid WAV.
                # Content-Length lets the browser reject incomplete downloads.
                self.close_connection = True
            finally:
                try:
                    if blocks is not None:
                        blocks.close()
                finally:
                    conversation_slot.release()

        def audio(self, row):
            path = (application.store.root / row["path"]).resolve()
            path.relative_to(application.store.root / "audio")
            if not path.is_file():
                self.send_json(410, {"error": "音频文件不可用"})
                return
            size = path.stat().st_size
            try:
                start, end, partial = byte_range(self.headers.get("Range"), size)
            except ValueError:
                self.send_bytes(416, b"", extra={"Content-Range": "bytes */" + str(size)})
                return
            self.send_response(206 if partial else 200)
            self.send_header("Content-Type", "audio/flac")
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if partial:
                self.send_header("Content-Range", "bytes " + str(start) + "-" + str(end) + "/" + str(size))
            self.end_headers()
            if self.command == "HEAD":
                return
            with path.open("rb") as stream:
                stream.seek(start)
                remaining = end - start + 1
                while remaining:
                    block = stream.read(min(65536, remaining))
                    if not block:
                        break
                    self.wfile.write(block)
                    remaining -= len(block)

        def export(self, params):
            format_name = params.get("format", "jsonl")
            if format_name not in ("txt", "jsonl"):
                raise ValueError("仅支持 txt 或 jsonl")
            params = dict(params, limit=1000, offset=0)
            lines, count = [], 0
            while True:
                page = application.store.search(params)
                for row in page["items"]:
                    utterances = application.store.utterances(row["id"])
                    if format_name == "jsonl":
                        # Export only public projections; never raw database rows or provider JSON.
                        lines.append(json.dumps({"recording": row, "utterances": utterances}, ensure_ascii=False))
                    else:
                        lines.append(row["startedAt"] + " " + row["cameraName"] + " [" + row["id"] + "]")
                        for utterance in utterances:
                            lines.append("[%.3f-%.3f] %s：%s" % (utterance["startSeconds"], utterance["endSeconds"], utterance["person"], utterance["text"]))
                    count += 1
                params["offset"] += len(page["items"])
                if params["offset"] >= page["total"] or not page["items"]:
                    break
                if count >= 10000:
                    raise ValueError("导出超过一万段，请缩小日期范围")
            mime = "application/x-ndjson; charset=utf-8" if format_name == "jsonl" else "text/plain; charset=utf-8"
            self.send_bytes(200, ("\n".join(lines) + "\n").encode("utf-8"), mime,
                            {"Content-Disposition": 'attachment; filename="disco-voice.' + format_name + '"'})

        def handle_request(self):
            try:
                self.dispatch()
            except ConversationAudioError as error:
                self.close_connection = True
                self.send_json(error.status, {"error": str(error)})
            except Conflict as error:
                self.send_json(409, {"error": str(error)})
            except PermissionError:
                self.close_connection = True
                self.send_json(403, {'error':'回看需要双方同意'})
            except SpeakerReferenceError as error:
                self.close_connection = True
                self.send_json(422, {"error": "声纹参考不满足条件", "code": error.code},
                               {"X-Disco-Voice-Error": error.code})
            except KeyError:
                self.send_json(404, {"error": "未找到记录"})
            except (ValueError, TypeError, json.JSONDecodeError):
                self.close_connection = True
                self.send_json(400, {"error": "参数无效"})
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                self.close_connection = True
            except Exception:
                self.close_connection = True
                self.send_json(500, {"error": "服务暂时不可用"})

        do_GET = do_HEAD = do_POST = do_PATCH = do_PUT = do_DELETE = handle_request

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    return server
