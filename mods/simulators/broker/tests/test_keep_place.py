"""Tests for the place a call that gives up keeps in the queue, and for the ticket of its rerun, which takes it.

The leaf keeps a place for a ticket whose call gave up, and gives the arrival of a place to the ticket it makes. The
waiter keeps the place of a ticket when its wait ends in giving up and in no other way. The order reads the arrival the
ticket took, so a run that is run again keeps its age, which is never more than the timeout. The places only advise: a
file of them that cannot be used is said by the waiter and stops no call. What a client of the dispatcher sees of all
this is shown last, on a scratch root and a fake clock: a test run that its caller runs again 15 seconds after each wait
limit of 180 seconds, so every 195 seconds, among a stream of drives that never lets it go first.

- `KeepingTest` and `TakingTest`: the leaf, on a real family and state directory.
- `GivingUpTest`: the waiter, on the leaf, with the other runs holding every slot.
- `AgingTest`: the order and its aging, as `test_queue` shows them, for a ticket that took a place.
- `StreamTest`: the dispatcher's `run` with `--wait-limit 180`, run again every 195 seconds.
"""

from __future__ import annotations

import contextlib
import dataclasses
import errno
import io
import os
import unittest
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple
from unittest import mock

from broker import protocol, runner
from broker.decisions import DecisionStore
from broker.errors import StateError
from broker.history import HistoryStore
from broker.leaf import Admitted, Cleared, TakeTimeLeaf, Waiting
from broker.places import Place, PlaceStore
from broker.stateroot import open_root
from broker.tests.support import EPOCH, FakeClock, FakeMachine, SpyFamily, gate_is_held, scratch_dir
from broker.tests.test_dispatcher_drive import ConfiguredCase
from broker.tests.test_dispatcher_wait_limit import WrapperSpy
from broker.tests.test_queue import QueueCase
from broker.tests.test_waiter import ALL_HELD, WaiterCase
from broker.tickets import Applicant, Ticket, TicketRecord, TicketStore
from broker.waiter import GaveUp, Timing, Waiter

APPLICANT = Applicant(
    pid=4242,
    cwd="/tmp/work",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/tmp/repo/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)
THE_PLACE = Place("session-1", "/tmp/repo/.git", "batch", "test", EPOCH, EPOCH + 300)  # kept 180 seconds on, for 120


