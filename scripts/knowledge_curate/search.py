"""Scoped local retrieval over portable articles. No external index or cloud API."""

import json
import math
import re
import urllib.request

from evidence import local_date
from provider import digest, put


def pieces(s):
    tokens = set(re.findall(r"(?<![0-9.])\d+(?:\.\d+){2,}(?![0-9.])", s))
    for part in re.findall(r"[a-z0-9]+|[\u3400-\u9fff]+", s.casefold().replace(",", "")):
        if part.isascii():
            tokens.add(part)
        elif len(part) > 1:
            tokens.update(part[j : j + 2] for j in range(len(part) - 1))
    return tokens - set(
        "最后 为什么 怎么 如何 这个 那个 当时 之前 具体 结果 是什么 什么 哪个 什么 可以 了吗 还是 已经 有没有 现在 的是 的话 哪些 确定 只有 那个 这道 应该 能不 这次".split()
    )


def with_context(art, ev):
    """Recover repeated product names in the lead-in without adding claims.

    Only use two consecutive messages from the same document, within a gap
    that no other subject occupies. This is a search alias, not a citation.
    """
    if art.get("kind") != "case" or not art.get("members"):
        return art
    extra = set()
    for key in art["members"]:
        item = ev.candidates[key]
        code, n = item["doc"], item["bounds"][0]
        if n < 3 or any(
            other["doc"] == code and other["bounds"][0] < n and other["bounds"][1] >= n - 2
            for i, other in ev.candidates.items()
            if i not in art["members"]
        ):
            continue
        rows = [ev.refs[code + "." + str(j)] for j in (n - 2, n - 1)]
        if any(r["role"] not in ("assistant", "user") for r in rows):
            continue
        names = [
            set(
                re.findall(
                    r"(?<![a-zA-Z])([A-Z][a-zA-Z0-9]{1,14}\s+[\u3400-\u9fff]{2})", r["text"][:155]
                )
            )
            for r in rows
        ]
        extra.update(set.intersection(*names))
    if not extra:
        return art
    return {**art, "aliases": list(dict.fromkeys([*art["aliases"], *sorted(extra)]))}


def lexical(q, doc):
    if not q:
        return 0
    return len(q & pieces(doc)) / len(q)


def cosine(x, y):
    return sum(a * b for a, b in zip(x, y))


class Embed:
    def __init__(self, cache, model):
        self.model = model
        self.cache = cache
        self.cache.mkdir(exist_ok=True)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def __call__(self, texts):
        paths = [self.cache / (digest([self.model, t]) + ".json") for t in texts]
        missing = {p: t for p, t in zip(paths, texts) if not p.exists()}
        items = list(missing)
        for i in range(0, len(items), 8):
            batch = items[i : i + 8]
            req = urllib.request.Request(
                "http://127.0.0.1:11434/api/embed",
                json.dumps(
                    {"model": self.model, "input": [missing[p] for p in batch], "truncate": False}
                ).encode(),
                headers={"Content-Type": "application/json"},
            )
            with self.opener.open(req, timeout=60) as res:
                values = json.load(res)["embeddings"]
            if len(values) != len(batch):
                raise ValueError("Incomplete vector response")
            for p, v in zip(batch, values):
                norm = math.sqrt(sum(n * n for n in v))
                if not math.isfinite(norm) or not norm:
                    raise ValueError("Invalid embedding")
                put(p, [float(f"{n / norm:.7f}") for n in v])
        return [json.loads(p.read_text("utf-8")) for p in paths]


def flatten(article):
    return [line for section in ("status", "how", "limits", "history") for line in article[section]]


def slim(article, allowed):
    out = {k: article[k] for k in ("id", "title", "kind")}
    for section in ("status", "how", "limits", "history"):
        out[section] = [
            line for line in article[section] if line["refs"] and all(r in allowed for r in line["refs"])
        ]
    if not flatten(out):
        return None
    if len(flatten(out)) != len(flatten(article)):
        # Even a generated title or alias may contain information from a different source.
        out["title"] = "所选资料片段"
        out["aliases"] = []
    else:
        out["aliases"] = article["aliases"]
    return out


def query_topic(query, restricted):
    if restricted and re.match(r"^(?:限定在|仅限|只限|仅从|只从)", query):
        return re.split("[，,。]", query, maxsplit=1)[-1]
    return query


def scope_terms(query):
    """Suppress generic question framing before testing an explicit source restriction."""
    question = re.sub(
        r"(?:能否|有没有|能不能|可以|是否|有记录|已经|现在|后来|能)?(?:说明|证实|验证|表明|证明|显示|确认|完成|做完)|整题|了吗|了么",
        " ",
        query,
    )
    return pieces(question)


