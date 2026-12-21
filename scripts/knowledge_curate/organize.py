"""Resolve cases where an amendment accidentally combines unrelated decisions."""

import argparse
from pathlib import Path

from curate import all_lines
from evidence import Evidence, bind, clean
from extract import read
from methods import check_review
from provider import Model, put

EDIT = """你为个人知识库审稿，检查这几篇方法的修订是否放错位置。同一篇方法只解决读者的一个决策。若标题需要用“并、以及”连接不同目的，优先把增补移到真正需要它的相邻方法，消除重复。按用户遇到的困难选归属，例如检查内部推导关系与判断整体完成范围应分别处理。新的方法必须保留能改变判断的具体反例和修正。不能把判断适用范围的文章写成一串无关题目。若对调有益，同时返回简化后的两篇，若无调整必要可返回空数组。请使用自然中文，提及具体案例里的关键数值或短词，先说能执行的动作，再说明代表性案例。写成用户可以直接照着做的简短文字，避免防御式的空泛保留。不要把局部事实扩大到未验证的范围。每篇 status 必须引用两个不同案例；来源为同一道题的不同记录不能互证。只能使用本次提供的 records 内的事实编号。不要提内部编号。
输出 {"updates":[{"article":"文章编号","accept":true,"title":"一句简洁提问，20字左右","aliases":["检索词"],"status":[["读者最先需要的判断和做法",["事实ID","另一个事实ID"]]],"how":[["针对一类失败的可执行检查。用短例说明为什么需要这一步。",["事实ID"]]],"limits":[["在何种情形失效，何时该停下或补验证",["事实ID"]]],"change":["相对于最初规则，新增的关键操作、边界以及原因",["事实ID"]]}]}。每篇how为2至4条，limits为1至2条，每条100字内。只返回确实需要重新分配内容的文章。"""


def organize(work, ev, model, articles, review, refinements):
    sources = review["facts"]
    groups = review["groups"]
    cases = read(work / "cases.json")
    amendments = refinements["revisions"]
    if len(amendments) < 2:
        return articles, {}
    names = {"A" + str(i): uid for i, uid in enumerate(articles, 1) if uid in amendments}
    docs = {}
    records = {}
    for tag, uid in names.items():
        a = articles[uid]
        docs[tag] = {
            "original": a["proposal"]["text"],
            "title": a["title"],
            "text": [[r["text"], r["facts"]] for r in all_lines(a)],
        }
        for k in list(
            dict.fromkeys(
                amendments[uid]["added"]
                + [key for r in all_lines(a) for key in r["facts"]]
                + [key for r in all_lines(amendments[uid]["before"]) for key in r["facts"]]
            )
        ):
            records[k] = [cases[groups[k]]["title"], sources[k][1]]

    def check(data):
        seen = set()
        for a in data["updates"]:
            if a["article"] not in names or a["article"] in seen or a.get("accept") is not True:
                raise ValueError("invalid id")
            seen.add(a["article"])
            check_review(a, records, groups)
            if not a["change"]:
                raise ValueError("invalid evidence")

    reply = model.call("organize", EDIT, {"methods": docs, "records": records}, check)
    result = dict(articles)
    history = {}
    for answer in reply["updates"]:
        uid = names[answer["article"]]
        article = articles[uid]
        revised = {
            **article,
            "title": clean(answer["title"]),
            "aliases": list(map(clean, answer["aliases"])),
        }
        for k in ("status", "how", "limits"):
            revised[k] = bind(answer[k], sources)
        revised["history"] = bind([answer["change"]], sources)
        for row in all_lines(revised):
            row["cases"] = sorted({groups[k] for k in row["facts"]})
        revised["members"] = sorted({c for r in all_lines(revised) for c in r["cases"]})
        revised["domains"] = sorted({d for cid in revised["members"] for d in cases[cid]["domains"]})
        result[uid] = revised
        history[uid] = {"before": article, "after": revised}
    return result, history


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("work", type=Path)
    p.add_argument("config", type=Path)
    args = p.parse_args()
    work = args.work
    revised = read(work / "refinements.json")
    base = read(work / "first-methods.json")
    articles = {
        uid: revised["revisions"][uid]["after"] if uid in revised["revisions"] else a
        for uid, a in base.items()
    }
    updated, history = organize(
        work,
        Evidence(work),
        Model(args.config, work / "cache"),
        articles,
        read(work / "review.json"),
        revised,
    )
    put(work / "ownership.json", history)
    put(work / "methods.json", updated)
    for a in updated.values():
        print(a["title"])
