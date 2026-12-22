"""Synthetic cases for the Sol -> Astra -> resolved evidence hand-off."""
from hashlib import sha256
import unittest

import knowledge_decisions as decisions
import knowledge_editorial as editorial


PATH = ['数学', '统计学', '描述统计']
TOPIC = dict(target=0, path=PATH, concept='中位数', definition='将观测值排序后取居中值。',
             items=[dict(n=1, standalone=True, study=False)])
FACT = dict(title='请求延迟', text='三次请求耗时为 5、7、95 秒，中位数为 7 秒。', ranges=[[0, 4]])
ROW = dict(id='a'*64, path=PATH, domain='数学', section='描述统计', concept='中位数',
           definition=TOPIC['definition'], aliases=['中值'], cases=[
               dict(id='kb_'+'1'*64, summary='历史同源', sameSource=True),
               dict(id='kb_'+'2'*64, summary='异源旧记录', sameSource=False)])
SOURCE = dict(title='测试数据', markdown='🗃 附件\n测量值经过核对。')


class DirectoryTest(unittest.TestCase):
    def test_draw_only_missing_root_icons(self):
        job = dict(kind='icons', pipeline='wiki-v3', domains=['新学科','同类名称'],
                   examples=[dict(domain='旧学科', path='M3 3V21H21')], articles=['not an input'])
        def run(data):
            def complete(payload, *args, system, validate):
                self.assertEqual(system, decisions.ICONS)
                self.assertEqual(payload, {'examples':job['examples'], 'domains':[
                    {'n':1,'domain':'新学科'}, {'n':2,'domain':'同类名称'}]})
                return validate(data)
            return editorial.generate(job, [], None, None, complete, None, 100)
        valid = [dict(n=1, path='M4 6H20V18'),dict(n=2,reuse='旧学科')]
        invalid = [dict(n=True,path='M1 5H20'), dict(n=1,path='<svg/>'),dict(n=2,reuse='没有'),dict(n=3,path='M4 6V20')]
        self.assertEqual(run(dict(icons=valid+invalid)),dict(icons=valid))
        with self.assertRaises(ValueError):
            run(dict(icons=invalid))

    def test_reading_index_projects_deep_paths_without_relaxing_coverage(self):
        rows = [dict(n=i, path=PATH if i < 19 else [*PATH, '位置']) for i in range(1, 52)]
        def project(*groups, **extra):
            return decisions.directory_plan(dict(articles=rows), lambda *a, **kw:
                kw['validate'](dict(groups=list(groups), **extra)))
        first = dict(title='分位数', path=rows[0]['path'], intro='位置与排序。', members=list(range(1, 19)))
        last = dict(title='位置参数', path=rows[-1]['path'], intro='描述样本位置。', members=list(range(19, 52)))
        plan = project(first, last)
        self.assertEqual(plan['archive'], [])
        self.assertEqual([g['path'] for g in plan['groups']], [['数学', '描述统计'], ['数学', '位置']])
        self.assertEqual(len(rows[-1]['path']), 4)
        for invalid in [dict(last, path=['数学', '<script>', '位置']), dict(last, path=['数学']),
                        dict(last, path=['数学', '其他', '描述统计'], title=first['title']),
                        dict(last, members=[]), dict(last, members=[18, *last['members']])]:
            with self.assertRaises(ValueError):
                project(first, invalid)
        with self.assertRaisesRegex(ValueError, 'missing chapters'):
            project(first)
        with self.assertRaises(ValueError):
            project(first, last, archive=None)

    def test_complete_partition(self):
        job = dict(kind='directory', pipeline='wiki-v3', articles=[dict(n=n) for n in (1, 2, 3)])
        def run_plan(members, archive):
            def complete(payload, *args, system, validate):
                self.assertEqual(system, decisions.DIRECTORY)
                self.assertEqual(payload['articles'], job['articles'])
                return validate(dict(groups=[dict(title='分位数', path=PATH[:2], intro='位置与排序。', members=members)], archive=archive))
            return editorial.generate(job, [], None, None, complete, None, 100)
        self.assertEqual(run_plan([2, 1], [3])['groups'][0]['members'], [2, 1])
        for invalid in [([1], [2]), ([1, 1, 2], [3]), ([1, 2], [1, 3]), ([1, 2], [4]), ([True, 2], [3])]:
            with self.assertRaises(ValueError):
                run_plan(*invalid)


def case(topic=TOPIC, catalog=None):
    return decisions.decide({'topics': [topic]}, [FACT], catalog or [])['cases'][0]


