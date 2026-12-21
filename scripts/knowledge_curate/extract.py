"""Select independent questions and bind each observation to immutable source messages."""

import argparse
import json
import re
import subprocess
import time
from pathlib import Path

from provider import Model, digest, put

HEADER = re.compile(r"^## (user|assistant) · (\d{4}-\d\d-\d\dT[^\r\n ]+)\s*$", re.M)
DELEGATED = re.compile(
    r"<(?:codex_delegation|subagent_notification|agent_message|inter_agent_message|codex_message|agent_notification)\b|^\s*Message Type: (?:MESSAGE|FINAL_ANSWER)",
    re.I,
)
PRIVATE = re.compile(
    r'(?i)(?:(?<![a-z])[a-z]:[/\\][^\s\x60"<>]+|(?:https?://[^\s?]+\?)[^\s)]+|(?:sk-[a-zA-Z0-9_-]{12,})|(?:Bearer\s+[a-zA-Z0-9_.-]{12,})|(?:(?:api[_-]?key|access[_-]?token|password|secret|cookie)\s*[=:]\s*\S+))'
)
EXTRACT = """请从同一份原始资料中识别独立任务对象，按问题拆分；同一问题跨段落则合并为一项。资料可能为长对话的一部分。每项只讲一个对象，一道独立小题与后续新讨论的另一道题必须分开。也不要把同一题的步骤拆成多个主题。编辑规划、如何整理资料的讨论不作解法或事实依据，归类为 plan。仅有问候、操作过程、信息不足的猜测不要成文。以正文为准，不要用标题套住后续话题。
输入 rows 是 [序号,发言身份,正文]。relay 为委派、转述或其他代理消息，不当作用户亲自确认。每个可核实的判断写一条简洁独立的观测。逐项保留重要中间记录、最终用户原话的含义、解法步骤、适用范围、错误路线、纠错、待核实项及可复用方法，不得用事后信息改写早期状态。证据编号指向直接包含依据的消息，可附多条，绝不能跨入其他话题。不要泛化或自行补步骤。大批清单可按一份资料综述，不把罗列过的词当新成果。简短回答也有价值。
返回 {"items":[{"subject":"通用称呼或作品/项目内的准确题名","scope":"赛事或项目和版本","domain":"解谜等领域","aliases":["别称/特征词"],"type":"case 或 plan 或 reference","facts":[["state 或 result 或 step 或 limit 或 correction 或 lesson 或 progress","一项有用的陈述，保留具体值、条件、推断归属与口径",[原始消息序号整数]]]}]}。type 与各事实标签仅填对应英文枚举。短反馈也要单独标 state 或 result，写明确认对象和反馈者。重要经验保留反例和修正前后的判断。每项通常 3 至 12 条，清单保留关键结论。没有可用信息返回 {"items":[]}。"""


def read(path):
    return json.loads(path.read_text("utf-8-sig"))


def utf16(s):
    return len(s.encode("utf-16-le")) // 2


def resolve_pins(pins):
    # The host bridge validates ownership, historical status and the version of
    # every page. The caller supplies the host config outside the work folder.
    request = {"sources": [
        {**pin, "entryId": pin["id"]} for pin in pins
    ]}
    response = subprocess.run(
        ["node", str(Path(__file__).with_name("snapshot.mjs")), "--resolve"],
        input=json.dumps(request).encode(), capture_output=True, check=False,
    )
    if response.returncode:
        raise ValueError(
            "Cannot resolve pinned sources. Check DISCO_KNOWLEDGE_HOST_CONFIG, access, deletion and versions"
        )
    return json.loads(response.stdout)


def load_sources(folder, resolve=resolve_pins):
    ready = read(folder / "ready.json")
    if "format" in ready:
        if ready["format"] != "references-v1":
            raise ValueError("Unknown source format")
        pins = []
        fields = ("code", "id", "kind", "contentHash", "charsUtf16")
        for path in sorted(folder.glob("S*.json"), key=lambda p: p.stem):
            pin = read(path)
            if set(pin) != set(fields) or pin["code"] != path.stem:
                raise ValueError("Invalid source reference")
            pins.append(pin)
        checksum = digest("".join(
            json.dumps([p[k] for k in fields], separators=(",", ":")) for p in pins
        ))
        if len(pins) != ready["count"] or checksum != ready["digest"]:
            raise ValueError("Incomplete or changed references")
        resolved = resolve(pins)
        result = {}
        for pin in sorted(pins, key=lambda p: int(p["code"][1:])):
            text = resolved.get(pin["code"])
            if (not isinstance(text, str) or utf16(text) != pin["charsUtf16"]
                    or digest(text) != pin["contentHash"]):
                raise ValueError("Source removed or changed")
            result[pin["code"]] = {**pin, "body": text}
        return result
    # Read old work directories without changing the user's historical copies.
    result = {}
    for path in sorted(folder.glob("S*.json"), key=lambda p: int(p.stem[1:])):
        src = read(path)
        if digest(src["body"]) != src["contentHash"] or src["code"] != path.stem:
            raise ValueError("Snapshot changed")
        result[path.stem] = src
    if (
        len(result) != ready["count"]
        or digest("".join(s["id"] + s["contentHash"] for s in result.values())) != ready["digest"]
    ):
        raise ValueError("Incomplete or reordered snapshot")
    return result


