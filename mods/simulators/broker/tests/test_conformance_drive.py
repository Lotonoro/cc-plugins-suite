"""The conformance cases of the drive verbs: what `PROTOCOL.md` says of them, against the broker's code.

`test_conformance` holds the readers of the two protocol files; these read the rows of the verbs, the
sentences of "Leases" and "The sweep" that name them, their lines on stdout and on stderr and their two
exit codes out of it in the same way, through `Docs`, and drive the verbs through the dispatcher on a
scratch state root with fake device tools, so that a code that drifts from its file fails the case that
drives it, and `NegativeControlTest` shows that a change to the file is found. A test whose
`drive start` reaches the real wrapper's kqueue is skipped off macOS; the rest run anywhere.

- `DriveVerbsCase`: the rows of "Verbs": the run a `drive start` makes of its command and the status it
  exits with, the wait of `drive end`, and the slot that neither `drive renew` nor `drive end` waits for.
- `RefusedStartCase`: what a `drive start` and a `drive attach` do on a state root whose configuration is missing
  or does not name the lease cap, and what a `drive renew` and a `drive end` do there.
- `LeaseMadeCase`: what a `drive start` leaves: the lease, when it is made and whose fields it has, who
  owns the device until it is, and what a command that failed leaves.
- `RenewAndEndCase`: what `drive renew` and `drive end` do to a lease, and what each does with one that is
  not live, or none.
- `LinesCase`: the lines the verbs print on stdout and on stderr, and the codes they exit with.
- `SweepStartsCase`: which verbs start a sweep, and when, a `drive attach` included. The rest of what the file says
  of that verb is in `test_conformance_attach_verb`.
- `OutputOrderCase`: the command's own output comes before the lines of a `drive start`, which takes a
  real client and so a process of its own.
"""

from __future__ import annotations

import os
import unittest
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from broker import protocol
from broker.devicetools import Failure
from broker.dispatcher import DeviceKit
from broker.leases import Lease, LeaseStore
from broker.policy import Device
from broker.scratch import Scratch
from broker.stateroot import open_root
from broker.tests import programs
from broker.tests.fake_devices import SpyStarter
from broker.tests.support import stop_process, wait_for_the_sweeps_of
from broker.tests.test_conformance import Docs
from broker.tests.test_conformance_sweep import pattern_of, reason_with
from broker.tests.test_dispatcher import ON_MACOS
from broker.tests.test_dispatcher_attach import NAME, UDID
from broker.tests.test_dispatcher_drive import CAP, ConfiguredCase, DriveVerbCase
from broker.tests.test_drive_process import DriveProcessCase

LEFT = "is still there after its sweep"  # what the file's rows say of a `drive end` whose lease is still there
NOT_LIVE = "found no live lease"  # what they say of a verb that found none


class DriveCase(ConfiguredCase):
    """The drive verbs' fixtures, on a root that `configure` has written, and the lines and the codes the
    file gives, read out of it."""

    def refusal(self, lease: str) -> str:
        """The line the file gives for a lease that is not live, with the lease named."""
        return Docs.client_line(NOT_LIVE).format(lease=lease)

    def left(self, lease: str, reason: str) -> str:
        """The line the file gives for a lease that a `drive end` left, with the lease and the reason in it."""
        return Docs.client_line(LEFT).format(lease=lease, reason=reason)

    def fail_the_deletion_of(self, device: Device) -> None:
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")


