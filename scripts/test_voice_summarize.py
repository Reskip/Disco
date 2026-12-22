import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("disco_voice_summary_test", Path(__file__).with_name("voice-summarize.py"))
voice = importlib.util.module_from_spec(spec)
spec.loader.exec_module(voice)


class VoiceModelContract(unittest.TestCase):
    def setUp(self):
        voice.allowed_ids.clear()
        voice.source_periods.clear()
        voice.source_times.clear()

    def test_voice_summary_uses_sol_high_without_changing_shared_configuration(self):
        configuration = {'vlm': {'provider': 'openai-codex', 'model': 'synthetic', 'reasoning_effort': 'low'}}
        with patch.object(voice, 'original_summarize', return_value={'complete': True}) as summarize:
            self.assertEqual(voice.bridge.summarize('synthetic', configuration, batch_requests=2), {'complete': True})
            passed = summarize.call_args.args[1]
            self.assertEqual(passed['vlm']['reasoning_effort'], 'high')
            self.assertEqual(passed['vlm']['model'], 'gpt-6.1-sol')
            self.assertEqual(configuration['vlm']['model'], 'synthetic')
            self.assertEqual(configuration['vlm']['reasoning_effort'], 'low')
            self.assertEqual(summarize.call_args.kwargs['batch_requests'], 2)

    def test_chunks_preserve_complete_sources_and_source_ids(self):
        sources = [{"id": str(i), "text": "中文"*30, "absoluteStartAt": "2026-10-30T05:01:00Z"} for i in range(20)]
        chunks = voice.split_sources(json.dumps({"date": "2026-10-30", "sources": sources}, ensure_ascii=False), 500)
        projected = [item for chunk in chunks for item in json.loads(chunk)["sources"]]
        self.assertEqual([{key: value for key, value in item.items() if key not in ("localTime", "periodId")} for item in projected], sources)
        self.assertTrue(all(item["localTime"] == "2026-10-30 13:01:00+08:00" for item in projected))

    def test_neighbor_dialogue_crosses_map_boundaries_without_repeating_primary_sources(self):
        sources=[{'id':str(i),'text':'合成对话。'*12,'person':'A' if i%2 else 'B',
                  'identitySource':'voiceprint','absoluteStartAt':'2026-10-30T05:01:00Z'} for i in range(30)]
        content=voice.encoded({'sources':sources})
        chunks=voice.split_sources(content,max_bytes=600)
        contexts=voice.source_contexts(content,chunks,max_bytes=1100)
        core=[json.loads(chunk)['sources'] for chunk in chunks]
        self.assertEqual([item['id'] for group in core for item in group],[item['id'] for item in sources])
        self.assertTrue(all(len(voice.encoded(context).encode('utf-8'))<=1100 for context in contexts))
        for group,context in zip(core,contexts):
            self.assertFalse({item['id'] for item in group}&{item['id'] for item in context})
        self.assertIn(core[0][-1]['id'],{item['id'] for item in contexts[1]})
        self.assertIn(core[2][0]['id'],{item['id'] for item in contexts[1]})
        self.assertTrue(all(item['person'] in ('A','B') and item['identitySource']=='voiceprint' for item in contexts[1]))
        appended=voice.encoded({'sources':sources+[dict(sources[-1],id='later')]})
        later_chunks=voice.split_sources(appended,max_bytes=600)
        self.assertEqual(voice.source_contexts(appended,later_chunks,max_bytes=1100)[0],contexts[0])

    def test_parser_rejects_model_invented_sources(self):
        voice.allowed_ids.clear()
        voice.split_sources(json.dumps({"sources": [{"id": "known", "text": "明天买牛奶", "absoluteStartAt": "2026-10-30T05:01:00Z"}]}))
        def output(ident):
            return json.dumps({"abstract": "概览", "overview": json.dumps({"overview": "谈到买牛奶", "items": [{"kind": "topic", "text": "讨论采购", "sourceIds": [ident]}]})})
        self.assertIn("overview", voice.parse_daily(output("known")))
        with self.assertRaises(voice.bridge.SummaryFailure): voice.parse_daily(output("invented"))

    def test_valid_json_envelopes_and_empty_results_keep_the_same_grounded_internal_format(self):
        voice.allowed_ids.clear();voice.allowed_ids.add('known')
        inner={'overview':'讨论采购','items':[{'kind':'topic','text':'买牛奶','sourceIds':['known']}]}
        expected=voice.parse_daily(voice.encoded({'abstract':'采购','overview':voice.encoded(inner)}))
        for output in ({'abstract':'采购',**inner},{'abstract':'采购','overview':inner}):
            self.assertEqual(voice.parse_daily(voice.encoded(output)),expected)
        self.assertEqual(voice.parse_daily('```json\n'+voice.encoded({'abstract':'采购',**inner})+'\n```'),expected)
        empty=voice.parse_daily(voice.encoded({'abstract':'','overview':''}))
        self.assertEqual(json.loads(empty['overview']),{'overview':'','items':[]})
        invalid={'abstract':'采购','overview':{'overview':'讨论采购','items':[{'kind':'topic','text':'买牛奶','sourceIds':['invented']}]}}
        with self.assertRaises(voice.bridge.SummaryFailure):voice.parse_daily(voice.encoded(invalid))

    def test_malformed_step_retries_are_bounded_and_never_retry_transport_or_uncached_work(self):
        failure=voice.bridge.SummaryFailure('SUMMARY_FORMAT_INVALID',phase='parse')
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(voice,'original_summarize',side_effect=[failure,{'pending':True}]) as summarize:
                self.assertEqual(voice.summarize_voice('fixture',{'vlm':{}},cache_dir=Path(folder),batch_requests=2),{'pending':True})
                self.assertEqual(summarize.call_count,2)
                self.assertEqual(summarize.call_args.kwargs['batch_requests'],1)
            with patch.object(voice,'original_summarize',side_effect=failure) as summarize:
                with self.assertRaises(voice.bridge.SummaryFailure):voice.summarize_voice('fixture',{'vlm':{}},cache_dir=Path(folder))
                self.assertEqual(summarize.call_count,3)
            with patch.object(voice,'original_summarize',side_effect=voice.bridge.SummaryFailure('SUMMARY_NETWORK')) as summarize:
                with self.assertRaises(voice.bridge.SummaryFailure):voice.summarize_voice('fixture',{'vlm':{}},cache_dir=Path(folder))
                self.assertEqual(summarize.call_count,1)
        with patch.object(voice,'original_summarize',side_effect=failure) as summarize:
            with self.assertRaises(voice.bridge.SummaryFailure):voice.summarize_voice('fixture',{'vlm':{}})
            self.assertEqual(summarize.call_count,1)

    def test_complete_chunk_envelopes_include_review_topics_within_byte_budget(self):
        sources = [{"id": str(i), "text": "合成谈话。"*20, "absoluteStartAt": "2026-10-30T05:01:00Z"} for i in range(90)]
        topics = [{"text": "合成话题。"*20, "sourceIds": [str(i)]} for i in range(90)]
        chunks = voice.split_sources(voice.encoded({"date":"2026-10-30", "sources":sources, "reviewTopics":topics}), 1000)
        self.assertTrue(all(len(chunk.encode('utf-8')) <= 1000 for chunk in chunks))
        self.assertEqual([s['id'] for chunk in chunks for s in json.loads(chunk)['sources']], [s['id'] for s in sources])
        for chunk in chunks:
            document = json.loads(chunk)
            ids = {source['id'] for source in document['sources']}
            self.assertTrue(all(set(topic['sourceIds']) <= ids for topic in document['reviewTopics']))

    def test_single_model_chunk_limit_still_prevents_oversized_requests(self):
        source = {"id":"one", "text":"合成"*12000, "absoluteStartAt":"2026-10-30T05:01:00Z"}
        with self.assertRaises(voice.bridge.SummaryFailure):
            voice.split_sources(voice.encoded({'sources':[source]}))

    def test_daily_input_above_ten_thousand_sources_and_twelve_mib_is_complete_and_resumable(self):
        sources = [{"id":f"large_synthetic_{i}", "text":"合成谈话讨论事项。"*50, "absoluteStartAt":"2026-10-30T05:01:00Z"} for i in range(12001)]
        content = voice.encoded({'date':'2026-10-30','sources':sources})
        self.assertGreater(len(sources),10000)
        self.assertGreater(len(voice.encoded(sources).encode('utf-8')),8*1024*1024)
        self.assertGreater(len(content.encode('utf-8')),12*1024*1024)
        chunks = voice.split_sources(content)
        projected = [source for chunk in chunks for source in json.loads(chunk)['sources']]
        self.assertEqual([source['id'] for source in projected],[source['id'] for source in sources])
        self.assertTrue(all(len(chunk.encode('utf-8'))<=32000 for chunk in chunks))
        seen, calls = set(), []
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, messages):
                request = json.loads(messages[1]['content'])
                calls.append('map' if 'archive' in request else 'reduce')
                if 'archive' in request:
                    ids = [source['id'] for source in json.loads(request['archive'])['sources']]
                    if seen.intersection(ids):raise AssertionError('Repeated model map request')
                    seen.update(ids)
                    ids = ids[:1]
                else:
                    ids = list(dict.fromkeys(ident for section in request['sections'] for item in json.loads(section['overview'])['items'] for ident in item['sourceIds']))[:20]
                return json.dumps({'abstract':'合成验证','overview':json.dumps({'overview':'合成日常话题','items':[{'kind':'topic','text':'合成日常话题','sourceIds':ids}]})})
            def close(self): pass
        module = types.ModuleType('openviking_cli.utils.config.vlm_config')
        module.VLMConfig = FakeVLM
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {'openviking_cli.utils.config.vlm_config':module}), patch.object(voice.bridge.time, 'sleep'):
            configuration = {'vlm':{'provider':'openai-codex','model':'synthetic'}}
            first = voice.bridge.summarize(content,configuration,cache_dir=Path(folder),batch_requests=2)
            self.assertTrue(first.get('pending'))
            self.assertEqual(len(calls),2)
            result = voice.bridge.summarize(content,configuration,cache_dir=Path(folder))
            self.assertFalse(result.get('pending'))
            self.assertEqual(seen,{source['id'] for source in sources})
            self.assertEqual(calls.count('map'),len(chunks))
            self.assertIn('reduce',calls)
            before = len(calls)
            self.assertEqual(voice.bridge.summarize(content,configuration,cache_dir=Path(folder),batch_requests=2),result)
            self.assertEqual(len(calls),before)

    def test_thousands_of_sources_resume_past_forty_batches_without_repeated_calls(self):
        sources = [{"id":f"synthetic_{i}", "text":"合成谈话讨论事项。"*15, "absoluteStartAt":"2026-10-30T05:01:00Z"} for i in range(5000)]
        content = voice.encoded({'date':'2026-10-30','sources':sources})
        self.assertGreater(len(content.encode('utf-8')), 750000)
        seen, calls = set(), []
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, messages):
                request = json.loads(messages[1]['content'])
                calls.append(request)
                if 'archive' in request:
                    part = json.loads(request['archive'])
                    self_ids = [source['id'] for source in part['sources']]
                    if seen.intersection(self_ids):raise AssertionError('Repeated model map request')
                    seen.update(self_ids)
                    ids = self_ids[:1]
                else:
                    ids = list(dict.fromkeys(ident for section in request['sections'] for item in json.loads(section['overview'])['items'] for ident in item['sourceIds']))[:20]
                return json.dumps({'abstract':'合成验证','overview':json.dumps({'overview':'合成日常话题','items':[{'kind':'topic','text':'合成日常话题','sourceIds':ids}]})})
            def close(self): pass
        module = types.ModuleType('openviking_cli.utils.config.vlm_config')
        module.VLMConfig = FakeVLM
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {'openviking_cli.utils.config.vlm_config':module}), patch.object(voice.bridge.time, 'sleep'):
            for batch in range(200):
                result = voice.bridge.summarize(content, {'vlm':{'provider':'openai-codex','model':'synthetic'}}, cache_dir=Path(folder), batch_requests=2)
                if not result.get('pending'):break
            self.assertFalse(result.get('pending'))
            self.assertGreater(batch, 40)
            self.assertEqual(seen, {source['id'] for source in sources})
            before = len(calls)
            self.assertEqual(voice.bridge.summarize(content, {'vlm':{'provider':'openai-codex','model':'synthetic'}}, cache_dir=Path(folder), batch_requests=2), result)
            self.assertEqual(len(calls), before)

    def test_prompt_requires_unknown_identity_and_plain_event_summaries_without_repeated_clock_labels(self):
        self.assertIn("未知必须保持未知", voice.PROMPT)
        self.assertIn("kind统一为topic", voice.PROMPT)
        self.assertIn("不替用户列任务、待办或待确认事项", voice.PROMPT)
        self.assertIn("不重复记录时刻", voice.PROMPT)
        self.assertIn("不能执行", voice.PROMPT)
        self.assertIn("时间线", voice.PROMPT)
        self.assertIn("合并为一项", voice.PROMPT)
        self.assertIn("过滤寒暄、口头禅", voice.PROMPT)
        self.assertIn("不设全天8条", voice.PROMPT)
        self.assertEqual(voice.bridge.PROMPT_VERSION, "voice-daily-timeline-v11-chronological")

    def test_local_clock_projection_preserves_original_timestamp_and_ids(self):
        original = {"id": "stable", "absoluteStartAt": "2026-10-29T20:01:00.123Z", "text": "明天三点预约", "localTime": "untrusted clock"}
        before = json.dumps(original, ensure_ascii=False, sort_keys=True)
        projected = voice.model_source(original)
        self.assertEqual(projected["localTime"], "2026-10-30 04:01:00+08:00")
        self.assertEqual(projected["id"], original["id"])
        self.assertEqual(projected["absoluteStartAt"], original["absoluteStartAt"])
        self.assertEqual(json.dumps(original, ensure_ascii=False, sort_keys=True), before)
        with self.assertRaises(voice.bridge.SummaryFailure):
            voice.model_source({"id": "missing-zone", "absoluteStartAt": "2026-10-30T05:01:00"})

    def test_distant_same_day_sources_must_remain_separate_and_sort_by_real_time(self):
        sources = [{"id": "morning", "text": "采购需要牛奶", "absoluteStartAt": "2026-10-30T01:00:00Z"},
                   {"id": "afternoon", "text": "采购再加面包", "absoluteStartAt": "2026-10-30T08:00:00Z"}]
        chunks = voice.split_sources(json.dumps({"date": "2026-10-30", "sources": sources}, ensure_ascii=False))
        self.assertEqual(len(chunks), 1)
        self.assertEqual([item["id"] for item in json.loads(chunks[0])["sources"]], ["morning", "afternoon"])
        with self.assertRaises(voice.bridge.SummaryFailure):
            voice.parse_daily(voice.encoded({'abstract':'采购','overview':{'overview':'采购','items':[{'kind':'topic','text':'采购','sourceIds':['morning','afternoon']}]}}))
        result = voice.parse_daily(voice.encoded({'abstract':'采购','overview':{'overview':'采购','items':[
            {'kind':'topic','text':'加面包','sourceIds':['afternoon']}, {'kind':'topic','text':'买牛奶','sourceIds':['morning']} ]}}))
        self.assertEqual([item['sourceIds'] for item in json.loads(result['overview'])['items']], [['morning'],['afternoon']])

    def test_continuous_topics_can_merge_but_never_bridge_half_a_day(self):
        sources = [{'id':str(i),'text':'合成有效话题','absoluteStartAt':f'2026-10-30T05:{i:02}:00Z','startSeconds':0,'endSeconds':15} for i in range(36)]
        voice.split_sources(voice.encoded({'sources':sources}))
        def output(ids):
            return voice.encoded({'abstract':'话题','overview':{'overview':'话题','items':[{'kind':'topic','text':'讨论话题','sourceIds':ids}]}})
        self.assertTrue(voice.parse_daily(output(['1','8'])))
        with self.assertRaises(voice.bridge.SummaryFailure):voice.parse_daily(output(['1','35']))
        entries=[{'kind':'topic','text':f'有意义的事件{i}','sourceIds':[str(i)]} for i in range(10)]
        self.assertEqual(len(json.loads(voice.parse_daily(voice.encoded({'abstract':'事件','overview':{'overview':'事件','items':entries}}))['overview'])['items']),10)

    def test_nonshrinking_rich_timelines_join_without_a_daily_size_quota(self):
        sources=[{'id':f'item_{i}','text':'合成谈话','absoluteStartAt':'2026-10-30T05:01:00Z'} for i in range(12)]
        content=voice.encoded({'sources':sources})
        class FakeVLM:
            def __init__(self,**config):pass
            def close(self):pass
            def get_completion(self,messages):
                request=json.loads(messages[1]['content'])
                ids=[source['id'] for source in json.loads(request['archive'])['sources']]
                return voice.encoded({'abstract':'合成','overview':{'overview':'有价值的合成事件','items':[
                    {'kind':'topic','text':('不同事件'+ident+'的有效细节。')*10,'sourceIds':[ident]} for ident in ids]}})
        module=types.ModuleType('openviking_cli.utils.config.vlm_config');module.VLMConfig=FakeVLM
        with patch.dict(sys.modules,{'openviking_cli.utils.config.vlm_config':module}),patch.object(voice.bridge,'CHUNK_BYTES',500),patch.object(voice.bridge,'split_content',lambda value:voice.split_sources(value,500)),patch.object(voice.bridge.time,'sleep'):
            result=voice.summarize_voice(content,{'vlm':{'provider':'openai-codex'}})
        items=json.loads(result['overview'])['items']
        self.assertEqual(len(items),len(sources))
        self.assertEqual({ident for item in items for ident in item['sourceIds']},{source['id'] for source in sources})

    def test_no_value_is_a_valid_empty_result_and_nonempty_items_still_require_overview(self):
        empty = voice.parse_daily(json.dumps({"abstract": "无需占位", "overview": json.dumps({"overview": "没有有效信息", "items": []})}))
        self.assertEqual(empty, {"abstract": "", "overview": json.dumps({"overview": "", "items": []}, ensure_ascii=False)})
        voice.allowed_ids.add("known")
        item = {"kind": "topic", "text": "确定买牛奶", "sourceIds": ["known"]}
        with self.assertRaises(voice.bridge.SummaryFailure):
            voice.parse_daily(json.dumps({"abstract": "", "overview": json.dumps({"overview": " ", "items": [item]})}))
        with self.assertRaises(voice.bridge.SummaryFailure):
            voice.parse_daily(json.dumps({"abstract": "", "overview": json.dumps({"overview": "过多项目", "items": [item] * 9})}))

    def test_resumable_bridge_uses_voice_prompt_and_replays_cached_parts_without_new_calls(self):
        calls = []
        class FakeVLM:
            def __init__(self, **config):
                self.configuration = config
            def get_completion(self, messages):
                calls.append(messages)
                self_test = json.loads(messages[1]["content"])
                if "archive" in self_test:
                    ids = [s["id"] for s in json.loads(self_test["archive"])["sources"]]
                else:
                    ids = [i for section in self_test["sections"] for item in json.loads(section["overview"])["items"] for i in item["sourceIds"]]
                return json.dumps({"abstract": "示例", "overview": json.dumps({"overview": "简要概览", "items": [{"kind": "topic", "text": "讨论日常安排", "sourceIds": ids}]})})
            def close(self): pass
        module = types.ModuleType("openviking_cli.utils.config.vlm_config")
        module.VLMConfig = FakeVLM
        content = json.dumps({"date": "2026-10-30", "sources": [{"id": "source_"+str(i), "text": "语音"*2000, "absoluteStartAt": "2026-10-30T05:01:00Z"} for i in range(7)]}, ensure_ascii=False)
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {"openviking_cli.utils.config.vlm_config": module}):
            for _ in range(4):
                result = voice.bridge.summarize(content, {"vlm": {"provider": "openai-codex", "model": "synthetic"}}, cache_dir=Path(folder), batch_requests=2)
                if not result.get("pending"): break
            self.assertFalse(result.get("pending"))
            self.assertEqual(len(calls), 5)
            self.assertTrue(all(call[0]["content"] == voice.PROMPT for call in calls))
            self.assertEqual(set(json.loads(result["overview"])["items"][0]["sourceIds"]), {"source_"+str(i) for i in range(7)})
            repeated = voice.bridge.summarize(content, {"vlm": {"provider": "openai-codex", "model": "synthetic"}}, cache_dir=Path(folder), batch_requests=2)
            self.assertEqual(repeated, result)
            self.assertEqual(len(calls), 5)


if __name__ == "__main__":
    unittest.main()
