import sqlite3
import datetime as dt
import tempfile
import unittest
from pathlib import Path

from voice_worker.store import Store
from voice_worker.text_index import recording_predicate


class TextIndexTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='disco-index-test-')
        self.store = Store(self.temp.name, [{'id': 'room', 'name': '客厅'}])

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def add(self, ident, text, state='completed'):
        self.store.register_recording({'id': ident, 'camera_id': 'room', 'session_id': 's',
            'started_at': '2026-10-30T07:00:00.000+00:00', 'ended_at': '2026-10-30T07:01:00.000+00:00',
            'duration': 60, 'sample_offset': 0, 'path': f'audio/{ident}.flac',
            'sha256': 'synthetic', 'created_at': '2026-10-30T07:01:00.000+00:00'})
        with self.store.tx() as db:
            db.execute('UPDATE recordings SET state=? WHERE id=?', (state, ident))
            db.execute('INSERT INTO utterances(id,recording_id,start_seconds,end_seconds,text,original_text) VALUES (?,?,0,1,?,?)', (ident+'-u', ident, text, text))

    def hits(self, query):
        return {row['id'] for row in self.store.search({'q': query, 'has_text': 'true'})['items']}

    def test_chinese_single_bigram_phrase_and_unicode_exact_match(self):
        self.add('one', '我的毛笔。NAS扩容😊和é')
        self.add('two', '毛巾和笔。nas')
        self.assertEqual(self.hits('毛笔'), {'one'})
        self.assertEqual(self.hits('毛'), {'one', 'two'})
        self.assertEqual(self.hits('NAS'), {'one'})
        self.assertEqual(self.hits('😊'), {'one'})
        self.assertEqual(self.hits('和é'), {'one'})
        self.add('nul', '前文\0毛笔')
        self.assertEqual(self.hits('毛笔'), {'one', 'nul'})
        # Shared bigrams alone are not an exact phrase.
        self.add('grams', '甲乙，乙丙')
        self.assertEqual(self.hits('甲乙丙'), set())

    def test_current_corrections_delete_and_non_speech_are_consistent(self):
        self.add('one', '毛笔')
        self.add('noise', '毛笔', 'not_speech')
        self.store.correct('one-u', {'text': '钢笔', 'expectedVersion': 1})
        self.assertEqual(self.hits('毛笔'), set())
        self.assertEqual(self.hits('钢笔'), {'one'})
        # A separate SQLite maintenance writer has no custom functions registered.
        with sqlite3.connect(Path(self.temp.name) / 'state' / 'state.sqlite') as db:
            db.execute("UPDATE utterances SET text='铅笔' WHERE id='one-u'")
        self.assertEqual(self.hits('钢笔'), set())
        self.assertEqual(self.hits('铅笔'), {'one'})
        with self.store.tx() as db:
            db.execute("DELETE FROM utterances WHERE id='one-u'")
        self.assertEqual(self.hits('铅笔'), set())
        self.assertFalse(self.store.rows("SELECT * FROM utterance_terms WHERE utterance_id='one-u'"))

    def test_legacy_backfill_is_idempotent_and_preserves_rows(self):
        self.add('legacy', '我的毛笔')
        with self.store.tx() as db:
            for trigger in ('insert', 'update', 'delete'):
                db.execute('DROP TRIGGER utterance_terms_' + trigger)
            db.execute('DROP TABLE utterance_terms')
            db.execute("DELETE FROM settings WHERE key='textIndexVersion'")
        self.store.close()
        self.store = Store(self.temp.name, [])
        self.assertEqual(self.hits('毛笔'), {'legacy'})
        before = self.store.rows('SELECT * FROM utterance_terms ORDER BY term')
        self.store.close()
        self.store = Store(self.temp.name, [])
        self.assertEqual(before, self.store.rows('SELECT * FROM utterance_terms ORDER BY term'))
        self.assertEqual(self.store.utterances('legacy')[0]['originalText'], '我的毛笔')

    def test_query_plan_uses_posting_and_primary_indexes_not_transcript_scan(self):
        self.add('one', '毛笔')
        clause, args = recording_predicate('毛笔')
        plan = self.store.rows('EXPLAIN QUERY PLAN SELECT r.id FROM recordings r WHERE '+clause, args)
        descriptions = '\n'.join(row['detail'] for row in plan)
        self.assertIn('SEARCH utterance_terms USING PRIMARY KEY (term=?)', descriptions)
        self.assertIn('SEARCH u USING INDEX sqlite_autoindex_utterances_1 (id=?)', descriptions)
        self.assertNotIn('SCAN u', descriptions)

    def test_empty_text_and_large_repeated_text(self):
        self.add('empty', '')
        self.add('large', '毛笔'*10000)
        self.assertEqual(self.hits('毛笔'), {'large'})
        self.assertEqual(self.store.one("SELECT COUNT(*) AS n FROM utterance_terms WHERE utterance_id='large-u'")['n'], 4)
        with self.assertRaises(ValueError):
            self.store.search({'q': 'x'*501})

    def test_context_expands_neighbors_without_keyword_and_stops_at_gap_or_midnight(self):
        for ident, start, duration, state in (
            ('before', '2026-10-30T07:16:34.000+00:00', 44, 'completed'),
            ('hit', '2026-10-30T07:18:18.000+00:00', 109, 'completed'),
            ('after', '2026-10-30T07:20:50.000+00:00', 10, 'completed'),
            ('far', '2026-10-30T07:22:01.000+00:00', 10, 'completed'),
            ('noise', '2026-10-30T07:18:00.000+00:00', 120, 'not_speech'),
            ('last', '2026-10-30T15:59:50.000+00:00', 10, 'completed'),
            ('tomorrow', '2026-10-30T16:00:01.000+00:00', 10, 'completed'),
        ):
            self.add(ident, '毛笔' if ident == 'hit' else '合成上下文', state)
            with self.store.tx() as db:
                db.execute('UPDATE recordings SET started_at=?,duration=? WHERE id=?', (start,duration,ident))
        self.assertEqual(self.hits('毛笔'), {'hit'})
        result = self.store.search({'context_for':'hit'})
        self.assertEqual([row['id'] for row in result['items']], ['before','hit','after'])
        self.assertEqual([row['id'] for row in self.store.search({'context_for':'last'})['items']], ['last'])
        plan = self.store.rows('EXPLAIN QUERY PLAN SELECT id FROM recordings WHERE julianday(started_at)>=? AND julianday(started_at)<=?', (2461343,2461344))
        self.assertTrue(any('USING INDEX recordings_start_time' in row['detail'] for row in plan))

    def test_long_context_chain_reads_frontiers_instead_of_refetching_growing_conversation(self):
        for index in range(200):
            ident = f'chain-{index}'
            self.add(ident, '合成上下文')
            stamp = dt.datetime(2026,10,30,0,0,tzinfo=dt.timezone.utc)+dt.timedelta(seconds=index*40)
            with self.store.tx() as db:
                db.execute('UPDATE recordings SET started_at=?,duration=2 WHERE id=?', (stamp.isoformat(),ident))
        original = self.store.rows
        fetched = 0
        def tracked(sql,args=()):
            nonlocal fetched
            rows = original(sql,args)
            if 'INDEXED BY recordings_start_time' in sql:
                fetched += len(rows)
            return rows
        self.store.rows = tracked
        result = self.store.search({'context_for':'chain-100'})
        self.assertEqual(len(result['items']),200)
        self.assertLess(fetched,1200)

    def test_left_expansion_includes_short_clip_nested_inside_new_long_clip(self):
        intervals = {
            'seed': (8384.706, 8397.860),
            'bridge': (8339.407, 8356.186),
            'long': (8235.131, 8336.399),
            'nested': (8244.863, 8266.404),
        }
        for ident, (start, end) in intervals.items():
            self.add(ident, '合成上下文')
            stamp = dt.datetime(2026,10,30,0,0,tzinfo=dt.timezone.utc)+dt.timedelta(seconds=start)
            with self.store.tx() as db:
                db.execute('UPDATE recordings SET started_at=?,duration=? WHERE id=?', (stamp.isoformat(),end-start,ident))
        result = self.store.search({'context_for':'seed'})
        self.assertEqual({row['id'] for row in result['items']}, set(intervals))

    def test_accepted_review_words_use_index_and_invalidated_reviews_stop_matching(self):
        self.add('reviewed', '合成毛笔')
        with self.store.tx() as db:
            db.execute("INSERT INTO review_jobs(id,fingerprint,snapshot,status,updated_at) VALUES ('job','fp','{}','ready',0)")
            db.execute("INSERT INTO review_outputs(utterance_id,job_id,source_version,source_text,corrected_text,uncertain,media_likely,text_manual) VALUES ('reviewed-u','job',1,'合成毛笔','合成钢笔',0,NULL,0)")
        self.assertEqual(self.hits('钢笔'), {'reviewed'})
        self.assertEqual(self.hits('毛笔'), {'reviewed'})
        clause,args=recording_predicate('钢笔')
        plan=self.store.rows('EXPLAIN QUERY PLAN SELECT r.id FROM recordings r WHERE '+clause,args)
        self.assertTrue(any('SEARCH review_terms USING PRIMARY KEY (term=?)' in row['detail'] for row in plan))
        with self.store.tx() as db:
            db.execute("UPDATE review_outputs SET uncertain=1 WHERE utterance_id='reviewed-u'")
        self.assertEqual(self.hits('钢笔'),set())
        with self.store.tx() as db:
            db.execute("UPDATE review_outputs SET uncertain=0 WHERE utterance_id='reviewed-u'")
            db.execute("UPDATE review_jobs SET status='superseded' WHERE id='job'")
        self.assertEqual(self.hits('钢笔'),set())
        with self.store.tx() as db:
            db.execute("UPDATE review_jobs SET status='ready' WHERE id='job'")
        self.store.correct('reviewed-u', {'expectedVersion':1,'text':'人工铅笔'})
        self.assertEqual(self.hits('钢笔'),set())
        self.assertEqual(self.hits('铅笔'),{'reviewed'})
        with self.store.tx() as db:
            db.execute("DELETE FROM review_outputs WHERE utterance_id='reviewed-u'")
        self.assertFalse(self.store.rows("SELECT * FROM review_terms WHERE utterance_id='reviewed-u'"))

    def test_identity_only_correction_keeps_version_matched_review_recall(self):
        self.add('identity', '合成毛笔')
        self.store.correct('identity-u', {'expectedVersion': 1, 'person': '合成人物'})
        with self.store.tx() as db:
            db.execute("INSERT INTO review_jobs(id,fingerprint,snapshot,status,updated_at) VALUES ('identity-job','fp','{}','ready',0)")
            db.execute("INSERT INTO review_outputs(utterance_id,job_id,source_version,source_text,corrected_text,uncertain,media_likely,text_manual) VALUES ('identity-u','identity-job',2,'合成毛笔','合成钢笔',0,NULL,0)")
        self.assertEqual(self.hits('钢笔'), {'identity'})


if __name__ == '__main__':
    unittest.main()
