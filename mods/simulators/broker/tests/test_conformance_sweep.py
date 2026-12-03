"""The conformance cases of the sweep: what `PROTOCOL.md` says of it, against the broker's code.

`test_conformance` holds the readers of the two protocol files and the cases of the other items;
these read the sweep's sentences, its exit codes and its two logs out of the file in the same way,
through `Docs`, and drive the code each one describes. A case expects the numbers, the commands,
the fields and the words that the file gives, so a code that drifts from its file fails the case that
drives it, and `NegativeControlTest` shows that a change to the file is found.

- `SweepVerbCase`: the `sweep` verb, its wait, its option and its exit codes, and which verbs start
  a sweep and when, through the dispatcher with fake device tools.
- `WhatItDeletesCase`, `RetireCase`, `FailureCase` and `LogsCase`: the runner on a scratch state
  root with fake tools: what it deletes and what it leaves, what it retires and in what order, what
  it does when a call fails, and the lines it writes.
- `ToolsCase`: the real adapters, run on stand-ins for `xcrun` and `ps` that are the only ones on the
  path, so that nothing here can reach a real simulator: the commands, an emulator's command line,
  the time a call is given, and what a tool that is not there, fails or hangs does to a sweep.
- `EmulatorProcessCase`: the real adapter on processes the test started, named as an emulator is.
- `DetachedSweepCase`: the sweep a client starts, which is a process of its own that nothing waits for.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import unittest
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure, Listing
from broker.dispatcher import DeviceKit
from broker.emulators import Emulators
from broker.errors import StateError
from broker.logs import DeletionLog, SweepLog
from broker.policy import Device
from broker.scratch import Scratch
from broker.simctl import Simctl
from broker.starter import DetachedSweep
from broker.stateroot import open_root
from broker.sweep import NoLeases, Outcome, Sweep
from broker.tests import programs, stand_ins
from broker.tests.conformance import first_table, section
from broker.tests.fake_devices import FakeTool, SpyStarter
from broker.tests.process_case import ONLY_ON_MACOS, wait_until
from broker.tests.support import gate_is_held, hold_in_another_process, process_exists, stop_process
from broker.tests.test_conformance import CLIENT_TEXT, Docs
from broker.tests.test_dispatcher import DispatcherCase
from broker.tests.test_emulators import RealProcess
from broker.tests.test_starter import StarterCase
from broker.tests.test_sweep import APPLICANT, NOW, STARTED, SweepCase
from broker.tickets import TicketStore

ON_MACOS = unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
LOG = "The sweep log"
DELETIONS = "The deletion log"


def pattern_of(form: str, **patterns: str) -> "re.Pattern[str]":
    """The whole line the file gives as `form`, with each `{name}` in it matching `patterns[name]`."""
    text = re.escape(form)
    for name, pattern in patterns.items():
        text = text.replace(re.escape("{" + name + "}"), pattern)
    return re.compile("^" + text + "$")


def reason_with(word: str) -> str:
    """The reason of the deletion log whose text has `word`."""
    (found,) = [reason for reason in Docs.fields(DELETIONS, 1) if word in reason]
    return found


def gone(*pids: int) -> bool:
    """Whether none of the processes is there, which a process that is not reaped still is."""
    return not any(process_exists(pid) for pid in pids)


class SweepVerbCase(DispatcherCase):
    """The `sweep` verb: its row of "Verbs", its codes in "Exit codes", and when a client starts a sweep."""

    def dead_run(self, udid: str = "UDID-1") -> Tuple[Device, str]:
        """A dead ticket of the root with a simulator bearing its name and its scratch directory, as a killed run leaves them."""
        root = open_root(self.root, 12)
        with root.family().gate():
            made = root.tickets().create(APPLICANT, self.clock.now())
        os.close(made.fd)
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(made.record.id), (udid,))
        self.sims.add(device)
        return device, Scratch(self.scratch_parent).make(made.record.id)

    def hold_the_sweep_lock(self) -> "subprocess.Popen[str]":
        path = os.path.join(self.root, *Docs.sweep_lock().split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        return hold_in_another_process(self, path)

    def hold_every_slot(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        for slot in range(3):
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}")

    def log(self, name: str) -> List[Dict[str, Any]]:
        try:
            with open(os.path.join(self.root, protocol.STATE_DIRECTORY, name), encoding="utf-8") as handle:
                return [json.loads(line) for line in handle.read().splitlines()]
        except FileNotFoundError:
            return []

    # What the verb does ----------------------------------------------------------------------

    def test_it_deletes_the_devices_of_runs_that_are_over_and_retires_their_tickets_and_exits_0(self) -> None:
        device, scratch = self.dead_run()
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual(os.listdir(os.path.join(self.root, protocol.STATE_DIRECTORY, protocol.TICKETS_DIRECTORY)), [])
        self.assertFalse(os.path.exists(scratch))

    def test_it_waits_for_a_sweep_that_is_running_for_the_seconds_the_file_gives_and_then_ran_no_sweep(self) -> None:
        self.dead_run()
        self.hold_the_sweep_lock()
        started = self.clock.time
        self.assertEqual(self.main("sweep"), Docs.client_exit_code("ran no sweep"))
        self.assertGreaterEqual(self.clock.time - started, Docs.sweep_wait())
        self.assertLess(self.clock.time - started, Docs.sweep_wait() + 2)
        self.assertEqual(self.sims.calls, [])

    def test_it_returns_once_the_sweep_that_was_running_has_ended_and_its_own_has_run(self) -> None:
        device, _ = self.dead_run()
        holder = self.hold_the_sweep_lock()
        started = self.clock.time

        def end_the_sweep_that_runs(sleeps: int) -> None:
            if sleeps == 8:
                stop_process(holder)

        self.clock.on_sleep = end_the_sweep_that_runs
        self.assertEqual(self.main("sweep"), 0)
        self.assertLess(self.clock.time - started, Docs.sweep_wait())
        self.assertEqual(self.sims.deleted(), [device.name])

    def test_with_the_option_it_does_not_wait_and_ran_no_sweep(self) -> None:
        self.dead_run()
        self.hold_the_sweep_lock()
        self.assertEqual(self.main("sweep", Docs.sweep_option()), Docs.client_exit_code("ran no sweep"))
        self.assertEqual((self.clock.sleeps, self.sims.calls), ([], []))

    def test_with_the_option_it_runs_the_sweep_when_none_is_running(self) -> None:
        device, _ = self.dead_run()
        self.assertEqual(self.main("sweep", Docs.sweep_option()), 0)
        self.assertEqual(self.sims.deleted(), [device.name])

    # Its exit codes ----------------------------------------------------------------------------

    def test_a_deletion_that_did_not_happen_adds_the_deletion_step_to_the_base(self) -> None:
        device, _ = self.dead_run()
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        base, _, deletion, _ = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + deletion)

    def test_a_scratch_directory_that_is_still_there_adds_the_removal_step_to_the_base(self) -> None:
        _, scratch = self.dead_run()
        os.rmdir(scratch)
        with open(scratch, "w", encoding="utf-8"):
            pass  # a file where the directory was, which is not removed as a directory is
        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + removal)
        self.assertTrue(os.path.exists(scratch))

    def test_a_listing_that_failed_after_the_deletions_adds_the_listing_step_and_the_removal_step(self) -> None:
        self.dead_run()
        self.sims.during_list = lambda: setattr(self.sims, "listing_failure", Failure("exit status 1"))
        base, listing, _, removal = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + listing + removal)

    def test_the_steps_that_did_not_finish_are_added_when_more_than_one_did_not(self) -> None:
        stuck, _ = self.dead_run("UDID-1")
        self.sims.deletion_failures[stuck.name] = Failure("exit status 1: Unable to delete")
        _, scratch = self.dead_run("UDID-2")
        os.rmdir(scratch)
        with open(scratch, "w", encoding="utf-8"):
            pass
        base, _, deletion, removal = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + deletion + removal)

    def test_a_sweep_that_stopped_at_its_first_listing_finished_none_of_the_steps_and_exits_with_all_of_them(self) -> None:
        self.dead_run()
        self.sims.listing_failure = Failure("exit status 72")
        base, listing, deletion, removal = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + listing + deletion + removal)
        self.assertEqual(self.sims.deleted(), [])

    def test_a_sweep_that_could_not_go_on_at_all_finished_none_of_them_either(self) -> None:
        self.dead_run()
        self.leases.failing = StateError("the lease records cannot be read")
        base, listing, deletion, removal = Docs.sweep_steps()
        self.assertEqual(self.main("sweep"), base + listing + deletion + removal)
        self.assertEqual([line["event"] for line in self.log(protocol.SWEEP_LOG_FILE)], [Docs.event("could not go on")])

    def test_the_codes_of_the_range_and_of_a_sweep_that_ran_no_sweep_are_the_codes_of_nothing_else_in_the_table(self) -> None:
        base, listing, deletion, removal = Docs.sweep_steps()
        taken = range(base + 1, base + listing + deletion + removal + 2)
        others = [int(row[0]) for row in first_table(section(CLIENT_TEXT, "Exit codes")) if row[0].isdigit()]
        self.assertEqual(Docs.client_exit_code("ran no sweep"), taken[-1])
        self.assertEqual([code for code in others if code in taken], [taken[-1]])

    # What it says --------------------------------------------------------------------------------

    def leave_a_failed_deletion_and_an_unreadable_record(self) -> Device:
        """A dead run whose simulator cannot be deleted, and a simulator whose ticket's record cannot be read."""
        stuck, _ = self.dead_run()
        self.sims.deletion_failures[stuck.name] = Failure("exit status 1: Unable to delete")
        unreadable = "0123456789ab"
        tickets = os.path.join(self.root, protocol.STATE_DIRECTORY, protocol.TICKETS_DIRECTORY)
        with open(os.path.join(tickets, unreadable + protocol.TICKET_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write("{ not a record")
        self.sims.add(Device(protocol.TOOL_SIMCTL, devices.device_name(unreadable), ("UDID-2",)))
        return stuck

    def test_what_it_says_on_stderr_for_what_it_left_undone_is_in_the_sweep_log_and_the_deletion_log(self) -> None:
        stuck = self.leave_a_failed_deletion_and_an_unreadable_record()
        self.assertNotEqual(self.main("sweep"), 0)
        said = "\n".join(self.err_lines())
        (note,) = self.log(protocol.SWEEP_LOG_FILE)
        (deletion,) = self.log(protocol.DELETION_LOG_FILE)
        self.assertEqual(len(self.err_lines()), 2)
        self.assertIn(note["detail"], said)
        self.assertEqual((deletion["device"], deletion["result"]), (stuck.name, Docs.values(DELETIONS, "result")[1]))
        self.assertIn(deletion["detail"], said)
        self.assertEqual(self.out.getvalue(), "")

    def test_the_sweep_keeps_its_lock_and_its_two_logs_where_the_state_roots_table_names_them(self) -> None:
        self.leave_a_failed_deletion_and_an_unreadable_record()
        self.main("sweep")
        for phrase in ("lock that the sweep", "deletions that sweeps", "what the sweeps"):
            with self.subTest(phrase=phrase):
                self.assertTrue(os.path.isfile(os.path.join(self.root, *Docs.root_path(phrase).split("/"))))

    # When a client starts one ---------------------------------------------------------------------

    def test_a_run_starts_one_after_its_first_attempt_has_ended_and_what_the_attempt_printed_is_out(self) -> None:
        self.hold_every_slot()
        self.assertEqual(
            self.main("run", "--", *self.python(programs.EXIT_WITH, "0")), Docs.exit_code("the wait reached")
        )
        (start,) = self.starter.starts
        waiting = Docs.waiting_lines()[0].split("{reason}")[0]
        self.assertIn(waiting, start.err)
        ticket_line = pattern_of(Docs.ticket_line(), id="[0-9a-f]{%d}" % Docs.identifier_digits(), place="1", estimate=".*")
        self.assertRegex(start.err.splitlines()[-1], ticket_line)
        self.assertEqual(self.clock.sleeps[0], Docs.poll_seconds())  # the first sleep came after the start
        self.assertEqual(len(self.starter.starts), 1, "a wait that goes on starts no second sweep")

    @ON_MACOS
    def test_a_run_that_is_admitted_at_once_starts_one_after_its_attempt_and_before_its_command(self) -> None:
        mark = os.path.join(self.dir, "mark")
        before_the_command: List[bool] = []

        class Marking(SpyStarter):
            def start(self, root: Any, environ: Any) -> None:
                before_the_command.append(os.path.exists(mark))
                super().start(root, environ)

        self.kit = DeviceKit(
            scratch=Scratch(self.scratch_parent), tools=(self.sims,), leases=self.leases, starter=Marking(self.out, self.err)
        )
        self.assertEqual(self.main("run", "--", *self.python(programs.LEAVE_A_MARK, "ran", mark)), 0)
        self.assertEqual(before_the_command, [False])
        self.assertTrue(os.path.exists(mark))

    def test_status_starts_one_after_its_output(self) -> None:
        self.assertEqual(self.main("status"), 0)
        (start,) = self.starter.starts
        self.assertEqual(start.out, self.out.getvalue())
        self.assertNotEqual(start.out, "")

    def test_no_other_verb_starts_one(self) -> None:
        self.main("configure", "--slots", "2")
        self.main("help")
        self.main("sweep")
        self.main("sweep", Docs.sweep_option())
        self.assertEqual(self.starter.starts, [])

    @ON_MACOS
    def test_a_sweep_that_cannot_be_started_leaves_the_status_of_the_command_the_commands_own(self) -> None:
        self.kit = DeviceKit(
            scratch=Scratch(self.scratch_parent),
            tools=(self.sims,),
            leases=self.leases,
            starter=DetachedSweep(python="/nonexistent/interpreter"),
        )
        self.assertEqual(self.main("run", "--", *self.python(programs.EXIT_WITH, "7")), 7)


class WhatItDeletesCase(SweepCase):
    """What a sweep deletes and what it leaves: the paragraph of "The sweep" that begins "A sweep deletes a device only"."""

    def device(self, ticket: str, tool: str = protocol.TOOL_SIMCTL, udid: str = "UDID-1") -> Device:
        """A device bearing the name the file gives: its prefix and the ticket's identifier."""
        name = Docs.device_prefix() + ticket
        if tool == protocol.TOOL_SIMCTL:
            device = Device(tool, name, (udid,))
            self.sims.add(device)
        else:
            device = Device(tool, name, ("4242", STARTED))
            self.emulators.add(device)
        return device

    def test_it_deletes_a_device_named_by_the_prefix_and_the_identifier_of_a_dead_ticket_of_this_root(self) -> None:
        ticket = self.ticket()
        simulator, emulator = self.device(ticket), self.device(ticket, protocol.TOOL_EMULATOR)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.deleted(), self.emulators.deleted()), ([simulator.name], [emulator.name]))

    def test_it_never_deletes_a_device_whose_name_lacks_the_prefix_whatever_it_is_called(self) -> None:
        ticket = self.ticket()
        prefix = Docs.device_prefix()
        for name in (ticket, prefix.upper() + ticket, prefix[:-1] + ticket, "x" + prefix + ticket, ticket + prefix, "iPhone 16", ""):
            self.sims.add(Device(protocol.TOOL_SIMCTL, name, ("UDID-" + name,)))
            self.emulators.add(Device(protocol.TOOL_EMULATOR, name, ("4242", STARTED)))
        self.sweep()
        self.assertEqual((self.sims.deleted(), self.emulators.deleted()), ([], []))

    def test_it_leaves_the_device_of_a_ticket_that_is_alive_with_its_record_and_its_scratch_directory(self) -> None:
        ticket = self.ticket(alive=True)
        device = self.device(ticket)
        scratch = self.scratch(ticket)
        self.sweep()
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))

    def test_it_leaves_a_device_whose_name_has_the_prefix_and_anything_but_an_identifier_after_it(self) -> None:
        ticket = self.ticket()
        digits = Docs.identifier_digits()
        for tail in (ticket + "0", ticket[:-1], "A" * digits, "g" * digits, "", ticket + "-2", " " + ticket, "0" * (digits + 1)):
            self.sims.add(Device(protocol.TOOL_SIMCTL, Docs.device_prefix() + tail, ("UDID-" + tail,)))
        self.sweep()
        self.assertEqual(self.sims.deleted(), [])

    def test_it_leaves_the_device_of_a_ticket_with_no_record_in_this_state_root_which_is_another_roots(self) -> None:
        other = open_root(os.path.join(self.dir, "other"), 12)
        self.state_dirs.append(other.state_dir)  # the other root's sweep logs its deletion there
        with other.family().gate():
            made = other.tickets().create(APPLICANT, self.clock.now())
        os.close(made.fd)  # dead, in the other root
        device = self.device(made.record.id)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual(Sweep(other, self.clock, [self.sims], self.leases, scratch_parent=self.parent).run(0).code, 0)
        self.assertEqual(self.sims.devices, [])

    def test_it_leaves_the_device_of_a_ticket_whose_record_cannot_be_read_and_logs_it(self) -> None:
        ticket = "0123456789ab"
        os.makedirs(self.tickets_directory)
        with open(os.path.join(self.tickets_directory, ticket + protocol.TICKET_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write("{ not a record")
        device = self.device(ticket)
        self.sweep()
        self.assertEqual((self.sims.devices, self.records()), ([device], [ticket]))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("cannot be read"))

    def test_it_reads_the_records_under_the_gate_and_calls_no_tool_while_it_holds_it(self) -> None:
        self.device(self.ticket())
        held: List[bool] = []
        original = TicketStore.scan

        def scan(store: TicketStore) -> Any:
            held.append(gate_is_held(self.root.family()))
            return original(store)

        with mock.patch.object(TicketStore, "scan", scan):
            self.sweep()
        self.assertEqual(held, [True])
        calls = self.sims.gate_held_in_a_call + self.emulators.gate_held_in_a_call
        self.assertTrue(calls, "no tool was called")
        self.assertFalse(any(calls))

    def test_it_reads_the_records_before_it_lists_so_a_run_that_made_its_ticket_after_has_no_record_to_delete_by(self) -> None:
        test = self
        made: List[str] = []

        class Racing(FakeTool):
            """Its first listing is taken after a run has made its ticket and its device, and has ended."""

            armed = True

            def list(self) -> Any:
                if self.armed:
                    self.armed = False
                    with test.root.family().gate():
                        ticket = test.root.tickets().create(APPLICANT, test.clock.now())
                    os.close(ticket.fd)
                    made.append(ticket.record.id)
                    self.add(Device(protocol.TOOL_SIMCTL, Docs.device_prefix() + ticket.record.id, ("UDID-9",)))
                return super().list()

        self.sims = Racing(protocol.TOOL_SIMCTL, family=self.root.family())
        self.sweep()
        (ticket,) = made
        self.assertEqual((self.sims.deleted(), self.records()), ([], [ticket]))
        self.assertEqual(self.sweep().code, 0)  # the next sweep reads the record, and deletes by it
        self.assertEqual((self.sims.deleted(), self.records()), ([Docs.device_prefix() + ticket], []))

    def test_a_ticket_that_was_alive_when_the_records_were_read_keeps_its_record_devices_and_scratch_directory(self) -> None:
        with self.root.family().gate():
            made = self.root.tickets().create(APPLICANT, self.clock.now())
        ticket = made.record.id
        device = self.device(ticket)
        scratch = self.scratch(ticket)
        self.sims.during_list = lambda: os.close(made.fd)  # the run ends once its record was read, whatever else
        self.sweep()
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))
        self.sims.during_list = None
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([], [], False))


