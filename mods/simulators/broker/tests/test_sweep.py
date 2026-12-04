"""Tests for the sweep runner: its steps in order, what it logs, what it leaves and how it ends.

The device tools and the leases are fakes. The tickets are real records on a scratch state root, made
as a run makes them: a ticket is alive while the test holds its descriptor, and dead once it closes
it. The scratch directories are real directories in a scratch parent that is spelled under `/tmp`,
which is where the sweep may remove them. The decision itself is tested apart, from values alone;
these tests are about the order the runner takes its steps in, what it asks of the tools, and what
is left in the state root and in the logs.
"""

from __future__ import annotations

import dataclasses
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import unittest
from typing import Any, Dict, List, Optional
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure
from broker.emulators import Emulators
from broker.errors import StateError
from broker.leases import Lease, UnreadableLease
from broker.policy import Device
from broker.simctl import Simctl
from broker.stateroot import open_root
from broker.sweep import Outcome, Sweep, remove_directory
from broker.tests.fake_devices import FakeLeases, FakeTool, every_deletion_is_logged
from broker.tests.support import (
    EPOCH,
    FakeClock,
    gate_is_held,
    hold_in_another_process,
    outside_tmp_dir,
    scratch_dir,
    stop_process,
)
from broker.tickets import Applicant, TicketStore

NOW = EPOCH
APPLICANT = Applicant(
    pid=4242,
    cwd="/work/app",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/work/app/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)
STARTED = "Tue Dec 2 20:31:07 2026"


def close_quietly(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        pass  # the test closed it already


class SweepCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.root = open_root(os.path.join(self.dir, "root"), 12)
        # The scratch parent is the test's directory as `/tmp` spells it, since the sweep removes a
        # directory only when its path starts with `/tmp`, and `scratch_dir` gives the real path.
        self.parent = os.path.join("/tmp", os.path.basename(self.dir), "scratch")
        os.makedirs(self.parent)
        self.clock = FakeClock()
        family = self.root.family()
        self.sims = FakeTool(protocol.TOOL_SIMCTL, family=family)
        self.emulators = FakeTool(protocol.TOOL_EMULATOR, family=family)
        self.leases = FakeLeases(clock=self.clock)
        self.state_dirs = [self.root.state_dir]  # a test that sweeps another root adds its directory
        self.log_is_written = True  # the one test that makes the deletion log unwritable says it is not
        self.addCleanup(self.check_every_deletion_is_logged)  # a cleanup, so that it runs before the directory goes

    def check_every_deletion_is_logged(self) -> None:
        """Whatever a test is about, each deletion a fake tool was asked for has its line in a deletion log."""
        if self.log_is_written:
            every_deletion_is_logged(self, (self.emulators, self.sims), self.state_dirs)

    # What the tests build ----------------------------------------------------------------------

    def ticket(self, alive: bool = False) -> str:
        """A ticket of this state root, made as a run makes it: alive while its descriptor is open."""
        with self.root.family().gate():
            made = self.root.tickets().create(APPLICANT, self.clock.now())
        if alive:
            self.addCleanup(close_quietly, made.fd)
        else:
            os.close(made.fd)
        return made.record.id

    def sim(self, ticket: str, udid: str = "UDID-1") -> Device:
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(ticket), (udid,))
        self.sims.add(device)
        return device

    def emulator(self, ticket: str) -> Device:
        device = Device(protocol.TOOL_EMULATOR, devices.device_name(ticket), ("4242", STARTED))
        self.emulators.add(device)
        return device

    def scratch(self, ticket: str) -> str:
        """The ticket's scratch directory, made with a file in it."""
        path = devices.scratch_path(ticket, self.parent)
        os.makedirs(path)
        with open(os.path.join(path, "file"), "w", encoding="utf-8") as handle:
            handle.write("x")
        return path

    def lease(self, device: Device, ticket: str, seconds_left: int) -> Lease:
        """A lease of the device, as the fake lease source holds it, that is live for `seconds_left` more seconds."""
        kept = Lease(
            device=device.name,
            ticket=ticket,
            session="session-1",
            cwd="/work/app",
            command=("xcrun", "simctl", "create"),
            deadline=NOW + seconds_left,
            disposition=protocol.DISPOSITION_DELETE,
        )
        self.leases.leases.append(kept)
        return kept

    # What the tests ask ------------------------------------------------------------------------

    def sweep(self, wait: int = 0, ended: Optional[str] = None, **changes: Any) -> Outcome:
        arguments: Dict[str, Any] = dict(scratch_parent=self.parent)
        arguments.update(changes)
        return Sweep(self.root, self.clock, [self.emulators, self.sims], self.leases, **arguments).run(wait, ended)

    @property
    def tickets_directory(self) -> str:
        return os.path.join(self.root.state_dir, protocol.TICKETS_DIRECTORY)

    def records(self) -> List[str]:
        """The identifiers of the ticket records in the state root, in order."""
        try:
            names = os.listdir(self.tickets_directory)
        except FileNotFoundError:
            return []
        suffix = protocol.TICKET_SUFFIX
        return sorted(name[: -len(suffix)] for name in names if name.endswith(suffix) and not name.startswith("."))

    def log(self, name: str) -> List[Dict[str, Any]]:
        try:
            with open(os.path.join(self.root.state_dir, name), encoding="utf-8") as handle:
                return [json.loads(line) for line in handle.read().splitlines()]
        except FileNotFoundError:
            return []

    def deletions(self) -> List[Dict[str, Any]]:
        return self.log(protocol.DELETION_LOG_FILE)

    def notes(self) -> List[Dict[str, Any]]:
        return self.log(protocol.SWEEP_LOG_FILE)


