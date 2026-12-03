"""Tests for the attach verb's own work: which device it finds, which ticket it waits as, what it leases and
prints, and when it gives up.

The verb is handed what it needs, as the others are: the tool that lists simulators, the lease store, the clock,
and the two ways of waiting that the dispatcher builds, one for an attach that needs a slot and runs its boot
under it, and one for an attach that needs none. Here the leaf, the waiter, the family and the lease store are
real, on a scratch directory and a clock that moves only when something sleeps, and the run that the dispatcher
makes of a boot under the wrapper is a function in this file that waits for the slot as the real one does and
then calls the verb's hook as the real one does; the real run is in `test_dispatcher_attach`. The tool is a
`FakeTool`, which boots nothing: a test puts a device in the state `Booted` where a boot would have.
"""

from __future__ import annotations

import dataclasses
import io
import os
import subprocess
import unittest
from typing import Callable, List, Optional, Tuple, Union

from broker import devices, protocol
from broker.attach import Attach, Client
from broker.devicetools import Failure
from broker.errors import AttachRefused, StateError
from broker.leaf import Admitted, Cleared, Waiting
from broker.leases import Lease, LeaseStore
from broker.policy import Device, Holding, Measured
from broker.tests.fake_devices import BOOTED_AT, FakeTool
from broker.tests.support import EPOCH, hold_in_another_process, stop_process
from broker.tests.test_leaf import LeafCase
from broker.tickets import Applicant, Ticket, TicketRecord
from broker.waiter import GaveUp, Timing, Waiter

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
NAME = "my-device"
CAP = 3600
BOOT = ("xcrun", "simctl", "bootstatus", UDID, "-b")
CLIENT = Client(pid=4242, cwd="/work/app", session="attacher", project="/work/app/.git")
OTHER_STATES = ("Shutdown", "Booting", "Shutting Down", "Creating", "")

WithSlot = Callable[[Applicant, Callable[[Ticket, int], None]], int]