def intent_terms(query):
    # Distinguish the scope of evidence from asking how to keep advancing a task.
    if re.search("程度|范围|覆盖|足以|验证到|查到哪|能说|能证明|是否充分|检查到|完整性|证明了", query):
        return pieces("已检查对象 未检查项 证据 覆盖范围 完成标准 验收 目标")
    return set()


def summary(article):
    return " ".join([article["title"], *article["aliases"], *(l["text"] for l in flatten(article))])


def linked_examples(article, articles):
    """For each action expose the resolution of the cited case, even when it
    occurred later than the evidence for the original failure."""
    if article["kind"] != "method":
        return []
    seen = set()
    examples = []
    for action in article["how"]:
        for key in action.get("cases", []):
            if key in seen or key not in articles:
                continue
            case = articles[key]
            seen.add(key)
            terms = pieces(action["text"])
            lines = case["how"] + case["status"]
            if not lines:
                continue
            selected = max(lines, key=lambda x: lexical(terms, x["text"]))
            # Include the actual operation, not just a row of a table or the final word.
            for line in [*case["how"][:1], selected]:
                if not any(v["text"] == line["text"] for v in examples):
                    examples.append({**line, "case": key, "title": case["title"]})
    return examples


def quote_intent(query):
    return bool(
        known_dates(query) or re.search("原话|当时.{0,6}怎么说|具体怎么说|原文|哪条消息|几点", query)
    )


def known_dates(query):
    result = re.search(r"(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})[:：](\d{2}))?", query)
    if not result:
        return ""
    m, d, h, t = result.groups()
    return f"-{int(m):02d}-{int(d):02d}" + (f" {int(h):02d}:{t}" if h else "")


