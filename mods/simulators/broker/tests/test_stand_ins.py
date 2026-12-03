"""Tests for the stand-ins of `xcrun` and `ps`, which the sweep's tests rely on to stand for the real tools.

A stand-in that misbehaved would make a sweep's test pass or fail for a reason that is no sweep's, so
what each one prints, writes down and does when a control file asks for it is shown here, with the
broker's own runner so that a call that hangs is killed with its group, as the adapters kill one.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
import unittest
from typing import List

from broker import tools
from broker.tests import stand_ins
from broker.tests.process_case import wait_until
from broker.tests.support import process_exists, scratch_dir, stop_process

LIST = ["simctl", "list", "devices", "--json"]


def call(directory: str, name: str, *args: str, seconds: int = 10) -> tools.Result:
    return tools.run([os.path.join(directory, name), *args], seconds)


class XcrunTest(unittest.TestCase):
    def setUp(self) -> None:
        self.xcrun = stand_ins.Xcrun(scratch_dir(self))

    def run_it(self, *args: str, seconds: int = 10) -> tools.Result:
        return call(self.xcrun.bin, "xcrun", *args, seconds=seconds)

    def test_the_listing_is_the_json_of_the_simulators_it_was_given_in_the_form_simctl_prints(self) -> None:
        self.xcrun.add("claude-sim-0123456789ab", "UDID-1")
        self.xcrun.add("iPhone 16", "UDID-2")
        got = self.run_it(*LIST)
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.status, 0)
        items = [item for runtime in json.loads(got.out)["devices"].values() for item in runtime]
        self.assertEqual([(item["name"], item["udid"]) for item in items], [("claude-sim-0123456789ab", "UDID-1"), ("iPhone 16", "UDID-2")])
        self.assertEqual(self.xcrun.devices(), [("claude-sim-0123456789ab", "UDID-1"), ("iPhone 16", "UDID-2")])

    def test_a_deletion_takes_the_simulator_of_that_identifier_off_the_listing_and_nothing_else(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.add("b", "UDID-2")
        got = self.run_it("simctl", "delete", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.status, 0)
        self.assertEqual(self.xcrun.devices(), [("b", "UDID-2")])
        self.assertEqual(self.xcrun.deleted(), ["UDID-1"])

    def test_a_simulator_is_listed_in_the_state_it_was_given_and_by_default_shut_down(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.add("b", "UDID-2", "Booted")
        got = self.run_it(*LIST)
        assert isinstance(got, tools.Finished)
        items = [item for runtime in json.loads(got.out)["devices"].values() for item in runtime]
        self.assertEqual([(item["udid"], item["state"]) for item in items], [("UDID-1", "Shutdown"), ("UDID-2", "Booted")])
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown", "UDID-2": "Booted"})

    def test_a_shutdown_puts_a_booted_simulator_in_the_state_shutdown_and_leaves_it_listed_and_the_others_as_they_are(self) -> None:
        self.xcrun.add("a", "UDID-1", "Booted")
        self.xcrun.add("b", "UDID-2", "Booted")
        got = self.run_it("simctl", "shutdown", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.status, 0)
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown", "UDID-2": "Booted"})
        self.assertEqual(self.xcrun.shut_down(), ["UDID-1"])
        self.assertEqual(self.xcrun.deleted(), [])

    def test_a_shutdown_of_a_simulator_that_is_not_booted_or_not_there_fails_as_the_tool_does_and_changes_nothing(self) -> None:
        self.xcrun.add("a", "UDID-1")
        for target, said in (("UDID-1", "Unable to shutdown device in current state: Shutdown\n"), ("UDID-9", "Invalid device: UDID-9\n")):
            with self.subTest(target=target):
                got = self.run_it("simctl", "shutdown", target)
                assert isinstance(got, tools.Finished)
                self.assertEqual((got.status, got.err), (164, said))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})

    def test_a_shutdown_of_all_or_of_booted_shuts_down_every_simulator_that_is_booted_as_the_tool_does(self) -> None:
        for target in ("all", "booted"):
            with self.subTest(target=target):
                self.xcrun.add(f"{target}-1", f"{target}-U1", "Booted")
                self.xcrun.add(f"{target}-2", f"{target}-U2", "Shutdown")
                got = self.run_it("simctl", "shutdown", target)
                assert isinstance(got, tools.Finished)
                self.assertEqual(got.status, 0)
                self.assertEqual({state for state in self.xcrun.states().values()}, {"Shutdown"})
        self.assertEqual(self.xcrun.shut_down(), ["all", "booted"])

    def test_a_boot_puts_a_simulator_that_is_shut_down_in_the_state_booted_and_leaves_the_others_as_they_are(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.add("b", "UDID-2")
        self.xcrun.add("c", "UDID-3", "Booted")
        got = self.run_it("simctl", "bootstatus", "UDID-1", "-b")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (0, ""))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted", "UDID-2": "Shutdown", "UDID-3": "Booted"})
        self.assertEqual(self.xcrun.boots(), ["UDID-1"])
        self.assertEqual((self.xcrun.deleted(), self.xcrun.shut_down()), ([], []))

    def test_a_boot_of_a_simulator_that_is_booted_already_succeeds_and_changes_nothing(self) -> None:
        self.xcrun.add("a", "UDID-1", "Booted")
        got = self.run_it("simctl", "bootstatus", "UDID-1", "-b")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.out), (0, "Device already booted, nothing to do.\n"))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted"})
        self.assertEqual(self.xcrun.booted_ats(), {"UDID-1": stand_ins.BOOTED_AT})

    def test_a_simulator_is_listed_with_the_time_it_was_last_booted_at_as_lastusedat_and_one_never_booted_with_none(self) -> None:
        self.xcrun.add("never", "UDID-1")
        self.xcrun.add("booted", "UDID-2", "Booted")
        self.xcrun.add("shut-down-before", "UDID-3", "Shutdown", "2026-11-30T09:00:00Z")
        self.xcrun.add("booted-without-one", "UDID-4", "Booted", "")
        got = self.run_it(*LIST)
        assert isinstance(got, tools.Finished)
        items = {item["udid"]: item for runtime in json.loads(got.out)["devices"].values() for item in runtime}
        self.assertEqual(
            {udid: item.get("lastUsedAt") for udid, item in items.items()},
            {"UDID-1": None, "UDID-2": stand_ins.BOOTED_AT, "UDID-3": "2026-11-30T09:00:00Z", "UDID-4": None},
        )
        self.assertTrue(all("lastBootedAt" not in item for item in items.values()))  # Xcode 27.2's listing has none

    def test_a_boot_sets_the_time_later_than_any_a_boot_set_and_a_shutdown_leaves_it_as_it_was(self) -> None:
        self.xcrun.add("a", "UDID-1", "Shutdown", "2026-11-30T09:00:00Z")
        self.xcrun.add("b", "UDID-2")
        self.run_it("simctl", "bootstatus", "UDID-1", "-b")
        first = self.xcrun.booted_ats()["UDID-1"]
        self.assertNotEqual(first, "2026-11-30T09:00:00Z")
        self.run_it("simctl", "shutdown", "UDID-1")
        self.assertEqual(self.xcrun.booted_ats()["UDID-1"], first)  # the shutdown leaves it
        self.run_it("simctl", "bootstatus", "UDID-2", "-b")
        self.run_it("simctl", "bootstatus", "UDID-1", "-b")
        again = self.xcrun.booted_ats()
        self.assertEqual(len({first, again["UDID-1"], again["UDID-2"]}), 3)
        self.assertLess(first, again["UDID-2"])
        self.assertLess(again["UDID-2"], again["UDID-1"])
        self.assertEqual(self.xcrun.booted_ats()["UDID-2"], again["UDID-2"])

    def test_a_hand_boot_lists_the_simulator_booted_with_a_new_time_and_leaves_no_call_in_the_calls(self) -> None:
        self.xcrun.add("a", "UDID-1", "Shutdown", "2026-11-30T09:00:00Z")
        self.xcrun.add("b", "UDID-2", "Booted")
        self.xcrun.hand_boot("UDID-1")
        self.xcrun.hand_boot("UDID-2")  # a simulator that is booted, which is used and not booted
        ats = self.xcrun.booted_ats()
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted", "UDID-2": "Booted"})
        self.assertNotIn(ats["UDID-1"], ("2026-11-30T09:00:00Z", stand_ins.BOOTED_AT))
        self.assertNotIn(ats["UDID-2"], ("2026-11-30T09:00:00Z", stand_ins.BOOTED_AT))
        self.assertNotEqual(ats["UDID-1"], ats["UDID-2"])
        self.assertEqual(self.xcrun.calls(), [])

    def test_a_boot_of_a_simulator_that_is_not_there_fails_as_the_tool_does_and_changes_nothing(self) -> None:
        self.xcrun.add("a", "UDID-1")
        got = self.run_it("simctl", "bootstatus", "UDID-9", "-b")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (164, "Invalid device: UDID-9\n"))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})

    def test_a_bootstatus_without_the_flag_that_boots_is_a_call_it_does_not_know_and_boots_nothing(self) -> None:
        self.xcrun.add("a", "UDID-1")
        got = self.run_it("simctl", "bootstatus", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (64, "stand-in xcrun: not a call it knows\n"))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})

    def test_a_control_file_makes_the_boots_fail_and_leaves_the_simulator_shut_down(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.make("bootstatus.fail")
        got = self.run_it("simctl", "bootstatus", "UDID-1", "-b")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (70, "stand-in xcrun: bootstatus failed\n"))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})

    def test_a_boot_that_is_blocked_boots_the_simulator_only_after_the_release(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.make("bootstatus.block")
        child = subprocess.Popen(
            [os.path.join(self.xcrun.bin, "xcrun"), "simctl", "bootstatus", "UDID-1", "-b"],
            stdout=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(stop_process, child)
        self.assertTrue(self.xcrun.wait_for_calls(1))
        time.sleep(0.3)
        self.assertIsNone(child.poll(), "the blocked boot went on before it was released")
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})
        self.xcrun.release()
        child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0)
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted"})

    def test_a_boot_that_hangs_is_killed_with_its_group_and_leaves_the_simulator_shut_down(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.make("bootstatus.hang")
        self.assertEqual(self.run_it("simctl", "bootstatus", "UDID-1", "-b", seconds=1), tools.Outlasted(1))
        direct, grandchild = self.xcrun.wait_for_pids("bootstatus")
        self.assertTrue(wait_until(lambda: not process_exists(direct) and not process_exists(grandchild), within=5.0))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Shutdown"})

    def test_a_creation_makes_the_simulator_and_prints_its_identifier(self) -> None:
        got = self.run_it("simctl", "create", "claude-sim-0123456789ab", "iPhone 16", "iOS-18-0")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.out), (0, "UDID-claude-sim-0123456789ab\n"))
        self.assertEqual(self.xcrun.devices(), [("claude-sim-0123456789ab", "UDID-claude-sim-0123456789ab")])

    def test_every_call_is_written_down_with_its_arguments_in_order(self) -> None:
        self.run_it(*LIST)
        self.run_it("simctl", "delete", "UDID-1")
        self.run_it("simctl", "boot", "UDID-1")
        self.assertEqual(self.xcrun.calls(), [LIST, ["simctl", "delete", "UDID-1"], ["simctl", "boot", "UDID-1"]])
        self.assertEqual(self.xcrun.listings(), 1)

    def test_a_call_it_does_not_know_fails_and_changes_nothing(self) -> None:
        self.xcrun.add("a", "UDID-1")
        got = self.run_it("simctl", "erase", "all")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (64, "stand-in xcrun: not a call it knows\n"))
        self.assertEqual(self.xcrun.devices(), [("a", "UDID-1")])

    def test_a_control_file_makes_the_calls_of_its_kind_fail_with_a_line_on_stderr_until_it_is_taken_away(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.make("delete.fail")
        got = self.run_it("simctl", "delete", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (70, "stand-in xcrun: delete failed\n"))
        self.assertEqual(self.xcrun.devices(), [("a", "UDID-1")])
        listed = self.run_it(*LIST)
        assert isinstance(listed, tools.Finished)
        self.assertEqual(listed.status, 0)  # a listing is no call of that kind
        self.xcrun.unmake("delete.fail")
        got = self.run_it("simctl", "delete", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.status, 0)
        self.assertEqual(self.xcrun.devices(), [])

    def test_a_control_file_makes_the_shutdowns_fail_and_leaves_the_simulator_booted(self) -> None:
        self.xcrun.add("a", "UDID-1", "Booted")
        self.xcrun.make("shutdown.fail")
        got = self.run_it("simctl", "shutdown", "UDID-1")
        assert isinstance(got, tools.Finished)
        self.assertEqual((got.status, got.err), (70, "stand-in xcrun: shutdown failed\n"))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted"})

    def test_a_shutdown_that_hangs_is_killed_with_its_group(self) -> None:
        self.xcrun.add("a", "UDID-1", "Booted")
        self.xcrun.make("shutdown.hang")
        self.assertEqual(self.run_it("simctl", "shutdown", "UDID-1", seconds=1), tools.Outlasted(1))
        direct, grandchild = self.xcrun.wait_for_pids("shutdown")
        self.assertTrue(wait_until(lambda: not process_exists(direct) and not process_exists(grandchild), within=5.0))
        self.assertEqual(self.xcrun.states(), {"UDID-1": "Booted"})

    def test_a_call_that_hangs_writes_down_its_own_id_and_its_sleeps_and_is_killed_with_its_group(self) -> None:
        self.xcrun.make("list.hang")
        self.assertEqual(self.run_it(*LIST, seconds=1), tools.Outlasted(1))
        direct, grandchild = self.xcrun.wait_for_pids("list")
        self.assertNotEqual(direct, grandchild)
        self.assertTrue(wait_until(lambda: not process_exists(direct) and not process_exists(grandchild), within=5.0))

    def test_a_call_that_is_blocked_waits_for_the_release_and_then_goes_on(self) -> None:
        self.xcrun.add("a", "UDID-1")
        self.xcrun.make("list.block")
        child = subprocess.Popen(
            [os.path.join(self.xcrun.bin, "xcrun"), *LIST], stdout=subprocess.PIPE, text=True, start_new_session=True
        )
        self.addCleanup(stop_process, child)
        self.assertTrue(self.xcrun.wait_for_calls(1))
        time.sleep(0.3)
        self.assertIsNone(child.poll(), "the blocked call went on before it was released")
        self.xcrun.release()
        out, _ = child.communicate(timeout=10)
        self.assertEqual(child.returncode, 0)
        self.assertEqual(json.loads(out)["devices"][stand_ins.RUNTIME][0]["udid"], "UDID-1")


class PsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.ps = stand_ins.Ps(scratch_dir(self))

    def run_it(self, *args: str) -> tools.Result:
        return call(self.ps.bin, "ps", *args)

    def test_the_table_has_a_row_that_is_no_emulator_and_then_the_rows_it_was_given(self) -> None:
        row = stand_ins.row(4242, "/sdk/emulator -avd x")
        self.ps.show(row)
        got = self.run_it("-axww", "-o", "pid=,lstart=,command=")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.out.splitlines(), [stand_ins.LAUNCHD, row])

    def test_the_process_of_an_id_is_its_row_without_the_id_and_a_process_that_is_not_there_is_status_1(self) -> None:
        self.ps.show(stand_ins.row(4242, "/sdk/emulator -avd x"))
        found = self.run_it("-p", "4242", "-ww", "-o", "lstart=,command=")
        assert isinstance(found, tools.Finished)
        self.assertEqual(found.out, "Tue Dec  2 20:31:07 2026 /sdk/emulator -avd x\n")
        missing = self.run_it("-p", "4243", "-ww", "-o", "lstart=,command=")
        self.assertEqual(missing, tools.Finished(1, "", ""))

    def test_every_call_is_written_down_and_one_it_does_not_know_fails(self) -> None:
        self.run_it("-axww", "-o", "pid=,lstart=,command=")
        got = self.run_it("aux")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.status, 64)
        calls: List[List[str]] = self.ps.calls()
        self.assertEqual(calls, [["-axww", "-o", "pid=,lstart=,command="], ["aux"]])

    def test_showing_a_table_again_replaces_the_one_before(self) -> None:
        self.ps.show(stand_ins.row(1000, "/sdk/emulator -avd x"))
        self.ps.show()
        got = self.run_it("-axww", "-o", "pid=,lstart=,command=")
        assert isinstance(got, tools.Finished)
        self.assertEqual(got.out.splitlines(), [stand_ins.LAUNCHD])


if __name__ == "__main__":
    unittest.main()