class AttachCase(LeafCase):
    """An attach on a scratch state directory, with the family, the leaf, the waiter and the leases real."""

    def setUp(self) -> None:
        super().setUp()
        self.sims = FakeTool(protocol.TOOL_SIMCTL)
        self.sims.boot_commands[NAME] = BOOT
        self.leases = LeaseStore(self.state, self.clock)
        self.out = io.StringIO()
        self.err = io.StringIO()
        self.sweeps: List[int] = []  # the time of each sweep that was started
        self.after_a_sweep: Optional[Callable[[], None]] = None  # what a sweep that was started does
        self.attach = Attach(self.sims, self.leases, self.clock, CAP, self.out, self.start_a_sweep)
        self.waiter = Waiter(
            self.leaf(settle=0),
            self.clock,
            self.err,
            after_first_attempt=self.start_a_sweep,
            keep_waiting=self.attach.keep_waiting,
        )
        self.booted: List[Applicant] = []  # the applicant of each boot that ran
        self.tickets_seen: List[TicketRecord] = []  # the record of each ticket an attach was admitted or cleared with

    # What an attach is given -------------------------------------------------------------------------

    def start_a_sweep(self) -> None:
        self.sweeps.append(self.clock.now())
        if self.after_a_sweep is not None:
            self.after_a_sweep()

    def device(self, state: str = protocol.STATE_BOOTED, udid: str = UDID, name: str = NAME) -> Device:
        found = Device(protocol.TOOL_SIMCTL, name, (udid,), state, BOOTED_AT)
        self.sims.add(found)
        return found

    def boots(self, applicant: Applicant) -> None:
        """What a boot does to the world: the device is booted."""
        assert applicant.device is not None
        self.sims.set_state(applicant.device, protocol.STATE_BOOTED)

    def with_slot(self, status: int = 0, effect: Optional[Callable[[Applicant], None]] = None) -> WithSlot:
        """The run of a boot under a slot, as `metered_run` makes it, without the wrapper: it waits for the slot,
        runs `effect` for the command, which exits `status`, records the run's length and calls the hook."""

        def run(applicant: Applicant, after: Callable[[Ticket, int], None]) -> int:
            outcome = self.waiter.wait(applicant)
            if isinstance(outcome, GaveUp):
                return protocol.EXIT_TIMEOUT
            assert isinstance(outcome, Admitted), "an applicant that needs a slot is admitted with one"
            try:
                self.booted.append(applicant)
                self.tickets_seen.append(self.record_of(outcome.ticket))
                (effect or self.boots)(applicant)
                self.waiter.finish(outcome)
                after(outcome.ticket, status)
                return status
            finally:
                os.close(outcome.fd)
                os.close(outcome.ticket.fd)

        return run

    def without_slot(self, applicant: Applicant) -> Union[Admitted, Cleared, GaveUp]:
        """The wait of an attach that needs no slot, noting the ticket it was cleared with."""
        outcome = self.waiter.wait(applicant)
        if isinstance(outcome, Cleared):
            self.tickets_seen.append(self.record_of(outcome.ticket))
        return outcome

    def attaches(
        self, argument: str = UDID, status: int = 0, effect: Optional[Callable[[Applicant], None]] = None
    ) -> int:
        """The exit status of an attach to `argument`, whose boot, if it runs, has the effect and exits `status`."""
        return self.attach.run(argument, CLIENT, self.with_slot(status, effect), self.without_slot)

    # What a test puts in the world --------------------------------------------------------------------

    @staticmethod
    def lease(session: str = "holder", deadline: int = EPOCH + 600) -> Lease:
        return Lease(UDID, "a" * 12, session, "/p", BOOT, deadline, protocol.DISPOSITION_SHUTDOWN)

    @staticmethod
    def release(deadline: int = EPOCH + 1800) -> Lease:
        return Lease(UDID, "", "", "", (), deadline, protocol.DISPOSITION_SHUTDOWN, BOOTED_AT)

    def held(self) -> Tuple[Lease, ...]:
        return self.leases.read().held

    def end_the_lease(self) -> Lease:
        """What the end of a lease does to its record: it is made due and a sweep releases it."""
        due = self.leases.mark_due(UDID)
        assert due is not None
        released = self.leases.release(due, BOOTED_AT)
        assert released is not None
        return released

    def ends_at(self, sleeps_made: int) -> None:
        """Ends the lease the holder has after this many sleeps of the clock."""

        def end(sleeps: int) -> None:
            if sleeps == sleeps_made:
                self.end_the_lease()

        self.clock.on_sleep = end

    def renews_at_every_poll(self, cap: int = CAP) -> None:
        """A holder that renews its lease each time the clock sleeps."""

        def renew(sleeps: int) -> None:
            self.assertIsNotNone(self.leases.renew(UDID, cap))

        self.clock.on_sleep = renew

    def lines(self) -> List[str]:
        return self.out.getvalue().splitlines()

    def no_ticket_is_alive(self) -> bool:
        return not any(seen.alive for seen in self.tickets.scan())

    def hold_every_slot(self) -> List["subprocess.Popen[str]"]:
        return [hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}") for slot in range(3)]


