import copy
import unittest

from voice_worker.speaker_turns import refine_result, split_sentence


class SpeakerTurnTests(unittest.TestCase):
    def sentence(self):
        return {'begin_time':1000, 'end_time':2600, 'text':'那种感觉我理解，', 'speaker_id':'1', 'words':[
            {'begin_time':1000,'end_time':1410,'text':'那种'},
            {'begin_time':1410,'end_time':1905,'text':'感觉'},
            {'begin_time':1905,'end_time':2145,'text':'我'},
            {'begin_time':2145,'end_time':2600,'text':'理解'},
            {'begin_time':2145,'end_time':2600,'text':'，'}]}

    def test_change_without_silence_splits_at_word_boundary_without_rewriting_negation(self):
        sentence = self.sentence()
        parts = split_sentence(sentence, lambda start,end:'A' if end <= 1905 else 'B' if start >= 1905 else None)
        self.assertEqual([part['text'] for part in parts], ['那种感觉','我理解，'])
        self.assertEqual([(part['begin_time'],part['end_time']) for part in parts], [(1000,1905),(1905,2600)])
        self.assertEqual(''.join(part['text'] for part in parts), sentence['text'])

    def test_same_or_unknown_acoustic_candidates_do_not_create_extra_turns(self):
        sentence=self.sentence()
        for key in ('A',None):
            self.assertEqual(split_sentence(sentence, lambda start,end:key), [sentence])

    def test_incomplete_overlapping_or_invalid_word_alignment_never_invents_text(self):
        for change in ('incomplete','overlap','invalid'):
            sentence=self.sentence()
            if change=='incomplete': sentence['words'].pop()
            elif change=='overlap': sentence['words'][1]['end_time']=2000
            else: sentence['words'][1]['begin_time']=float('nan')
            parts=split_sentence(sentence, lambda start,end:'A' if end<=1905 else 'B')
            self.assertEqual(parts,[sentence])

    def test_refinement_preserves_original_input_and_groups_only_compatible_acoustic_evidence(self):
        result={'transcripts':[{'sentences':[
            {'begin_time':0,'end_time':1000,'text':'甲','speaker_id':'same-cloud'},
            {'begin_time':1000,'end_time':2000,'text':'乙','speaker_id':'same-cloud'},
            {'begin_time':2000,'end_time':3000,'text':'甲又说','speaker_id':'other-cloud'},
            {'begin_time':3000,'end_time':4000,'text':'未知一','speaker_id':'same-cloud'},
            {'begin_time':4000,'end_time':5000,'text':'未知二','speaker_id':'same-cloud'}]}]}
        before=copy.deepcopy(result)
        refined=refine_result(result, lambda start,end: {0:'A',1000:'B',2000:'A'}.get(start))
        ids=[part['speaker_id'] for part in refined['transcripts'][0]['sentences']]
        self.assertEqual(ids[0],ids[2])
        self.assertEqual(len(set(ids)),4)
        self.assertTrue(all(ident.startswith('local:') for ident in ids))
        self.assertEqual(result,before)

    def test_sub_minimum_fragments_cannot_borrow_any_identity(self):
        result={'transcripts':[{'sentences':[{'begin_time':0,'end_time':400,'text':'好','speaker_id':'1'},
                                             {'begin_time':500,'end_time':900,'text':'嗯','speaker_id':'1'}]}]}
        refined=refine_result(result,lambda start,end:'A')
        ids=[part['speaker_id'] for part in refined['transcripts'][0]['sentences']]
        self.assertNotEqual(ids[0],ids[1])
        self.assertTrue(all('unknown' in ident for ident in ids))


if __name__=='__main__': unittest.main()