class WhatItDeletesTest(SweepCase):
    def test_the_device_of_a_dead_ticket_is_deleted_and_its_record_and_scratch_directory_go_in_the_same_sweep(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        outcome = self.sweep()
        self.assertEqual(outcome, Outcome(0, ()))
        self.assertEqual(self.sims.devices, [])
        self.assertFalse(os.path.exists(scratch))
        self.assertEqual(self.records(), [])
        self.assertEqual(
            self.deletions(),
            [
                {
                    "at": NOW,
                    "action": "delete",
                    "result": "deleted",
                    "tool": "simctl",
                    "device": device.name,
                    "reason": "dead ticket",
                    "detail": None,
                }
            ],
        )
        self.assertEqual(self.sims.calls, ["list", f"delete {device.name}", "list"])

    def test_an_emulator_of_a_dead_ticket_is_deleted_the_same_way(self) -> None:
        ticket = self.ticket()
        device = self.emulator(ticket)
        scratch = self.scratch(ticket)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.emulators.devices, [])
        self.assertFalse(os.path.exists(scratch))
        self.assertEqual(self.records(), [])
        (line,) = self.deletions()
        self.assertEqual((line["tool"], line["device"], line["reason"]), ("emulator", device.name, "dead ticket"))

    def test_every_dead_ticket_s_devices_of_both_tools_are_deleted_in_one_sweep_and_each_has_a_log_line(self) -> None:
        first, second, third = self.ticket(), self.ticket(), self.ticket()
        self.sim(first)
        self.emulator(second)
        self.sim(third)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.emulators.devices, self.records()), ([], [], []))
        logged = {(line["tool"], line["device"]) for line in self.deletions()}
        self.assertEqual(
            logged,
            {
                ("simctl", devices.device_name(first)),
                ("emulator", devices.device_name(second)),
                ("simctl", devices.device_name(third)),
            },
        )

    def test_the_time_of_a_line_is_the_time_of_its_deletion(self) -> None:
        self.sim(self.ticket())
        self.sim(self.ticket(), "UDID-2")
        self.sims.during_delete = lambda device: self.clock.advance(7)
        self.sweep()
        self.assertEqual([line["at"] for line in self.deletions()], [NOW, NOW + 7])

    def test_a_device_of_a_ticket_whose_flock_is_held_is_left_with_its_record_and_its_scratch_directory(self) -> None:
        ticket = self.ticket(alive=True)
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual(self.sims.deleted(), [])
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(self.records(), [ticket])
        self.assertEqual(self.deletions(), [])

    def test_a_device_whose_ticket_has_no_record_in_this_state_root_is_another_roots_and_is_left(self) -> None:
        foreign = "0123456789ab"
        device = self.sim(foreign)
        scratch = self.scratch(foreign)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual(self.sims.deleted(), [])
        self.assertTrue(os.path.isdir(scratch))

    def test_a_device_whose_ticket_record_cannot_be_read_is_left_and_the_sweep_says_so(self) -> None:
        ticket = "0123456789ab"
        os.makedirs(self.tickets_directory)
        with open(os.path.join(self.tickets_directory, ticket + ".json"), "w", encoding="utf-8") as handle:
            handle.write("{ not a record")
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        outcome = self.sweep()
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual(self.sims.deleted(), [])
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(self.records(), [ticket])
        (line,) = self.notes()
        self.assertEqual((line["at"], line["event"]), (NOW, "record unreadable"))
        self.assertIn(device.name, line["detail"])
        self.assertIn("is not JSON", line["detail"])
        self.assertEqual(outcome.code, 0)
        self.assertEqual(outcome.notes, (f"record unreadable: {line['detail']}",))

    def test_a_device_without_the_prefix_is_never_named_in_a_call_whatever_its_name(self) -> None:
        dead = self.ticket()
        for name in ("iPhone 16", dead, "claude-sim", "claude-sim-", f"my-claude-sim-{dead}", f"CLAUDE-SIM-{dead}"):
            self.sims.add(Device(protocol.TOOL_SIMCTL, name, ("UDID-" + name,)))
            self.emulators.add(Device(protocol.TOOL_EMULATOR, name, ("1", STARTED)))
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.deleted(), self.emulators.deleted()), ([], []))
        self.assertEqual(self.deletions(), [])

    def test_a_prefixed_name_that_is_no_ticket_s_is_never_named_in_a_call(self) -> None:
        self.ticket()
        for name in (devices.device_name("0123456789ab") + "0", devices.device_name("0123456789")):
            self.sims.add(Device(protocol.TOOL_SIMCTL, name, ("UDID",)))
        self.sweep()
        self.assertEqual(self.sims.deleted(), [])

    def test_a_device_the_listing_shows_twice_is_deleted_by_each_of_its_handles(self) -> None:
        ticket = self.ticket()
        self.sim(ticket, "UDID-1")
        self.sim(ticket, "UDID-2")
        self.sweep()
        self.assertEqual(self.sims.devices, [])
        self.assertEqual(len(self.sims.deleted()), 2)
        self.assertEqual(self.records(), [])