class DriveVerbsCase(DriveCase):
    @ON_MACOS
    def test_a_drive_start_makes_the_run_its_row_gives_of_its_command(self) -> None:
        self.assertEqual(self.start(), 0)
        (ticket,) = self.tickets()
        self.assertEqual((ticket["class"], ticket["kind"]), Docs.verb_run("drive start"))

    @ON_MACOS
    def test_a_run_makes_the_run_its_row_gives_of_its_command(self) -> None:
        self.assertEqual(self.main("run", "--", *self.python(programs.EXIT_WITH, "0")), 0)
        (ticket,) = self.tickets()
        self.assertEqual((ticket["class"], ticket["kind"]), Docs.verb_run("run"))

    @ON_MACOS
    def test_a_drive_start_exits_with_the_status_of_its_command(self) -> None:
        for status in (0, 1, 7, 255):
            with self.subTest(status=status):
                self.assertEqual(self.start(status), status)

    @ON_MACOS
    def test_everything_after_start_or_after_the_dashes_that_follow_it_is_the_command(self) -> None:
        self.assertEqual(self.main("drive", "start", "/bin/sh", "-c", "exit 3"), 3)
        self.assertEqual(self.main("drive", "start", "--", "/bin/sh", "-c", "exit 4"), 4)

    def test_a_drive_end_waits_up_to_the_seconds_its_row_gives_for_a_sweep_that_is_running_and_then_exits_with_the_code_of_a_lease_that_is_left(
        self,
    ) -> None:
        device = self.leased_run()
        self.hold_the_sweep_lock()
        started = self.clock.time
        self.assertEqual(self.main("drive", "end", device.name), Docs.client_exit_code(LEFT))
        self.assertGreaterEqual(self.clock.time - started, Docs.drive_wait())
        self.assertLess(self.clock.time - started, Docs.drive_wait() + 2)
        self.assertEqual(self.sims.calls, [])

    def test_a_drive_end_goes_ahead_once_the_sweep_that_was_running_has_ended(self) -> None:
        device = self.leased_run()
        holder = self.hold_the_sweep_lock()
        started = self.clock.time
        self.clock.on_sleep = lambda sleeps: stop_process(holder) if sleeps == 8 else None
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertLess(self.clock.time - started, Docs.drive_wait())
        self.assertEqual(self.sims.devices, [])

    def test_neither_a_drive_renew_nor_a_drive_end_waits_for_a_slot(self) -> None:
        renewed, ended = self.leased_run(), self.leased_run()
        self.hold_every_slot()
        self.assertEqual(self.main("drive", "renew", renewed.name), 0)
        self.assertEqual(self.main("drive", "end", ended.name), 0)
        self.assertEqual(self.clock.sleeps, [])


class RefusedStartCase(DriveVerbCase):
    """The roots a client of version 1 may use have no configuration, or one that does not name the lease cap."""

    def line(self) -> str:
        """The line the file gives for a `drive start` on such a root, with the path of the configuration in it."""
        return Docs.client_line("does not name").format(config=os.path.join(self.root, protocol.CONFIG_FILE))

    def refused_roots(self) -> List[Tuple[str, Optional[Dict[str, Any]]]]:
        """Each kind of such a root, by the configuration it holds: none, a file of version 1, one that names no setting."""
        return [
            ("no configuration", None),
            ("a configuration of version 1", self.version_1_configuration()),
            ("a configuration that names no setting", {}),
        ]

    def start_on(self, settings: Optional[Dict[str, Any]]) -> Tuple[int, str]:
        """A `drive start` of a command that leaves a mark, on a root whose configuration is `settings`, or has none."""
        if settings is not None:
            self.write_configuration(settings)
        self.forget_output()
        mark = os.path.join(self.dir, "ran")
        return self.main("drive", "start", "--", *self.python(programs.LEAVE_A_MARK, "ran", mark)), mark

    def test_a_drive_start_on_a_root_that_does_not_name_the_cap_exits_with_the_code_and_prints_the_line_the_file_gives_and_makes_no_lease(
        self,
    ) -> None:
        code = Docs.client_exit_code("does not name the lease cap")
        for what, settings in self.refused_roots():
            with self.subTest(what):
                status, _ = self.start_on(settings)
                self.assertEqual(status, code)
                self.assertEqual((self.err_lines(), self.out.getvalue(), self.held()), ([self.line()], "", ()))

    def test_it_is_refused_before_it_waits_for_a_slot_runs_its_command_or_starts_a_sweep(self) -> None:
        self.hold_every_slot()  # a start that waited would sleep until its timeout
        for what, settings in self.refused_roots():
            with self.subTest(what):
                status, mark = self.start_on(settings)
                self.assertEqual(status, Docs.client_exit_code("does not name the lease cap"))
                self.assertEqual((os.path.exists(mark), self.clock.sleeps, self.starter.starts), (False, [], []))
                self.assertFalse(os.path.exists(self.tickets_directory()), "a ticket was made")

    def test_a_drive_attach_is_refused_on_such_a_root_in_the_same_way_before_it_waits_for_anything(self) -> None:
        self.sims.add(Device(protocol.TOOL_SIMCTL, NAME, (UDID,), protocol.STATE_SHUTDOWN))
        self.hold_every_slot()  # an attach that waited for a slot would sleep until its timeout
        for what, settings in self.refused_roots():
            with self.subTest(what):
                if settings is not None:
                    self.write_configuration(settings)
                self.forget_output()
                self.assertEqual(self.main("drive", "attach", UDID), Docs.client_exit_code("does not name the lease cap"))
                self.assertEqual((self.err_lines(), self.out.getvalue(), self.held()), ([self.line()], "", ()))
                self.assertEqual((self.clock.sleeps, self.starter.starts, self.sims.calls), ([], [], []))
                self.assertFalse(os.path.exists(self.tickets_directory()), "a ticket was made")

    def test_neither_a_drive_renew_nor_a_drive_end_is_refused_for_it(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))


