import math
import struct
import unittest

from voice_worker.audio import FRAME_BYTES, FRAME_MS, SAMPLE_RATE, Segmenter


SAMPLES_PER_FRAME = FRAME_BYTES // 2
SILENCE = bytes(FRAME_BYTES)
VOICE = struct.pack("<%dh" % SAMPLES_PER_FRAME, *(
    round(4000 * math.sin(2 * math.pi * index / 16)) for index in range(SAMPLES_PER_FRAME)
))


class CandidateVad:
    """Deterministic labels isolate segmentation, not real-model accuracy."""
    def is_speech(self, frame, sample_rate):
        assert sample_rate == SAMPLE_RATE
        return frame == VOICE


class SegmenterTests(unittest.TestCase):
    def make_segmenter(self, **kwargs):
        output = []
        segmenter = Segmenter(CandidateVad(), lambda offset, pcm: output.append(
            (offset, pcm, segmenter.last_speech_frames)), **kwargs)
        return segmenter, output

    @staticmethod
    def feed(segmenter, frame, count):
        for _ in range(count):
            segmenter.feed(frame)

    def test_3_6_second_pause_keeps_both_replies_and_real_internal_silence(self):
        segmenter, output = self.make_segmenter()
        self.feed(segmenter, SILENCE, 17)
        self.feed(segmenter, VOICE, 20)
        self.feed(segmenter, SILENCE, 120)
        self.assertEqual(output, [])
        self.feed(segmenter, VOICE, 15)
        self.feed(segmenter, SILENCE, 167)
        self.assertEqual(len(output), 1)
        offset, pcm, speech_frames = output[0]
        self.assertEqual(offset, 0)
        self.assertEqual(pcm, SILENCE * 17 + VOICE * 20 + SILENCE * 120 + VOICE * 15 + SILENCE * 17)
        self.assertEqual(speech_frames, 35)
        self.assertEqual(segmenter.offset, 339 * SAMPLES_PER_FRAME)

    def test_pause_beyond_five_seconds_splits_with_half_second_tails_and_correct_offsets(self):
        segmenter, output = self.make_segmenter()
        self.feed(segmenter, SILENCE, 17)
        self.feed(segmenter, VOICE, 20)
        self.feed(segmenter, SILENCE, 166)
        self.assertEqual(output, [])
        self.feed(segmenter, SILENCE, 4)
        self.assertEqual(len(output), 1)
        self.feed(segmenter, VOICE, 15)
        self.feed(segmenter, SILENCE, 167)
        self.assertEqual(len(output), 2)
        self.assertEqual(output[0], (0, SILENCE * 17 + VOICE * 20 + SILENCE * 17, 20))
        self.assertEqual(output[1], (190 * SAMPLES_PER_FRAME, SILENCE * 17 + VOICE * 15 + SILENCE * 17, 15))
        self.assertGreater(output[1][0], output[0][0] + len(output[0][1]) // 2)

    def test_all_silence_never_produces_a_candidate(self):
        segmenter, output = self.make_segmenter()
        self.feed(segmenter, SILENCE, 5000)
        segmenter.flush()
        self.assertEqual(output, [])
        self.assertEqual(segmenter.offset, 5000 * SAMPLES_PER_FRAME)
        self.assertEqual(len(segmenter.pre), 17)

    def test_hard_120_second_boundary_is_bounded_without_duplicate_speech(self):
        segmenter, output = self.make_segmenter()
        self.feed(segmenter, SILENCE, 17)
        self.feed(segmenter, VOICE, 3983 + 45)
        segmenter.flush()
        self.assertEqual(len(output), 2)
        self.assertEqual(len(output[0][1]), 4000 * FRAME_BYTES)
        self.assertEqual(output[0][2], 3983)
        self.assertEqual(output[1], (4000 * SAMPLES_PER_FRAME, VOICE * 45, 45))
        self.assertTrue(all(len(pcm) / (SAMPLE_RATE * 2) <= 120 for _, pcm, _ in output))

    def test_eof_or_stop_flushes_once_without_padding_or_internal_time_compression(self):
        for trailing_frames in (0, 10, 70):
            with self.subTest(trailing_frames=trailing_frames):
                segmenter, output = self.make_segmenter()
                self.feed(segmenter, SILENCE, 17)
                self.feed(segmenter, VOICE, 15)
                self.feed(segmenter, SILENCE, trailing_frames)
                segmenter.flush()
                segmenter.flush()
                self.assertEqual(output, [(0, SILENCE * 17 + VOICE * 15 + SILENCE * min(trailing_frames, 17), 15)])
                self.assertEqual(segmenter.offset, (17 + 15 + trailing_frames) * SAMPLES_PER_FRAME)

    def test_short_reply_candidate_keeps_existing_300ms_minimum(self):
        for speech_frames, expected in ((9, 0), (10, 1), (15, 1)):
            with self.subTest(speech_ms=speech_frames * FRAME_MS):
                segmenter, output = self.make_segmenter()
                self.feed(segmenter, VOICE, speech_frames)
                self.feed(segmenter, SILENCE, 167)
                self.assertEqual(len(output), expected)
                if output:
                    self.assertEqual(output[0][1], VOICE * speech_frames + SILENCE * 17)


if __name__ == "__main__":
    unittest.main()
