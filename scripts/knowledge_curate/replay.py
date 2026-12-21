"""Replay a sequence of primary messages, with no access to later text in earlier revisions."""

import argparse
import json
import re
import sqlite3
from pathlib import Path

from evidence import Evidence, bind, local_date, validate_lines
from extract import read
from provider import Model, digest, put

REVISE = """根据原文，按时间更新同一个问题的进展。你只看到当时已有信息。previous 是上一版，新增 evidence 是唯一新依据。如果不属于同一问题或不足以更新，可返回 {"same":false,"reason":"简短说明"}。其他情况返回 {"same":true,"changes":{"status":[["当前进度及确认对象",["消息编号"]]],"how":[["关键步骤与所得",["消息编号"]]],"limits":[["仍未验证的内容",["消息编号"]]]}}。每个属性用一两条，输出只包含需要变动的属性，没变的键整个省略。必须保留仍有效的保留项。新进展和旧判断有冲突时只能取代相同属性。用户只确认做完时只改 status，不要替用户补交答案、验证子结论或确认推导细节。必须用本次实际引用的消息，编号是输入提供的短字符串，不得引用未来。条目写成简短独立句。"""


def recompute(markdown):
    """Recognize an aligned-letter table and recompute, ignoring its printed answer."""
    rows = []
    for line in markdown.splitlines():
        cols = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cols) != 5 or not cols[0].isdigit():
            continue
        pair = cols[-2].replace("*", "").replace(chr(96), "").strip()
        match = re.fullmatch("([A-Z]+) */ *([A-Z]+)", pair)
        if not match:
            continue
        a, b = match.groups()
        hits = [(i, x) for i, (x, y) in enumerate(zip(a, b), 1) if x == y]
        if len(hits) != 1:
            return None
        pos, letter = hits[0]
        rows.append(
            {
                "n": int(cols[0]),
                "left": a,
                "right": b,
                "position": pos,
                "letter": letter,
                "marked": cols[2].endswith("*"),
                "printed": cols[4].strip("* " + chr(96)),
            }
        )
    if not rows or [r["n"] for r in rows] != list(range(1, len(rows) + 1)):
        return None
    return {
        "rows": rows,
        "full": "".join(r["letter"] for r in rows),
        "partial": "".join("_" if r["marked"] else r["letter"] for r in rows),
        "match": all(r["letter"] == r["printed"] for r in rows),
    }


