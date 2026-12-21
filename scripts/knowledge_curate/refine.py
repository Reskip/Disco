"""Challenge proposed methods with cases missed in the first retrieval pass."""

import argparse
from pathlib import Path

from curate import all_lines
from evidence import Evidence, bind, clean
from extract import read
from provider import Model, put

COMPARE = """给你已经产生的几篇方法和一小批实际案例的完整观测目录。请寻找初次检索漏掉的重要反例、动作或判断，特别是同一案例后段改变早期判断的地方，以及能用独立证据定位结构错误的案例。不要照抄原始答案。不能只罗列类似经历。判断一个案例是否有必要的测试是：去掉它以后，会少一个操作、反例、决定或适用边界吗？请比较不同案例中的单位、关联、顺序和验收对象，找出两种曾混淆又能分别复查的环节。已经有具体正反两个决定的文章不为增加例子而改写。若仅能补充相似例子，忽略。片段格式为 事实ID 到 [案例ID,类型,内容]。
只输出 {"proposals":[{"article":"文章编号","extra":["新增事实ID"],"gap":"为什么原来的操作不够用，缺了哪一步","retain":["要保留的旧事实ID"]}]}。每篇至多一次，优先有证据的改进。不可凭空生成例子，也可返回空数组。"""

REFINE = """复核增补案。依据每项事实和原始片段写出能独立使用的方法，具体、简短，能解决下次同类问题。保留原稿的有效边界与可执行的关键判断。新例子必须贡献一个原稿未说明的条件或动作，保留两种不同的失败机制，用最小例子逐一说明错误、动作和效果。若案例属于同一题，不能把它们视作独立证明。结论对应到真实消息，不得将历史助手的说法视为独立证实，也不能把用户的完成反馈泛化。不要提内部编号。只在证据确凿且有新增操作时接受增补。不能改进则返回 {"accept":false,"reason":"原因"}。
如接受则只返回 {"accept":true,"title":"标题写成简洁具体的提问","aliases":["检索词"],"status":[["一句话直接说明要检查什么和如何决定",["不同案例的事实ID","另一个事实ID"]]],"how":[["可执行的动作及有区分度的例子",["事实ID"]]],"limits":[["什么时候不能这样做",["事实ID"]]],"change":["初稿遗漏与本次为何修订",["事实ID"]]}。how 2 至 4 条，limits 1 至 2 条，每条 100 字内。仅引用 facts 中提供的事实ID，禁用消息编号。"""


def refine(work, ev, model, methods, review):
    from methods import check_review

    obs = review["facts"]
    group = review["groups"]
    names = {"A" + str(i): key for i, key in enumerate(methods, 1)}
    labels = {uid: "C" + str(i) for i, uid in enumerate(dict.fromkeys(group.values()), 1)}
    corpus = {k: [labels[group[k]], v[0], v[1]] for k, v in obs.items()}
    prior = {}
    for tag, key in names.items():
        m = methods[key]
        prior[tag] = {"title": m["title"], "content": [[r["text"], r["facts"]] for r in all_lines(m)]}

    def validate(response):
        seen = set()
        for row in response["proposals"]:
            tag = row["article"]
            if tag not in names or tag in seen:
                raise ValueError("invalid id")
            seen.add(tag)
            if not row["extra"] or not row["gap"] or not set(row["extra"] + row["retain"]) <= obs.keys():
                raise ValueError("invalid evidence")

    candidates = model.call("scan-missed", COMPARE, {"methods": prior, "facts": corpus}, validate)[
        "proposals"
    ]
    revisions = {}
    for proposal in candidates:
        tag = proposal["article"]
        uid = names[tag]
        m = methods[uid]
        old = list(dict.fromkeys(f for r in all_lines(m) for f in r["facts"]))
        additions = list(dict.fromkeys(x for x in proposal["extra"] if x not in old))
        if not additions:
            continue
        keys = list(dict.fromkeys(additions + proposal["retain"] + old))
        packet = {
            "prior": prior[tag],
            "proposal": proposal,
            "facts": {k: obs[k] for k in keys},
            "originals": {},
        }
        for k in keys:
            for ref in obs[k][2]:
                row = ev.refs[ref]
                text = row["text"]
                if len(text) > 1200:
                    text = text[:650] + " […] " + text[-500:]
                packet["originals"][ref] = [row["role"], text]

        def check(answer):
            check_review(answer, packet["facts"], group)
            if answer["accept"]:
                cited = {i for p in ("status", "how", "limits") for _, ids in answer[p] for i in ids}
                if not set(additions) & cited or not answer["change"]:
                    raise ValueError("invalid evidence")

        reply = model.call("revise-method", REFINE, packet, check)
        if not reply["accept"]:
            continue
        revised = {
            **m,
            "title": clean(reply["title"]),
            "aliases": list(dict.fromkeys([*map(clean, reply["aliases"]), *m["aliases"]])),
        }
        for section in ("status", "how", "limits"):
            revised[section] = bind(reply[section], obs)
        revised["history"] = m["history"] + bind([reply["change"]], obs)
        for row in all_lines(revised):
            row["cases"] = sorted({group[k] for k in row["facts"]})
        revised["members"] = sorted({c for r in all_lines(revised) for c in r["cases"]})
        revised["domains"] = sorted(
            {d for cid in revised["members"] for d in read(work / "cases.json")[cid]["domains"]}
        )
        revisions[uid] = {"before": m, "added": additions, "after": revised}
        print("amended", tag, revised["title"], flush=True)
    result = {k: revisions[k]["after"] if k in revisions else m for k, m in methods.items()}
    return result, {"suggestions": candidates, "revisions": revisions}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("work", type=Path)
    p.add_argument("config", type=Path)
    args = p.parse_args()
    base = args.work / "first-methods.json"
    if not base.exists():
        put(base, read(args.work / "methods.json"))
    updated, details = refine(
        args.work,
        Evidence(args.work),
        Model(args.config, args.work / "cache"),
        read(base),
        read(args.work / "review.json"),
    )
    put(args.work / "refinements.json", details)
    put(args.work / "methods.json", updated)