@ON_MACOS
class LeaseMadeCase(DriveCase):
    def test_a_command_that_exited_0_leaves_the_lease_of_its_ticket_with_the_fields_the_file_gives_it(self) -> None:
        self.assertEqual(self.start(), 0)
        (ticket,) = self.tickets()
        (lease,) = self.held()
        self.assertEqual(
            (lease.device, lease.ticket, lease.session, lease.cwd, list(lease.command), lease.disposition),
            (
                Docs.device_prefix() + ticket["id"],
                ticket["id"],
                ticket["session"],
                ticket["cwd"],
                ticket["command"],
                Docs.drive_disposition(),
            ),
        )

    def test_the_deadline_is_the_cap_from_the_time_the_client_makes_the_lease_not_from_the_time_the_run_began(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)

        class Late(SpyStarter):
            """Starts its sweep once the run's first attempt is over, and a long time passes before the command runs."""

            def start(this, root: Any, environ: Any) -> None:
                self.clock.advance(1000)
                super().start(root, environ)

        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.sims,), starter=Late(self.out, self.err))
        self.assertEqual(self.start(), 0)
        (ticket,) = self.tickets()
        (lease,) = self.held()
        self.assertGreaterEqual(self.clock.now() - ticket["granted"], 1000)
        self.assertEqual(lease.deadline, self.clock.now() + 600)

    def test_the_lease_is_made_while_the_client_still_holds_the_ticket_and_the_ticket_is_dead_once_it_is_gone(self) -> None:
        alive_when_written: List[bool] = []
        real = LeaseStore.write

        def noting(store: LeaseStore, lease: Lease) -> None:
            alive_when_written.append(all(seen.alive for seen in open_root(self.root, 12).tickets().scan()))
            real(store, lease)

        with mock.patch.object(LeaseStore, "write", noting):
            self.assertEqual(self.start(), 0)
        self.assertEqual(alive_when_written, [True])
        (seen,) = open_root(self.root, 12).tickets().scan()
        self.assertFalse(seen.alive)

    def test_the_device_has_an_owner_at_every_moment_the_ticket_until_the_lease_is_there_and_the_lease_after(self) -> None:
        real = LeaseStore.write

        def swept_first(store: LeaseStore, lease: Lease) -> None:
            self.sims.add(Device(protocol.TOOL_SIMCTL, lease.device, ("UDID-1",)))  # the command made it, and no lease is there yet
            self.assertEqual(self.main("sweep"), 0)
            self.assertEqual(len(self.sims.devices), 1, "the sweep deleted a device whose ticket was alive")
            real(store, lease)

        with mock.patch.object(LeaseStore, "write", swept_first):
            self.assertEqual(self.start(), 0)
        self.assertEqual(self.main("sweep"), 0)  # the ticket is dead now, and the lease alone keeps the device
        self.assertEqual((len(self.sims.devices), self.sims.deleted(), len(self.held())), (1, [], 1))

    def test_a_command_that_exits_with_any_other_status_leaves_no_lease_and_its_device_is_a_dead_tickets(self) -> None:
        for status in (1, 7, 255):
            with self.subTest(status=status):
                self.assertEqual(self.start(status), status)
                self.assertEqual(self.held(), ())
        for ticket in self.tickets():
            self.sims.add(Device(protocol.TOOL_SIMCTL, Docs.device_prefix() + ticket["id"], ("UDID-" + ticket["id"],)))
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [])
        self.assertEqual({line["reason"] for line in self.deletion_log()}, {reason_with("dead ticket")})

    def test_a_lease_holds_no_slot_so_the_slot_is_free_once_the_command_has_ended(self) -> None:
        self.assertEqual(self.start(), 0)
        self.assertEqual(len(self.held()), 1)
        family = open_root(self.root, 12).family()
        with family.gate():
            self.assertEqual(family.probe_all(), (False, False, False))