class Journal:
    """Private scratch ledger, one selected account and one pinned corpus per file."""

    def __init__(self, path, scope):
        self.db = sqlite3.connect(path, timeout=10, isolation_level=None)
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id=1), scope TEXT);
        CREATE TABLE IF NOT EXISTS versions (
          article TEXT, revision INTEGER, fingerprint TEXT, data TEXT, PRIMARY KEY (article,revision));
        CREATE TABLE IF NOT EXISTS edits (article TEXT PRIMARY KEY, text TEXT);
        """)
        self.db.execute("INSERT OR IGNORE INTO owner VALUES (1,?)", (scope,))
        if self.db.execute("SELECT scope FROM owner").fetchone()[0] != scope:
            self.db.close()
            raise ValueError("Wrong replay scope")

    def latest(self, uid):
        row = self.db.execute(
            "SELECT revision,fingerprint,data FROM versions WHERE article=? "
            "ORDER BY revision DESC LIMIT 1",
            (uid,),
        ).fetchone()
        return (row[0], row[1], json.loads(row[2])) if row else (0, None, None)

    def edit(self, uid, body):
        self.db.execute("INSERT OR REPLACE INTO edits VALUES (?,?)", (uid, body))

    def publish(self, uid, expected, article):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            revision, old, _ = self.latest(uid)
            if self.db.execute("SELECT 1 FROM edits WHERE article=?", (uid,)).fetchone():
                return "protected"
            if digest(article) == old:
                return "unchanged"
            if revision != expected:
                return "conflict"
            self.db.execute(
                "INSERT INTO versions VALUES (?,?,?,?)",
                (uid, revision + 1, digest(article), json.dumps(article, ensure_ascii=False)),
            )
            return "updated"

    def close(self):
        self.db.close()


def verify_update(reply, allowed, ref):
    if reply["same"] is False and reply["reason"]:
        return
    delta = reply["changes"]
    if not delta or set(delta) - {"status", "how", "limits"}:
        raise ValueError("invalid evidence")
    for lines in delta.values():
        validate_lines(lines, allowed)
        if not any(ref in x[1] for x in lines):
            raise ValueError("invalid evidence")


def process(ev, model, ident, selection):
    # Deduplicate logged events by their original role, time and content, not import order.
    ordered = {}
    for r in sorted(selection, key=ev.sort_key):
        ordered.setdefault(ev.refs[r]["event"], r)
    history = []
    state = {"id": ident, "status": [], "how": [], "limits": []}
    seen = {}
    for r in ordered.values():
        row = ev.refs[r]
        packet = {
            "previous": state if history else {},
            "evidence": {r: [local_date(row["time"]), row["role"], row["text"]]},
        }
        seen[r] = [row["role"], row["text"], [r]]
        reply = model.call("revision", REVISE, packet, lambda v: verify_update(v, set(seen), r))
        if reply["same"] is False:
            raise ValueError("Unrelated or unusable input at " + r)
        delta = reply["changes"]
        updated = {**state, **{k: bind(lines, seen) for k, lines in delta.items()}}
        changes = [k for k in delta if state[k] != updated[k]]
        if changes:
            state = updated
            history.append(
                {
                    "revision": len(history) + 1,
                    "ref": r,
                    "time": local_date(row["time"]),
                    "changed": changes,
                    "content": state,
                }
            )
    return history


def replay(work, ev, model, refs):
    cases = read(work / "cases.json")
    matches = [
        a
        for a in cases.values()
        if set(refs) <= {r for item in ev.observations(a["members"]).values() for r in item[2]}
    ]
    if len(matches) != 1:
        raise ValueError("Replay messages must belong to one matched problem")
    target = matches[0]
    versions = process(ev, model, target["id"], refs)
    if not versions:
        raise ValueError("No revisions")
    # Keep the computed results and their origin, not a copy of the input rows.
    tables = {
        r: {key: t[key] for key in ("full", "partial", "match")}
        for r in refs if (t := recompute(ev.refs[r]["text"]))
    }
    check = {}
    for name, values in [
        ("chronological", refs),
        ("reverse", list(reversed(refs))),
        ("tripled", refs * 3),
    ]:
        result = process(ev, model, target["id"], values)
        check[name] = digest(result)
    if len(set(check.values())) != 1:
        raise AssertionError("Order-dependent result")
    scope = digest(read(work / "sources" / "ready.json"))
    journal = Journal(work / "replay.sqlite", scope)
    for i, v in enumerate(versions):
        current = journal.latest(target["id"])[0]
        if current > i:
            continue
        if journal.publish(target["id"], i, v["content"]) != "updated":
            raise AssertionError("Version not applied")
    first = journal.latest(target["id"])
    journal.close()
    journal = Journal(work / "replay.sqlite", scope)
    for _ in range(3):
        if journal.publish(target["id"], first[0], versions[-1]["content"]) != "unchanged":
            raise AssertionError("No-op generated a revision")
    if first != journal.latest(target["id"]):
        raise AssertionError("Ledger not stable")
    journal.close()
    result = {
        "article": target["id"],
        "title": target["title"],
        "variants": check,
        "versions": versions,
        "tables": tables,
    }
    put(work / "replay.json", result)
    print("revisions", len(versions), "equal permutations", len(check), "tables", len(tables))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("work", type=Path)
    p.add_argument("config", type=Path)
    p.add_argument("--events", nargs="+", required=True)
    args = p.parse_args()
    replay(args.work, Evidence(args.work), Model(args.config, args.work / "cache"), args.events)
