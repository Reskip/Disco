"""Tencent recorded ASR, with standard-library TC3 signing and direct FLAC data."""

import base64
import datetime as dt
import hashlib
import hmac
import json
import math
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path

from .asr import LocalPreparationError, RejectedSubmission, ResultUncertain

# Use the stricter decimal interpretation of the documented 5 MB limit.
MAX_AUDIO_BYTES = 5_000_000


def signed_headers(secret_id, secret_key, action, payload, timestamp, region="ap-beijing", token=None,
                   service="asr", host="asr.tencentcloudapi.com", version="2019-06-14"):
    date = dt.datetime.fromtimestamp(timestamp, dt.timezone.utc).strftime("%Y-%m-%d")
    content_type = "application/json; charset=utf-8"
    canonical_headers = "content-type:%s\nhost:%s\nx-tc-action:%s\n" % (content_type, host, action.lower())
    signed = "content-type;host;x-tc-action"
    canonical = "POST\n/\n\n" + canonical_headers + "\n" + signed + "\n" + hashlib.sha256(payload).hexdigest()
    scope = date + "/" + service + "/tc3_request"
    to_sign = "TC3-HMAC-SHA256\n" + str(timestamp) + "\n" + scope + "\n" + hashlib.sha256(canonical.encode()).hexdigest()
    key = ("TC3" + secret_key).encode()
    for value in (date, service, "tc3_request"):
        key = hmac.new(key, value.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    headers = {"Content-Type": content_type, "Host": host, "X-TC-Action": action,
               "X-TC-Timestamp": str(timestamp), "X-TC-Version": version,
               "Authorization": "TC3-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s" % (secret_id, scope, signed, signature)}
    if region:
        headers["X-TC-Region"] = region
    if token:
        headers["X-TC-Token"] = token
    return headers


class TencentAPIError(Exception):
    def __init__(self, code):
        self.code = code if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_.]{1,150}", code) else "UnknownError"
        super().__init__(self.code)


class LocalAudioPayload:
    def __init__(self, audio_bytes):
        self.data = base64.b64encode(audio_bytes).decode("ascii")
        self.length = len(audio_bytes)


