import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from types import SimpleNamespace
from unittest.mock import patch

from voice_worker.store import Store, Conflict
from voice_worker.server import make_server
from voice_worker.summary_store import SummaryStore


class SummaryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="disco-summary-test-")
        self.store = Store(Path(self.temporary.name), [{"id": "bedroom", "name": "卧室"}, {"id": "livingroom", "name": "客厅"}])
        self.summaries = SummaryStore(self.store)

    def tearDown(self):
        self.store.close()
        self.temporary.cleanup()

    def recording(self):
        self.store.register_recording({"id": "rec", "camera_id": "bedroom", "session_id": "sess", "path": "audio/rec.flac", "sha256": "test", "sample_offset": 0, "started_at": "2026-10-29T15:59:55.000+00:00", "ended_at": "2026-10-29T16:00:10.000+00:00", "duration": 15, "created_at": "2026-10-29T16:00:10.000+00:00", "vad_speech_frames": 10})
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='completed' WHERE id='rec'")
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('before','rec',1,3,'昨天的一句','昨天的一句')")
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('after','rec',7,10,'今天的一句','今天的一句')")

    def test_snapshot_uses_sentence_time_across_midnight_and_camera_scope(self):
        self.recording()
        yesterday = self.summaries.snapshot("2026-10-29")
        today = self.summaries.snapshot("2026-10-30")
        self.assertEqual([s["id"] for s in yesterday["sources"]], ["before"])
        self.assertEqual([s["id"] for s in today["sources"]], ["after"])
        self.assertEqual(today["coverage"]["completedRecordings"], 1)
        self.assertEqual(self.summaries.snapshot("2026-10-30", "livingroom")["sources"], [])

    def test_corrections_and_known_person_changes_invalidate_snapshot(self):
        self.recording()
        before = self.summaries.snapshot("2026-10-30")
        self.store.correct("after", {"expectedVersion": 1, "person": "甲", "actorUserId": "synthetic-user"})
        after = self.summaries.snapshot("2026-10-30")
        self.assertNotEqual(before["inputFingerprint"], after["inputFingerprint"])
        self.assertEqual(after["sources"][0]["version"], 2)
        self.assertEqual(after["sources"][0]["person"], "甲")

    def test_rejected_raw_noise_is_not_reported_as_waiting_conversation(self):
        self.recording()
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='not_speech' WHERE id='rec'")
        value = self.summaries.snapshot("2026-10-30")
        self.assertEqual(value["coverage"], {"recordings": 0, "completedRecordings": 0, "pendingRecordings": 0, "utterances": 0})
        self.assertEqual(value["sources"], [])
        self.assertIsNotNone(self.store.recording("rec"))

    def test_nas_compare_and_swap_preserves_previous_summary(self):
        one = self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": {"status": "queued", "summary": None}})
        self.assertEqual(one["version"], 1)
        with self.assertRaises(Conflict):
            self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": {"status": "failed"}})
        self.assertEqual(self.summaries.get("2026-10-30")["status"], "queued")
        other = self.summaries.put("2026-10-30", "bedroom", {"expectedVersion": 0, "document": {"status": "empty"}})
        self.assertEqual(other["version"], 1)

    def test_invalid_scopes_and_documents_fail_without_write(self):
        for day in ("2026-02-30", "../2026-10-30"):
            with self.assertRaises(ValueError): self.summaries.snapshot(day)
        with self.assertRaises(KeyError): self.summaries.snapshot("2026-10-30", "unconfigured")
        with self.assertRaises(ValueError): self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": {"status": "invalid"}})
        with self.assertRaises(ValueError): self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": {"status": "ready", "invalid": float('nan')}})
        with self.assertRaises(KeyError): self.summaries.get("2026-10-30")

    def synthetic_sources(self, count, text):
        return [{"id": f"source-{index}", "version": 1, "startSeconds": 7, "endSeconds": 10,
                 "text": text, "displayText": text, "textSource": "asr", "person": "未知"}
                for index in range(count)]

    def test_normal_full_day_above_legacy_750kb_keeps_every_source(self):
        self.recording()
        sources = self.synthetic_sources(2623, "这是一段合成的日常谈话内容。" * 4)
        with patch.object(self.store, "utterances", return_value=sources):
            snapshot = self.summaries.snapshot("2026-10-30")
        size = len(json.dumps(snapshot, ensure_ascii=False).encode("utf-8"))
        self.assertGreater(size, 750000)
        self.assertEqual(len(snapshot["sources"]), 2623)
        self.assertEqual(snapshot["coverage"]["utterances"], 2623)
        self.assertEqual({item["id"] for item in snapshot["sources"]}, {item["id"] for item in sources})

    def test_snapshot_exceeds_former_10000_source_and_8mib_limits_without_truncation(self):
        self.recording()
        sources = self.synthetic_sources(10001, "合成"*60)
        topics = [{"text": "合成话题", "sourceIds": ["source-10000"]}]
        with patch.object(self.store, "utterances", return_value=sources), patch("voice_worker.review_store.ReviewStore.topics", return_value=topics):
            snapshot = self.summaries.snapshot("2026-10-30")
        self.assertGreater(len(json.dumps(snapshot, ensure_ascii=False).encode()), 8*1024*1024)
        self.assertEqual(len(snapshot['sources']), 10001)
        self.assertEqual(snapshot['coverage']['utterances'], 10001)
        self.assertEqual({item['id']: item['text'] for item in snapshot['sources']}, {item['id']: item['text'] for item in sources})
        self.assertEqual(snapshot['reviewTopics'], topics)
        import hashlib
        canonical = json.dumps(snapshot['sources'], ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
        self.assertEqual(snapshot['inputFingerprint'], hashlib.sha256(canonical).hexdigest())

    def test_large_summary_document_is_compact_utf8_and_preserves_cas(self):
        document = {"status": "ready", "summary": "合成"+"x"*(12*1024*1024+1), "sources": [{"id": "source", "text": "原文"}]}
        self.assertGreater(len(json.dumps(document, ensure_ascii=False).encode()), 12*1024*1024)
        saved = self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": document})
        self.assertEqual(saved["summary"], document["summary"])
        raw = self.store.one("SELECT document FROM daily_summaries")["document"]
        self.assertEqual(raw, json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
        with self.assertRaises(Conflict):
            self.summaries.put("2026-10-30", None, {"expectedVersion": 0, "document": document})
        self.assertEqual(self.summaries.get("2026-10-30")["version"], 1)

    def test_full_day_topics_batch_sql_parameters_without_duplicating_cross_recording_topics(self):
        self.recording()
        original = self.store.recording('rec')
        rows = [{**original, 'id': f'rec{index}'} for index in range(1101)]
        def utterances(ident):
            return [{**self.synthetic_sources(1, '合成原文')[0], 'id': ident+'-u'}]
        topic = {'text': '跨录音话题', 'sourceIds': ['rec0-u', 'rec1000-u']}
        with patch.object(self.store, 'rows', return_value=rows), patch.object(self.store, 'utterances', side_effect=utterances), patch('voice_worker.review_store.ReviewStore.topics', return_value=[topic]) as topics:
            snapshot = self.summaries.snapshot('2026-10-30')
        self.assertEqual(snapshot['reviewTopics'], [topic])
        batches = [call.args[0] for call in topics.call_args_list]
        self.assertEqual(len(batches), 3)
        self.assertTrue(all(len(batch) <= 500 for batch in batches))
        self.assertEqual({ident for batch in batches for ident in batch}, {row['id'] for row in rows})
        self.assertEqual(len(snapshot['sources']), 1101)

    def test_only_summary_put_accepts_larger_http_body(self):
        server = make_server(SimpleNamespace(store=self.store, token="synthetic-token"), "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def request(path, method, body, declared=None, authorized=True):
            headers = {"Content-Type": "application/json"}
            if authorized:
                headers['Authorization'] = 'Bearer synthetic-token'
            if declared is not None:
                headers["Content-Length"] = str(declared)
            req = urllib.request.Request("http://127.0.0.1:"+str(server.server_port)+path, data=body, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=5) as response:
                    return response.status, json.load(response)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        text = 'x'*(12*1024*1024+1)
        body = json.dumps({"expectedVersion": 0, "document": {"status": "ready", "summary": text}}, separators=(",", ":")).encode()
        try:
            status, document = request("/v1/summaries/2026-10-30", "PUT", body)
            self.assertEqual(status, 200)
            self.assertEqual(document["summary"], text)
            for declared in ('-1', '0', 'not-a-length', '+2'):
                self.assertEqual(request("/v1/summaries/2026-10-30", "PUT", b"{}", declared)[0], 400)
            self.assertEqual(request("/v1/summaries/2026-10-30", "PUT", b"invalid-json")[0], 400)
            self.assertEqual(request("/v1/summaries/2026-10-30", "PUT", b"[]")[0], 400)
            self.assertEqual(request("/v1/summaries/2026-10-30", "PUT", b"{}", len(body), authorized=False)[0], 401)
            self.assertEqual(request("/v1/reviews/enqueue", "POST", b"{}", len(body))[0], 400)
            self.assertEqual(self.summaries.get("2026-10-30")["version"], 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(3)


if __name__ == "__main__":
    unittest.main()