class RetireCase(SweepCase):
    """When a ticket is retired: the paragraph of "The sweep" that begins "When a sweep has deleted a device"."""

    def test_it_lists_again_when_it_has_deleted_a_device_and_not_otherwise(self) -> None:
        self.sweep()
        self.assertEqual(self.sims.calls, ["list"])
        self.sim(self.ticket())
        self.sweep()
        self.assertEqual(self.sims.calls[1:], ["list", f"delete {self.sims.deleted()[0]}", "list"])

    def test_a_dead_ticket_none_of_whose_devices_is_in_the_latest_listing_is_retired(self) -> None:
        gone_for_good, no_device = self.ticket(), self.ticket()
        self.sim(gone_for_good)
        self.sweep()
        self.assertNotIn(gone_for_good, self.records())
        self.assertNotIn(no_device, self.records())

    def test_its_scratch_directory_is_removed_and_then_its_record_under_the_gate_if_its_flock_is_still_free(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)
        seen: List[Tuple[bool, bool]] = []
        original = TicketStore.remove_dead

        def remove_dead(store: TicketStore, identifier: str) -> bool:
            seen.append((gate_is_held(self.root.family()), os.path.isdir(scratch)))
            return original(store, identifier)

        def remove(path: str) -> None:
            self.assertEqual(self.records(), [ticket])  # the record is still there when the directory goes
            shutil.rmtree(path)

        with mock.patch.object(TicketStore, "remove_dead", remove_dead):
            self.sweep(remove_tree=remove)
        self.assertEqual(seen, [(True, False)])  # under the gate, and the directory gone before it
        self.assertEqual(self.records(), [])

    def test_a_record_whose_flock_is_held_by_the_time_it_is_to_go_stays_and_the_sweep_says_so(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)

        def take_the_flock(deleted: Device) -> None:
            fd = os.open(os.path.join(self.tickets_directory, ticket + protocol.TICKET_SUFFIX), os.O_RDWR)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.addCleanup(os.close, fd)

        self.sims.during_delete = take_the_flock
        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + removal)
        self.assertEqual((self.records(), self.sims.deleted()), ([ticket], [device.name]))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("turned out to be alive"))

    def test_a_scratch_directory_that_is_not_under_tmp_is_never_removed(self) -> None:
        ticket = self.ticket()
        elsewhere = os.path.join(self.dir, "elsewhere")  # the real path, which does not start with /tmp
        os.makedirs(elsewhere)
        scratch = devices.scratch_path(ticket, elsewhere)
        os.makedirs(scratch)
        self.assertEqual(self.sweep(scratch_parent=elsewhere).code, 0)
        self.assertTrue(os.path.isdir(scratch))
        self.assertEqual(self.records(), [])

    def test_a_directory_under_tmp_that_cannot_be_removed_keeps_its_tickets_record(self) -> None:
        ticket = self.ticket()
        scratch = self.scratch(ticket)

        def refuse(path: str) -> None:
            raise PermissionError(13, "Permission denied")

        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep(remove_tree=refuse).code, base + removal)
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("could not be removed, so its record stays"))

    def test_a_record_that_cannot_be_read_is_never_retired(self) -> None:
        os.makedirs(self.tickets_directory)
        path = os.path.join(self.tickets_directory, "0123456789ab" + protocol.TICKET_SUFFIX)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("[]")
        self.sweep()
        self.assertEqual(self.records(), ["0123456789ab"])

    def test_a_dead_ticket_whose_device_is_still_listed_is_not_retired_and_the_directory_holds_one_record_for_each_run(self) -> None:
        alive = self.ticket(alive=True)
        stuck, retired = self.ticket(), self.ticket()
        device = self.sim(stuck)
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.sweep()
        self.assertEqual(self.records(), sorted([alive, stuck]))
        self.assertNotIn(retired, self.records())
        self.sims.deletion_failures.clear()
        self.sweep()
        self.assertEqual(self.records(), [alive])


