import io
import json
import os
import tempfile
import threading
import unittest
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import Mock, patch

from voice_worker.asr import ASRQueue, Paraformer, RejectedSubmission
from voice_worker.audio import Archive, Capture, FRAME_BYTES, Segmenter, atomic_json
from voice_worker.server import make_server
from voice_worker.store import Conflict, Store
from voice_worker.__main__ import Application

CAMERAS = [{"id": "bedroom", "name": "卧室", "rtspUrl": "rtsp://invalid/bedroom"},
           {"id": "livingroom", "name": "客厅", "rtspUrl": "rtsp://invalid/livingroom"}]
RESULT = {"file_url": "https://private.invalid/signed-secret", "transcripts": [{"channel_id": 0, "sentences": [
    {"begin_time": 120, "end_time": 1000, "text": "今天一起吃饭。", "speaker_id": 0}]}]}


class FakeProvider:
    ready = True

    def __init__(self):
        self.submits = 0
        self.polls = []
        self.cleanup_calls = []
        self.submit_error = None
        self.cleanup_error = False
        self.response = {"output": {"task_status": "SUCCEEDED", "results": [
            {"subtask_status": "SUCCEEDED", "transcription_url": "https://invalid/result"}]}, "usage": {"duration": 2}}

    def upload(self, _recording, _path):
        return "https://invalid/private-signed-object"

    def submit(self, _url):
        self.submits += 1
        if self.submit_error:
            raise self.submit_error
        return "test-task-id"

    def poll(self, task_id):
        self.polls.append(task_id)
        return self.response

    def result(self, _url):
        return RESULT

    def cleanup(self, row):
        self.cleanup_calls.append(row["id"])
        if self.cleanup_error:
            raise OSError("synthetic outage")


class FakeSpeechGate:
    """Explicit synthetic neural evidence; tests never load production assets."""
    ready = True

    def evaluate_pcm(self, _pcm):
        return {"accepted": True, "reason": "speech", "engine": "synthetic-test"}

    def evaluate_file(self, _recording, _path, _ffmpeg="ffmpeg"):
        return self.evaluate_pcm(b"")


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="disco-voice-test-")
        self.root = Path(self.temporary.name)
        self.store = Store(self.root, CAMERAS)

    def tearDown(self):
        self.store.close()
        self.temporary.cleanup()

    def recording(self, ident="rec-1", duration=2, started="2026-10-29T16:01:00.000+00:00"):
        relative = "audio/" + ident + ".flac"
        (self.root / relative).write_bytes(b"synthetic-audio-for-range-test")
        self.store.register_recording({"id": ident, "camera_id": "bedroom", "session_id": "session-1",
                                      "started_at": started, "ended_at": started, "duration": duration,
                                      "sample_offset": 480, "path": relative, "sha256": "test-hash",
                                      "created_at": started, "vad_speech_frames": 10})
        return ident

    def submitted(self, ident="rec-1"):
        self.recording(ident)
        self.store.reserve_submission(ident)
        self.store.set_state(ident, "submitted", task_id="existing-task")
        return self.store.recording(ident)


