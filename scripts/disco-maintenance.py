"""Offline maintenance for Disco. All input roots are explicit, no user files are pruned."""
import argparse
import collections
import hashlib
import json
import os
import re
import shutil
import stat
import time
from pathlib import Path

DAY = 86400
CACHE_DIRS = (".turbo/cache",)


def regular(path, directory=False):
    info = path.lstat()
    if getattr(info, "st_file_attributes", 0) & 1024 or not (
        stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    ):
        raise ValueError(f"Unexpected file or link {path}")
    return info


def inside(base, name):
    rel = Path(name)
    if (not rel.parts or rel.anchor or rel.drive or ".." in rel.parts
            or "\\" in name or ":" in name or rel.as_posix() != name):
        raise ValueError("Invalid relative path")
    path = base / rel
    if not path.resolve().is_relative_to(base):
        raise ValueError("Outside requested root")
    for ancestor in [base, *reversed(path.parents)]:
        if ancestor.is_relative_to(base) and ancestor.exists():
            regular(ancestor, True)
    return path


def checksum(path):
    sha = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def describe(path):
    st = regular(path)
    return dict(size=st.st_size, mtime=st.st_mtime_ns, inode=st.st_ino,
                device=st.st_dev, links=st.st_nlink, sha256=checksum(path))


def save(path, data):
    with path.open("x", encoding="utf8") as out:
        json.dump(data, out, ensure_ascii=False)
        out.flush()
        os.fsync(out.fileno())


def groups(root):
    bucket = collections.defaultdict(list)
    for prefix in CACHE_DIRS:
        directory = inside(root, prefix)
        if not directory.exists():
            continue
        regular(directory, True)
        for item in directory.iterdir():
            if prefix == CACHE_DIRS[0]:
                m = re.fullmatch(r"([0-9a-f]{16})(?:-meta\.json|-manifest\.json|\.tar\.zst)", item.name)
                if m:
                    bucket[m[1]].append(item)
            elif re.fullmatch(r"[a-z-]+-production", item.name):
                regular(item, True)
                entries = list(item.iterdir())
                if entries and all(re.fullmatch(r"(?:index|\d+)\.pack(?:\.old)?", p.name) for p in entries):
                    bucket[item.name] = entries
    return bucket


def plan(root, batch):
    cutoff = int((time.time() - 7 * DAY) * 1e9)
    candidates = {}
    for key, entries in groups(root).items():
        stats = [regular(p) for p in entries]
        if any(s.st_nlink != 1 or s.st_mtime_ns > cutoff for s in stats):
            continue
        if re.fullmatch("[0-9a-f]{16}", key) and len(entries) != 3:
            continue
        candidates[key] = {p.relative_to(root).as_posix(): describe(p) for p in entries}
    batch.mkdir(parents=True, exist_ok=False)
    save(batch / "plan.json", dict(root=str(root), cutoff=cutoff, groups=candidates))
    print("plan sha256", checksum(batch / "plan.json"))
    print("eligible groups", len(candidates), "bytes", sum(s["size"] for g in candidates.values() for s in g.values()))


def transfer(root, batch, restore, expected):
    plan_file = inside(batch, "plan.json")
    regular(plan_file)
    payload = plan_file.read_bytes()
    if not expected or hashlib.sha256(payload).hexdigest() != expected.lower():
        raise ValueError("Pass the SHA256 recorded when planning with --plan-sha256")
    manifest = json.loads(payload)
    if manifest["cutoff"] > int((time.time() - 7 * DAY) * 1e9):
        raise ValueError("Invalid retention deadline")
    if manifest["root"] != str(root):
        raise ValueError("Different checkout")
    allowed = groups(root)
    count = size = skipped = 0
    for key, rows in manifest["groups"].items():
        if not restore and set(allowed.get(key, [])) != {root / rel for rel in rows}:
            skipped += 1
            continue
        moves = []
        for rel, record in rows.items():
            if not any(rel.startswith(name + "/") for name in CACHE_DIRS):
                raise ValueError("Outside cache")
            src, dst = inside(root, rel), inside(batch, "cache/" + rel)
            if restore:
                src, dst = dst, src
            if not src.exists() and dst.exists() and describe(dst) == record:
                continue
            if (dst.exists() or not src.exists() or record["links"] != 1
                    or describe(src) != record or record["mtime"] > manifest["cutoff"]):
                skipped += 1
                break
            moves.append((src, dst, record))
        else:
            done = []
            try:
                for src, dst, record in moves:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    if dst.exists() or describe(src) != record:
                        raise OSError("Entry changed")
                    src.rename(dst)
                    done.append((src, dst))
                    if describe(dst) != record:
                        raise OSError("File changed during move")
                count += len(done)
                size += sum(m[2]["size"] for m in moves)
            except OSError:
                for src, dst in reversed(done):
                    if not src.exists():
                        dst.rename(src)
                raise
    print("moved", count, "bytes", size, "skipped groups", skipped)


