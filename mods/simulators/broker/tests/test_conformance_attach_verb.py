"""The conformance cases of `drive attach`: what the attach's section of `PROTOCOL.md` says, and what the rows of the
exit codes, the reasons, the lines and the verbs say of it, against the broker's code.

`test_conformance` holds the readers of the file, and `ATTACH_RULES` and `ATTACH_STDOUT_RULES` of `conformance` the
sentences that these cases drive; `NegativeControlTest` shows that a change to any of them is found. The cases drive
the verb through the dispatcher on a scratch state root, with a fake tool that lists the simulators and boots nothing
and a clock the test moves; a case that boots a simulator runs the real wrapper, and so runs on macOS only. What a
client that is killed during a boot leaves, and that what a boot wrote comes before the lines, need a client of their
own and are driven in `test_attach_process`. The sentences that the leases' and the sweep's sections say of the verb
are driven beside those of the other drive verbs, in `test_conformance_drive`, and what a lease of a shutdown is
released into and taken over from, in `test_conformance_attach`.

- `RefusalCase`: the refusals, their texts and their code, and what a refusal leaves.
- `LookUpCase`: what `DEVICE` is, and the simulator it finds.
- `TicketCase`: the run an attach waits as, its device, its slot and its command.
- `WaitCase`: the wait for a holder with and without a slot, and the records that stand in the way.
- `BoundCase`: how long an attach waits, and the codes and the line it gives up with.
- `BootCase`: the boot of a simulator that is not booted, under a slot and the wrapper.
- `LeaseMadeCase`: how the lease is made, and what it holds.
- `LinesCase`: the lines of an attach, and the verbs that take the lease's name.
- `EndCase`: what an end of the lease and the sweeps after it do to the simulator.
"""

from __future__ import annotations

import contextlib
import dataclasses
import os
import unittest
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Set, Tuple
from unittest import mock

from broker import devices, protocol, wrapper
from broker.devicetools import Failure
from broker.dispatcher import DeviceKit
from broker.leases import Lease, LeaseStore
from broker.policy import Device
from broker.scratch import Scratch
from broker.simctl import Simctl
from broker.stateroot import open_root
from broker.tests import programs
from broker.tests.fake_devices import BOOTED_AT
from broker.tests.support import stop_process
from broker.tests.test_conformance import Docs
from broker.tests.test_conformance_attach import release_record
from broker.tests.test_dispatcher import ON_MACOS
from broker.tests.test_dispatcher_attach import HOLDER, NAME, OTHER, UDID, AttachCase
from broker.tests.test_dispatcher_drive import CAP
from broker.tests.test_leases import WatchedClock

THIRD = "1C7E9A30-5D2B-4F81-B6A4-9E0D3C2F8B17"
MADE = "0D6E8F21-7B4A-4C93-A5E1-3F2B9C8D7A60"
REFUSED = "refused its simulator"  # what the row of the exit codes for an attach that is refused says
GAVE_UP = "gave up waiting"  # and the row for one that gave up
# A run started under the wrapper: its limit in seconds, its command, the slots held and whether each ticket is alive.
Run = Tuple[int, Tuple[str, ...], Tuple[bool, ...], List[bool]]


class VerbCase(AttachCase):
    """The attach's fixtures, and what the file gives for the texts, codes and numbers the cases compare."""

    def sweep_when(self, at: int) -> Callable[[int], None]:
        """A hook for the clock that runs a sweep of another client at the `at`th sleep."""

        def sweep(sleeps: int) -> None:
            if sleeps == at:
                self.assertEqual(self.main("sweep"), 0)

        return sweep

    @contextlib.contextmanager
    def watching_the_wrapper(self) -> Iterator[List[Run]]:
        """The runs that are started under the wrapper while the body runs, noted at the moment each starts."""
        started: List[Run] = []
        real = wrapper.argv

        def noting(limit: int, grace: int, command: Sequence[str], *rest: Any) -> List[str]:
            alive = [seen.alive for seen in open_root(self.root, 12).tickets().scan()]
            started.append((limit, tuple(command), self.slots(), alive))
            return real(limit, grace, command, *rest)

        with mock.patch.object(wrapper, "argv", noting):
            yield started

    def give_up_line(self, waited: int, reason: str) -> str:
        """The line the file gives for a wait that is given up, with the seconds waited and the reason in it."""
        return Docs.waiting_lines()[2].format(waited=waited, reason=reason)

    def waiting_line(self, reason: str) -> str:
        """The line the file gives for the first wait of a ticket that waits for a device and for no slot, with the
        reason in it."""
        return Docs.client_line("a ticket in no place of the order").format(reason=reason)