class LookUpTest(AttachCase):
    """The device an attach is given is found among the simulators by its identifier or by its name."""

    def test_a_device_is_found_by_its_identifier_whatever_the_case_the_identifier_is_given_in(self) -> None:
        found = self.device()
        for argument in (UDID, UDID.lower(), UDID.title()):
            with self.subTest(argument=argument):
                self.assertEqual(self.attach.look_up(argument), found)

    def test_a_device_is_found_by_its_name(self) -> None:
        found = self.device()
        self.device(udid=OTHER, name="my-other-device")
        self.assertEqual(self.attach.look_up(NAME), found)

    def test_a_name_that_two_simulators_share_is_refused_asking_for_an_identifier_and_naming_both(self) -> None:
        self.device()
        self.device(udid=OTHER)
        with self.assertRaises(AttachRefused) as refused:
            self.attach.look_up(NAME)
        self.assertEqual(refused.exception.exit_code, protocol.EXIT_ATTACH_REFUSED)
        self.assertEqual(
            str(refused.exception),
            protocol.TEXT_ATTACH_AMBIGUOUS.format(count=2, name=NAME, identifiers=f"{UDID}, {OTHER}"),
        )

    def test_an_identifier_finds_the_one_of_two_simulators_that_share_a_name(self) -> None:
        self.device()
        other = self.device(udid=OTHER)
        self.assertEqual(self.attach.look_up(OTHER), other)

    def test_a_simulator_bearing_the_prefix_is_refused_by_its_name_and_by_its_identifier(self) -> None:
        made = devices.device_name("a" * 12)
        self.device(name=made)
        expected = protocol.TEXT_ATTACH_PREFIXED.format(name=made, identifier=UDID, prefix=protocol.DEVICE_PREFIX)
        for argument in (made, UDID):
            with self.subTest(argument=argument):
                with self.assertRaises(AttachRefused) as refused:
                    self.attach.look_up(argument)
                self.assertEqual(
                    (str(refused.exception), refused.exception.exit_code), (expected, protocol.EXIT_ATTACH_REFUSED)
                )

    def test_a_simulator_whose_name_is_the_prefix_and_anything_after_it_is_refused_too(self) -> None:
        for name in (protocol.DEVICE_PREFIX, protocol.DEVICE_PREFIX + "mine"):
            with self.subTest(name=name):
                self.sims.devices.clear()
                self.device(name=name)
                with self.assertRaises(AttachRefused):
                    self.attach.look_up(UDID)

    def test_a_name_no_simulator_bears_and_an_identifier_none_has_are_refused_naming_what_was_given(self) -> None:
        self.device()
        for argument in ("no-such-device", OTHER, ""):
            with self.subTest(argument=argument):
                with self.assertRaises(AttachRefused) as refused:
                    self.attach.look_up(argument)
                self.assertEqual(str(refused.exception), protocol.TEXT_ATTACH_NONE.format(argument=argument))

    def test_a_listing_that_fails_is_a_refusal_that_gives_the_reason(self) -> None:
        self.sims.listing_failure = Failure("exit status 72: xcrun failed")
        with self.assertRaises(AttachRefused) as refused:
            self.attach.look_up(UDID)
        self.assertEqual(
            str(refused.exception), protocol.TEXT_ATTACH_UNLISTED.format(reason="exit status 72: xcrun failed")
        )

    def test_a_refusal_makes_no_ticket_no_lease_and_prints_nothing_and_waits_for_nothing(self) -> None:
        self.device(name=devices.device_name("a" * 12))

        def never(*_: object) -> int:
            raise AssertionError("an attach that is refused waits for nothing")

        with self.assertRaises(AttachRefused):
            self.attach.run(UDID, CLIENT, never, never)  # type: ignore[arg-type]
        self.assertEqual((self.tickets.scan(), self.held(), self.out.getvalue(), self.err.getvalue()), ([], (), "", ""))
        self.assertEqual(self.sweeps, [])

    def test_the_simulators_are_listed_once_for_one_look_up(self) -> None:
        self.device()
        self.attach.look_up(UDID)
        self.assertEqual(self.sims.calls, ["list"])


class ApplicantTest(AttachCase):
    """The ticket an attach waits as names the device by its identifier and says whether it needs a slot."""

    def test_a_booted_device_needs_no_slot_and_a_device_in_any_other_state_needs_one(self) -> None:
        for state, needs in [(protocol.STATE_BOOTED, False), *[(state, True) for state in OTHER_STATES]]:
            with self.subTest(state=state):
                found = Device(protocol.TOOL_SIMCTL, NAME, (UDID,), state)
                self.assertEqual(self.attach.applicant(found, CLIENT).needs_slot, needs)

    def test_the_applicant_is_an_interactive_run_of_kind_startup_that_names_the_device_by_its_identifier(self) -> None:
        got = self.attach.applicant(self.device(), CLIENT)
        self.assertEqual((got.klass, got.kind, got.device), (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP, UDID))

    def test_the_applicant_is_the_clients_in_process_session_directory_and_project(self) -> None:
        got = self.attach.applicant(self.device(), CLIENT)
        self.assertEqual(
            (got.pid, got.session, got.cwd, got.project), (CLIENT.pid, CLIENT.session, CLIENT.cwd, CLIENT.project)
        )

    def test_the_command_of_the_applicant_is_the_tools_command_to_boot_the_device(self) -> None:
        self.assertEqual(self.attach.applicant(self.device(), CLIENT).command, BOOT)

    def test_a_tool_that_refuses_to_give_the_command_to_boot_the_device_refuses_the_attach(self) -> None:
        found = self.device()
        self.sims.boot_failures[NAME] = Failure("refused: nothing boots this")
        with self.assertRaises(AttachRefused) as refused:
            self.attach.applicant(found, CLIENT)
        self.assertEqual(str(refused.exception), "refused: nothing boots this")