class FailureCase(SweepCase):
    """What a failed deletion, a retry and a lease do, in the rows of the deletion log's reasons."""

    def test_a_deletion_that_fails_or_times_out_leaves_the_device_the_record_and_the_directory_for_the_next_sweep(self) -> None:
        for failure, result in (
            (Failure("exit status 1: Unable to delete"), Docs.values(DELETIONS, "result")[1]),
            (Failure("timed out after 60s", timed_out=True), Docs.values(DELETIONS, "result")[2]),
        ):
            with self.subTest(result=result):
                ticket = self.ticket()
                device = self.sim(ticket)
                scratch = self.scratch(ticket)
                self.sims.deletion_failures[device.name] = failure
                self.assertEqual(self.sweep().code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
                self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))
                line = self.deletions()[-1]
                self.assertEqual((line["device"], line["result"], line["detail"]), (device.name, result, failure.reason))
                self.sims.deletion_failures.clear()
                self.assertEqual(self.sweep().code, 0)
                self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([], [], False))
                retry = self.deletions()[-1]
                self.assertEqual((retry["device"], retry["result"], retry["reason"]), (device.name, "deleted", reason_with("retry")))

    def test_a_retry_gives_its_reason_in_place_of_the_one_the_device_had(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -10)  # a lease that was past its deadline: the first reason
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.sweep()
        self.sims.deletion_failures.clear()
        self.sweep()
        self.assertEqual([line["reason"] for line in self.deletions()], [reason_with("lease"), reason_with("retry")])

    def test_the_reason_is_a_retry_only_while_the_latest_line_for_the_device_says_failed_or_timed_out(self) -> None:
        ticket = self.ticket()
        self.sim(ticket, "UDID-1")
        self.sim(ticket, "UDID-2")  # the same name again: the line before its deletion says deleted
        self.sweep()
        self.assertEqual([line["reason"] for line in self.deletions()], [reason_with("dead ticket")] * 2)

    def test_a_sweep_that_is_given_no_lease_never_has_the_reason_of_a_lease(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -10)  # a lease the sweep is not given
        Sweep(self.root, self.clock, [self.emulators, self.sims], NoLeases(), scratch_parent=self.parent).run(0)
        self.assertEqual([line["reason"] for line in self.deletions()], [reason_with("dead ticket")])

    def test_a_device_whose_lease_changed_after_the_sweep_read_it_is_left_alone_and_the_sweep_says_so(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -10)
        self.sims.during_list = lambda: self.leases.leases.clear()
        self.sweep()
        self.assertEqual((self.sims.devices, self.sims.deleted()), ([device], []))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("its lease changed"))


