"""Build a local, portable reading copy. No provider, access token or network needed."""

import argparse
import json
import re
from collections import Counter
from pathlib import Path

from curate import all_lines, basic
from evidence import Evidence, clean, local_date
from extract import read
from provider import put
from search import linked_examples, with_context


def plain(text):
    text = clean(text)
    text = re.sub(r"\[([^\[\]\n]{1,120})\]\((?:[^)\n]+)\)", r"\1", text)
    text = re.sub(r"https?://[^\s)\]>]+", "[链接]", text)
    text = re.sub(r"(?:^|[\s(\[])(?:/Users/|/home/|/mnt/|\\\\)[^\s)\]]+", " [路径]", text)
    text = re.sub(r"(?<!\d)\d{9,}(?!\d)|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{20,}\b", "[编号]", text)
    text = re.sub(r"</?[a-zA-Z_][\w-]*(?:\s[^>\n]{0,180})?>", " ", text)
    text = re.sub(r"(?<!\w)\[\[已(?:隐藏|隐去)\]\)?", "[已隐去]", text)
    text = re.sub(r"\x60{1,3}|\*\*", "", text)
    text = re.sub(r"[\t ]+", " ", text)
    return text.strip()


def md(s):
    return (
        plain(s)
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("[", "\\[")
        .replace("]", "\\]")
        .replace("\n", " ")
    )


def source_link(ref):
    if not re.fullmatch(r"kb_[a-f0-9]{64}", ref["entryId"]):
        raise ValueError("Invalid primary entry")
    start, end = ref["span"]
    return (f"[打开 Disco 归档](http://127.0.0.1:3030/knowledge?entry={ref['entryId']})"
            f" · 版本 `{ref['contentHash'][:10]}` · 原文位置 {start}–{end}")


def file(path, text):
    path.write_text(text.strip() + "\n", encoding="utf-8", newline="\n")


def filename(a):
    readable = re.sub(r"[^a-zA-Z0-9\u3400-\u9fff]+", "-", a["title"]).strip("-")[:44].rstrip("-")
    prefix = "方法" if a["kind"] == "method" else "案例"
    return prefix + "-" + readable + "-" + a["id"][:8] + ".md"


def render_versions(replay, refs):
    s = [
        "# 同一个问题，三次更新",
        "",
        replay["title"],
        "",
        "三次只传入当时新增的一条原文和上一版。首次调用看不到后面的解题表和完成反馈。另有一篇阅读稿汇合了其他资料。",
        "",
    ]
    labels = dict(status="进度", how="推导", limits="待验证")
    for v in replay["versions"]:
        s.extend(
            [
                f"## 第 {v['revision']} 版 · {v['time']} 北京时间",
                "",
                "本次改动为" + "、".join(labels[x] for x in v["changed"]) + "。原始消息 " + v["ref"],
                "",
            ]
        )
        for k, label in labels.items():
            for row in v["content"][k]:
                s.append("- **" + label + "**　" + md(row["text"]) + "　" + "、".join(row["refs"]))
        s.extend(["", source_link(refs[v["ref"]]), ""])
    for ref, table in replay["tables"].items():
        s.extend(
            [
                "## 按原表逐行复算",
                "",
                f"{ref}　{source_link(refs[ref])}",
                "",
                "将每行两列左对齐，取唯一相同位置的相同字母。星号代表反推项。",
                "",
                f"全表为 **{table['full']}**，去掉星标输入后为 **{table['partial']}**。复算只验证给定输入能否推出这些字母，不能证明反推输入本身。",
                "",
            ]
        )
    s.extend(
        [
            "## 重放检查",
            "",
            f"文章 ID 为 {replay['article']}。顺序导入、倒序导入、重复三次经去重和时间排序后，修订内容哈希有 {len(set(replay['variants'].values()))} 个不同值。",
        ]
    )
    return "\n".join(s)


def render_article(a, refs, files, articles):
    names = {
        "status": "判断" if a["kind"] == "method" else "当前记录",
        "how": "如何判断" if a["kind"] == "method" else "关键依据与做法",
        "limits": "适用边界与尚未验证的部分",
        "history": "初稿如何修订" if a["kind"] == "method" else "旧判断与修正",
    }
    s = ["# " + md(a["title"]), "", a["info"] + "　·　离线试读", ""]
    cited = []

    def line(x):
        for ref in x["refs"]:
            if ref not in cited:
                cited.append(ref)
        return (
            "- "
            + md(x["text"])
            + "　"
            + " ".join(f"[{r}](#ref-{r.lower().replace('.', '-')})" for r in x["refs"])
        )

    for k, n in names.items():
        if not a[k] and not (k == "history" and "proposal" in a):
            continue
        s += ["## " + n, ""]
        if k == "history" and "proposal" in a:
            s += ["**初稿**", "", line(a["proposal"]), "", "**复核**", ""]
        for row in a[k]:
            s.extend([line(row), ""])
    if a["kind"] == "method":
        s += ["## 对照案例", ""]
        for key in a["members"]:
            if key in files:
                s.append(f"- [{md(articles[key]['title'])}]({files[key]})")
                for row in a.get("examples", []):
                    if row["case"] == key:
                        s.append("  " + line(row))
    s += [
        "",
        "## 来源引用",
        "",
        "时间为北京时间。链接指向宿主机当前归档，可能与引用版本不同。原文位置以 UTF-16 计，完整校验值见来源定位文件。",
        "",
    ]
    for ref in cited:
        v = refs[ref]
        s.extend(
            [
                f'<a id="ref-{ref.lower().replace(".", "-")}"></a>',
                f"**{ref}　{v['role']}　{v['time']}**",
                "",
                source_link(v),
                "",
            ]
        )
    s += ["[返回目录](../阅读目录.md)"]
    return "\n".join(s)