class BootedDeviceTest(AttachCase):
    """A device that is booted, and has no holder, is leased at once with no slot and no CPU sample."""

    def test_it_exits_0_and_prints_the_device_its_name_the_lease_and_the_deadline_in_this_order(self) -> None:
        self.device()
        self.assertEqual(self.attaches(), 0)
        self.assertEqual(
            self.lines(),
            [
                protocol.LINE_DRIVE_DEVICE.format(device=UDID),
                protocol.LINE_DRIVE_NAME.format(name=NAME),
                protocol.LINE_DRIVE_LEASE.format(lease=UDID),
                protocol.LINE_DRIVE_DEADLINE.format(deadline=EPOCH + CAP),
            ],
        )
        self.assertEqual(self.err.getvalue(), "")

    def test_the_lease_is_the_ones_of_a_shutdown_keyed_by_the_identifier_with_the_tickets_session_and_directory(
        self,
    ) -> None:
        self.device()
        self.attaches()
        (made,) = self.held()
        (ticket,) = self.tickets_seen
        self.assertEqual(
            made,
            Lease(UDID, ticket.id, "attacher", "/work/app", BOOT, EPOCH + CAP, protocol.DISPOSITION_SHUTDOWN),
        )

    def test_the_deadline_is_the_cap_from_the_time_the_lease_is_made(self) -> None:
        self.device()
        self.clock.advance(25)
        self.attaches()
        (made,) = self.held()
        self.assertEqual(made.deadline, EPOCH + 25 + CAP)

    def test_it_takes_no_slot_no_cpu_sample_and_writes_no_grant_history_or_decision(self) -> None:
        self.device()
        self.attaches()
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertEqual((self.history.read().grants, self.decisions.read()), ((), None))
        self.assertEqual(self.booted, [])

    def test_it_is_cleared_with_every_slot_held_and_the_cpu_busy(self) -> None:
        self.hold_every_slot()
        self.machine.cpu = (Measured(0),)
        self.device()
        self.assertEqual(self.attaches(), 0)
        self.assertEqual(len(self.held()), 1)

    def test_its_ticket_names_the_device_and_says_it_needs_no_slot_and_is_let_go_once_the_lease_is_made(self) -> None:
        self.device()
        self.attaches()
        (ticket,) = self.tickets_seen
        self.assertEqual(
            (ticket.device, ticket.needs_slot, ticket.klass, ticket.kind, ticket.slot, ticket.granted),
            (UDID, False, protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP, None, None),
        )
        self.assertTrue(self.no_ticket_is_alive())

    def test_a_sweep_is_started_once_after_its_first_attempt(self) -> None:
        self.device()
        self.attaches()
        self.assertEqual(self.sweeps, [EPOCH])

    def test_the_device_is_listed_once_to_find_it_and_once_more_after_the_clearing_to_see_it_is_booted(self) -> None:
        self.device()
        self.attaches()
        self.assertEqual(self.sims.calls, ["list", f"boot-command {NAME}", "list"])

    def test_an_attach_by_name_leases_the_device_by_its_identifier(self) -> None:
        self.device()
        self.attaches(NAME)
        self.assertEqual([lease.device for lease in self.held()], [UDID])

    def test_a_live_release_record_is_taken_over_whole_and_the_device_needs_no_boot(self) -> None:
        self.device()
        self.leases.write(self.release(EPOCH + 1))
        self.assertEqual(self.attaches(), 0)
        (made,) = self.held()
        self.assertEqual((made.session, made.is_release, made.deadline), ("attacher", False, EPOCH + CAP))
        self.assertEqual(self.booted, [])

    def test_a_device_nobody_attached_has_no_record_until_the_lease_is_made(self) -> None:
        self.device()
        self.assertEqual(self.held(), ())
        self.attaches()
        self.assertEqual(len(self.held()), 1)