class StoreTests(Fixture):
    def test_actor_migration_preserves_legacy_audit(self):
        with self.store.tx() as db:
            db.execute("DROP TABLE corrections")
            db.execute("CREATE TABLE corrections (id TEXT PRIMARY KEY,utterance_id TEXT,version INTEGER,before_json TEXT,after_json TEXT,created_at TEXT)")
            db.execute("INSERT INTO corrections VALUES ('legacy','utterance',1,'{}','{}','2026-10-30')")
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        self.assertIsNone(self.store.one("SELECT actor_user_id FROM corrections WHERE id='legacy'")["actor_user_id"])

    def test_submission_claim_is_atomic_without_daily_ceiling_and_restart_blocks_ambiguity(self):
        self.recording("one", duration=3)
        self.recording("two", duration=3)
        with self.store.tx() as db:
            db.execute("INSERT INTO attempts(recording_id,attempt,day,reserved_seconds,state,created_at) VALUES ('historical',1,?,40000,'completed',?)", (self.store.day(), "2026-10-30T00:00:00Z"))
        results = []
        threads = [threading.Thread(target=lambda ident=ident: results.append(self.store.reserve_submission(ident))) for ident in ("one", "two")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sum(result is not None for result in results), 2)
        self.assertIsNone(self.store.reserve_submission("one"))
        self.assertEqual(self.store.usage()["submittedSeconds"], 40006)
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        ambiguous = self.store.one("SELECT id FROM recordings WHERE state='submission_unknown'")
        self.assertIsNotNone(ambiguous)
        self.assertEqual(set(self.store.usage()), {"date", "submittedSeconds", "actualSeconds"})
        with self.assertRaises(Conflict):
            self.store.retry(ambiguous["id"])

    def test_legacy_waiting_migration_removes_only_obsolete_setting_and_preserves_archives(self):
        self.recording("waiting")
        self.recording("known-task")
        with self.store.tx() as db:
            db.execute("INSERT INTO settings VALUES ('dailyLimitSeconds','10800')")
            db.execute("INSERT INTO settings VALUES ('unrelated-setting','preserve')")
            db.execute("UPDATE recordings SET state='quota_wait',error='old ceiling' WHERE id='waiting'")
            db.execute("UPDATE recordings SET state='quota_wait',task_id='persisted-task',asr_provider='tencent' WHERE id='known-task'")
        before = {row["id"]: (self.root / row["path"]).read_bytes() for row in self.store.rows("SELECT * FROM recordings")}
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        self.assertIsNone(self.store.one("SELECT value FROM settings WHERE key='dailyLimitSeconds'"))
        self.assertEqual(self.store.one("SELECT value FROM settings WHERE key='unrelated-setting'")["value"], "preserve")
        self.assertEqual(self.store.recording("waiting")["state"], "saved")
        self.assertEqual(self.store.recording("known-task")["state"], "submitted")
        self.assertEqual(self.store.recording("known-task")["task_id"], "persisted-task")
        self.assertEqual({row["id"]: (self.root / row["path"]).read_bytes() for row in self.store.rows("SELECT * FROM recordings")}, before)

    def test_text_filter_hides_untranscribed_and_whitespace_only_recordings(self):
        self.submitted()
        self.store.save_result("rec-1", RESULT, 2)
        self.recording("no-text")
        with self.store.tx() as db:
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('empty-text','no-text',0,1,?,?)", (" \t\n　", " \t\n　"))
        self.assertEqual([item["id"] for item in self.store.search({"has_text": "true"})["items"]], ["rec-1"])
        self.assertEqual([item["id"] for item in self.store.search({"has_text": "false"})["items"]], ["no-text"])
        self.assertEqual(self.store.search({"has_text": True, "q": "吃饭"})["total"], 1)
        with self.assertRaises(ValueError): self.store.search({"has_text": "maybe"})

    def test_valid_text_filter_excludes_rejected_historical_noise_but_preserves_its_archive_and_text(self):
        self.submitted("valid-talk")
        self.store.save_result("valid-talk", RESULT, 2)
        self.submitted("old-noise")
        self.store.save_result("old-noise", RESULT, 2)
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='not_speech' WHERE id='old-noise'")
        self.assertEqual([row["id"] for row in self.store.search({"has_text": "true", "q": "吃饭"})["items"]], ["valid-talk"])
        self.assertEqual([row["id"] for row in self.store.search({"has_text": "false"})["items"]], ["old-noise"])
        self.assertEqual(self.store.search({})["total"], 2)
        self.assertEqual(self.store.utterances("old-noise")[0]["text"], "今天一起吃饭。")
        self.assertTrue((self.root / self.store.recording("old-noise")["path"]).is_file())

    def test_activity_counts_real_sentence_starts_in_beijing_and_ignores_rejected_archives(self):
        self.recording("cross-midnight", duration=8, started="2026-10-29T15:59:59.000+00:00")
        self.recording("discarded", duration=8, started="2026-10-29T15:59:59.000+00:00")
        with self.store.tx() as db:
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('late-yesterday','cross-midnight',0,1,'第一句','第一句')")
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('early-today','cross-midnight',2,4,'第二句','第二句')")
            db.execute("UPDATE recordings SET state='not_speech' WHERE id='discarded'")
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES ('old-misrecognition','discarded',2,4,'旧误识别','旧误识别')")
        changes = self.store.db.total_changes
        self.assertEqual(self.store.activity({"date_from": "2026-10-28", "date_to": "2026-10-30"}), {"items": [{"date": "2026-10-28", "count": 0}, {"date": "2026-10-29", "count": 1}, {"date": "2026-10-30", "count": 1}]})
        self.assertEqual(self.store.db.total_changes, changes)

    def test_activity_range_is_validated_and_defaults_to_ninety_days(self):
        self.assertEqual(len(self.store.activity({})["items"]), 90)
        self.assertEqual(len(self.store.activity({"date_from": "2024-01-01", "date_to": "2024-12-31"})["items"]), 366)
        for params in ({"date_from": "2026-02-30"}, {"date_from": "2024-01-01", "date_to": "2025-01-01"}, {"date_from": "2026-10-31", "date_to": "2026-10-30"}):
            with self.assertRaises(ValueError): self.store.activity(params)

    def test_corrections_version_actor_and_local_date_search(self):
        self.submitted()
        self.store.save_result("rec-1", RESULT, 2)
        utterance = self.store.utterances("rec-1")[0]
        updated = self.store.correct(utterance["id"], {"expectedVersion": 1, "person": "张三", "text": "一起吃饭", "actorUserId": "authenticated-user"})
        self.assertEqual(updated["originalText"], "今天一起吃饭。")
        self.assertEqual(updated["version"], 2)
        self.assertEqual(self.store.one("SELECT actor_user_id FROM corrections")["actor_user_id"], "authenticated-user")
        with self.assertRaises(Conflict):
            self.store.correct(utterance["id"], {"expectedVersion": 1, "text": "old"})
        with self.assertRaises(ValueError):
            self.store.correct(utterance["id"], {"expectedVersion": True, "text": "bad"})
        self.assertEqual(self.store.search({"date_from": "2026-10-30", "date_to": "2026-10-30", "q": "吃饭", "person": "张三"})["total"], 1)
        self.assertEqual(self.store.search({"date_to": "2026-10-29"})["total"], 0)
        self.store.save_result("rec-1", RESULT, 2)
        self.assertEqual(self.store.utterances("rec-1")[0]["text"], "一起吃饭")

    def test_control_is_idempotent_not_implicitly_acknowledged(self):
        response = self.store.control("bedroom", "resume", "command-one")
        self.assertFalse(response["acknowledged"])
        self.assertEqual(response, self.store.control("bedroom", "resume", "command-one"))
        with self.assertRaises(Conflict):
            self.store.control("livingroom", "pause", "command-one")

    def test_explicit_profile_correction_uses_existing_profile_name_and_keeps_manual_priority(self):
        self.submitted()
        self.store.save_result("rec-1", RESULT, 2)
        utterance = self.store.utterances("rec-1")[0]
        with self.assertRaises(KeyError):
            self.store.correct(utterance["id"], {"expectedVersion": 1, "personId": "missing"})
        with self.store.tx() as db:
            db.execute("CREATE TABLE speaker_profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL)")
            db.execute("INSERT INTO speaker_profiles VALUES ('profile-1','家人')")
        updated = self.store.correct(utterance["id"], {"expectedVersion": 1, "personId": "profile-1", "person": "不可信名称", "actorUserId": "authenticated-user"})
        self.assertEqual((updated["person"], updated["personId"], updated["identitySource"]), ("家人", "profile-1", "manual"))
        text_only = self.store.correct(utterance["id"], {"expectedVersion": 2, "text": "更正文字"})
        self.assertEqual((text_only["person"], text_only["personId"], text_only["identitySource"]), ("家人", "profile-1", "manual"))
        with self.assertRaises(KeyError):
            self.store.correct(utterance["id"], {"expectedVersion": 3, "personId": "unknown-profile"})
        with self.assertRaises(ValueError):
            self.store.correct(utterance["id"], {"expectedVersion": 3, "personId": True})
        cleared = self.store.correct(utterance["id"], {"expectedVersion": 3, "personId": None})
        self.assertEqual((cleared["person"], cleared["personId"], cleared["identitySource"]), ("未知", None, "manual"))
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM corrections")["n"], 3)