def export(work, out):
    ev = Evidence(work)
    if len(ev.loaded) != len(ev.sources):
        raise ValueError("Incomplete extraction")
    cases = read(work / "cases.json")
    methods = read(work / "methods.json")
    replay = read(work / "replay.json")
    # Existing work folders may still store the original two columns.
    replay["tables"] = {
        r: {key: t[key] for key in ("full", "partial", "match")}
        for r, t in replay["tables"].items()
    }
    aside = read(work / "aside.json")
    if not cases or not methods:
        raise ValueError("No tested material")
    articles = {}
    for uid, a in methods.items():
        articles[uid] = {
            **a,
            "examples": linked_examples(a, cases),
            "info": f"{len(a['members'])} 个案例对照",
        }
    related = Counter(k for m in methods.values() for k in m["members"])
    for uid, a in sorted(
        cases.items(), key=lambda t: (-related[t[0]], -len(t[1]["members"]), t[1]["title"])
    ):
        count = len({ev.candidates[k]["doc"] for k in a["members"]})
        note = (
            f"{count} 份资料"
            if count > 1
            else "、".join(sorted({ev.candidates[k]["doc"] for k in a["members"]}))
        )
        articles[uid] = {**with_context(a, ev), "info": note}
    for k, reason in aside.items():
        if reason == "fragment":
            a = basic(ev, ev.candidates[k]["subject"], [k])
            articles[k] = {**a, "kind": "fragment", "id": k, "info": k.split("-")[0] + " · 未成文"}
    citations = set(replay["tables"])
    for a in articles.values():
        a["title"] = plain(a["title"])
        a["aliases"] = [plain(s) for s in a["aliases"]]
        for row in all_lines(a) + ([a["proposal"]] if "proposal" in a else []) + a.get("examples", []):
            row["text"] = plain(row["text"])
            citations.update(row["refs"])
    for v in replay["versions"]:
        for k in ("status", "how", "limits"):
            for row in v["content"][k]:
                citations.update(row["refs"])
        citations.add(v["ref"])
    refs = {}
    anchors = ev.provenance(citations)
    role = {"assistant": "助手", "user": "用户", "document": "文档", "relay": "转述"}
    for r in sorted(citations, key=ev.sort_key):
        v = ev.refs[r]
        refs[r] = {**anchors[r], "role": role[v["role"]], "time": local_date(v["time"])}
    paths = {uid: filename(a) for uid, a in articles.items() if a["kind"] != "fragment"}
    if len(set(paths.values())) != len(paths):
        raise ValueError("Duplicate export file name")
    folder = out / "文章"
    folder.mkdir(parents=True, exist_ok=True)
    index = [
        "# Disco 知识试读",
        "",
        f"本轮使用 {len(ev.loaded)} 份资料，生成 {len(methods)} 条方法候选、{len(cases)} 篇案例。另有 {len(articles) - len(paths)} 条简记。",
        "",
        "先读 [同一道题的三次修订](修订记录.md) 或 [离线阅读页](知识试读.html)。阅读页支持本地关键词搜索，不联网。验收另用本机向量检索。",
        "",
        "正文为自动整理的候选稿。依据仅保存引用，查看原文需在宿主机登录有权读取归档的 Disco 账号。",
        "",
        "## 方法",
        "",
    ]
    for uid, name in paths.items():
        a = articles[uid]
        file(folder / name, render_article(a, refs, paths, articles))
        if a["kind"] == "method":
            index.extend([f"- [{md(a['title'])}](文章/{name})", "  " + md(a["status"][0]["text"]), ""])
    index += ["## 案例", ""]
    for uid in paths:
        a = articles[uid]
        if a["kind"] == "case":
            index.append(f"- [{md(a['title'])}](文章/{paths[uid]})　{a['info']}")
    file(out / "阅读目录.md", "\n".join(index))
    put(out / "文章索引.json", paths)
    file(out / "修订记录.md", render_versions(replay, refs))
    put(
        out / "来源定位.json",
        {
            "format": "UTF-16 [start,end), SHA-256 of UTF-8, time UTC",
            "sources": {
                k: {"id": v["id"], "contentHash": v["contentHash"], "kind": v["kind"]}
                for k, v in ev.sources.items()
            },
            "citations": anchors,
            "articleSources": {
                uid: {
                    "title": a["title"],
                    "refs": sorted(
                        {
                            r
                            for line in all_lines(a)
                            + ([a["proposal"]] if "proposal" in a else [])
                            + a.get("examples", [])
                            for r in line["refs"]
                        }
                    ),
                }
                for uid, a in articles.items()
            },
        },
    )
    put(out / "版本记录.json", replay)
    data = json.dumps(
        dict(articles=articles, refs=refs, replay=replay), ensure_ascii=False, separators=(",", ":")
    )
    template = Path(__file__).with_name("reader.html").read_text("utf-8")
    file(
        out / "知识试读.html",
        template.replace(
            '"__PAYLOAD__"', data.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
        ),
    )
    print("documents", len(paths), "fragments", len(articles) - len(paths), "cited", len(refs))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("work", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if Path(__file__).resolve().parents[2] in args.output.resolve().parents:
        raise ValueError("Keep private artifacts outside the checkout")
    if args.output.exists() and any(args.output.iterdir()):
        raise ValueError("Choose an empty destination to protect prior exports and personal edits")
    export(args.work, args.output)