def close_quietly(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        pass  # the test closed it already


class StreamWithNoReader(io.StringIO):
    """A stderr that nobody reads: every line written to it fails, as a write to a closed pipe does."""

    def write(self, text: str) -> int:
        raise BrokenPipeError(errno.EPIPE, os.strerror(errno.EPIPE))


class PlacedLeafCase(unittest.TestCase):
    """A leaf that keeps places, on a real family and state directory, with a fake clock and machine."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.lock = os.path.join(self.dir, "lock")
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.tickets = TicketStore(self.state)
        self.places: Optional[PlaceStore] = PlaceStore(self.state)
        self.family: Optional[SpyFamily] = None

    def leaf(self) -> TakeTimeLeaf:
        self.family = SpyFamily(self.lock, slots=3, window=3)
        return TakeTimeLeaf(
            self.family,
            90,
            50,
            self.machine,
            self.clock,
            DecisionStore(self.state),
            self.tickets,
            HistoryStore(self.state),
            None,
            self.places,
        )

    def enter(self, leaf: TakeTimeLeaf, applicant: Applicant = APPLICANT) -> Ticket:
        ticket = leaf.enter(applicant)
        self.addCleanup(close_quietly, ticket.fd)
        return ticket

    def give_up(self, leaf: TakeTimeLeaf, ticket: Ticket, after: int) -> None:
        """The call of `ticket` gives up `after` seconds on: its place is kept, and its ticket is let go."""
        self.clock.advance(after)
        leaf.keep_place(ticket)
        close_quietly(ticket.fd)

    def kept(self) -> Tuple[Place, ...]:
        """The places the file holds, read as another client would."""
        return PlaceStore(self.state).read()

    def record_of(self, ticket: Ticket) -> TicketRecord:
        (seen,) = [found for found in self.tickets.scan() if found.id == ticket.record.id]
        assert isinstance(seen.record, TicketRecord)
        return seen.record


class KeepingTest(PlacedLeafCase):
    def test_a_ticket_that_gave_up_leaves_its_session_project_class_kind_and_arrival_and_the_second_its_place_runs_to(
        self,
    ) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        self.clock.advance(180)
        leaf.keep_place(ticket)
        self.assertEqual(self.kept(), (THE_PLACE,))

    def test_a_place_runs_to_120_seconds_after_the_second_it_is_kept_which_is_read_once_the_gate_is_held(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        real_gate = leaf.family.gate

        @contextlib.contextmanager
        def gate_after_a_wait() -> Iterator[None]:
            self.clock.advance(7)  # the call waits 7 seconds for the gate
            with real_gate():
                yield

        with mock.patch.object(leaf.family, "gate", gate_after_a_wait):
            leaf.keep_place(ticket)
        self.assertEqual(self.kept(), (dataclasses.replace(THE_PLACE, until=EPOCH + 7 + 120),))

    def test_a_ticket_that_took_a_place_and_gave_up_keeps_the_arrival_it_took_and_a_new_second_to_run_to(self) -> None:
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        self.give_up(leaf, self.enter(leaf), after=180)  # at 375 seconds, a rerun that began at 195
        self.assertEqual(self.kept(), (dataclasses.replace(THE_PLACE, until=EPOCH + 375 + 120),))

    def test_calls_that_are_run_again_each_time_they_give_up_keep_the_arrival_of_the_first_ticket(self) -> None:
        leaf = self.leaf()
        for _ in range(5):
            self.give_up(leaf, self.enter(leaf), after=180)
            self.clock.advance(15)
        (place,) = self.kept()
        self.assertEqual((place.arrived, place.until), (EPOCH, EPOCH + 4 * 195 + 180 + 120))

    def test_tickets_that_gave_up_each_keep_a_place_in_the_order_they_gave_up(self) -> None:
        leaf = self.leaf()
        first = self.enter(leaf, dataclasses.replace(APPLICANT, session="one"))
        self.clock.advance(10)
        second = self.enter(leaf, dataclasses.replace(APPLICANT, session="two"))
        self.clock.advance(100)
        leaf.keep_place(second)
        leaf.keep_place(first)
        self.assertEqual([(place.session, place.arrived) for place in self.kept()], [("two", EPOCH + 10), ("one", EPOCH)])

    def test_places_that_are_not_live_are_left_out_when_one_is_kept(self) -> None:
        leaf = self.leaf()
        old = self.enter(leaf, dataclasses.replace(APPLICANT, session="old"))
        leaf.keep_place(old)  # runs to 120 seconds on
        self.clock.advance(120)
        young = self.enter(leaf, dataclasses.replace(APPLICANT, session="young"))
        leaf.keep_place(young)
        self.assertEqual([place.session for place in self.kept()], ["young"])

    def test_the_ticket_is_alive_and_unchanged_when_its_place_has_been_kept(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        self.clock.advance(180)
        leaf.keep_place(ticket)
        (seen,) = self.tickets.scan()
        self.assertEqual((seen.alive, seen.record), (True, ticket.record))

    def test_nothing_is_kept_by_a_ticket_that_has_not_given_up(self) -> None:
        leaf = self.leaf()
        self.enter(leaf)
        self.assertFalse(os.path.exists(PlaceStore(self.state).path))

    def test_a_place_that_cannot_be_kept_where_the_file_is_unusable_is_a_state_error_naming_the_file(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        os.makedirs(PlaceStore(self.state).path)  # a directory where the file goes
        with self.assertRaises(StateError) as caught:
            leaf.keep_place(ticket)
        self.assertIn(PlaceStore(self.state).path, str(caught.exception))


class TakingTest(PlacedLeafCase):
    def test_the_ticket_of_a_rerun_takes_the_arrival_of_the_place_and_is_polled_when_it_is_made(self) -> None:
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        second = self.enter(leaf)
        self.assertEqual((second.record.arrived, second.record.polled), (EPOCH, EPOCH + 195))
        written = self.record_of(second)
        self.assertEqual((written.arrived, written.polled), (EPOCH, EPOCH + 195))

    def test_the_place_is_taken_with_the_ticket_so_it_is_the_place_of_one_ticket(self) -> None:
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        second = self.enter(leaf)
        third = self.enter(leaf)
        self.assertEqual((second.record.arrived, third.record.arrived), (EPOCH, EPOCH + 195))
        self.assertEqual(self.kept(), ())

    def test_a_place_that_differs_in_the_session_the_project_the_class_or_the_kind_is_not_taken(self) -> None:
        leaf = self.leaf()
        for what, changes in (
            ("the session", {"session": "session-2"}),
            ("the project", {"project": "/tmp/other/.git"}),
            ("the class", {"klass": protocol.CLASS_INTERACTIVE}),
            ("the kind", {"kind": protocol.KIND_STARTUP}),
        ):
            with self.subTest(differs_in=what):
                self.give_up(leaf, self.enter(leaf), after=180)
                self.clock.advance(15)
                before = self.kept()
                other = self.enter(leaf, dataclasses.replace(APPLICANT, **changes))
                self.assertEqual(other.record.arrived, self.clock.now())
                self.assertEqual(self.kept(), before, "the place stays for the ticket it is the place of")
                taker = self.enter(leaf)  # the same session, project, class and kind
                self.assertLess(taker.record.arrived, self.clock.now())

    def test_a_place_runs_to_120_seconds_after_the_call_gave_up_and_is_not_live_at_the_end_of_them(self) -> None:
        leaf = self.leaf()
        for delay, taken in ((1, True), (119, True), (120, False), (121, False)):
            with self.subTest(delay=delay):
                session = f"session-{delay}"
                first = self.enter(leaf, dataclasses.replace(APPLICANT, session=session))
                leaf.keep_place(first)
                self.clock.advance(delay)
                second = self.enter(leaf, dataclasses.replace(APPLICANT, session=session))
                self.assertEqual(second.record.arrived, first.record.arrived if taken else self.clock.now())

    def test_of_several_places_that_have_the_four_the_earliest_arrival_goes_to_the_first_ticket(self) -> None:
        leaf = self.leaf()
        first = self.enter(leaf)
        self.clock.advance(10)
        second = self.enter(leaf)
        self.clock.advance(10)
        third = self.enter(leaf)
        self.clock.advance(100)
        for ticket in (second, third, first):  # kept in an order that is not the order of their arrivals
            leaf.keep_place(ticket)
        self.clock.advance(10)
        arrivals = [self.enter(leaf).record.arrived for _ in range(4)]
        self.assertEqual(arrivals, [EPOCH, EPOCH + 10, EPOCH + 20, EPOCH + 130])

    def test_a_ticket_made_when_no_place_is_there_arrives_when_it_is_made_and_writes_no_file(self) -> None:
        leaf = self.leaf()
        self.clock.advance(7)
        ticket = self.enter(leaf)
        self.assertEqual((ticket.record.arrived, ticket.record.polled), (EPOCH + 7, EPOCH + 7))
        self.assertFalse(os.path.exists(PlaceStore(self.state).path))

    def test_a_file_that_is_not_places_gives_no_arrival_and_stops_nothing(self) -> None:
        leaf = self.leaf()
        os.makedirs(self.state)
        with open(PlaceStore(self.state).path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.clock.advance(7)
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH + 7)

    def test_a_file_that_cannot_be_read_gives_no_arrival_and_is_handed_to_the_caller_and_the_ticket_is_made_all_the_same(
        self,
    ) -> None:
        leaf = self.leaf()
        os.makedirs(PlaceStore(self.state).path)  # a directory where the file goes
        self.clock.advance(7)
        refused: List[StateError] = []
        ticket = leaf.enter(APPLICANT, refused.append)
        self.addCleanup(close_quietly, ticket.fd)
        self.assertEqual((ticket.record.arrived, ticket.record.polled), (EPOCH + 7, EPOCH + 7))
        self.assertEqual([seen.id for seen in self.tickets.scan()], [ticket.record.id])
        (err,) = refused
        self.assertEqual(str(err), f"cannot read {PlaceStore(self.state).path}: {os.strerror(errno.EISDIR)}")

    def test_a_place_that_cannot_be_taken_out_of_the_file_is_not_taken_and_is_there_for_the_next_ticket(self) -> None:
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        refused: List[StateError] = []
        with mock.patch("broker.places.write_whole", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
            ticket = leaf.enter(APPLICANT, refused.append)
        self.addCleanup(close_quietly, ticket.fd)
        self.assertEqual(ticket.record.arrived, EPOCH + 195)
        (err,) = refused
        self.assertEqual(str(err), f"cannot write {PlaceStore(self.state).path}: {os.strerror(errno.ENOSPC)}")
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH)  # the place was not taken out, and the next ticket takes it

    def test_a_file_that_cannot_be_read_stops_nothing_when_the_caller_is_not_to_be_told(self) -> None:
        leaf = self.leaf()
        os.makedirs(PlaceStore(self.state).path)
        self.clock.advance(7)
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH + 7)

    def test_the_failure_is_handed_to_the_caller_once_the_gate_is_let_go(self) -> None:
        leaf = self.leaf()
        os.makedirs(PlaceStore(self.state).path)
        held: List[bool] = []
        ticket = leaf.enter(APPLICANT, lambda err: held.append(gate_is_held(leaf.family)))
        self.addCleanup(close_quietly, ticket.fd)
        self.assertEqual(held, [False])

    def test_a_ticket_that_is_made_with_no_failure_hands_nothing_to_the_caller(self) -> None:
        leaf = self.leaf()
        refused: List[StateError] = []
        self.addCleanup(close_quietly, leaf.enter(APPLICANT, refused.append).fd)  # no file
        self.give_up(leaf, self.enter(leaf), after=180)
        self.addCleanup(close_quietly, leaf.enter(APPLICANT, refused.append).fd)  # a place that is taken
        self.assertEqual(refused, [])

    def test_a_ticket_takes_an_arrival_that_is_the_places_when_it_is_not_older_than_an_hour_and_an_hour_before_it_otherwise(
        self,
    ) -> None:
        leaf = self.leaf()
        for age, arrived in ((3599, EPOCH - 3599), (3600, EPOCH - 3600), (3601, EPOCH - 3600), (7200, EPOCH - 3600)):
            with self.subTest(age=age):
                session = f"session-{age}"
                PlaceStore(self.state).keep(Place(session, "/tmp/repo/.git", "batch", "test", EPOCH - age, EPOCH + 120), EPOCH)
                ticket = self.enter(leaf, dataclasses.replace(APPLICANT, session=session))
                self.assertEqual(ticket.record.arrived, arrived)

    def test_calls_that_give_up_at_once_and_are_run_again_carry_their_first_arrival_for_an_hour_and_no_longer(self) -> None:
        leaf = self.leaf()
        made: List[Tuple[int, int]] = []  # the second each ticket was made, and the arrival it took, from the first second
        for _ in range(40):  # a call every 100 seconds: one of waiting, and 99 before it is run again, in the place's 120
            ticket = self.enter(leaf)
            made.append((self.clock.now() - EPOCH, ticket.record.arrived - EPOCH))
            self.give_up(leaf, ticket, after=1)
            self.clock.advance(99)
        self.assertEqual(made[:37], [(100 * made_at, 0) for made_at in range(37)])  # up to the 3600th second, the first
        self.assertEqual(made[37:], [(3700, 100), (3800, 200), (3900, 300)])  # then an hour before the ticket is made

    def test_a_place_that_a_ticket_took_is_gone_when_the_ticket_cannot_be_made(self) -> None:
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        with mock.patch.object(TicketStore, "create", side_effect=StateError("cannot write the ticket")):
            with self.assertRaises(StateError):
                leaf.enter(APPLICANT)
        self.assertEqual(self.kept(), ())
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH + 195)  # the ticket that follows arrives when it is made


class WithoutPlacesTest(PlacedLeafCase):
    def test_a_leaf_that_was_given_no_places_keeps_none_and_its_tickets_arrive_when_they_are_made(self) -> None:
        self.places = None
        leaf = self.leaf()
        self.give_up(leaf, self.enter(leaf), after=180)
        self.clock.advance(15)
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH + 195)
        self.assertFalse(os.path.exists(PlaceStore(self.state).path))


class UnderTheGateTest(PlacedLeafCase):
    def test_a_place_is_kept_and_taken_with_the_gate_held(self) -> None:
        noted: List[Tuple[str, bool]] = []

        class Spy(PlaceStore):
            def take(inner, *args: Any) -> Optional[int]:  # noqa: N805 (the test's own `self` is the case)
                noted.append(("take", gate_is_held(held_family())))
                return super().take(*args)

            def keep(inner, *args: Any) -> None:  # noqa: N805
                noted.append(("keep", gate_is_held(held_family())))
                super().keep(*args)

        def held_family() -> SpyFamily:
            assert self.family is not None
            return self.family

        self.places = Spy(self.state)
        leaf = self.leaf()
        first = self.enter(leaf)
        self.clock.advance(180)
        leaf.keep_place(first)
        self.enter(leaf)
        self.assertEqual(noted, [("take", True), ("keep", True), ("take", True)])


class GivingUpTest(WaiterCase):
    """The waiter keeps the place of a ticket whose wait gave up, and of no other: the other runs hold every slot."""

    def setUp(self) -> None:
        super().setUp()
        self.places = PlaceStore(self.state)

    def waiter(self, **kwargs: Any) -> Waiter:
        return super().waiter(places=self.places, **kwargs)

    def kept(self) -> Tuple[Place, ...]:
        return self.places.read()

    def assert_nothing_is_kept(self) -> None:
        self.assertFalse(os.path.exists(self.places.path))

    def ticket_lives(self) -> List[bool]:
        return [seen.alive for seen in self.tickets.scan()]

    def test_a_wait_that_gives_up_at_its_wait_limit_keeps_the_place_of_its_ticket_to_the_end_of_120_seconds_from_then(
        self,
    ) -> None:
        self.hold_all_slots()
        self.assertEqual(self.wait(self.waiter(wait_limit=25)), GaveUp(30, ALL_HELD))
        self.assertEqual(self.kept(), (Place("session-1", "/tmp/repo/.git", "batch", "test", EPOCH, EPOCH + 30 + 120),))
        self.assertEqual(self.ticket_lives(), [False])

    def test_a_wait_that_reaches_the_timeout_keeps_it_too(self) -> None:
        self.hold_all_slots()
        self.assertEqual(self.wait(self.waiter(timing=Timing(10, 20, 0))), GaveUp(20, ALL_HELD))
        self.assertEqual(self.kept(), (Place("session-1", "/tmp/repo/.git", "batch", "test", EPOCH, EPOCH + 20 + 120),))

    def test_a_wait_that_its_caller_ends_keeps_it_too(self) -> None:
        self.hold_all_slots()
        self.assertEqual(self.wait(self.waiter(keep_waiting=lambda waiting: False)), GaveUp(0, ALL_HELD))
        self.assertEqual(self.kept(), (Place("session-1", "/tmp/repo/.git", "batch", "test", EPOCH, EPOCH + 120),))

    def test_a_wait_that_is_granted_keeps_no_place(self) -> None:
        self.assertIsInstance(self.wait(self.waiter(wait_limit=25)), Admitted)
        self.assert_nothing_is_kept()

    def test_a_wait_that_is_granted_after_it_waited_keeps_no_place(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=2)
        self.assertIsInstance(self.wait(self.waiter(wait_limit=25)), Admitted)
        self.assert_nothing_is_kept()

    def test_a_wait_that_clears_a_ticket_that_needs_no_slot_keeps_no_place(self) -> None:
        needs_none = dataclasses.replace(APPLICANT, device="a-device", needs_slot=False)
        self.assertIsInstance(self.wait(self.waiter(), needs_none), Cleared)
        self.assert_nothing_is_kept()

    def test_a_wait_that_an_interrupt_ends_keeps_no_place_and_lets_its_ticket_go(self) -> None:
        self.hold_all_slots()

        def interrupt(sleeps: int) -> None:
            raise KeyboardInterrupt()

        self.clock.on_sleep = interrupt
        with self.assertRaises(KeyboardInterrupt):
            self.waiter(wait_limit=25).wait(APPLICANT)
        self.assert_nothing_is_kept()
        self.assertEqual(self.ticket_lives(), [False])

    def test_a_wait_that_a_record_error_ends_keeps_no_place_and_lets_its_ticket_go(self) -> None:
        with mock.patch.object(self.tickets, "record_poll", side_effect=StateError("cannot write the ticket")):
            with self.assertRaises(StateError):
                self.waiter(wait_limit=25).wait(APPLICANT)
        self.assert_nothing_is_kept()
        self.assertEqual(self.ticket_lives(), [False])

    def test_a_place_that_cannot_be_kept_is_said_after_the_line_of_giving_up_and_costs_the_call_nothing(self) -> None:
        self.hold_all_slots()
        with mock.patch.object(PlaceStore, "keep", side_effect=StateError("cannot write the places")):
            got = self.wait(self.waiter(wait_limit=25))
        self.assertEqual(got, GaveUp(30, ALL_HELD))
        self.assertEqual(
            self.lines()[-2:],
            [
                f"sim-lock: gave up after 30s: {ALL_HELD}",
                "sim-lock: the place of the ticket was not kept: cannot write the places",
            ],
        )
        self.assertEqual(self.ticket_lives(), [False])

    def test_a_file_that_cannot_be_read_is_said_when_the_ticket_is_made_and_costs_a_run_that_is_granted_nothing_more(
        self,
    ) -> None:
        os.makedirs(self.places.path)  # a directory where the file goes
        got = self.wait(self.waiter())
        self.assertIsInstance(got, Admitted)
        self.assertEqual(
            self.lines(),
            [f"sim-lock: no place was taken, and the ticket arrives now: cannot read {self.places.path}: Is a directory"],
        )
        self.assertEqual([getattr(seen.record, "arrived", None) for seen in self.tickets.scan()], [EPOCH])

    def test_a_file_that_cannot_be_read_is_said_when_the_ticket_is_made_and_again_when_its_place_is_not_kept(self) -> None:
        os.makedirs(self.places.path)
        self.hold_all_slots()
        got = self.wait(self.waiter(wait_limit=25))
        self.assertEqual(got, GaveUp(30, ALL_HELD))
        reason = f"cannot read {self.places.path}: Is a directory"
        self.assertEqual(self.lines()[0], f"sim-lock: no place was taken, and the ticket arrives now: {reason}")
        self.assertEqual(
            self.lines()[-2:],
            [f"sim-lock: gave up after 30s: {ALL_HELD}", f"sim-lock: the place of the ticket was not kept: {reason}"],
        )
        self.assertEqual(sum(line.startswith("sim-lock: no place was taken") for line in self.lines()), 1)
        self.assertEqual(self.ticket_lives(), [False])

    def test_a_line_that_cannot_be_said_when_the_ticket_is_made_lets_the_ticket_go(self) -> None:
        os.makedirs(self.places.path)  # a directory where the file goes, so that no place can be taken
        self.err = StreamWithNoReader()
        with self.assertRaises(BrokenPipeError):
            self.waiter().wait(APPLICANT)
        self.assertEqual(self.ticket_lives(), [False])

    def test_the_calls_that_follow_a_giving_up_take_the_arrival_of_the_first_and_each_keeps_it(self) -> None:
        self.hold_all_slots()
        for _ in range(3):
            self.assertEqual(self.wait(self.waiter(wait_limit=180)), GaveUp(180, ALL_HELD))
            self.clock.advance(15)
        records = [seen.record for seen in self.tickets.scan()]
        self.assertEqual(sorted(getattr(record, "arrived", -1) for record in records), [EPOCH, EPOCH, EPOCH])
        self.assertEqual(sorted(getattr(record, "polled", -1) for record in records), [EPOCH + 180, EPOCH + 375, EPOCH + 570])
        self.assertEqual(self.kept(), (Place("session-1", "/tmp/repo/.git", "batch", "test", EPOCH, EPOCH + 570 + 120),))


class PlaceQueueCase(QueueCase):
    """The queue's scenarios, on a leaf that keeps places unless the test says it does not."""

    def setUp(self) -> None:
        super().setUp()
        self.places = PlaceStore(self.state)

    def leaf(self, slots: int = 1, min_idle: int = 0, settle: int = 90, refuse_takes: int = 0, keeps_places: bool = True) -> TakeTimeLeaf:
        self.family = SpyFamily(self.lock, slots=slots, window=slots, refuse_takes=refuse_takes)
        self.the_leaf = TakeTimeLeaf(
            self.family,
            settle,
            min_idle,
            self.machine,
            self.clock,
            self.decisions,
            self.tickets,
            self.history,
            None,
            self.places if keeps_places else None,
        )
        return self.the_leaf

    def give_up(self, ticket: Ticket) -> None:
        """The call of `ticket` gives up: its place is kept, and its ticket is let go."""
        assert self.the_leaf is not None
        self.the_leaf.keep_place(ticket)
        self.drop(ticket.fd)

    def poll_until(self, moment: int, tickets: Sequence[Ticket]) -> None:
        """Lets time pass to `moment`, the tickets polling every ten seconds while the one slot is held."""
        while self.clock.now() < moment:
            self.clock.advance(min(protocol.POLL_SECONDS, moment - self.clock.now()))
            for ticket in tickets:
                self.assertIsInstance(self.attempt(ticket), Waiting)

    def behind_a_drive(self, age: int, keeps_places: bool = True) -> Tuple[Ticket, object, object]:
        """A test run that is run again, and a drive that arrived after its first ticket, at the second that first
        ticket is `age` seconds old, as the one slot that another drive holds is freed.

        The test's first ticket arrives while a holder has the slot, and a drive arrives after it. The holder ends and
        the drive, interactive, is granted ahead of the test ticket, which gives up at 180 seconds. Its rerun is made 15
        seconds on, with another drive beside it, and both wait. At `age` the drive that holds the slot ends, and the
        rerun polls and then the other drive: the rerun, and what each was told.
        """
        self.leaf(keeps_places=keeps_places)
        holder = self.ticket("holder", protocol.CLASS_INTERACTIVE, "h", "h", wait=0)
        held = self.attempt(holder)
        assert isinstance(held, Admitted)
        first = self.ticket("test", session="t", wait=0)
        first_drive = self.ticket("drive-1", protocol.CLASS_INTERACTIVE, "d", "d1", wait=1)
        self.clock.advance(1)
        self.end(held, 2)
        running = self.attempt(first_drive)  # granted ahead of the test's ticket, as an interactive ticket is
        assert isinstance(running, Admitted)
        self.clock.advance(178)
        self.give_up(first)  # 180 seconds after it arrived
        self.clock.advance(15)
        rerun = self.ticket("test", session="t", wait=0)
        drive = self.ticket("drive-2", protocol.CLASS_INTERACTIVE, "d", "d2", wait=0)
        self.poll_until(first.record.arrived + age, [rerun, drive])
        self.end(running, age)
        return rerun, self.attempt(rerun), self.attempt(drive)

    def rule_five(self, keeps_places: bool) -> str:
        """Which of two batch tickets of one project, each of a session never granted a slot, is granted the one slot:
        the rerun of a ticket that gave up before the other arrived, or that other."""
        self.leaf(keeps_places=keeps_places)
        holder = self.ticket("holder", protocol.CLASS_INTERACTIVE, "h", "h", wait=0)
        held = self.attempt(holder)
        assert isinstance(held, Admitted)
        first = self.ticket("first", session="t", wait=1)
        self.clock.advance(180)
        self.give_up(first)
        other = self.ticket("other", session="u", wait=9)
        again = self.ticket("again", session="t", wait=6)
        self.assertIsInstance(self.attempt(other), Waiting)
        self.assertIsInstance(self.attempt(again), Waiting)
        self.end(held, 200)
        admitted = [ticket for ticket in (again, other) if isinstance(self.attempt(ticket), Admitted)]
        (winner,) = admitted
        return self.name_of(winner)


class AgingTest(PlaceQueueCase):
    def test_a_rerun_is_aged_ahead_of_a_drive_600_seconds_after_the_arrival_of_its_first_ticket(self) -> None:
        rerun, test_told, drive_told = self.behind_a_drive(age=600)
        self.assertEqual(rerun.record.arrived, EPOCH)
        self.assertIsInstance(test_told, Admitted)
        self.assertIsInstance(drive_told, Waiting)
        self.assertEqual(self.history.read().grants[-1].arrived, EPOCH)  # the grant says the arrival the ticket took

    def test_a_rerun_is_not_aged_a_second_before(self) -> None:
        rerun, test_told, drive_told = self.behind_a_drive(age=599)
        self.assertEqual(rerun.record.arrived, EPOCH)
        self.assertIsInstance(test_told, Waiting)
        self.assertIsInstance(drive_told, Admitted)

    def test_a_rerun_that_took_no_place_is_not_aged_at_that_second(self) -> None:
        rerun, test_told, drive_told = self.behind_a_drive(age=600, keeps_places=False)
        self.assertEqual(rerun.record.arrived, EPOCH + 195)
        self.assertIsInstance(test_told, Waiting)
        self.assertIsInstance(drive_told, Admitted)

    def test_a_rerun_that_took_a_place_goes_ahead_of_a_batch_ticket_that_arrived_while_it_was_away(self) -> None:
        self.assertEqual(self.rule_five(keeps_places=True), "again")

    def test_a_rerun_that_took_no_place_goes_behind_that_ticket(self) -> None:
        self.assertEqual(self.rule_five(keeps_places=False), "other")


class Drives:
    """A stream of drives that a test run waits among: interactive tickets of other sessions, as the `drive start` calls
    of other clients make them, on the same root and the same clock.

    A drive arrives every `EVERY` seconds and holds the one slot for `RUN` seconds from the grant, so that one is always
    waiting. `poll` is every client's poll: it ends the run of the drive that has held the slot long enough, makes the
    drives that are due, and polls each drive that waits, the oldest first.
    """

    EVERY = 30
    RUN = 60

    def __init__(self, case: "StreamTest") -> None:
        self.case = case
        self.leaf = open_root(case.root, 12).leaf(case.machine, case.clock)
        self.made = 0
        self.next_arrival = case.clock.now()
        self.waiting: List[Ticket] = []
        self.running: Optional[Admitted] = None
        self.granted: List[Tuple[str, int]] = []
        self.names: Dict[str, str] = {}

    def poll(self) -> None:
        now = self.case.clock.now()
        if self.running is not None and self.running.ticket.record.granted is not None:
            if now - self.running.ticket.record.granted >= self.RUN:
                close_quietly(self.running.fd)
                close_quietly(self.running.ticket.fd)
                self.running = None
        while self.next_arrival <= now:
            self.arrive()
        for ticket in list(self.waiting):
            got = self.leaf.attempt(ticket)
            if isinstance(got, Admitted):
                self.waiting.remove(ticket)
                self.running = got
                self.granted.append((self.names[ticket.record.id], now))

    def arrive(self) -> None:
        number = self.made
        self.made += 1
        self.next_arrival += self.EVERY
        ticket = self.leaf.enter(
            Applicant(
                pid=9000 + number,
                cwd="/work/drives",
                command=("drive", "start", str(number)),
                session=f"drive-{number}",
                project="/work/drives/.git",
                klass=protocol.CLASS_INTERACTIVE,
                kind=protocol.KIND_STARTUP,
            )
        )
        self.names[ticket.record.id] = f"drive-{number}"
        self.waiting.append(ticket)

    def close(self) -> None:
        for ticket in self.waiting:
            close_quietly(ticket.fd)
        if self.running is not None:
            close_quietly(self.running.fd)
            close_quietly(self.running.ticket.fd)


class StreamTest(ConfiguredCase):
    """`run --wait-limit 180`, run again 15 seconds after each time it gives up, on a root with one slot that a stream of
    drives never leaves free to a batch ticket that has not aged."""

    def setUp(self) -> None:
        super().setUp()
        self.assertEqual(self.main("configure", "--slots", "1"), 0)
        self.forget_output()
        self.machine.sample_seconds = 0  # a sample takes no time, so that every call begins and ends on the minute it says
        self.env[protocol.SESSION_VARIABLE] = "test-session"
        self.drives = Drives(self)
        self.addCleanup(self.drives.close)
        self.clock.on_sleep = lambda sleeps: self.drives.poll()
        self.drives.poll()  # the first drive is made, and takes the slot
        self.clock.advance(5)
        self.begun = self.clock.now()

    def call(self) -> int:
        self.forget_output()
        return self.main("run", "--wait-limit", "180", "--", "/bin/true")

    def pass_time(self, seconds: int) -> None:
        """The time the caller takes to run the call again, in which the stream goes on."""
        while seconds > 0:
            step = min(5, seconds)
            self.clock.advance(step)
            seconds -= step
            self.drives.poll()

    def forget_places(self) -> None:
        path = open_root(self.root, 12).places().path
        if os.path.exists(path):
            os.unlink(path)

    def tests_tickets(self) -> List[TicketRecord]:
        found = [seen.record for seen in open_root(self.root, 12).tickets().scan()]
        return [record for record in found if isinstance(record, TicketRecord) and record.session == "test-session"]

    def test_a_test_run_that_is_run_again_every_195_seconds_is_granted_ahead_of_the_drives_once_it_has_waited_600_seconds(
        self,
    ) -> None:
        statuses: List[int] = []
        with mock.patch.object(runner, "run_in_wrapper", WrapperSpy()):
            for _ in range(8):
                statuses.append(self.call())
                if statuses[-1] != 75:
                    break
                self.assertEqual(self.err_lines()[-1].split(":")[0:2], ["sim-lock", " gave up after 180s"])
                self.pass_time(15)
        # The calls begin at 0, 195, 390 and 585 seconds, and the first three end before the 600th second, when the
        # ticket that the first made would have aged: only the fourth can be granted ahead of the drives.
        self.assertEqual(statuses, [75, 75, 75, 0])
        calls = sorted(self.tests_tickets(), key=lambda record: record.polled)
        self.assertEqual([record.arrived for record in calls], [self.begun] * 4)  # each took the arrival of the first
        self.assertEqual([record.polled - record.arrived for record in calls[:3]], [180, 180 + 195, 180 + 2 * 195])
        granted = calls[-1].granted
        assert granted is not None
        self.assertGreaterEqual(granted - self.begun, 600)
        self.assertLessEqual(granted - self.begun, 585 + 180)
        self.assertTrue(
            [ticket for ticket in self.drives.waiting if ticket.record.arrived < self.begun + 600],
            "no drive that arrived before the test's ticket aged was waiting when it was granted",
        )
        grants = HistoryStore(os.path.join(self.root, "state")).read().grants
        self.assertEqual(
            [(grant.klass, grant.session, grant.arrived) for grant in grants if grant.session == "test-session"],
            [(protocol.CLASS_BATCH, "test-session", self.begun)],
        )

    def test_the_same_stream_starves_a_run_whose_place_is_not_kept(self) -> None:
        statuses: List[int] = []
        with mock.patch.object(runner, "run_in_wrapper", WrapperSpy()):
            for _ in range(12):
                statuses.append(self.call())
                self.forget_places()
                self.pass_time(15)
        self.assertEqual(statuses, [75] * 12)  # 12 calls, and 2340 seconds, in which the slot was freed 39 times
        self.assertGreaterEqual(len(self.drives.granted), 30)

    def test_the_place_a_giving_up_keeps_is_what_the_next_call_takes_and_it_is_gone_once_taken(self) -> None:
        places = open_root(self.root, 12).places()
        seen_at_the_first_sleep: List[Tuple[Place, ...]] = []

        def peek_and_go_on(sleeps: int) -> None:
            seen_at_the_first_sleep.append(places.read())
            self.drives.poll()

        with mock.patch.object(runner, "run_in_wrapper", WrapperSpy()):
            self.assertEqual(self.call(), 75)
            self.assertEqual(
                [(place.session, place.klass, place.kind, place.arrived, place.until) for place in places.read()],
                [("test-session", "batch", "test", self.begun, self.begun + 180 + 120)],
            )
            self.pass_time(15)
            self.clock.on_sleep = peek_and_go_on
            self.assertEqual(self.call(), 75)
        self.assertEqual(seen_at_the_first_sleep[0], (), "the place was taken by the ticket made for the second call")
        self.assertEqual(
            [(place.arrived, place.until) for place in places.read()],
            [(self.begun, self.begun + 195 + 180 + 120)],
        )


if __name__ == "__main__":
    unittest.main()
