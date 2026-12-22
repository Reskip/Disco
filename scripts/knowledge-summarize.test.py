import importlib.util
import json
import hashlib
import io
from pathlib import Path
from types import SimpleNamespace
import unittest
import tempfile
import subprocess
import sys
import os
from unittest.mock import patch
from knowledge_geospatial import extract_geospatial, render_geospatial_projection

spec = importlib.util.spec_from_file_location("knowledge_summarize", Path(__file__).with_name("knowledge-summarize.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SummaryProviderTests(unittest.TestCase):
    def test_only_unavailable_models_switch_and_the_next_stage_keeps_the_route(self):
        plans = {'wikiWriting': dict(models=['retired', 'next'], revision='v1')}
        reports, calls = [], []
        def run(model):
            calls.append(model)
            if model == 'retired':
                list(module.checked_events(iter([dict(type='error', code='model_not_found')]), None))
            return model
        for _ in range(2):
            self.assertEqual(module.routed_request(plans, 'wikiWriting', run, reports.append), 'next')
        self.assertEqual(calls, ['retired', 'next', 'next'])
        self.assertEqual(reports, [dict(type='background_model', job='wikiWriting', revision='v1', failed=['retired'])])
        for code in ['SUMMARY_AUTH_REQUIRED','SUMMARY_TIMEOUT','SUMMARY_RATE_LIMITED','SUMMARY_FIELDS_INVALID']:
            with self.assertRaises(module.SummaryFailure):
                module.routed_request(plans, 'wikiWriting', lambda model: (_ for _ in ()).throw(module.SummaryFailure(code)), reports.append)
        self.assertEqual(len(reports), 1)

    def test_terminal_usage_receipt_is_private_and_idempotent_on_stream_replay(self):
        class Responses:
            def create(self, **kwargs):
                return iter([{'type':'response.completed', 'response':{
                    'id':'PRIVATE-response', 'status':'completed', 'model':'gpt-6.1-sol',
                    'private':'PRIVATE-text', 'usage':{'input_tokens':12, 'output_tokens':5,
                    'input_tokens_details':{'cached_tokens':4}}}}])
        scope = 'disco_' + 'a'*32
        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
            'openai.resources.responses': SimpleNamespace(Responses=Responses)
        }), patch.object(sys, 'stderr', io.StringIO()):
            cache = Path(folder)/'summary-work'/scope/'kb_item'
            for _ in range(2):
                counters = dict(model='gpt-6.1-sol', effort='max')
                with module.checked_codex_responses(counters, cache_dir=cache):
                    list(Responses().create(model='gpt-6.1-sol', stream=True, store=False, reasoning={'effort':'max'}))
            files = list((Path(folder)/'summary-usage'/scope).iterdir())
            self.assertEqual(len(files), 1)
            data = files[0].read_text('utf-8')
            self.assertNotIn('PRIVATE', data)
            receipt = json.loads(data)
            self.assertEqual(files[0].stem, receipt['attempt'])
            self.assertEqual(receipt['scope'], scope)
            self.assertEqual([receipt[k] for k in ['inputTokens','cachedInputTokens','outputTokens']], [12,4,5])

    def test_wiki_stage_routing_resume_review_usage_and_rejected_cache(self):
        ed = module.knowledge_editorial
        wiki = SimpleNamespace(WRITE='test-write', REVIEW='test-review')
        observed, requests, events = [], [], []
        config = dict(vlm=dict(provider='openai-codex', model='old', reasoning_effort='low',
                               providers={'openai-codex': {'reasoning_effort': 'low'}}))
        class Responses:
            def create(self, **kwargs):
                observed.append(kwargs)
                return iter([{'type': 'response.completed', 'response': {
                    'status': 'completed', 'model': kwargs['model'],
                    'reasoning': {'effort': 'max'}, 'private': 'PRIVATE',
                    'usage': {'input_tokens': 10, 'output_tokens': 20, 'total_tokens': 30,
                              'input_tokens_details': {'cached_tokens': 4},
                              'output_tokens_details': {'reasoning_tokens': 8}}}}])
        class FakeVLM:
            def __init__(self, **settings):
                self.settings = settings
            def get_completion(self, messages):
                system = messages[0]['content']
                requests.append((system, json.loads(messages[1]['content'])))
                list(Responses().create(stream=True, store=False, model=self.settings['model'],
                                         reasoning={'effort': self.settings['reasoning_effort']}))
                if system == wiki.WRITE:
                    return '<article>PRIVATE</article>'
                return '{"ok":true}'
        def generate(job, sources, prepared, split, complete, progress, chunk_bytes):
            for prompt in (ed.EXTRACT_V3, ed.GROUPING, ed.DECIDE, wiki.WRITE, wiki.REVIEW):
                raw = prompt == wiki.WRITE
                item = complete(dict(archive='PRIVATE'), 'reduce', 0, 1, system=prompt,
                                numbered=[[1, 'numbered']] if prompt == ed.EXTRACT_V3 else None,
                                raw_html=raw, validate=(lambda x: {'html': x}) if raw else (lambda x:x))
                if raw:
                    self.assertEqual(item, {'html': '<article>PRIVATE</article>'})
            return {'reviewed': True}
        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
                    'knowledge_wiki': wiki,
                    'openai.resources.responses': SimpleNamespace(Responses=Responses),
                    'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}), \
                patch.object(ed, 'EXTRACT_V3', 'test-extract', create=True), \
                patch.object(ed, 'DECIDE', 'test-decide', create=True), \
                patch.object(ed, 'generate', generate), patch.object(module.time, 'sleep'):
            def run(retry=None):
                return module.summarize('', config, cache_dir=Path(folder), batch_requests=2, batch_seconds=0,
                                        editorial={'kind':'case','pipeline':'wiki-v3','retryKey':retry},
                                        on_progress=events.append)
            self.assertEqual(run()['progress']['operation'], 'decide')
            self.assertEqual(run()['progress']['operation'], 'review')
            result = run()
            self.assertEqual(result, {'editorial': {'reviewed': True}, 'summaryMode':'model'})
            routes = ['extract', 'decide', 'decide', 'write', 'review']
            self.assertEqual([e['operation'] for e in events if e['phase'] == 'waiting_model'], routes)
            self.assertEqual([e['operation'] for e in events if e['phase'] == 'queued'], ['decide', 'review'])
            events.clear()
            self.assertEqual(run(), result)
            self.assertEqual([(e['phase'], e['operation']) for e in events],
                             [('processing', op) for op in routes])
            self.assertEqual(len(observed), 5)
            self.assertEqual(requests[0][0], ed.EXTRACT_V3)
            self.assertEqual(requests[0][1]['archive'], [[1, 'numbered']])
            self.assertEqual([r['model'] for r in observed], [
                'gpt-6.1-sol', 'gpt-6.3-astra', 'gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-6.1-sol'])
            self.assertTrue(all(r['reasoning']['effort']=='max' and r['timeout'].read is None for r in observed))
            self.assertTrue(run('revision-2')['pending'])
            self.assertEqual(run('revision-2'), result)
            self.assertEqual(len(observed), 9)
            self.assertEqual(config['vlm']['reasoning_effort'], 'low')
            ledger = (Path(folder)/'usage.jsonl').read_text('utf8')
            self.assertNotIn('PRIVATE', ledger)
            rows = [json.loads(line) for line in ledger.splitlines()]
            self.assertEqual([r['stage'] for r in rows], ['extract'] + ['group','decide','write','review']*2)
            self.assertEqual(rows[2]['returnedModel'], 'gpt-6.3-astra')
            self.assertEqual(rows[2]['returnedEffort'], 'max')
            self.assertEqual(rows[2]['inputTokens'], 10)
            self.assertEqual(rows[2]['cachedInputTokens'], 4)
            self.assertEqual(rows[2]['outputTokens'], 20)
            self.assertEqual(rows[2]['reasoningTokens'], 8)
            self.assertEqual(rows[2]['totalTokens'], 30)

    def test_directory_failures_report_only_safe_reasons_and_never_cache_partial_groups(self):
        answers = iter([{'groups': []}, {'groups': [dict(title='PRIVATE')]},
                        {'groups': [], 'archive': [1, 2, 2]}, {'groups': [], 'archive': [1, 2]}])
        class Client:
            def get_completion(self, messages):
                return json.dumps(next(answers))
        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
                'openai.resources.responses': SimpleNamespace(Responses=SimpleNamespace(create=None)),
                'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=lambda **k: Client())}):
            def run():
                return module.summarize('', dict(vlm=dict(provider='openai-codex')), cache_dir=Path(folder),
                    editorial=dict(kind='directory', pipeline='wiki-v3', articles=[dict(n=1), dict(n=2)]))
            for _ in range(3):
                with self.assertRaises(module.SummaryFailure):
                    run()
                self.assertFalse(list(Path(folder).glob('*.json')))
            self.assertEqual(run()['editorial'], run()['editorial'])
            raw = (Path(folder)/'usage.jsonl').read_text('utf-8')
            self.assertNotIn('PRIVATE', raw)
            rows = [json.loads(row) for row in raw.splitlines()]
            self.assertEqual([x['validation'] for x in rows],
                             ['missing_members', 'missing_path', 'duplicate_member', 'accepted'])
            self.assertEqual([x['status'] for x in rows], ['SUMMARY_FIELDS_INVALID']*3 + ['completed'])

    def test_wiki_fails_closed_if_adapter_downgrades_effort(self):
        class Responses:
            def create(self, **kwargs):
                raise AssertionError('must not make a request')
        counters = dict(model='gpt-6.3-astra', effort='max')
        with patch.dict('sys.modules', {'openai.resources.responses': SimpleNamespace(Responses=Responses)}), \
                module.checked_codex_responses(counters), self.assertRaises(module.SummaryFailure) as failure:
            Responses().create(stream=True, store=False, model='gpt-6.3-astra', reasoning={'effort':'low'})
        self.assertEqual(failure.exception.code, 'SUMMARY_CONFIGURATION')

    def test_explain_requires_a_same_paragraph_source_and_an_independent_recheck(self):
        ed = module.knowledge_editorial
        calls = []
        job = dict(kind='article', concept='并发限制',
                   facts=[dict(number=1, passages=['每批可同时做 12 件，余下的排队。','下一批有 2 件。'])],
                   support=[dict(numbers=[1], standalone=True)])
        items = [dict(label='尚有空位', detail='未达到并发数上限', effect='直接开始处理'),
                 dict(label='全部占用', detail='正在处理 12 件', effect='等空位再开始')]

        def model(payload, *args, system, validate):
            calls.append(system)
            if system == ed.REVIEW:
                self.assertEqual(set(payload['originals']), {'1.1', '1.2'})
                checked = payload['draft']['paragraphs'][1]['interactive']
                self.assertEqual(checked['items'], items)
                return validate({'approved': True})
            if 'revision' in payload:
                self.assertIn('第2段', payload['revision'])
                show = items
            else:
                show = [items[0],dict(items[1], detail='正在处理 2 件')]
            return validate(dict(paragraphs=[
                dict(text='并发数限制同时处理的任务数。', evidence=[1,1], passageNumbers=[1,2]),
                dict(text='同一批任务有两种情况。', evidence=[1], passageNumbers=[1],
                     interactive=dict(kind='explain', version=1, mode='compare', title='新任务何时开始', items=show))
            ]))

        result = ed.generate(job, [], {}, None, model, lambda *a: None, 8192)
        self.assertEqual(calls,[ed.COMPOSE, ed.COMPOSE, ed.REVIEW])
        self.assertEqual(result['paragraphs'][1]['interactive']['items'], items)

    def test_steps_and_budget_are_declarative_and_have_complementary_labels(self):
        ed = module.knowledge_editorial
        budget = dict(kind='budget', version=1, title='分配剩余空间', partLabel='缓存', restLabel='可用空间')
        row = dict(text='临时占用从可用空间中扣除。', evidence=[1], expression='20 - 5', unit='GB')
        valid = ed.parse_article({'paragraphs':[dict(text='定义',evidence=[1]), dict(row,interactive=budget)]}, {1})
        self.assertEqual(valid['paragraphs'][1]['interactive'], budget)
        self.assertIsNone(ed.illustration_issue(budget, row, ['共 20 GB，系统文件 5 GB。']))
        boundaries = dict(budget, caption='从0到15 GB')
        self.assertIsNone(ed.illustration_issue(boundaries, row, ['共 20 GB，系统文件 5 GB。']))
        self.assertTrue(ed.illustration_issue(boundaries, row, ['共 20 GB，系统文件 6 GB。']))
        self.assertTrue(ed.illustration_issue(budget, {}, []))
        for invalid in [dict(budget, total=11),dict(budget, restLabel='缓存'),dict(budget, partLabel='x'*17)]:
            self.assertTrue(ed.illustration_issue(invalid,row,[]))
        steps = dict(kind='explain',version=1,mode='steps',title='写入顺序',items=[
            dict(label='写临时文件',detail='创建副本',effect='旧文件仍可读'),
            dict(label='完成写入',detail='原子替换',effect='新版本可用')])
        self.assertIsNone(ed.illustration_issue(steps,{},[]))
        samples = ['共 20 GB，系统文件 5 GB。']
        items = [dict(label='可用', detail='扣去系统文件', effect='余下 15 GB', expression='20-5'),
                 dict(label='总量', detail='含系统文件', effect='总共 20 GB', expression='20')]
        chart = dict(steps, mode='compare', unit='GB', items=items)
        self.assertIsNone(ed.illustration_issue(chart, {}, samples))
        for formula in ['20-6', '20/0', '20**5', '15', 'sum([20])']:
            bad = dict(chart, items=[dict(items[0], expression=formula), items[1]])
            self.assertTrue(ed.illustration_issue(bad, {}, samples))
        for invalid in [dict(steps,mode='code'),dict(steps,items=steps['items'][:1]),
                        dict(steps,caption='<script>'),dict(steps,items=steps['items']*2),
                        dict(steps,items=[steps['items'][0], None]),dict(steps,onClick='code')]:
            self.assertTrue(ed.illustration_issue(invalid,{},[]))

    def test_report_voice_triggers_revision_and_cannot_be_published_on_repetition(self):
        ed = module.knowledge_editorial
        calls = []
        job = dict(kind='article', concept='并发限制', facts=[dict(number=1,passages=['正在排队'])],
                   support=[dict(numbers=[1],standalone=True)])
        def model(payload, *args, system, validate):
            calls.append(system)
            self.assertEqual(system,ed.COMPOSE)
            if len(calls)==2:
                self.assertIn('汇报',payload['revision'])
            return validate(dict(paragraphs=[dict(text='定义',evidence=[1]),
                                             dict(text='助手报告已完成，缺少独立核验。',evidence=[1])]))
        result=ed.generate(job, [], {}, None, model, lambda *a:None, 8192)
        self.assertEqual(len(calls),2)
        self.assertEqual(result,{'defer':True})

    def test_sibling_methods_share_topic_without_sharing_evidence_or_synonyms(self):
        ed = module.knowledge_editorial
        calls = []
        lines = '甲\n乙\n丙\n丁\n戊'

        def complete(payload, *args, system, validate, **kwargs):
            calls.append(system)
            if system == ed.EXTRACT:
                return validate({'cases': [
                    dict(purpose='case', standalone=True, title=x, text='内容'+x,
                         aliases=['别名'+x], domain='领域', section='相关' if i < 5 else '其他',
                         concept='技巧'+x, evidence=[i])
                    for i, x in enumerate(lines.splitlines(), 1)]})
            self.assertEqual([c['title'] for c in payload['candidates']], ['甲','乙','丙','丁'])
            return validate({'groups': [
                {'action':'combine', 'members':[2,1], 'concept':'方法选择'},
                {'action':'illustration', 'members':[3]},
                {'action':'keep', 'members':[4]}]})

        rows = ed.generate({'kind':'case'}, [{'markdown':lines,'title':'主题'}],
                           {'segments':[{'content':lines}]},lambda s:[s],complete,lambda *args:None,64000)['cases']
        self.assertEqual(calls, [ed.EXTRACT, ed.GROUPING])
        self.assertEqual([c['concept'] for c in rows], ['方法选择','方法选择','技巧丙','技巧丁','技巧戊'])
        self.assertEqual([c['aliases'] for c in rows[:2]], [[],[]])
        self.assertEqual([c['ranges'] for c in rows], [[[2*i,2*i+1]] for i in range(5)])
        self.assertEqual([c['text'] for c in rows], ['内容'+s for s in lines.splitlines()])
        self.assertEqual((rows[2]['purpose'],rows[2]['standalone']),('illustration',False))
        self.assertEqual(rows[3]['aliases'], ['别名丁'])
        self.assertTrue(rows[4]['standalone'])

    def test_grouping_never_changes_unmentioned_members_or_crosses_branches(self):
        ed = module.knowledge_editorial
        item = dict(domain='一', section='一', concept='概念', purpose='case', standalone=True)
        cases = [item, dict(item), dict(item, section='二', concept='其他'),
                 dict(item, concept='例子', purpose='illustration', standalone=False)]
        self.assertEqual(ed.group_candidates(cases, lambda *a, **kw: self.fail('unexpected review')), cases)
        candidates = [{'concept':c} for c in ('甲','乙','丙')]
        merged = dict(action='combine', members=[1,2], concept='对照')
        keep = dict(action='keep', members=[3])
        for groups in ([merged], [merged, dict(keep, members=[1])], [merged,dict(keep,members=[4])],
                       [dict(merged, members=[True,2]),keep], [dict(merged,concept='丙'),keep],
                       [dict(merged, concept='<script>'),keep], [dict(merged,action='publish'),keep],
                       [dict(merged, members=[1]),keep], [dict(merged,action='keep'),keep]):
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                ed.grouping_plan({'groups':groups},candidates)

    def test_grouping_can_resume_from_validated_extraction_with_a_single_call_budget(self):
        calls = []

        class FakeVLM:
            def __init__(self, **kwargs): pass
            def close(self): pass
            def get_completion(self, **kwargs):
                request = json.loads(kwargs['messages'][-1]['content'])
                calls.append(request)
                if 'candidates' in request:
                    self_payload = dict(action='combine', members=[1, 2], concept='分段方法')
                    return json.dumps(dict(groups=[self_payload]))
                return json.dumps(dict(cases=[
                    dict(purpose='case',standalone=True,domain='数字信号',section='采样',
                         title=s,concept=s,text='方法'+s, evidence=[n])
                    for n,s in enumerate(['定长','变长'],1)]))

        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
                'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}):
            def run():
                return module.summarize('', {'vlm':{'provider':'openai-codex'}}, cache_dir=Path(folder),
                    batch_requests=1, sources=[dict(id='abc',title='采样',kind='conversation',
                                                   markdown='🙂 证据一\n证据二')], editorial={'kind':'case'})
            self.assertTrue(run()['pending'])
            output = run()
            self.assertEqual(output,run())
            self.assertEqual(len(calls),2)
            self.assertNotIn('证据一',str(calls[1]))
            self.assertEqual([(c['concept'],c['ranges']) for c in output['editorial']['cases']],
                             [('分段方法',[[0,6]]),('分段方法',[[7,10]])])

    def test_review_sees_batch_titles_but_not_uncited_passages_and_can_park_thin_article(self):
        ed = module.knowledge_editorial
        calls = []
        job = dict(kind='article', concept='通用方法',
                   facts=[dict(number=1,title='一种情况',passages=['甲']),
                          dict(number=2,title='另一种情况',passages=['未引用内容'])],
                   support=[dict(standalone=True,numbers=[1,2])])

        def complete(payload,*args,system,validate):
            calls.append(system)
            if system == ed.REVIEW:
                self.assertEqual(payload['titles'],['一种情况','另一种情况'])
                self.assertNotIn('未引用内容', str(payload))
                return validate(dict(approved=False, defer=True, issue='仅保留为例证'))
            return validate({'paragraphs':[dict(text='定义',evidence=[1]),dict(text='例子',evidence=[1])]})

        self.assertEqual(ed.generate(job, [], {}, None, complete, lambda *a:None, 64000), {'defer':True})
        self.assertEqual(calls, [ed.COMPOSE,ed.REVIEW])

    def test_turn_boundaries_preserve_utf16_and_final_correction(self):
        ed = module.knowledge_editorial
        head = '## assistant · t1\n🙂 已完成\n'
        tail = '## user · t2\n不对，仍是旧版\n'
        parts = ed.conversation_chunks(head + tail, lambda value: [value], len(tail.encode()))
        self.assertEqual(parts, [head, tail])
        self.assertEqual(ed.turns_for(parts[1], ('assistant', 't1'))[0], [[1, 'user', 't2']])
        _, spans = ed.numbered_source(tail, len(head.encode('utf-16-le')) // 2)
        self.assertEqual(spans[-1][-1], len(head + tail))

    def test_figure_anchor_remains_bound_in_composition_and_review(self):
        ed = module.knowledge_editorial
        photo = dict(subject='01234', caption='细节')
        job = dict(kind='article', concept='亮度', support=[dict(standalone=True,numbers=[1])],
                   facts=[dict(number=1, passages=['亮度','观察两侧'], text='先看边缘',
                               passageContext=[{}, dict(figure=photo)])])
        calls = []
        def complete(payload, *args, system, validate):
            calls.append(system)
            if system == ed.REVIEW:
                self.assertEqual(payload['originals']['1.2']['context']['figure'], photo)
                return validate({'approved':True})
            self.assertEqual(payload['figures'], [dict(evidence=1, passageNumber=2, **photo)])
            if len(calls) == 1:
                return validate({'paragraphs':[dict(text=t, evidence=[1], passageNumbers=[1])
                                               for t in ['亮度','比较边缘两侧']]})
            self.assertIn('1.2 细节', payload['revision'])
            return validate({'paragraphs':[dict(text=t, evidence=[1], passageNumbers=[n])
                                           for n,t in enumerate(['亮度','比较边缘两侧'],1)]})
        self.assertEqual(len(ed.generate(job, [], {}, None, complete, lambda *args:None, 2048)['paragraphs']), 2)
        self.assertEqual(calls, [ed.COMPOSE, ed.COMPOSE, ed.REVIEW])

    def test_review_sees_original_claims_and_is_repeated_after_revision(self):
        ed = module.knowledge_editorial
        calls = []
        job = {'kind': 'article', 'concept': '分辨率',
               'facts': [dict(number=1, passages=['有效采样'], text='临时归纳',
                              passageContext=[{'role': 'assistant', 'later': ['采样有误']}])],
               'support': [{'standalone': True, 'numbers': [1]}]}

        def complete(payload, *args, system, validate):
            calls.append(system)
            if system == ed.REVIEW:
                self.assertNotIn('临时归纳', str(payload))
                self.assertIn('采样有误', str(payload))
                return validate({'approved': False, 'issue': '先前数值已被纠正'})
            if len(calls) > 1:
                self.assertIn('revision', payload)
            return validate({'paragraphs': [dict(text=t, evidence=[1]) for t in ('定义', '解释')]})

        self.assertEqual(ed.generate(job, [], {}, None, complete, lambda *args: None, 2048), {'defer': True})
        self.assertEqual(calls, [ed.COMPOSE, ed.REVIEW, ed.COMPOSE, ed.REVIEW])

    def test_revision_never_guesses_a_passage_or_publishes_unchecked_data(self):
        ed = module.knowledge_editorial
        calls = []
        job = {'kind': 'article', 'concept': '水流量',
               'facts': [dict(number=1, passages=['甲 10', '乙 20'])],
               'support': [{'standalone': True, 'numbers': [1]}]}
        block = {'version': 1, 'kind': 'table', 'columns': ['位置', '流量'],
                 'rows': [['甲', '10'], ['乙', '20']]}

        def complete(payload, *args, system, validate):
            calls.append(system)
            if system == ed.REVIEW:
                self.assertEqual(set(payload['originals']), {'1.1', '1.2'})
                return validate({'approved': True})
            return validate({'paragraphs': [
                dict(text='水流量', evidence=[1], passageNumbers=[1 if 'revision' in payload else 3]),
                dict(text='比较', evidence=[1, 1], passageNumbers=[1, 2], interactive=block)]})

        result = ed.generate(job, [], {}, None, complete, lambda *args: None, 2048)
        self.assertEqual(calls, [ed.COMPOSE, ed.COMPOSE, ed.REVIEW])
        self.assertEqual(result['paragraphs'][1]['interactive'], block)

    def test_editorial_purpose_keeps_examples_separate_and_skips_process_noise(self):
        ed = module.knowledge_editorial
        item = dict(domain='摄影', section='光线', concept='光向', title='投影', text='同一光源',
                    evidence=[1], standalone=True)
        raw = {'cases': [dict(item, purpose='case'), dict(item, purpose='illustration'),
                         {'purpose': 'discard'}, item]}
        result = ed.parse_cases(raw, '示例', 0, [], [[0, 2]])['cases']
        self.assertEqual([c.get('purpose') for c in result], ['case', 'illustration', None])
        self.assertEqual([c['standalone'] for c in result], [True, False, True])
        self.assertTrue(all(c['ranges'] == [[0, 2]] for c in result))
        with self.assertRaisesRegex(ValueError, 'invalid case purpose'):
            ed.parse_cases({'cases': [dict(item, purpose='other')]}, '示例', 0, [], [[0, 2]])

    def test_editorial_passages_are_paired_validated_and_legacy_optional(self):
        ed = module.knowledge_editorial
        intro = dict(text='定义', evidence=[3])
        row = dict(text='对照', heading='投影位置', evidence=[7, 3, 7],
                   passageNumbers=[2, 1, 2], imageEvidence=7)
        def validate(p):
            return ed.parse_article({'paragraphs': [intro, p], 'supplements': [
                dict(text='核算', evidence=[7], passageNumbers=[1])
            ]}, {3, 7}, {3: {1}, 7: {1, 2}})
        result = validate(row)
        self.assertEqual(result['paragraphs'][0]['passageNumbers'], [1])
        self.assertEqual(result['paragraphs'][1], dict(row, evidence=[7, 3], passageNumbers=[2, 1]))
        self.assertEqual(result['supplements'][0]['passageNumbers'], [1])
        self.assertNotIn('passageNumbers', validate(dict(text='兼容', evidence=[7]))['paragraphs'][1])
        self.assertEqual(validate(dict(row, passageNumbers=[1, 1, 2]))['paragraphs'][1]['passageNumbers'],
                         [1, 1, 2])
        for bad in (None, [], [1, 1], [True, 1, 1], [1, 0, 1], [1, 2, 1], [1, 1, 3]):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'unsupported evidence'):
                validate(dict(row, passageNumbers=bad))

    def test_reduction_cannot_reintroduce_an_unselected_passage_from_the_same_fact(self):
        ed = module.knowledge_editorial
        facts = [dict(number=n, passages=['x' * 600, 'y' * 600]) for n in (1, 2)]
        def complete(payload, *args, **kwargs):
            if 'facts' in payload:
                self.assertEqual(len(payload['facts']), 1)
                n = payload['facts'][0]['number']
                return kwargs['validate']({'paragraphs': [
                    dict(text='定义', evidence=[n], passageNumbers=[2]),
                    dict(text='机制', evidence=[n], passageNumbers=[2])]})
            raw = {'paragraphs': [dict(text='定义', evidence=[1], passageNumbers=[1]),
                                  dict(text='例子', evidence=[2], passageNumbers=[2])]}
            with self.assertRaisesRegex(ValueError, 'unsupported evidence'):
                kwargs['validate'](raw)
            raw['paragraphs'][0]['passageNumbers'] = [2]
            return kwargs['validate'](raw)
        result = ed.generate(dict(kind='article', concept='光向', facts=facts),
                             [], {}, None, complete, lambda *args: None, 1600)
        self.assertEqual(result['paragraphs'][0]['passageNumbers'], [2])

    def test_numbered_evidence_is_local_and_only_the_unverified_case_is_retried(self):
        ed = module.knowledge_editorial
        chunk = '🙂 重要依据\n\n重复\n重复'
        calls = []
        def model(payload, *args, **options):
            calls.append(payload)
            if len(calls) == 1:
                return options['validate']({'cases':[
                    dict(domain='摄影', section='构图', concept='光线', title='逆光', text='甲', evidence=[1]),
                    dict(domain='摄影', section='取景', concept='裁剪', title='画幅', text='乙', quotes=['重复'])]})
            self.assertEqual([v['title'] for v in payload['unverified']], ['画幅'])
            return options['validate']({'evidence': [[3]]})
        response = ed.generate({'kind':'case'},[dict(title='测试',markdown=chunk)],
            {'segments':[{'content':chunk}]},lambda s:[s],model,lambda *args:None,64000)
        self.assertEqual(len(calls),2)
        self.assertEqual([case['ranges'] for case in response['cases']], [[[0,7]],[[12,14]]])
        self.assertNotIn('重要依据',json.dumps(response, ensure_ascii=False))
        with self.assertRaises(ValueError):
            ed.evidence_ranges([0], [[5,9]])
        with self.assertRaises(ValueError):
            ed.evidence_ranges([True], [[5,9]])

    def test_declined_draft_does_not_block_cached_verified_or_repaired_cases(self):
        calls = []
        class FakeVLM:
            def __init__(self, **kwargs): pass
            def get_completion(self, **kwargs):
                request = json.loads(kwargs['messages'][-1]['content'])
                calls.append(request)
                if 'unverified' in request:
                    return json.dumps({'evidence': [[], [2]]})
                case = dict(domain='摄影', section='取景', concept='构图')
                return json.dumps({'cases': [
                    dict(case, title='原有', text='甲', evidence=[1]),
                    dict(case, title='臆测', text='没有证据的推断'),
                    dict(case, title='补证', text='乙', quotes=['无法定位'])]})
            def close(self): pass
        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
                'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}):
            def run():
                return module.summarize('', {'vlm':{'provider':'openai-codex'}}, cache_dir=Path(folder),
                    batch_requests=1, sources=[dict(id='abc',title='取景',kind='conversation',
                                                   markdown='🙂 甲\n乙')], editorial={'kind':'case'})
            self.assertTrue(run()['pending'])
            result = run()['editorial']
            self.assertEqual(result, run()['editorial'])
            self.assertEqual(len(calls), 2)
            self.assertEqual([c['title'] for c in calls[1]['unverified']], ['臆测', '补证'])
            self.assertEqual([(c['title'], c['ranges']) for c in result['cases']],
                             [('原有', [[0, 4]]), ('补证', [[5, 6]])])
            self.assertIn('1 条候选结论缺少原文依据', result['reason'])
            self.assertNotIn('没有证据的推断', json.dumps(result, ensure_ascii=False))

    def test_only_explicit_empty_repair_row_can_decline_case(self):
        ed = module.knowledge_editorial
        def run(evidence):
            def model(payload, *args, **options):
                if 'unverified' in payload:
                    return options['validate']({'evidence': evidence})
                return options['validate']({'cases': [
                    dict(domain='摄影', section='取景', concept='构图', title='取景', text='无依据')]})
            return ed.generate({'kind':'case'}, [dict(title='照片', markdown='甲')],
                {'segments':[{'content':'甲'}]}, lambda s:[s], model, lambda *args:None, 64000)
        self.assertEqual(run([[]]), {'cases':[], 'reason':'1 条候选结论缺少原文依据，未收录。'})
        for bad in (None, [], [[], []], [None], [''], [{}], [[False]], [[0]], [[1, 2]], [[-1]]):
            with self.subTest(evidence=bad), self.assertRaisesRegex(ValueError, 'missing case citations'):
                run(bad)

    def test_invalid_case_quotes_are_distinguished_from_invalid_json_without_exposing_content(self):
        class FakeVLM:
            def __init__(self, **kwargs): pass
            def get_completion(self, **kwargs):
                return json.dumps({'cases': [dict(domain='摄影',section='构图',concept='取景',title='拍摄角度',
                    text='简要说明', quotes=['未在原文出现的私人信息'])]})
            def close(self): pass
        with patch.dict('sys.modules', {'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}):
            with self.assertRaises(module.SummaryFailure) as err:
                module.summarize('', {'vlm':{'provider':'openai-codex'}},
                    sources=[dict(id='abc',title='拍摄',kind='conversation',markdown='拍摄角度')],
                    editorial={'kind':'case'})
        self.assertEqual(err.exception.code, 'SUMMARY_CITATION_INVALID')
        self.assertEqual(err.exception.diagnostic, {'phase':'parse'})

    def test_mixed_subjects_only_cache_validated_utf16_anchors(self):
        raw = '🙂 拍摄角度\n🚄 轨道约束'
        calls = []
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, **kwargs):
                calls.append(kwargs)
                return json.dumps({'cases': [
                    dict(domain=d, section=d, concept=d, title=d, quotes=[q], text='简要说明')
                    for d,q in [('摄影','拍摄角度'),('铁路','轨道约束')]
                ]})
            def close(self): pass
        with tempfile.TemporaryDirectory() as folder, patch.dict('sys.modules', {
                'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}):
            def run(vocabulary=None):
                return module.summarize('', {'vlm':{'provider':'openai-codex'}}, cache_dir=Path(folder),
                    sources=[dict(id='abc',title='两件事',kind='conversation',markdown=raw)],
                    editorial={'kind':'case','vocabulary':vocabulary or []})['editorial']['cases']
            cases = run()
            self.assertEqual(cases, run())
            self.assertEqual(cases, run([['地理信息', '轨迹处理', '轨迹重建']]))
            self.assertEqual(len(calls),1)
            self.assertEqual([c['ranges'] for c in cases], [[[3,7]], [[11,15]]])
            self.assertNotIn('轨道约束', next(Path(folder).glob('*.json')).read_text('utf-8'))

    def test_article_needs_independent_support_in_main_text_before_caching(self):
        ed = module.knowledge_editorial
        support = [dict(numbers=[1,2], standalone=False), dict(numbers=[3], standalone=False)]
        raw = {'paragraphs':[dict(text='定义',evidence=[1]),dict(text='解释',evidence=[2])],
               'supplements':[dict(text='附录',evidence=[3])]}
        def validate():
            return ed.validate_article(raw, {1,2,3}, support)
        self.assertEqual(validate(), {'defer':True})
        support[0]['standalone'] = True
        self.assertIn('paragraphs', validate())
        support[0]['standalone'] = False
        raw['paragraphs'][1]['evidence'] = [2,3]
        self.assertIn('paragraphs', validate())
        self.assertEqual(ed.validate_article({'defer':True}, {1}, support), {'defer':True})
        with self.assertRaises(ValueError):
            ed.validate_article({'defer':True}, {1}, None)

    def test_invalid_or_ambiguous_support_is_rejected(self):
        ed = module.knowledge_editorial
        for phrase in ('重复','不存在',''):
            with self.assertRaises(ValueError):
                ed.locate('重复重复',phrase,0)
        self.assertEqual(ed.locate('第二段','段',11), [13,14])
        intro = {'text':'标题所属概念的定义','evidence':[1]}
        for bad in [{'text':'解释','evidence':[2]},dict(intro),
                    {'text':'解释','heading':'为什么会这样？','evidence':[1]},
                    {'text':'![图片](file:///example)','evidence':[1]}]:
            with self.assertRaises(ValueError):
                ed.parse_article({'paragraphs':[intro,bad]}, {1})
        self.assertEqual(ed.parse_article({'paragraphs':[intro,{'text':'自然推导','evidence':[1,1]}]}, {1})
                         ['paragraphs'][1]['evidence'], [1])

    def test_attested_map_projection_never_initializes_model_and_explicit_synthesis_gets_no_coordinates(self):
        xml = '<gpx><trk><name>合成路线</name><trkseg>' + '<trkpt lat="12.345678" lon="98.765432"/>' * 1000 + '</trkseg></trk></gpx>'
        markdown = render_geospatial_projection(extract_geospatial(io.BytesIO(xml.encode()), 'gpx'))
        projection = {'kind': 'geospatial', 'version': 1, 'contentHash': hashlib.sha256(markdown.encode()).hexdigest()}
        sources = [{'id': 'map-source', 'kind': 'document', 'title': '合成.gpx', 'format': 'gpx', 'markdown': markdown, 'projection': projection}]
        with patch.dict('sys.modules', {'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=lambda **_: self.fail('unexpected model call'))}):
            result = module.summarize('legacy', {}, sources=sources)
        self.assertEqual(result['summaryMode'], 'structured_overview')
        calls = []
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, **arguments):
                calls.append(arguments)
                return '{"abstract":"摘要","overview":"保留范围与来源"}'
            def close(self): pass
        with patch.dict('sys.modules', {'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=FakeVLM)}):
            module.summarize('legacy', {'vlm': {'provider': 'openai-codex'}}, sources=sources, force_synthesis=True)
        self.assertIn('合成路线', str(calls))
        self.assertNotIn('12.345678', str(calls))

    def test_one_completion_receives_the_entire_archive_without_tools(self):
        archive = "完整原始记录🙂\n" * 100 + "LAST_SENTINEL"
        calls = []

        class FakeVLM:
            def __init__(self, **configuration):
                self.configuration = configuration

            def get_completion(self, **arguments):
                calls.append(arguments)
                return json.dumps({"abstract": "简短摘要", "overview": "# 详细摘要\n末尾也包含在输入中"})

            def close(self):
                pass

        with patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=FakeVLM)}):
            result = module.summarize(archive, {"vlm": {"provider": "openai-codex", "model": "approved-model"}})
        self.assertEqual(len(calls), 1)
        self.assertNotIn("tools", calls[0])
        self.assertEqual(json.loads(calls[0]["messages"][1]["content"])["archive"], archive)
        self.assertEqual(result["abstract"], "简短摘要")

    def test_long_archive_is_losslessly_mapped_then_organized_and_resumes_from_cache(self):
        archive = ''.join(f"资料与决定🙂 {index}\n" for index in range(8000)) + "TAIL_SENTINEL"
        calls = []
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, **arguments):
                payload = json.loads(arguments["messages"][1]["content"])
                calls.append(payload)
                return json.dumps({"title": "长期知识", "topic": "软件与系统", "tags": ["决定"], "abstract": "摘要", "overview": "## 已确认决定\n保留来源与结论。"})
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.time, "sleep"):
            config = {"vlm": {"provider": "openai-codex", "model": "approved-model"}}
            result = module.summarize(archive, config, cache_dir=Path(directory))
            self.assertEqual("".join(call["archive"] for call in calls if "archive" in call), archive)
            self.assertTrue(all(len(call["archive"].encode("utf-8")) <= module.CHUNK_BYTES for call in calls if "archive" in call))
            self.assertIn("sections", calls[-1])
            self.assertEqual(result["topic"], "软件与系统")
            count = len(calls)
            module.summarize(archive, config, cache_dir=Path(directory))
            self.assertEqual(len(calls), count)

    def test_failed_batch_resume_does_not_repeat_completed_cloud_calls(self):
        archive = "A" * module.CHUNK_BYTES + "B" * module.CHUNK_BYTES + "C" * 5
        calls = []
        fail = True
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, **arguments):
                payload = json.loads(arguments["messages"][1]["content"])
                calls.append(payload)
                if fail and payload.get("archive", "").startswith("B"):
                    raise RuntimeError("temporary provider failure")
                return '{"abstract":"saved","overview":"completed partial result"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.time, "sleep"):
            config = {"vlm": {"provider": "openai-codex"}}
            with self.assertRaises(RuntimeError): module.summarize(archive, config, cache_dir=Path(directory))
            fail = False
            module.summarize(archive, config, cache_dir=Path(directory))
            self.assertEqual(sum(call.get("archive", "").startswith("A") for call in calls), 1)
            self.assertEqual(sum(call.get("archive", "").startswith("B") for call in calls), 2)

    def test_source_reference_survives_a_split_in_the_middle_of_one_source(self):
        source_a, source_b = "kb_" + "a" * 64, "kb_" + "b" * 64
        content = f"# 来源 {source_a}：方案记录\n" + "资料" * 1000 + f"\n# 来源 {source_b}：测试记录\n" + "结果" * 1000
        chunks = module.split_content(content, 500)
        contexts = module.source_contexts(content, chunks)
        self.assertEqual(contexts[1][0]["id"], source_a)
        self.assertEqual(contexts[-1][0]["url"], "/knowledge?entry=" + source_b)
        self.assertEqual("".join(chunks), content)

    def test_deleted_entry_cannot_be_recreated_by_a_late_completion(self):
        with tempfile.TemporaryDirectory() as directory:
            tombstone = Path(directory) / "deleted"
            cache = Path(directory) / "entry"
            class FakeVLM:
                def __init__(self, **configuration): pass
                def get_completion(self, **arguments):
                    tombstone.write_text("")
                    return '{"abstract":"late","overview":"late completion"}'
                def close(self): pass
            with patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=FakeVLM)}):
                with self.assertRaisesRegex(module.SummaryFailure, "CANCELLED"):
                    module.summarize("synthetic", {"vlm": {"provider": "openai-codex"}}, cache_dir=cache, tombstone=tombstone)
                self.assertFalse(cache.exists())

    def test_unapproved_endpoint_or_api_key_cannot_receive_the_archive(self):
        with patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=lambda **_: self.fail("unexpected model call"))}):
            for provider in [
                {"provider": "openai"},
                {"provider": "openai-codex", "api_base": "https://example.com"},
                {"provider": "openai-codex", "api_key": "not-subscription-auth"},
            ]:
                with self.assertRaises(ValueError):
                    module.summarize("private archive", {"vlm": provider})

    def test_complete_json_wrappers_are_accepted_but_partial_or_ambiguous_results_are_not(self):
        valid = '{"abstract":"summary","overview":"note"}'
        self.assertEqual(module.parse_summary("```json\n" + valid + "\n```")["overview"], "note")
        self.assertEqual(module.parse_summary("结果：\n" + valid)["overview"], "note")
        for invalid in [valid[:-1], valid + valid, '{"broken":' + valid, '[' + valid + ']', '{"overview":"bad\nJSON","abstract":"a"}']:
            with self.subTest(invalid=invalid), self.assertRaises(module.SummaryFailure) as raised:
                module.parse_summary(invalid)
            self.assertEqual(raised.exception.code, "SUMMARY_FORMAT_INVALID")
        with self.assertRaises(module.SummaryFailure) as raised: module.parse_summary("  ")
        self.assertEqual(raised.exception.code, "SUMMARY_EMPTY")

    def test_stream_failure_and_incomplete_outputs_cannot_masquerade_as_success(self):
        class Stream:
            closed = False
            def __init__(self, events): self.events = events
            def __iter__(self): return iter(self.events)
            def close(self): self.closed = True
        text = {"type": "response.output_text.delta", "delta": '{"abstract":"plausible","overview":"partial"}'}
        for terminal, code in [
            ({"type": "response.failed", "response": {"error": {"code": "usage_limit_reached", "message": "SECRET"}}}, "SUMMARY_RATE_LIMITED"),
            ({"type": "response.failed", "response": {"error": {"code": "model_not_found"}}}, "SUMMARY_MODEL_UNAVAILABLE"),
            ({"type": "response.incomplete", "response": {"incomplete_details": {"reason": "max_output_tokens"}}}, "SUMMARY_INCOMPLETE"),
            ({"type": "error", "code": "invalid_api_key", "message": "SECRET"}, "SUMMARY_AUTH_REQUIRED"),
            (None, "SUMMARY_INCOMPLETE"),
            ({"type": "response.completed"}, "SUMMARY_INCOMPLETE"),
        ]:
            stream = Stream([text] + ([terminal] if terminal else []))
            with self.subTest(code=code), self.assertRaises(module.SummaryFailure) as raised:
                list(module.checked_events(stream))
            self.assertEqual(raised.exception.code, code)
            self.assertNotIn("SECRET", str(raised.exception))
            self.assertTrue(stream.closed)
        stream = Stream([text, {"type": "response.completed", "response": {"status": "completed"}}])
        self.assertEqual(len(list(module.checked_events(stream))), 2)
        self.assertTrue(stream.closed)

    def test_sdk_guard_is_restored_and_catches_adapter_ignored_terminal_event(self):
        class Responses:
            def create(self, **kwargs):
                return iter([{"type": "response.incomplete", "response": {"incomplete_details": {"reason": "max_output_tokens"}}}])
        original = Responses.create
        with patch.dict("sys.modules", {"openai.resources.responses": SimpleNamespace(Responses=Responses)}):
            with self.assertRaises(module.SummaryFailure), module.checked_codex_responses():
                # This mirrors the installed adapter's iteration: without the
                # guard it ignores the event and returns an empty success.
                for _ in Responses().create(stream=True): pass
        self.assertIs(Responses.create, original)

    def test_structured_failures_keep_specific_causes_without_exposing_messages(self):
        class ProviderError(Exception): pass
        for kind, expected in [("authentication_error", "SUMMARY_AUTH_REQUIRED"), ("quota_exhausted", "SUMMARY_RATE_LIMITED"), ("model_not_found", "SUMMARY_MODEL_UNAVAILABLE"), ("input_too_large", "SUMMARY_INPUT_TOO_LARGE"), ("content_safety", "SUMMARY_CONTENT_BLOCKED")]:
            error = ProviderError("SECRET")
            error.kind = SimpleNamespace(value=kind)
            self.assertEqual(module.error_code(error), expected)
        outer = ProviderError("SECRET")
        outer.kind = SimpleNamespace(value="transient_network_error")
        outer.__cause__ = TimeoutError("SECRET")
        self.assertEqual(module.error_code(outer), "SUMMARY_TIMEOUT")
        outer.__cause__ = ValueError("SECRET")
        self.assertEqual(module.error_code(outer), "SUMMARY_NETWORK")
        outer.__cause__ = module.SummaryFailure("SUMMARY_INCOMPLETE", phase="stream")
        self.assertEqual(module.error_code(outer), "SUMMARY_INCOMPLETE")
        class CodexAuthError(RuntimeError): pass
        auth = CodexAuthError("SECRET")
        self.assertEqual(module.error_code(auth), "SUMMARY_AUTH_REQUIRED")
        auth.__cause__ = TimeoutError("SECRET")
        self.assertEqual(module.error_code(auth), "SUMMARY_TIMEOUT")

    def test_archive_only_is_a_strict_boolean_and_keeps_explanatory_content(self):
        base = {"abstract": "连通测试", "overview": "只有连通测试，没有可复用信息。", "topic": "新同义主题"}
        result = module.parse_summary(json.dumps({**base, "archiveOnly": True, "reason": "只需保留记录"}))
        self.assertTrue(result["archiveOnly"])
        self.assertEqual(result["topic"], "其他")
        self.assertEqual(result["reason"], "只需保留记录")
        self.assertNotIn("archiveOnly", module.parse_summary(json.dumps({**base, "archiveOnly": "true"})))

    def test_cache_storage_failure_is_reported_without_repeating_model_call(self):
        class FakeVLM:
            def __init__(self, **configuration): pass
            def get_completion(self, **arguments): return '{"abstract":"saved","overview":"completed result"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.Path, "write_text", side_effect=OSError("PRIVATE PATH")):
            with self.assertRaises(module.SummaryFailure) as raised:
                module.summarize("synthetic", {"vlm": {"provider": "openai-codex"}}, cache_dir=Path(directory))
            self.assertEqual(raised.exception.code, "SUMMARY_CACHE_UNAVAILABLE")

    def test_structured_only_sources_do_not_initialize_a_model_or_require_credentials(self):
        sources=[{"id":"data-source","title":"站点.json","kind":"document","format":"json","markdown":"[{\"lat\":1,\"lng\":2}]"}]
        with patch.dict("sys.modules", {"openviking_cli.utils.config.vlm_config": SimpleNamespace(VLMConfig=lambda **_: self.fail("unexpected model call"))}):
            result=module.summarize("legacy content remains compatible",{},sources=sources)
        self.assertEqual(result['summaryMode'],'structured_overview')
        self.assertIn('1 条记录',result['overview'])

    def test_standalone_helper_emits_local_overview_without_a_model_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            config=Path(directory)/'config.json'
            config.write_text('{}',encoding='utf-8')
            payload={'scope':'disco_'+'a'*32,'entry_id':'synthetic','content':'legacy','sources':[{'id':'data-source','title':'站点.json','kind':'document','format':'json','markdown':'[{"lat":1,"lng":2}]'}]}
            response=subprocess.run([sys.executable,str(Path(__file__).with_name('knowledge-summarize.py')),'--config',str(config)],input=json.dumps(payload).encode('utf-8'),capture_output=True,timeout=20)
            self.assertEqual(response.returncode,0,response.stdout.decode('utf-8'))
            self.assertEqual(json.loads(response.stdout)['summaryMode'],'structured_overview')
            self.assertFalse((Path(directory)/'summary-work').exists())

    def test_explicit_synthesis_and_mixed_sources_use_prepared_input_without_losing_narrative(self):
        sources=[{"id":"data-source","title":"数据.csv","kind":"document","format":"csv","markdown":"lat,lng\n1,2\n3,4\n"}]
        calls=[]
        class FakeVLM:
            def __init__(self,**configuration): pass
            def get_completion(self,**arguments):
                calls.append(json.loads(arguments['messages'][1]['content']))
                return '{"abstract":"结果","overview":"保留范围与来源","summaryMode":"structured_overview"}'
            def close(self): pass
        with patch.dict("sys.modules",{"openviking_cli.utils.config.vlm_config":SimpleNamespace(VLMConfig=FakeVLM)}):
            result=module.summarize('legacy',{'vlm':{'provider':'openai-codex'}},sources=sources,force_synthesis=True)
            self.assertEqual(result['summaryMode'],'model')
            self.assertIn('2 条数据记录',calls[-1]['archive'])
            self.assertNotIn('1,2\n3,4',calls[-1]['archive'])
            text='完整叙述，包含结尾 LAST_SENTINEL'
            module.summarize('legacy',{'vlm':{'provider':'openai-codex'}},sources=sources+[{"id":"narrative-source","title":"决定","kind":"conversation","markdown":text}])
            archives='\n'.join(call.get('archive','') for call in calls)
            self.assertIn(text,archives)
            self.assertIn('/knowledge?entry=data-source',archives)
            self.assertIn('/knowledge?entry=narrative-source',archives)

    def test_bounded_batches_yield_normally_and_resume_completed_maps_then_reduce(self):
        archive='A'*module.CHUNK_BYTES+'B'*module.CHUNK_BYTES+'C'*30
        calls=[];events=[]
        class FakeVLM:
            def __init__(self,**configuration): pass
            def get_completion(self,**arguments):
                calls.append(json.loads(arguments['messages'][1]['content']))
                return '{"abstract":"saved","overview":"complete piece"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict('sys.modules',{'openviking_cli.utils.config.vlm_config':SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.time,'sleep'):
            config={'vlm':{'provider':'openai-codex','model':'approved-model'}}
            result=module.summarize(archive,config,cache_dir=Path(directory),batch_requests=2,on_progress=events.append)
            self.assertEqual(result,{'pending':True,'progress':{'phase':'queued','stage':'map','completed':2,'total':3}})
            self.assertEqual(len(calls),2)
            self.assertEqual(sum(event['phase']=='waiting_model' for event in events),2)
            self.assertTrue(all('requestStartedAt' in event for event in events if event['phase']=='waiting_model'))
            events.clear()
            result=module.summarize(archive,config,cache_dir=Path(directory),batch_requests=2,on_progress=events.append)
            self.assertEqual(result['summaryMode'],'model')
            self.assertEqual(len(calls),4)
            self.assertIn({'phase':'processing','stage':'map','completed':2,'total':3},events)
            self.assertEqual(events[-1],{'phase':'processing','stage':'reduce','completed':1,'total':1,'stageLevel':1})
            self.assertEqual(''.join(call.get('archive','') for call in calls),archive)
            self.assertTrue(all('section' not in call and 'sections_total' not in call for call in calls))

    def test_soft_time_budget_finishes_current_request_then_yields_without_error(self):
        clock=[0.0];calls=[]
        class FakeVLM:
            def __init__(self,**configuration): pass
            def get_completion(self,**arguments):
                calls.append(arguments);clock[0]+=95
                return '{"abstract":"saved","overview":"complete piece"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict('sys.modules',{'openviking_cli.utils.config.vlm_config':SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.time,'monotonic',side_effect=lambda:clock[0]):
            result=module.summarize('A'*module.CHUNK_BYTES+'B',{'vlm':{'provider':'openai-codex'}},cache_dir=Path(directory),batch_requests=2,batch_seconds=90)
            self.assertEqual(len(calls),1)
            self.assertEqual(result['progress']['completed'],1)
            self.assertTrue(result['pending'])

    def test_append_reuses_unchanged_full_pieces_and_source_boundaries(self):
        calls=[]
        class FakeVLM:
            def __init__(self,**configuration): pass
            def get_completion(self,**arguments):
                calls.append(json.loads(arguments['messages'][1]['content']))
                return '{"abstract":"saved","overview":"complete piece"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict('sys.modules',{'openviking_cli.utils.config.vlm_config':SimpleNamespace(VLMConfig=FakeVLM)}), patch.object(module.time,'sleep'):
            config={'vlm':{'provider':'openai-codex','model':'approved-model'}}
            cache=Path(directory)
            initial='A'*module.CHUNK_BYTES
            module.summarize(initial,config,cache_dir=cache)
            module.summarize(initial+'B'*30,config,cache_dir=cache)
            self.assertEqual(sum(call.get('archive')==initial for call in calls),1)
            self.assertEqual(len(calls),3)
            sources=[{'id':'source-a','kind':'conversation','title':'A','markdown':'A body'}, {'id':'source-b','kind':'note','title':'B','markdown':'B body'}]
            module.summarize('',config,sources=sources,cache_dir=cache)
            source_maps=[call for call in calls if call.get('source_context')]
            self.assertEqual(len(source_maps),2)
            module.summarize('',config,sources=[{'id':'new-source','kind':'note','title':'New','markdown':'New body'}]+sources,cache_dir=cache)
            self.assertEqual(sum(call.get('source_context')==source_maps[0]['source_context'] for call in calls),1)
            self.assertEqual(sum(call.get('source_context')==source_maps[1]['source_context'] for call in calls),1)

    def test_cache_identity_isolates_instruction_model_source_and_owner_scope(self):
        calls=[]
        class FakeVLM:
            def __init__(self,**configuration): pass
            def get_completion(self,**arguments):
                calls.append(arguments)
                return '{"abstract":"saved","overview":"complete piece"}'
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, patch.dict('sys.modules',{'openviking_cli.utils.config.vlm_config':SimpleNamespace(VLMConfig=FakeVLM)}):
            config={'vlm':{'provider':'openai-codex','model':'approved-model','reasoning_effort':'low'}}
            cache=Path(directory)/'owner-a'
            module.summarize('same body',config,cache_dir=cache,instructions='主题一')
            module.summarize('same body',config,cache_dir=cache,instructions='主题一')
            self.assertEqual(len(calls),1)
            module.summarize('same body',config,cache_dir=cache,instructions='主题二')
            module.summarize('same body',{'vlm':{**config['vlm'],'reasoning_effort':'high'}},cache_dir=cache,instructions='主题一')
            module.summarize('same body',config,cache_dir=Path(directory)/'owner-b',instructions='主题一')
            for source_id in ['source-a','source-b']:
                module.summarize('',config,sources=[{'id':source_id,'title':'same','kind':'note','markdown':'same body'}],cache_dir=cache)
            self.assertEqual(len(calls),6)

    def test_request_timeout_options_are_applied_without_sdk_retries(self):
        options=[]
        class Responses:
            def create(self,**kwargs):
                options.append(kwargs)
                return iter([{'type':'response.completed','response':{'status':'completed'}}])
        with patch.dict('sys.modules',{'openai.resources.responses':SimpleNamespace(Responses=Responses)}), module.checked_codex_responses():
            list(Responses().create(stream=True))
        timeout=options[0]['timeout']
        self.assertEqual((timeout.connect,timeout.read,timeout.write,timeout.pool),(15,120,30,15))

    def test_real_helper_process_resumes_persisted_batches_with_a_local_fake_model(self):
        # Exercise the actual stdin/stdout/stderr protocol and on-disk resume
        # across two process lifetimes, without importing a real model backend.
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            for package in ['openviking_cli','openviking_cli/utils','openviking_cli/utils/config','openai','openai/resources','openai/resources/responses']:
                folder=root/package;folder.mkdir(parents=True,exist_ok=True)
                (folder/'__init__.py').write_text('',encoding='utf-8')
            (root/'openai/resources/responses/__init__.py').write_text('class Responses:\n    def create(self, **kwargs): raise AssertionError("No remote calls")\n',encoding='utf-8')
            (root/'openviking_cli/utils/config/vlm_config.py').write_text(
                'import json, os\nclass VLMConfig:\n'
                '    def __init__(self, **kwargs): pass\n'
                '    def get_completion(self, **kwargs):\n'
                '        with open(os.environ["DISCO_SYNTHETIC_CALL_LOG"], "a") as handle: handle.write("call\\n")\n'
                '        return json.dumps({"abstract":"saved","overview":"complete piece"})\n'
                '    def close(self): pass\n',encoding='utf-8')
            config=root/'config.json';config.write_text('{"vlm":{"provider":"openai-codex","model":"local-fake"}}',encoding='utf-8')
            scope='disco_'+'b'*32
            payload={'scope':scope,'entry_id':'synthetic','content':'A'*module.CHUNK_BYTES+'B'*module.CHUNK_BYTES+'C'}
            env={**os.environ,'PYTHONPATH':str(root),'DISCO_SYNTHETIC_CALL_LOG':str(root/'calls.txt')}
            command=[sys.executable,str(Path(__file__).with_name('knowledge-summarize.py')),'--config',str(config)]
            first=subprocess.run(command,input=json.dumps(payload).encode(),env=env,capture_output=True,timeout=20)
            self.assertEqual(first.returncode,0,first.stdout.decode())
            self.assertTrue(json.loads(first.stdout)['pending'])
            self.assertEqual(len((root/'calls.txt').read_text().splitlines()),2)
            events=[json.loads(line)['progress'] for line in first.stderr.splitlines()]
            self.assertEqual(events[-1],{'phase':'queued','stage':'map','completed':2,'total':3})
            self.assertEqual(len(list((root/'summary-work'/scope/'synthetic').glob('*.json'))),2)
            second=subprocess.run(command,input=json.dumps(payload).encode(),env=env,capture_output=True,timeout=20)
            self.assertEqual(second.returncode,0,second.stdout.decode())
            self.assertEqual(json.loads(second.stdout)['summaryMode'],'model')
            self.assertEqual(len((root/'calls.txt').read_text().splitlines()),4)
            self.assertEqual(len(list((root/'summary-work'/scope/'synthetic').glob('*.json'))),4)


if __name__ == "__main__":
    unittest.main()