class ShutDownDeviceTest(AttachCase):
    """A device that is not booted is booted under a slot, as the command of an interactive startup."""

    def test_it_boots_under_a_slot_and_leases_once_the_boot_exits_0_printing_the_same_lines(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.assertEqual(self.attaches(), 0)
        (booted,) = self.booted
        self.assertEqual((booted.command, booted.device, booted.needs_slot), (BOOT, UDID, True))
        (made,) = self.held()
        self.assertEqual(
            self.lines(),
            [
                protocol.LINE_DRIVE_DEVICE.format(device=UDID),
                protocol.LINE_DRIVE_NAME.format(name=NAME),
                protocol.LINE_DRIVE_LEASE.format(lease=UDID),
                protocol.LINE_DRIVE_DEADLINE.format(deadline=made.deadline),
            ],
        )

    def test_the_deadline_is_the_cap_from_the_time_the_boot_has_ended(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        taken = self.machine.sample_seconds  # the admission's sample takes this long

        def takes_25_seconds(applicant: Applicant) -> None:
            self.boots(applicant)
            self.clock.advance(25)

        self.attaches(effect=takes_25_seconds)
        (made,) = self.held()
        self.assertEqual(made.deadline, EPOCH + taken + 25 + CAP)

    def test_every_state_but_booted_takes_a_slot(self) -> None:
        for state in OTHER_STATES:
            with self.subTest(state=state):
                self.sims.devices.clear()
                self.booted.clear()
                self.device(state)
                for lease in self.held():
                    self.leases.clear(lease)
                self.assertEqual(self.attaches(), 0)
                self.assertEqual(len(self.booted), 1)

    def test_its_ticket_has_the_slot_while_the_boot_runs_and_holds_the_device_for_its_session(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.attaches()
        (ticket,) = self.tickets_seen
        self.assertEqual((ticket.device, ticket.needs_slot, ticket.slot), (UDID, True, 0))
        self.assertIsNotNone(ticket.granted)

    def test_the_slot_is_free_and_the_ticket_dead_once_it_has_leased(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.attaches()
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])
        self.assertTrue(self.no_ticket_is_alive())

    def test_it_waits_for_a_slot_when_every_slot_is_held_and_boots_when_one_is_free(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        holders = self.hold_every_slot()

        def free_one(sleeps: int) -> None:
            if sleeps == 3:
                stop_process(holders[0])

        self.clock.on_sleep = free_one
        self.assertEqual(self.attaches(), 0)
        self.assertGreaterEqual(len(self.clock.sleeps), 3)
        self.assertIn("waiting for a simulator run slot", self.err.getvalue())
        self.assertEqual(len(self.booted), 1)

    def test_it_exits_75_when_no_slot_is_free_before_the_wait_times_out(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.hold_every_slot()
        self.waiter.timing = Timing(timeout_seconds=100)
        self.assertEqual(self.attaches(), protocol.EXIT_TIMEOUT)
        self.assertEqual((self.booted, self.held(), self.out.getvalue()), ([], (), ""))
        self.assertIn("gave up after", self.err.getvalue())

    def test_a_boot_that_exits_with_a_status_makes_no_lease_prints_nothing_and_exits_with_that_status(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.assertEqual(self.attaches(status=7), 7)
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))
        self.assertTrue(self.no_ticket_is_alive())

    def test_a_boot_that_exits_75_is_a_boot_that_ran_and_not_a_wait_that_gave_up(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.leases.write(self.lease(deadline=EPOCH + 30))  # a holder, which the attach waits for first
        self.ends_at(2)
        self.assertEqual(self.attaches(status=protocol.EXIT_TIMEOUT), protocol.EXIT_TIMEOUT)
        self.assertEqual((len(self.booted), self.held()[0].session), (1, ""))

    def test_a_boot_that_finds_the_device_booted_already_is_a_boot_and_the_device_is_leased(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.attaches(effect=lambda applicant: None)  # a command that changes nothing, as one that finds it booted
        self.assertEqual(len(self.held()), 1)


class HolderTest(AttachCase):
    """An attach waits for the device's holder, and takes the device over once it is let go."""

    def test_it_waits_while_a_lease_holds_the_device_and_says_whose_session_and_until_when(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 100))
        self.ends_at(3)
        self.assertEqual(self.attaches(), 0)
        self.assertIn(f"sim-lock: waiting: the device is held by session holder until {EPOCH + 100}", self.err.getvalue())
        self.assertIn("no place in the queue while the device is held", self.err.getvalue())
        (made,) = self.held()
        self.assertEqual((made.session, made.is_release), ("attacher", False))

    def test_it_takes_no_slot_and_no_sample_while_it_waits_or_after(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 100))
        self.ends_at(3)
        self.attaches()
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])
        self.assertEqual((self.machine.cpu_calls, self.booted), (0, []))

    def test_it_is_granted_once_the_holders_deadline_has_passed_and_a_sweep_has_released_the_lease(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 30))

        def released() -> None:
            for lease in self.held():
                if not lease.is_live(self.clock.now()) and not lease.is_release:
                    self.assertIsNotNone(self.leases.release(lease, BOOTED_AT))

        self.after_a_sweep = released  # a sweep that a client starts runs, and releases what has ended
        self.assertEqual(self.attaches(), 0)
        self.assertGreaterEqual(self.clock.now(), EPOCH + 30)
        (made,) = self.held()
        self.assertEqual(made.session, "attacher")

    def test_it_starts_a_sweep_at_each_attempt_that_finds_the_holders_lease_past_its_deadline(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 25))
        self.attaches()  # nothing releases it: the attach gives up
        self.assertEqual(self.sweeps[0], EPOCH)  # the first attempt's
        self.assertEqual(self.sweeps[1:3], [EPOCH + 30, EPOCH + 40])  # and each poll from the deadline on
        self.assertTrue(all(at >= EPOCH + 30 for at in self.sweeps[1:]))

    def test_it_starts_no_sweep_of_its_own_while_the_holder_is_live(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 100))
        self.ends_at(3)
        self.attaches()
        self.assertEqual(self.sweeps, [EPOCH])

    def test_it_starts_no_second_sweep_at_its_first_attempt_when_the_lease_has_ended_already(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH - 5))

        def released() -> None:
            self.assertIsNotNone(self.leases.release(self.held()[0], BOOTED_AT))

        self.after_a_sweep = released
        self.assertEqual(self.attaches(), 0)
        self.assertEqual(self.sweeps, [EPOCH])

    def test_a_holder_that_renews_keeps_the_attach_waiting_only_until_its_first_deadline_plus_one_sweep(self) -> None:
        self.device()
        first = EPOCH + 600
        self.leases.write(self.lease(deadline=first))
        self.renews_at_every_poll()
        self.assertEqual(self.attaches(), protocol.EXIT_ATTACH_HELD)
        gave_up_at = self.clock.now()
        self.assertGreaterEqual(gave_up_at, first + protocol.SWEEP_WAIT_SECONDS)
        self.assertLess(gave_up_at, first + protocol.SWEEP_WAIT_SECONDS + protocol.POLL_SECONDS)
        self.assertEqual(self.out.getvalue(), "")
        (kept,) = self.held()
        self.assertEqual((kept.session, kept.deadline), ("holder", gave_up_at + CAP))

    def test_the_line_that_ends_the_wait_names_the_holders_session_and_its_deadline_as_it_stands(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 600))
        self.renews_at_every_poll()
        self.attaches()
        (kept,) = self.held()
        self.assertEqual(
            self.err.getvalue().splitlines()[-1],
            protocol.LINE_GAVE_UP.format(
                waited=self.clock.now() - EPOCH,
                reason=protocol.REASON_DEVICE_HELD.format(session="holder", deadline=kept.deadline),
            ),
        )

    def test_the_bound_is_made_of_the_first_deadline_the_attach_sees_and_a_later_one_moves_it_no_further(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 600))
        self.renews_at_every_poll(CAP * 10)
        self.attaches()
        self.assertLess(self.clock.now(), EPOCH + 600 + protocol.SWEEP_WAIT_SECONDS + protocol.POLL_SECONDS)

    def test_a_holder_whose_lease_ended_a_long_time_ago_is_waited_for_one_sweep_from_now(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH - 5000))
        self.assertEqual(self.attaches(), protocol.EXIT_ATTACH_HELD)  # no sweep releases it
        self.assertGreaterEqual(self.clock.now(), EPOCH + protocol.SWEEP_WAIT_SECONDS)
        self.assertLess(self.clock.now(), EPOCH + protocol.SWEEP_WAIT_SECONDS + protocol.POLL_SECONDS)

    def test_a_release_record_past_its_deadline_is_waited_for_one_sweep_from_now_and_then_the_attach_exits_92(
        self,
    ) -> None:
        self.device()
        self.leases.write(self.release(EPOCH - 5000))
        self.assertEqual(self.attaches(), protocol.EXIT_ATTACH_HELD)
        self.assertGreaterEqual(self.clock.now(), EPOCH + protocol.SWEEP_WAIT_SECONDS)
        self.assertLess(self.clock.now(), EPOCH + protocol.SWEEP_WAIT_SECONDS + protocol.POLL_SECONDS)

    def test_a_holder_that_is_booting_the_device_has_no_deadline_and_is_waited_for_to_the_waits_own_timeout(
        self,
    ) -> None:
        found = self.device(protocol.STATE_SHUTDOWN)
        other = self.leaf()
        booter = dataclasses.replace(self.attach.applicant(found, CLIENT), session="booting")
        self.assertIsInstance(self.attempt(other, self.enter(other, booter)), Admitted)
        self.waiter.timing = Timing(timeout_seconds=300)
        self.assertEqual(self.attaches(), protocol.EXIT_ATTACH_HELD)
        self.assertGreaterEqual(self.clock.now(), EPOCH + 300)
        self.assertIn("held by session booting, which is booting it", self.err.getvalue().splitlines()[-1])

    def test_a_wait_for_a_slot_with_no_holder_ends_with_the_timeouts_code_and_not_the_holders(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.hold_every_slot()
        self.waiter.timing = Timing(timeout_seconds=100)
        self.assertEqual(self.attaches(), protocol.EXIT_TIMEOUT)

    def test_a_wait_for_a_holder_that_ends_at_the_waits_own_timeout_first_exits_92_too(self) -> None:
        self.device()
        self.leases.write(self.lease(deadline=EPOCH + 5000))
        self.waiter.timing = Timing(timeout_seconds=100)
        self.assertEqual(self.attaches(), protocol.EXIT_ATTACH_HELD)
        self.assertLess(self.clock.now(), EPOCH + 5000)


class CompetitionTest(AttachCase):
    """What an attach does when the world changes between its listing, its clearing and its lease."""

    def shut_down_after_the_first_listing(self, found: Device) -> None:
        lists: List[int] = []

        def hook() -> None:
            lists.append(1)
            if len(lists) == 1:
                self.sims.set_state(found.udid, protocol.STATE_SHUTDOWN)

        self.sims.during_list = hook

    def test_a_device_found_shut_down_once_the_attach_is_cleared_is_booted_under_a_slot_and_then_leased(self) -> None:
        self.shut_down_after_the_first_listing(self.device())
        self.assertEqual(self.attaches(), 0)
        self.assertEqual(len(self.booted), 1)  # told it was booted, it found it shut down, and booted it
        (first, second) = self.tickets_seen
        self.assertEqual((first.needs_slot, second.needs_slot), (False, True))
        self.assertEqual(len(self.held()), 1)
        self.assertEqual(self.sims.devices[0].state, protocol.STATE_BOOTED)

    def test_the_first_ticket_is_let_go_when_the_attach_asks_again_with_a_slot(self) -> None:
        self.shut_down_after_the_first_listing(self.device())
        self.attaches()
        self.assertTrue(self.no_ticket_is_alive())

    def test_a_lease_made_between_the_clearing_and_the_take_over_is_waited_for_and_the_attach_asks_again(self) -> None:
        self.device()
        lists: List[int] = []

        def another_session_attached() -> None:
            lists.append(1)
            if len(lists) == 2:  # the look-up after the clearing
                self.leases.write(self.lease(deadline=EPOCH + 60))

        self.sims.during_list = another_session_attached
        self.ends_at(3)
        self.assertEqual(self.attaches(), 0)
        (made,) = self.held()
        self.assertEqual(made.session, "attacher")
        self.assertEqual(len(self.tickets_seen), 2)
        self.assertTrue(self.no_ticket_is_alive())

    def test_a_record_that_cannot_be_read_ends_the_attach_with_the_error_and_leases_nothing(self) -> None:
        self.device()
        os.makedirs(self.leases.directory)
        with open(os.path.join(self.leases.directory, UDID + protocol.LEASE_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write("not json")
        with self.assertRaises(StateError):
            self.attaches()
        self.assertTrue(self.no_ticket_is_alive())

    def test_a_release_record_whose_deadline_has_come_is_left_to_the_sweep_and_the_device_is_never_shut_down_under_the_lease(
        self,
    ) -> None:
        """The attach finds a booted device and a release record that is not live: the sweep shuts the device
        down and clears the record, and the attach boots it again and leases it."""
        found = self.device()
        self.leases.write(self.release(EPOCH + 30))
        self.clock.advance(30)  # the deadline itself: the record is not live
        order: List[str] = []

        def sweep() -> None:
            for record in [lease for lease in self.held() if lease.is_release and not lease.is_live(self.clock.now())]:
                order.append("shutdown")
                self.sims.set_state(found.udid, protocol.STATE_SHUTDOWN)
                order.append("clear")
                self.assertTrue(self.leases.clear(record))

        def boots_and_says_so(applicant: Applicant) -> None:
            order.append("boot")
            self.boots(applicant)

        self.after_a_sweep = sweep  # the sweep that the attach's first attempt starts
        self.assertEqual(self.attaches(effect=boots_and_says_so), 0)
        self.assertEqual(order, ["shutdown", "clear", "boot"])
        (made,) = self.held()
        self.assertEqual((made.session, made.is_release), ("attacher", False))
        self.assertEqual(self.sims.devices[0].state, protocol.STATE_BOOTED)

    def test_a_release_record_one_second_before_its_deadline_is_taken_over_and_the_device_is_never_shut_down(self) -> None:
        self.device()
        self.leases.write(self.release(EPOCH + 1))
        self.assertEqual(self.attaches(), 0)
        self.assertEqual(self.sims.shut_down(), [])
        self.assertEqual(self.booted, [])


class KeepWaitingTest(AttachCase):
    """The hook that ends the wait for a holder, asked after each attempt that failed."""

    def test_the_wait_goes_on_when_nothing_holds_the_device(self) -> None:
        self.assertTrue(self.attach.keep_waiting(Waiting("every broker slot is held", 1, None)))

    def test_the_wait_goes_on_before_the_bound_and_ends_at_it(self) -> None:
        held = Waiting("held", None, None, False, Holding("holder", EPOCH + 100))
        self.assertTrue(self.attach.keep_waiting(held))
        self.clock.advance(100 + protocol.SWEEP_WAIT_SECONDS - 1)
        self.assertTrue(self.attach.keep_waiting(held))
        self.clock.advance(1)
        self.assertFalse(self.attach.keep_waiting(held))

    def test_a_sweep_is_started_from_the_second_attempt_and_only_while_the_lease_has_ended(self) -> None:
        live = Waiting("held", None, None, False, Holding("holder", EPOCH + 100))
        ended = Waiting("ended", None, None, False, Holding("holder", EPOCH - 1, ended=True))
        for waiting in (ended, ended, live, ended):
            self.attach.keep_waiting(waiting)
        self.assertEqual(self.sweeps, [EPOCH, EPOCH])  # not the first attempt's: the waiter started that one

    def test_a_holder_with_no_deadline_sets_no_bound_and_the_first_deadline_seen_sets_it(self) -> None:
        booting = Waiting("booting", None, None, False, Holding("booting"))
        self.assertTrue(self.attach.keep_waiting(booting))
        self.clock.advance(100000)
        self.assertTrue(self.attach.keep_waiting(booting))
        leased = Waiting("held", None, None, False, Holding("holder", EPOCH + 100000 + 10))
        self.assertTrue(self.attach.keep_waiting(leased))
        self.clock.advance(10 + protocol.SWEEP_WAIT_SECONDS)
        self.assertFalse(self.attach.keep_waiting(leased))


if __name__ == "__main__":
    unittest.main()
