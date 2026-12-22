import importlib.util
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location('voice_topic_test', Path(__file__).with_name('voice-topic-search.py'))
voice = importlib.util.module_from_spec(spec)
spec.loader.exec_module(voice)


class TopicContractTests(unittest.TestCase):
    def setUp(self):
        voice.split_input(json.dumps({'mode':'answer','query':'毛笔', 'sources':[
            {'id':str(i),'conversationId':'a' if i < 5 else 'b','date':'2026-10-30'} for i in range(6)]}))

    def output(self, ids):
        return json.dumps({'overview':json.dumps({'answer':'合成回答','items':[{'sourceIds':ids,'summary':'询问毛笔快递并确认取回。'}]})})

    def test_complete_topic_keeps_all_citations_once(self):
        result = json.loads(voice.parse_result(self.output(['0','1','2','3','4','4']))['overview'])
        self.assertEqual(result['items'][0]['sourceIds'], ['0','1','2','3','4'])
        self.assertEqual(len(result['items']),1)

    def test_invented_and_unrelated_conversation_sources_rejected(self):
        for ids in (['missing'], ['0','5'], []):
            with self.assertRaises(voice.bridge.SummaryFailure):
                voice.parse_result(self.output(ids))

    def test_prompt_requires_one_topic_for_question_answer_and_confirmation(self):
        self.assertIn('同一conversationId内的同一话题必须合为一项', voice.PROMPT)
        self.assertIn('绝不能逐句列项', voice.PROMPT)
        self.assertIn('不因同一天或同个词就混在一起', voice.PROMPT)
        self.assertEqual(voice.bridge.PROMPT_VERSION,'voice-topic-search-v3')


if __name__ == '__main__':
    unittest.main()