class LogsCase(SweepCase):
    """The two logs: their lines' fields, in the file's order, their values, and how many lines they keep."""

    def test_a_sweep_adds_a_line_for_each_deletion_it_starts_whether_it_ends_well_or_not(self) -> None:
        deleted, stuck, slow = self.ticket(), self.ticket(), self.ticket()
        first, second = self.sim(deleted, "UDID-1"), self.sim(stuck, "UDID-2")
        third = self.emulator(slow)
        self.lease(third, slow, -10)
        self.sims.deletion_failures[second.name] = Failure("exit status 1: Unable to delete")
        self.emulators.deletion_failures[third.name] = Failure("timed out after 60s", timed_out=True)
        self.sims.during_delete = self.emulators.during_delete = lambda device: self.clock.advance(7)
        self.sweep()
        lines = self.deletions()
        self.assertEqual(sorted(line["device"] for line in lines), sorted([first.name, second.name, third.name]))
        self.assertEqual(sorted(line["at"] for line in lines), [NOW, NOW + 7, NOW + 14])
        by_device = {line["device"]: line for line in lines}
        results = Docs.values(DELETIONS, "result")
        self.assertEqual([by_device[d.name]["result"] for d in (first, second, third)], results)
        self.assertEqual([by_device[d.name]["tool"] for d in (first, second, third)], ["simctl", "simctl", "emulator"])
        self.assertEqual(
            [by_device[d.name]["reason"] for d in (first, second, third)],
            [reason_with("dead ticket"), reason_with("dead ticket"), reason_with("lease")],
        )
        for line in lines:
            self.assertEqual(list(line), Docs.fields(DELETIONS))
            self.assertEqual(line["action"], Docs.values(DELETIONS, "action")[0])
            self.assertEqual(line["detail"] is None, line["result"] == results[0])
        self.assertEqual(by_device[second.name]["detail"], "exit status 1: Unable to delete")
        self.assertEqual(by_device[third.name]["detail"], "timed out after 60s")

    def test_the_deletion_log_keeps_the_latest_lines_the_file_gives_oldest_first(self) -> None:
        kept = Docs.log_kept(DELETIONS)
        log = DeletionLog(self.root.state_dir)
        for number in range(kept + 5):
            name = f"{Docs.device_prefix()}{number:0{Docs.identifier_digits()}x}"
            log.record(NOW + number, protocol.TOOL_SIMCTL, name, reason_with("dead ticket"), Docs.values(DELETIONS, "result")[0], None)
        lines = self.deletions()
        self.assertEqual([line["at"] for line in lines], [NOW + number for number in range(5, kept + 5)])

    def test_the_sweep_log_keeps_the_latest_lines_the_file_gives_oldest_first(self) -> None:
        kept = Docs.log_kept(LOG)
        log = SweepLog(self.root.state_dir)
        for number in range(kept + 5):
            log.note(NOW + number, Docs.fields(LOG, 1)[1], f"line {number}")
        lines = self.notes()
        self.assertEqual([line["at"] for line in lines], [NOW + number for number in range(5, kept + 5)])

    def check_line(self, event: str) -> Dict[str, Any]:
        """The one line the sweep log has, which is of `event`, with the fields the file gives."""
        (line,) = self.notes()
        self.assertEqual(list(line), Docs.fields(LOG))
        self.assertEqual((line["at"], line["event"]), (NOW, event))
        self.assertIn(event, Docs.fields(LOG, 1))
        self.assertIsInstance(line["detail"], str)
        self.assertNotEqual(line["detail"], "")
        return line

    def test_a_tool_whose_listing_failed_ends_the_sweep_with_a_line_that_says_why(self) -> None:
        self.ticket()
        self.sims.listing_failure = Failure("exit status 72")
        self.sweep()
        self.assertEqual(self.check_line(Docs.event("went no further"))["detail"], "simctl: exit status 72; nothing is deleted")

    def test_a_listing_after_the_deletions_that_failed_leaves_the_records_and_says_so(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)
        self.sims.during_list = lambda: setattr(self.sims, "listing_failure", Failure("exit status 1"))
        self.sweep()
        self.assertEqual(self.records(), [ticket])
        self.assertEqual(self.check_line(Docs.event("went no further"))["detail"], "simctl: exit status 1; no record is removed")

    def test_a_record_that_cannot_be_read_is_a_line_that_names_the_device(self) -> None:
        os.makedirs(self.tickets_directory)
        with open(os.path.join(self.tickets_directory, "0123456789ab.json"), "w", encoding="utf-8") as handle:
            handle.write("{ not a record")
        device = self.sim("0123456789ab")
        self.sweep()
        self.assertIn(device.name, self.check_line(Docs.event("cannot be read"))["detail"])

    def test_a_lease_that_changed_is_a_line_that_names_the_device(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        self.lease(device, ticket, -10)
        self.sims.during_list = lambda: self.leases.leases.clear()
        self.sweep()
        self.assertIn(device.name, self.check_line(Docs.event("its lease changed"))["detail"])

    def test_a_scratch_directory_that_stays_is_a_line_that_names_it(self) -> None:
        scratch = self.scratch(self.ticket())

        def refuse(path: str) -> None:
            raise PermissionError(13, "Permission denied")

        self.sweep(remove_tree=refuse)
        self.assertIn(scratch, self.check_line(Docs.event("could not be removed, so its record stays"))["detail"])

    def test_a_record_that_stays_is_a_line_that_names_its_ticket(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)

        def take_the_flock(device: Device) -> None:
            fd = os.open(os.path.join(self.tickets_directory, ticket + protocol.TICKET_SUFFIX), os.O_RDWR)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.addCleanup(os.close, fd)

        self.sims.during_delete = take_the_flock
        self.sweep()
        self.assertIn(ticket, self.check_line(Docs.event("turned out to be alive"))["detail"])

    def test_a_sweep_that_could_not_go_on_is_a_line_that_says_what_could_not_be_used(self) -> None:
        self.leases.failing = StateError("the lease records cannot be read")
        self.sweep()
        self.assertIn("lease records", self.check_line(Docs.event("could not go on"))["detail"])


class ToolsCase(SweepCase):
    """The real adapters, on stand-ins that are the only `xcrun` and `ps` on the path."""

    def setUp(self) -> None:
        super().setUp()
        self.xcrun = stand_ins.Xcrun(self.dir)
        self.ps = stand_ins.Ps(self.dir)

    def on_the_path(self, *directories: str) -> None:
        """Makes `directories` the whole of the path of this process until the test ends, so that no other tool is found."""
        patch = mock.patch.dict(os.environ, {"PATH": os.pathsep.join(directories)})
        patch.start()
        self.addCleanup(patch.stop)

    def real(self, emulators: Optional[Emulators] = None, simctl: Optional[Simctl] = None) -> Sweep:
        return Sweep(
            self.root,
            self.clock,
            [emulators or Emulators(), simctl or Simctl()],
            self.leases,
            scratch_parent=self.parent,
        )

    def dead_simulator(self) -> Tuple[str, str]:
        """A dead ticket with a simulator the stand-in lists and a scratch directory: the ticket and the identifier."""
        ticket = self.ticket()
        self.xcrun.add(devices.device_name(ticket), "UDID-" + ticket)
        self.scratch(ticket)
        return ticket, "UDID-" + ticket

    def test_the_tools_are_found_by_name_on_the_path_and_called_with_the_files_commands(self) -> None:
        listing, processes, deleting = Docs.sweep_commands()
        self.assertEqual((listing[0], processes[0], deleting[0]), ("xcrun", "ps", "xcrun"))
        _, udid = self.dead_simulator()
        self.on_the_path(self.xcrun.bin, self.ps.bin)
        self.assertEqual(self.real().run(0), Outcome(0, ()))
        self.assertEqual(self.xcrun.calls(), [listing[1:], [*deleting[1:], udid], listing[1:]])
        self.assertEqual(self.ps.calls(), [processes[1:]] * 2)  # every tool is listed again after a deletion

    def test_a_simulator_is_deleted_by_the_identifier_its_listing_gave_and_not_by_its_name(self) -> None:
        _, udid = self.dead_simulator()
        self.on_the_path(self.xcrun.bin, self.ps.bin)
        self.real().run(0)
        self.assertEqual(self.xcrun.deleted(), [udid])
        self.assertEqual(self.xcrun.devices(), [])

    def test_an_emulator_is_a_process_whose_command_starts_with_the_launcher_or_a_machine_by_a_path_with_no_space_and_has_the_option_and_the_name(
        self,
    ) -> None:
        launcher, machine, option = Docs.emulator_command()
        rows: List[str] = []
        wanted = set()
        pid = 100
        # A machine's name goes on after its start, and the launcher's does not.
        for program in (launcher, machine + "x86_64", machine + "aarch64-headless"):
            for command in (
                "{0} {1} {2}",
                "/sdk/emulator/{0} {1} {2}",
                "/sdk/emulator/{0} -no-window {1} {2} -port 5554",
            ):
                pid += 1
                rows.append(stand_ins.row(pid, command.format(program, option, f"yes{pid}")))
                wanted.add(f"yes{pid}")
            for command in (
                "/sdk/x{0} {1} {2}",
                "/bin/sh -c {0} {1} {2}",
                "/usr/bin/vi /sdk/{0} {1} {2}",
                "/sdk/{0} {1}",
                "/sdk/{0} {2}",
                "/sdk/{0} {1}x {2}",
                "/sdk with a space/{0} {1} {2}",
            ):
                pid += 1
                rows.append(stand_ins.row(pid, command.format(program, option, f"no{pid}")))
        for program in (f"{launcher}-check", f"{launcher}64-arm", f"{launcher}.sh", f"{launcher}aarch64-headless"):
            for command in ("{0} {1} {2}", "/sdk/emulator/{0} {1} {2}"):
                pid += 1
                rows.append(stand_ins.row(pid, command.format(program, option, f"no{pid}")))
        self.ps.show(*rows)
        self.on_the_path(self.xcrun.bin, self.ps.bin)
        got = Emulators().list()
        assert isinstance(got, Listing)
        self.assertEqual({device.name for device in got.devices}, wanted)

    def test_a_call_is_given_the_seconds_the_file_gives_a_listing_and_a_deletion(self) -> None:
        for adapter in (Simctl(), Emulators()):
            with self.subTest(tool=adapter.tool):
                self.assertEqual(
                    (adapter.list_seconds, adapter.delete_seconds), (Docs.listing_seconds(), Docs.deletion_seconds())
                )

    def test_a_call_that_outlasts_its_time_is_killed_with_its_process_group_and_reaped(self) -> None:
        self.on_the_path(self.xcrun.bin, self.ps.bin)
        for kind, call in (
            ("list", lambda: Simctl(list_seconds=1).list()),
            ("delete", lambda: Simctl(delete_seconds=1).delete(Device(protocol.TOOL_SIMCTL, devices.device_name("0123456789ab"), ("UDID",)))),
        ):
            with self.subTest(call=kind):
                self.xcrun.make(kind + ".hang")
                self.assertEqual(call(), Failure("timed out after 1s", timed_out=True))
                direct, grandchild = self.xcrun.wait_for_pids(kind)
                self.assertTrue(wait_until(lambda: gone(direct, grandchild), within=5.0), "the call's group was left")

    def check_the_sweep_ends(self, paths: Tuple[str, ...], control: Optional[str], simctl: Simctl, said: str) -> None:
        ticket, _ = self.dead_simulator()
        if control is not None:
            self.xcrun.make(control)
        self.on_the_path(*paths)
        outcome = self.real(simctl=simctl).run(0)
        base, listing, deletion, removal = Docs.sweep_steps()
        self.assertEqual(outcome.code, base + listing + deletion + removal)
        self.assertEqual(self.xcrun.deleted(), [])
        self.assertEqual(self.xcrun.devices(), [(devices.device_name(ticket), "UDID-" + ticket)])
        self.assertEqual((self.records(), os.path.isdir(devices.scratch_path(ticket, self.parent))), ([ticket], True))
        self.assertEqual(self.deletions(), [])
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("went no further"))
        self.assertIn(said, line["detail"])
        self.assertTrue(line["detail"].endswith("nothing is deleted"), line["detail"])

    def test_a_tool_that_is_not_there_ends_the_sweep_before_it_deletes_anything(self) -> None:
        self.check_the_sweep_ends((self.ps.bin,), None, Simctl(), "simctl: cannot run xcrun")

    def test_a_ps_that_is_not_there_ends_the_sweep_before_it_deletes_anything(self) -> None:
        self.check_the_sweep_ends((self.xcrun.bin,), None, Simctl(), "emulator: cannot run ps")

    def test_a_listing_that_fails_ends_the_sweep_before_it_deletes_anything(self) -> None:
        self.check_the_sweep_ends((self.xcrun.bin, self.ps.bin), "list.fail", Simctl(), "exit status 70: stand-in xcrun: list failed")

    def test_a_listing_that_times_out_ends_the_sweep_before_it_deletes_anything(self) -> None:
        self.check_the_sweep_ends((self.xcrun.bin, self.ps.bin), "list.hang", Simctl(list_seconds=1), "simctl: timed out after 1s")
        direct, grandchild = self.xcrun.wait_for_pids("list")
        self.assertTrue(wait_until(lambda: gone(direct, grandchild), within=5.0), "the call's group was left")

    def check_the_deletion_is_tried_again(self, control: str, simctl: Simctl, result: str, detail: str) -> None:
        ticket, udid = self.dead_simulator()
        scratch = devices.scratch_path(ticket, self.parent)
        self.xcrun.make(control)
        self.on_the_path(self.xcrun.bin, self.ps.bin)
        base, _, deletion, _ = Docs.sweep_steps()
        self.assertEqual(self.real(simctl=simctl).run(0).code, base + deletion)
        self.assertEqual((self.xcrun.devices(), self.records(), os.path.isdir(scratch)), ([(devices.device_name(ticket), udid)], [ticket], True))
        (line,) = self.deletions()
        self.assertEqual((line["result"], line["detail"], line["reason"]), (result, detail, reason_with("dead ticket")))
        self.xcrun.unmake(control)
        self.assertEqual(self.real(simctl=simctl).run(0).code, 0)
        self.assertEqual((self.xcrun.devices(), self.records(), os.path.isdir(scratch)), ([], [], False))
        retry = self.deletions()[-1]
        self.assertEqual((retry["result"], retry["detail"], retry["reason"]), ("deleted", None, reason_with("retry")))

    def test_a_deletion_that_fails_leaves_the_simulator_listed_and_the_next_sweep_tries_it_again(self) -> None:
        self.check_the_deletion_is_tried_again(
            "delete.fail", Simctl(), Docs.values(DELETIONS, "result")[1], "exit status 70: stand-in xcrun: delete failed"
        )

    def test_a_deletion_that_times_out_leaves_the_simulator_listed_and_the_next_sweep_tries_it_again(self) -> None:
        self.check_the_deletion_is_tried_again(
            "delete.hang", Simctl(delete_seconds=1), Docs.values(DELETIONS, "result")[2], "timed out after 1s"
        )
        direct, grandchild = self.xcrun.wait_for_pids("delete")
        self.assertTrue(wait_until(lambda: gone(direct, grandchild), within=5.0), "the call's group was left")