def segments(source):
    body = source["body"]
    headers = list(HEADER.finditer(body)) if source["kind"] == "conversation" else []
    end = body.rfind("\n## 附件归档说明")
    if end < 0 or not headers or end < headers[-1].end():
        end = len(body)
    if headers:
        bounds = [
            (h.end(), headers[i + 1].start() if i + 1 < len(headers) else end, h[1], h[2])
            for i, h in enumerate(headers)
        ]
    else:
        starts = [0] + [m.start() for m in re.finditer("(?m)^#{1,4} ", body) if m.start()]
        bounds = [(a, b, "document", "") for a, b in zip(starts, starts[1:] + [end])]
    rows = {}
    cursor = offset = 0
    for start, stop, role, when in bounds:
        msg = body[start:stop]
        start += len(msg) - len(msg.lstrip())
        msg = msg.strip()
        if DELEGATED.search(msg) or (role == "user" and re.match(r"^\s*<[^>]+>", msg)):
            role = "relay"
        for pos in range(0, len(msg), 12000):
            part = msg[pos : pos + 12000]
            offset += utf16(body[cursor : start + pos])
            cursor = start + pos
            rows[len(rows) + 1] = dict(
                role=role,
                time=when,
                start=offset,
                end=offset + utf16(part),
                hash=digest(part),
                text=PRIVATE.sub("[已隐藏]", part),
            )
    return rows


def batches(rows, limit=47000):
    block, used = [], 0
    for i, r in rows.items():
        if block and used + len(r["text"]) > limit:
            yield block
            block = block[-2:]
            used = sum(len(row[2]) for row in block)
        block.append([i, r["role"], r["text"]])
        used += len(r["text"])
    if block:
        yield block


def validate(data, allowed):
    if not isinstance(data["items"], list):
        raise ValueError("items")
    for item in data["items"]:
        if (
            not all(isinstance(item[k], str) for k in ("subject", "domain", "scope"))
            or not item["subject"].strip()
        ):
            raise ValueError("invalid subject")
        if (
            item["type"] not in ("case", "plan", "reference")
            or not isinstance(item["aliases"], list)
            or not all(isinstance(s, str) for s in item["aliases"])
            or not isinstance(item["facts"], list)
        ):
            raise ValueError("invalid case type")
        for label, text, refs in item["facts"]:
            if label not in ("state", "result", "step", "limit", "correction", "lesson", "progress"):
                raise ValueError("invalid fact")
            if (
                not isinstance(text, str)
                or not text
                or not isinstance(refs, list)
                or not refs
                or any(type(i) is not int for i in refs)
                or not set(refs) <= allowed
            ):
                raise ValueError("invalid evidence")


def extract_block(model, block):
    hint = "每个主题提炼核心证据和结论，不写过程日志。每个主题优先保留 4 至 8 个最高价值的判断。不要用英文枚举以外的标签。"
    try:
        return model.call(
            "extract", EXTRACT + hint, {"rows": block}, lambda v: validate(v, {t[0] for t in block})
        )["items"]
    except RuntimeError as exc:
        if len(block) < 10 or "SUMMARY_" in str(exc):
            raise
        pivot = len(block) // 2
        return extract_block(model, block[:pivot]) + extract_block(model, block[pivot:])


def extract(work, model, order=()):
    sources = load_sources(work / "sources")
    (work / "extracted").mkdir(exist_ok=True)
    for code in dict.fromkeys([*order, *sources.keys()]):
        if code not in sources:
            raise ValueError("Unknown source")
        start = time.monotonic()
        src = sources[code]
        rows = segments(src)
        previous = work / "extracted" / (code + ".json")
        if previous.exists() and read(previous)["input"] == src["contentHash"]:
            validate(read(previous), set(rows))
            continue
        items = []
        for block in batches(rows, limit=24000):
            items.extend(extract_block(model, block))
        put(work / "extracted" / (code + ".json"), dict(input=src["contentHash"], items=items))
        print(
            code,
            len(rows),
            len(items),
            sum(len(k["facts"]) for k in items),
            round(time.monotonic() - start, 1),
            flush=True,
        )


def cli():
    parser = argparse.ArgumentParser()
    parser.add_argument("work", type=Path)
    parser.add_argument("config", type=Path)
    parser.add_argument("--first", nargs="*", default=[])
    return parser.parse_args()


if __name__ == "__main__":
    args = cli()
    extract(args.work, Model(args.config, args.work / "cache"), args.first)
