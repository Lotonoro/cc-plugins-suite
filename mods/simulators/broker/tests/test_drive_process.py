"""Process tests of the drive verbs: real clients, wrappers, commands and sweeps, on a scratch state root.

As in `test_sweep_process`, each test starts the real client, `python -m broker.dispatcher`, in an
environment whose path has the stand-ins for `xcrun` and `ps` first, so a test reaches no real
simulator and signals only a process it started. The startup's command makes its device the way a
skill's does, under the name the client handed it, and a test that must be past a lease's deadline
writes the deadline into the record instead of waiting for it: a lease lives by its deadline alone.

A sweep that a client starts outlives the client, so a test waits for the sweeps of its root, by the
process ids the clients noted in the sweep log, before its directories go.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
import unittest
from typing import Any, Dict, List

from broker import protocol
from broker.tests.process_case import wait_until
from broker.tests.support import wait_for_the_sweeps_of
from broker.tests.test_dispatcher_drive import CAP_NOT_NAMED
from broker.tests.test_sweep_process import MAKES_A_DEVICE, ON_MACOS, WAITS, SweepProcessCase, parent_of

# The command of a startup: makes its device under the name it was handed, as a skill's command does,
# writes down what a test needs of it, and exits with the status in $STATUS. `$0` is the test's own
# directory, so that the process names its test.
STARTS_A_DEVICE = """
xcrun simctl create "$CLAUDE_SIMULATORS_DEVICE" type runtime > "$MARKS/udid"
echo "$CLAUDE_SIMULATORS_DEVICE" > "$MARKS/device"
echo "$CLAUDE_SIMULATORS_SCRATCH" > "$MARKS/scratch"
exit "${STATUS:-0}"
"""
LINE_NAMES = ["device", "scratch", "lease", "deadline"]


class DriveProcessCase(SweepProcessCase):
    # What the tests run ---------------------------------------------------------------------------

    def drive_start(self, status: int = 0) -> "subprocess.CompletedProcess[str]":
        """A `drive start` of the command above, ended, and the sweeps its client started ended too."""
        done = self.client(
            "drive", "start", "--", "/bin/sh", "-c", STARTS_A_DEVICE, self.dir, env={"STATUS": str(status)}
        )
        if os.path.exists(self.path("scratch")):
            self.directories.append(self.written("scratch"))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        return done

    def started(self) -> Dict[str, str]:
        """The lines of a `drive start` that went well, by their names."""
        done = self.drive_start()
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        return self.lines_of(done.stdout)

    @staticmethod
    def lines_of(out: str) -> Dict[str, str]:
        return dict(line.split(": ", 1) for line in out.splitlines())

    def age(self, device: str, seconds_left: int) -> None:
        """Writes into the lease's record the deadline it would have `seconds_left` from now, which is
        in the past when that is negative: the lease lives by its deadline alone."""
        record = self.lease_record(device)
        record["deadline"] = int(time.time()) + seconds_left
        with open(self.lease_path(device), "w", encoding="utf-8") as handle:
            json.dump(record, handle)

    # What the tests read ---------------------------------------------------------------------------

    def lease_path(self, device: str) -> str:
        return os.path.join(self.state, protocol.LEASES_DIRECTORY, device + protocol.LEASE_SUFFIX)

    def lease_record(self, device: str) -> Dict[str, Any]:
        with open(self.lease_path(device), encoding="utf-8") as handle:
            record: Dict[str, Any] = json.load(handle)
        return record

    def leases(self) -> List[str]:
        try:
            return sorted(os.listdir(os.path.join(self.state, protocol.LEASES_DIRECTORY)))
        except FileNotFoundError:
            return []

    def ticket_record(self, ticket: str) -> Dict[str, Any]:
        path = os.path.join(self.state, protocol.TICKETS_DIRECTORY, ticket + protocol.TICKET_SUFFIX)
        with open(path, encoding="utf-8") as handle:
            record: Dict[str, Any] = json.load(handle)
        return record

    def slots_held(self) -> List[bool]:
        return [self.slot_is_held(slot) for slot in range(3)]


class StartProcessTest(DriveProcessCase):
    @ON_MACOS
    def test_a_start_leaves_the_device_leased_with_the_lines_printed_and_no_sweep_takes_it(self) -> None:
        lines = self.started()
        self.assertEqual(list(lines), LINE_NAMES)
        device = lines["device"]
        ticket = device[len(protocol.DEVICE_PREFIX) :]
        self.assertEqual(self.xcrun.devices(), [(device, self.written("udid"))])
        self.assertEqual((lines["lease"], lines["scratch"]), (device, self.written("scratch")))
        record = self.lease_record(device)
        self.assertEqual(
            (record["device"], record["ticket"], record["disposition"], record["deadline"]),
            (device, ticket, "delete", int(lines["deadline"])),
        )
        self.assertAlmostEqual(record["deadline"], time.time() + 3600, delta=60)
        self.assertEqual(record["command"], ["/bin/sh", "-c", STARTS_A_DEVICE, self.dir])
        self.sweep_by_a_client_call()  # the ticket is dead, and the lease alone keeps the device
        self.assertEqual(self.xcrun.devices(), [(device, self.written("udid"))])
        self.assertEqual((self.records(), os.path.isdir(lines["scratch"]), self.deletions()), ([ticket], True, []))

    def test_a_start_on_a_root_with_no_configuration_exits_78_with_the_line_and_runs_nothing_and_starts_no_sweep(self) -> None:
        config = os.path.join(self.root, protocol.CONFIG_FILE)
        os.unlink(config)
        done = self.client("drive", "start", "--", "/bin/sh", "-c", STARTS_A_DEVICE, self.dir)
        self.assertEqual(
            (done.returncode, done.stdout, done.stderr),
            (protocol.EXIT_CONFIG, "", CAP_NOT_NAMED.format(config=config) + "\n"),
        )
        self.assertEqual((self.xcrun.devices(), self.records(), self.leases()), ([], [], []))
        self.assertFalse(os.path.exists(self.path("device")), "the command ran")
        self.assertEqual(self.log(protocol.SWEEP_LOG_FILE), [], "a sweep ran")

    @ON_MACOS
    def test_a_start_whose_command_fails_exits_with_its_status_leaves_no_lease_and_the_next_sweep_deletes_the_device(
        self,
    ) -> None:
        done = self.drive_start(status=7)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (7, "", ""))
        device = self.written("device")
        self.assertEqual((self.xcrun.devices(), self.leases()), ([(device, self.written("udid"))], []))
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.devices(), self.records(), self.leases()), ([], [], []))
        self.assertFalse(os.path.exists(self.written("scratch")))
        (line,) = self.deletions()
        self.assertEqual((line["device"], line["reason"], line["result"]), (device, "dead ticket", "deleted"))

    @ON_MACOS
    def test_a_start_killed_while_its_command_runs_leaves_no_lease_and_its_device_goes_with_the_next_sweep(self) -> None:
        client = self.spawn("drive", "start", "--", "/bin/sh", "-c", MAKES_A_DEVICE, self.dir)
        self.assertTrue(wait_until(lambda: os.path.exists(self.path("made")), within=60.0), "the command never made its device")
        wait_for_the_sweeps_of(self, self.root, within=30.0)  # the start's own: its ticket was alive
        self.directories.append(self.written("scratch"))
        command = int(self.written("pid"))
        self.addCleanup(self.kill_if_still_the_command, command)
        wrapper = parent_of(command)
        self.end(client.pid, wrapper, command)
        client.wait(timeout=30)
        self.assertTrue(wait_until(lambda: self.gone(wrapper, command), within=30.0))
        self.assertEqual(self.leases(), [])
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.devices(), self.records(), self.leases()), ([], [], []))
        (line,) = self.deletions()
        self.assertEqual(line["reason"], "dead ticket")

    @ON_MACOS
    def test_a_startup_holds_a_slot_as_an_interactive_run_while_its_command_runs_and_its_lease_holds_none(self) -> None:
        client = self.spawn("drive", "start", "--", "/bin/sh", "-c", WAITS, self.dir)
        self.assertTrue(wait_until(lambda: os.path.exists(self.path("started")), within=60.0), "the command never ran")
        self.addCleanup(self.kill_if_still_the_command, int(self.written("pid")))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual(self.slots_held(), [True, False, False])
        (ticket,) = self.records()
        record = self.ticket_record(ticket)
        self.assertEqual((record["class"], record["kind"]), (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP))
        self.release()
        status, out, err = self.finish(client)
        self.assertEqual((status, err), (0, ""))
        lines = self.lines_of(out)
        self.assertEqual(list(lines), LINE_NAMES)
        self.directories.append(lines["scratch"])
        self.assertEqual(self.slots_held(), [False, False, False])
        self.assertEqual(self.leases(), [lines["lease"] + protocol.LEASE_SUFFIX])


@ON_MACOS
class RenewAndEndProcessTest(DriveProcessCase):
    def test_a_renewal_prints_the_cap_from_now_and_an_end_deletes_the_device_and_clears_the_lease_the_ticket_and_the_directory(
        self,
    ) -> None:
        lines = self.started()
        device = lines["device"]
        self.age(device, 120)
        renewed = self.client("drive", "renew", device)
        self.assertEqual((renewed.returncode, renewed.stderr), (0, ""))
        printed = self.lines_of(renewed.stdout)
        self.assertEqual(list(printed), ["deadline"])
        self.assertAlmostEqual(int(printed["deadline"]), time.time() + 3600, delta=60)
        self.assertEqual(self.lease_record(device)["deadline"], int(printed["deadline"]))
        wait_for_the_sweeps_of(self, self.root, within=30.0)  # the renewal started one
        ended = self.client("drive", "end", device)
        self.assertEqual((ended.returncode, ended.stdout, ended.stderr), (0, "", ""))
        self.assertEqual((self.xcrun.devices(), self.leases(), self.records()), ([], [], []))
        self.assertFalse(os.path.exists(lines["scratch"]))
        (line,) = self.deletions()
        self.assertEqual((line["device"], line["reason"], line["result"]), (device, "drive end", "deleted"))

    def test_a_lease_past_its_deadline_is_reclaimed_by_the_first_client_call_after_it_and_a_renewal_is_refused(self) -> None:
        lines = self.started()
        device = lines["device"]
        self.age(device, -5)
        refused = self.client("drive", "renew", device)  # a client call: it starts the sweep that reclaims
        self.assertEqual(
            (refused.returncode, refused.stdout, refused.stderr),
            (protocol.EXIT_RECLAIMED, "", f"sim-lock: the lease {device} is not live: its deadline has passed, or none was made\n"),
        )
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual((self.xcrun.devices(), self.leases(), self.records()), ([], [], []))
        self.assertFalse(os.path.exists(lines["scratch"]))
        (line,) = self.deletions()
        self.assertEqual((line["device"], line["reason"]), (device, "lease past its deadline"))
        again = self.client("drive", "renew", device)  # the record is gone now, and the answer is the same
        self.assertEqual((again.returncode, again.stdout), (protocol.EXIT_RECLAIMED, ""))

    def test_an_end_of_a_lease_that_is_not_live_exits_89_and_leaves_the_device_to_the_sweep_it_starts(self) -> None:
        device = self.started()["device"]
        self.age(device, -5)
        refused = self.client("drive", "end", device)
        self.assertEqual((refused.returncode, refused.stdout), (protocol.EXIT_RECLAIMED, ""))
        self.assertIn("is not live", refused.stderr)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual((self.xcrun.devices(), self.leases()), ([], []))
        (line,) = self.deletions()
        self.assertEqual(line["reason"], "lease past its deadline")

    def test_an_end_that_comes_while_a_sweep_lists_deletes_the_device_once_and_both_end_well(self) -> None:
        device = self.started()["device"]
        udid = self.written("udid")
        self.xcrun.make("list.block")
        before = len(self.xcrun.calls())
        sweep = self.spawn("sweep")
        self.assertTrue(self.xcrun.wait_for_calls(before + 1), "the sweep never listed")  # it holds the sweep lock
        end = self.spawn("drive", "end", device)
        self.assertTrue(
            wait_until(lambda: self.lease_record(device)["deadline"] <= int(time.time()), within=30.0),
            "the end never made the lease due",
        )
        self.xcrun.release()
        self.assertEqual((sweep.communicate(timeout=60), sweep.returncode), (("", ""), 0))
        self.assertEqual((end.communicate(timeout=90), end.returncode), (("", ""), 0))
        self.assertEqual(self.xcrun.deleted(), [udid])
        self.assertEqual((self.xcrun.devices(), self.leases(), self.records()), ([], [], []))
        (line,) = self.deletions()
        self.assertEqual((line["device"], line["reason"], line["result"]), (device, "drive end", "deleted"))

    def test_an_end_whose_deletion_fails_exits_90_naming_why_and_the_next_sweep_deletes_the_device(self) -> None:
        device = self.started()["device"]
        self.xcrun.make("delete.fail")
        failed = self.client("drive", "end", device)
        self.assertEqual((failed.returncode, failed.stdout), (protocol.EXIT_NOT_ENDED, ""))
        self.assertEqual(
            failed.stderr.splitlines(),
            [
                f"sim-lock: sweep: deletion failed: {device}: exit status 70: stand-in xcrun: delete failed",
                f"sim-lock: the lease {device} is due and its device stays until the next sweep: the sweep did not end it",
            ],
        )
        self.assertEqual((self.xcrun.devices(), self.leases()), ([(device, self.written("udid"))], [device + protocol.LEASE_SUFFIX]))
        self.xcrun.unmake("delete.fail")
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.devices(), self.leases(), self.records()), ([], [], []))
        self.assertEqual(
            [(line["result"], line["reason"]) for line in self.deletions()], [("failed", "drive end"), ("deleted", "retry")]
        )


if __name__ == "__main__":
    unittest.main()