class ASRTests(Fixture):
    def queue(self, provider=None):
        return ASRQueue(self.store, provider or FakeProvider(), threading.Event(), speech_gate=FakeSpeechGate())

    def test_unknown_submission_never_reposts(self):
        self.recording()
        provider = FakeProvider()
        provider.submit_error = TimeoutError("network lost")
        queue = self.queue(provider)
        queue.tick()
        queue.tick()
        self.assertEqual(provider.submits, 1)
        self.assertEqual(self.store.recording("rec-1")["state"], "submission_unknown")
        self.assertEqual(provider.cleanup_calls, [])
        with self.assertRaises(Conflict):
            self.store.retry("rec-1")

    def test_restart_polls_persisted_task_without_resubmit(self):
        self.submitted()
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        provider = FakeProvider()
        self.queue(provider).tick()
        self.assertEqual(provider.polls, ["existing-task"])
        self.assertEqual(provider.submits, 0)
        self.assertEqual(self.store.recording("rec-1")["state"], "completed")
        self.assertEqual(self.store.usage()["actualSeconds"], 2)
        self.assertEqual(self.store.utterances("rec-1")[0]["person"], "未知")

    def test_missing_or_unknown_subresult_is_not_retriable_failure(self):
        for results in ([], [{"subtask_status": "UNKNOWN"}], [{"subtask_status": "SUCCEEDED"}]):
            ident = "rec-" + str(len(self.store.rows("SELECT id FROM recordings")))
            row = self.submitted(ident)
            provider = FakeProvider()
            provider.response = {"output": {"task_status": "SUCCEEDED", "results": results}}
            self.queue(provider).poll_one(row)
            self.assertEqual(self.store.recording(ident)["state"], "result_unknown")
            with self.assertRaises(Conflict):
                self.store.retry(ident)

    def test_cleanup_persists_and_blocks_reupload_until_removed(self):
        row = self.submitted()
        provider = FakeProvider()
        provider.cleanup_error = True
        queue = self.queue(provider)
        queue.poll_one(row)
        self.assertEqual(self.store.one("SELECT failures FROM cleanup_queue")["failures"], 1)
        self.assertEqual(self.store.recording("rec-1")["state"], "completed")
        provider.cleanup_error = False
        with self.store.tx() as db:
            db.execute("UPDATE cleanup_queue SET next_attempt=0")
        queue.cleanup_one()
        self.assertEqual(self.store.rows("SELECT * FROM cleanup_queue"), [])

    def test_cached_result_recovers_without_cloud_and_enqueues_cleanup(self):
        row = self.submitted()
        atomic_json(self.root / "transcripts" / "rec-1" / "1.json", {"result": RESULT, "usage": 2})
        provider = FakeProvider()
        self.queue(provider).poll_one(row)
        self.assertEqual(provider.polls, [])
        self.assertEqual(self.store.recording("rec-1")["state"], "completed")
        self.assertIsNotNone(self.store.one("SELECT * FROM cleanup_queue"))

    def test_explicit_rejection_cleanup_and_manual_retry_preserves_budget(self):
        self.recording()
        provider = FakeProvider()
        provider.submit_error = RejectedSubmission("rejected")
        queue = self.queue(provider)
        queue.tick()
        self.assertEqual(self.store.recording("rec-1")["state"], "failed")
        self.store.retry("rec-1")
        provider.submit_error = None
        queue.tick()
        self.assertEqual(self.store.usage()["submittedSeconds"], 4)
        self.assertEqual(provider.cleanup_calls, ["rec-1"])
        self.assertEqual(self.store.rows("SELECT state FROM attempts ORDER BY attempt"), [{"state": "failed"}, {"state": "submitted"}])

    def test_provider_get_poll_and_post_submit(self):
        provider = Paraformer({"DASHSCOPE_API_KEY": "synthetic-key"})
        provider.ready = True
        requests = []
        def urlopen(request, **_kwargs):
            requests.append(request)
            return io.BytesIO(b'{"output":{"task_id":"task"}}')
        with patch("urllib.request.urlopen", urlopen):
            provider.submit("https://invalid/signed")
            provider.poll("task")
        self.assertEqual(requests[0].get_method(), "POST")
        self.assertEqual(requests[1].get_method(), "GET")
        self.assertIsNone(requests[1].data)
        self.assertNotIn("X-dashscope-async", requests[1].headers)

    def test_disabled_provider_never_networks(self):
        self.recording()
        provider = FakeProvider()
        provider.ready = False
        self.queue(provider).tick()
        self.assertEqual(provider.submits, 0)
        self.assertEqual(self.store.recording("rec-1")["state"], "saved")