class RecordsAndDirectoriesTest(SweepCase):
    def test_a_dead_ticket_with_no_device_is_retired_with_its_scratch_directory(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.records(), [])
        self.assertFalse(os.path.exists(scratch))
        self.assertEqual(self.deletions(), [])

    def test_a_dead_ticket_that_made_no_scratch_directory_is_retired_too(self) -> None:
        self.ticket()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.records(), [])

    def test_a_live_ticket_is_never_retired(self) -> None:
        ticket = self.ticket(alive=True)
        scratch = self.scratch(ticket)
        self.sweep()
        self.assertEqual(self.records(), [ticket])
        self.assertTrue(os.path.isdir(scratch))

    def test_a_record_that_cannot_be_read_is_never_retired(self) -> None:
        os.makedirs(self.tickets_directory)
        path = os.path.join(self.tickets_directory, "0123456789ab.json")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("[]")
        self.sweep()
        self.assertEqual(self.records(), ["0123456789ab"])

    def test_the_record_stays_while_its_device_is_listed_and_goes_in_the_sweep_that_sees_the_device_gone(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.sweep()
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))
        self.sims.devices.remove(device)  # somebody else deleted it
        self.sweep()
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([], False))

    def test_a_listing_that_failed_is_never_read_as_no_devices_so_no_record_is_removed(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)
        self.sims.listing_failure = Failure("exit status 72")
        self.sweep()
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))

    def test_the_scratch_directory_goes_before_the_record_so_a_directory_that_stays_keeps_its_record(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)
        seen: List[Any] = []

        def remove(path: str) -> None:
            seen.append((path, self.records()))
            shutil.rmtree(path)

        self.sweep(remove_tree=remove)
        self.assertEqual(seen, [(scratch, [ticket])])
        self.assertEqual(self.records(), [])

    def test_a_scratch_directory_that_cannot_be_removed_keeps_its_record_and_the_sweep_says_so(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)

        def refuse(path: str) -> None:
            raise PermissionError(13, "Permission denied")

        outcome = self.sweep(remove_tree=refuse)
        self.assertEqual(self.records(), [ticket])
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "scratch directory not removed")
        self.assertIn(scratch, line["detail"])
        self.assertIn("Permission denied", line["detail"])
        self.assertEqual(self.sweep().code, 0)  # the next sweep, which can remove it, retires the ticket
        self.assertEqual(self.records(), [])

    def test_one_directory_that_cannot_be_removed_does_not_keep_the_other_records(self) -> None:
        first, second = self.ticket(), self.ticket()
        stuck = self.scratch(first)
        self.scratch(second)

        def remove(path: str) -> None:
            if path == stuck:
                raise PermissionError(13, "Permission denied")
            shutil.rmtree(path)

        self.sweep(remove_tree=remove)
        self.assertEqual(self.records(), [first])

    def test_a_scratch_directory_outside_tmp_is_never_removed_and_its_ticket_is_retired_all_the_same(self) -> None:
        ticket = self.ticket()
        elsewhere = outside_tmp_dir(self)
        scratch = devices.scratch_path(ticket, elsewhere)
        os.makedirs(scratch)
        self.assertEqual(self.sweep(scratch_parent=elsewhere).code, 0)
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(self.records(), [])

    def test_a_scratch_directory_whose_path_climbs_out_of_tmp_is_never_removed(self) -> None:
        ticket = self.ticket()
        outside = outside_tmp_dir(self)
        scratch = devices.scratch_path(ticket, outside)
        os.makedirs(scratch)
        climbing = os.path.join(self.parent, "..", "..", "..", os.path.relpath(outside, "/"))
        self.assertTrue(climbing.startswith("/tmp/"), climbing)  # it starts inside /tmp
        self.assertEqual(os.path.normpath(climbing), outside)  # and ends in the directory outside it
        self.sweep(scratch_parent=climbing)
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(self.records(), [])  # the sweep judged the ticket's directory, and retired the ticket

    def test_a_link_where_the_directory_should_be_is_removed_and_what_it_leads_to_is_left(self) -> None:
        ticket = self.ticket()
        target = os.path.join(self.dir, "target")
        os.makedirs(target)
        with open(os.path.join(target, "keep"), "w", encoding="utf-8") as handle:
            handle.write("x")
        link = devices.scratch_path(ticket, self.parent)
        os.symlink(target, link)
        self.assertEqual(self.sweep().code, 0)
        self.assertFalse(os.path.lexists(link))
        self.assertTrue(os.path.exists(os.path.join(target, "keep")))
        self.assertEqual(self.records(), [])

    def test_a_file_where_the_directory_should_be_is_left_and_keeps_the_record(self) -> None:
        ticket = self.ticket()
        path = devices.scratch_path(ticket, self.parent)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("x")
        outcome = self.sweep()
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(self.records(), [ticket])
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)

    def test_a_record_being_created_has_no_record_to_judge_so_its_device_is_left(self) -> None:
        ticket = "0123456789ab"
        os.makedirs(self.tickets_directory)
        temporary = os.path.join(self.tickets_directory, f".{ticket}.tmp")
        with open(temporary, "w", encoding="utf-8") as handle:
            handle.write("{}")
        device = self.sim(ticket)
        self.sweep()
        self.assertEqual(self.sims.devices, [device])
        self.assertTrue(os.path.exists(temporary))

    def test_a_ticket_that_dies_after_its_record_was_read_keeps_its_record_until_the_next_sweep(self) -> None:
        # The run made its device and died after the records were read and before the listing, or
        # between the listing and the removals: whichever, the sweep must not retire a record whose
        # device it never saw. The records are read first, so the ticket is alive in them.
        with self.root.family().gate():
            made = self.root.tickets().create(APPLICANT, self.clock.now())
        ticket = made.record.id
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(ticket), ("UDID",))

        def dies_and_leaves_a_device() -> None:
            os.close(made.fd)
            self.sims.add(device)

        self.sims.during_list = dies_and_leaves_a_device
        self.sweep()
        self.assertEqual((self.records(), self.sims.devices), ([ticket], [device]))
        self.sims.during_list = None
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.records(), self.sims.devices), ([], []))