class TencentASR:
    name = "tencent"
    direct_upload = True
    max_task_age_seconds = 86400

    def __init__(self, environment=None):
        self.env = dict(os.environ if environment is None else environment)
        for key in ("TENCENT_SECRET_ID", "TENCENT_SECRET_KEY", "TENCENT_SESSION_TOKEN"):
            if self.env.get(key + "_FILE"):
                self.env[key] = Path(self.env[key + "_FILE"]).read_text(encoding="utf-8").strip()
        self.enabled = self.env.get("ASR_ENABLED", "false").lower() == "true"
        self.upload_enabled = self.env.get("CLOUD_UPLOAD_ENABLED", "false").lower() == "true"
        self.ready = self.enabled and self.upload_enabled and all(self.env.get(key) for key in ("TENCENT_SECRET_ID", "TENCENT_SECRET_KEY"))
        self.region = self.env.get("TENCENT_ASR_REGION", "ap-beijing")

    def require_ready(self):
        if not self.ready:
            raise RuntimeError("腾讯云识别/上传未启用或授权不完整")

    def prepare(self, recording, path):
        self.require_ready()
        # Validate the actual FLAC file, not a duration estimate. This happens
        # before reserving any paid submission or opening a network connection.
        with path.open("rb") as stream:
            audio = stream.read(MAX_AUDIO_BYTES + 1)
        if len(audio) > MAX_AUDIO_BYTES:
            raise LocalPreparationError("音频文件超过腾讯云直传 5 MB 上限，未上传；须缩短片段")
        if not audio or audio[:4] != b"fLaC":
            raise LocalPreparationError("本地 FLAC 文件无效，未上传")
        if hashlib.sha256(audio).hexdigest() != recording["sha256"]:
            raise LocalPreparationError("本地音频校验失败，未上传")
        return LocalAudioPayload(audio)

    def request(self, action, data):
        self.require_ready()
        payload = json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        headers = signed_headers(self.env["TENCENT_SECRET_ID"], self.env["TENCENT_SECRET_KEY"], action,
                                 payload, int(time.time()), self.region, self.env.get("TENCENT_SESSION_TOKEN"))
        request = urllib.request.Request("https://asr.tencentcloudapi.com/", data=payload, method="POST", headers=headers)
        # Exactly one HTTP attempt: a timeout during CreateRecTask is ambiguous.
        with urllib.request.urlopen(request, timeout=45) as response:
            raw = response.read(20 * 1024 * 1024 + 1)
        if len(raw) > 20 * 1024 * 1024:
            raise RuntimeError("腾讯云响应过大")
        decoded = json.loads(raw).get("Response")
        if not isinstance(decoded, dict):
            raise RuntimeError("腾讯云响应不完整")
        if "Error" in decoded:
            raise TencentAPIError(decoded["Error"].get("Code"))
        return decoded

    def submit(self, payload):
        if not isinstance(payload, LocalAudioPayload) or not 0 < payload.length <= MAX_AUDIO_BYTES:
            raise RejectedSubmission("本地音频提交数据无效，未发送")
        parameters = {"EngineModelType": "16k_zh", "ChannelNum": 1, "ResTextFormat": 3,
                      "SourceType": 1, "Data": payload.data, "DataLen": payload.length,
                      "SpeakerDiarization": 1, "SpeakerNumber": 0,
                      "EmotionRecognition": 0, "EmotionalEnergy": 0,
                      "FilterDirty": 0, "FilterPunc": 0, "FilterModal": 0}
        try:
            response = self.request("CreateRecTask", parameters)
        except TencentAPIError as error:
            definitive = ("AuthFailure", "UnauthorizedOperation", "InvalidParameter", "InvalidParameterValue", "MissingParameter",
                          "OperationDenied", "LimitExceeded", "RequestLimitExceeded", "UnsupportedOperation")
            if error.code.split(".")[0] in definitive:
                raise RejectedSubmission("腾讯云明确拒绝提交（" + error.code + "）") from None
            raise
        except urllib.error.HTTPError as error:
            if 400 <= error.code < 500 and error.code != 408:
                raise RejectedSubmission("腾讯云明确拒绝提交（HTTP " + str(error.code) + "）") from None
            raise
        task_id = response.get("Data", {}).get("TaskId")
        if isinstance(task_id, bool) or not isinstance(task_id, int) or not 0 < task_id < 2 ** 64:
            raise RuntimeError("腾讯云未返回有效任务编号")
        return str(task_id)

    def poll(self, task_id):
        if not isinstance(task_id, str) or not task_id.isdecimal() or not 0 < int(task_id) < 2 ** 64:
            raise ResultUncertain("腾讯云任务编号无效，禁止重新提交")
        try:
            response = self.request("DescribeTaskStatus", {"TaskId": int(task_id)})
        except TencentAPIError as error:
            if error.code in ("InvalidParameter.TaskId", "InvalidParameterValue.TaskId", "ResourceNotFound"):
                raise ResultUncertain("腾讯云任务不存在或已过期，禁止重新提交") from None
            raise
        data = response.get("Data")
        if not isinstance(data, dict) or str(data.get("TaskId")) != task_id:
            raise ResultUncertain("腾讯云返回的任务编号不一致，禁止重新提交")
        status = data.get("Status")
        if isinstance(status, bool) or status not in (0, 1, 2, 3):
            raise ResultUncertain("腾讯云任务状态未知，禁止重新提交")
        normalized = {"output": {"task_status": {0: "PENDING", 1: "RUNNING", 2: "SUCCEEDED", 3: "FAILED"}[status]}}
        if status == 2:
            details = data.get("ResultDetail")
            text_result = data.get("Result")
            # Tencent returns an explicit null detail array for successful tasks
            # with no recognized words. Missing fields or text without details
            # remain uncertain; they must never trigger a fresh submission.
            if "ResultDetail" in data and details is None and isinstance(text_result, str) and not text_result.strip():
                details = []
            if not isinstance(details, list):
                raise ResultUncertain("腾讯云结果缺少句子明细，禁止重新提交")
            if not details and (not isinstance(text_result, str) or text_result.strip()):
                raise ResultUncertain("腾讯云文字与句子明细不一致，禁止重新提交")
            sentences = []
            for sentence in details:
                if not isinstance(sentence, dict):
                    raise ResultUncertain("腾讯云句子明细不完整，禁止重新提交")
                begin, end, text = sentence.get("StartMs"), sentence.get("EndMs"), sentence.get("FinalSentence")
                if (isinstance(begin, bool) or isinstance(end, bool) or not isinstance(begin, int)
                        or not isinstance(end, int) or not 0 <= begin <= end or not isinstance(text, str)):
                    raise ResultUncertain("腾讯云句子时间或文字无效，禁止重新提交")
                item = {"begin_time": begin, "end_time": end, "text": text}
                if sentence.get("SpeakerId") is not None:
                    item["speaker_id"] = str(sentence["SpeakerId"])
                words = sentence.get("Words")
                if isinstance(words, list):
                    aligned = []
                    for word in words:
                        if not isinstance(word, dict):
                            break
                        first, last, token = word.get("OffsetStartMs"), word.get("OffsetEndMs"), word.get("Word")
                        if (any(isinstance(value, bool) or not isinstance(value, int) for value in (first, last))
                                or not 0 <= first <= last <= end - begin or not isinstance(token, str)):
                            break
                        aligned.append({"begin_time": begin + first, "end_time": begin + last, "text": token})
                    else:
                        item["words"] = aligned
                sentences.append(item)
            duration = data.get("AudioDuration")
            if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(duration) or duration < 0:
                duration = None
            normalized.update({"inline_result": {"transcripts": [{"channel_id": 0, "sentences": sentences}]},
                               "provider_result": response, "usage": {"duration": duration}})
        return normalized
