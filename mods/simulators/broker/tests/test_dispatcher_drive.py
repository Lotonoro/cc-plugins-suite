"""Tests for the drive verbs as a client runs them: through the dispatcher, on a scratch state root.

A `drive start` that reaches the real wrapper's kqueue is run on macOS only; `renew`, `end` and a start
that does not reach it run anywhere. The
command of a start is a Python program that writes the environment it was handed, so a test learns the
ticket and the device's name from the run itself, and the device is made in the fake tool once the
start has returned, as the command would have made it: a fake tool reaches no further than the process
that holds it. The same verbs with stand-in tools on the path, as separate processes, are in
`test_drive_process`.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import unittest
from typing import Any, Dict, List, Tuple
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure
from broker.dispatcher import USAGE, DeviceKit
from broker.errors import StateError
from broker.family import Family
from broker.history import HistoryStore
from broker.leases import Lease, LeaseStore
from broker.policy import Device
from broker.scratch import Scratch
from broker.settings import Config
from broker.stateroot import open_root
from broker.tests import programs
from broker.tests.fake_devices import SpyStarter
from broker.tests.support import hold_in_another_process, stop_process
from broker.tests.test_dispatcher import ON_MACOS, DispatcherCase
from broker.tests.test_leases import record_text
from broker.tickets import Applicant

CAP = 3600
# A name that reaches `state/outside.json` from the leases directory, which is no lease's file.
REACHING = "../outside"
# What a `drive start` is refused with on a state root whose configuration does not name the lease cap.
CAP_NOT_NAMED = (
    "sim-lock: nothing was run: {config} is missing or does not name lease_cap_seconds, so a client of "
    "version 1 may still use this state root, and its sweep would delete a leased device; run configure first"
)
# Writes the environment it was handed to the file argv[1], and exits with the status in argv[3].
THEN_EXITS = programs.WRITE_THE_ENVIRONMENT + "sys.exit(int(sys.argv[3]))\n"
A_STARTUP = Applicant(
    pid=4242,
    cwd="/work/app",
    command=("/bin/sh", "-c", "create boot install"),
    session="session-1",
    project="/work/app/.git",
    klass=protocol.CLASS_INTERACTIVE,
    kind=protocol.KIND_STARTUP,
)


class DriveVerbCase(DispatcherCase):
    def hold_every_slot(self) -> "List[subprocess.Popen[str]]":
        """Every slot held by a process of the test's, in the order of the slots: they end with the test, or when
        the test stops one."""
        os.makedirs(os.path.dirname(self.family), exist_ok=True)
        return [
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}") for slot in range(3)
        ]

    def hold_the_sweep_lock(self) -> "Any":
        os.makedirs(os.path.join(self.root, "state"), exist_ok=True)
        return hold_in_another_process(self, os.path.join(self.root, "state", protocol.SWEEP_LOCK_FILE))

    def store(self) -> LeaseStore:
        return open_root(self.root, 12).leases(self.clock)

    def held(self) -> Tuple[Lease, ...]:
        return self.store().read().held

    def tickets_directory(self) -> str:
        return os.path.join(self.root, "state", protocol.TICKETS_DIRECTORY)

    def write_configuration(self, settings: Dict[str, Any]) -> str:
        """Makes `settings` the root's configuration, as a client that wrote it would have, and returns its path."""
        os.makedirs(self.root, exist_ok=True)
        path = os.path.join(self.root, protocol.CONFIG_FILE)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(settings, handle)
        return path

    def version_1_configuration(self) -> Dict[str, Any]:
        """Every setting but the one that version 2 added, as `configure` of version 1 wrote them."""
        everything = json.loads(Config.defaults(self.root, 12).to_json())
        return {key: value for key, value in everything.items() if key != protocol.KEY_LEASE_CAP}

    def forget_output(self) -> None:
        for stream in (self.out, self.err):
            stream.truncate(0)
            stream.seek(0)

    def deletion_log(self) -> List[Dict[str, Any]]:
        try:
            with open(os.path.join(self.root, "state", protocol.DELETION_LOG_FILE), encoding="utf-8") as handle:
                return [json.loads(line) for line in handle.read().splitlines()]
        except FileNotFoundError:
            return []

    def leased_run(self, seconds: int = CAP, alive: bool = False) -> Device:
        """A ticket of the root, a simulator bearing its name, its scratch directory and a lease that runs
        `seconds` from now; the ticket is dead unless `alive`, and then its flock is held until the test ends."""
        root = open_root(self.root, 12)
        with root.family().gate():
            made = root.tickets().create(A_STARTUP, self.clock.now())
        if alive:
            self.addCleanup(os.close, made.fd)
        else:
            os.close(made.fd)
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(made.record.id), ("UDID-" + made.record.id,))
        self.sims.add(device)
        Scratch(self.scratch_parent).make(made.record.id)
        self.store().write(
            Lease(
                device=device.name,
                ticket=made.record.id,
                session="session-1",
                cwd="/work/app",
                command=("/bin/sh", "-c", "create boot install"),
                deadline=self.clock.now() + seconds,
                disposition=protocol.DISPOSITION_DELETE,
            )
        )
        return device

    def record_beyond_the_leases(self) -> Tuple[str, str]:
        """A valid, live record of the device `REACHING`, kept at `state/outside.json` where that name reaches
        from the leases directory: the path of the file, and its text."""
        path = os.path.join(self.root, "state", "outside" + protocol.LEASE_SUFFIX)
        kept = Lease(
            device=REACHING,
            ticket="3f9a0c5d7e21",
            session="session-1",
            cwd="/work/app",
            command=("/bin/sh", "-c", "create boot install"),
            deadline=self.clock.now() + CAP,
            disposition=protocol.DISPOSITION_DELETE,
        )
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(record_text(kept))
        return path, record_text(kept)

    def assert_the_name_reaching_out_is_no_live_lease(self, action: str) -> None:
        """`drive ACTION REACHING` is refused as a name with no lease is, and the file the name reaches is left as it was."""
        path, planted = self.record_beyond_the_leases()
        self.assertEqual(self.main("drive", action, REACHING), protocol.EXIT_RECLAIMED)
        self.assertEqual(
            self.err_lines(), [f"sim-lock: the lease {REACHING} is not live: its deadline has passed, or none was made"]
        )
        self.assertEqual((self.out.getvalue(), self.sims.calls), ("", []))
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), planted)

    def start(self, status: int = 0) -> int:
        """`drive start` of a command that writes its environment, then exits with `status`."""
        report = os.path.join(self.dir, "report.json")
        command = self.python(THEN_EXITS, report, protocol.VARIABLE_SCRATCH, str(status))
        return self.main("drive", "start", "--", *command)

    def reported(self) -> Dict[str, Any]:
        with open(os.path.join(self.dir, "report.json"), encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data


class ConfiguredCase(DriveVerbCase):
    """A state root that `configure` has written, which is the only kind a `drive start` makes a lease on."""

    def setUp(self) -> None:
        super().setUp()
        self.assertEqual(self.main("configure"), 0)
        self.forget_output()


class CommandLineTest(DriveVerbCase):
    def test_a_drive_that_names_no_action_or_one_it_does_not_have_is_a_usage_error(self) -> None:
        for argv, message in (
            (["drive"], "sim-lock: drive needs start, attach, renew or end"),
            (["drive", "launch"], "sim-lock: unknown drive action 'launch'"),
            (["drive", "-h"], "sim-lock: unknown drive action '-h'"),
        ):
            with self.subTest(argv=argv):
                self.forget_output()
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
                self.assertEqual(self.err_lines()[0], message)
                self.assertIn(USAGE.splitlines()[0], self.err.getvalue())

    def test_a_start_without_a_command_is_a_usage_error_with_or_without_the_dashes(self) -> None:
        for argv in (["drive", "start"], ["drive", "start", "--"]):
            with self.subTest(argv=argv):
                self.forget_output()
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
                self.assertEqual(self.err_lines()[0], "sim-lock: drive start needs a command")

    def test_a_renew_and_an_end_take_the_name_of_one_lease_and_nothing_else(self) -> None:
        for action in ("renew", "end"):
            for argv in (["drive", action], ["drive", action, "a", "b"], ["drive", action, "--bogus"]):
                with self.subTest(argv=argv):
                    self.forget_output()
                    self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
                    self.assertEqual(self.err_lines()[0], f"sim-lock: drive {action} takes the name of one lease")

    def test_a_command_line_that_is_wrong_is_refused_before_the_environment_is_read(self) -> None:
        self.assertEqual(self.main("drive", "renew", env={protocol.STATE_ROOT_SETTING: self.root, "SIM_LOCK_POLL": "1"}), 64)
        self.assertEqual(self.err_lines()[0], "sim-lock: drive renew takes the name of one lease")
        self.assertFalse(os.path.exists(self.root))

    def test_the_usage_names_the_four_actions_and_the_four_codes(self) -> None:
        for text in (
            "broker drive start [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]",
            "broker drive attach [--wait-limit SECONDS] DEVICE",
            "broker drive renew LEASE",
            "broker drive end LEASE",
            f"{protocol.EXIT_RECLAIMED}",
            f"{protocol.EXIT_NOT_ENDED}",
            f"{protocol.EXIT_ATTACH_REFUSED}",
            f"{protocol.EXIT_ATTACH_HELD}",
        ):
            self.assertIn(text, USAGE)


class RenewVerbTest(DriveVerbCase):
    def test_it_moves_the_deadline_to_the_cap_from_now_and_prints_it_and_nothing_else(self) -> None:
        device = self.leased_run()
        self.clock.advance(3500)
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        deadline = self.clock.now() + CAP
        self.assertEqual((self.out.getvalue(), self.err.getvalue()), (f"deadline: {deadline}\n", ""))
        self.assertEqual([lease.deadline for lease in self.held()], [deadline])

    def test_a_renewal_at_3500_seconds_keeps_the_device_past_the_first_deadline_and_the_new_one_ends_it(self) -> None:
        device = self.leased_run()
        self.clock.advance(3500)
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.clock.advance(100)  # 3600 seconds after the start
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [device])
        self.clock.advance(3500 - 1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [device], "the renewed lease is live a second before its deadline")
        self.clock.advance(1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [])

    def test_the_cap_is_the_configurations(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)
        self.forget_output()
        device = self.leased_run()
        self.clock.advance(100)
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual(self.out.getvalue(), f"deadline: {self.clock.now() + 600}\n")

    def test_a_lease_that_is_not_live_is_refused_with_the_code_and_the_line_whether_or_not_a_sweep_has_run(self) -> None:
        device = self.leased_run()
        self.clock.advance(CAP)  # the deadline itself
        line = f"sim-lock: the lease {device.name} is not live: its deadline has passed, or none was made"
        self.assertEqual(self.main("drive", "renew", device.name), protocol.EXIT_RECLAIMED)
        self.assertEqual((self.err_lines(), self.out.getvalue()), ([line], ""))
        self.assertEqual(len(self.held()), 1, "the record is still there: no sweep has run")
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.held(), self.sims.devices), ((), []))
        self.forget_output()
        self.assertEqual(self.main("drive", "renew", device.name), protocol.EXIT_RECLAIMED)
        self.assertEqual(self.err_lines(), [line])

    def test_a_name_no_lease_was_made_for_is_refused_the_same_way(self) -> None:
        self.assertEqual(self.main("drive", "renew", "claude-sim-3f9a0c5d7e21"), protocol.EXIT_RECLAIMED)

    def test_a_name_that_reaches_out_of_the_leases_directory_is_refused_the_same_way_and_the_file_it_reaches_is_left(self) -> None:
        self.assert_the_name_reaching_out_is_no_live_lease("renew")

    def test_a_renewal_that_comes_after_the_sweep_has_read_the_lease_leaves_the_device_and_is_not_refused(self) -> None:
        device = self.leased_run()
        self.clock.advance(CAP - 1)
        renewals: List[int] = []

        def renewed_while_the_sweep_lists() -> None:
            renewals.append(self.main("drive", "renew", device.name))
            self.clock.advance(1)  # the sweep's own time comes after: the old deadline has passed by then

        self.sims.during_list = renewed_while_the_sweep_lists
        self.assertEqual(self.main("sweep"), protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual((renewals, self.sims.devices, self.sims.deleted()), ([0], [device], []))
        self.assertEqual([lease.deadline for lease in self.held()], [self.clock.now() - 1 + CAP])

    def test_a_renewal_that_comes_after_the_deadline_while_the_sweep_lists_is_refused_and_the_device_is_deleted(self) -> None:
        device = self.leased_run()
        self.clock.advance(CAP - 1)
        renewals: List[int] = []

        def renewed_a_second_too_late() -> None:
            if not renewals:  # the sweep lists again once it has deleted the device
                self.clock.advance(1)
                renewals.append(self.main("drive", "renew", device.name))

        self.sims.during_list = renewed_a_second_too_late
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((renewals, self.sims.devices, self.sims.deleted()), ([protocol.EXIT_RECLAIMED], [], [device.name]))

    def test_it_waits_for_no_slot(self) -> None:
        device = self.leased_run()
        self.hold_every_slot()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual(self.clock.sleeps, [])

    def test_it_starts_a_sweep_once_its_output_is_whole_and_so_does_a_refusal(self) -> None:
        device = self.leased_run()
        self.main("drive", "renew", device.name)
        (start,) = self.starter.starts
        self.assertEqual((start.state_root, start.out, start.err), (self.root, self.out.getvalue(), ""))
        self.clock.advance(CAP + 1)
        self.main("drive", "renew", device.name)
        self.assertEqual(len(self.starter.starts), 2)
        self.assertTrue(self.starter.starts[1].err.endswith("its deadline has passed, or none was made\n"))

    def test_a_record_that_cannot_be_read_exits_78_naming_it_and_starts_no_sweep(self) -> None:
        device = self.leased_run()
        path = os.path.join(self.store().directory, device.name + protocol.LEASE_SUFFIX)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.assertEqual(self.main("drive", "renew", device.name), protocol.EXIT_CONFIG)
        self.assertIn(path, self.err_lines()[0])
        self.assertEqual((self.out.getvalue(), self.starter.starts), ("", []))

    def test_a_family_other_than_the_roots_refuses_it_and_changes_nothing(self) -> None:
        device = self.leased_run()
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        before = self.held()
        self.assertEqual(self.main("drive", "renew", device.name), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual((self.held(), self.starter.starts), (before, []))

    def test_it_names_the_ignored_knobs_before_anything_else_as_every_verb_does(self) -> None:
        device = self.leased_run()
        self.env["SIM_LOCK_POLL"] = "1"
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertTrue(self.err_lines()[0].startswith("sim-lock: ignoring SIM_LOCK_POLL"))


class EndVerbTest(DriveVerbCase):
    def test_it_deletes_the_device_for_the_reason_drive_end_clears_the_lease_retires_the_ticket_and_says_nothing(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual((self.out.getvalue(), self.err.getvalue()), ("", ""))
        self.assertEqual((self.sims.devices, self.held()), ([], ()))
        self.assertEqual((os.listdir(self.tickets_directory()), os.listdir(self.scratch_parent)), ([], []))
        (line,) = self.deletion_log()
        self.assertEqual((line["device"], line["result"], line["reason"]), (device.name, "deleted", "drive end"))

    def test_it_makes_the_lease_due_before_the_sweep_looks_at_it(self) -> None:
        device = self.leased_run()
        seen: List[Tuple[int, int]] = []
        self.sims.during_list = lambda: seen.append((self.held()[0].deadline, self.clock.now()))
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(seen[0], (self.clock.now(), self.clock.now()))  # at its first listing, the deadline is the time

    def test_an_end_a_second_after_a_renewal_deletes_the_device_all_the_same(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.clock.advance(1)
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(self.sims.devices, [])

    def test_it_deletes_no_other_device_and_clears_no_other_lease(self) -> None:
        mine, other = self.leased_run(), self.leased_run()
        user = Device(protocol.TOOL_SIMCTL, "my-own-phone", ("UDID-USER",))
        self.sims.add(user)
        self.assertEqual(self.main("drive", "end", mine.name), 0)
        self.assertEqual(sorted(device.name for device in self.sims.devices), sorted([other.name, user.name]))
        self.assertEqual([lease.device for lease in self.held()], [other.name])

    def test_a_lease_that_is_not_live_is_refused_and_no_sweep_of_its_own_runs_but_one_is_started(self) -> None:
        device = self.leased_run()
        self.clock.advance(CAP)
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_RECLAIMED)
        self.assertEqual(
            self.err_lines(),
            [f"sim-lock: the lease {device.name} is not live: its deadline has passed, or none was made"],
        )
        self.assertEqual((self.sims.calls, self.out.getvalue()), ([], ""))
        (start,) = self.starter.starts
        self.assertEqual(start.err, self.err.getvalue())

    def test_a_name_no_lease_was_made_for_is_refused_the_same_way(self) -> None:
        self.assertEqual(self.main("drive", "end", "claude-sim-3f9a0c5d7e21"), protocol.EXIT_RECLAIMED)
        self.assertEqual(self.sims.calls, [])

    def test_a_name_that_reaches_out_of_the_leases_directory_is_refused_the_same_way_and_the_file_it_reaches_is_left(self) -> None:
        self.assert_the_name_reaching_out_is_no_live_lease("end")

    def test_an_end_that_cannot_take_the_sweep_lock_in_60_seconds_exits_90_and_leaves_the_lease_due(self) -> None:
        device = self.leased_run()
        holder = self.hold_the_sweep_lock()
        started = self.clock.time
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_NOT_ENDED)
        self.assertGreaterEqual(self.clock.time - started, 60)
        self.assertLess(self.clock.time - started, 62)
        self.assertEqual(
            self.err_lines(),
            [
                f"sim-lock: the lease {device.name} is due and its device stays until the next sweep: "
                "another sweep held the sweep lock for 60s"
            ],
        )
        self.assertEqual((self.sims.calls, self.sims.devices, self.out.getvalue()), ([], [device], ""))
        self.assertEqual([lease.deadline for lease in self.held()], [int(started)])
        stop_process(holder)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))
        self.assertEqual([line["reason"] for line in self.deletion_log()], ["lease past its deadline"])

    def test_an_end_whose_deletion_fails_exits_90_says_what_the_sweep_said_and_the_next_sweep_retries(self) -> None:
        device = self.leased_run()
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_NOT_ENDED)
        self.assertEqual(
            self.err_lines(),
            [
                f"sim-lock: sweep: deletion failed: {device.name}: exit status 1: Unable to delete",
                f"sim-lock: the lease {device.name} is due and its device stays until the next sweep: the sweep did not end it",
            ],
        )
        self.assertEqual((self.sims.devices, len(self.held())), ([device], 1))
        self.sims.deletion_failures.clear()
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))
        self.assertEqual(
            [(line["result"], line["reason"]) for line in self.deletion_log()], [("failed", "drive end"), ("deleted", "retry")]
        )

    def test_an_end_whose_ticket_is_still_alive_deletes_nothing_exits_90_and_the_sweep_after_the_ticket_dies_does(self) -> None:
        device = self.leased_run(alive=True)
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_NOT_ENDED)
        self.assertTrue(self.err_lines()[-1].endswith("the sweep did not end it"))
        self.assertEqual((self.sims.deleted(), self.sims.devices), ([], [device]))

    def test_a_sweep_that_gets_to_the_device_first_leaves_one_deletion_and_the_end_is_made(self) -> None:
        device = self.leased_run()
        real = LeaseStore.mark_due

        def due_and_then_swept(store: LeaseStore, name: str) -> Any:
            due = real(store, name)
            self.assertEqual(self.main("sweep"), 0)  # another client's sweep, between the end's two steps
            return due

        with mock.patch.object(LeaseStore, "mark_due", due_and_then_swept):
            self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual(
            [(line["device"], line["result"], line["reason"]) for line in self.deletion_log()],
            [(device.name, "deleted", "lease past its deadline")],  # the end's own sweep found it gone, and gave no reason
        )
        self.assertEqual((self.held(), self.sims.devices), ((), []))

    def test_it_waits_for_no_slot(self) -> None:
        device = self.leased_run()
        self.hold_every_slot()
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(self.sims.devices, [])

    def test_a_record_that_cannot_be_read_exits_78_runs_no_sweep_and_is_left_as_it_is(self) -> None:
        device = self.leased_run()
        path = os.path.join(self.store().directory, device.name + protocol.LEASE_SUFFIX)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_CONFIG)
        self.assertEqual((self.sims.calls, self.starter.starts), ([], []))
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "not json")

    def test_a_family_other_than_the_roots_refuses_it_and_ends_nothing(self) -> None:
        device = self.leased_run()
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.main("drive", "end", device.name), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual((self.sims.calls, len(self.held())), ([], 1))

    def test_it_uses_the_scratch_directories_of_the_parent_the_clients_are_given(self) -> None:
        device = self.leased_run()
        other = os.path.join(self.dir, "elsewhere")
        os.makedirs(other)
        self.kit = DeviceKit(scratch=Scratch(other), tools=(self.sims,), starter=self.starter)
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(len(os.listdir(self.scratch_parent)), 1, "the directory is not in the parent the kit names")

    def test_it_starts_no_sweep_of_its_own_when_it_ended_the_lease(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(self.starter.starts, [])


class RefusedStartTest(DriveVerbCase):
    """A `drive start` on a root a client of version 1 may still use: its sweep reads no lease, so it
    would delete the device of a lease, and a root whose configuration does not name the cap is not
    closed to that client."""

    def line(self) -> str:
        return CAP_NOT_NAMED.format(config=os.path.join(self.root, "config.json"))

    def assert_refused_before_anything_is_run(self) -> None:
        mark = os.path.join(self.dir, "ran")
        command = self.python(programs.LEAVE_A_MARK, "ran", mark)
        self.assertEqual(self.main("drive", "start", "--", *command), protocol.EXIT_CONFIG)
        self.assertEqual((self.err_lines(), self.out.getvalue()), ([self.line()], ""))
        self.assertFalse(os.path.exists(mark), "the command ran")
        self.assertFalse(os.path.exists(self.tickets_directory()), "a ticket was made")
        self.assertEqual((self.held(), self.starter.starts, self.clock.sleeps), ((), [], []))

    def test_a_start_on_a_root_with_no_configuration_is_refused_with_78_and_the_line_that_says_to_configure(self) -> None:
        self.assert_refused_before_anything_is_run()
        self.assertFalse(os.path.exists(os.path.join(self.root, "config.json")), "the refusal wrote a configuration")

    def test_a_start_on_a_root_whose_configuration_does_not_name_the_cap_is_refused_the_same_way(self) -> None:
        for what, settings in (
            ("a file of version 1", self.version_1_configuration()),
            ("a file that names one other setting", {"slots": 2}),
            ("a file that names none", {}),
        ):
            with self.subTest(what):
                path = self.write_configuration(settings)
                with open(path, encoding="utf-8") as handle:
                    before = handle.read()
                self.forget_output()
                self.assert_refused_before_anything_is_run()
                with open(path, encoding="utf-8") as handle:
                    self.assertEqual(handle.read(), before, "the refusal changed the configuration")

    def test_a_configuration_that_cannot_be_used_is_refused_for_that_and_not_for_the_cap(self) -> None:
        self.write_configuration({"slots": 0})
        self.assertEqual(self.main("drive", "start", "--", *self.python(programs.EXIT_WITH, "0")), protocol.EXIT_CONFIG)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: .*config\.json: slots must be")

    @ON_MACOS
    def test_configure_is_what_lets_a_start_make_its_lease(self) -> None:
        self.assert_refused_before_anything_is_run()
        self.forget_output()
        self.assertEqual(self.main("configure"), 0)
        self.forget_output()
        self.assertEqual(self.start(), 0)
        self.assertEqual(len(self.held()), 1)

    def test_a_renew_and_an_end_are_not_refused_whatever_the_configuration_says(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))


