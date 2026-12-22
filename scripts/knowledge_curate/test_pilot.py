"""Synthetic tests only. No live account, network, model or repository data files."""

import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from types import SimpleNamespace

from curate import check_groups, identities
from deliver import render_article, render_versions
from evaluate import questions, validate_answers
from evidence import clean, local_date, validate_lines
from extract import load_sources, segments, utf16, validate
from methods import check_review
from provider import digest, put
from replay import Journal, process, recompute
from search import Index, slim


class InputTest(unittest.TestCase):
    def test_reference_batch_fails_closed_without_current_version(self):
        text = "🧩 只在原始资料中的内容"
        pin = dict(code="S01", id="kb_" + "a"*64, kind="conversation",
                   contentHash=digest(text), charsUtf16=utf16(text))
        stamp = digest(json.dumps(list(pin.values()), separators=(",", ":")))
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            put(folder / "S01.json", pin)
            put(folder / "ready.json", dict(format="references-v1", count=1, digest=stamp))
            loaded = load_sources(folder, lambda pins: {"S01": text})
            self.assertEqual(loaded["S01"]["body"], text)
            for invalid in ({}, {"S01": text[:-1]}, {"S01": text[:-1] + "X"}):
                with self.assertRaises(ValueError):
                    load_sources(folder, lambda pins: invalid)
            for path in folder.iterdir():
                self.assertNotIn(text, path.read_text("utf8"))
            for bad in ({**pin, "body": text}, {**pin, "id": "kb_" + "b"*64}):
                put(folder / "S01.json", bad)
                with self.assertRaises(ValueError):
                    load_sources(folder, lambda pins: self.fail("untrusted reference was resolved"))

    def test_export_uses_anchors_not_raw_quotes(self):
        secret = "不得写入导出的原始段落"
        entry = "kb_" + "b" * 64
        refs = {"S01.1": dict(entryId=entry, role="用户", span=[2, 5],
                             contentHash=digest(secret), time="2026", text=secret)}
        article = dict(title="案例", kind="case", info="", status=[dict(text="已归纳", refs=["S01.1"])],
                       how=[], history=[], limits=[])
        replay = dict(title="变化", versions=[dict(ref="S01.1", revision=1, changed=["status"],
                      time="2026", content=article)], tables={}, article="a", variants={})
        for output in (render_article(article, refs, {}, {}), render_versions(replay, refs)):
            self.assertIn("knowledge?entry=" + entry, output)
            self.assertIn("2–5", output)
            self.assertNotIn(secret, output)

    def test_unicode_role_long_text_and_archive(self):
        text = "# 测试\r\n## user · 2026-10-04T00:00:00Z\r\n\r\n🧩中文\r\n## user · 2026-10-04T01:00:00Z\r\n<agent_message>转述\r\n"
        text += "## assistant · 2026-10-04T02:00:00Z\r\n" + "💬" * 13000 + "\r\n## 附件归档说明\n跳过"
        parts = segments({"body": text, "kind": "conversation"})
        self.assertEqual(
            [p["role"] for p in parts.values()], ["user", "relay", "assistant", "assistant"]
        )
        self.assertEqual(sum(len(p["text"]) for p in parts.values() if p["role"] == "assistant"), 13000)
        for p in parts.values():
            raw = text.encode("utf-16-le")[p["start"] * 2 : p["end"] * 2].decode("utf-16-le")
            self.assertEqual(p["hash"], digest(raw))
            self.assertEqual(p["end"] - p["start"], utf16(raw))

    def test_invalid_or_replaced_snapshot(self):
        with TemporaryDirectory() as d:
            f = Path(d)
            src = {"body": "original", "contentHash": digest("original"), "id": "a", "code": "S01"}
            put(f / "S01.json", src)
            put(f / "ready.json", {"count": 1, "digest": digest("a" + src["contentHash"])})
            self.assertEqual(load_sources(f)["S01"]["id"], "a")
            put(f / "S01.json", {**src, "body": "replaced"})
            with self.assertRaises(ValueError):
                load_sources(f)
            (f / "S01.json").unlink()
            with self.assertRaises(ValueError):
                load_sources(f)

    def test_private_fields(self):
        text = clean(
            "E:\\secret\\notes.md test@example.org Cookie=123456 https://example.org/file?private=1"
        )
        for x in ["secret", "example.org/file", "test@", "123456", "private="]:
            self.assertNotIn(x, text)

    def test_anchors_cannot_be_invented(self):
        for rows in ([], [["事实", []]], [["事实", ["unknown"]]]):
            with self.assertRaises(ValueError):
                validate_lines(rows, {"known"})
        with self.assertRaises(ValueError):
            validate(
                {
                    "items": [
                        dict(
                            subject="x",
                            domain="d",
                            scope="s",
                            type="case",
                            aliases=[],
                            facts=[["result", "result", [4]]],
                        )
                    ]
                },
                {3},
            )
        with self.assertRaises(ValueError):
            check_groups(
                {"merge": [["x", ["A", "B"]], ["y", ["A", "C"]]], "archive": []}, {"A", "B", "C"}
            )

    def test_same_case_cannot_be_counted_twice(self):
        line = [["结论", ["a", "b"]]]
        candidate = dict(
            accept=True, title="question", aliases=[], status=line, how=line, limits=line, change=None
        )
        with self.assertRaises(ValueError):
            check_review(candidate, {"a", "b"}, {"a": "one", "b": "one"})
        check_review(candidate, {"a", "b"}, {"a": "one", "b": "two"})

    def test_table_ignores_printed_answer_and_flags_a_mismatch(self):
        table = "|1|test|word*|ABC / AXD|G|\n|2|test|word|XYZ / FYB|Y|"
        calc = recompute(table)
        self.assertFalse(calc["match"])
        self.assertEqual(calc["full"], "AY")
        self.assertEqual(calc["partial"], "_Y")
        self.assertIsNone(recompute("|1|test|word|AB / AB|X|"))

    def test_answer_and_eval_contract(self):
        with TemporaryDirectory() as d:
            f = Path(d) / "questions.json"
            put(
                f,
                dict(
                    tests=[dict(id="a", query="q", expect="SECRET", forbid="hidden", anchors=["secret"])]
                ),
            )
            self.assertEqual(questions(f, None), [dict(id="a", query="q", only=None)])
        with self.assertRaises(ValueError):
            validate_answers({"answers": [{"id": "1", "text": "x", "refs": ["other"]}]}, {"1": {"r"}})


