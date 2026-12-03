"""Tests for the start of a sweep in a child of its own: how it is started, and that nothing waits for it.

The child is a stand-in for the interpreter, a script that writes down how it was started, so no sweep
runs here. The sweep it would run is tested through the dispatcher and in the process tests. A start
is noted in the sweep log with the process id of the child, which is how a test, and a person, find
the sweeps a client started.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import unittest
from typing import Any, Dict, List, Optional
from unittest import mock

from broker import protocol, wrapper
from broker.starter import BOOT, DetachedSweep, NoSweep
from broker.stateroot import Root, open_root
from broker.tests.process_case import wait_until
from broker.tests.support import EPOCH, FakeClock, process_exists, scratch_dir

STAND_IN = """\
#!/usr/bin/python3
import json, os, stat, sys, time

def is_null(fd):
    try:
        return stat.S_ISCHR(os.fstat(fd).st_mode) and os.fstat(fd).st_rdev == os.stat("/dev/null").st_rdev
    except OSError:
        return False

open_fds = []
for fd in range(3, 256):
    try:
        os.fstat(fd)
        open_fds.append(fd)
    except OSError:
        pass
record = {
    "argv": sys.argv[1:],
    "pid": os.getpid(),
    "ppid": os.getppid(),
    "pgid": os.getpgid(0),
    "sid": os.getsid(0),
    "stdio_is_null": [is_null(0), is_null(1), is_null(2)],
    "open_fds": open_fds,
    "environment": dict(os.environ),
    "cwd": os.getcwd(),
}
out = os.environ["STAND_IN_OUT"]
with open(out + ".part", "w") as handle:
    json.dump(record, handle)
os.rename(out + ".part", out)
while not os.path.exists(os.environ["STAND_IN_RELEASE"]):
    time.sleep(0.02)
with open(out + ".done", "w"):
    pass
