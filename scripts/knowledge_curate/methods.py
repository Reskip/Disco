"""Propose decisions from multiple cases, then challenge each one against raw evidence."""

import argparse
import uuid
from collections import defaultdict
from pathlib import Path

from curate import all_lines
from evidence import Evidence, bind, clean, validate_lines
from extract import read
from provider import Model, digest, put
from search import Embed, cosine, lexical, pieces

DISCOVER = """请比较不同案例中决策为何改变。优先比较同样的困难却应采取不同下一步的情形，或表面领域相距很远却有相同误判的情形。不要按题名写目录，不要把几个答案拼成一个标题。找出有操作价值的不同方法，至少两个不同案例为同一方法提供非重复的依据。分别看看什么时候一个看似可接受的结果还需要下一步、推导卡住先回查哪些结构假设、不同检查实际上能支持多大的结论等。也鼓励发现别的规律。避免重复，不能把同一题的不同来源算作不同案例。只写输入有依据的内容。输入格式为编号到 [案例名, 原记录归纳]。
输出 {"ideas":[{"title":"读者会问的具体问题","rule":"初步操作建议，一句话","basis":["事实编号","事实编号"],"risk":"应该另找什么反例挑战这条建议"}]}。每种有用方法生成一个初稿，一般 3 到 5 种。每种最多选 6 个编号。宁缺毋滥。不要写空泛方法。"""

REVIEW = """你是独立复核者。输入有初稿 proposal、检索补到的事实和关键原话。每条事实是 [案例、记录、原文编号]。优先用反例检验适用条件，明确初稿缺了哪一项或过度概括在哪里，再写一篇可以指导下次行动的短方法。只把直接有依据的陈述写作事实。不要把草稿当事实。不要杜撰发生过的事。可以提出基于这些例子的下一步建议。每个操作要足够具体能执行，要能看出每个案例各增加了什么约束。引用不同案例时不要互换名字。题面已明确的约束应保留。方法应说明适用情形、判断顺序、做法何时失效，以及相关案例的具体依据。举一正一反或两种不同失败方式。一个故事的重复叙述不能互证。若方法过于泛泛或只有一个独立案例，返回 {"accept":false,"reason":"原因"}。若有用，返回 {"accept":true,"title":"准确简短的一句问题","aliases":["检索词"],"status":[["修订后的核心判断",["两个或更多不同案例的事实编号"]]],"how":[["可执行步骤或两个案例的区别",["事实编号"]]],"limits":[["具体的反例、失效条件或必要限制",["事实编号"]]],"change":["相对初稿新增的约束以及原因",["事实编号"]]}。编号只能来自 facts 的键。status 一条、how 2 到 4 条、limits 一到两条。每条一到两句话。不要堆术语。若初稿完整，change 用 null。"""


def corpus(ev, articles, focus):
    obs, group, names = {}, {}, {}
    for uid, art in articles.items():
        names[uid] = art["title"]
        for i in art["members"]:
            if ev.candidates[i]["doc"] not in focus or ev.candidates[i]["type"] != "case":
                continue
            for k, v in ev.observations([i]).items():
                key = "F" + str(len(obs) + 1)
                obs[key] = v
                group[key] = uid
    return obs, group, names


def check_ideas(obj, group):
    if not isinstance(obj["ideas"], list):
        raise ValueError("invalid evidence")
    for idea in obj["ideas"]:
        if not all(isinstance(idea[k], str) and idea[k].strip() for k in ("title", "rule", "risk")):
            raise ValueError("invalid subject")
        keys = idea["basis"]
        if (
            not isinstance(keys, list)
            or not set(keys) <= group.keys()
            or len({group[k] for k in keys}) < 2
        ):
            raise ValueError("invalid evidence")


def check_review(data, obs, group):
    if data["accept"] is False and data["reason"]:
        return
    if data["accept"] is not True or not data["title"] or not isinstance(data["aliases"], list):
        raise ValueError("invalid subject")
    for k in ("status", "how", "limits"):
        validate_lines(data[k], set(obs))
    if data["change"] is not None:
        validate_lines([data["change"]], set(obs))
    support = {group[key] for _, keys in data["status"] for key in keys}
    if len(support) < 2:
        raise ValueError("invalid evidence")