class RefusalCase(VerbCase):
    """A refusal leases nothing, exits with its code and prints one line: `sim-lock: ` and one of the file's texts."""

    def refused(self, argument: str) -> str:
        """The one line that an attach of `argument` printed, which was refused with the code the file gives."""
        self.forget_output()
        self.assertEqual(self.attach(argument), Docs.client_exit_code(REFUSED))
        self.assert_nothing_was_made()
        (line,) = self.err_lines()
        return line

    @staticmethod
    def said(phrase: str, **names: object) -> str:
        """The line the file gives for the refusal whose "When" cell holds `phrase`, with the names put in."""
        return "sim-lock: " + Docs.attach_refusal(phrase).format(**names)

    def test_a_simulator_that_bears_the_prefix_two_that_bear_the_name_and_none_are_refused_with_the_texts_the_file_gives(
        self,
    ) -> None:
        made = devices.device_name("3f9a0c5d7e21")
        self.add(made, MADE)
        self.add(NAME, OTHER)
        self.add(NAME, THIRD)
        prefixed: Dict[str, object] = {"name": made, "identifier": MADE, "prefix": Docs.device_prefix()}
        # The identifiers of the two that bear the name are given in the order of the listing, which is not their order.
        bear_the_name: Dict[str, object] = {"count": 3, "name": NAME, "identifiers": f"{UDID}, {OTHER}, {THIRD}"}
        cases: List[Tuple[str, str, Dict[str, object]]] = [
            ("bears the prefix", made, prefixed),
            ("bears the prefix", MADE, prefixed),
            ("two simulators bear the name", NAME, bear_the_name),
            ("no simulator has the identifier", "no-such-device", {"argument": "no-such-device"}),
        ]
        for phrase, argument, names in cases:
            with self.subTest(phrase, argument=argument):
                self.assertEqual(self.refused(argument), self.said(phrase, **names))

    def test_a_simulator_is_named_as_the_listing_gives_it_and_the_device_as_it_was_given(self) -> None:
        made = devices.device_name("3f9a0c5d7e21")
        self.add(made, MADE)
        self.assertEqual(
            self.refused(MADE.lower()),
            self.said("bears the prefix", name=made, identifier=MADE, prefix=Docs.device_prefix()),
        )
        given = "No-Such-Device"
        self.assertEqual(self.refused(given), self.said("no simulator has the identifier", argument=given))

    def test_a_listing_that_does_not_come_is_refused_with_what_it_said_in_the_text(self) -> None:
        self.sims.listing_failure = Failure("exit status 72: xcrun failed")
        self.assertEqual(self.refused(UDID), self.said("cannot be listed", reason="exit status 72: xcrun failed"))

    def test_no_tool_that_lists_simulators_is_refused_with_its_text(self) -> None:
        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.emulators,), starter=self.starter)
        self.assertEqual(self.refused(UDID), self.said("no tool lists simulators"))

    def test_the_first_look_is_made_before_the_attach_makes_a_ticket_or_starts_a_sweep(self) -> None:
        seen: List[Tuple[List[str], int]] = []
        self.sims.during_list = lambda: seen.append((self.records(), len(self.starter.starts)))
        self.assertEqual(self.attach(), 0)
        self.assertEqual(seen[0], ([], 0))
        self.assertEqual(self.sims.calls[0], "list")


class LookUpCase(VerbCase):
    def test_a_simulator_is_found_by_its_identifier_in_either_letter_case_or_by_its_name(self) -> None:
        for argument in (UDID, UDID.lower(), NAME):
            with self.subTest(argument=argument):
                self.forget_output()
                self.assertEqual(self.attach(argument), 0)
                self.assertEqual((self.lines()["device"], self.lines()["name"]), (UDID, NAME))
                self.end_it()

    def test_the_identifier_is_taken_before_the_name_so_a_simulator_named_for_the_identifier_of_another_is_not_found(
        self,
    ) -> None:
        self.add(UDID, OTHER)  # a simulator whose name is the identifier of the first
        self.assertEqual(self.attach(UDID), 0)
        self.assertEqual((self.lines()["device"], self.lines()["name"]), (UDID, NAME))
        self.assertEqual([lease.device for lease in self.held()], [UDID])