class FailuresTest(SweepCase):
    def test_a_failed_deletion_leaves_the_device_and_its_record_and_is_logged_with_what_the_tool_said(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))
        (line,) = self.deletions()
        self.assertEqual(
            (line["result"], line["reason"], line["device"], line["detail"]),
            ("failed", "dead ticket", device.name, "exit status 1: Unable to delete"),
        )

    def test_the_next_sweep_tries_it_again_and_logs_it_as_a_retry(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.sweep()
        self.sims.deletion_failures.clear()
        outcome = self.sweep()
        self.assertEqual(outcome.code, 0)
        self.assertEqual(self.sims.devices, [])
        self.assertEqual(self.records(), [])
        first, second = self.deletions()
        self.assertEqual((first["result"], first["reason"]), ("failed", "dead ticket"))
        self.assertEqual((second["result"], second["reason"], second["detail"]), ("deleted", "retry", None))
        self.assertEqual(self.sims.deleted(), [device.name, device.name])

    def test_a_deletion_that_fails_again_is_logged_again(self) -> None:
        device = self.sim(self.ticket())
        self.sims.deletion_failures[device.name] = Failure("exit status 1: no")
        self.sweep()
        self.sweep()
        self.assertEqual([(line["result"], line["reason"]) for line in self.deletions()], [("failed", "dead ticket"), ("failed", "retry")])

    def test_a_deletion_that_timed_out_is_logged_as_timed_out_and_retried(self) -> None:
        device = self.sim(self.ticket())
        self.sims.deletion_failures[device.name] = Failure("timed out after 60s", timed_out=True)
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.sims.deletion_failures.clear()
        self.sweep()
        results = [(line["result"], line["reason"], line["detail"]) for line in self.deletions()]
        self.assertEqual(results, [("timed out", "dead ticket", "timed out after 60s"), ("deleted", "retry", None)])

    def test_one_deletion_that_fails_does_not_stop_the_others(self) -> None:
        first, second = self.ticket(), self.ticket()
        stuck = self.sim(first)
        self.sim(second, "UDID-2")
        self.sims.deletion_failures[stuck.name] = Failure("exit status 1: no")
        self.sweep()
        self.assertEqual(self.sims.devices, [stuck])
        self.assertEqual(self.records(), [first])

    def test_a_listing_that_fails_ends_the_sweep_before_any_deletion_and_says_why(self) -> None:
        self.sim(self.ticket())
        self.emulator(self.ticket())
        self.sims.listing_failure = Failure("exit status 72: xcrun: error: unable to find utility")
        outcome = self.sweep()
        steps = protocol.STEP_LISTING + protocol.STEP_DELETIONS + protocol.STEP_REMOVALS
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + steps)
        self.assertEqual((self.sims.deleted(), self.emulators.deleted()), ([], []))
        (line,) = self.notes()
        self.assertEqual((line["at"], line["event"]), (NOW, "listing failed"))
        self.assertIn("simctl: exit status 72: xcrun: error: unable to find utility", line["detail"])
        self.assertEqual(self.deletions(), [])
        self.assertEqual(len(self.records()), 2)

    def test_whichever_tool_s_listing_fails_nothing_of_the_other_tool_is_deleted_either(self) -> None:
        self.sim(self.ticket())
        self.emulator(self.ticket())
        self.emulators.listing_failure = Failure("cannot run ps: No such file or directory")
        self.sweep()
        self.assertEqual((self.sims.deleted(), self.emulators.deleted()), ([], []))
        (line,) = self.notes()
        self.assertIn("emulator: cannot run ps: No such file or directory", line["detail"])

    def test_a_listing_that_timed_out_ends_the_sweep_the_same_way(self) -> None:
        self.sim(self.ticket())
        self.sims.listing_failure = Failure("timed out after 10s", timed_out=True)
        outcome = self.sweep()
        self.assertGreater(outcome.code, protocol.EXIT_SWEEP)
        self.assertEqual(self.sims.deleted(), [])
        self.assertIn("timed out after 10s", self.notes()[0]["detail"])

    def test_a_second_listing_that_fails_keeps_the_records_the_deletions_would_have_let_go(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        failing = Failure("exit status 1")

        def fail_the_next_listing() -> None:
            if self.sims.calls.count("list") == 1:
                self.sims.during_delete = lambda deleted: setattr(self.sims, "listing_failure", failing)

        self.sims.during_list = fail_the_next_listing
        outcome = self.sweep()
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_LISTING + protocol.STEP_REMOVALS)
        self.assertEqual([line["event"] for line in self.notes()], ["listing failed"])
        self.assertEqual([line["result"] for line in self.deletions()], ["deleted"])
        self.sims.listing_failure = None
        self.assertEqual(self.sweep().code, 0)  # the next sweep sees the device gone and retires the ticket
        self.assertEqual(self.records(), [])

    def test_records_that_cannot_be_read_end_the_sweep_with_a_log_line_and_nothing_is_deleted(self) -> None:
        self.sim(self.ticket())
        shutil.rmtree(self.tickets_directory)
        with open(self.tickets_directory, "w", encoding="utf-8"):
            pass  # a file where the directory of the records should be
        outcome = self.sweep()
        steps = protocol.STEP_LISTING + protocol.STEP_DELETIONS + protocol.STEP_REMOVALS
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + steps)
        self.assertEqual(self.sims.calls, [])
        (line,) = self.notes()
        self.assertEqual(line["event"], "sweep failed")
        self.assertIn(self.tickets_directory, line["detail"])

    def test_leases_that_cannot_be_read_end_the_sweep_with_a_log_line_and_nothing_is_deleted(self) -> None:
        self.sim(self.ticket())
        self.leases.failing = StateError("cannot read the leases")
        outcome = self.sweep()
        self.assertGreater(outcome.code, protocol.EXIT_SWEEP)
        self.assertEqual(self.sims.calls, [])
        self.assertEqual(self.notes()[0]["event"], "sweep failed")

    def test_a_log_that_cannot_be_written_stops_neither_the_deletion_nor_the_retirement(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)
        os.makedirs(os.path.join(self.root.state_dir, protocol.DELETION_LOG_FILE))  # a directory is in the way
        self.log_is_written = False
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.records()), ([], []))


