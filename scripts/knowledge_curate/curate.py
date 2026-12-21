"""Offline synthesis. No write path to the Disco library and no test inputs."""

import re
import uuid

from evidence import Evidence, bind, clean, validate_lines
from extract import cli, read
from provider import Model, digest, put

MATCH = """输入 candidates 每项依次为候选ID、类型、题名、范围、别名、来源链接末段、消息区间、结论样本。只输出确实需要合并的组与归档排除项。未列出的项会原样保留。把同一对象同一任务的不同阶段、切块、跨会话审计、中英文别名、选型到部署、事后经验复盘合到一起。题名可由题目链接和原始题名互证。身份由题目、对象、具体解法、作品、版本、时间决定，单靠序号、同一会话、同领域、相似答案不能合并。不同题目即便父子关系也要分开。独立的具体小题不能并到大会或上层题。汇总索引可另保留。避免用个别后期调查覆盖整题结论。纯规划、整理知识库的讨论、没有可用内容的碎片归档。
只输出 {"merge":[["合并后的简短中文题名",["候选ID","另一个ID"]]],"archive":["候选ID"]}。每个输入ID最多出现一次，保留准确题名。"""
WRITE = """按问题撰写可独立阅读的中文案例。输入 facts 为事实编号到 [属性、原记录提炼、消息编号] 的映射，messages 标明对应时间、角色，偶有原文。status 先用一两句话回答最终结果和证据性质，不能把旧未解阶段与后来完成并列为当前结论。助手提出的解读和用户随后确认进度必须分别归属。用户只确认任务完成时不要替用户确认具体词或所有步骤。限于给定资料，不从标题和当前结论倒填早期事实。遇到新旧进度数量要区分阶段数、收尾数和增量。保留关键名称、版本、条件、符号和数字。丢弃无关调查和执行流水，保留最有用的旧假设为何被替代。不要堆叠“助手报告”。具体写出可复算操作、适用范围和仍不确定的地方。禁止裸露内部编号、站外链接和身份信息。可用别名和题名，不拷贝整段原文。
返回 {"title":"准确而简洁的中文标题","aliases":["有用的检索词"],"status":[["一项当前结论",["事实编号"]]],"how":[["重要操作与依据",["事实编号"]]],"limits":[["哪些仍不确定",["事实编号"]]],"history":[["具体旧结论以及修正依据",["事实编号"]]]}。各项为独立句子和直接支持该句的事实编号列表，编号是 facts 的键，不能发明编号。status必填，其他无内容用空数组。每项 1 到 3 句，总共 4 到 9 项。"""


def check_groups(data, candidates):
    seen = set()
    for title, group in data["merge"]:
        if not title or not isinstance(group, list) or len(group) < 2 or len(set(group)) != len(group):
            raise ValueError("invalid group")
        if not set(group) <= candidates or seen.intersection(group):
            raise ValueError("invalid id")
        seen.update(group)
    if seen.intersection(data["archive"]) or not set(data["archive"]) <= candidates:
        raise ValueError("invalid group")


def group_cases(ev, model):
    names = {k for k, v in ev.candidates.items() if v["type"] != "plan" and len(v["facts"]) >= 3}

    # Observations in checklists seldom establish a separate case on their own.
    # Include them in matching only with an object or alias in common.
    def keys(i):
        v = ev.candidates[i]
        return {
            s.lower().strip() for s in [v["subject"], *v["aliases"], *v["slugs"]] if len(s.strip()) >= 4
        }

    known = set().union(*(keys(i) for i in names))
    names.update(k for k, v in ev.candidates.items() if v["type"] != "plan" and keys(k) & known)
    if not names:
        return []
    details = []
    for x in ev.index():
        if x[0] not in names:
            continue
        if len(x[-1]) == 1:
            # A name plus the final answer alone can hide homonyms.
            t = ev.facts[ev.candidates[x[0]]["facts"][0]]["text"][:100]
            if t != x[-1][0]:
                x[-1].insert(0, t)
        details.append(x)
    rules = "特别注意不同赛事、不同机制的同名题分开，配对规则与解题证据可以识别异名的同题。若版本、比赛或解法冲突，不可仅凭同名归并。"
    decisions = model.call(
        "group", MATCH + rules, {"candidates": details}, lambda d: check_groups(d, names)
    )
    used = set(decisions["archive"])
    groups = []
    for title, ids in decisions["merge"]:
        groups.append((clean(title), sorted(ids)))
        used.update(ids)
    for ident in sorted(names - used):
        if len(ev.candidates[ident]["facts"]) >= 3:
            groups.append((ev.candidates[ident]["subject"], [ident]))
    return groups


def check_article(data, facts):
    if not isinstance(data["title"], str) or not data["status"] or not isinstance(data["aliases"], list):
        raise ValueError("invalid subject")
    for name in ("status", "how", "limits", "history"):
        if not isinstance(data[name], list):
            raise ValueError("invalid evidence")
        if data[name]:
            validate_lines(data[name], set(facts))


def compose(ev, model, title, ids, cutoff=None):
    packet = ev.packet(ids, cutoff)
    if not packet["facts"]:
        raise ValueError("Empty case")
    packet["subject"] = title
    packet["topics"] = [
        [i, ev.candidates[i]["subject"], ev.candidates[i]["slugs"]]
        for i in ids
        if any(k.startswith(i + ".") for k in packet["facts"])
    ]
    # Preserve original wording for the most consequential observations.
    primary = set()
    for k, (label, txt, refs) in packet["facts"].items():
        if (label == "result" or (label == "limit" and len(refs) <= 2)) and not k.startswith("m"):
            primary.add(refs[-1])
    packet["originals"] = {r: ev.refs[r]["text"][:3200] for r in sorted(primary, key=ev.sort_key)[-12:]}
    intro = []
    for i in ids:
        item = ev.candidates[i]
        for n in range(max(item["bounds"][0] - 2, 1), item["bounds"][0]):
            r = ev.refs[item["doc"] + "." + str(n)]
            if not cutoff or r["time"] <= cutoff:
                intro.append(r["text"][:90])
    packet["nearby_for_title_only"] = intro
    guidance = "附近片段仅帮助确认产品名，若不相关忽略。不遗漏反推与已证实的区别、修正前后数字和状态。把核心方法和中间结果写清。支持当前结论的关键消息要单独引用。"
    result = model.call("compose", WRITE + guidance, packet, lambda x: check_article(x, packet["facts"]))
    return make_article(ev, ids, result, packet["facts"])