class StateTest(unittest.TestCase):
    def test_stable_links_and_distinct_cases_sharing_one_message(self):
        ev = SimpleNamespace(
            sources={"S01": {"id": "one"}, "S02": {"id": "two"}},
            candidates={
                "A": dict(doc="S01", bounds=[1], subject="same", facts=["a"]),
                "B": dict(doc="S02", bounds=[1], subject="later", facts=["b"]),
                "C": dict(doc="S01", bounds=[1], subject="different", facts=["a"]),
            },
            facts={"a": dict(refs=["S01.1"]), "b": dict(refs=["S02.1"])},
            refs={"S01.1": dict(event="a"), "S02.1": dict(event="b")},
        )
        first = list(identities(ev, [("one", ["A"]), ("another", ["C"])], {}))
        prior = {uid: anchors for _, uid, anchors in first}
        self.assertEqual(len(prior), 2)
        second = list(identities(ev, [("renamed", ["A", "B"]), ("another", ["C"])], prior))
        self.assertEqual([x[1] for x in first], [x[1] for x in second])

    def test_revision_restarts_ownership_and_protection(self):
        with TemporaryDirectory() as d:
            db = Path(d) / "tmp.db"
            j = Journal(db, "a")
            self.assertEqual(j.publish("x", 0, {"s": 1}), "updated")
            j.close()
            with self.assertRaises(ValueError):
                Journal(db, "b")
            j = Journal(db, "a")
            self.assertEqual(j.publish("x", 0, {"s": 1}), "unchanged")
            self.assertEqual(j.publish("x", 0, {"s": 2}), "conflict")
            j.edit("x", "handwritten")
            self.assertEqual(j.publish("x", 1, {"s": 2}), "protected")
            self.assertEqual(j.latest("x")[0], 1)
            self.assertEqual(j.db.execute("SELECT text FROM edits").fetchone()[0], "handwritten")
            j.close()

    def test_compare_and_swap(self):
        with TemporaryDirectory() as d:
            path = Path(d) / "tmp.db"
            Journal(path, "a").close()
            barrier = Barrier(2)

            def write(payload):
                j = Journal(path, "a")
                barrier.wait(timeout=5)
                status = j.publish("x", 0, payload)
                j.close()
                return status

            with ThreadPoolExecutor(max_workers=2) as pool:
                self.assertEqual(set(pool.map(write, [1, 2])), {"updated", "conflict"})

    def test_replay_without_future_content(self):
        class Dummy:
            def call(self, _, __, request, validate):
                ref = next(iter(request["evidence"]))
                if ref == "early":
                    self.assertion = request["previous"] == {}
                    if not self.assertion:
                        raise AssertionError("Leaked future state")
                changes = {"status": [[ref, [ref]]]}
                if ref == "early":
                    changes["limits"] = [["bound", [ref]]]
                out = {"same": True, "changes": changes}
                validate(out)
                return out

        refs = {
            k: {"event": k, "text": k, "role": "user", "time": f"2026-02-01T03:0{i}:00Z"}
            for i, k in enumerate(["early", "late"])
        }
        ev = SimpleNamespace(refs=refs, sort_key=lambda k: refs[k]["time"])
        results = process(ev, Dummy(), "case", ["late", "early", "late"])
        self.assertEqual(len(results), 2)
        self.assertEqual(results[-1]["changed"], ["status"])
        self.assertEqual(results[-1]["content"]["limits"], results[0]["content"]["limits"])
        self.assertEqual(results, process(ev, Dummy(), "case", ["early", "late"]))

    def test_withdrawn_evidence_no_leak(self):
        # Restricting a merged article must remove its global title and aliases.
        ev = SimpleNamespace(
            refs={"S01.1": dict(doc="S01"), "S02.1": dict(doc="S02")}, candidates={}, facts={}
        )
        for code, word in (("S01", "旅程"), ("S02", "隐藏信息")):
            key = code + "-1"
            ev.candidates[key] = dict(
                doc=code,
                subject=word,
                aliases=[word],
                facts=[key],
                bounds=[1, 1],
                type="case",
                domain="测试",
            )
            ev.facts[key] = dict(kind="result", text=word, refs=[code + ".1"])
        ev.observations = lambda ids: {
            i: ["result", ev.facts[i]["text"], ev.facts[i]["refs"]] for i in ids
        }
        merged = dict(
            id="x",
            kind="case",
            members=["S01-1", "S02-1"],
            title="隐藏信息",
            aliases=["隐藏信息"],
            status=[dict(refs=["S01.1", "S02.1"], text="旅程与隐藏信息")],
            how=[],
            limits=[],
            history=[],
        )
        index = Index({"x": merged}, ev)
        scoped = index.find("旅程", ["S01"])
        self.assertEqual(len(scoped), 1)
        self.assertNotIn("隐藏信息", str(scoped))
        self.assertEqual(index.find("隐藏信息", ["S01"]), [])
        self.assertEqual(index.find("旅程", []), [])
        article = dict(
            id="1",
            kind="case",
            title="hidden",
            aliases=["hidden"],
            status=[dict(text="visible", refs=["a"])],
            limits=[],
            how=[dict(text="hidden", refs=["b", "a"])],
            history=[],
        )
        visible = slim(article, {"a"})
        self.assertNotIn("hidden", str(visible))
        self.assertIsNone(slim(article, set()))

    def test_empty_index_and_timestamp(self):
        def unavailable(_):
            raise OSError("offline")

        a = dict(
            id="a",
            kind="case",
            title="备忘",
            aliases=[],
            status=[dict(refs=["r"], text="蓝色笔记本")],
            how=[],
            limits=[],
            history=[],
        )
        idx = Index({"a": a}, SimpleNamespace(refs={"r": dict(doc="S1")}), unavailable)
        self.assertEqual(idx.find("笔记本")[0][1]["id"], "a")
        self.assertTrue(idx.degraded)
        self.assertEqual(idx.find("灰色地球仪"), [])
        self.assertEqual(Index({}, SimpleNamespace(refs={})).find("无"), [])
        self.assertEqual(local_date("2026-04-03T19:07:22.100Z"), "2026-04-04 03:07:22")
        with self.assertRaises(ValueError):
            Index(
                {"x": dict(status=[dict(refs=["x"])], how=[], limits=[], history=[])},
                SimpleNamespace(refs={}),
            )


if __name__ == "__main__":
    unittest.main()
