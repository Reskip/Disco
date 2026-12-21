"""Offline fixtures only. No production path or process is accessed."""
import importlib.util
import os
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

spec = importlib.util.spec_from_file_location("maintenance", Path(__file__).with_name("disco-maintenance.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Maintenance(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "checkout"
        self.cache = self.root / ".turbo" / "cache"
        self.cache.mkdir(parents=True)
        self.batch = self.base / "batch"

    def group(self, char, age=8):
        paths = []
        for suffix in ("-meta.json", "-manifest.json", ".tar.zst"):
            path = self.cache / (char * 16 + suffix)
            path.write_bytes(b"content")
            stamp = time.time() - age * m.DAY
            os.utime(path, (stamp, stamp))
            paths.append(path)
        return paths

    def test_plan_and_reversible_quarantine(self):
        old = self.group("a")
        recent = self.group("b", age=1)
        changed = self.group("c")
        linked = self.group("d")
        os.link(linked[0], self.base / "external")
        m.plan(self.root, self.batch)
        digest = m.checksum(self.batch / "plan.json")
        with self.assertRaises(ValueError):
            m.transfer(self.root, self.batch, False, "f" * 64)
        self.assertTrue(old[0].exists())
        changed[1].write_bytes(b"replacement")
        m.transfer(self.root, self.batch, False, digest)
        self.assertTrue(all(p.exists() for p in recent + changed + linked))
        self.assertTrue(all(not p.exists() for p in old))
        old[0].write_bytes(b"new")
        m.transfer(self.root, self.batch, True, digest)
        self.assertEqual(old[0].read_bytes(), b"new")
        self.assertFalse(old[1].exists())
        old[0].unlink()
        for _ in range(2):
            m.transfer(self.root, self.batch, True, digest)
            self.assertTrue(all(p.read_bytes() == b"content" for p in old))
        self.assertEqual(changed[1].read_bytes(), b"replacement")

    def test_archive_verifies_bytes_and_rejects_changed_object(self):
        paths = self.group("a")
        m.pack(self.root, self.batch)
        obj, = (self.batch / "objects").iterdir()
        dest = self.base / "restore"
        m.restore_pack(self.batch, dest)
        for p in paths:
            self.assertEqual((dest / p.relative_to(self.root)).read_bytes(), p.read_bytes())
        obj.write_bytes(b"corrupt")
        with self.assertRaises(OSError):
            m.restore_pack(self.batch, self.base / "corrupt")

    def test_paths(self):
        for bad in ("../outside", "a/../../x", "a\\b", "/abs", "bad:stream", "sub//file"):
            with self.assertRaises(ValueError):
                m.inside(self.root, bad)


if __name__ == "__main__":
    unittest.main()