class TicketCase(VerbCase):
    def new_ticket(self, known: Set[str]) -> Dict[str, Any]:
        """The one ticket that the last attach made, of those not in `known`, which then holds it too."""
        (made,) = [seen for seen in self.tickets() if seen["id"] not in known]
        known.add(made["id"])
        return made

    def test_an_attach_waits_as_the_run_the_file_gives_in_a_ticket_that_names_the_device_by_its_listed_identifier(
        self,
    ) -> None:
        self.assertEqual(self.attach(UDID.lower()), 0)
        (ticket,) = self.tickets()
        self.assertEqual((ticket["class"], ticket["kind"]), Docs.attach_run())
        self.assertEqual(Docs.attach_run(), Docs.verb_run("drive attach"))
        self.assertEqual(ticket["device"], UDID)

    def test_the_ticket_of_a_simulator_that_is_booted_needs_no_slot(self) -> None:
        booted, if_booted, _ = Docs.attach_slot_rule()
        self.sims.set_state(UDID, booted)
        self.assertEqual(self.attach(), 0)
        (ticket,) = self.tickets()
        self.assertEqual(ticket["needs_slot"], if_booted)

    @ON_MACOS
    def test_the_ticket_of_a_simulator_in_any_other_state_needs_a_slot(self) -> None:
        booted, _, otherwise = Docs.attach_slot_rule()
        known: Set[str] = set()
        for state in (protocol.STATE_SHUTDOWN, "Shutting Down", "Booting", "Creating"):
            with self.subTest(state=state):
                self.assertNotEqual(state, booted)
                self.sims.set_state(UDID, state)
                self.assertEqual(self.attach(), 0)
                self.assertEqual(self.new_ticket(known)["needs_slot"], otherwise)
                self.end_it()

    def test_the_command_of_the_ticket_is_the_command_the_file_gives_with_the_identifier_in_it(self) -> None:
        shut_down = Device(protocol.TOOL_SIMCTL, NAME, (UDID,), protocol.STATE_SHUTDOWN)
        self.assertEqual(
            Simctl().boot_command(shut_down), tuple(Docs.attach_boot_command().format(identifier=UDID).split())
        )