def windows_acl(path):
    if os.name != "nt":
        return None
    import ctypes as c
    api = c.WinDLL("advapi32", use_last_error=True)
    needed = c.c_uint()
    api.GetFileSecurityW(str(path), 7, None, 0, c.byref(needed))
    if not needed.value:
        raise c.WinError(c.get_last_error())
    data = c.create_string_buffer(needed.value)
    if not api.GetFileSecurityW(str(path), 7, data, needed.value, c.byref(needed)):
        raise c.WinError(c.get_last_error())
    return data.raw.hex()


def pack(root, archive):
    if archive.is_relative_to(root):
        raise ValueError("Archive must be separate")
    archive.mkdir(parents=True, exist_ok=False)
    objects = archive / "objects"
    objects.mkdir()
    rows, unique = {}, set()
    dirs = {}
    for folder, sub, files in os.walk(root, onerror=raise_oserror):
        for name in sub + files:
            path = Path(folder) / name
            relative = path.relative_to(root).as_posix()
            is_dir = name in sub
            st = regular(path, is_dir)
            meta = dict(mode=stat.S_IMODE(st.st_mode), modified=st.st_mtime_ns,
                        attrs=getattr(st, "st_file_attributes", None), acl=windows_acl(path))
            if is_dir:
                dirs[relative] = meta
                continue
            if st.st_nlink != 1:
                raise ValueError("Cannot preserve hard link relationships")
            content = checksum(path)
            target = objects / content
            if content not in unique:
                shutil.copyfile(path, target)
                if checksum(target) != content:
                    raise OSError("Object copy failed")
                unique.add(content)
            rows[relative] = dict(**meta, sha256=content, bytes=st.st_size)
    save(archive / "inventory.json", dict(files=rows, directories=dirs, version=1))
    print("versions", len({Path(f).parts[0] for f in rows}), "files", len(rows), "unique", len(unique))


def raise_oserror(exc):
    raise exc


def restore_pack(archive, destination):
    regular(archive / "inventory.json")
    data = json.loads((archive / "inventory.json").read_text(encoding="utf8"))
    if data.get("version") != 1:
        raise ValueError("Unsupported archive version")
    destination.mkdir(parents=True, exist_ok=False)
    for rel in data["directories"]:
        inside(destination, rel).mkdir(parents=True, exist_ok=True)
    for rel, record in data["files"].items():
        sha = record["sha256"]
        if not re.fullmatch("[0-9a-f]{64}", sha):
            raise ValueError("Invalid digest")
        source = inside(archive, "objects/" + sha)
        regular(source)
        out = inside(destination, rel)
        if out.exists():
            raise ValueError("Duplicate path")
        shutil.copyfile(source, out)
        if checksum(out) != sha or out.stat().st_size != record["bytes"]:
            raise OSError("Corrupt backup object")
        metadata(out, record)
    for rel, record in reversed(list(data["directories"].items())):
        metadata(inside(destination, rel), record)
    print("restored and verified", len(data["files"]))


def metadata(path, record):
    os.utime(path, ns=(record["modified"], record["modified"]))
    os.chmod(path, record["mode"])
    if os.name == "nt" and record["attrs"] is not None:
        import ctypes as c
        if not c.windll.kernel32.SetFileAttributesW(str(path), record["attrs"]):
            raise c.WinError()
        # Restore only into a directory with matching inherited permissions.
        # Never silently grant access to a principal from an archive.
        if windows_acl(path) != record["acl"]:
            raise PermissionError("Restore location must inherit the original permissions")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "quarantine", "undo", "pack", "restore"))
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("--plan-sha256", help="Required for quarantine and undo")
    args = parser.parse_args()
    regular(args.source, True)
    if args.target.exists():
        regular(args.target, True)
    root, target = args.source.resolve(strict=True), args.target.resolve()
    if root == target or root.is_relative_to(target) or target.is_relative_to(root):
        raise ValueError("Use separate non-nested directories")
    if args.action in ("quarantine", "undo"):
        transfer(root, target, args.action == "undo", args.plan_sha256)
    else:
        {"plan": plan, "pack": pack, "restore": restore_pack}[args.action](root, target)