class RenewAndEndCase(DriveCase):
    def test_a_renewal_moves_the_deadline_of_a_live_lease_to_the_cap_from_now(self) -> None:
        device = self.leased_run(seconds=100)
        self.clock.advance(60)
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual([lease.deadline for lease in self.held()], [self.clock.now() + CAP])

    def test_the_cap_a_renewal_counts_is_the_configurations(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)
        device = self.leased_run()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        self.assertEqual([lease.deadline for lease in self.held()], [self.clock.now() + 600])

    def test_an_end_makes_a_live_lease_due_and_runs_a_sweep_that_deletes_its_device_and_clears_it_for_the_reason_the_file_gives(
        self,
    ) -> None:
        device = self.leased_run()
        due_at_the_first_listing: List[bool] = []
        self.sims.during_list = lambda: due_at_the_first_listing.append(self.held()[0].deadline == self.clock.now())
        self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual(due_at_the_first_listing[0], True)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))
        (line,) = self.deletion_log()
        self.assertEqual((line["device"], line["reason"]), (device.name, reason_with("drive end")))

    def test_an_end_is_made_when_the_leases_record_is_gone_whichever_sweep_removed_it(self) -> None:
        device = self.leased_run()
        real = LeaseStore.mark_due

        def due_and_then_swept(store: LeaseStore, name: str) -> Any:
            due = real(store, name)
            self.assertEqual(self.main("sweep"), 0)  # another client's sweep, between the end's two steps
            return due

        with mock.patch.object(LeaseStore, "mark_due", due_and_then_swept):
            self.assertEqual(self.main("drive", "end", device.name), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))

    def test_the_reason_for_the_end_of_a_drive_is_given_only_when_the_sweep_the_end_ran_deleted_the_device(self) -> None:
        first, second = self.leased_run(), self.leased_run()
        real = LeaseStore.mark_due

        def due_and_then_swept(store: LeaseStore, name: str) -> Any:
            due = real(store, name)
            self.assertEqual(self.main("sweep"), 0)  # another client's sweep gets to the device before the end's own
            return due

        with mock.patch.object(LeaseStore, "mark_due", due_and_then_swept):
            self.assertEqual(self.main("drive", "end", first.name), 0)
        self.assertEqual(self.main("drive", "end", second.name), 0)  # the end's own sweep gets to this one first
        self.assertEqual(
            [(line["device"], line["reason"]) for line in self.deletion_log()],
            [(first.name, reason_with("lease past its deadline")), (second.name, reason_with("drive end"))],
        )

    def test_a_lease_that_an_end_left_stays_due_and_no_renewal_revives_it_and_the_next_sweep_carries_out_its_end(self) -> None:
        device = self.leased_run()
        self.fail_the_deletion_of(device)
        self.assertEqual(self.main("drive", "end", device.name), Docs.client_exit_code(LEFT))
        due = self.held()
        self.assertEqual([lease.deadline for lease in due], [self.clock.now()])
        self.assertEqual(self.main("drive", "renew", device.name), Docs.client_exit_code(NOT_LIVE))
        self.assertEqual(self.held(), due)
        self.sims.deletion_failures.clear()
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.held()), ([], ()))

    def test_a_lease_that_is_not_live_is_refused_by_both_verbs_whether_or_not_a_sweep_has_cleared_its_record(self) -> None:
        for verb in ("renew", "end"):
            with self.subTest(verb=verb):
                device = self.leased_run(seconds=60)
                self.clock.advance(60)  # the deadline itself: a lease is not live at it
                self.forget_output()
                self.assertEqual(self.main("drive", verb, device.name), Docs.client_exit_code(NOT_LIVE))
                self.assertEqual(self.err_lines(), [self.refusal(device.name)])
                self.assertEqual(len(self.held()), 1, "no sweep has cleared the record yet")
                self.assertEqual(self.main("sweep"), 0)
                self.assertEqual(self.held(), ())
                self.forget_output()
                self.assertEqual(self.main("drive", verb, device.name), Docs.client_exit_code(NOT_LIVE))
                self.assertEqual(self.err_lines(), [self.refusal(device.name)])

    def test_a_name_that_no_lease_was_made_for_is_refused_in_the_same_way(self) -> None:
        name = Docs.device_prefix() + "3f9a0c5d7e21"
        for verb in ("renew", "end"):
            with self.subTest(verb=verb):
                self.forget_output()
                self.assertEqual(self.main("drive", verb, name), Docs.client_exit_code(NOT_LIVE))
                self.assertEqual(self.err_lines(), [self.refusal(name)])