def make_article(ev, ids, result, obs):
    article = {
        "kind": "case",
        "title": clean(result["title"]),
        "aliases": list(map(clean, result["aliases"])),
        "members": ids,
        "domains": sorted(set(ev.candidates[k]["domain"] for k in ids)),
    }
    for k in ("status", "how", "limits", "history"):
        article[k] = bind(result[k], obs) if result[k] else []
    return article


def basic(ev, title, ids):
    """Single-source results can be rendered without a redundant second generation."""
    data = ev.observations(ids)
    result = {
        "title": title,
        "aliases": ev.candidates[ids[0]]["aliases"],
        "status": [],
        "how": [],
        "limits": [],
        "history": [],
    }
    seen = set()
    for key, (label, t, refs) in data.items():
        signature = re.sub(r"\W+", "", t.casefold())
        if signature in seen:
            continue
        seen.add(signature)
        section = {
            "result": "status",
            "limit": "limits",
            "progress": "history",
            "correction": "history",
        }.get(label, "how")
        result[section].append([t, [key]])
    if not result["status"]:
        pool = result["how"] or result["limits"] or result["history"]
        result["status"].append(pool.pop(-1))
    result["status"].reverse()
    if not any(v[0] == "result" for v in data.values()):
        if result["limits"]:
            result["status"], result["how"] = [result["limits"].pop()], result["status"] + result["how"]
        else:
            result["status"][0][0] = "过程记录 · " + result["status"][0][0]
    return make_article(ev, ids, result, data)


def all_lines(art):
    return [l for section in ("status", "how", "limits", "history") for l in art[section]]


def identify(ev, ids):
    anchors = []
    for i in ids:
        item = ev.candidates[i]
        anchors.append(
            (ev.sources[item["doc"]]["id"], ev.refs[item["doc"] + "." + str(item["bounds"][0])]["event"])
        )
    return str(uuid.uuid5(uuid.NAMESPACE_URL, digest(sorted(anchors))))


def identities(ev, groups, prior):
    """Preserve link targets for unambiguous continuations in this pinned selection.

    Shared source text is not enough: separate subjects can refer to the same
    message. A split or a contested merge requires a fresh identity.
    """

    def anchors(ids):
        return {
            (ev.sources[ev.candidates[i]["doc"]]["id"], ev.candidates[i]["subject"], ev.refs[r]["event"])
            for i in ids
            for f in ev.candidates[i]["facts"]
            for r in ev.facts[f]["refs"]
        }

    current = [anchors(ids) for _, ids in groups]
    before = {k: {tuple(a) for a in v} for k, v in prior.items()}
    choices = [{k for k, old in before.items() if old & group} for group in current]
    mapping = {}
    for (_, ids), group, matches in zip(groups, current, choices):
        uid = identify(ev, ids)
        if len(matches) == 1:
            prev = next(iter(matches))
            if sum(prev in c for c in choices) == 1:
                uid = prev
        if uid in mapping or (uid in before and uid not in matches):
            uid = str(uuid.uuid5(uuid.NAMESPACE_URL, digest([uid, sorted(group), ids])))
        mapping[uid] = sorted(group)
        yield tuple(ids), uid, mapping[uid]


def checked_articles(work, ev, model):
    groups = group_cases(ev, model)
    directory = work / "articles"
    directory.mkdir(exist_ok=True)
    put(work / "groups.json", groups)
    out = {}
    registry = work / "identities.json"
    old = read(registry) if registry.exists() else {}
    lookup = {members: (uid, anchors) for members, uid, anchors in identities(ev, groups, old)}
    if len({uid for uid, _ in lookup.values()}) != len(groups):
        raise ValueError("Ambiguous article identity")
    for title, ids in sorted(groups, key=lambda pair: (-len(pair[1]), -len(ev.fact_ids(pair[1])))):
        key = lookup[tuple(ids)][0]
        observations = ev.observations(ids)
        timeline = len(ev.observations(ids, True)) - len(observations) > 10
        multiple = sum(1 for kind, _, _ in observations.values() if kind == "result") > 1
        article = (
            compose(ev, model, title, ids)
            if len(ids) > 1 or timeline or (multiple and len(observations) >= 10)
            else basic(ev, title, ids)
        )
        article["id"] = key
        put(directory / (key + ".json"), article)
        out[key] = article
        print("case", key, len(ids), flush=True)
    put(work / "cases.json", out)
    put(registry, {uid: a for uid, a in lookup.values()})
    used = {i for _, ids in groups for i in ids}
    put(
        work / "aside.json",
        {
            k: ("plan" if v["type"] == "plan" else "fragment" if len(v["facts"]) < 3 else "held")
            for k, v in ev.candidates.items()
            if k not in used
        },
    )
    return out


if __name__ == "__main__":
    args = cli()
    data = Evidence(args.work, args.first or None)
    if not args.first and len(data.loaded) != len(data.sources):
        raise ValueError("Extraction incomplete")
    checked_articles(args.work, data, Model(args.config, args.work / "cache"))