class EmulatorProcessCase(SweepCase, RealProcess):
    """An emulator is stopped by TERM and then KILL, each sent once its process has been read again, just before it, and is the one listed."""

    def real_sweep(self) -> Outcome:
        adapter = Emulators(delete_seconds=3)
        return Sweep(self.root, self.clock, [adapter, self.sims], self.leases, scratch_parent=self.parent).run(0)

    def started_for(self, ticket: str, ignoring_term: bool = False) -> int:
        pid = self.start(name=Docs.device_prefix() + ticket, ignoring_term=ignoring_term)
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None), "the process was never listed")
        return pid

    def test_the_emulator_of_a_dead_ticket_is_stopped_by_a_term_to_its_process(self) -> None:
        ticket = self.ticket()
        pid = self.started_for(ticket)
        self.assertEqual(self.real_sweep().code, 0)
        self.assertTrue(self.wait_for(lambda: not self.alive(pid)), "the process still runs")
        (line,) = self.deletions()
        self.assertEqual(
            (line["tool"], line["device"], line["result"], line["detail"]),
            ("emulator", Docs.device_prefix() + ticket, Docs.values(DELETIONS, "result")[0], None),
        )
        self.assertEqual(self.records(), [])

    def test_one_that_stays_after_the_term_is_killed(self) -> None:
        pid = self.started_for(self.ticket(), ignoring_term=True)
        self.assertEqual(self.real_sweep().code, 0)
        self.assertTrue(self.wait_for(lambda: not self.alive(pid)), "the process still runs")

    def test_one_that_stays_after_the_term_is_not_killed_when_the_read_just_before_the_kill_fails(self) -> None:
        pid = self.started_for(self.ticket(), ignoring_term=True)
        listed = self.listed(pid)
        assert listed is not None
        reads = os.path.join(self.dir, "reads")
        script = os.path.join(self.dir, "ps-that-fails-after-its-first-read")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(
                "import os, shutil, sys\n"
                f"with open({reads!r}, 'a') as handle:\n"
                "    handle.write('x')\n"
                f"if os.path.getsize({reads!r}) == 1:\n"
                "    os.execv(shutil.which('ps'), ['ps', *sys.argv[1:]])\n"
                "sys.stderr.write('ps: Operation not permitted\\n')\n"
                "sys.exit(2)\n"
            )
        got = Emulators(ps=[sys.executable, script], delete_seconds=3).delete(listed)
        self.assertIsInstance(got, Failure)
        self.assertTrue(self.alive(pid), "the process was killed, with no read to show it was the emulator")

    def test_one_whose_process_ended_though_its_parent_has_not_collected_it_counts_as_stopped(self) -> None:
        ticket = self.ticket()
        child = self.start_as_a_child(Docs.device_prefix() + ticket)
        self.assertTrue(self.wait_for(lambda: self.listed(child.pid) is not None), "the process was never listed")
        self.assertEqual(self.real_sweep().code, 0)
        self.assertTrue(self.alive(child.pid), "the process was collected, so this does not show a zombie")
        (line,) = self.deletions()
        self.assertEqual(
            (line["tool"], line["device"], line["result"], line["detail"]),
            ("emulator", Docs.device_prefix() + ticket, Docs.values(DELETIONS, "result")[0], None),
        )
        self.assertEqual(self.records(), [])

    def test_the_emulator_of_a_live_ticket_is_never_stopped(self) -> None:
        pid = self.started_for(self.ticket(alive=True))
        self.assertEqual(self.real_sweep().code, 0)
        self.assertTrue(self.alive(pid))
        self.assertEqual(self.deletions(), [])

    def test_a_process_without_the_start_time_or_the_name_it_was_listed_with_is_never_stopped(self) -> None:
        ticket = self.ticket()
        pid = self.started_for(ticket)
        listed = self.listed(pid)
        assert listed is not None
        adapter = Emulators(delete_seconds=3)
        for changed in (
            Device(listed.tool, listed.name, (listed.handle[0], "Mon Jan 1 00:00:00 2001")),
            Device(listed.tool, Docs.device_prefix() + "fedcba987654", listed.handle),
        ):
            with self.subTest(changed=changed):
                self.assertIsInstance(adapter.delete(changed), Failure)
                self.assertTrue(self.alive(pid))