class LinesCase(DriveCase):
    @ON_MACOS
    def test_a_drive_start_prints_the_lines_the_file_gives_in_its_order_and_nothing_else(self) -> None:
        self.assertEqual(self.start(), 0)
        environment = self.reported()["environment"]
        device, scratch = environment[protocol.VARIABLE_DEVICE], environment[protocol.VARIABLE_SCRATCH]
        (lease,) = self.held()
        self.assertEqual(
            self.out.getvalue().splitlines(),
            [
                form.format(device=device, scratch=scratch, lease=lease.device, deadline=lease.deadline)
                for form in Docs.stdout_lines("drive start")
            ],
        )
        self.assertEqual(lease.device, device)
        self.assertEqual(self.err.getvalue(), "")

    @ON_MACOS
    def test_a_drive_start_whose_command_exits_with_another_status_prints_no_line(self) -> None:
        self.assertEqual(self.start(7), 7)
        self.assertEqual(self.out.getvalue(), "")

    def test_a_drive_renew_prints_the_line_the_file_gives_with_the_new_deadline(self) -> None:
        device = self.leased_run()
        self.clock.advance(10)
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        (form,) = Docs.stdout_lines("drive renew")
        self.assertEqual(self.out.getvalue(), form.format(deadline=self.clock.now() + CAP) + "\n")

    def test_a_drive_renew_that_is_refused_prints_no_line_on_stdout(self) -> None:
        self.assertEqual(self.main("drive", "renew", Docs.device_prefix() + "3f9a0c5d7e21"), Docs.client_exit_code(NOT_LIVE))
        self.assertEqual(self.out.getvalue(), "")

    def test_a_drive_end_prints_none_on_stdout_whether_it_ended_the_lease_or_not(self) -> None:
        ended, left = self.leased_run(), self.leased_run()
        self.fail_the_deletion_of(left)
        self.assertEqual(self.main("drive", "end", ended.name), 0)
        self.assertEqual(self.main("drive", "end", left.name), Docs.client_exit_code(LEFT))
        self.assertEqual(self.out.getvalue(), "")

    def test_the_line_of_a_drive_end_whose_lease_stays_comes_after_the_lines_of_its_sweep_with_the_reason_the_file_gives(
        self,
    ) -> None:
        device = self.leased_run()
        self.fail_the_deletion_of(device)
        self.assertEqual(self.main("drive", "end", device.name), Docs.client_exit_code(LEFT))
        *sweeps, last = self.err_lines()
        self.assertEqual(last, self.left(device.name, Docs.not_ended_reasons()[1]))
        self.assertTrue(sweeps and all(line.startswith("sim-lock: sweep: ") for line in sweeps), sweeps)

    def test_the_line_of_a_drive_end_that_no_sweep_took_the_lock_for_has_the_other_reason_with_the_seconds_it_waited(self) -> None:
        device = self.leased_run()
        self.hold_the_sweep_lock()
        self.assertEqual(self.main("drive", "end", device.name), Docs.client_exit_code(LEFT))
        reason = Docs.not_ended_reasons()[0].format(seconds=Docs.drive_wait())
        self.assertEqual(self.err_lines(), [self.left(device.name, reason)])


