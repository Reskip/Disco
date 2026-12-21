import ast
import io
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

from supervisor import Supervisor


class FakeProcess:
    def __init__(self, code=None, ignore_terminate=False):
        self.code = code
        self.ignore_terminate = ignore_terminate
        self.terminated = False
        self.killed = False
        self.pid = 999999999

    def poll(self):
        return self.code

    def terminate(self):
        self.terminated = True
        if not self.ignore_terminate:
            self.code = 0

    def kill(self):
        self.killed = True
        self.code = -9

    def wait(self, timeout=None):
        if self.code is None:
            raise subprocess.TimeoutExpired("synthetic-child", timeout)
        return self.code


class SupervisorTests(unittest.TestCase):
    def run_quiet(self, supervisor):
        with redirect_stderr(io.StringIO()), patch.object(Supervisor, "kill_group", lambda _self, process: process.kill()):
            return supervisor.run()

    def test_unexpected_zero_exit_fails_container_and_stops_other_child(self):
        go2rtc, worker = FakeProcess(0), FakeProcess()
        children = iter([go2rtc, worker])
        supervisor = Supervisor([("go2rtc", ["dummy"]), ("worker", ["dummy"])], popen=lambda *_args, **_kwargs: next(children))
        self.assertEqual(self.run_quiet(supervisor), 1)
        self.assertTrue(worker.terminated)

    def test_signal_request_stops_children_and_returns_success(self):
        children = [FakeProcess(), FakeProcess()]
        count = []
        supervisor = Supervisor([("go2rtc", ["dummy"]), ("worker", ["dummy"])])
        def popen(*_args, **_kwargs):
            process = children[len(count)]
            count.append(1)
            if len(count) == 2:
                supervisor.request_stop(15, None)
            return process
        supervisor.popen = popen
        self.assertEqual(self.run_quiet(supervisor), 0)
        self.assertTrue(all(process.terminated for process in children))

    def test_startup_failure_terminates_already_started_child(self):
        first = FakeProcess()
        count = []
        def popen(*_args, **_kwargs):
            if count:
                raise OSError("sensitive-command-must-not-be-logged")
            count.append(1)
            return first
        supervisor = Supervisor([("go2rtc", ["dummy"]), ("worker", ["dummy"])], popen=popen)
        self.assertEqual(self.run_quiet(supervisor), 1)
        self.assertTrue(first.terminated)

    def test_shutdown_timeout_kills_and_reports_failure(self):
        first, second = FakeProcess(0), FakeProcess(ignore_terminate=True)
        children = iter([first, second])
        supervisor = Supervisor([("go2rtc", ["dummy"]), ("worker", ["dummy"])], grace_seconds=0, popen=lambda *_args, **_kwargs: next(children))
        self.assertEqual(self.run_quiet(supervisor), 1)
        self.assertTrue(second.killed)

    def test_real_synthetic_child_exit_stops_sibling(self):
        with tempfile.TemporaryDirectory(prefix="disco-supervisor-test-") as directory:
            supervisor = Supervisor([("finished", [sys.executable, "-c", "pass"]),
                                     ("waiting", [sys.executable, "-c", "import time; time.sleep(120)"])],
                                    cwd=directory, grace_seconds=3)
            with redirect_stderr(io.StringIO()):
                self.assertEqual(supervisor.run(), 1)
            self.assertTrue(all(process.poll() is not None for _, process in supervisor.children))

    def test_source_parses_as_python39(self):
        root = Path(__file__).resolve().parents[1]
        for path in list((root / "voice_worker").glob("*.py")) + [root / "supervisor.py"]:
            ast.parse(path.read_text(encoding="utf-8-sig"), filename=str(path), feature_version=(3, 9))


if __name__ == "__main__":
    unittest.main()