class WaitCase(VerbCase):
    def test_a_simulator_that_is_booted_waits_for_its_holder_alone_taking_no_slot_and_no_cpu_sample(self) -> None:
        self.hold_every_slot()
        self.hold_the_device(seconds=100)
        self.clock.on_sleep = lambda sleeps: self.end_it() if sleeps == 2 else None
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(self.clock.sleeps, [10, 10])
        self.assertEqual(([ticket["needs_slot"] for ticket in self.tickets()], self.machine.cpu_calls), ([False], 0))
        self.assertEqual(self.slots(), (True, True, True), "a slot was taken from the processes that held them")

    @ON_MACOS
    def test_a_simulator_that_is_not_booted_waits_for_its_holder_and_then_for_a_slot(self) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        holders = self.hold_every_slot()
        held = self.hold_the_device(seconds=100)
        seen: List[str] = []

        def change(sleeps: int) -> None:
            if sleeps in (1, 4):
                seen.append(self.status_text())
            if sleeps == 2:
                self.end_it()  # the holder lets go, and every slot is still held
            if sleeps == 5:
                stop_process(holders[0])  # and a slot comes free

        self.clock.on_sleep = change
        self.assertEqual(self.attach(session="second"), 0)
        while_held, while_full = seen
        holds = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=held.deadline)
        self.assertIn("waits: " + holds, while_held)
        self.assertIn("waits: " + Docs.reason(1).format(slots=3), while_full)
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release), ("second", False))

    @ON_MACOS
    def test_a_simulator_that_a_sweep_shut_down_while_the_attach_waited_is_waited_for_again_as_one_that_is_not_booted(
        self,
    ) -> None:
        self.hold_the_device(seconds=30)

        def sweeps(sleeps: int) -> None:
            if sleeps == 2:
                self.clock.advance(30)  # the lease has ended
                self.assertEqual(self.main("sweep"), 0)  # a sweep releases it
                self.clock.advance(Docs.release_seconds())  # the record is not live
                self.assertEqual(self.main("sweep"), 0)  # and the next sweep shuts the simulator down

        self.clock.on_sleep = sweeps
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(self.sims.shut_down(), [NAME])
        first, second = sorted(self.tickets(), key=lambda made: made["needs_slot"])
        self.assertEqual((first["needs_slot"], second["needs_slot"]), (False, True))
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.ticket, lease.is_release), ("second", second["id"], False))

    def test_a_lease_that_a_session_makes_before_the_take_over_sends_the_attach_back_to_wait_in_a_ticket_of_its_own(
        self,
    ) -> None:
        lists: List[int] = []
        made: List[Lease] = []
        first_ticket: List[str] = []

        def another_session_attached() -> None:
            lists.append(1)
            if len(lists) == 2:  # the look-up after the clearing, which the take-over follows
                (first,) = self.tickets()
                first_ticket.append(first["id"])
                made.append(self.hold_the_device(seconds=100))

        self.sims.during_list = another_session_attached
        self.clock.on_sleep = lambda sleeps: self.end_it() if sleeps == 2 else None
        self.assertEqual(self.attach(session="second"), 0)
        reason = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=made[0].deadline)
        self.assertEqual(self.err_lines()[0], self.waiting_line(reason))
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release), ("second", False))
        self.assertNotEqual(lease.ticket, first_ticket[0])  # the lease is of the ticket of the second wait

    @ON_MACOS
    def test_a_release_record_that_has_reached_its_deadline_is_in_the_way_until_a_sweep_has_shut_the_simulator_down(
        self,
    ) -> None:
        self.store().write(dataclasses.replace(release_record(self.clock.now() + 100), booted_at=BOOTED_AT))
        self.clock.advance(100)  # its deadline: from here on only a sweep acts on the record
        under_a_lease: List[bool] = []
        self.sims.during_shutdown = lambda device: under_a_lease.append(any(not kept.is_release for kept in self.held()))
        self.clock.on_sleep = self.sweep_when(1)
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(self.err_lines()[0], self.waiting_line(Docs.client_reason("has reached its deadline")))
        self.assertEqual((self.sims.shut_down(), under_a_lease), ([NAME], [False]))
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release), ("second", False))
        self.assertEqual(self.sims.deleted(), [])


class BoundCase(VerbCase):
    def test_a_holder_that_renews_keeps_the_attach_waiting_to_its_first_deadline_plus_the_files_sweep_and_no_longer(
        self,
    ) -> None:
        first = self.hold_the_device(seconds=100)

        def renew(sleeps: int) -> None:
            self.assertIsNotNone(self.store().renew(UDID, CAP))

        self.clock.on_sleep = renew
        started = self.clock.now()
        self.assertEqual(self.attach(session="second"), Docs.client_exit_code(GAVE_UP))
        bound = first.deadline + Docs.attach_bound_seconds()
        self.assertGreaterEqual(self.clock.now(), bound)
        self.assertLess(self.clock.now(), bound + Docs.poll_seconds())
        (kept,) = self.held()
        self.assertEqual((kept.session, kept.deadline > first.deadline), (HOLDER, True))
        self.assertEqual(self.out.getvalue(), "")
        reason = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=kept.deadline)
        self.assertEqual(self.err_lines()[-1], self.give_up_line(self.clock.now() - started, reason))
        self.assertFalse(any(seen.alive for seen in open_root(self.root, 12).tickets().scan()), "the ticket was kept")

    def test_a_lease_that_the_attach_finds_past_its_deadline_is_waited_for_one_sweep_from_the_time_it_found_it(
        self,
    ) -> None:
        self.hold_the_device(seconds=-5)
        found = self.clock.now()
        self.assertEqual(self.attach(session="second"), Docs.client_exit_code(GAVE_UP))
        bound = found + Docs.attach_bound_seconds()
        self.assertGreaterEqual(self.clock.now(), bound)
        self.assertLess(self.clock.now(), bound + Docs.poll_seconds())
        reason = Docs.client_reason("has reached its deadline")
        self.assertEqual(self.err_lines()[-1], self.give_up_line(self.clock.now() - found, reason))
        (kept,) = self.held()
        self.assertEqual((kept.session, self.out.getvalue()), (HOLDER, ""))

    def test_a_simulator_that_a_ticket_is_booting_has_no_deadline_and_is_waited_for_to_the_timeout_the_file_gives(
        self,
    ) -> None:
        self.another_session_is_booting_the_device()
        started = self.clock.now()
        self.assertEqual(self.attach(session="second"), Docs.client_exit_code(GAVE_UP))
        waited = self.clock.now() - started
        self.assertEqual(waited, Docs.attach_timeout_seconds())
        reason = Docs.client_reason("a ticket with a slot is starting").format(session=HOLDER)
        self.assertEqual(self.err_lines()[-1], self.give_up_line(waited, reason))
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))

    def test_a_wait_for_a_slot_that_reaches_the_timeout_with_the_simulator_free_exits_with_the_code_of_the_timeout(
        self,
    ) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.hold_every_slot()
        started = self.clock.now()
        self.assertEqual(self.attach(), Docs.client_exit_code("the wait reached the timeout"))
        self.assertGreaterEqual(self.clock.now() - started, Docs.attach_timeout_seconds())
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))
        self.assertIn("gave up after", self.err_lines()[-1])


