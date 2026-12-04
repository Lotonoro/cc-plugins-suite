"""Tests for the deletion log and the sweep log: the lines they write, how many they keep and what they read.

Each log is a file of JSON objects, one to a line, in the state directory. The deletion log is what the
acceptance checkers read to see that a device was deleted, so its lines are written out here, key by
key, as the protocol file gives them; the sweep log says why a sweep stopped or left something.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from typing import Any, Dict, List

from broker import protocol
from broker.logs import DeletionLog, SweepLog
from broker.tests.process_case import ROOT
from broker.tests.support import scratch_dir

DEVICE = "claude-sim-0123456789ab"


def lines(path: str) -> List[str]:
    with open(path, encoding="utf-8") as handle:
        return handle.read().splitlines()


class DeletionLogTest(unittest.TestCase):
    def setUp(self) -> None:
        self.state = os.path.join(scratch_dir(self), "state")
        self.log = DeletionLog(self.state)

    def test_the_log_is_a_file_of_the_state_directory_with_the_name_the_protocol_gives(self) -> None:
        self.assertEqual(self.log.path, os.path.join(self.state, "deletions.log"))

    def test_a_deletion_is_a_line_that_is_one_json_object_with_the_files_keys_in_its_order(self) -> None:
        self.log.record(1000, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        (line,) = lines(self.log.path)
        self.assertEqual(
            json.loads(line),
            {
                "at": 1000,
                "action": "delete",
                "result": "deleted",
                "tool": "simctl",
                "device": DEVICE,
                "reason": "dead ticket",
                "detail": None,
            },
        )
        self.assertEqual(list(json.loads(line)), list(protocol.DELETION_KEYS))

    def test_a_failure_carries_what_the_tool_said(self) -> None:
        self.log.record(1000, protocol.TOOL_EMULATOR, DEVICE, protocol.DELETION_RETRY, protocol.RESULT_FAILED, "exit status 1: no")
        (line,) = lines(self.log.path)
        self.assertEqual(json.loads(line)["detail"], "exit status 1: no")
        self.assertEqual(json.loads(line)["result"], "failed")

    def test_each_deletion_is_a_line_of_its_own_in_the_order_it_was_made(self) -> None:
        for at in (1, 2, 3):
            self.log.record(at, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertEqual([json.loads(line)["at"] for line in lines(self.log.path)], [1, 2, 3])

    def test_a_line_whose_text_has_a_line_end_or_other_than_ascii_is_still_one_line(self) -> None:
        self.log.record(1, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_FAILED, "a\nb é")
        (line,) = lines(self.log.path)
        self.assertEqual(json.loads(line)["detail"], "a\nb é")

    def test_the_log_keeps_the_latest_lines_the_protocol_says_and_drops_the_oldest(self) -> None:
        log = DeletionLog(self.state, kept=3)
        for at in range(1, 6):
            log.record(at, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertEqual([json.loads(line)["at"] for line in lines(log.path)], [3, 4, 5])
        self.assertEqual(protocol.DELETION_LOG_KEPT, 1000)

    def test_the_last_result_of_a_device_is_that_of_its_latest_line(self) -> None:
        other = "claude-sim-ffffffffffff"
        self.log.record(1, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_FAILED, "x")
        self.log.record(2, protocol.TOOL_SIMCTL, other, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertEqual(self.log.last_result(DEVICE), protocol.RESULT_FAILED)
        self.log.record(3, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_RETRY, protocol.RESULT_DELETED, None)
        self.assertEqual(self.log.last_result(DEVICE), protocol.RESULT_DELETED)
        self.assertEqual(self.log.last_result(other), protocol.RESULT_DELETED)

    def test_a_shutdown_is_a_line_of_the_same_keys_that_says_so_in_its_action_and_its_result(self) -> None:
        self.log.record(
            1000,
            protocol.TOOL_SIMCTL,
            DEVICE,
            protocol.SHUTDOWN_RELEASE_EXPIRED,
            protocol.RESULT_SHUT_DOWN,
            None,
            protocol.ACTION_SHUTDOWN,
        )
        (line,) = lines(self.log.path)
        self.assertEqual(
            json.loads(line),
            {
                "at": 1000,
                "action": "shutdown",
                "result": "shut down",
                "tool": "simctl",
                "device": DEVICE,
                "reason": "release past its deadline",
                "detail": None,
            },
        )
        self.assertEqual(list(json.loads(line)), list(protocol.DELETION_KEYS))

    def test_a_line_that_says_nothing_of_its_action_is_a_deletion(self) -> None:
        self.log.record(1, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertEqual(json.loads(lines(self.log.path)[0])["action"], protocol.ACTION_DELETE)

    def test_the_last_result_is_that_of_the_latest_line_of_the_action_asked_for_and_of_no_other(self) -> None:
        shutdown = protocol.ACTION_SHUTDOWN
        self.log.record(1, protocol.TOOL_SIMCTL, DEVICE, protocol.SHUTDOWN_RELEASE_EXPIRED, protocol.RESULT_FAILED, "x", shutdown)
        self.assertEqual(self.log.last_result(DEVICE, shutdown), protocol.RESULT_FAILED)
        self.assertIsNone(self.log.last_result(DEVICE))  # a failed shutdown is no failed deletion
        self.log.record(2, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertEqual(self.log.last_result(DEVICE), protocol.RESULT_DELETED)
        self.assertEqual(self.log.last_result(DEVICE, shutdown), protocol.RESULT_FAILED)
        self.log.record(3, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_RETRY, protocol.RESULT_SHUT_DOWN, None, shutdown)
        self.assertEqual(self.log.last_result(DEVICE, shutdown), protocol.RESULT_SHUT_DOWN)

    def test_a_device_the_log_does_not_name_has_no_last_result(self) -> None:
        self.assertIsNone(self.log.last_result(DEVICE))  # no file at all
        self.log.record(1, protocol.TOOL_SIMCTL, "claude-sim-ffffffffffff", protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertIsNone(self.log.last_result(DEVICE))

    def test_lines_that_are_not_deletions_are_passed_over_in_reading(self) -> None:
        os.makedirs(self.state)
        good: Dict[str, Any] = {"at": 1, "action": "delete", "result": "failed", "tool": "simctl", "device": DEVICE, "reason": "dead ticket", "detail": None}
        with open(self.log.path, "w", encoding="utf-8") as handle:
            handle.write("\n")
            handle.write("not json\n")
            handle.write("[1, 2]\n")
            handle.write('{"device": 3, "result": "deleted"}\n')
            handle.write(json.dumps(good) + "\n")
            handle.write('{"device": "' + DEVICE + '"}\n')  # a line with no result says nothing
            handle.write('\xff\n')
        self.assertEqual(self.log.last_result(DEVICE), "failed")

    def test_a_log_that_cannot_be_written_is_no_error_and_leaves_nothing_behind(self) -> None:
        os.makedirs(os.path.dirname(self.state), exist_ok=True)
        with open(self.state, "w", encoding="utf-8"):
            pass  # a file where the state directory should be
        DeletionLog(self.state).record(1, protocol.TOOL_SIMCTL, DEVICE, protocol.DELETION_DEAD_TICKET, protocol.RESULT_DELETED, None)
        self.assertTrue(os.path.isfile(self.state))

    def test_a_log_that_cannot_be_read_has_no_result_for_any_device(self) -> None:
        os.makedirs(self.log.path)  # a directory where the log should be
        self.assertIsNone(self.log.last_result(DEVICE))


class SweepLogTest(unittest.TestCase):
    def setUp(self) -> None:
        self.state = os.path.join(scratch_dir(self), "state")
        self.log = SweepLog(self.state)

    def test_the_log_is_a_file_of_the_state_directory_with_the_name_the_protocol_gives(self) -> None:
        self.assertEqual(self.log.path, os.path.join(self.state, "sweep.log"))

    def test_a_note_is_a_line_that_is_one_json_object_with_the_files_keys_in_its_order(self) -> None:
        self.log.note(1000, protocol.EVENT_LISTING_FAILED, "simctl: exit status 72")
        (line,) = lines(self.log.path)
        self.assertEqual(json.loads(line), {"at": 1000, "event": "listing failed", "detail": "simctl: exit status 72"})
        self.assertEqual(list(json.loads(line)), list(protocol.SWEEP_LOG_KEYS))

    def test_the_log_keeps_the_latest_200_lines_and_drops_the_oldest(self) -> None:
        for at in range(1, protocol.SWEEP_LOG_KEPT + 6):
            self.log.note(at, protocol.EVENT_FAILED, "x")
        got = [json.loads(line)["at"] for line in lines(self.log.path)]
        self.assertEqual((len(got), got[0], got[-1]), (200, 6, 205))

    def test_a_log_that_cannot_be_written_is_no_error(self) -> None:
        os.makedirs(os.path.dirname(self.state), exist_ok=True)
        with open(self.state, "w", encoding="utf-8"):
            pass
        SweepLog(self.state).note(1, protocol.EVENT_FAILED, "x")

    def test_a_note_is_added_in_place_while_the_log_has_room_so_a_line_another_writer_adds_is_not_lost(self) -> None:
        self.log.note(1, protocol.EVENT_STARTED, "pid=1")
        before = os.stat(self.log.path).st_ino
        self.log.note(2, protocol.EVENT_STARTED, "pid=2")
        self.assertEqual(os.stat(self.log.path).st_ino, before)
        self.assertEqual([json.loads(line)["detail"] for line in lines(self.log.path)], ["pid=1", "pid=2"])

    def test_notes_that_other_processes_add_at_the_same_time_are_not_lost(self) -> None:
        os.makedirs(self.state)
        writers = [
            subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import sys; from broker.logs import SweepLog; "
                    "[SweepLog(sys.argv[1]).note(i, 'sweep started', sys.argv[2] + str(i)) for i in range(40)]",
                    self.state,
                    name,
                ],
                cwd=ROOT,
                env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
            )
            for name in ("a", "b", "c")
        ]
        for writer in writers:
            self.assertEqual(writer.wait(60), 0)
        details = sorted(json.loads(line)["detail"] for line in lines(self.log.path))
        self.assertEqual(details, sorted(name + str(i) for name in "abc" for i in range(40)))

    def test_a_log_with_no_room_drops_the_oldest_line_and_is_replaced_whole(self) -> None:
        log = SweepLog(self.state, kept=2)
        for at in (1, 2, 3):
            log.note(at, protocol.EVENT_STARTED, f"pid={at}")
        self.assertEqual([json.loads(line)["at"] for line in lines(log.path)], [2, 3])


class EventsTest(unittest.TestCase):
    def test_the_events_and_the_results_and_the_reasons_the_logs_use_are_the_ones_listed(self) -> None:
        self.assertEqual(protocol.DELETION_RESULTS, ("deleted", "failed", "timed out", "shut down"))
        self.assertEqual(
            protocol.ACTION_RESULTS,
            {"delete": ("deleted", "failed", "timed out"), "shutdown": ("shut down", "failed", "timed out")},
        )
        self.assertEqual(
            protocol.DELETION_REASONS,
            ("dead ticket", "lease past its deadline", "drive end", "release past its deadline", "retry"),
        )
        self.assertEqual(protocol.ACTIONS, ("delete", "shutdown"))
        self.assertEqual(len(set(protocol.SWEEP_EVENTS)), len(protocol.SWEEP_EVENTS))

    def test_the_reasons_and_the_event_of_a_lease_are_listed(self) -> None:
        self.assertEqual(protocol.DELETION_LEASE_EXPIRED, "lease past its deadline")
        self.assertIn(protocol.DELETION_LEASE_EXPIRED, protocol.DELETION_REASONS)
        self.assertEqual(protocol.DELETION_DRIVE_END, "drive end")
        self.assertIn(protocol.DELETION_DRIVE_END, protocol.DELETION_REASONS)
        self.assertEqual(protocol.EVENT_LEASE_CHANGED, "lease changed")
        self.assertIn(protocol.EVENT_LEASE_CHANGED, protocol.SWEEP_EVENTS)


if __name__ == "__main__":
    unittest.main()
