"""Tests for the helpers that find the sweeps a test's clients started and wait for them to end.

A sweep outlives the client that started it, and a test that ends while one still runs would find it
writing into a directory that is gone. The client notes each sweep it starts in the sweep log with the
sweep's process id, and these helpers read the ids from there and wait for each by asking the system
whether the process is still there: they send no signal to anything.

`outside_tmp_dir` is tried here too: it makes the directory that a test of what the sweep leaves alone
outside /tmp needs, and fails the test that asked for it when the directory is not outside.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import unittest
from unittest import mock

from broker import devices, protocol
from broker.tests.support import (
    outside_tmp_dir,
    process_exists,
    scratch_dir,
    stop_process,
    sweeps_started_in,
    wait_for_the_sweeps_of,
)

SLEEP_FOR_A_MINUTE = "import time; time.sleep(60)"


class RootCase(unittest.TestCase):
    def setUp(self) -> None:
        self.root = os.path.join(scratch_dir(self), "root")

    def write_log(self, *lines: str) -> None:
        directory = os.path.join(self.root, protocol.STATE_DIRECTORY)
        os.makedirs(directory, exist_ok=True)
        with open(os.path.join(directory, protocol.SWEEP_LOG_FILE), "a", encoding="utf-8") as handle:
            for line in lines:
                handle.write(line + "\n")

    def note(self, event: str, detail: str) -> None:
        self.write_log(json.dumps({"at": 1, "event": event, "detail": detail}))

    def note_a_start(self, pid: int) -> None:
        self.note(protocol.EVENT_STARTED, f"{protocol.DETAIL_PID}{pid}")

    def child(self, source: str = SLEEP_FOR_A_MINUTE) -> "subprocess.Popen[str]":
        child = subprocess.Popen([sys.executable, "-c", source], text=True)
        self.addCleanup(stop_process, child)
        return child


class SweepsStartedInTest(RootCase):
    def test_a_root_with_no_sweep_log_has_started_no_sweep(self) -> None:
        self.assertEqual(sweeps_started_in(self.root), [])

    def test_the_ids_are_those_the_notes_of_a_start_give_in_the_order_written(self) -> None:
        self.note_a_start(41)
        self.note(protocol.EVENT_LISTING_FAILED, "simctl: exit status 72")
        self.note_a_start(7)
        self.assertEqual(sweeps_started_in(self.root), [41, 7])

    def test_a_line_that_is_no_note_of_a_start_is_passed_over(self) -> None:
        self.write_log("not json", "[1, 2]", json.dumps({"event": protocol.EVENT_STARTED}), "")
        self.note(protocol.EVENT_STARTED, "no id here")
        self.note(protocol.EVENT_STARTED, f"{protocol.DETAIL_PID}x")
        self.note_a_start(0)
        self.note_a_start(-3)
        self.note_a_start(5)
        self.assertEqual(sweeps_started_in(self.root), [5])


class ProcessExistsTest(RootCase):
    def test_this_process_exists(self) -> None:
        self.assertTrue(process_exists(os.getpid()))

    def test_a_process_that_has_ended_and_been_reaped_does_not(self) -> None:
        child = self.child("pass")
        child.wait()
        self.assertFalse(process_exists(child.pid))

    def test_a_process_that_runs_exists_and_asking_does_not_end_it(self) -> None:
        child = self.child()
        self.assertTrue(process_exists(child.pid))
        self.assertTrue(process_exists(child.pid))
        self.assertIsNone(child.poll())


class WaitForTheSweepsOfTest(RootCase):
    def test_it_returns_at_once_when_the_root_started_no_sweep(self) -> None:
        wait_for_the_sweeps_of(self, self.root, within=0.0)

    def test_it_returns_once_every_sweep_that_was_noted_has_ended(self) -> None:
        for _ in range(2):
            child = self.child("pass")
            child.wait()
            self.note_a_start(child.pid)
        wait_for_the_sweeps_of(self, self.root, within=5.0)

    def test_it_waits_for_a_sweep_that_is_running_and_returns_as_soon_as_it_has_ended(self) -> None:
        # The sweep is a process the shell started and left, as a client leaves its sweep: its id is the
        # shell's `$!`, and the system reaps it once it ends.
        pid_file = os.path.join(scratch_dir(self), "pid")
        subprocess.run(["/bin/sh", "-c", 'sleep 1 & echo $! > "$1"', "sh", pid_file], check=True)
        with open(pid_file, encoding="utf-8") as handle:
            pid = int(handle.read())
        self.note_a_start(pid)
        began = time.monotonic()
        wait_for_the_sweeps_of(self, self.root, within=10.0)
        self.assertFalse(process_exists(pid))
        self.assertLess(time.monotonic() - began, 9.0)

    def test_it_fails_the_test_naming_a_sweep_that_outlasts_the_wait_and_sends_it_nothing(self) -> None:
        child = self.child()
        self.note_a_start(child.pid)
        with self.assertRaises(AssertionError) as raised:
            wait_for_the_sweeps_of(self, self.root, within=0.3)
        self.assertIn(str(child.pid), str(raised.exception))
        self.assertIsNone(child.poll(), "the wait must not signal the process")
        self.assertTrue(process_exists(child.pid))


class OutsideTmpDirTest(unittest.TestCase):
    def test_it_is_a_real_path_in_var_tmp_that_the_sweep_reads_as_outside_tmp(self) -> None:
        outside = outside_tmp_dir(self)
        self.assertTrue(os.path.isdir(outside))
        self.assertEqual(outside, os.path.realpath(outside))
        self.assertTrue(outside.startswith(os.path.realpath("/var/tmp") + "/"), outside)
        self.assertFalse(devices.is_under(protocol.SCRATCH_PARENT, outside))

    def test_it_is_removed_when_the_test_ends(self) -> None:
        ended = unittest.TestCase()
        outside = outside_tmp_dir(ended)
        ended.doCleanups()
        self.assertFalse(os.path.lexists(outside))

    def test_it_fails_the_test_that_asked_for_it_when_the_directory_made_is_under_tmp(self) -> None:
        def into_tmp(path: str) -> str:  # a system on which /var/tmp leads into /tmp
            return os.path.join(protocol.SCRATCH_PARENT, os.path.basename(path))

        with mock.patch.object(os.path, "realpath", into_tmp):
            with self.assertRaises(AssertionError) as raised:
                outside_tmp_dir(self)
        self.assertIn(f"is under {protocol.SCRATCH_PARENT}", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
