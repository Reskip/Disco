import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).parent))
spec=importlib.util.spec_from_file_location('review_test',Path(__file__).with_name('voice-review.py'))
review=importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)

class ReviewContractTests(unittest.TestCase):
    def test_voice_review_uses_sol_high_without_changing_shared_configuration(self):
        configuration={'vlm':{'provider':'openai-codex','model':'synthetic','reasoning_effort':'low'}}
        with patch.object(review,'original_summarize',return_value={'complete':True}) as summarize:
            self.assertEqual(review.bridge.summarize('synthetic',configuration),{'complete':True})
            passed=summarize.call_args.args[1]
            self.assertEqual((passed['vlm']['model'],passed['vlm']['reasoning_effort']),('gpt-6.1-sol','high'))
            self.assertEqual((configuration['vlm']['model'],configuration['vlm']['reasoning_effort']),('synthetic','low'))

    def setUp(self):
        review.split_input(json.dumps({'sources':[{'id':'one','text':'明天买2瓶牛奶。','originalText':'明天买2瓶牛奶。','textManual':False}]}))

    def output(self, text='明天买2瓶牛奶。', ids=None):
        return json.dumps({'overview':json.dumps({'utterances':[{'sourceId':'one','correctedText':text,'uncertain':False,'mediaLikely':None,'personId':'invented'}], 'topics':[{'text':'讨论采购','sourceIds':ids or ['one']}]})})

    def test_covers_sources_and_drops_identity_assertions(self):
        value=json.loads(review.parse_result(self.output())['overview'])
        self.assertEqual(value['utterances'],[{'sourceId':'one','correctedText':'明天买2瓶牛奶。','uncertain':False,'mediaLikely':None}])

    def test_manual_and_number_changes_are_rejected(self):
        with self.assertRaises(review.bridge.SummaryFailure):review.parse_result(self.output('明天买3瓶牛奶。'))
        review.allowed['one']['textManual']=True
        with self.assertRaises(review.bridge.SummaryFailure):review.parse_result(self.output('明天买2瓶牛奶！'))

    def test_chinese_amount_changes_are_rejected(self):
        review.allowed['one']['text']='花了二十元。'
        with self.assertRaises(review.bridge.SummaryFailure):review.parse_result(self.output('花了二千元。'))

    def test_unknown_citations_and_oversized_input_are_rejected(self):
        with self.assertRaises(review.bridge.SummaryFailure):review.parse_result(self.output(ids=['unknown']))
        with self.assertRaises(review.bridge.SummaryFailure):review.split_input(json.dumps({'sources':[{'id':'too-large','text':'字'*20000}]},ensure_ascii=False))

    def test_prompt_explains_numeric_limits_without_claiming_audio_access(self):
        for phrase in ('你没有收到音频','不是当前句','不是声压级','余弦相似度而非身份正确概率','不能自动删除任何句子','人工文字必须逐字保留'):
            self.assertIn(phrase,review.PROMPT)

if __name__=='__main__':unittest.main()