class DetachedSweepCase(StarterCase):
    """The sweep a client starts: "a process of its own, in a session of its own, which the client does not wait for"."""

    def test_it_is_a_process_of_its_own_in_a_session_of_its_own(self) -> None:
        self.start()
        record = self.record()
        self.assertEqual((record["sid"], record["pgid"]), (record["pid"], record["pid"]))
        self.assertNotEqual(record["sid"], os.getsid(0))

    def test_it_holds_none_of_the_clients_streams_and_no_descriptor_beyond_its_own(self) -> None:
        self.start()
        record = self.record()
        self.assertEqual((record["stdio_is_null"], record["open_fds"]), ([True, True, True], []))

    def test_the_client_does_not_wait_for_it(self) -> None:
        starter = self.start()
        (child,) = starter.children
        self.assertIsNone(child.poll(), "the child had ended when the start returned, so the test does not show it is not waited for")

    def test_it_holds_none_of_the_clients_flocks_so_it_delays_no_slot_and_no_ticket(self) -> None:
        path = os.path.join(self.dir, "a-slot")
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        self.start()
        self.record()  # the child is running
        os.close(fd)
        again = os.open(path, os.O_RDWR)
        self.addCleanup(os.close, again)
        fcntl.flock(again, fcntl.LOCK_EX | fcntl.LOCK_NB)  # raises when the child holds the lock

    def test_the_start_is_a_line_of_the_sweep_log_with_the_process_id_of_the_child(self) -> None:
        starter = self.start()
        (child,) = starter.children
        (line,) = self.sweep_log()
        self.assertEqual(list(line), Docs.fields(LOG))
        self.assertEqual(
            line, {"at": self.clock.now(), "event": Docs.event("started a sweep"), "detail": Docs.pid_form() + str(child.pid)}
        )

    def test_a_sweep_that_cannot_be_started_is_no_failure_and_leaves_no_line(self) -> None:
        DetachedSweep(python="/nonexistent/interpreter", clock=self.clock).start(self.root, self.environ())
        self.assertEqual(self.sweep_log(), [])


if __name__ == "__main__":
    unittest.main()