"""


def wait_for(path: str, within: float = 10.0) -> bool:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        if os.path.exists(path):
            return True
        time.sleep(0.02)
    return os.path.exists(path)


class StarterCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.script = os.path.join(self.dir, "interpreter")
        with open(self.script, "w", encoding="utf-8") as handle:
            handle.write(STAND_IN)
        os.chmod(self.script, 0o755)
        self.out = os.path.join(self.dir, "record.json")
        self.release = os.path.join(self.dir, "release")
        self.root = open_root(os.path.join(self.dir, "root"), cores=4)
        self.clock = FakeClock()

    def environ(self, **more: str) -> Dict[str, str]:
        return {"PATH": os.environ.get("PATH", "/usr/bin"), "STAND_IN_OUT": self.out, "STAND_IN_RELEASE": self.release, **more}

    def start(self, root: Optional[Root] = None, **more: str) -> DetachedSweep:
        starter = DetachedSweep(python=self.script, clock=self.clock)
        starter.start(root or self.root, self.environ(**more))
        self.addCleanup(self.end, starter)
        return starter

    def sweep_log(self, root: Optional[Root] = None) -> List[Dict[str, Any]]:
        path = os.path.join((root or self.root).state_dir, protocol.SWEEP_LOG_FILE)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle.read().splitlines()]

    def end(self, starter: DetachedSweep) -> None:
        with open(self.release, "a", encoding="utf-8"):
            pass
        for child in starter.children:
            child.wait()

    def record(self) -> Dict[str, Any]:
        self.assertTrue(wait_for(self.out), "the child never wrote down how it was started")
        with open(self.out, encoding="utf-8") as handle:
            return dict(json.load(handle))


class DetachedSweepTest(StarterCase):
    def test_the_child_runs_the_boot_with_the_package_directory_and_the_sweep_verb_without_waiting(self) -> None:
        self.start()
        self.assertEqual(
            self.record()["argv"],
            ["-I", "-c", BOOT, wrapper.PACKAGE_PARENT, protocol.VERB_SWEEP, protocol.SWEEP_NO_WAIT_OPTION],
        )

    def test_the_boot_imports_the_dispatcher_and_ends_with_its_status_and_writes_no_bytecode(self) -> None:
        self.assertIn("sys.dont_write_bytecode = True", BOOT)
        self.assertIn("sys.path.insert(0, sys.argv.pop(1))", BOOT)
        self.assertIn("from broker.dispatcher import entry", BOOT)
        self.assertTrue(BOOT.rstrip().endswith("sys.exit(entry())"))

    def test_the_child_is_given_the_clients_environment_and_the_state_root_the_client_resolved(self) -> None:
        resolved = open_root(os.path.join(self.dir, "resolved"), cores=4)
        self.start(resolved, SIM_LOCK_FILE="/tmp/a-family", CLAUDE_SIMULATORS_STATE_ROOT="/other/root")
        environment = self.record()["environment"]
        self.assertEqual(environment[protocol.STATE_ROOT_SETTING], resolved.path)
        self.assertEqual(environment[protocol.FAMILY_VARIABLE], "/tmp/a-family")

    def test_the_child_leads_a_session_and_a_process_group_of_its_own(self) -> None:
        self.start()
        record = self.record()
        self.assertEqual((record["pgid"], record["sid"]), (record["pid"], record["pid"]))
        self.assertNotEqual(record["pgid"], os.getpgid(0))
        self.assertEqual(record["ppid"], os.getpid())

    def test_the_child_has_no_stream_of_the_clients_and_no_descriptor_beyond_the_three(self) -> None:
        read, write = os.pipe()
        for fd in (read, write):
            os.set_inheritable(fd, True)
            self.addCleanup(os.close, fd)
        self.start()
        record = self.record()
        self.assertEqual(record["stdio_is_null"], [True, True, True])
        self.assertEqual(record["open_fds"], [])

    def test_the_child_keeps_the_clients_working_directory(self) -> None:
        self.start()
        self.assertEqual(os.path.realpath(self.record()["cwd"]), os.path.realpath(os.getcwd()))

    def test_start_returns_while_the_child_is_still_running(self) -> None:
        starter = self.start()
        self.assertEqual(len(starter.children), 1)
        self.assertIsNone(starter.children[0].poll())
        self.record()
        self.assertFalse(os.path.exists(self.out + ".done"))
        self.end(starter)
        self.assertTrue(wait_for(self.out + ".done"))

    def test_a_child_that_has_ended_is_forgotten_at_the_next_start(self) -> None:
        starter = self.start()
        self.record()
        with open(self.release, "w", encoding="utf-8"):
            pass
        starter.children[0].wait()
        os.unlink(self.release)  # the next child waits for it again
        starter.start(self.root, self.environ())
        self.assertEqual(len(starter.children), 1)
        self.assertIsNone(starter.children[0].poll())

    def test_a_child_that_has_ended_is_reaped_at_once_though_the_client_lives_and_starts_nothing_else(self) -> None:
        starter = self.start()
        pid = starter.children[0].pid
        self.record()
        self.assertTrue(process_exists(pid))
        with open(self.release, "w", encoding="utf-8"):
            pass
        self.assertTrue(
            wait_until(lambda: not process_exists(pid), within=10.0), "the child that ended is still in the process table"
        )

    def test_a_thread_that_cannot_be_made_is_no_error_and_the_child_is_started_and_noted_all_the_same(self) -> None:
        with mock.patch.object(threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            starter = self.start()
        self.assertEqual(len(starter.children), 1)
        self.assertEqual(len(self.sweep_log()), 1)

    def test_an_interpreter_that_cannot_be_started_is_no_error_leaves_no_child_and_notes_nothing(self) -> None:
        starter = DetachedSweep(python="/nonexistent/python", clock=self.clock)
        self.assertIsNone(starter.start(self.root, self.environ()))
        self.assertEqual(starter.children, [])
        self.assertEqual(self.sweep_log(), [])

    def test_the_default_interpreter_is_the_one_the_client_runs_on(self) -> None:
        self.assertEqual(DetachedSweep().python, sys.executable)


class StartNoteTest(StarterCase):
    def test_a_start_is_noted_in_the_sweep_log_with_the_time_and_the_childs_process_id(self) -> None:
        starter = self.start()
        self.assertEqual(
            self.sweep_log(),
            [{"at": EPOCH, "event": "sweep started", "detail": f"pid={starter.children[0].pid}"}],
        )

    def test_the_note_is_there_when_start_returns_so_that_nothing_the_client_does_next_can_precede_it(self) -> None:
        self.start()
        self.assertEqual(len(self.sweep_log()), 1)

    def test_each_start_adds_a_line_of_its_own_with_the_id_of_its_own_child(self) -> None:
        first = self.start()
        second = self.start()
        pids = [line["detail"] for line in self.sweep_log()]
        self.assertEqual(pids, [f"pid={first.children[0].pid}", f"pid={second.children[0].pid}"])
        self.assertNotEqual(pids[0], pids[1])

    def test_a_log_that_cannot_be_written_is_no_error_and_the_child_is_started_all_the_same(self) -> None:
        os.makedirs(self.root.path)
        with open(self.root.state_dir, "w", encoding="utf-8"):
            pass  # a file where the state directory should be
        starter = self.start()
        self.assertEqual(len(starter.children), 1)
        self.assertEqual(self.record()["argv"][-2:], [protocol.VERB_SWEEP, protocol.SWEEP_NO_WAIT_OPTION])

    def test_the_noted_id_is_the_one_the_child_has(self) -> None:
        starter = self.start()
        self.assertEqual(self.record()["pid"], starter.children[0].pid)
        self.assertEqual(self.sweep_log()[0]["detail"], f"pid={self.record()['pid']}")


class NoSweepTest(StarterCase):
    def test_it_starts_nothing_and_notes_nothing(self) -> None:
        self.assertIsNone(NoSweep().start(self.root, {}))
        self.assertEqual(self.sweep_log(), [])


if __name__ == "__main__":
    unittest.main()