@ON_MACOS
class BootCase(VerbCase):
    """A simulator that is not booted is booted by the command of its ticket, under a slot and the wrapper."""

    def setUp(self) -> None:
        super().setUp()
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.mark = os.path.join(self.dir, "ran")
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)

    def boots_by(self, source: str, *arguments: str) -> None:
        self.sims.boot_commands[NAME] = tuple(self.python(source, *arguments))

    def test_the_boot_runs_under_the_slot_and_the_wrapper_for_no_longer_than_the_seconds_the_file_gives(self) -> None:
        with self.watching_the_wrapper() as runs:
            self.assertEqual(self.attach(), 0)
        (ticket,) = self.tickets()
        self.assertEqual(runs, [(Docs.attach_boot_seconds(), tuple(ticket["command"]), (True, False, False), [True])])
        self.assertTrue(os.path.exists(self.mark), "the boot did not run")

    def test_the_lease_is_made_once_the_boot_has_exited_0_with_the_slot_and_the_ticket_still_held(self) -> None:
        noted: List[Tuple[bool, Tuple[bool, ...], List[bool]]] = []
        real = LeaseStore.take_over

        def noting(store: LeaseStore, lease: Lease) -> Optional[Lease]:
            alive = [seen.alive for seen in open_root(self.root, 12).tickets().scan()]
            noted.append((os.path.exists(self.mark), self.slots(), alive))
            return real(store, lease)

        with mock.patch.object(LeaseStore, "take_over", noting):
            self.assertEqual(self.attach(), 0)
        self.assertEqual(noted, [(True, (True, False, False), [True])])
        self.assertEqual(self.slots(), (False, False, False))
        (seen,) = open_root(self.root, 12).tickets().scan()
        self.assertFalse(seen.alive)

    def test_a_boot_that_exits_with_another_status_leaves_no_lease_prints_no_line_and_its_status_is_the_attachs(
        self,
    ) -> None:
        for status in (1, 7, 255):
            with self.subTest(status=status):
                self.boots_by(programs.EXIT_WITH, str(status))
                self.assertEqual(self.attach(), status)
                self.assertEqual((self.held(), self.out.getvalue()), ((), ""))

    def test_a_boot_that_runs_over_its_limit_is_killed_and_the_wrapper_says_so_with_the_line_the_file_gives(self) -> None:
        self.boots_by("import time\ntime.sleep(60)\n")
        with mock.patch.object(protocol, "BOOT_TIMEOUT_SECONDS", 1):
            status, heard = self.attach_and_hear_the_wrapper()
        self.assertEqual(status, Docs.client_exit_code("ran over the run limit"))
        line = Docs.client_line("the boot of a `drive attach` ran over its limit")
        self.assertEqual(heard, line.format(limit=1) + "\n")
        self.assertNotIn("delete", heard)
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))


