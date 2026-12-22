import hashlib
import json
import threading
import unittest
from unittest.mock import patch

from test_worker import CAMERAS, Fixture
from voice_worker.audio import FRAME_BYTES, SAMPLE_RATE, Segmenter
from voice_worker.asr import ASRQueue
from voice_worker.speakers import DEFAULT_COLORS, OfflineEmbedding, SpeakerReferenceError, SpeakerService, normalized
from voice_worker.store import Conflict, Store
from voice_worker.tencent_asr import TencentASR
from voice_worker.speech_gate import SileroSpeechGate


class VAD:
    def is_speech(self, frame, _sample_rate):
        return frame[0] == 1


class Engine:
    ready = True
    model_hash = "a" * 64
    vectors = None

    def embed(self, _pcm):
        return normalized(self.vectors.pop(0) if self.vectors else [1.0, 0.0, 0.0])


class SpeakerTests(Fixture):
    def setUp(self):
        super().setUp()
        self.engine = Engine()
        self.decoded = []

        def decode(row, start, end):
            self.decoded.append((row["id"], start, end))
            return b"\x01\x00" * int((end - start) * SAMPLE_RATE)
        self.service = SpeakerService(self.store, engine=self.engine, vad_factory=VAD, decoder=decode)
        self.recording("enrollment", duration=10)

    def enroll(self, name="甲", vector=None):
        if vector is not None:
            self.engine.vectors = [vector]
        return self.service.enroll({"name": name, "samples": [{"recordingId": "enrollment", "startSeconds": 0, "endSeconds": 10}],
                                    "confirmedSingleSpeaker": True, "actorUserId": "fixture-user"})

    def completed(self, ident="conversation", sentences=None):
        self.recording(ident, duration=10)
        result = {"transcripts": [{"sentences": sentences or [{"begin_time": 0, "end_time": 5000, "text": "明天出发。", "speaker_id": 0}]}]}
        self.store.save_result(ident, result, 10)
        return ident

    @staticmethod
    def add_body(profile, samples, **changes):
        return {"expectedVersion": profile["version"], "samples": samples, "confirmedSingleSpeaker": True,
                "actorUserId": "fixture-user", **changes}

    def reference(self, ident):
        self.recording(ident, duration=10)
        return {"recordingId": ident, "startSeconds": 0, "endSeconds": 10}

    def test_reference_list_exposes_exact_ranges_without_biometric_vectors_or_paths(self):
        profile = self.enroll()
        self.service.ready = False
        result = self.service.references(profile['id'])
        self.assertEqual(result['speaker'], profile)
        self.assertEqual(len(result['items']), 1)
        item = result['items'][0]
        self.assertEqual((item['recordingId'], item['startSeconds'], item['endSeconds']), ('enrollment', 0, 10))
        self.assertTrue(item['cameraName'])
        self.assertTrue(item['recordedAt'])
        self.assertEqual(set(item), {'id', 'recordingId', 'startSeconds', 'endSeconds', 'cameraName', 'recordedAt', 'createdAt'})
        with self.assertRaises(KeyError):
            self.service.references('missing-person')

    def test_deleting_reference_rebuilds_remaining_mean_without_changing_history_or_audio(self):
        profile = self.enroll()
        self.completed()
        self.service.match_recording('conversation')
        original = self.store.utterances('conversation')
        processed_revision = self.store.recording('conversation')['identity_revision']
        self.engine.vectors = [[0.6, 0.8, 0], [0, 1, 0]]
        profile = self.service.add_samples(profile['id'], self.add_body(profile, [self.reference('second-ref'), self.reference('third-ref')]))
        first = next(row for row in self.service.references(profile['id'])['items'] if row['recordingId'] == 'enrollment')
        decoded_before = list(self.decoded)
        updated = self.service.delete_sample(profile['id'], first['id'], {'expectedVersion': profile['version'], 'actorUserId': 'fixture-user'})
        self.assertEqual((updated['sampleCount'], updated['version']), (2, profile['version'] + 1))
        stored = self.store.one('SELECT * FROM speaker_profiles WHERE id=?', (profile['id'],))
        self.assertEqual(json.loads(stored['embedding_json']), normalized([0.3, 0.9, 0]))
        self.service.tick()
        self.assertEqual(self.store.utterances('conversation'), original)
        self.assertEqual(self.store.recording('conversation')['identity_revision'], processed_revision)
        self.assertEqual(self.decoded, decoded_before)
        self.assertTrue((self.root / 'audio' / 'enrollment.flac').is_file())
        self.assertEqual(self.store.one("SELECT actor_user_id FROM speaker_events WHERE operation='delete_sample'")['actor_user_id'], 'fixture-user')

    def test_deleting_last_reference_keeps_person_and_allows_future_calibration(self):
        profile = self.enroll()
        sample = self.service.references(profile['id'])['items'][0]
        updated = self.service.delete_sample(profile['id'], sample['id'], {'expectedVersion': 1})
        self.assertEqual((updated['id'], updated['name'], updated['color']), (profile['id'], profile['name'], profile['color']))
        self.assertEqual(updated['sampleCount'], 0)
        self.assertEqual(self.service.references(profile['id'])['items'], [])
        self.completed('no-reference')
        self.service.tick()
        self.assertEqual(self.store.utterances('no-reference')[0]['person'], '未知')
        restored = self.service.add_samples(profile['id'], self.add_body(updated, [self.reference('new-reference')]))
        self.assertEqual(restored['sampleCount'], 1)
        self.completed('after-restoring-reference')
        self.service.tick()
        self.assertEqual(self.store.utterances('after-restoring-reference')[0]['personId'], profile['id'])
        self.assertEqual(self.store.utterances('no-reference')[0]['person'], '未知')

    def test_reference_delete_requires_matching_profile_version_and_owned_sample(self):
        profile = self.enroll()
        sample = self.service.references(profile['id'])['items'][0]
        before = self.service.references(profile['id'])
        for expected, exception in ((True, ValueError), (0, ValueError), (2, Conflict)):
            with self.assertRaises(exception):
                self.service.delete_sample(profile['id'], sample['id'], {'expectedVersion': expected})
        with self.assertRaises(KeyError):
            self.service.delete_sample(profile['id'], 'unowned-sample', {'expectedVersion': 1})
        self.assertEqual(self.service.references(profile['id']), before)
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_events WHERE operation='delete_sample'")['n'], 0)

    def test_explicit_enrollment_and_only_public_profile_metadata(self):
        profile = self.enroll()
        status = self.service.status()
        self.assertEqual(status["items"], [profile])
        self.assertTrue(status["available"])
        serialized = json.dumps(status)
        self.assertNotIn("embedding", serialized)
        self.assertNotIn("enrollment", serialized)
        self.assertEqual(self.store.one("SELECT actor_user_id FROM speaker_events")["actor_user_id"], "fixture-user")
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples")["n"], 1)
        with self.assertRaises(Conflict):
            self.enroll()
        with self.assertRaises(Conflict):
            self.enroll("重复声音")

    def test_enrollment_requires_consent_good_range_and_single_speaker(self):
        body = {"name": "甲", "samples": [{"recordingId": "enrollment", "startSeconds": 0, "endSeconds": 10}]}
        with self.assertRaises(ValueError):
            self.service.enroll(body)
        body["confirmedSingleSpeaker"] = True
        for start, end in ((False, 10), (0, 4), (-1, 5), (0, 31), (5, 11)):
            body["samples"][0].update(startSeconds=start, endSeconds=end)
            with self.assertRaises(ValueError):
                self.service.enroll(body)
        self.completed("enrollment", [{"begin_time": 0, "end_time": 4000, "speaker_id": 0},
                                       {"begin_time": 5000, "end_time": 9000, "speaker_id": 1}])
        body["samples"][0].update(startSeconds=0, endSeconds=10)
        with self.assertRaisesRegex(ValueError, "多个发言人"):
            self.service.enroll(body)

    def test_silent_enrollment_does_not_store_biometrics(self):
        self.service.decoder = lambda *_args: b"\0\0" * (10 * SAMPLE_RATE)
        with self.assertRaisesRegex(ValueError, "有效讲话不足"):
            self.enroll()
        self.assertEqual(self.store.rows("SELECT * FROM speaker_profiles"), [])
        self.assertEqual(self.store.rows("SELECT * FROM speaker_samples"), [])

    def test_known_identity_propagates_across_recordings_not_cloud_speaker_id(self):
        profile = self.enroll()
        for ident, local_id in (("first", 0), ("second", 7)):
            self.completed(ident, [{"begin_time": 0, "end_time": 5000, "text": "明天出发。", "speaker_id": local_id}])
            self.service.match_recording(ident)
            row = self.store.utterances(ident)[0]
            self.assertEqual((row["person"], row["personId"], row["identitySource"]), ("甲", profile["id"], "voiceprint"))
            self.assertAlmostEqual(row["matchScore"], 1.0)

    def test_low_score_and_close_top_two_remain_unknown(self):
        self.enroll("甲", [1.0, 0.0, 0.0])
        self.enroll("乙", [0.0, 1.0, 0.0])
        self.completed()
        for vector in ([0.0, 0.0, 1.0], [1.0, 1.0, 0.0]):
            self.engine.vectors = [vector]
            self.service.match_recording("conversation")
            row = self.store.utterances("conversation")[0]
            self.assertEqual((row["person"], row["personId"], row["identitySource"]), ("未知", None, "unknown"))

    def test_short_or_overlapping_different_speakers_stay_unknown(self):
        self.enroll()
        self.completed("short", [{"begin_time": 0, "end_time": 500, "speaker_id": 0}])
        self.completed("overlap", [{"begin_time": 0, "end_time": 5000, "speaker_id": 0},
                                    {"begin_time": 1000, "end_time": 6000, "speaker_id": 1}])
        for ident in ("short", "overlap"):
            self.service.match_recording(ident)
            self.assertTrue(all(row["identitySource"] == "unknown" for row in self.store.utterances(ident)))

    def test_short_phrases_pool_only_within_one_acoustically_checked_local_speaker(self):
        self.enroll()
        self.completed("phrases", [{"begin_time": start, "end_time": start + 600, "speaker_id": 'local:voice:0'}
                                    for start in (0, 1000, 2000)])
        self.service.match_recording("phrases")
        self.assertTrue(all(row["person"] == "甲" for row in self.store.utterances("phrases")))

    def test_cloud_group_cannot_pool_short_phrases_or_stamp_a_neighbour(self):
        self.enroll()
        self.completed("cloud-phrases", [{"begin_time": start, "end_time": start + 600, "speaker_id": 0}
                                        for start in (0, 1000, 2000)])
        self.service.match_recording("cloud-phrases")
        self.assertTrue(all(row["identitySource"] == "unknown" for row in self.store.utterances("cloud-phrases")))

    def test_concurrent_manual_correction_is_not_overwritten_by_inference(self):
        self.enroll()
        self.completed()
        row = self.store.utterances("conversation")[0]

        def during_embedding(_pcm):
            self.store.correct(row["id"], {"expectedVersion": row["version"], "person": "用户明确更正"})
            return [1.0, 0.0, 0.0]
        self.engine.embed = during_embedding
        self.service.match_recording("conversation")
        self.assertEqual(self.store.utterances("conversation")[0]["person"], "用户明确更正")

    def test_manual_identity_wins_during_matching_and_deletion(self):
        profile = self.enroll()
        self.completed()
        self.service.match_recording("conversation")
        row = self.store.utterances("conversation")[0]
        self.store.correct(row["id"], {"expectedVersion": row["version"], "person": "手动人物"})
        self.service.match_recording("conversation")
        row = self.store.utterances("conversation")[0]
        self.assertEqual((row["person"], row["identitySource"], row["personId"]), ("手动人物", "manual", None))
        with self.assertRaises(Conflict):
            self.service.delete(profile["id"], profile["version"] + 1)
        self.service.delete(profile["id"], profile["version"], "fixture-user")
        self.assertEqual(self.store.utterances("conversation")[0]["person"], "手动人物")
        self.assertEqual(self.store.rows("SELECT * FROM speaker_samples"), [])
        self.assertEqual(self.store.rows("SELECT * FROM speaker_profiles"), [])

    def test_delete_invalidates_automatic_identity_and_no_speech_files_deleted(self):
        profile = self.enroll()
        self.completed()
        self.service.match_recording("conversation")
        before = self.store.utterances("conversation")[0]
        processed_revision = self.store.recording("conversation")["identity_revision"]
        self.service.delete(profile["id"], profile["version"])
        after = self.store.utterances("conversation")[0]
        self.assertEqual(after["person"], "未知")
        self.assertGreater(after["version"], before["version"])
        replacement = self.enroll("乙")
        decoded_before = list(self.decoded)
        self.service.tick()
        self.assertEqual(self.store.utterances("conversation")[0], after)
        self.assertEqual(self.store.recording("conversation")["identity_revision"], processed_revision)
        self.assertEqual(self.decoded, decoded_before)
        self.completed("after-deletion")
        self.service.tick()
        self.assertEqual(self.store.utterances("after-deletion")[0]["personId"], replacement["id"])
        self.assertTrue((self.root / "audio" / "enrollment.flac").exists())
        self.assertTrue((self.root / "audio" / "conversation.flac").exists())

    def test_registration_leaves_processed_unknown_history_and_matches_new_recordings(self):
        self.completed()
        self.assertEqual(self.store.recording("conversation")["identity_revision"], -1)
        self.service.tick()
        before = self.store.utterances("conversation")[0]
        self.assertEqual(before["person"], "未知")
        self.assertEqual(self.store.recording("conversation")["identity_revision"], 0)
        profile = self.enroll()
        decoded_before = list(self.decoded)
        self.service.tick()
        self.assertEqual(self.store.utterances("conversation")[0], before)
        self.assertEqual(self.store.recording("conversation")["identity_revision"], 0)
        self.assertEqual(self.decoded, decoded_before)
        self.completed("new-conversation")
        self.service.tick()
        self.assertEqual(self.store.utterances("new-conversation")[0]["personId"], profile["id"])
        self.assertEqual(self.store.recording("new-conversation")["identity_revision"], 1)

    def test_restart_does_not_reset_processed_history_after_profile_changes(self):
        self.completed()
        self.service.tick()
        before = self.store.utterances("conversation")[0]
        self.enroll()
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        self.service = SpeakerService(self.store, engine=self.engine, vad_factory=VAD, decoder=self.service.decoder)
        self.assertEqual(self.store.recording("conversation")["identity_revision"], 0)
        with patch.object(self.service, "match_recording") as match:
            self.service.tick()
            match.assert_not_called()
        self.assertEqual(self.store.utterances("conversation")[0], before)

    def test_new_recording_waits_for_asr_and_uses_latest_profiles(self):
        self.recording("pending-asr", duration=10)
        self.assertEqual(self.store.recording("pending-asr")["identity_revision"], -1)
        with patch.object(self.service, "match_recording") as match:
            self.service.tick()
            match.assert_not_called()
        profile = self.enroll()
        self.store.save_result("pending-asr", {"transcripts": [{"sentences": [
            {"begin_time": 0, "end_time": 5000, "text": "新的谈话。", "speaker_id": 0}
        ]}]}, 10)
        self.service.tick()
        self.assertEqual(self.store.utterances("pending-asr")[0]["personId"], profile["id"])
        self.assertEqual(self.store.recording("pending-asr")["identity_revision"], 1)

    def test_text_only_correction_does_not_freeze_unknown_identity_after_restart(self):
        self.completed()
        row = self.store.utterances("conversation")[0]
        self.store.correct(row["id"], {"expectedVersion": row["version"], "text": "用户更正文字"})
        self.store.close()
        self.store = Store(self.root, CAMERAS)
        self.service = SpeakerService(self.store, engine=self.engine, vad_factory=VAD, decoder=self.service.decoder)
        self.assertEqual(self.store.utterances("conversation")[0]["identitySource"], "unknown")
        self.enroll()
        self.service.match_recording("conversation")
        row = self.store.utterances("conversation")[0]
        self.assertEqual((row["text"], row["person"], row["identitySource"]), ("用户更正文字", "甲", "voiceprint"))

    def test_model_mismatch_fails_closed_and_profiles_remain_deletable(self):
        profile = self.enroll()
        self.engine.model_hash = "b" * 64
        self.assertFalse(self.service.status()["available"])
        with self.assertRaises(ValueError):
            self.enroll("乙")
        self.service.delete(profile["id"], profile["version"])

    def test_no_config_never_downloads_or_imports_an_inference_engine(self):
        with patch("urllib.request.urlopen") as network:
            self.assertFalse(OfflineEmbedding({}).ready)
            network.assert_not_called()

    def test_integrity_checked_before_running_ffmpeg(self):
        row = self.store.recording("enrollment")
        with patch("subprocess.run") as process:
            with self.assertRaisesRegex(ValueError, "完整性"):
                self.service.decode(row, 0, 5)
            process.assert_not_called()

    def test_add_references_recomputes_from_every_individual_sample_and_preserves_profile(self):
        old = self.reference("old-second")
        self.engine.vectors = [[1.0, 0.0, 0.0], [0.8, 0.6, 0.0]]
        profile = self.service.enroll({"name": "甲", "samples": [{"recordingId": "enrollment", "startSeconds": 0, "endSeconds": 10}, old],
                                       "confirmedSingleSpeaker": True})
        new = self.reference("new-third")
        self.engine.vectors = [[0.6, 0.8, 0.0]]
        updated = self.service.add_samples(profile["id"], self.add_body(profile, [new]))
        actual = self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (profile["id"],))
        expected = normalized([2.4, 1.4, 0.0])
        for component, wanted in zip(json.loads(actual["embedding_json"]), expected):
            self.assertAlmostEqual(component, wanted)
        self.assertEqual((updated["id"], updated["name"], updated["sampleCount"], updated["version"]), (profile["id"], "甲", 3, 2))
        self.assertEqual((updated["createdAt"], updated["color"]), (profile["createdAt"], profile["color"]))
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples WHERE profile_id=?", (profile["id"],))["n"], 3)
        self.assertEqual(self.store.one("SELECT actor_user_id FROM speaker_events WHERE operation='add_samples'")["actor_user_id"], "fixture-user")
        self.assertNotIn("embedding", json.dumps(updated))

    def test_initial_multi_reference_enrollment_does_not_count_duplicate_intervals(self):
        sample = {"recordingId": "enrollment", "startSeconds": 0, "endSeconds": 10}
        with self.assertRaisesRegex(Conflict, "重复区间"):
            self.service.enroll({"name": "甲", "samples": [sample, dict(sample, startSeconds=0.000000001)], "confirmedSingleSpeaker": True})
        self.assertEqual(self.store.rows("SELECT * FROM speaker_profiles"), [])
        self.assertEqual(self.store.rows("SELECT * FROM speaker_samples"), [])

    def test_initial_enrollment_accepts_twenty_confirmed_references_but_not_twenty_one(self):
        samples = [self.reference("initial-reference-%d" % index) for index in range(20)]
        profile = self.service.enroll({"name": "甲", "samples": samples, "confirmedSingleSpeaker": True})
        self.assertEqual(profile["sampleCount"], 20)
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples WHERE profile_id=?", (profile["id"],))["n"], 20)
        with self.assertRaisesRegex(ValueError, "1 至 20"):
            self.service.enroll({"name": "乙", "samples": samples + [self.reference("initial-too-many")], "confirmedSingleSpeaker": True})
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_profiles")["n"], 1)

    def test_added_samples_only_calibrate_new_recordings_and_keep_processed_identities(self):
        profile = self.enroll()
        self.completed()
        self.completed("known-conversation")
        self.completed("manual-conversation")
        manual = self.store.utterances("manual-conversation")[0]
        self.store.correct(manual["id"], {"expectedVersion": manual["version"], "person": "手动身份"})
        self.engine.vectors = [[0.6, 0.8, 0.0]]
        self.service.match_recording("conversation")
        self.assertEqual(self.store.utterances("conversation")[0]["person"], "未知")
        self.service.match_recording("known-conversation")
        self.service.match_recording("manual-conversation")
        before = {ident: self.store.utterances(ident)[0] for ident in (
            "conversation", "known-conversation", "manual-conversation")}
        revision = int(self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"])
        self.engine.vectors = [[0.6, 0.8, 0.0]]
        self.service.add_samples(profile["id"], self.add_body(profile, [self.reference("confirmed-different-room")]))
        self.assertEqual(int(self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"]), revision + 1)
        decoded_before = list(self.decoded)
        self.service.tick()
        for ident, original in before.items():
            self.assertEqual(self.store.utterances(ident)[0], original)
            self.assertEqual(self.store.recording(ident)["identity_revision"], revision)
        self.assertEqual(self.decoded, decoded_before)
        self.completed("after-calibration")
        self.engine.vectors = [[0.6, 0.8, 0.0]]
        self.service.tick()
        self.assertEqual(self.store.utterances("after-calibration")[0]["personId"], profile["id"])
        self.assertEqual(self.store.recording("after-calibration")["identity_revision"], revision + 1)
        self.assertEqual(self.store.utterances("manual-conversation")[0]["person"], "手动身份")

    def test_reference_confirmation_versions_duplicates_and_failures_preserve_old_template(self):
        profile = self.enroll()
        before = self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (profile["id"],))
        sample = self.reference("new-reference")
        for body, exception in ((self.add_body(profile, [sample], confirmedSingleSpeaker=False), ValueError),
                                (self.add_body(profile, [sample], expectedVersion=True), ValueError),
                                (self.add_body(profile, [sample], expectedVersion=2), Conflict),
                                (self.add_body(profile, [{"recordingId": "enrollment", "startSeconds": 0.000000001, "endSeconds": 10}]), Conflict),
                                (self.add_body(profile, [sample, sample]), Conflict),
                                (self.add_body(profile, [sample, {"recordingId": "not-present", "startSeconds": 0, "endSeconds": 10}]), KeyError)):
            with self.assertRaises(exception):
                self.service.add_samples(profile["id"], body)
            self.assertEqual(self.store.one("SELECT * FROM speaker_profiles WHERE id=?", (profile["id"],)), before)
            self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples")["n"], 1)
            self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_events WHERE operation='add_samples'")["n"], 0)

    def test_append_enforces_model_integrity_and_single_person_quality(self):
        profile = self.enroll()
        sample = self.reference("verified-reference")
        self.engine.model_hash = "b" * 64
        with self.assertRaises(ValueError):
            self.service.add_samples(profile["id"], self.add_body(profile, [sample]))
        self.engine.model_hash = "a" * 64
        with patch.object(self.service, "decoder", self.service.decode), patch("subprocess.run") as decoder:
            with self.assertRaisesRegex(ValueError, "完整性"):
                self.service.add_samples(profile["id"], self.add_body(profile, [sample]))
            decoder.assert_not_called()
        self.completed("verified-reference", [{"begin_time": 0, "end_time": 4000, "speaker_id": 0},
                                               {"begin_time": 5000, "end_time": 9000, "speaker_id": 1}])
        with self.assertRaisesRegex(ValueError, "多个发言人"):
            self.service.add_samples(profile["id"], self.add_body(profile, [sample]))
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples")["n"], 1)

    def test_append_does_not_treat_separate_unknown_sentence_ids_as_different_people(self):
        profile = self.enroll()
        self.completed('same-person-new-local-ids', [
            {'begin_time':0,'end_time':2000,'text':'第一句','speaker_id':'local:unknown:0'},
            {'begin_time':2200,'end_time':4000,'text':'第二句','speaker_id':'local:voice:0'},
            {'begin_time':4500,'end_time':9000,'text':'第三句','speaker_id':'local:unknown:2'},
        ])
        before = self.store.utterances('same-person-new-local-ids')
        sample = {'recordingId':'same-person-new-local-ids','startSeconds':0,'endSeconds':10}
        updated = self.service.add_samples(profile['id'], self.add_body(profile, [sample]))
        self.assertEqual(updated['sampleCount'], 2)
        self.assertEqual(self.store.utterances('same-person-new-local-ids'), before)

    def test_append_still_rejects_distinct_local_voices_without_changing_the_profile(self):
        profile = self.enroll()
        self.completed('mixed-local-voices', [
            {'begin_time':0,'end_time':4000,'speaker_id':'local:voice:0'},
            {'begin_time':5000,'end_time':9000,'speaker_id':'local:voice:1'},
        ])
        sample={'recordingId':'mixed-local-voices','startSeconds':0,'endSeconds':10}
        with self.assertRaises(SpeakerReferenceError) as failure:
            self.service.add_samples(profile['id'],self.add_body(profile,[sample]))
        self.assertEqual(failure.exception.code,'sample_multiple_speakers')
        self.assertEqual(self.service.status()['items'],[profile])

    def test_insufficient_speech_has_a_specific_reason_and_never_adds_a_reference(self):
        profile=self.enroll()
        self.service.decoder=lambda row,start,end:bytes(int((end-start)*SAMPLE_RATE)*2)
        with self.assertRaises(SpeakerReferenceError) as failure:
            self.service.add_samples(profile['id'],self.add_body(profile,[self.reference('quiet')]))
        self.assertEqual(failure.exception.code,'sample_speech_too_short')
        self.assertEqual(self.service.status()['items'],[profile])

    def test_person_reference_limit_is_twenty_and_replayed_request_does_not_duplicate(self):
        profile = self.enroll()
        references = [self.reference("reference-%d" % index) for index in range(19)]
        updated = self.service.add_samples(profile["id"], self.add_body(profile, references))
        self.assertEqual(updated["sampleCount"], 20)
        with self.assertRaises(Conflict):
            self.service.add_samples(profile["id"], self.add_body(profile, references))
        with self.assertRaisesRegex(ValueError, "最多保留 20"):
            self.service.add_samples(profile["id"], self.add_body(updated, [self.reference("too-many")]))
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples")["n"], 20)
        self.assertEqual(self.store.one("SELECT version FROM speaker_profiles")["version"], 2)

    def test_concurrent_reference_updates_commit_exactly_one_expected_version(self):
        profile = self.enroll()
        first, second = self.reference("first-extra"), self.reference("second-extra")
        barrier = threading.Barrier(2)
        results = []

        def compute(_pcm):
            barrier.wait(timeout=3)
            return [1.0, 0.0, 0.0]
        other_engine = Engine()
        self.engine.embed = other_engine.embed = compute
        other = SpeakerService(self.store, engine=other_engine, vad_factory=VAD, decoder=self.service.decoder)

        def submit(service, sample):
            try:
                results.append(service.add_samples(profile["id"], self.add_body(profile, [sample])))
            except Exception as error:
                results.append(error)
        threads = [threading.Thread(target=submit, args=(service, sample)) for service, sample in ((self.service, first), (other, second))]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
            self.assertFalse(thread.is_alive())
        self.assertEqual(sum(isinstance(item, dict) for item in results), 1)
        self.assertEqual(sum(isinstance(item, Conflict) for item in results), 1)
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM speaker_samples")["n"], 2)
        self.assertEqual(self.store.one("SELECT version FROM speaker_profiles")["version"], 2)

    def test_existing_profiles_gain_stable_colors_without_altering_biometrics_or_revision(self):
        profile = self.enroll()
        before = self.store.one("SELECT * FROM speaker_profiles")
        samples = self.store.rows("SELECT * FROM speaker_samples")
        revision = self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"]
        with self.store.tx() as db:
            db.execute("UPDATE speaker_profiles SET color=NULL")
        self.service = SpeakerService(self.store, engine=self.engine, vad_factory=VAD, decoder=self.service.decoder)
        restored = self.store.one("SELECT * FROM speaker_profiles")
        self.assertIn(restored["color"], DEFAULT_COLORS)
        self.assertEqual(restored["color"], profile["color"])
        for key in ("embedding_json", "model_hash", "sample_count", "version", "created_at", "updated_at"):
            self.assertEqual(restored[key], before[key])
        self.assertEqual(self.store.rows("SELECT * FROM speaker_samples"), samples)
        self.assertEqual(self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"], revision)

    def test_first_six_profiles_default_to_distinct_stable_colors(self):
        profiles = [self.enroll("人物-%d" % index, vector) for index, vector in enumerate(
            ([1, 0, 0], [0, 1, 0], [0, 0, 1], [-1, 0, 0], [0, -1, 0], [0, 0, -1]))]
        self.assertEqual(len({item["color"] for item in profiles}), 6)
        self.assertTrue(all(item["color"] in DEFAULT_COLORS for item in profiles))
        again = SpeakerService(self.store, engine=self.engine, vad_factory=VAD, decoder=self.service.decoder)
        self.assertEqual({item["id"]: item["color"] for item in again.status()["items"]}, {item["id"]: item["color"] for item in profiles})

    def test_color_change_is_cas_metadata_only_even_when_model_is_unavailable(self):
        profile = self.enroll()
        self.completed()
        self.service.match_recording("conversation")
        before = self.store.one("SELECT * FROM speaker_profiles")
        samples = self.store.rows("SELECT * FROM speaker_samples")
        utterances = self.store.rows("SELECT * FROM utterances")
        revision = self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"]
        self.engine.model_hash = "b" * 64
        updated = self.service.update_color(profile["id"], {"expectedVersion": profile["version"], "color": "#a1b2c3", "actorUserId": "color-user"})
        self.assertEqual((updated["color"], updated["version"]), ("#A1B2C3", 2))
        self.assertEqual(self.store.one("SELECT embedding_json FROM speaker_profiles")["embedding_json"], before["embedding_json"])
        self.assertEqual(self.store.rows("SELECT * FROM speaker_samples"), samples)
        self.assertEqual(self.store.rows("SELECT * FROM utterances"), utterances)
        self.assertEqual(self.store.one("SELECT value FROM settings WHERE key='speakerProfileRevision'")["value"], revision)
        self.assertEqual(self.store.one("SELECT actor_user_id FROM speaker_events WHERE operation='set_color'")["actor_user_id"], "color-user")
        with self.assertRaises(Conflict):
            self.service.update_color(profile["id"], {"expectedVersion": 1, "color": "#FFFFFF"})
        for invalid in ("red", "#FFF", "#1234567", "#ABCDEF<script>"):
            with self.assertRaises(ValueError):
                self.service.update_color(profile["id"], {"expectedVersion": 2, "color": invalid})
        self.assertEqual(self.store.one("SELECT color FROM speaker_profiles")["color"], "#A1B2C3")


class SpeechGateTests(Fixture):
    def test_webrtc_metadata_never_authorizes_upload_without_neural_gate(self):
        provider = TencentASR({"ASR_ENABLED": "true", "CLOUD_UPLOAD_ENABLED": "true", "TENCENT_SECRET_ID": "synthetic-id",
                               "TENCENT_SECRET_KEY": "synthetic-secret"})
        for ident, frames in (("legacy", None), ("silent", 0), ("transient", 9), ("invalid", True)):
            self.recording(ident)
            with self.store.tx() as db:
                db.execute("UPDATE recordings SET vad_speech_frames=? WHERE id=?", (frames, ident))
            with patch.object(provider, "prepare") as prepare, patch.object(provider, "request") as network:
                ASRQueue(self.store, provider, threading.Event(), speech_gate=SileroSpeechGate({})).tick()
                prepare.assert_not_called()
                network.assert_not_called()
            self.assertEqual(self.store.recording(ident)["state"], "saved")
        self.assertEqual(self.store.usage()["submittedSeconds"], 0)
        self.assertEqual(self.store.rows("SELECT * FROM attempts"), [])

    def test_silence_and_less_than_300ms_transients_are_not_archived(self):
        segments = []
        segmenter = Segmenter(VAD(), lambda start, pcm: segments.append((start, pcm)))
        silence = b"\0" * FRAME_BYTES
        speech = b"\1" * FRAME_BYTES
        for frame in [silence] * 100 + [speech] * 9 + [silence] * 100:
            segmenter.feed(frame)
        segmenter.flush()
        self.assertEqual(segments, [])
        for frame in [speech] * 10 + [silence] * 35:
            segmenter.feed(frame)
        self.assertEqual(segments, [])
        for _ in range(132):
            segmenter.feed(silence)
        self.assertEqual(len(segments), 1)
        self.assertEqual(segmenter.last_speech_frames, 10)


if __name__ == "__main__":
    unittest.main()