class AudioTests(Fixture):
    def interrupted_archive_write(self, before_rename=True):
        archive = Archive(self.store, min_free_bytes=0, speech_gate=FakeSpeechGate())
        original_replace = os.replace
        def encoder(command, **_kwargs):
            Path(command[-1]).write_bytes(b"fLaC-synthetic-integrity-fixture" * 100)
            return subprocess.CompletedProcess(command, 0)
        def replace(source, destination):
            if str(source).endswith(".flac.partial"):
                raise RuntimeError("simulated crash before final rename")
            return original_replace(source, destination)
        interruption = patch("voice_worker.audio.os.replace", replace) if before_rename else patch.object(self.store, "register_recording", side_effect=RuntimeError("simulated crash before database commit"))
        with patch("voice_worker.audio.subprocess.run", encoder), interruption:
            with self.assertRaises(RuntimeError):
                archive.write("bedroom", "session-1", "2026-10-30T00:00:00+00:00", 480, bytes(FRAME_BYTES * 3))
        sidecar = next((self.root / "audio").rglob("*.json"))
        final = sidecar.with_suffix(".flac")
        return archive, sidecar, final, final.with_suffix(".flac.partial")

    def test_crash_before_final_rename_recovers_verified_partial_once(self):
        archive, sidecar, final, partial = self.interrupted_archive_write()
        expected = partial.read_bytes()
        self.assertFalse(final.exists())
        self.assertEqual(self.store.search({})["total"], 0)
        report = archive.recover()
        self.assertEqual(report, {"restoredPartial": 1, "registeredRecordings": 1, "issues": []})
        self.assertEqual(final.read_bytes(), expected)
        self.assertFalse(partial.exists())
        self.assertEqual(self.store.search({})["total"], 1)
        self.assertEqual(archive.recover()["registeredRecordings"], 0)
        self.assertEqual(json.loads((self.root / "state" / "recovery-report.json").read_text())["issues"], [])

    def test_crash_after_rename_before_database_commit_recovers_final(self):
        archive, _sidecar, final, partial = self.interrupted_archive_write(before_rename=False)
        self.assertTrue(final.exists())
        self.assertFalse(partial.exists())
        report = archive.recover()
        self.assertEqual((report["restoredPartial"], report["registeredRecordings"]), (0, 1))
        self.assertEqual(self.store.search({})["total"], 1)

    def test_recovery_crash_between_link_and_unlink_finishes_on_restart(self):
        archive, _sidecar, final, partial = self.interrupted_archive_write()
        os.link(partial, final)
        self.assertTrue(os.path.samefile(partial, final))
        report = archive.recover()
        self.assertEqual((report["restoredPartial"], report["registeredRecordings"]), (1, 1))
        self.assertTrue(final.exists())
        self.assertFalse(partial.exists())

    def test_corrupt_partial_is_preserved_and_not_registered(self):
        archive, _sidecar, final, partial = self.interrupted_archive_write()
        partial.write_bytes(b"truncated")
        report = archive.recover()
        self.assertEqual(report["issues"][0]["reason"], "sha256_mismatch")
        self.assertEqual(partial.read_bytes(), b"truncated")
        self.assertFalse(final.exists())
        self.assertEqual(self.store.search({})["total"], 0)

    def test_existing_different_final_is_never_overwritten(self):
        archive, _sidecar, final, partial = self.interrupted_archive_write()
        original_partial = partial.read_bytes()
        final.write_bytes(b"existing-different-audio")
        report = archive.recover()
        self.assertEqual(report["issues"][0]["reason"], "sha256_mismatch")
        self.assertEqual(final.read_bytes(), b"existing-different-audio")
        self.assertEqual(partial.read_bytes(), original_partial)
        self.assertEqual(self.store.search({})["total"], 0)

    def test_mismatched_sidecar_identity_is_preserved(self):
        archive, sidecar, final, partial = self.interrupted_archive_write()
        metadata = json.loads(sidecar.read_text())
        metadata["id"] = "wrong-recording"
        atomic_json(sidecar, metadata)
        report = archive.recover()
        self.assertEqual(report["issues"][0]["reason"], "metadata_mismatch")
        self.assertTrue(partial.exists())
        self.assertFalse(final.exists())
        self.assertEqual(self.store.search({})["total"], 0)

    def test_index_conflict_does_not_promote_or_rewrite_metadata(self):
        archive, sidecar, final, partial = self.interrupted_archive_write()
        metadata = json.loads(sidecar.read_text())
        conflicting = dict(metadata, camera_id="livingroom")
        self.store.register_recording(conflicting)
        report = archive.recover()
        self.assertEqual(report["issues"][0]["reason"], "index_conflict")
        self.assertTrue(partial.exists())
        self.assertFalse(final.exists())
        self.assertEqual(self.store.recording(metadata["id"])["camera_id"], "livingroom")

    def test_atomic_publish_refuses_concurrently_created_final(self):
        archive, _sidecar, final, partial = self.interrupted_archive_write()
        original_link = os.link
        def raced_link(source, destination):
            Path(destination).write_bytes(b"concurrent-existing-audio")
            return original_link(source, destination)
        with patch("voice_worker.audio.os.link", raced_link):
            report = archive.recover()
        self.assertEqual(report["issues"][0]["reason"], "filesystem_conflict_or_unavailable")
        self.assertEqual(final.read_bytes(), b"concurrent-existing-audio")
        self.assertTrue(partial.exists())
        self.assertEqual(self.store.search({})["total"], 0)

    def test_capture_pause_race_does_not_spawn_ffmpeg(self):
        class Vad:
            def is_speech(self, _frame, _rate):
                return True
        capture = Capture(self.store, Archive(self.store, speech_gate=FakeSpeechGate()), CAMERAS[0], threading.Event(), Vad)
        with patch("voice_worker.audio.subprocess.Popen") as popen:
            capture.capture_once()
        popen.assert_not_called()
        self.assertTrue(capture.quiescent.is_set())
        self.assertEqual(self.store.one("SELECT reason FROM sessions")["reason"], "paused")

    def test_capture_synthetic_frames_close_session_before_pause_ack(self):
        class Vad:
            def is_speech(self, _frame, _rate):
                return True
        class Process:
            stdout = io.BytesIO(bytes(FRAME_BYTES * 12))
            def poll(self):
                return 0
        archive = Archive(self.store, speech_gate=FakeSpeechGate())
        capture = Capture(self.store, archive, CAMERAS[0], threading.Event(), Vad)
        self.store.control("bedroom", "resume", "synthetic-resume")
        calls = []
        def save(_camera, _session, _anchor, _offset, pcm, speech_frames=None):
            self.assertFalse(capture.quiescent.is_set())
            self.assertEqual(speech_frames, 12)
            calls.append(len(pcm))
        with patch("voice_worker.audio.subprocess.Popen", return_value=Process()), patch.object(archive, "write", save), patch.object(archive, "has_space", return_value=True):
            capture.capture_once()
        self.assertEqual(calls, [FRAME_BYTES * 12])
        self.assertTrue(capture.quiescent.is_set())
        self.assertEqual(self.store.one("SELECT sample_count FROM sessions")["sample_count"], FRAME_BYTES * 12 // 2)
        self.assertIsNotNone(self.store.one("SELECT ended_at FROM sessions")["ended_at"])

    def test_vad_padding_silence_and_bounded_chunks(self):
        class Vad:
            def is_speech(self, frame, _rate):
                return frame[0] == 1
        output = []
        segmenter = Segmenter(Vad(), lambda offset, data: output.append((offset, len(data))), pre_ms=60, tail_ms=60, max_seconds=0.3, min_speech_ms=60)
        silence, speech = bytes(FRAME_BYTES), bytes([1]) * FRAME_BYTES
        for frame in [silence] * 4 + [speech] * 2 + [silence] * 2:
            segmenter.feed(frame)
        self.assertEqual(output, [(960, FRAME_BYTES * 6)])
        for _ in range(25):
            segmenter.feed(speech)
        segmenter.flush()
        self.assertTrue(all(length <= FRAME_BYTES * 10 for _, length in output))
        with self.assertRaises(ValueError):
            segmenter.feed(b"incomplete")

    def test_encoder_timeout_preserves_recovery_pcm(self):
        archive = Archive(self.store, min_free_bytes=0, speech_gate=FakeSpeechGate())
        with patch("voice_worker.audio.subprocess.run", side_effect=TimeoutError("synthetic encoder failure")):
            with self.assertRaises(OSError):
                archive.write("bedroom", "session", "2026-10-30T00:00:00+00:00", 0, bytes(FRAME_BYTES))
        self.assertEqual(len(list((self.root / "spool").glob("*.pcm"))), 1)
        self.assertEqual(self.store.search({})["total"], 0)


class HTTPTests(Fixture):
    def test_speaker_reference_errors_return_safe_reason_codes_without_native_diagnostics(self):
        from voice_worker.speakers import SpeakerReferenceError
        service=Mock()
        service.add_samples.side_effect=SpeakerReferenceError('sample_speech_too_short','private /data/path and native details')
        self.app.speakers=service
        status,headers,body=self.request('/v1/speakers/profile-1/samples',method='POST',body={'expectedVersion':1})
        self.assertEqual(status,422)
        self.assertEqual(headers.get('X-Disco-Voice-Error'),'sample_speech_too_short')
        self.assertEqual(json.loads(body),{'error':'声纹参考不满足条件','code':'sample_speech_too_short'})
        self.assertNotIn(b'/data/path',body)

    def setUp(self):
        super().setUp()
        self.token = "synthetic-token-at-least-24-chars"
        provider = FakeProvider()
        provider.ready = False
        # This fixture verifies the deliberately unconfigured model path. A
        # deployed container may have real inference assets in its environment.
        with patch.dict(os.environ, {"SPEAKER_MODEL_PATH": "", "SPEAKER_MODEL_SHA256": ""}):
            self.app = Application(self.store, self.token, CAMERAS, provider=provider, speech_gate=FakeSpeechGate())
        self.server = make_server(self.app, "127.0.0.1", 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        super().tearDown()

    def request(self, path, token=True, method="GET", body=None, headers=None):
        headers = dict(headers or {})
        if token:
            headers["Authorization"] = "Bearer " + self.token
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request("http://127.0.0.1:%s%s" % (self.server.server_port, path), data=data, headers=headers, method=method)
        try:
            response = urllib.request.urlopen(request, timeout=2)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_auth_range_export_and_speaker_unavailable(self):
        self.assertEqual(self.request("/health", token=False)[0], 200)
        self.assertEqual(self.request("/v1/status", token=False)[0], 401)
        self.submitted()
        self.store.save_result("rec-1", RESULT, 2)
        status, headers, data = self.request("/v1/recordings/rec-1/audio", headers={"Range": "bytes=2-5"})
        self.assertEqual((status, data), (206, b"nthe"))
        self.assertEqual(headers["Content-Range"], "bytes 2-5/30")
        self.assertEqual(self.request("/v1/recordings/rec-1/audio", headers={"Range": "bytes=999-"})[0], 416)
        export = self.request("/v1/export?format=jsonl")[2].decode()
        self.assertIn("今天一起吃饭", export)
        for private in ("signed-secret", "audio/rec-1.flac", "rtsp://", self.token, "test-hash"):
            self.assertNotIn(private, export)
        speakers = json.loads(self.request("/v1/speakers")[2])
        self.assertFalse(speakers["available"])

    def test_speaker_reference_and_color_routes_preserve_identity_and_require_device_auth(self):
        profile = {"id": "profile-1", "name": "家人", "color": "#AABBCC", "version": 2, "sampleCount": 2}
        service = Mock()
        service.add_samples.return_value = profile
        service.update_color.return_value = profile
        self.app.speakers = service
        append = {"expectedVersion": 1, "samples": [{"recordingId": "rec-1", "startSeconds": 0, "endSeconds": 10}], "confirmedSingleSpeaker": True, "actorUserId": "daemon-owner"}
        self.assertEqual(self.request("/v1/speakers/profile-1/samples", token=False, method="POST", body=append)[0], 401)
        service.add_samples.assert_not_called()
        status, _headers, body = self.request("/v1/speakers/profile-1/samples", method="POST", body=append)
        self.assertEqual((status, json.loads(body)), (200, profile))
        service.add_samples.assert_called_once_with("profile-1", append)
        references = {"speaker": profile, "items": [{"id": "reference-1", "recordingId": "rec-1", "startSeconds": 0, "endSeconds": 10}]}
        service.references.return_value = references
        self.assertEqual(self.request('/v1/speakers/profile-1/samples', token=False)[0], 401)
        self.assertEqual(json.loads(self.request('/v1/speakers/profile-1/samples')[2]), references)
        service.references.assert_called_once_with('profile-1')
        removal = {'expectedVersion': 2, 'actorUserId': 'daemon-owner'}
        service.delete_sample.return_value = profile
        self.assertEqual(self.request('/v1/speakers/profile-1/samples/reference-1', token=False, method='DELETE', body=removal)[0], 401)
        service.delete_sample.assert_not_called()
        self.assertEqual(self.request('/v1/speakers/profile-1/samples/reference-1', method='DELETE', body=removal)[0], 200)
        service.delete_sample.assert_called_once_with('profile-1', 'reference-1', removal)
        color = {"expectedVersion": 1, "color": "#AABBCC", "actorUserId": "daemon-owner"}
        self.assertEqual(self.request("/v1/speakers/profile-1", token=False, method="PATCH", body=color)[0], 401)
        service.update_color.assert_not_called()
        self.assertEqual(self.request("/v1/speakers/profile-1", method="PATCH", body=color)[0], 200)
        service.update_color.assert_called_once_with("profile-1", color)
        service.add_samples.side_effect = Conflict("样本已修改")
        self.assertEqual(self.request("/v1/speakers/profile-1/samples", method="POST", body=append)[0], 409)
        service.update_color.side_effect = ValueError("invalid color")
        self.assertEqual(self.request("/v1/speakers/profile-1", method="PATCH", body=color)[0], 400)

    def test_control_resume_not_ack_and_pause_quiescence(self):
        response = self.app.control("bedroom", "resume", "resume-1")
        self.assertFalse(response["acknowledged"])
        response = self.app.control("bedroom", "pause", "pause-1")
        self.assertTrue(response["acknowledged"])
        self.app.control("bedroom", "resume", "resume-2")
        self.assertFalse(self.app.control("bedroom", "pause", "pause-1")["acknowledged"])
        self.assertEqual(self.store.one("SELECT desired_state FROM cameras WHERE id='bedroom'")["desired_state"], "recording")

    def test_concurrent_resume_waits_for_pause_ack_per_camera(self):
        capture = self.app.captures["bedroom"]
        capture.quiescent.clear()
        entered_pause = threading.Event()
        results = {}
        def terminate():
            entered_pause.set()
        with patch.object(capture, "terminate_process", terminate):
            pause = threading.Thread(target=lambda: results.update(pause=self.app.control("bedroom", "pause", "concurrent-pause")))
            resume = threading.Thread(target=lambda: results.update(resume=self.app.control("bedroom", "resume", "concurrent-resume")))
            pause.start()
            self.assertTrue(entered_pause.wait(1))
            resume.start()
            resume.join(0.1)
            self.assertTrue(resume.is_alive())
            self.assertEqual(self.store.one("SELECT desired_state FROM cameras WHERE id='bedroom'")["desired_state"], "paused")
            # Another camera's controls need not wait for bedroom shutdown.
            self.assertFalse(self.app.control("livingroom", "resume", "other-camera")["acknowledged"])
            capture.quiescent.set()
            pause.join(2)
            resume.join(2)
        self.assertTrue(results["pause"]["acknowledged"])
        self.assertFalse(results["resume"]["acknowledged"])
        self.assertEqual(self.store.one("SELECT desired_state FROM cameras WHERE id='bedroom'")["desired_state"], "recording")


if __name__ == "__main__":
    unittest.main()