class Index:
    def __init__(self, articles, evidence, embed=None):
        self.articles = {k: with_context(a, evidence) for k, a in articles.items()}
        self.ev = evidence
        self.embed = embed
        self.degraded = False
        self._paragraphs = {}
        self.used = {r for a in articles.values() for l in flatten(a) for r in l["refs"]}
        if self.used - set(evidence.refs):
            raise ValueError("Unresolved citation")

    def originals(self, query, allowed, limit):
        terms = pieces(query)
        stamp = known_dates(query)
        subject = re.findall(r"[A-Za-z]{2,}(?:\s*\d+)?", query.casefold())
        user = bool(re.search("我|用户", query))
        out = []
        for k, row in self.ev.refs.items():
            if k not in allowed:
                continue
            date = local_date(row["time"])
            if stamp and stamp not in date:
                continue
            body = row["text"]
            relevance = lexical(terms, body)
            if not relevance and not stamp:
                continue
            role = row["role"]
            if user and role != "user":
                continue
            match = "".join(body.lower().split())
            relevance += 0.40 * any("".join(s.split()) in match for s in subject)
            relevance += 0.22 * bool(
                re.search("完成|做完|已通过|解完", query) and re.search("完成|做完|已通过|解完", body)
            )
            relevance += 0.25 * bool(stamp)
            relevance += 0.15 * (k in self.used)
            relevance += 0.08 * (len(body) < 250)
            out.append(
                (
                    relevance,
                    dict(
                        id=k,
                        title=date + " · " + role,
                        kind="original",
                        status=[{"refs": [k], "text": body}],
                        how=[],
                        limits=[],
                        history=[],
                    ),
                )
            )
        return sorted(out, key=lambda item: (-item[0], item[1]["id"]))[:limit]

    def find(self, query, only=None, limit=5):
        query = query_topic(query, only is not None)
        terms = pieces(query)
        allowed = {k for k, r in self.ev.refs.items() if only is None or r["doc"] in only}
        if not allowed:
            return []
        if quote_intent(query):
            return self.originals(query, allowed, limit)
        # Never surface a cross-source draft stripped of just some citations.
        # Rebuild scoped projections directly from that document's own observations.
        pool = self.articles.values()
        if only is not None:
            from curate import basic

            def projections():
                emitted = set()
                for a in self.articles.values():
                    if a["kind"] != "case":
                        continue
                    keys = [k for k in a["members"] if self.ev.candidates[k]["doc"] in only]
                    if not keys:
                        continue
                    # Regenerate the title and body solely from in-range records.
                    title = " · ".join(dict.fromkeys(self.ev.candidates[k]["subject"] for k in keys))
                    if len(keys) == len(a["members"]):
                        yield a
                    else:
                        local = basic(self.ev, title, keys)
                        local["aliases"] = list(
                            dict.fromkeys(x for k in keys for x in self.ev.candidates[k]["aliases"])
                        )
                        yield {**local, "id": "+".join(keys)}
                    emitted.update(keys)
                for key, v in self.ev.candidates.items():
                    if v["doc"] in only and key not in emitted:
                        a = basic(self.ev, v["subject"], [key])
                        if v["type"] == "plan":
                            a["title"] = "计划记录 · " + a["title"]
                        yield {**a, "id": key}

            pool = projections()
        candidates = [slim(a, allowed) for a in pool]
        candidates = [a for a in candidates if a]
        if not candidates:
            return []
        bodies = [summary(a) for a in candidates]
        semantic = [0.0] * len(bodies)
        section_scores = {}
        if self.embed:
            texts = [t[:1400] for t in bodies]
            try:
                q, *vectors = self.embed([query] + texts)
                if len(vectors) != len(texts) or not q or any(len(x) != len(q) for x in vectors):
                    raise ValueError("Invalid vector response")
                semantic = [cosine(q, x) for x in vectors]
                if only is None:
                    # Restricted queries never reuse embeddings derived from other documents.
                    if not self._paragraphs:
                        lines = [
                            (a["id"], l["text"])
                            for a in candidates
                            if len(flatten(a)) >= 5
                            for l in flatten(a)
                        ]
                        vectors = self.embed([line for _, line in lines]) if lines else []
                        if len(lines) != len(vectors):
                            raise ValueError("Missing paragraph vector")
                        self._paragraphs = {
                            str(i): (key, line, v)
                            for i, ((key, line), v) in enumerate(zip(lines, vectors))
                        }
                    for key, line, vec in self._paragraphs.values():
                        relevance = cosine(q, vec) + 0.27 * lexical(terms, line)
                        section_scores[key] = max(relevance, section_scores.get(key, 0))
            except (OSError, ValueError, KeyError, TypeError):
                self.degraded = True
        method = bool(
            re.search(
                "方法|如何|怎么判断|先检查|哪两|哪几|什么情况下|怎么办|该不该|怎样避免|能说|通用|怎样判断",
                query,
            )
        )
        out = []
        identifiers = {t for t in terms if t.isascii() and len(t) >= 2}
        doc_terms = [pieces(t) for t in bodies]
        matching = terms & set().union(*doc_terms) - {
            "案例",
            "资料",
            "帮我",
            "想找",
            "找到",
            "说说",
            "一个",
            "有个",
            "怎么",
            "感觉",
            "如何",
            "方法",
        }
        frequency = {t: sum(t in d for d in doc_terms) for t in matching}
        rarity = {t: math.log((len(doc_terms) + 1) / (f + 1)) for t, f in frequency.items()}
        weights = {
            t: math.log((len(candidates) + 1) / (1 + sum(t in d for d in doc_terms)))
            for t in identifiers
        }
        for art, text, cos, tokens in zip(candidates, bodies, semantic, doc_terms):
            exact = lexical(terms, art["title"] + " " + " ".join(art["aliases"]))
            body = max(lexical(terms, line["text"]) for line in flatten(art))
            # Rare exact identifiers (product versions, acronyms or quantities)
            # should not lose to a document that merely discusses similar words.
            bonus = sum(weights[t] for t in identifiers & tokens) / max(1, len(identifiers))
            if any(t.count(".") >= 2 for t in identifiers & tokens):
                bonus += 3
            score = (
                cos + 0.29 * exact + 0.32 * body + 0.16 * lexical(terms, text) + min(0.37, bonus * 0.09)
            )
            if art["kind"] != "case":
                score += 0.17 if method else -0.13
            elif not method and identifiers & tokens:
                # A named object points to its case before derivative methods.
                score += 0.12
            if art["kind"] == "method" and method:
                score += 0.25 * lexical(intent_terms(query), text)
                score += 0.36 * lexical(
                    intent_terms(query), art["title"] + " " + " ".join(art["aliases"])
                )
            if only is None:
                # A vague method question can have a single, accidental keyword
                # match in an example. Prefer the article-level decision there.
                if not intent_terms(query) and not identifiers:
                    score += 0.72 * max(0, section_scores.get(art["id"], 0) - 0.37)
                if len(matching) >= 3 and len(matching & tokens) >= 2 and not identifiers:
                    score += (
                        0.27 * sum(rarity[t] for t in matching & tokens) / max(1, sum(rarity.values()))
                    )
                if art["kind"] == "method" and re.search(
                    "怎么|怎样|如何|哪两|先检查|什么方法|能说|怎么办|哪几", query
                ):
                    score += 0.18
            topic = scope_terms(query) if only is not None else set()
            if only is not None and topic and not topic & tokens and cos < 0.66:
                continue
            if (
                (only is None and (cos > 0 or body > 0 or exact > 0))
                or body >= 0.12
                or exact >= 0.12
                or cos > 0.60
            ):
                out.append((score, art))
        ranked = sorted(out, key=lambda x: (-x[0], x[1]["id"]))[:limit]
        if only is None:
            for _, a in ranked:
                if a["kind"] == "method":
                    a["how"] = [*a["how"], *linked_examples(a, self.articles)]
        return ranked