class LeaseMadeCase(VerbCase):
    def test_the_lease_is_made_by_taking_the_simulator_over_with_the_lock_held_and_replacing_the_record_whole(self) -> None:
        probe = WatchedClock(os.path.join(self.root, *Docs.lease_lock().split("/")))
        records = os.path.join(self.root, "state", protocol.LEASES_DIRECTORY)
        replaced: List[Tuple[str, bool]] = []
        real = os.replace

        def replacing(source: str, target: str) -> None:
            if os.path.dirname(target) == records:
                replaced.append((os.path.basename(target), probe.is_held()))
            real(source, target)

        with mock.patch("broker.files.os.replace", replacing):
            self.assertEqual(self.attach(), 0)
        self.assertEqual(replaced, [(UDID + protocol.LEASE_SUFFIX, True)])

    def test_the_lease_has_the_fields_the_file_gives_it(self) -> None:
        self.assertEqual(self.attach(NAME, session="second"), 0)
        (ticket,) = self.tickets()
        (lease,) = self.held()
        self.assertEqual(
            (lease.device, lease.ticket, lease.session, lease.cwd, list(lease.command), lease.disposition),
            (UDID, ticket["id"], ticket["session"], ticket["cwd"], ticket["command"], Docs.attach_disposition()),
        )
        self.assertEqual(lease.session, "second")

    def test_the_deadline_is_the_cap_from_the_time_the_attach_makes_the_lease_not_from_the_time_it_began(self) -> None:
        self.hold_the_device(seconds=100)
        self.clock.on_sleep = lambda sleeps: self.end_it() if sleeps == 3 else None
        started = self.clock.now()
        self.assertEqual(self.attach(session="second"), 0)
        (lease,) = self.held()
        self.assertGreaterEqual(self.clock.now() - started, 30)
        self.assertEqual(lease.deadline, self.clock.now() + CAP)

    def test_the_cap_is_the_configurations(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)
        self.forget_output()
        self.assertEqual(self.attach(), 0)
        (lease,) = self.held()
        self.assertEqual(lease.deadline, self.clock.now() + 600)

    def test_a_live_release_record_is_replaced_whole_and_the_simulator_needs_no_boot(self) -> None:
        self.attached_and_ended()
        self.clock.advance(Docs.release_seconds() - 1)
        with self.watching_the_wrapper() as runs:
            self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(runs, [])
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release), ("second", False))
        self.assertEqual(os.listdir(os.path.join(self.root, "state", protocol.LEASES_DIRECTORY)), [UDID + protocol.LEASE_SUFFIX])
        self.assertEqual((self.sims.shut_down(), self.clock.sleeps), ([], []))

    def test_a_renewal_moves_the_deadline_of_the_lease_to_the_cap_from_now_as_it_moves_any_leases(self) -> None:
        self.assertEqual(self.attach(), 0)
        self.clock.advance(100)
        self.forget_output()
        self.assertEqual(self.main("drive", "renew", UDID), 0)
        (lease,) = self.held()
        self.assertEqual(lease.deadline, self.clock.now() + CAP)


class LinesCase(VerbCase):
    def test_a_lease_that_is_made_prints_the_lines_the_file_gives_in_its_order_and_nothing_else_and_exits_0(self) -> None:
        self.assertEqual(self.attach(UDID.lower()), 0)
        (lease,) = self.held()
        self.assertEqual(
            self.out.getvalue().splitlines(),
            [
                form.format(device=UDID, name=NAME, lease=lease.device, deadline=lease.deadline)
                for form in Docs.stdout_lines("drive attach")
            ],
        )
        self.assertEqual((lease.device, self.err.getvalue()), (UDID, ""))

    def test_the_lease_line_is_the_name_that_a_renewal_and_an_end_take(self) -> None:
        self.assertEqual(self.attach(NAME), 0)
        lease = self.lines()["lease"]
        self.forget_output()
        self.assertEqual(self.main("drive", "renew", lease), 0)
        self.assertEqual(self.main("drive", "end", lease), 0)
        (release,) = self.held()
        self.assertTrue(release.is_release)

    def test_an_attach_that_is_refused_or_gives_up_prints_no_line(self) -> None:
        self.assertEqual(self.attach("no-such-device"), Docs.client_exit_code(REFUSED))
        self.assertEqual(self.out.getvalue(), "")
        self.hold_the_device(seconds=-5)
        self.assertEqual(self.attach(session="second"), Docs.client_exit_code(GAVE_UP))
        self.assertEqual(self.out.getvalue(), "")


