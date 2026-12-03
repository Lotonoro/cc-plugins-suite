"""Tests for the tool boundary: a call that ends in a status, in a timeout or in no tool at all.

Each test hands the boundary a stand-in command, never a simulator tool, so no result depends on
what is installed on this Mac. A call that outlasts its timeout is killed with its whole process
group and reaped, which these tests show for the child and for a grandchild.
"""

from __future__ import annotations

import os
import time
import unittest

from broker import tools
from broker.tests.support import scratch_dir
from broker.tools import Finished, Outlasted, Unrunnable


class RunTest(unittest.TestCase):
    def test_a_call_that_ends_gives_its_status_and_what_it_printed_on_each_stream(self) -> None:
        got = tools.run(["/bin/sh", "-c", "printf out; printf err >&2; exit 3"], 5)
        self.assertEqual(got, Finished(3, "out", "err"))

    def test_a_call_that_succeeds_has_status_0(self) -> None:
        self.assertEqual(tools.run(["/usr/bin/true"], 5), Finished(0, "", ""))

    def test_a_tool_that_is_not_there_is_unrunnable_and_says_why(self) -> None:
        self.assertEqual(tools.run(["/nonexistent/tool"], 5), Unrunnable("No such file or directory"))

    def test_a_file_that_cannot_be_executed_is_unrunnable_and_says_why(self) -> None:
        self.assertEqual(tools.run(["/etc/hosts"], 5), Unrunnable("Permission denied"))

    def test_output_that_is_not_utf8_is_read_with_the_bytes_replaced(self) -> None:
        got = tools.run(["/usr/bin/printf", "a\\377b"], 5)
        self.assertEqual(got, Finished(0, "a�b", ""))

    def test_the_tool_has_no_stdin_to_wait_on(self) -> None:
        self.assertEqual(tools.run(["/bin/cat"], 5), Finished(0, "", ""))

    def test_a_signal_that_killed_the_tool_is_a_negative_status_as_the_system_gives_it(self) -> None:
        got = tools.run(["/bin/sh", "-c", "kill -9 $$"], 5)
        self.assertEqual(got, Finished(-9, "", ""))


class TimeoutTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)

    def gone(self, pid: int, within: float = 5.0) -> bool:
        """Whether no process has this id any more, which a killed but unreaped child does not meet."""
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            time.sleep(0.05)
        return False

    def read_pid(self, name: str) -> int:
        with open(os.path.join(self.dir, name), encoding="utf-8") as handle:
            return int(handle.read().strip())

    def test_a_call_that_outlasts_the_timeout_is_outlasted_and_returns_at_once(self) -> None:
        started = time.monotonic()
        self.assertEqual(tools.run(["/bin/sleep", "30"], 1), Outlasted(1))
        self.assertLess(time.monotonic() - started, 10)

    def test_the_child_that_outlasted_is_killed_and_reaped(self) -> None:
        pid_file = os.path.join(self.dir, "pid")
        argv = ["/bin/sh", "-c", f"echo $$ > '{pid_file}'; exec sleep 30"]
        self.assertEqual(tools.run(argv, 1), Outlasted(1))
        self.assertTrue(self.gone(self.read_pid("pid")), "the child is still there, or a zombie")

    def test_a_grandchild_the_child_started_is_killed_too(self) -> None:
        pid_file = os.path.join(self.dir, "grandchild")
        argv = ["/bin/sh", "-c", f"sleep 30 & echo $! > '{pid_file}'; wait"]
        self.assertEqual(tools.run(argv, 1), Outlasted(1))
        self.assertTrue(self.gone(self.read_pid("grandchild")), "the grandchild outlived the call")

    def test_a_child_that_ended_but_left_a_grandchild_on_its_streams_is_outlasted_and_the_grandchild_killed(
        self,
    ) -> None:
        pid_file = os.path.join(self.dir, "grandchild")
        argv = ["/bin/sh", "-c", f"sleep 30 & echo $! > '{pid_file}'; exit 0"]
        self.assertEqual(tools.run(argv, 1), Outlasted(1))
        self.assertTrue(self.gone(self.read_pid("grandchild")), "the grandchild outlived the call")

    def test_a_call_that_finishes_in_time_leaves_no_child_either(self) -> None:
        pid_file = os.path.join(self.dir, "pid")
        argv = ["/bin/sh", "-c", f"echo $$ > '{pid_file}'; printf done"]
        self.assertEqual(tools.run(argv, 5), Finished(0, "done", ""))
        self.assertTrue(self.gone(self.read_pid("pid")))


if __name__ == "__main__":
    unittest.main()