def run(complete, **job):
    prepared = dict(segments=[dict(content=SOURCE['markdown'])])
    return editorial.generate(dict(kind='case', pipeline='wiki-v3', **job),
                              [SOURCE], prepared, lambda s: [s], complete, lambda *args: None, 10000)


class DecisionTests(unittest.TestCase):
    def test_statistics_in_math_path_homonyms_and_old_id(self):
        topic = case()
        self.assertEqual(topic['path'], PATH)
        self.assertEqual(topic['domain'], '数学')
        self.assertEqual(topic['section'], '描述统计')
        self.assertIn('统计学归在数学', editorial.DECIDE)
        self.assertEqual(topic['conceptId'], sha256('数学\0统计学\0描述统计\0中位数'.encode()).hexdigest())
        self.assertNotEqual(case(dict(TOPIC, path=['数学', '其他学科', '描述统计']))['conceptId'],
                            topic['conceptId'])
        shallow = case(dict(TOPIC, path=['数学', '统计学']))
        self.assertEqual(shallow['conceptId'], sha256('数学\0统计学\0中位数'.encode()).hexdigest())
        long_path = ['数学', '统计学', '推断统计', '参数估计', '点估计']
        self.assertEqual(case(dict(TOPIC, path=long_path))['path'], long_path)

    def test_malformed_path_rejected(self):
        for path in [None, '数学 / 统计学', ['数学'], ['数学', ' '], ['数学', '数学'],
                     ['数学', '中位数'], ['数学', '统计学 / 描述统计']]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                case(dict(TOPIC, path=path))

    def test_merge_preserves_authoritative_catalog_and_aliases(self):
        topic = dict(TOPIC, target=1, path=['其他', '异名'], concept='中值',
                     aliases=['中值', '中位数', 'Median', 'ＭＥＤＩＡＮ'], supersedes=[2])
        item = case(topic, [ROW])
        self.assertEqual(item['path'], PATH)
        self.assertEqual(item['conceptId'], ROW['id'])
        self.assertEqual(item['concept'], '中位数')
        self.assertEqual(item['aliases'], ['中值', 'Median'])
        self.assertEqual(item['supersedes'], ['kb_'+'2'*64])
        self.assertEqual(case(topic, [dict(ROW, path=None)])['path'], ['数学', '描述统计'])

    def test_supersede_only_within_target_and_never_same_source(self):
        for target, ref in [(1, 1), (1, 4), (0, 2), (3, 2), (1, True)]:
            with self.subTest(target=target, ref=ref), self.assertRaises(ValueError):
                case(dict(TOPIC, target=target, supersedes=[ref]), [ROW, dict(ROW, id='b'*64)])

    def test_fact_partition_and_discard(self):
        second = dict(TOPIC, path=['数学', '概率论'], concept='分布函数', items=[dict(n=2)])
        output = decisions.decide(dict(topics=[TOPIC, second], discard=[3]), [FACT]*3, [])
        self.assertEqual([row['concept'] for row in output['cases']], ['中位数', '分布函数'])
        for raw in [dict(topics=[TOPIC]), dict(topics=[TOPIC, TOPIC]), dict(topics=[], discard=[1, 1, 2]),
                    dict(topics=[TOPIC], discard=[1]), dict(topics=[TOPIC, dict(TOPIC, items=[dict(n=2)])])]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                decisions.decide(raw, [FACT]*2, [])

    def test_clean_plain_model_fields_but_never_admit_markup(self):
        topic = case(dict(TOPIC, concept='**中位数**', definition='[顺序统计量](https://example.org)\n应用。'))
        self.assertEqual(topic['concept'], '中位数')
        self.assertEqual(topic['definition'], '顺序统计量 应用。')
        for bad in ['<i>文字</i>', '![假图](data:)', 'javascript:foo', '\0', '如何估计？']:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                case(dict(TOPIC, concept=bad))
        self.assertEqual(decisions.plain('TCP/IP、C++ 和 1 * 2 * 3'), 'TCP/IP、C++ 和 1 * 2 * 3')

    def test_audited_summary_only_and_no_model_selected_indirection(self):
        def model(payload, *_args, system, validate, numbered=None):
            if system == decisions.EXTRACT_V3:
                return validate(dict(facts=[dict(title='## 核对结果', text='**数据**经过核对。',
                                                 evidence=[2], verifiedIndex=0)]))
            self.assertEqual(payload['catalog'][0][1], PATH)
            normal, verified = payload['facts']
            self.assertEqual(normal['quotes'][0][-1], '测量值经过核对。')
            self.assertNotIn('verified', normal)
            self.assertEqual(verified, dict(n=2, title=FACT['title'], text=FACT['text'], verified=True))
            self.assertNotIn('附件', str(payload))
            return validate(dict(topics=[dict(target=1, items=[
                dict(n=1, verifiedIndex=0), dict(n=2, verifiedIndex=777)])]))

        first, second = run(model, verified=[FACT], catalog=[ROW])['cases']
        self.assertNotIn('verifiedIndex', first)
        self.assertEqual(first['title'], '核对结果')
        self.assertEqual(first['text'], '数据经过核对。')
        self.assertEqual(second['verifiedIndex'], 0)
        self.assertEqual(second['ranges'], FACT['ranges'])
        self.assertEqual(second['text'], FACT['text'])

    def test_replay_resolves_current_directory_and_verified_ranges(self):
        memo = {}

        def model(payload, *_args, system, validate, numbered=None):
            if system not in memo:
                memo[system] = validate(dict(facts=[]) if numbered else dict(topics=[
                    dict(target=1, items=[dict(n=1)], supersedes=[2])]))
            return memo[system]

        self.assertEqual(run(model, verified=[FACT], catalog=[ROW])['cases'][0]['verifiedIndex'], 0)
        new_case = dict(ROW['cases'][1], id='kb_'+'3'*64)
        row = dict(ROW, id='c'*64, cases=[ROW['cases'][0], new_case])
        updated = dict(FACT, ranges=[[3, 5]])
        item = run(model, verified=[updated], catalog=[row])['cases'][0]
        self.assertEqual(item['conceptId'], row['id'])
        self.assertEqual(item['supersedes'], [new_case['id']])
        self.assertEqual(item['ranges'], updated['ranges'])

    def test_delta_only_sends_changed_turns_with_full_utf16_ranges(self):
        old = '## user · 2025-01-01\n\n🧭 历史内容\n\n'
        new = '## user · 2025-01-02\n\n响应中位数为7秒。'
        lo = len(old.encode('utf-16-le'))//2
        delta = dict(start=lo, end=lo+len(new), before='短上下文', after='')
        def model(payload, *_args, system, validate, numbered=None):
            if system == decisions.EXTRACT_V3:
                self.assertNotIn('历史内容', str(numbered))
                self.assertEqual(payload['before'], '短上下文')
                self.assertEqual(payload['offset'], lo)
                return validate(dict(facts=[dict(title='响应中位数', text='中位数为7秒。', evidence=[len(numbered)])]))
            self.assertTrue(payload['incremental'])
            self.assertEqual(len(payload['facts']), 1)
            self.assertEqual(payload['facts'][0]['quotes'][0][-1], '响应中位数为7秒。')
            return validate(dict(topics=[dict(TOPIC,target=1,supersedes=[1])]))
        result = decisions.run(dict(delta=delta,catalog=[ROW],verified=[FACT]),dict(SOURCE,markdown=old+new),
                               lambda s:[s],model,lambda *a:None,10000)['cases'][0]
        self.assertEqual(result['supersedes'],[ROW['cases'][0]['id']])
        self.assertEqual(result['ranges'][0][1],delta['end'])

    def test_cached_line_numbers_rebind_utf16_offsets(self):
        memo = {}

        def model(payload, *_args, system, validate, numbered=None):
            if system == decisions.EXTRACT_V3:
                if not memo:
                    memo.update(validate(dict(facts=[dict(title='核对', text='实测。', evidence=[2])])))
                return memo
            self.assertEqual(payload['facts'][0]['quotes'][0][-1], '测量值经过核对。')
            return validate(dict(topics=[TOPIC]))

        before = run(model)['cases'][0]
        source = dict(SOURCE, markdown=SOURCE['markdown'].replace('\n', '\r\n  '))
        after = decisions.run({}, source, lambda s: [s], model, lambda *a: None, 10000)['cases'][0]
        self.assertEqual(after['ranges'], [[n + 3 for n in before['ranges'][0]]])
        self.assertNotIn('ranges', memo['facts'][0])

    def test_never_accept_invalid_offsets_or_forged_cached_indexes(self):
        for pair in [[0, 1], [-1, 0], [4, 4], [False, 2], [0, 10000]]:
            with self.subTest(pair=pair), self.assertRaises(ValueError):
                run(lambda *a, **kw: self.fail('rejected before model'), verified=[dict(FACT, ranges=[pair])])
        with self.assertRaises(ValueError):
            run(lambda *a, **kw: dict(facts=[dict(FACT, verifiedIndex=0)]), verified=[FACT])


if __name__ == '__main__':
    unittest.main()