class LeaseTest(SweepCase):
    def test_a_live_lease_keeps_the_device_the_record_and_the_scratch_directory(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        self.lease(device, ticket, 600)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))
        self.assertEqual(self.sims.deleted(), [])

    def test_a_lease_that_names_a_device_of_another_ticket_keeps_that_device_and_its_own_ticket(self) -> None:
        owner, leased = self.ticket(), self.ticket()
        device = self.sim(leased)
        self.lease(device, owner, 600)
        self.sweep()
        self.assertEqual(self.sims.devices, [device])
        self.assertIn(owner, self.records())

    def test_a_lease_past_its_deadline_gives_the_reason_and_is_read_again_before_the_deletion(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        due = self.lease(device, ticket, -1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.devices, [])
        self.assertEqual(self.leases.checked, [due])
        (line,) = self.deletions()
        self.assertEqual((line["reason"], line["result"]), ("lease past its deadline", "deleted"))
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([], False))

    def test_the_lease_is_cleared_once_its_device_is_gone_and_before_its_ticket_is_retired(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.scratch(ticket)
        due = self.lease(device, ticket, -1)
        kept_when_the_record_went: List[List[Lease]] = []
        real = TicketStore.remove_dead

        def remove_dead(store: TicketStore, identifier: str) -> bool:
            kept_when_the_record_went.append(list(self.leases.leases))
            return real(store, identifier)

        with mock.patch.object(TicketStore, "remove_dead", remove_dead):
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.leases.cleared, self.leases.leases), ([due], []))
        self.assertEqual(kept_when_the_record_went, [[]])

    def test_a_lease_whose_device_was_never_listed_is_cleared_and_its_ticket_retired(self) -> None:
        ticket = self.ticket()
        due = self.lease(self.sim(ticket), ticket, -1)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.leases.cleared, self.records(), self.sims.calls), ([due], [], ["list"]))

    def test_a_lease_that_is_live_is_not_cleared_though_its_device_is_gone(self) -> None:
        ticket = self.ticket()
        live = self.lease(self.sim(ticket), ticket, 60)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.leases.cleared, self.leases.leases, self.records()), ([], [live], [ticket]))

    def test_a_lease_whose_deletion_failed_stays_for_the_next_sweep_which_deletes_the_device_again(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        due = self.lease(device, ticket, -1)
        self.sims.deletion_failures[device.name] = Failure("simctl: boom", False)
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual((self.leases.cleared, self.leases.leases, self.records()), ([], [due], [ticket]))
        self.sims.deletion_failures.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.leases.leases, self.records()), ([], [], []))
        self.assertEqual([line["reason"] for line in self.deletions()], ["lease past its deadline", "retry"])

    def test_a_lease_that_cannot_be_cleared_keeps_its_record_and_says_so_and_the_ticket_is_still_retired(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -1)
        self.leases.clear_failing = StateError("cannot remove the lease")
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "record not removed")
        self.assertIn(device.name, line["detail"])
        self.assertIn("cannot remove the lease", line["detail"])
        self.assertEqual(self.records(), [])

    def test_a_lease_that_is_not_the_one_read_when_it_is_to_be_cleared_stays_and_the_sweep_says_so(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -1)
        with mock.patch.object(self.leases, "clear", return_value=False):
            outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "record not removed")
        self.assertIn(device.name, line["detail"])

    def test_the_device_of_a_lease_that_cannot_be_read_is_left_alone_and_its_ticket_kept_and_the_sweep_says_so(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.scratch(ticket)
        self.leases.unreadable.append(UnreadableLease(device.name, "is not JSON"))
        outcome = self.sweep()
        self.assertEqual(outcome.code, 0)
        self.assertEqual((self.sims.devices, self.records(), self.sims.deleted()), ([device], [ticket], []))
        (line,) = self.notes()
        self.assertEqual(line["event"], "record unreadable")
        self.assertIn(device.name, line["detail"])
        self.assertIn("lease", line["detail"])
        self.assertIn("is not JSON", line["detail"])
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.records(), [ticket])  # nor is the ticket retired when the device is gone

    def test_the_device_of_a_lease_that_was_ended_is_deleted_for_that_reason(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        due = self.lease(device, ticket, 0)
        self.assertEqual(self.sweep(ended=device.name).code, 0)
        (line,) = self.deletions()
        self.assertEqual((line["reason"], line["result"]), ("drive end", "deleted"))
        self.assertEqual((self.leases.checked, self.leases.cleared), ([due], [due]))

    def test_another_lease_that_is_due_is_deleted_for_its_own_reason_beside_the_one_that_was_ended(self) -> None:
        ended, other = self.ticket(), self.ticket()
        ended_device, other_device = self.sim(ended, "UDID-1"), self.sim(other, "UDID-2")
        self.lease(ended_device, ended, 0)
        self.lease(other_device, other, -5)
        self.sweep(ended=ended_device.name)
        self.assertEqual(
            sorted((line["device"], line["reason"]) for line in self.deletions()),
            sorted([(ended_device.name, "drive end"), (other_device.name, "lease past its deadline")]),
        )

    def test_a_lease_made_due_at_the_time_of_the_sweep_does_not_keep_anything(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, 0)
        self.sweep()
        self.assertEqual((self.sims.devices, self.records()), ([], []))

    def test_a_lease_that_changed_between_the_decision_and_the_deletion_is_skipped_and_logged(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        due = self.lease(device, ticket, -1)

        def renewed() -> None:
            self.leases.leases.remove(due)
            self.leases.leases.append(dataclasses.replace(due, deadline=NOW + 600))

        self.sims.during_list = renewed
        outcome = self.sweep()
        self.assertEqual(self.sims.deleted(), [])
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "lease changed")
        self.assertIn(device.name, line["detail"])
        self.assertEqual(self.deletions(), [])

    def test_a_lease_that_is_gone_between_the_decision_and_the_deletion_is_skipped_too(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        due = self.lease(device, ticket, -1)
        self.sims.during_list = lambda: self.leases.leases.remove(due)
        self.sweep()
        self.assertEqual(self.sims.deleted(), [])

    def test_a_device_whose_lease_was_not_in_the_decision_is_not_read_again(self) -> None:
        self.sim(self.ticket())
        self.sweep()
        self.assertEqual(self.leases.checked, [])

    def test_a_lease_past_its_deadline_of_a_device_whose_ticket_is_alive_deletes_nothing(self) -> None:
        ticket = self.ticket(alive=True)
        device = self.sim(ticket)
        self.lease(device, ticket, -1)
        self.sweep()
        self.assertEqual(self.sims.devices, [device])

    def test_the_removals_are_decided_on_the_leases_as_they_are_after_the_deletions(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.scratch(ticket)
        due = self.lease(device, ticket, -1)
        renewal = dataclasses.replace(due, deadline=NOW + 600)

        def renew_once_deleted(deleted: Device) -> None:
            self.leases.leases[:] = [renewal]

        self.sims.during_delete = renew_once_deleted
        self.sweep()
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual((self.records(), self.leases.cleared), ([ticket], []))  # a lease that came in since keeps both


class OrderTest(SweepCase):
    def test_the_records_are_read_before_the_leases_and_the_leases_before_the_listing(self) -> None:
        events: List[str] = []
        real_scan = TicketStore.scan

        def scan(store: TicketStore) -> Any:
            events.append("records")
            return real_scan(store)

        read = self.leases.read
        self.leases.read = lambda: (events.append("leases"), read())[1]  # type: ignore[method-assign]
        self.sims.during_list = lambda: events.append("listing")
        self.sim(self.ticket())
        with mock.patch.object(TicketStore, "scan", scan):
            self.sweep()
        self.assertEqual(events[:3], ["records", "leases", "listing"])

    def test_no_call_of_a_tool_holds_the_gate_and_the_gate_is_free_when_the_sweep_ends(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)
        self.emulator(self.ticket())
        self.sweep()
        calls = self.sims.gate_held_in_a_call + self.emulators.gate_held_in_a_call
        self.assertGreaterEqual(len(calls), 5)
        self.assertEqual(set(calls), {False})
        self.assertFalse(gate_is_held(self.root.family()))

    def test_the_records_are_removed_under_the_gate(self) -> None:
        self.ticket()
        held: List[bool] = []
        real = TicketStore.remove_dead

        def remove_dead(store: TicketStore, identifier: str) -> bool:
            held.append(gate_is_held(self.root.family()))
            return real(store, identifier)

        with mock.patch.object(TicketStore, "remove_dead", remove_dead):
            self.sweep()
        self.assertEqual(held, [True])

    def test_the_devices_of_a_tool_are_deleted_in_the_order_of_their_names(self) -> None:
        tickets = [self.ticket() for _ in range(4)]
        for ticket in reversed(tickets):
            self.sim(ticket, "UDID-" + ticket)
        self.sweep()
        names = self.sims.deleted()
        self.assertEqual(names, sorted(names))
        self.assertEqual(len(names), 4)


class LockTest(SweepCase):
    @property
    def lock_path(self) -> str:
        return os.path.join(self.root.state_dir, protocol.SWEEP_LOCK_FILE)

    def hold(self) -> "subprocess.Popen[str]":
        os.makedirs(self.root.state_dir, exist_ok=True)
        return hold_in_another_process(self, self.lock_path)

    def lock_is_held(self) -> bool:
        fd = os.open(self.lock_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            return False
        finally:
            os.close(fd)

    def test_the_lock_is_a_file_of_the_state_directory_and_is_let_go_when_the_sweep_ends(self) -> None:
        self.sweep()
        self.assertTrue(os.path.isfile(self.lock_path))
        self.assertFalse(self.lock_is_held())

    def test_the_lock_is_held_while_the_sweep_runs(self) -> None:
        self.sim(self.ticket())
        held: List[bool] = []
        self.sims.during_list = lambda: held.append(self.lock_is_held())
        self.sweep()
        self.assertEqual(held, [True, True])  # the listing, and the listing after the deletion

    def test_a_sweep_that_finds_the_lock_held_does_not_run_and_exits_88(self) -> None:
        self.hold()
        self.sim(self.ticket())
        outcome = self.sweep(wait=0)
        self.assertEqual(outcome, Outcome(protocol.EXIT_SWEEP_NOT_RUN, ()))
        self.assertEqual((self.sims.calls, self.emulators.calls), ([], []))
        self.assertEqual((self.deletions(), self.notes()), ([], []))

    def test_a_sweep_that_waits_gives_up_when_the_time_it_was_given_has_passed(self) -> None:
        self.hold()
        outcome = self.sweep(wait=60)
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP_NOT_RUN)
        waited = self.clock.time - NOW
        self.assertGreaterEqual(waited, 60)
        self.assertLess(waited, 62)
        self.assertEqual(self.sims.calls, [])

    def test_a_sweep_that_waits_runs_once_the_lock_is_let_go(self) -> None:
        holder = self.hold()
        self.sim(self.ticket())
        self.clock.on_sleep = lambda count: stop_process(holder) if count == 3 else None
        outcome = self.sweep(wait=60)
        self.assertEqual(outcome.code, 0)
        self.assertEqual(self.sims.devices, [])
        self.assertLess(self.clock.time - NOW, 10)

    def test_two_sweeps_at_once_delete_each_device_once_and_the_second_skips(self) -> None:
        device = self.sim(self.ticket())
        inside = threading.Event()
        let_go = threading.Event()

        def hold_the_listing() -> None:
            inside.set()
            let_go.wait(10)

        self.sims.during_list = hold_the_listing
        results: List[Outcome] = []
        first = threading.Thread(target=lambda: results.append(self.sweep(wait=0)))
        first.start()
        try:
            self.assertTrue(inside.wait(10), "the first sweep never reached its listing")
            second = self.sweep(wait=0)
            self.assertEqual(second.code, protocol.EXIT_SWEEP_NOT_RUN)
            self.assertEqual(self.sims.calls, ["list"])  # the second made no call
        finally:
            let_go.set()
            first.join(30)
        self.assertEqual(results, [Outcome(0, ())])
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual(len(self.deletions()), 1)

    def test_a_lock_that_cannot_be_opened_ends_the_sweep_with_the_steps_it_did_not_run(self) -> None:
        os.makedirs(self.lock_path)  # a directory where the lock should be
        outcome = self.sweep()
        steps = protocol.STEP_LISTING + protocol.STEP_DELETIONS + protocol.STEP_REMOVALS
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + steps)
        self.assertEqual(self.sims.calls, [])


class RemoveDirectoryTest(unittest.TestCase):
    def test_a_directory_with_what_is_in_it_goes(self) -> None:
        path = os.path.join(scratch_dir(self), "claude-sim-0123456789ab")
        os.makedirs(os.path.join(path, "a", "b"))
        with open(os.path.join(path, "a", "b", "file"), "w", encoding="utf-8") as handle:
            handle.write("x")
        remove_directory(path)
        self.assertFalse(os.path.lexists(path))

    def test_a_path_that_is_not_there_is_no_error(self) -> None:
        remove_directory(os.path.join(scratch_dir(self), "gone"))

    def test_a_directory_that_cannot_be_removed_raises_what_the_system_says_and_is_left(self) -> None:
        path = os.path.join(scratch_dir(self), "claude-sim-0123456789ab")
        inner = os.path.join(path, "inner")
        os.makedirs(inner)
        with open(os.path.join(inner, "file"), "w", encoding="utf-8") as handle:
            handle.write("x")
        os.chmod(inner, 0o500)
        self.addCleanup(os.chmod, inner, 0o700)
        with self.assertRaises(PermissionError):
            remove_directory(path)
        self.assertTrue(os.path.exists(os.path.join(inner, "file")))


class RealAdaptersTest(SweepCase):
    """The sweep over the real adapters, on stand-ins for the tools they run, with every call written down."""

    def stand_ins(self) -> Dict[str, str]:
        """A stateful `xcrun` and a `ps` that show one simulator and one emulator, and the files they write."""
        paths = {
            name: os.path.join(self.dir, name)
            for name in ("devices.json", "simctl-calls", "ps-calls", "xcrun.py", "ps.py", "emulator-ended")
        }
        with open(paths["xcrun.py"], "w", encoding="utf-8") as handle:
            handle.write(
                "import json, sys\n"
                f"with open({paths['simctl-calls']!r}, 'a') as handle:\n"
                "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                f"with open({paths['devices.json']!r}) as handle:\n"
                "    found = json.load(handle)\n"
                "if sys.argv[1:4] == ['list', 'devices', '--json']:\n"
                "    print(json.dumps({'devices': {'runtime': found}}))\n"
                "elif sys.argv[1] == 'delete':\n"
                "    found = [d for d in found if d['udid'] != sys.argv[2]]\n"
                f"    with open({paths['devices.json']!r}, 'w') as handle:\n"
                "        json.dump(found, handle)\n"
                "else:\n"
                "    sys.exit(64)\n"
            )
        with open(paths["ps.py"], "w", encoding="utf-8") as handle:
            handle.write(
                "import json, os, sys\n"
                f"with open({paths['ps-calls']!r}, 'a') as handle:\n"
                "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                f"ended = os.path.exists({paths['emulator-ended']!r})\n"
                "row = os.environ['STAND_IN_ROW']\n"
                "if sys.argv[1] == '-axww':\n"
                "    print('    1 Mon Jan  1 00:00:00 2001 /sbin/launchd')\n"
                "    if not ended:\n"
                "        print('99001 ' + row)\n"
                "elif sys.argv[1] == '-p':\n"
                "    if ended:\n"
                "        sys.exit(1)\n"
                "    print(row)\n"
            )
        return paths

    def test_no_call_of_the_real_adapters_names_a_port_a_kill_all_or_anything_but_a_listing_and_a_deletion(self) -> None:
        simulator_ticket, emulator_ticket = self.ticket(), self.ticket()
        simulator_name = devices.device_name(simulator_ticket)
        emulator_name = devices.device_name(emulator_ticket)
        paths = self.stand_ins()
        with open(paths["devices.json"], "w", encoding="utf-8") as handle:
            json.dump(
                [
                    {"name": simulator_name, "udid": "UDID-SIM"},
                    {"name": "iPhone 16", "udid": "UDID-OTHER"},
                    {"name": devices.device_name("ffffffffffff"), "udid": "UDID-FOREIGN"},
                ],
                handle,
            )
        row = f"Tue Dec  2 20:31:07 2026 /sdk/emulator/qemu-system-aarch64-headless -avd {emulator_name} -no-window"
        signals: List[Any] = []
        ended: List[int] = []

        def kill(pid: int, sig: int) -> None:
            signals.append((pid, sig))
            ended.append(pid)
            with open(paths["emulator-ended"], "w", encoding="utf-8"):
                pass  # what the process table shows from now on

        with mock.patch.dict(os.environ, {"STAND_IN_ROW": row}):
            sweep = Sweep(
                self.root,
                self.clock,
                [
                    Emulators(ps=[sys.executable, paths["ps.py"]], kill=kill, exists=lambda pid: pid not in ended),
                    Simctl(command=[sys.executable, paths["xcrun.py"]]),
                ],
                self.leases,
                scratch_parent=self.parent,
            )
            outcome = sweep.run(0)
        self.assertEqual(outcome, Outcome(0, ()))
        self.assertEqual(signals, [(99001, signal.SIGTERM)])
        with open(paths["devices.json"], encoding="utf-8") as handle:
            left = [device["udid"] for device in json.load(handle)]
        self.assertEqual(left, ["UDID-OTHER", "UDID-FOREIGN"])
        words = set()
        for name in ("simctl-calls", "ps-calls"):
            with open(paths[name], encoding="utf-8") as handle:
                for line in handle.read().splitlines():
                    words.update(json.loads(line))
        forbidden = {"5037", "-allow-host-audio", "pkill", "killall", "shutdown", "all"}
        self.assertEqual(words & forbidden, set())
        self.assertEqual(
            sorted(words), sorted({"list", "devices", "--json", "delete", "UDID-SIM", "-axww", "-o", "pid=,lstart=,command=", "-p", "99001", "-ww", "lstart=,command="})
        )
        self.assertEqual(self.records(), [])
        self.assertEqual(
            sorted((line["tool"], line["device"], line["result"]) for line in self.deletions()),
            sorted([("simctl", simulator_name, "deleted"), ("emulator", emulator_name, "deleted")]),
        )


if __name__ == "__main__":
    unittest.main()