class EndCase(VerbCase):
    def test_the_lease_has_the_disposition_the_file_gives_and_no_sweep_deletes_the_simulator(self) -> None:
        self.assertEqual(self.attach(), 0)
        (lease,) = self.held()
        self.assertEqual(lease.disposition, Docs.attach_disposition())
        for seconds in (0, CAP, 1, Docs.release_seconds(), 1):
            self.clock.advance(seconds)
            self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.deleted(), [])
        self.assertEqual([device.name for device in self.sims.devices], [NAME])
        self.assertEqual([line["action"] for line in self.deletion_log()], ["shutdown"])

    def test_an_end_makes_the_lease_due_and_the_sweep_it_runs_releases_it_leaving_the_simulator_booted_and_listed(
        self,
    ) -> None:
        self.assertEqual(self.attach(), 0)
        due_at_the_first_listing: List[bool] = []
        self.sims.during_list = lambda: due_at_the_first_listing.append(self.held()[0].deadline == self.clock.now())
        self.end_it()
        self.assertEqual(due_at_the_first_listing[:1], [True])
        (release,) = self.held()
        self.assertEqual((release.is_release, release.deadline), (True, self.clock.now() + Docs.release_seconds()))
        self.assertEqual(self.sims.devices, [self.booted])
        self.assertEqual((self.sims.shut_down(), self.sims.deleted()), ([], []))

    def test_an_attach_while_the_record_is_live_takes_it_over_and_a_sweep_then_shuts_nothing_down(self) -> None:
        self.attached_and_ended()
        self.clock.advance(Docs.release_seconds() - 1)
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(self.main("sweep"), 0)
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release, self.sims.shut_down()), ("second", False, []))

    def test_once_the_record_is_not_live_the_next_sweep_shuts_the_simulator_down_clears_the_record_and_deletes_nothing(
        self,
    ) -> None:
        self.attached_and_ended()
        self.clock.advance(Docs.release_seconds() - 1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.shut_down(), len(self.held())), ([], 1))  # a second before its deadline
        self.clock.advance(1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.shut_down(), self.sims.deleted(), self.held()), ([NAME], [], ()))
        self.assertEqual([(kept.name, kept.state) for kept in self.sims.devices], [(NAME, protocol.STATE_SHUTDOWN)])

    def test_a_lease_that_is_not_live_is_released_in_the_same_way_whichever_of_an_end_and_a_sweep_carries_out_its_end(
        self,
    ) -> None:
        self.add("my-other-device", OTHER)
        self.assertEqual(self.attach(UDID), 0)
        self.assertEqual(self.attach(OTHER), 0)
        self.end_it()  # the end of the first
        ended_at = self.clock.now()
        by_an_end = [lease for lease in self.held() if lease.device == UDID]
        self.clock.advance(CAP)  # the second lapses, and a sweep carries out its end
        self.assertEqual(self.main("sweep"), 0)
        swept_at = self.clock.now()
        by_a_sweep = [lease for lease in self.held() if lease.device == OTHER]
        self.assertEqual(len(by_an_end) + len(by_a_sweep), 2)
        release = release_record(0)
        for lease, time in ((by_an_end[0], ended_at), (by_a_sweep[0], swept_at)):
            self.assertEqual(
                dataclasses.replace(lease, device=release.device),
                dataclasses.replace(release, deadline=time + Docs.release_seconds(), booted_at=BOOTED_AT),
            )  # the boot time is the one the listing gave the device, which both of the releases kept

    def test_a_simulator_booted_again_since_the_end_is_left_booted_by_the_sweep_once_the_record_is_not_live(self) -> None:
        self.attached_and_ended()
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.sims.boot_by_hand(UDID)  # a person shuts the simulator down and boots it again
        self.clock.advance(Docs.release_seconds())
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.shut_down(), self.sims.deleted(), self.held()), ([], [], ()))
        self.assertEqual([(kept.name, kept.state) for kept in self.sims.devices], [(NAME, protocol.STATE_BOOTED)])
        self.assertEqual(self.deletion_log(), [])

    def test_a_simulator_that_no_one_attached_is_left_as_it_was_found_by_every_sweep(self) -> None:
        self.add("my-other-device", OTHER, protocol.STATE_SHUTDOWN)
        before = list(self.sims.devices)
        for seconds in (0, 1, CAP, 10 * CAP):
            self.clock.advance(seconds)
            self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.sims.shut_down(), self.sims.deleted()), (before, [], []))
        self.assertEqual(self.deletion_log(), [])


if __name__ == "__main__":
    unittest.main()
