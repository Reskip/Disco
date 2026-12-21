"""Run go2rtc and the voice worker as one container lifecycle (Python 3.9+)."""

import os
import signal
import subprocess
import sys
import threading
import time


class Supervisor:
    def __init__(self, commands, cwd="/app", grace_seconds=100, popen=None):
        self.commands = commands
        self.cwd = cwd
        self.grace_seconds = grace_seconds
        self.popen = popen or subprocess.Popen
        self.stopping = threading.Event()
        self.children = []

    def request_stop(self, _signal=None, _frame=None):
        self.stopping.set()

    @staticmethod
    def log(message):
        # Do not print commands, environment variables or configuration contents.
        print("[voice-supervisor] " + message, file=sys.stderr, flush=True)

    def run(self):
        failed = False
        try:
            for name, command in self.commands:
                if self.stopping.is_set():
                    break
                process = self.popen(command, cwd=self.cwd, start_new_session=os.name == "posix")
                self.children.append((name, process))
                self.log(name + " started")
            while not self.stopping.is_set():
                for name, process in self.children:
                    code = process.poll()
                    if code is not None:
                        # Even a zero exit is unexpected while the service is running.
                        self.log(name + " exited unexpectedly (code " + str(code) + ")")
                        failed = True
                        self.stopping.set()
                        break
                self.stopping.wait(0.2)
        except (OSError, subprocess.SubprocessError):
            self.log("child startup failed")
            failed = True
        finally:
            self.stopping.set()
            graceful = self.stop_children()
        return 1 if failed or not graceful else 0

    def stop_children(self):
        # Ask parent processes to stop first. The worker handles its own FFmpeg
        # and flushes the last speech segment before exiting.
        for _name, process in reversed(self.children):
            if process.poll() is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
        deadline = time.monotonic() + self.grace_seconds
        graceful = True
        for name, process in reversed(self.children):
            try:
                process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                graceful = False
                self.log(name + " exceeded shutdown grace; killing process group")
                self.kill_group(process)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.log(name + " did not exit after kill")
            # A parent that exits before its own subprocess can leave FFmpeg in
            # its separate process group. Reap that group before container exit.
            if os.name == "posix":
                self.kill_group(process)
        return graceful

    @staticmethod
    def kill_group(process):
        try:
            if os.name == "posix":
                os.killpg(process.pid, signal.SIGKILL)
            elif process.poll() is None:
                process.kill()
        except ProcessLookupError:
            pass


def main():
    commands = [
        ("go2rtc", [os.environ.get("GO2RTC_BINARY", "/usr/local/bin/go2rtc"),
                    "-c", os.environ.get("GO2RTC_CONFIG", "/config/go2rtc.yaml")]),
        ("worker", [sys.executable, "-m", "voice_worker"]),
    ]
    try:
        grace = float(os.environ.get("SUPERVISOR_STOP_TIMEOUT", "100"))
        if not 1 <= grace <= 300:
            raise ValueError()
    except ValueError:
        print("[voice-supervisor] invalid shutdown timeout", file=sys.stderr)
        return 1
    supervisor = Supervisor(commands, os.environ.get("WORKER_WORKDIR", "/app"), grace)
    signal.signal(signal.SIGTERM, supervisor.request_stop)
    signal.signal(signal.SIGINT, supervisor.request_stop)
    return supervisor.run()


if __name__ == "__main__":
    sys.exit(main())