class StartVerbTest(ConfiguredCase):
    @ON_MACOS
    def test_a_command_that_exited_0_makes_the_lease_and_prints_the_device_the_directory_the_lease_and_the_deadline(self) -> None:
        self.assertEqual(self.start(), 0)
        (ticket,) = self.tickets()
        device = devices.device_name(ticket["id"])
        deadline = self.clock.now() + CAP
        self.assertEqual(
            self.out.getvalue(),
            f"device: {device}\nscratch: {os.path.join(self.scratch_parent, device)}\nlease: {device}\ndeadline: {deadline}\n",
        )
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(
            self.held(),
            (Lease(device, ticket["id"], str(os.getppid()), os.getcwd(), tuple(ticket["command"]), deadline, "delete"),),
        )

    @ON_MACOS
    def test_the_run_is_an_interactive_one_of_kind_startup_and_its_length_is_recorded_under_that_kind(self) -> None:
        self.assertEqual(self.start(), 0)
        (ticket,) = self.tickets()
        self.assertEqual((ticket["class"], ticket["kind"], ticket["needs_slot"], ticket["device"]), ("interactive", "startup", True, None))
        history = HistoryStore(os.path.join(self.root, "state")).read()
        self.assertEqual(dict(history.runs), {"startup": (0,)})
        self.assertEqual([grant.klass for grant in history.grants], ["interactive"])

    @ON_MACOS
    def test_the_command_is_handed_the_name_and_the_directory_the_lines_name(self) -> None:
        self.assertEqual(self.start(), 0)
        environment = self.reported()["environment"]
        lines = dict(line.split(": ", 1) for line in self.out.getvalue().splitlines())
        self.assertEqual(environment[protocol.VARIABLE_DEVICE], lines["device"])
        self.assertEqual(environment[protocol.VARIABLE_SCRATCH], lines["scratch"])
        self.assertEqual(lines["lease"], lines["device"])
        self.assertTrue(self.reported()["directory"])

    @ON_MACOS
    def test_the_deadline_is_the_cap_the_configuration_gives_from_the_time_the_lease_is_made(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)
        self.forget_output()
        self.assertEqual(self.start(), 0)
        (lease,) = self.held()
        self.assertEqual(lease.deadline, self.clock.now() + 600)
        self.assertEqual(self.out.getvalue().splitlines()[-1], f"deadline: {lease.deadline}")

    @ON_MACOS
    def test_a_command_that_failed_exits_with_its_status_makes_no_lease_and_the_next_sweep_deletes_its_device(self) -> None:
        self.assertEqual(self.start(status=7), 7)
        self.assertEqual((self.held(), self.out.getvalue(), self.err.getvalue()), ((), "", ""))
        ticket = self.reported()["environment"][protocol.VARIABLE_TICKET]
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(ticket), ("UDID-1",))
        self.sims.add(device)  # what the command made before it failed
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))
        (line,) = self.deletion_log()
        self.assertEqual((line["device"], line["reason"]), (device.name, "dead ticket"))

    @ON_MACOS
    def test_the_ticket_is_held_until_the_lease_is_made_so_a_sweep_in_between_finds_the_device_owned(self) -> None:
        real = LeaseStore.write
        verdicts: List[bool] = []

        def after_a_sweep(store: LeaseStore, lease: Lease) -> None:
            self.sims.add(Device(protocol.TOOL_SIMCTL, lease.device, ("UDID-1",)))  # made by the command, not yet leased
            root = open_root(self.root, 12)
            verdicts.append(all(seen.alive for seen in root.tickets().scan()))
            self.assertEqual(self.main("sweep"), 0)
            real(store, lease)

        with mock.patch.object(LeaseStore, "write", after_a_sweep):
            self.assertEqual(self.start(), 0)
        self.assertEqual(verdicts, [True])
        self.assertEqual((len(self.sims.devices), self.sims.deleted(), self.deletion_log()), (1, [], []))
        self.assertEqual(self.main("sweep"), 0)  # the ticket is dead now, and the lease alone keeps the device
        self.assertEqual((len(self.sims.devices), self.sims.deleted(), len(self.held())), (1, [], 1))

    @ON_MACOS
    def test_the_slot_is_free_and_the_ticket_dead_once_the_start_has_exited_and_the_lease_holds_neither(self) -> None:
        self.assertEqual(self.start(), 0)
        root = open_root(self.root, 12)
        family: Family = root.family()
        with family.gate():
            held = family.probe_all()
        self.assertEqual(held, (False, False, False))
        (seen,) = root.tickets().scan()
        self.assertFalse(seen.alive)
        self.assertEqual(len(self.held()), 1)

    def test_a_start_that_waits_says_what_a_run_says_starts_its_sweep_then_and_makes_no_lease_when_it_gives_up(self) -> None:
        self.hold_every_slot()
        self.assertEqual(self.start(), protocol.EXIT_TIMEOUT)
        self.assertEqual((self.out.getvalue(), self.held()), ("", ()))
        (start,) = self.starter.starts
        self.assertRegex(start.err.splitlines()[-1], r"^sim-lock: ticket [0-9a-f]{12}: place 1, ")
        self.assertIn("gave up after 3600s", self.err.getvalue())

    @ON_MACOS
    def test_a_start_that_is_admitted_at_once_starts_its_sweep_before_its_command_runs(self) -> None:
        marks: List[bool] = []
        mark = os.path.join(self.dir, "mark")

        class Marking(SpyStarter):
            def start(self, root: Any, environ: Any) -> None:
                marks.append(os.path.exists(mark))
                super().start(root, environ)

        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.sims,), starter=Marking(self.out, self.err))
        self.assertEqual(
            self.main("drive", "start", "--", *self.python(programs.LEAVE_A_MARK, "ran", mark)), 0
        )
        self.assertEqual((marks, os.path.exists(mark), len(self.kit.starter.starts)), ([False], True, 1))  # type: ignore[attr-defined]

    @ON_MACOS
    def test_a_lease_that_cannot_be_made_ends_the_start_with_78_and_the_line_and_prints_none_of_the_lines(self) -> None:
        with mock.patch.object(LeaseStore, "write", side_effect=StateError("cannot write the lease: no room")):
            self.assertEqual(self.start(), protocol.EXIT_CONFIG)
        self.assertEqual(self.err_lines()[-1], "sim-lock: cannot write the lease: no room")
        self.assertEqual(self.out.getvalue(), "")
        root = open_root(self.root, 12)
        (seen,) = root.tickets().scan()
        self.assertFalse(seen.alive)

    def test_a_command_that_cannot_be_started_exits_127_and_makes_no_lease(self) -> None:
        self.assertEqual(self.main("drive", "start", "/nonexistent/command"), protocol.EXIT_NOT_FOUND)
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))

    @ON_MACOS
    def test_a_command_with_flags_of_its_own_is_taken_with_or_without_the_dashes(self) -> None:
        self.assertEqual(self.main("drive", "start", "/bin/sh", "-c", "exit 3"), 3)
        self.assertEqual(self.main("drive", "start", "--", "/bin/sh", "-c", "exit 4"), 4)

    def test_a_family_other_than_the_roots_refuses_it_and_runs_nothing(self) -> None:
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.start(), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual((self.starter.starts, os.path.exists(os.path.join(self.dir, "report.json"))), ([], False))

    @ON_MACOS
    def test_a_session_the_environment_names_is_the_leases(self) -> None:
        self.env[protocol.SESSION_VARIABLE] = "session-from-claude"
        self.assertEqual(self.start(), 0)
        self.assertEqual([lease.session for lease in self.held()], ["session-from-claude"])

    @ON_MACOS
    def test_two_starts_make_two_leases_on_two_devices(self) -> None:
        self.assertEqual(self.start(), 0)
        self.assertEqual(self.start(), 0)
        self.assertEqual(len({lease.device for lease in self.held()}), 2)

    @ON_MACOS
    def test_the_name_a_start_prints_is_the_name_a_renew_and_an_end_take(self) -> None:
        self.assertEqual(self.start(), 0)
        lease = re.search(r"^lease: (\S+)$", self.out.getvalue(), re.MULTILINE)
        assert lease is not None
        self.sims.add(Device(protocol.TOOL_SIMCTL, lease.group(1), ("UDID-1",)))
        self.forget_output()
        self.assertEqual(self.main("drive", "renew", lease.group(1)), 0)
        self.assertEqual(self.main("drive", "end", lease.group(1)), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))

    @ON_MACOS
    def test_the_status_lists_the_lease_a_start_made_and_a_renewal_moved_and_none_once_it_is_ended(self) -> None:
        self.assertEqual(self.start(), 0)
        (made,) = self.held()
        self.sims.add(Device(protocol.TOOL_SIMCTL, made.device, ("UDID-1",)))
        self.clock.advance(100)
        self.assertEqual(self.main("drive", "renew", made.device), 0)
        self.forget_output()
        self.assertEqual(self.main("status", "--json"), 0)
        (listed,) = json.loads(self.out.getvalue())[protocol.STATUS_LEASES]
        self.assertEqual(listed[protocol.LEASE_DEVICE], made.device)
        self.assertEqual(listed[protocol.LEASE_DEADLINE], made.deadline + 100)
        self.assertEqual(self.main("drive", "end", made.device), 0)
        self.forget_output()
        self.assertEqual(self.main("status", "--json"), 0)
        self.assertEqual(json.loads(self.out.getvalue())[protocol.STATUS_LEASES], [])


if __name__ == "__main__":
    unittest.main()