def challenge(ev, proposal, obs, group, names, embed):
    risk = proposal["risk"] + " " + proposal["rule"]
    query, *vectors = embed([risk] + [s[1] for s in obs.values()])
    subjects = set(group[k] for k in proposal["basis"])
    rank = []
    for k, v in zip(obs, vectors):
        label, txt, _ = obs[k]
        score = cosine(query, v) + 0.17 * lexical(pieces(risk), txt)
        score += 0.10 * (label in ("correction", "limit", "lesson")) + 0.06 * (group[k] in subjects)
        rank.append((score, k))
    keys = list(proposal["basis"])
    counts = defaultdict(int)
    # First seek disconfirming or qualifying evidence from the cases that
    # motivated the proposal. Then let observations from other cases compete.
    for uid in sorted(subjects):
        candidates = [
            k
            for _, k in sorted(rank, reverse=True)
            if group[k] == uid and k not in keys and obs[k][0] in ("correction", "limit", "result")
        ]
        keys.extend(candidates[:2])
        counts[uid] += len(candidates[:2])
    for _, k in sorted(rank, reverse=True):
        uid = group[k]
        if k not in keys and counts[uid] < 5:
            keys.append(k)
            counts[uid] += 1
        if len(keys) >= 21:
            break
    packet = {"proposal": proposal, "facts": {}, "originals": {}}
    for k in keys:
        _, txt, refs = obs[k]
        packet["facts"][k] = [names[group[k]], txt, refs]
        # Short direct feedback is often between two longer progress reports.
        direct = [r for r in refs if ev.refs[r]["role"] == "user" and len(ev.refs[r]["text"]) <= 240]
        for r in dict.fromkeys([refs[-1], refs[0], *direct]):
            row = ev.refs[r]
            body = row["text"]
            if len(body) > 1350:
                body = body[:550] + " […] " + body[-760:]
            packet["originals"][r] = [row["role"], body]
    return packet


def methods(work, ev, model, articles, focus, embed):
    obs, group, names = corpus(ev, articles, focus)
    if len(set(group.values())) < 2:
        return {}
    facts = {k: [names[group[k]], r[1]] for k, r in obs.items()}
    ideas = model.call("hypothesis", DISCOVER, {"facts": facts}, lambda v: check_ideas(v, group))[
        "ideas"
    ]
    result = {}
    checks = []
    for idea in ideas:
        payload = challenge(ev, idea, obs, group, names, embed)
        answer = model.call(
            "challenge", REVIEW, payload, lambda v: check_review(v, payload["facts"], group)
        )
        check = {"proposal": idea, "retrieved": list(payload["facts"]), "accepted": answer["accept"]}
        checks.append(check)
        if not answer["accept"]:
            check["reason"] = answer["reason"]
            continue
        article = {
            "kind": "method",
            "title": clean(answer["title"]),
            "aliases": list(map(clean, answer["aliases"])),
            "history": [],
        }
        for section in ("status", "how", "limits"):
            article[section] = bind(answer[section], obs)
        article["proposal"] = bind([[idea["rule"], idea["basis"]]], obs)[0]
        if answer["change"]:
            article["history"] = bind([answer["change"]], obs)
        basis = sorted(set(group[key] for row in all_lines(article) for key in row["facts"]))
        article["members"] = basis
        article["domains"] = sorted({d for m in basis for d in articles[m]["domains"]})
        article["id"] = str(uuid.uuid5(uuid.NAMESPACE_URL, digest(["induction", idea, basis])))
        for row in all_lines(article) + [article["proposal"]]:
            row["cases"] = sorted({group[k] for k in row["facts"]})
        result[article["id"]] = article
        put(work / "methods.json", result)
        print("method", len(result), len(basis), "cases", flush=True)
    put(work / "review.json", {"checks": checks, "facts": obs, "groups": group})
    put(work / "methods.json", result)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("work", type=Path)
    p.add_argument("config", type=Path)
    p.add_argument("--focus", nargs="+", required=True)
    args = p.parse_args()
    data = Evidence(args.work)
    if not set(args.focus) <= set(data.loaded):
        raise ValueError("Focus sources missing")
    cases = read(args.work / "cases.json")
    methods(
        args.work,
        data,
        Model(args.config, args.work / "cache"),
        cases,
        set(args.focus),
        Embed(args.work / "vectors", "qwen3-embedding:0.6b"),
    )
