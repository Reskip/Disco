"""Build local evidence packets. All references are resolved here, never by the model."""

import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from extract import PRIVATE, load_sources, read, segments, validate
from provider import digest

LINK = re.compile(r"https://[A-Za-z0-9./-]+/puzzle/([a-z0-9-]+)")
CHECK = re.compile(r"\d{1,3}(?:,\d{3})+|验收|最终报告|(?:第一|最后)轮|尚未验证|补查|实测")
SENSITIVE = re.compile(
    r"(?i)Bearer\s+\S+|sk-[a-z0-9_-]{15,}|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|\b1[3-9][0-9]{9}\b"
)


def local_date(timestamp):
    if not timestamp:
        return ""
    return (
        datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        .astimezone(timezone(timedelta(hours=8)))
        .strftime("%Y-%m-%d %H:%M:%S")
    )


def clean(text):
    return SENSITIVE.sub("[已隐去]", PRIVATE.sub("[已隐去]", text)).strip()


class Evidence:
    def __init__(self, work, selected=None):
        self.sources = load_sources(work / "sources")
        self.refs, self.candidates, self.facts = {}, {}, {}
        self.by_doc = defaultdict(list)
        loaded = set()
        for code, src in self.sources.items():
            if selected is not None and code not in selected:
                continue
            f = work / "extracted" / (code + ".json")
            if not f.exists():
                if selected is not None:
                    raise ValueError("Missing extract " + code)
                continue
            loaded.add(code)
            data = read(f)
            if data["input"] != src["contentHash"]:
                raise ValueError("Stale extraction")
            rows = segments(src)
            validate(data, set(rows))
            raw = src["body"].encode("utf-16-le")
            for i, r in rows.items():
                ref = f"{code}.{i}"
                text = raw[r["start"] * 2 : r["end"] * 2].decode("utf-16-le")
                if digest(text) != r["hash"] or not text:
                    raise ValueError("Bad source anchor")
                self.refs[ref] = {
                    **r,
                    "doc": code,
                    "number": i,
                    "text": clean(text),
                    "event": digest([r["time"], r["role"], r["hash"], None if r["time"] else src["id"]]),
                }
                self.by_doc[code].append(ref)
            for k, entry in enumerate(data["items"], 1):
                ident = f"{code}-{k}"
                facts = []
                for j, (label, text, numbers) in enumerate(entry["facts"], 1):
                    name = f"{ident}.{j}"
                    refs = [f"{code}.{i}" for i in sorted(set(numbers))]
                    self.facts[name] = {"text": clean(text), "kind": label, "refs": refs, "item": ident}
                    facts.append(name)
                if not facts:
                    continue
                idx = sorted({i for _, _, ns in entry["facts"] for i in ns})
                slugs = set()
                for i in set(idx + [min(idx) - 1, min(idx) - 2]):
                    if i in rows:
                        slugs.update(LINK.findall(rows[i]["text"]))
                self.candidates[ident] = {
                    **entry,
                    "facts": facts,
                    "doc": code,
                    "bounds": (min(idx), max(idx)),
                    "slugs": sorted(slugs),
                }
        self.loaded = sorted(loaded)
        if selected and set(self.loaded) != set(selected):
            raise ValueError("Selection not available")

    def sort_key(self, ref):
        r = self.refs[ref]
        return r["time"], r["doc"], r["number"]

    def fact_ids(self, items):
        return list(dict.fromkeys(n for item in items for n in self.candidates[item]["facts"]))

    def time(self, fact):
        return max(self.refs[r]["time"] for r in self.facts[fact]["refs"])

    def index(self):
        result = []
        for name, item in self.candidates.items():
            facts = [self.facts[f] for f in item["facts"]]
            samples = [f["text"][:130] for f in facts if f["kind"] in ("state", "result", "correction")]
            result.append(
                [
                    name,
                    item["type"],
                    item["subject"],
                    item["scope"],
                    item["aliases"][:4],
                    item["slugs"][:4],
                    item["bounds"],
                    (samples or [facts[-1]["text"][:120]])[-2:],
                ]
            )
        return result

    def observations(self, ids, extras=False):
        data = {}
        for fid in self.fact_ids(ids):
            f = self.facts[fid]
            refs = f["refs"]
            data[fid] = [f["kind"], f["text"], refs]
        # Quantities in progress messages are frequently lost in a final summary.
        # Retain a chronological view separately. Do not borrow facts across cases.
        if extras:
            for key in ids:
                p = self.candidates[key]
                a, b = p["bounds"]
                adjacent = [
                    it for k, it in self.candidates.items() if it["doc"] == p["doc"] and k not in ids
                ]
                for ref in self.by_doc[p["doc"]]:
                    r = self.refs[ref]
                    if not a <= r["number"] <= b or not CHECK.search(r["text"]) or len(r["text"]) > 225:
                        continue
                    if any(
                        x["bounds"][0] <= r["number"] <= x["bounds"][1] and x["type"] == "case"
                        for x in adjacent
                    ):
                        continue
                    data["m" + ref] = ["progress", r["text"], [ref]]
        return data

    def packet(self, ids, cutoff=None):
        obs = self.observations(ids, True)
        if cutoff:
            obs = {k: v for k, v in obs.items() if all(self.refs[r]["time"] <= cutoff for r in v[2])}
        names = sorted({r for item in obs.values() for r in item[2]}, key=self.sort_key)
        originals = []
        for r in names:
            row = self.refs[r]
            body = row["text"]
            if row["role"] in ("user", "relay") and len(body) <= 200:
                originals.append([r, local_date(row["time"]), row["role"], body])
            else:
                originals.append([r, local_date(row["time"]), row["role"]])
        return {"facts": obs, "messages": originals}

    def provenance(self, refs):
        return {
            k: {
                "entryId": self.sources[r["doc"]]["id"],
                "contentHash": self.sources[r["doc"]]["contentHash"],
                "time": r["time"],
                "role": r["role"],
                "span": [r["start"], r["end"]],
                "textHash": r["hash"],
                "event": r["event"],
            }
            for k, r in self.refs.items()
            if k in refs
        }


def validate_lines(lines, allowed):
    if not lines or not isinstance(lines, list):
        raise ValueError("invalid evidence")
    for line in lines:
        if (
            not isinstance(line, list)
            or len(line) != 2
            or not isinstance(line[0], str)
            or not line[0].strip()
            or not isinstance(line[1], list)
            or not line[1]
            or not set(line[1]) <= allowed
        ):
            raise ValueError("invalid evidence")


def bind(lines, obs):
    validate_lines(lines, set(obs))
    return [
        {
            "text": clean(text),
            "facts": list(dict.fromkeys(keys)),
            "refs": list(dict.fromkeys(ref for key in keys for ref in obs[key][2])),
        }
        for text, keys in lines
    ]
