"""Run with Python's unittest, optionally with DISCO_WIKI_SAMPLES pointing to the E run."""
import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import knowledge_editorial
import knowledge_wiki as wiki


JOB = dict(
    kind='article', pipeline='wiki-v3', concept='队列争用',
    facts=[dict(number=1, title='目录查询', text='排队使目录查询变慢。',
                passages=['无后台任务时，查询的中位数是 195 毫秒。', '两次后台快照后，查询中位数达到 572 毫秒。',
                          '还需要测量排队耗时。'],
                passageContext=[{}, {}, dict(role='assistant', later=['已测量响应中位数。'])])],
    support=[dict(numbers=[1], standalone=True, passages=[[1, 1], [1, 2], [1, 3]],
                  standalonePassages=[[1, 1], [1, 2]])],
)
BODY = ('<p>两个任务共用同一队列，后来者需要等待。</p>'
        '<p>两组响应耗时中位数相差 <strong>572−195＝377</strong> 毫秒。<sup>[1.1][1.2]</sup></p>')


def generate(complete):
    return knowledge_editorial.generate(JOB, [], {}, None, complete, lambda *a: None, 64000)


class WikiTests(unittest.TestCase):
    def test_same_explanation_with_different_citations_needs_revision(self):
        line = '共同使用一条处理队列时，后提交的请求需要等待。'
        both = f'<p>{line}[1.1]</p><p><strong>{line}</strong>[1.2]</p>'
        with self.assertRaisesRegex(wiki._Revise, '重复'):
            wiki.parse_html(both, JOB)
        self.assertEqual(len(wiki.parse_html(f'<p>{line}[1.1][1.2]</p>', JOB)['paragraphs']), 1)

    def test_html_and_search_projection_preserve_anchors(self):
        raw = BODY + '<p>为什么排队？<br>只有一个处理通道。<sup>[1.3][1.3]</sup></p>'
        article = wiki.parse_html(raw, JOB)
        self.assertEqual(article['wikiHtml'], raw)
        first, second = article['paragraphs']
        self.assertEqual(first['evidence'], [1, 1])
        self.assertEqual(first['passageNumbers'], [1, 2])
        self.assertEqual(second['passageNumbers'], [3])
        self.assertNotIn('[1.', first['text'])
        self.assertIn('后来者', first['text'])
        self.assertIn('572−195＝377', first['text'])
        self.assertIn('为什么排队？', second['text'])
        self.assertNotIn('\n', second['text'])

    def test_never_infer_anchors_in_scripts_attributes_and_drawings(self):
        for raw in [
            '<p title="[1.1]">没有标号。</p>',
            '<p>无脚注。</p><script>const sample = [1.1];</script>',
            '<p>无脚注。</p><style>/* [1.1] */</style>',
            '<p>假的 <sup>[1.11]</sup></p>', '<p>格式 [1][2]</p>', '<p>不对 [0.1]</p>',
            '<p>引文 [1.1]</p><svg><text>[1.2]</text></svg>',
            '<p>引文 [1.1]</p><button>[1.3]</button>',
            '<p>未闭合 [1.1]',
        ]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                wiki.parse_html(raw, JOB)

    def test_controls_are_optional_and_inert_in_plain_text(self):
        widget = """<figure><svg viewBox="0 0 200 50"><path marker-end="url(#arrow)" /></svg>
            <input type="range" min="1" max="4"><output>当前等待</output>
            <script>const n = document.querySelector("input");
                n.addEventListener('input', () => {
                    document.querySelector('output').textContent = n.value;
                });</script></figure>"""
        result = wiki.parse_html(BODY + widget, JOB)
        self.assertIn('addEventListener', result['wikiHtml'])
        self.assertNotIn('addEventListener', result['paragraphs'][0]['text'])
        self.assertEqual(wiki.parse_html(BODY, JOB)['wikiHtml'], BODY)

    def test_writer_and_review_share_the_reader_palette(self):
        markup = BODY + (
            '<figure><style>.demo{color:var(--ink);border:1px solid var(--line)}</style>'
            '<svg><path fill="none" stroke="var(--gold)" marker-end="url(#abc)"></path>'
            '<text fill="currentColor">结果</text></svg>'
            '<button aria-pressed="true">比较</button><output>结果</output></figure>')
        calls = []

        def model(payload, *_args, system, validate, raw_html=False):
            self.assertIn(wiki.VISUALS, system)
            calls.append(system)
            if not raw_html:
                self.assertEqual(payload['draft'], markup)
                return validate({'approved': True})
            if len(calls) == 1:
                return validate(markup.replace('var(--gold)', '#176c94'))
            self.assertIn('主题变量', payload['revision'])
            return validate(markup)

        self.assertEqual(generate(model)['wikiHtml'], markup)
        self.assertEqual(calls, [wiki.WRITE, wiki.WRITE, wiki.REVIEW])

    def test_color_lint_is_limited_to_new_artwork(self):
        for fragment in [
            '<style>.a{background:#f5f7f9}</style>',
            '<style>button:hover{color:blue}</style>',
            '<style>:root{--gold:var(--tone)}</style>',
            '<style>svg{filter:invert(1)}</style>',
            '<style>.a{border:1px solid rgb(1,2,3)}</style>',
            '<svg><circle fill="purple"></circle></svg>',
            '<p style="color:var(--unknown)">图注</p>',
            """<script>document.querySelector("path").setAttribute("stroke", "#00f")</script>""",
            """<script>document.querySelector("button").style.color = 'red'</script>""",
        ]:
            with self.subTest(fragment=fragment):
                self.assertEqual(wiki.parse_html(BODY + fragment, JOB)['wikiHtml'], BODY + fragment)
                with self.assertRaisesRegex(ValueError, '主题变量'):
                    wiki.parse_html(BODY + fragment, JOB, enforce_theme=True)
        sample = BODY + ('<code>#3366ff</code><span data-color-sample style="background:#3366ff">蓝</span>'
                         '<svg><rect data-color-sample fill="#00f"></rect></svg>')
        self.assertEqual(wiki.parse_html(sample, JOB, enforce_theme=True)['wikiHtml'], sample)
        with self.assertRaisesRegex(ValueError, '本地资源'):
            wiki.parse_html(BODY + '<p data-color-sample style="background:url(//x)">色块</p>',
                            JOB, enforce_theme=True)

    def test_untrusted_content_is_rejected(self):
        for unsafe in [
            '<iframe src="x"></iframe>', '<meta http-equiv="Refresh">', '<form></form>',
            '<svg><foreignObject></foreignObject></svg>', '<img src="file:///secret">',
            '<script>fetch("x")</script>', '<script src="x"></script>',
            '<script>window.location = "x"</script>', '<button onclick="go()">a</button>',
            '<a href="&#x6a;avascript:alert(0)">点</a>', '<style>@import "evil";</style>',
            '<style>body { color: url(//evil) }</style>', '<p>https://example.com</p>',
            '<p>C:\\Users\\private\\files</p>', '<svg><use href="http://example.org"></use></svg>',
        ]:
            with self.subTest(unsafe=unsafe), self.assertRaises(ValueError):
                wiki.parse_html(BODY + unsafe, JOB)

    def test_reject_unbound_operands_and_wrong_results(self):
        for raw in [BODY.replace('377', '355'), BODY.replace('572−195＝377', '1000－1＝999'),
                    BODY.replace('[1.1][1.2]', '[1.2]'), BODY.replace('[1.1][1.2]', '[1.3]')]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                wiki.parse_html(raw, JOB)

    def test_support_resolves_passage_not_just_fact_or_conversation(self):
        a = dict(standalone=False, numbers=[1], passages=[[1, 1]], standalonePassages=[])
        b = dict(standalone=False, numbers=[1], passages=[[1, 2]], standalonePassages=[])
        with self.assertRaises(ValueError):
            wiki.parse_html('<p>将来再处理。[1.3]</p>', JOB)
        with self.assertRaises(ValueError):
            wiki.parse_html('<p>同一条重复。[1.1][1.1]</p>', dict(JOB, support=[a, b]))
        self.assertEqual(wiki.parse_html(BODY, dict(JOB, support=[a, b]))['wikiHtml'], BODY)

    def test_independent_review_sees_complete_html_and_unselected_corrections(self):
        calls = []
        def model(payload, *_args, system, validate, raw_html=False):
            calls.append(system)
            if raw_html:
                self.assertEqual(system, wiki.WRITE)
                if len(calls) > 1:
                    self.assertEqual(payload['revision'], '正文还需交代条件。')
                    self.assertEqual(payload['previous'], BODY)
                return validate(BODY)
            self.assertEqual(payload['draft'], BODY)
            self.assertIn('已测量', payload['facts'][0]['passageContext'][2]['later'][0])
            self.assertEqual(system, wiki.REVIEW)
            if len(calls) == 2:
                return validate({'approved': False, 'issue': '正文还需交代条件。'})
            return validate({'approved': True})

        self.assertEqual(generate(model)['wikiHtml'], BODY)
        self.assertEqual(calls, [wiki.WRITE, wiki.REVIEW, wiki.WRITE, wiki.REVIEW])

    def test_deterministic_failure_returns_specific_reason(self):
        def invalid(_payload, *_args, system, validate, raw_html=False):
            self.assertTrue(raw_html)
            return validate(BODY.replace('[1.1]', '[8.1]'))
        self.assertEqual(generate(invalid), {'defer': True, 'reason': 'invalid_article'})

        def denied(_payload, *_args, system, validate, raw_html=False):
            return validate(BODY if raw_html else {'approved': False, 'defer': True})
        self.assertEqual(generate(denied), {'defer': True, 'reason': 'insufficient_evidence'})

    def test_image_bound_to_chosen_fact(self):
        job = dict(JOB, facts=[dict(JOB['facts'][0], caption='测试图片')])
        self.assertEqual(wiki.parse_html(BODY, job)['paragraphs'][0]['imageEvidence'], 1)

    def test_one_request_per_batch_resume_repair_and_replay(self):
        spec = importlib.util.spec_from_file_location(
            'knowledge_summarize', Path(__file__).with_name('knowledge-summarize.py'))
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        requests = []

        class Responses:
            def create(self, **_kw):
                return iter([{'type': 'response.completed', 'response': {'status': 'completed'}}])

        class Model:
            def __init__(self, **settings):
                self.settings = settings

            def get_completion(self, messages):
                list(Responses().create(stream=True, store=False, model=self.settings['model'],
                                         reasoning={'effort': self.settings['reasoning_effort']}))
                requests.append(messages[0]['content'])
                return [BODY.replace('377', '375'), BODY, '{"approved":true}'][len(requests)-1]

        with TemporaryDirectory() as folder, patch.dict('sys.modules', {
            'openai.resources.responses': SimpleNamespace(Responses=Responses),
            'openviking_cli.utils.config.vlm_config': SimpleNamespace(VLMConfig=Model),
        }):
            def run():
                return runner.summarize('', dict(vlm=dict(provider='openai-codex')),
                                        editorial=JOB, cache_dir=Path(folder), batch_requests=1)

            self.assertTrue(run()['pending'])
            self.assertTrue(run()['pending'])
            final = run()
            self.assertEqual(final['editorial']['wikiHtml'], BODY)
            self.assertEqual(run(), final)
            self.assertEqual(requests, [wiki.WRITE, wiki.WRITE, wiki.REVIEW])
            ledger = (Path(folder) / 'usage.jsonl').read_text('utf8').splitlines()
            self.assertEqual([(json.loads(r)['stage'], json.loads(r)['validation']) for r in ledger],
                             [('write', 'revision'), ('write', 'accepted'), ('review', 'accepted')])

    @unittest.skipUnless(os.environ.get('DISCO_WIKI_SAMPLES'), 'Optional local reader trial')
    def test_frozen_e_html_protocol(self):
        samples = Path(os.environ['DISCO_WIKI_SAMPLES'])
        for job, passage_lengths, count in (
            ('job0-E', [4, 7], 10), ('job10-E', [5], 4), ('job20-E', [2, 4], 5)
        ):
            with self.subTest(article=job):
                raw = (samples / job / 'raw.txt').read_text(encoding='utf8')
                # Frozen trials predate the theme contract. Keep the original editorial instructions.
                self.assertTrue(wiki.WRITE.startswith((samples / job / 'prompt.txt').read_text(encoding='utf8')))
                # The fixtures exercise source numbering, not the private underlying transcripts.
                facts = [dict(number=i, passages=['原始记录'] * n) for i, n in enumerate(passage_lengths, 1)]
                article = wiki.parse_html(raw, dict(facts=facts))
                self.assertEqual(article['wikiHtml'], raw.strip())
                pairs = {(n, i) for row in article['paragraphs']
                         for n, i in zip(row['evidence'], row['passageNumbers'], strict=True)}
                self.assertEqual(len(pairs), count)
                self.assertNotIn('style', article['paragraphs'][0]['text'])


if __name__ == '__main__':
    unittest.main()