class SweepStartsCase(DriveCase):
    def test_a_drive_start_starts_one_after_its_first_attempt_has_ended_and_what_the_attempt_printed_is_out(self) -> None:
        self.hold_every_slot()
        self.assertEqual(self.start(), Docs.exit_code("the wait reached"))
        (start,) = self.starter.starts
        self.assertIn(Docs.waiting_lines()[0].split("{reason}")[0], start.err)
        ticket_line = pattern_of(Docs.ticket_line(), id="[0-9a-f]{%d}" % Docs.identifier_digits(), place="1", estimate=".*")
        self.assertRegex(start.err.splitlines()[-1], ticket_line)
        self.assertEqual(self.clock.sleeps[0], Docs.poll_seconds())  # the first sleep came after the start
        self.assertEqual(len(self.starter.starts), 1, "a wait that goes on starts no second sweep")

    @ON_MACOS
    def test_a_drive_start_that_is_admitted_at_once_starts_one_after_its_attempt_and_before_its_command(self) -> None:
        mark = os.path.join(self.dir, "mark")
        before_the_command: List[bool] = []

        class Marking(SpyStarter):
            def start(this, root: Any, environ: Any) -> None:
                before_the_command.append(os.path.exists(mark))
                super().start(root, environ)

        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.sims,), starter=Marking(self.out, self.err))
        self.assertEqual(self.main("drive", "start", "--", *self.python(programs.LEAVE_A_MARK, "ran", mark)), 0)
        self.assertEqual((before_the_command, os.path.exists(mark)), ([False], True))

    def a_simulator_that_is(self, state: str) -> None:
        self.sims.add(Device(protocol.TOOL_SIMCTL, NAME, (UDID,), state))

    def test_a_drive_attach_of_a_simulator_that_is_booted_starts_one_after_its_first_attempt_and_before_its_lines(self) -> None:
        self.a_simulator_that_is(protocol.STATE_BOOTED)
        self.assertEqual(self.main("drive", "attach", UDID), 0)
        (start,) = self.starter.starts
        self.assertEqual(start.out, "")
        self.assertNotEqual(self.out.getvalue(), "")

    @ON_MACOS
    def test_a_drive_attach_of_one_that_is_not_booted_starts_one_too_whether_or_not_the_attempt_takes_a_slot(self) -> None:
        self.a_simulator_that_is(protocol.STATE_SHUTDOWN)
        self.assertEqual(self.main("drive", "attach", UDID), 0)
        (start,) = self.starter.starts
        self.assertEqual(start.out, "")

    def holder_of_the_simulator(self, seconds: int) -> None:
        """A lease of another session on the simulator, which runs `seconds` from now."""
        held = Lease(UDID, "a" * 12, "holder", "/work", ("/usr/bin/true",), self.clock.now() + seconds, protocol.DISPOSITION_SHUTDOWN)
        self.store().write(held)

    def test_a_drive_attach_that_waits_for_a_lease_that_is_live_starts_no_other(self) -> None:
        self.a_simulator_that_is(protocol.STATE_BOOTED)
        self.holder_of_the_simulator(100)

        def the_holder_ends_it_at_the_third_sleep(sleeps: int) -> None:
            if sleeps == 3:
                self.assertEqual(self.main("drive", "end", UDID), 0)

        self.clock.on_sleep = the_holder_ends_it_at_the_third_sleep
        self.assertEqual(self.main("drive", "attach", UDID), 0)
        self.assertEqual(len(self.starter.starts), 1)

    def test_a_drive_attach_starts_another_after_each_later_attempt_that_finds_the_lease_it_waits_for_past_its_deadline(
        self,
    ) -> None:
        self.a_simulator_that_is(protocol.STATE_BOOTED)
        self.holder_of_the_simulator(-5)

        def sweep_at_the_fourth_sleep(sleeps: int) -> None:
            if sleeps == 4:
                self.assertEqual(self.main("sweep"), 0)  # a sweep carries out the end of the lease

        self.clock.on_sleep = sweep_at_the_fourth_sleep
        self.assertEqual(self.main("drive", "attach", UDID), 0)
        self.assertEqual(len(self.starter.starts), 4)  # that of the first attempt, and one for each of the next three

    def test_a_drive_renew_starts_one_after_its_output(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("drive", "renew", device.name), 0)
        (start,) = self.starter.starts
        self.assertEqual(start.out, self.out.getvalue())
        self.assertNotEqual(start.out, "")

    def test_a_drive_renew_or_a_drive_end_that_finds_no_live_lease_starts_one_after_its_line_on_stderr(self) -> None:
        name = Docs.device_prefix() + "3f9a0c5d7e21"
        for verb in ("renew", "end"):
            with self.subTest(verb=verb):
                self.starter.starts.clear()
                self.forget_output()
                self.assertEqual(self.main("drive", verb, name), Docs.client_exit_code(NOT_LIVE))
                (start,) = self.starter.starts
                self.assertEqual(start.err, self.refusal(name) + "\n")

    def test_a_drive_end_runs_a_sweep_of_its_own_and_starts_none_after_it(self) -> None:
        ended, left = self.leased_run(), self.leased_run()
        self.fail_the_deletion_of(left)
        self.assertEqual(self.main("drive", "end", ended.name), 0)
        self.assertEqual(self.sims.deleted(), [ended.name])
        self.assertEqual(self.main("drive", "end", left.name), Docs.client_exit_code(LEFT))
        self.assertEqual(self.starter.starts, [])

    def test_the_sweep_of_a_drive_end_waits_for_the_lock_as_the_sweep_verb_does_and_a_sweep_a_client_starts_does_not(
        self,
    ) -> None:
        device = self.leased_run()
        self.hold_the_sweep_lock()
        self.assertEqual(self.main("drive", "end", device.name), Docs.client_exit_code(LEFT))
        self.assertGreaterEqual(sum(self.clock.sleeps), Docs.sweep_wait())


@ON_MACOS
class OutputOrderCase(DriveProcessCase):
    def test_what_the_command_of_a_drive_start_wrote_comes_before_the_lines(self) -> None:
        done = self.client("drive", "start", "--", "/bin/sh", "-c", 'echo "what the command wrote"', self.dir)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        written, *lines = done.stdout.splitlines()
        self.assertEqual(written, "what the command wrote")
        self.directories.append(lines[1].split(": ", 1)[1])
        self.assertEqual([line.split(": ", 1)[0] for line in lines], [form.split(":")[0] for form in Docs.stdout_lines("drive start")])


if __name__ == "__main__":
    unittest.main()
