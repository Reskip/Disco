import base64
import datetime as dt
import hashlib
import hmac
import io
import json
import threading
import unittest
from unittest.mock import patch

from test_worker import Fixture, FakeProvider, FakeSpeechGate
from voice_worker.asr import ASRQueue, LocalPreparationError, ResultUncertain, configured_provider
from voice_worker.tencent_asr import MAX_AUDIO_BYTES, TencentASR, signed_headers

ENV = {"ASR_ENABLED": "true", "CLOUD_UPLOAD_ENABLED": "true", "TENCENT_SECRET_ID": "synthetic-id",
       "TENCENT_SECRET_KEY": "synthetic-key", "TENCENT_ASR_REGION": "ap-beijing"}


class TencentTests(Fixture):
    def provider(self):
        return TencentASR(ENV)

    def audio(self, ident="tencent-one", audio=b"fLaC-synthetic-payload"):
        self.recording(ident)
        path = self.root / ("audio/" + ident + ".flac")
        path.write_bytes(audio)
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET sha256=? WHERE id=?", (hashlib.sha256(audio).hexdigest(), ident))
        return self.store.recording(ident), path

    def tencent_submitted(self, ident="tencent-one", task_id="7000000000000000001"):
        self.audio(ident)
        self.assertIsNotNone(self.store.reserve_submission(ident, "tencent"))
        self.store.set_state(ident, "submitted", task_id=task_id)
        return self.store.recording(ident)

    def queue(self, provider):
        return ASRQueue(self.store, provider, threading.Event(), speech_gate=FakeSpeechGate())

    @staticmethod
    def result(task_id="7000000000000000001"):
        return {"Data": {"TaskId": int(task_id), "Status": 2, "Result": "一起吃饭。", "AudioDuration": 2,
                         "ResultDetail": [{"FinalSentence": "一起吃饭。", "StartMs": 120, "EndMs": 1700,
                                           "SpeakerId": 2, "Words": [{"Word": "一起", "OffsetStartMs": 0, "OffsetEndMs": 400}]}]},
                "RequestId": "synthetic-request"}

    def test_defaults_and_both_switches_block_every_cloud_request(self):
        row, path = self.audio()
        for env in ({}, dict(ENV, ASR_ENABLED="false"), dict(ENV, CLOUD_UPLOAD_ENABLED="false")):
            provider = TencentASR(env)
            self.assertFalse(provider.ready)
            with patch("urllib.request.urlopen") as network:
                self.queue(provider).tick()
                network.assert_not_called()
            with self.assertRaises(RuntimeError):
                provider.prepare(row, path)
        self.assertIsInstance(configured_provider({}), TencentASR)

    def test_direct_payload_and_only_approved_create_options(self):
        row, path = self.audio()
        provider = self.provider()
        payload = provider.prepare(row, path)
        requests = []
        def request(action, parameters):
            requests.append((action, parameters))
            return {"Data": {"TaskId": 7000000000000000001}}
        with patch.object(provider, "request", request):
            self.assertEqual(provider.submit(payload), "7000000000000000001")
        action, parameters = requests[0]
        self.assertEqual(action, "CreateRecTask")
        self.assertEqual(parameters["EngineModelType"], "16k_zh")
        self.assertEqual(parameters["SourceType"], 1)
        self.assertEqual(parameters["DataLen"], len(path.read_bytes()))
        self.assertEqual(base64.b64decode(parameters["Data"]), path.read_bytes())
        self.assertEqual((parameters["ChannelNum"], parameters["ResTextFormat"], parameters["SpeakerDiarization"], parameters["SpeakerNumber"]), (1, 3, 1, 0))
        self.assertEqual((parameters["EmotionRecognition"], parameters["EmotionalEnergy"]), (0, 0))
        self.assertFalse(set(parameters) & {"Url", "Extra", "SpeakerRoles", "CallbackUrl"})

    def test_size_and_integrity_failure_do_not_reserve_or_submit(self):
        provider = self.provider()
        self.audio(audio=b"fLaC" + b"x" * (MAX_AUDIO_BYTES - 3))
        with patch.object(provider, "request") as request:
            self.queue(provider).tick()
            request.assert_not_called()
        self.assertEqual(self.store.recording("tencent-one")["state"], "upload_failed")
        self.assertEqual(self.store.usage()["submittedSeconds"], 0)
        self.assertEqual(self.store.rows("SELECT * FROM cleanup_queue"), [])
        row, path = self.audio("tampered")
        path.write_bytes(b"fLaC-other-payload")
        with self.assertRaises(LocalPreparationError):
            provider.prepare(row, path)

    def test_exact_size_limit_accepted(self):
        row, path = self.audio(audio=b"fLaC" + b"x" * (MAX_AUDIO_BYTES - 4))
        self.assertEqual(self.provider().prepare(row, path).length, MAX_AUDIO_BYTES)

    def test_single_post_request_signed_and_no_implicit_retries(self):
        provider = self.provider()
        captured = []
        def urlopen(request, **kwargs):
            captured.append(request)
            self.assertEqual(kwargs["timeout"], 45)
            return io.BytesIO(b'{"Response":{"Data":{"TaskId":42}}}')
        with patch("urllib.request.urlopen", urlopen), patch("voice_worker.tencent_asr.time.time", return_value=1551113065):
            provider.request("DescribeTaskStatus", {"TaskId": 42})
        self.assertEqual(len(captured), 1)
        request = captured[0]
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(json.loads(request.data), {"TaskId": 42})
        self.assertEqual(request.headers["X-tc-action"], "DescribeTaskStatus")
        self.assertIn("/2019-02-25/asr/tc3_request", request.headers["Authorization"])
        with patch("urllib.request.urlopen", side_effect=TimeoutError("synthetic timeout")) as network:
            with self.assertRaises(TimeoutError):
                provider.request("CreateRecTask", {})
            self.assertEqual(network.call_count, 1)

    def test_tc3_matches_independent_official_algorithm_vector(self):
        # Tencent's public example uses this exact canonical request shape.
        payload = b'{"Limit": 1, "Filters": [{"Values": ["\\u672a\\u547d\\u540d"], "Name": "instance-name"}]}'
        canonical = ("POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:cvm.tencentcloudapi.com\n"
                     "x-tc-action:describeinstances\n\ncontent-type;host;x-tc-action\n" + hashlib.sha256(payload).hexdigest())
        self.assertEqual(hashlib.sha256(canonical.encode()).hexdigest(), "7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84")
        key = b"TC3synthetic-key"
        for item in (b"2019-02-25", b"cvm", b"tc3_request"):
            key = hmac.digest(key, item, "sha256")
        string_to_sign = b"TC3-HMAC-SHA256\n1551113065\n2019-02-25/cvm/tc3_request\n7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84"
        expected = hmac.digest(key, string_to_sign, "sha256").hex()
        headers = signed_headers("synthetic-id", "synthetic-key", "DescribeInstances", payload, 1551113065,
                                 service="cvm", host="cvm.tencentcloudapi.com", version="2017-03-12")
        self.assertTrue(headers["Authorization"].endswith("Signature=" + expected))

    def test_unknown_submit_is_persistent_and_never_resubmitted(self):
        self.audio()
        provider = self.provider()
        with patch.object(provider, "request", side_effect=TimeoutError("lost response")) as request:
            self.queue(provider).tick()
            self.queue(provider).tick()
        self.assertEqual(request.call_count, 1)
        self.assertEqual(self.store.recording("tencent-one")["state"], "submission_unknown")
        self.assertEqual(self.store.usage()["submittedSeconds"], 2)
        self.assertEqual(self.store.rows("SELECT * FROM cleanup_queue"), [])
        self.assertEqual(self.store.one("SELECT provider FROM attempts")["provider"], "tencent")

    def test_restart_poll_uses_persisted_provider_task_and_normalizes_sentences(self):
        self.tencent_submitted()
        self.store.close()
        from voice_worker.store import Store
        from test_worker import CAMERAS
        self.store = Store(self.root, CAMERAS)
        provider = self.provider()
        with patch.object(provider, "request", return_value=self.result()) as request:
            self.queue(provider).tick()
        request.assert_called_once_with("DescribeTaskStatus", {"TaskId": 7000000000000000001})
        utterance = self.store.utterances("tencent-one")[0]
        self.assertEqual((utterance["text"], utterance["startSeconds"], utterance["endSeconds"]), ("一起吃饭。", 0.12, 1.7))
        self.assertEqual((utterance["person"], utterance["speakerLocalId"]), ("未知", "2"))
        self.assertEqual(self.store.usage()["actualSeconds"], 2)
        self.assertEqual(self.store.rows("SELECT * FROM cleanup_queue"), [])
        cached = json.loads((self.root / "transcripts" / "tencent-one" / "1.json").read_text(encoding="utf-8"))
        self.assertEqual(cached["provider"], "tencent")
        self.assertEqual(cached["providerResult"]["Data"]["ResultDetail"][0]["Words"][0]["OffsetEndMs"], 400)
        self.assertEqual(cached["result"]["transcripts"][0]["sentences"][0]["words"],
                         [{"begin_time":120,"end_time":520,"text":"一起"}])

    def test_local_turn_failure_recovers_from_durable_result_without_another_cloud_call(self):
        row = self.tencent_submitted()
        provider = self.provider()
        queue = self.queue(provider)
        queue.result_preparer = lambda recording,result: (_ for _ in ()).throw(RuntimeError('synthetic native failure'))
        with patch.object(provider, 'request', return_value=self.result()) as request:
            queue.poll_one(row)
        request.assert_called_once_with('DescribeTaskStatus', {'TaskId':7000000000000000001})
        self.assertEqual(self.store.recording(row['id'])['state'], 'submitted')
        self.assertTrue((self.root/'transcripts'/row['id']/'1.json').is_file())
        prepared = []
        def recover(recording,result):
            prepared.append(recording['id'])
            result = json.loads(json.dumps(result))
            result['transcripts'][0]['sentences'][0]['speaker_id']='local:voice:0'
            return result
        queue.result_preparer=recover
        with patch.object(provider, 'request') as request:
            queue.poll_one(self.store.recording(row['id']))
            request.assert_not_called()
        self.assertEqual(prepared, [row['id']])
        self.assertEqual(self.store.utterances(row['id'])[0]['speakerLocalId'], 'local:voice:0')
        self.assertEqual(self.store.recording(row['id'])['state'], 'completed')

    def test_24_hour_expiry_never_queries_or_resubmits(self):
        self.tencent_submitted()
        before = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=24, seconds=1)).isoformat()
        with self.store.tx() as db:
            db.execute("UPDATE attempts SET created_at=?", (before,))
        provider = self.provider()
        with patch.object(provider, "request") as request:
            self.queue(provider).tick()
            request.assert_not_called()
        self.assertEqual(self.store.recording("tencent-one")["state"], "result_unknown")

    def test_task_id_reuse_keeps_local_recording_identity(self):
        self.tencent_submitted("first", "42")
        self.tencent_submitted("second", "42")
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM recordings WHERE task_id='42'")["n"], 2)
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM attempts WHERE provider='tencent'")["n"], 2)

    def test_other_provider_jobs_and_cleanup_are_not_touched(self):
        self.submitted("legacy")
        self.store.enqueue_cleanup("legacy")
        provider = self.provider()
        with patch.object(provider, "request") as request:
            self.queue(provider).tick()
            request.assert_not_called()
        self.assertEqual(self.store.recording("legacy")["state"], "submitted")
        self.assertEqual(len(self.store.rows("SELECT * FROM cleanup_queue")), 1)

    def test_missing_details_or_mismatched_task_are_unknown(self):
        row = self.tencent_submitted()
        provider = self.provider()
        for response in ({"Data": {"TaskId": 7000000000000000001, "Status": 2}}, self.result("999")):
            with patch.object(provider, "request", return_value=response):
                self.queue(provider).poll_one(row)
            self.assertEqual(self.store.recording("tencent-one")["state"], "result_unknown")

    def test_successful_null_details_with_empty_text_completes_without_resubmitting(self):
        row = self.tencent_submitted()
        provider = self.provider()
        response = self.result()
        response["Data"].update(Result="", ResultDetail=None)
        queue = self.queue(provider)
        with patch.object(provider, "request", return_value=response) as request:
            queue.poll_one(row)
            queue.tick()
            queue.tick()
        request.assert_called_once_with("DescribeTaskStatus", {"TaskId": int(row["task_id"])})
        self.assertEqual(self.store.recording(row["id"])["state"], "completed")
        self.assertEqual(self.store.utterances(row["id"]), [])
        self.assertEqual(self.store.usage()["submittedSeconds"], 2)
        self.assertEqual(self.store.usage()["actualSeconds"], 2)
        cached = json.loads((self.root / "transcripts" / row["id"] / "1.json").read_text(encoding="utf-8"))
        self.assertIsNone(cached["providerResult"]["Data"]["ResultDetail"])
        self.assertEqual(cached["result"]["transcripts"][0]["sentences"], [])

    def test_null_or_invalid_details_do_not_hide_text_or_incomplete_results(self):
        provider = self.provider()
        cases = [
            {"Result": "有文字却没有时间明细。", "ResultDetail": None},
            {"ResultDetail": None},
            {"Result": ""},
            {"Result": "", "ResultDetail": {}},
            {"Result": None, "ResultDetail": []},
            {"Result": {"invalid": "type"}, "ResultDetail": None},
        ]
        for fields in cases:
            with self.subTest(fields=fields):
                response = {"Data": {"TaskId": 42, "Status": 2, **fields}}
                with patch.object(provider, "request", return_value=response) as request:
                    with self.assertRaises(ResultUncertain):
                        provider.poll("42")
                request.assert_called_once_with("DescribeTaskStatus", {"TaskId": 42})


if __name__ == "__main__":
    unittest.main()
