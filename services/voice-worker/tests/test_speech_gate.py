import hashlib
import math
import json
import os
import random
import struct
import subprocess
import threading
from pathlib import Path
from unittest.mock import patch

from test_worker import FakeProvider, FakeSpeechGate, Fixture
from voice_worker.asr import ASRQueue
from voice_worker.audio import Archive
from voice_worker.speech_gate import MODEL_SHA256, SAMPLE_RATE, SileroSpeechGate
from voice_worker.store import Conflict


class Backend:
    ready = True
    model_hash = MODEL_SHA256

    def __init__(self, intervals):
        self.intervals = intervals
        self.calls = 0

    def segments(self, _pcm):
        self.calls += 1
        if isinstance(self.intervals, Exception):
            raise self.intervals
        return self.intervals


class GateTests(Fixture):
    @staticmethod
    def pcm(seconds, dbfs=-24):
        # Audible PCM16, not all-zero/one-LSB fixtures that bypass a level gate.
        amplitude = math.sqrt(2) * 32768 * 10 ** (dbfs / 20)
        cycle = struct.pack("<16h", *(round(amplitude * math.sin(2 * math.pi * index / 16)) for index in range(16)))
        count = int(seconds * SAMPLE_RATE)
        return (cycle * ((count + 15) // 16))[:count * 2]

    def gate(self, intervals, env=None):
        return SileroSpeechGate(env or {}, backend=Backend(intervals))

    def queue(self, gate, provider=None):
        return ASRQueue(self.store, provider or FakeProvider(), threading.Event(), speech_gate=gate)

    def test_model_missing_or_wrong_hash_never_falls_back(self):
        for env in ({}, {"SPEECH_GATE_MODEL_PATH": str(self.root / "missing"), "SPEECH_GATE_MODEL_SHA256": "a" * 64}):
            gate = SileroSpeechGate(env)
            self.assertFalse(gate.ready)
            self.assertEqual(gate.evaluate_pcm(self.pcm(2))["reason"], "model_unavailable")

    def test_short_clicks_and_sparse_pulses_do_not_become_continuous_speech(self):
        # Even a large cumulative total is insufficient without a sufficiently
        # long *neural* segment. The backend emits no segment for onset streaks
        # shorter than its configured continuous-duration requirement.
        gate = self.gate([(index / 5, index / 5 + 0.08) for index in range(40)])
        result = gate.evaluate_pcm(self.pcm(10))
        self.assertFalse(result["accepted"])
        self.assertGreater(result["speechSeconds"], 3)
        self.assertLess(result["longestSpeechSeconds"], 0.35)
        self.assertFalse(self.gate([]).evaluate_pcm(self.pcm(10))["accepted"])

    def test_clear_short_reply_can_pass_without_large_total_or_ratio_threshold(self):
        result = self.gate([(0.1, 0.55)]).evaluate_pcm(self.pcm(2))
        self.assertTrue(result["accepted"])
        self.assertEqual(result["longestSpeechSeconds"], 0.45)
        self.assertEqual(result["engine"], "silero-vad-v5.0")
        self.assertGreater(result["maxSpeechRmsDbfs"], -42)

    def test_near_silent_neural_false_positive_is_rejected_at_actual_segment_level(self):
        # Matches the measured quiet-case scale: 5.07 s total, a 0.446 s neural
        # segment at approximately -43.74 dBFS, background about -45.82 dBFS.
        pcm = bytearray(self.pcm(5.07, -45.82))
        start, end = SAMPLE_RATE * 2, round(1.446 * SAMPLE_RATE) * 2
        pcm[start:end] = self.pcm((end - start) / (SAMPLE_RATE * 2), -43.74)
        result = self.gate([(1.0, 1.446)]).evaluate_pcm(bytes(pcm))
        self.assertFalse(result["accepted"])
        self.assertEqual(result["reason"], "too_quiet")
        self.assertEqual(result["longestSpeechSeconds"], 0.446)
        self.assertAlmostEqual(result["maxSpeechRmsDbfs"], -43.74, delta=0.05)
        self.assertEqual(result["audibleSpeechSeconds"], 0)

    def test_rms_is_measured_on_neural_speech_not_silence_diluted_full_clip(self):
        pcm = bytearray(20 * SAMPLE_RATE * 2)
        start, end = SAMPLE_RATE * 2, round(1.446 * SAMPLE_RATE) * 2
        pcm[start:end] = self.pcm((end - start) / (SAMPLE_RATE * 2), -30)
        result = self.gate([(1.0, 1.446)]).evaluate_pcm(bytes(pcm))
        self.assertTrue(result["accepted"])
        self.assertAlmostEqual(result["maxSpeechRmsDbfs"], -30, delta=0.05)
        self.assertEqual(result["longestAudibleSpeechSeconds"], 0.446)

    def test_loud_noise_without_neural_speech_never_passes_and_silence_is_json_safe(self):
        # Large impulses are audible but provide no neural speech evidence.
        pcm = bytearray(2 * SAMPLE_RATE * 2)
        for sample in (100, 4000, 18000):
            pcm[sample * 2:sample * 2 + 2] = struct.pack("<h", 32767)
        self.assertFalse(self.gate([]).evaluate_pcm(bytes(pcm))["accepted"])
        silence = self.gate([(0.1, 0.9)]).evaluate_pcm(bytes(2 * SAMPLE_RATE * 2))
        self.assertFalse(silence["accepted"])
        self.assertEqual(silence["reason"], "too_quiet")
        self.assertIsNone(silence["maxSpeechRmsDbfs"])
        json.dumps(silence, allow_nan=False)

    def test_a_loud_click_cannot_borrow_duration_from_quiet_neural_false_positives(self):
        pcm = bytearray(self.pcm(2, -55))
        start, end = round(1.4 * SAMPLE_RATE) * 2, round(1.5 * SAMPLE_RATE) * 2
        pcm[start:end] = self.pcm((end - start) / (SAMPLE_RATE * 2), -20)
        result = self.gate([(0.1, 1.0), (1.4, 1.5)]).evaluate_pcm(bytes(pcm))
        self.assertFalse(result["accepted"])
        self.assertEqual(result["reason"], "too_quiet")
        self.assertAlmostEqual(result["longestAudibleSpeechSeconds"], 0.1)

    def test_loudness_threshold_can_be_explicitly_calibrated(self):
        pcm = self.pcm(1, -43.74)
        self.assertFalse(self.gate([(0, 1)]).evaluate_pcm(pcm)["accepted"])
        self.assertTrue(self.gate([(0, 1)], {"SPEECH_GATE_MIN_RMS_DBFS": "-44"}).evaluate_pcm(pcm)["accepted"])

    def test_padding_and_overlapping_windows_cannot_fabricate_speech(self):
        gate = self.gate([(0, 5), (0, 5)])
        result = gate.evaluate_pcm(self.pcm(0.3))
        self.assertFalse(result["accepted"])
        result = gate.evaluate_pcm(self.pcm(1))
        self.assertEqual(result["speechSeconds"], 1)
        self.assertEqual(result["speechRatio"], 1)

    def test_model_exception_revokes_readiness_and_keeps_raw_diagnostics_private(self):
        backend = Backend(RuntimeError("private=/volume1/audio secret=hidden"))
        gate = SileroSpeechGate({}, backend=backend)
        result = gate.evaluate_pcm(self.pcm(2))
        self.assertFalse(result["accepted"])
        self.assertEqual(result["reason"], "model_error")
        self.assertNotIn("private", str(result))
        self.assertFalse(gate.ready)
        gate.evaluate_pcm(self.pcm(2))
        self.assertEqual(backend.calls, 1)

    def test_invalid_native_segments_and_nonfinite_policy_fail_closed(self):
        self.assertFalse(self.gate([(0, math.nan)]).evaluate_pcm(self.pcm(2))["accepted"])
        for name in ("SPEECH_GATE_THRESHOLD", "SPEECH_GATE_MIN_CONTINUOUS_SECONDS", "SPEECH_GATE_MIN_TOTAL_SECONDS", "SPEECH_GATE_MIN_RMS_DBFS"):
            with self.assertRaises(ValueError):
                SileroSpeechGate({name: "nan"})

    def test_rejected_candidate_is_never_encoded_or_registered(self):
        for gate in (self.gate([]), SileroSpeechGate({})):
            archive = Archive(self.store, min_free_bytes=0, speech_gate=gate)
            with patch("voice_worker.audio.subprocess.run") as encoder:
                result = archive.write("bedroom", "session", "2026-10-30T00:00:00+00:00", 0, self.pcm(2), speech_frames=60)
                self.assertIsNone(result)
                encoder.assert_not_called()
        self.assertEqual(self.store.search({})["total"], 0)
        self.assertEqual(list((self.root / "audio").rglob("*.flac")), [])

    def test_archived_sidecar_records_actual_neural_evidence(self):
        archive = Archive(self.store, min_free_bytes=0, speech_gate=self.gate([(0.1, 0.9)]))
        def encode(command, **_kwargs):
            Path(command[-1]).write_bytes(b"fLaC-synthetic-safe")
            return subprocess.CompletedProcess(command, 0)
        with patch("voice_worker.audio.subprocess.run", encode):
            ident = archive.write("bedroom", "session", "2026-10-30T00:00:00+00:00", 0, self.pcm(2), speech_frames=60)
        import json
        sidecar = json.loads(next((self.root / "audio").rglob("*.json")).read_text(encoding="utf-8"))
        self.assertTrue(sidecar["speech_gate"]["accepted"])
        self.assertEqual(sidecar["speech_gate"]["modelSha256"], MODEL_SHA256)
        self.assertIsNotNone(self.store.recording(ident))

    def test_old_recording_has_no_authority_but_is_rechecked_and_can_pass(self):
        self.recording()
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET vad_speech_frames=NULL")
        gate = self.gate([(0.1, 0.8)])
        path = self.root / "audio/rec-1.flac"
        path.write_bytes(b"fLaC-synthetic")
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET sha256=?", (hashlib.sha256(path.read_bytes()).hexdigest(),))
        provider = FakeProvider()
        with patch("voice_worker.speech_gate.subprocess.run", return_value=subprocess.CompletedProcess([], 0, self.pcm(2))):
            self.queue(gate, provider).tick()
        self.assertEqual(provider.submits, 1)
        self.assertEqual(self.store.recording("rec-1")["state"], "submitted")

    def test_non_speech_old_audio_is_preserved_without_any_cloud_call_or_budget(self):
        self.recording()
        gate = FakeSpeechGate()
        gate.evaluate_file = lambda *_args: {"accepted": False, "reason": "no_speech"}
        provider = FakeProvider()
        self.queue(gate, provider).tick()
        self.queue(gate, provider).tick()
        self.assertEqual(provider.submits, 0)
        self.assertEqual(self.store.recording("rec-1")["state"], "not_speech")
        self.assertTrue((self.root / "audio/rec-1.flac").exists())
        self.assertEqual(self.store.rows("SELECT * FROM attempts"), [])
        with self.assertRaises(Conflict):
            self.store.retry("rec-1")

    def test_missing_model_blocks_new_submissions_but_polls_existing_task(self):
        self.submitted("accepted-cloud-task")
        self.recording("new-local-candidate")
        provider = FakeProvider()
        self.queue(SileroSpeechGate({}), provider).tick()
        self.assertEqual(provider.polls, ["existing-task"])
        self.assertEqual(provider.submits, 0)
        self.assertEqual(self.store.recording("new-local-candidate")["state"], "saved")

    def test_file_integrity_failure_prevents_decode(self):
        self.recording()
        gate = self.gate([(0, 1)])
        with patch("voice_worker.speech_gate.subprocess.run") as decoder:
            result = gate.evaluate_file(self.store.recording("rec-1"), self.root / "audio/rec-1.flac")
            self.assertEqual(result["reason"], "integrity_error")
            decoder.assert_not_called()

    def test_invalid_unclaimed_file_does_not_create_phantom_cloud_cleanup(self):
        self.recording()
        gate = self.gate([(0, 1)])
        provider = FakeProvider()
        self.queue(gate, provider).tick()
        self.assertEqual(self.store.recording("rec-1")["state"], "upload_failed")
        self.assertEqual(self.store.rows("SELECT * FROM cleanup_queue"), [])
        self.assertEqual(provider.cleanup_calls, [])
        self.assertEqual(provider.submits, 0)

    def test_too_quiet_queue_head_is_terminal_and_does_not_block_next_clear_recording(self):
        self.recording("quiet-first", started="2026-10-30T00:00:00.000+00:00")
        self.recording("clear-second", started="2026-10-30T00:00:01.000+00:00")
        gate = FakeSpeechGate()
        gate.evaluate_file = lambda row, *_args: {"accepted": row["id"] == "clear-second", "reason": "speech" if row["id"] == "clear-second" else "too_quiet"}
        provider = FakeProvider()
        self.queue(gate, provider).tick()
        self.assertEqual(self.store.recording("quiet-first")["state"], "not_speech")
        self.assertEqual(provider.submits, 0)
        self.queue(gate, provider).tick()
        self.assertEqual(provider.submits, 1)
        self.assertEqual(self.store.recording("clear-second")["state"], "submitted")
        self.assertEqual(self.store.rows("SELECT * FROM attempts WHERE recording_id='quiet-first'"), [])

    def test_real_model_rejects_synthetic_silence_clicks_and_white_noise_when_available(self):
        if not os.environ.get("SPEECH_GATE_MODEL_PATH"):
            self.skipTest("Actual pinned Silero model is verified separately on NAS")
        gate = SileroSpeechGate()
        self.assertTrue(gate.ready)
        rng = random.Random(41)
        noise = struct.pack("<%dh" % (SAMPLE_RATE * 2), *(rng.randrange(-9000, 9001) for _ in range(SAMPLE_RATE * 2)))
        clicks = bytearray(SAMPLE_RATE * 2 * 2)
        for sample in (500, 6000, 15000, 23000):
            clicks[sample * 2:sample * 2 + 2] = struct.pack("<h", 30000)
        for pcm in (bytes(SAMPLE_RATE * 2 * 2), bytes(clicks), noise):
            self.assertFalse(gate.evaluate_pcm(pcm)["accepted"])
