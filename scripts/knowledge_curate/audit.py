"""Post-generation regression checks. This module has no generation or write-to-library path."""

import argparse
import shutil
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from curate import all_lines, checked_articles
from evidence import Evidence
from extract import read
from methods import methods
from provider import digest, put
from search import Embed


class CacheOnly:
    def __init__(self, config, folder):
        from provider import Model

        self.model = Model(config, folder)
        self.hits = 0

    def call(self, task, prompt, data, validate):
        from provider import BASE

        key = digest([self.model.cfg, BASE + "\n" + prompt, data])
        if not (self.model.store / (key + ".json")).is_file():
            raise ValueError("No cached " + task + " output for this snapshot")
        self.hits += 1
        result = read(self.model.store / (key + ".json"))
        validate(result)
        return result


def anchors(manifest, ev):
    indexed = {}
    for anchor in manifest["anchors"]:
        k = anchor["src"]
        a, b = anchor["span"]
        raw = ev.sources[k]["body"].encode("utf-16-le")[a * 2 : b * 2].decode("utf-16-le")
        if digest(raw) != anchor["textHash"]:
            raise ValueError("Anchor drift: " + anchor["key"])
        refs = [r for r in ev.by_doc[k] if ev.refs[r]["start"] <= a < b <= ev.refs[r]["end"]]
        if (
            len(refs) != 1
            or ev.refs[refs[0]]["role"] != anchor["role"]
            or ev.refs[refs[0]]["time"] != anchor["utc"]
        ):
            raise ValueError("Anchor identity: " + anchor["key"])
        indexed[anchor["key"]] = refs[0]
    return indexed


def check(work, config, manifest, questions, tag, repeat=True):
    ev = Evidence(work)
    ids = anchors(manifest, ev)
    cases = read(work / "cases.json")
    principles = read(work / "methods.json")
    checks = read(work / "review.json")
    skipped = read(work / "aside.json")
    articles = {**cases, **principles}
    used = set()
    keys = []
    for uid, a in cases.items():
        if uid != a["id"] or not a["status"]:
            raise AssertionError("Missing article")
        allowed = ev.observations(a["members"], True)
        keys.extend(a["members"])
        for row in all_lines(a):
            direct = {r for f in row["facts"] for r in allowed[f][2]}
            if not direct or direct != set(row["refs"]):
                raise AssertionError("Unresolved evidence")
            used.update(direct)
    if (
        set(keys) & set(skipped)
        or len(set(keys)) != len(keys)
        or set(keys) | set(skipped) != set(ev.candidates)
    ):
        raise AssertionError("Coverage discrepancy")
    for a in principles.values():
        if len(set(a["members"])) < 2 or set(a["members"]) - set(cases):
            raise AssertionError("Unsupported generalization")
        for row in all_lines(a) + [a["proposal"]]:
            if set(row["refs"]) != {r for f in row["facts"] for r in checks["facts"][f][2]}:
                raise AssertionError("Unresolved method evidence")
            used.update(row["refs"])
    if used - set(ev.refs):
        raise AssertionError("Stale reference")
    counts = {
        "sources": len(ev.loaded),
        "rows": len(ev.refs),
        "candidates": len(ev.candidates),
        "observations": len(ev.facts),
        "cases": len(cases),
        "methods": len(principles),
        "cross": sum(len({i.split("-")[0] for i in a["members"]}) > 1 for a in cases.values()),
        "combinations": sum(len(a["members"]) > 1 for a in cases.values()),
        "used": len(used),
        "anchors": len(ids),
        "aside": dict(Counter(skipped.values())),
    }
    if repeat:
        cached = CacheOnly(config, work / "cache")
        with TemporaryDirectory(dir=work) as directory:
            tmp = Path(directory)
            shutil.copyfile(work / "identities.json", tmp / "identities.json")
            replayed = checked_articles(tmp, ev, cached)
            if digest(replayed) != digest(cases):
                raise AssertionError("Cached article reconstruction mismatch")
            focus = set(manifest["sets"]["annotated"])
            reviewed = methods(
                tmp, ev, cached, replayed, focus, Embed(work / "vectors", "qwen3-embedding:0.6b")
            )
            if (work / "refinements.json").exists():
                from refine import refine

                reviewed, details = refine(tmp, ev, cached, reviewed, read(tmp / "review.json"))
                if digest(details) != digest(read(work / "refinements.json")):
                    raise AssertionError("Refinement replay mismatch")
                if (work / "ownership.json").exists():
                    from organize import organize

                    reviewed, record = organize(
                        tmp, ev, cached, reviewed, read(tmp / "review.json"), details
                    )
                    if digest(record) != digest(read(work / "ownership.json")):
                        raise AssertionError("Topic ownership mismatch")
            if digest(reviewed) != digest(principles):
                raise AssertionError("Cached method reconstruction mismatch")
            counts["reused"] = cached.hits
    testfile = work / (tag + "-retrieval.json")
    if testfile.exists():
        results = {q["id"]: q for q in read(testfile)}
        missing = {}
        for q in questions["tests"]:
            hits = results[q["id"]]["hits"]
            have = set(hits[0]["refs"]) if hits else set()
            missing[q["id"]] = [a for a in q["anchors"] if ids[a] not in have]
        counts["anchorGaps"] = missing
    put(
        work / (tag + "-audit.json"),
        {"counts": counts, "anchors": ids, "snapshot": digest(articles), "usedRefs": sorted(used)},
    )
    print(counts)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("work", type=Path)
    parser.add_argument("config", type=Path)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--questions", type=Path, required=True)
    parser.add_argument("--tag", default="results")
    args = parser.parse_args()
    check(args.work, args.config, read(args.manifest), read(args.questions), args.tag)
