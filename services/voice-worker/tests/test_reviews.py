import datetime as dt
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

from voice_worker.review_store import ReviewStore
from voice_worker.server import make_server
from voice_worker.store import Conflict, Store
from voice_worker.summary_store import SummaryStore


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='disco-review-test-')
        self.store = Store(self.temp.name, [{'id': 'room', 'name': 'Synthetic'}])
        self.now = dt.datetime(2026, 10, 30, 7, tzinfo=dt.timezone.utc).timestamp()
        self.reviews = ReviewStore(self.store, lambda: self.now)

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def add(self, ident='r1', start=-300, duration=30, text='原话', state='completed'):
        begun = dt.datetime.fromtimestamp(self.now+start, dt.timezone.utc)
        self.store.register_recording({'id': ident, 'camera_id': 'room', 'session_id': 's',
            'started_at': begun.isoformat(), 'ended_at': (begun+dt.timedelta(seconds=duration)).isoformat(),
            'duration': duration, 'sample_offset': 0, 'path': 'audio/'+ident+'.flac', 'sha256': 'synthetic', 'created_at': begun.isoformat()})
        with self.store.tx() as db:
            db.execute('UPDATE recordings SET state=? WHERE id=?', (state, ident))
            if text is not None:
                db.execute('INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES (?,?,0,?,?,?)', (ident+'u', ident, duration, text, text))
        return ident+'u'

    def job(self):
        return self.reviews.pending()['items'][0]

    def claimed(self, job=None):
        job = job or self.job()
        body = {'inputFingerprint': job['inputFingerprint'], 'jobToken': 'synthetic-lease', 'leaseSeconds': 360}
        self.reviews.claim(job['id'], body)
        return job, body

    def result(self, job, uncertain=False):
        return {'utterances': [{'sourceId': s['id'], 'correctedText': s['text'] if s['textManual'] else '复核文字', 'uncertain': uncertain, 'mediaLikely': True} for s in job['sources']],
                'topics': [{'text': '合成话题', 'sourceIds': [s['id'] for s in job['sources']]}]}

    def test_review_projection_keeps_original_and_identity(self):
        self.add()
        job, body = self.claimed()
        self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        utterance = self.store.utterances('r1')[0]
        self.assertEqual((utterance['text'], utterance['originalText'], utterance['displayText'], utterance['textSource']), ('原话', '原话', '复核文字', 'review'))
        self.assertEqual((utterance['person'], utterance['personId'], utterance['identitySource']), ('未知', None, 'unknown'))
        self.assertEqual(utterance['review'], {'uncertain': False, 'mediaLikely': True})
        self.assertEqual(self.reviews.topics(['r1'])[0]['text'], '合成话题')
        source = SummaryStore(self.store).snapshot('2026-10-30')
        self.assertEqual(source['sources'][0]['displayText'], '复核文字')
        self.assertEqual(len(source['reviewTopics']), 1)

    def test_manual_and_uncertain_never_replace_display_text(self):
        self.add()
        self.store.correct('r1u', {'text': '人工原文', 'expectedVersion': 1})
        job, body = self.claimed()
        self.assertTrue(job['sources'][0]['textManual'])
        self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.assertEqual(self.store.utterances('r1')[0]['displayText'], '人工原文')
        self.add('r2', start=-1000)
        job, body = self.claimed()
        self.reviews.complete(job['id'], {**body, 'result': self.result(job, uncertain=True)})
        self.assertEqual(self.store.utterances('r2')[0]['displayText'], '原话')

    def test_manual_edit_rejects_inflight_output_and_invalidates_ready_topics(self):
        self.add()
        job, body = self.claimed()
        self.store.correct('r1u', {'text': '新人工原文', 'expectedVersion': 1})
        with self.assertRaises(Conflict):
            self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        changed = self.job()
        self.assertNotEqual(changed['inputFingerprint'], job['inputFingerprint'])
        job, body = self.claimed(changed)
        self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.store.correct('r1u', {'text': '再次修改', 'expectedVersion': 2})
        self.assertEqual(self.reviews.topics(['r1']), [])
        self.assertNotIn('review', self.store.utterances('r1')[0])

    def test_lease_claim_cas_backoff_restart_and_attempt_budget(self):
        self.add()
        job, body = self.claimed()
        self.reviews.claim(job['id'], body)  # Same delivery is idempotent.
        with self.assertRaises(Conflict):
            self.reviews.claim(job['id'], {**body, 'jobToken': 'another-lease'})
        for attempt in range(1, 4):
            self.reviews.fail(job['id'], body)
            self.assertEqual(self.reviews.pending()['items'], [])
            self.now += 500
            if attempt < 3:
                job, body = self.claimed()
        self.assertEqual(self.reviews.get(job['id'])['status'], 'failed')
        self.assertEqual(self.reviews.pending()['items'], [])
        self.store.close()
        self.store = Store(self.temp.name, [])
        self.reviews = ReviewStore(self.store, lambda: self.now)
        self.assertEqual(self.reviews.pending()['items'], [])

    def test_expired_lease_cannot_finish_and_is_requeued_after_backoff(self):
        self.add()
        job, body = self.claimed()
        self.now += 361
        with self.assertRaises(Conflict):
            self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.assertEqual(self.reviews.pending()['items'], [])
        self.now += 61
        self.assertEqual(len(self.reviews.pending()['items']), 1)

    def test_quiet_and_pending_asr_wait_but_ten_minute_continuous_batch_rolls(self):
        self.add('recent', start=-40)
        self.assertEqual(self.reviews.pending()['items'], [])
        with self.store.tx() as db:
            db.execute('DELETE FROM utterances')
            db.execute('DELETE FROM recordings')
            db.execute('DELETE FROM review_dirty')
        for i in range(6):
            self.add('rolling'+str(i), start=-720+i*120, duration=120)
        jobs = self.reviews.pending(5)['items']
        self.assertEqual(len(jobs), 1)
        self.assertEqual(len(jobs[0]['recordingIds']), 5)
        self.assertEqual(len(self.store.rows('SELECT * FROM review_dirty')), 1)
        self.now += 61
        self.assertEqual(len(self.reviews.pending(5)['items']), 2)

    def test_adjacent_unfinished_asr_blocks_its_batch(self):
        self.add()
        self.add('r2', start=-250, text=None, state='submitted')
        self.assertEqual(self.reviews.pending()['items'], [])
        self.store.save_result('r2', {'transcripts': [{'sentences': [{'begin_time': 0, 'end_time': 1000, 'text': '识别完成'}]}]})
        self.assertEqual(len(self.job()['recordingIds']), 2)

    def test_new_neighbor_supersedes_old_job_and_rejects_its_lease(self):
        self.add()
        old, body = self.claimed()
        self.add('r2', start=-250)
        newer = self.job()
        self.assertNotEqual(newer['id'], old['id'])
        self.assertEqual(self.reviews.get(old['id'])['status'], 'superseded')
        with self.assertRaises(Conflict):
            self.reviews.complete(old['id'], {**body, 'result': self.result(old)})

    def test_recording_level_acoustics_null_and_valid_values(self):
        self.add()
        source = self.job()['sources'][0]
        self.assertIsNone(source['rmsDbfs'])
        self.assertIsNone(source['speechRatio'])
        sidecar = Path(self.temp.name)/'audio/r1.json'
        sidecar.write_text(json.dumps({'speech_gate': {'maxSpeechRmsDbfs': -31.7, 'speechRatio': 0.73}}))
        self.reviews.enqueue(['r1'])
        source = self.job()['sources'][0]
        self.assertEqual((source['rmsDbfs'], source['speechRatio'], source['acousticScope']), (-31.7, 0.73, 'recording'))
        self.assertEqual(source['matchScoreKind'], 'cosine_similarity')

    def test_model_cannot_add_identity_or_foreign_reference(self):
        self.add()
        job, body = self.claimed()
        result = self.result(job)
        result['utterances'][0]['personId'] = 'invented'
        with self.assertRaises(ValueError):
            self.reviews.complete(job['id'], {**body, 'result': result})
        result = self.result(job)
        result['topics'][0]['sourceIds'] = ['not-in-source']
        with self.assertRaises(ValueError):
            self.reviews.complete(job['id'], {**body, 'result': result})
        self.assertEqual(self.store.utterances('r1')[0]['text'], '原话')

    def test_worker_rejects_numeric_changes_and_manual_rewording(self):
        self.add(text='运费14.5元')
        job, body = self.claimed()
        with self.assertRaises(ValueError):
            self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.store.correct('r1u', {'text': '人工文字', 'expectedVersion': 1})
        job, body = self.claimed()
        result = self.result(job)
        result['utterances'][0]['correctedText'] = '擅改人工文字'
        with self.assertRaises(ValueError):
            self.reviews.complete(job['id'], {**body, 'result': result})
        source = {'u': {'text': '需要二十元', 'textManual': False}}
        with self.assertRaises(ValueError):
            self.reviews.validate({'utterances': [{'sourceId': 'u', 'correctedText': '需要二千元', 'uncertain': False, 'mediaLikely': None}], 'topics': []}, source)

    def test_automatic_identity_and_identity_only_corrections_do_not_lock_text(self):
        self.add()
        with self.store.tx() as db:
            db.execute("UPDATE utterances SET person='合成人物',person_id='person1',identity_source='voiceprint',match_score=0.8,version=version+1 WHERE id='r1u'")
        job = self.job()
        self.assertFalse(job['sources'][0]['textManual'])
        self.assertEqual(job['sources'][0]['matchScore'], 0.8)
        self.store.correct('r1u', {'person': '手工人物', 'expectedVersion': 2})
        job, body = self.claimed()
        self.assertFalse(job['sources'][0]['textManual'])
        self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.assertEqual(self.store.utterances('r1')[0]['displayText'], '复核文字')
        self.assertEqual(self.store.utterances('r1')[0]['person'], '手工人物')

    def test_one_recording_many_sentences_splits_into_bounded_review_jobs(self):
        self.add(text=None)
        with self.store.tx() as db:
            for i in range(80):
                text = '合成文本'*100
                db.execute('INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES (?,?,0,1,?,?)', ('split'+str(i), 'r1', text, text))
        self.reviews.pending(5)
        jobs = self.store.rows('SELECT * FROM review_jobs')
        self.assertGreater(len(jobs), 1)
        self.assertTrue(all(job['status'] == 'queued' for job in jobs))
        snapshots = [json.loads(job['snapshot']) for job in jobs]
        self.assertEqual(sum(len(job['sources']) for job in snapshots), 80)
        self.assertTrue(all(len(json.dumps(job, ensure_ascii=False).encode()) <= 48000 and len(job['sources']) <= 200 for job in snapshots))
        for job in snapshots:
            _, body = self.claimed(job)
            self.reviews.complete(job['id'], {**body, 'result': self.result(job)})
        self.assertTrue(all(item['displayText'] == '复核文字' for item in self.store.utterances('r1')))

    def test_terminal_asr_failures_do_not_block_completed_neighbors(self):
        self.add()
        self.add('failed', start=-250, state='failed', text=None)
        self.assertEqual(self.job()['recordingIds'], ['r1'])
        self.assertFalse(self.store.one("SELECT 1 FROM review_dirty WHERE recording_id='failed'"))

    def test_repacking_dirty_neighbor_preserves_clean_sources_and_crash_replays(self):
        self.add('a', text='原'*1000)
        self.add('b', start=-250, text=None)
        with self.store.tx() as db:
            for i in range(12):
                db.execute('INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES (?,?,0,1,?,?)', ('bu'+str(i), 'b', '合'*1000, '合'*1000))
        self.reviews.pending(5)
        self.store.correct('au', {'text': '改'*5000, 'expectedVersion': 1})
        original = self.reviews.snapshot
        calls = 0
        def interrupted(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError('synthetic process interruption')
            return original(*args, **kwargs)
        self.reviews.snapshot = interrupted
        with self.assertRaises(RuntimeError):
            self.reviews.pending(5)
        self.assertTrue(self.store.one("SELECT 1 FROM review_dirty WHERE recording_id='a'"))
        self.reviews.snapshot = original
        self.reviews.pending(5)
        live = self.store.rows("SELECT snapshot FROM review_jobs WHERE status='queued'")
        ids = {s['id'] for row in live for s in json.loads(row['snapshot'])['sources']}
        self.assertEqual(ids, {'au'} | {'bu'+str(i) for i in range(12)})
        self.assertFalse(self.store.one("SELECT 1 FROM review_dirty WHERE recording_id='a'"))

    def test_enqueue_is_validated_and_old_archive_is_not_auto_backfilled(self):
        self.add(start=-86400*30)
        with self.store.tx() as db:
            db.execute('DELETE FROM review_dirty')
            db.execute("DELETE FROM settings WHERE key='reviewSchemaVersion'")
        self.store.close()
        self.store = Store(self.temp.name, [])
        self.reviews = ReviewStore(self.store, lambda: self.now)
        self.assertEqual(self.reviews.pending()['items'], [])
        with self.assertRaises(ValueError):
            self.reviews.enqueue(['../not-allowed'])
        with self.assertRaises(KeyError):
            self.reviews.enqueue(['missing'])
        self.reviews.enqueue(['r1'])
        self.assertEqual(len(self.reviews.pending()['items']), 1)

    def test_review_routes_require_bearer_and_have_claim_conflicts(self):
        self.add(start=-86400)
        app = SimpleNamespace(store=self.store, token='synthetic-token')
        server = make_server(app, '127.0.0.1', 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def request(path, body=None, authorized=True):
            headers = {'Authorization': 'Bearer synthetic-token'} if authorized else {}
            if body is not None:
                headers['Content-Type'] = 'application/json'
            request = urllib.request.Request('http://127.0.0.1:'+str(server.server_port)+path,
                data=json.dumps(body).encode() if body is not None else None, headers=headers)
            try:
                with urllib.request.urlopen(request, timeout=3) as response:
                    return response.status, json.load(response)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        try:
            self.assertEqual(request('/v1/reviews/pending', authorized=False)[0], 401)
            status, response = request('/v1/reviews/pending')
            self.assertEqual(status, 200)
            job = response['items'][0]
            body = {'inputFingerprint': job['inputFingerprint'], 'jobToken': 'route-lease', 'leaseSeconds': 360}
            self.assertEqual(request('/v1/reviews/'+job['id']+'/claim', body)[0], 200)
            self.assertEqual(request('/v1/reviews/'+job['id']+'/claim', {**body, 'jobToken': 'other-lease'})[0], 409)
            self.assertEqual(request('/v1/reviews/'+job['id']+'/complete', {**body, 'result': self.result(job)})[0], 200)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(3)


if __name__ == '__main__':
    unittest.main()
