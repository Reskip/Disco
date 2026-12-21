import datetime as dt
import http.client
import io
import json
import shutil
import struct
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from voice_worker.conversation_audio import (ConversationAudioError, flac_samples, pcm_blocks,
                                             plan_conversation, wav_header)
from voice_worker.server import make_server
from voice_worker.store import Store


def synthetic_header(samples=16000, rate=16000):
    info = bytearray(34)
    info[10:18] = ((rate << 44) | (15 << 36) | samples).to_bytes(8, "big")
    return b"fLaC\x80\0\0\x22" + info


class ConversationAudioTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="disco-conversation-test-")
        self.root = Path(self.temp.name)
        self.store = Store(self.root, [{"id": "bedroom", "name": "卧室"}])
        self.token = "synthetic-token-for-conversation-tests"
        app = SimpleNamespace(store=self.store, token=self.token, archive=SimpleNamespace(ffmpeg="ffmpeg"))
        self.server = make_server(app, "127.0.0.1", 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.store.close()
        self.temp.cleanup()

    def recording(self, ident, samples=16000, start="2026-10-30T00:00:00+00:00"):
        path = self.root / "audio" / (ident + ".flac")
        path.write_bytes(synthetic_header(samples))
        end = (dt.datetime.fromisoformat(start) + dt.timedelta(seconds=samples / 16000)).isoformat()
        self.store.register_recording({"id": ident, "camera_id": "bedroom", "session_id": "synthetic",
                                      "started_at": start, "ended_at": end, "duration": samples / 16000,
                                      "sample_offset": 0, "path": "audio/" + ident + ".flac",
                                      "sha256": "synthetic", "created_at": start})
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='completed' WHERE id=?", (ident,))
            db.execute("INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES (?,?,0,1,'synthetic','synthetic')", (ident + "-utt", ident))
        return path

    def request(self, ids, token=True):
        req = urllib.request.Request("http://127.0.0.1:%d/v1/conversations/audio" % self.server.server_port,
                                     data=json.dumps({"recordingIds": ids}).encode(), method="POST",
                                     headers={"Authorization": "Bearer " + self.token} if token else {})
        try:
            response = urllib.request.urlopen(req, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_exact_samples_keep_combined_offsets_and_standard_seekable_wav_header(self):
        first = self.recording("first", 15840)
        second = self.recording("second", 33600, "2026-10-30T00:00:02+00:00")
        plan, total = plan_conversation(self.store, ["first", "second"])
        self.assertEqual(plan, [(first, 15840), (second, 33600)])
        self.assertEqual(total, 49440)
        with wave.open(io.BytesIO(wav_header(total) + bytes(total * 2)), "rb") as audio:
            self.assertEqual((audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getnframes()), (1, 2, 16000, total))
            audio.setpos(15840)
            self.assertEqual(len(audio.readframes(33600)), 67200)

    def test_rejects_unknown_duplicate_traversal_noise_nontext_and_changed_sample_count(self):
        path = self.recording("first")
        for ids in (None, [], ["../audio"], ["first", "first"], [None], ["first"] * 1025):
            with self.assertRaises(ValueError): plan_conversation(self.store, ids)
        with self.assertRaises(KeyError): plan_conversation(self.store, ["missing"])
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='not_speech' WHERE id='first'")
        with self.assertRaises(ConversationAudioError): plan_conversation(self.store, ["first"])
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET state='completed',duration=2 WHERE id='first'")
        with self.assertRaises(ConversationAudioError) as mismatch: plan_conversation(self.store, ["first"])
        self.assertEqual(mismatch.exception.status, 409)
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET duration=1,path='../outside.flac' WHERE id='first'")
        with self.assertRaises(ValueError): plan_conversation(self.store, ["first"])
        with self.store.tx() as db:
            db.execute("UPDATE recordings SET path='audio/first.flac' WHERE id='first'")
            db.execute("UPDATE utterances SET text='   ' WHERE recording_id='first'")
        with self.assertRaises(ConversationAudioError): plan_conversation(self.store, ["first"])
        self.assertTrue(path.is_file())

    def test_rejects_bad_flac_format_and_unbounded_conversation_without_truncating(self):
        path = self.recording("first", 7200 * 16000 + 1)
        with self.assertRaises(ConversationAudioError) as oversized: plan_conversation(self.store, ["first"])
        self.assertEqual(oversized.exception.status, 413)
        path.write_bytes(synthetic_header(rate=48000))
        with self.assertRaises(ConversationAudioError): flac_samples(path)
        path.write_bytes(b"broken")
        with self.assertRaises(ConversationAudioError): flac_samples(path)

    def test_preserves_input_order_and_rejects_noncontinuous_or_cross_day_selection(self):
        self.recording("first")
        self.recording("second", start="2026-10-30T00:01:01+00:00")
        self.assertEqual(len(plan_conversation(self.store, ["first", "second"])[0]), 2)
        with self.assertRaises(ValueError): plan_conversation(self.store, ["second", "first"])
        self.recording("far", start="2026-10-30T00:01:02+00:00")
        with self.assertRaises(ValueError): plan_conversation(self.store, ["first", "far"])
        self.recording("before-midnight", start="2026-10-30T15:59:59+00:00")
        self.recording("after-midnight", start="2026-10-30T16:00:01+00:00")
        with self.assertRaises(ValueError): plan_conversation(self.store, ["before-midnight", "after-midnight"])

    def test_http_auth_validates_all_ids_and_streams_one_wav_without_exposing_paths(self):
        self.recording("first", 16)
        self.recording("second", 32, "2026-10-30T00:00:01+00:00")
        with patch("voice_worker.server.pcm_blocks", return_value=iter((b"A" * 32, b"B" * 64))) as decode, patch("voice_worker.server.shutil.which", return_value="ffmpeg"):
            self.assertEqual(self.request(["first"], token=False)[0], 401)
            self.assertEqual(self.request(["first", "missing"])[0], 404)
            decode.assert_not_called()
        def stream(*_args):
            yield b"A" * 32
            yield b"B" * 64
        with patch("voice_worker.server.pcm_blocks", stream), patch("voice_worker.server.shutil.which", return_value="ffmpeg"):
            status, headers, data = self.request(["first", "second"])
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "audio/wav")
        self.assertEqual(int(headers["Content-Length"]), len(data))
        self.assertEqual(data, wav_header(48) + b"A" * 32 + b"B" * 64)
        self.assertIsNone(headers["Accept-Ranges"])

    def test_concurrent_request_is_rejected_and_generator_cleanup_releases_slot(self):
        self.recording("first", 16)
        entered, finish = threading.Event(), threading.Event()
        def slow(*_args):
            entered.set()
            finish.wait(3)
            yield b"A" * 32
        result = []
        with patch("voice_worker.server.pcm_blocks", slow), patch("voice_worker.server.shutil.which", return_value="ffmpeg"):
            one = threading.Thread(target=lambda: result.append(self.request(["first"])[0]))
            one.start()
            self.assertTrue(entered.wait(2))
            self.assertEqual(self.request(["first"])[0], 429)
            finish.set()
            one.join(3)
            self.assertEqual(result, [200])
            self.assertEqual(self.request(["first"])[0], 200)

    def test_decoder_is_killed_and_closed_when_consumer_aborts(self):
        class Process:
            def __init__(self):
                self.stdout = io.BytesIO(bytes(160000))
                self.killed = False
            def poll(self): return -9 if self.killed else None
            def kill(self): self.killed = True
            def wait(self, timeout=None): return -9 if self.killed else 0
        process = Process()
        with patch("voice_worker.conversation_audio.subprocess.Popen", return_value=process):
            blocks = pcm_blocks([(Path("synthetic.flac"), 80000)])
            self.assertEqual(len(next(blocks)), 65536)
            blocks.close()
        self.assertTrue(process.killed)
        self.assertTrue(process.stdout.closed)

    def test_failed_decode_does_not_return_valid_partial_wav_or_hold_concurrency_slot(self):
        self.recording("first", 16)
        closed = []
        def broken(*_args):
            try:
                yield b"A" * 16
                raise OSError("synthetic decoder failure")
            finally:
                closed.append(True)
        with patch("voice_worker.server.pcm_blocks", broken), patch("voice_worker.server.shutil.which", return_value="ffmpeg"):
            with self.assertRaises(http.client.IncompleteRead): self.request(["first"])
        self.assertEqual(closed, [True])
        def good(*_args):
            yield b"A" * 32
        with patch("voice_worker.server.pcm_blocks", good), patch("voice_worker.server.shutil.which", return_value="ffmpeg"):
            self.assertEqual(self.request(["first"])[0], 200)

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires native ffmpeg")
    def test_native_synthetic_flac_combines_exact_pcm_and_seeks_across_original_boundary(self):
        chunks = [struct.pack("<h", 1000) * 15840, struct.pack("<h", -2000) * 33600]
        paths = [self.recording("first", 15840), self.recording("second", 33600, "2026-10-30T00:00:02+00:00")]
        for path, pcm in zip(paths, chunks):
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "s16le", "-ar", "16000", "-ac", "1", "-i", "pipe:0", "-c:a", "flac", str(path)], input=pcm, check=True, timeout=10)
        before = [path.read_bytes() for path in paths]
        status, headers, data = self.request(["first", "second"])
        self.assertEqual(status, 200)
        self.assertEqual(int(headers["Content-Length"]), 44 + sum(map(len, chunks)))
        with wave.open(io.BytesIO(data), "rb") as audio:
            self.assertEqual(audio.getnframes(), 49440)
            audio.setpos(15838)
            self.assertEqual(audio.readframes(4), chunks[0][-4:] + chunks[1][:4])
        self.assertEqual([path.read_bytes() for path in paths], before)


if __name__ == "__main__":
    unittest.main()
