"""Scenario tests for the queue: several tickets on the real leaf, a scripted clock and a fake machine.

Each test is a script of the plan's acceptance criteria. The family and the state directory are
real, in a scratch directory; a waiter is a ticket this process holds the descriptor of, and a
waiter that is killed is one whose descriptor is closed, as the kernel closes it. Time moves only
when the script says so or when a CPU sample takes its second. The order of two tickets is
`test_queue_policy`'s; what these tests show is that the leaf puts the order into effect.
"""

from __future__ import annotations

import dataclasses
import os
import threading
import unittest
from typing import Dict, List, Optional, Sequence, Set, Tuple
from unittest import mock

from broker import protocol
from broker.decisions import DecisionStore, LastDecision
from broker.history import HistoryStore
from broker.leaf import Admitted, TakeTimeLeaf, Waiting
from broker.policy import Measured
from broker.tests.support import (
    EPOCH,
    FakeClock,
    FakeMachine,
    SpyFamily,
    gate_is_held,
    hold_in_another_process,
    scratch_dir,
    stop_process,
)
from broker.tickets import Applicant, Seen, Ticket, TicketStore

BUSY = Measured(10)


class QueueCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.lock = os.path.join(self.dir, "lock")
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.decisions = DecisionStore(self.state)
        self.tickets = TicketStore(self.state)
        self.history = HistoryStore(self.state)
        self.fds: Set[int] = set()
        self.addCleanup(self.drop_all)
        self.names: Dict[str, str] = {}
        self.family: Optional[SpyFamily] = None
        self.the_leaf: Optional[TakeTimeLeaf] = None

    # What the scripts use.

    def leaf(self, slots: int = 1, min_idle: int = 0, settle: int = 90, refuse_takes: int = 0) -> TakeTimeLeaf:
        self.family = SpyFamily(self.lock, slots=slots, window=slots, refuse_takes=refuse_takes)
        self.the_leaf = TakeTimeLeaf(
            self.family, settle, min_idle, self.machine, self.clock, self.decisions, self.tickets, self.history
        )
        return self.the_leaf

    def ticket(
        self,
        name: str,
        klass: str = protocol.CLASS_BATCH,
        project: str = "p",
        session: Optional[str] = None,
        kind: str = protocol.KIND_TEST,
        wait: int = 1,
    ) -> Ticket:
        """A ticket for the run `name`, made `wait` seconds after the last thing that happened."""
        assert self.the_leaf is not None
        self.clock.advance(wait)
        applicant = Applicant(
            pid=1000 + len(self.names),
            cwd=f"/work/{project}",
            command=("run", name),
            session=session or f"{project}-session",
            project=project,
            klass=klass,
            kind=kind,
        )
        ticket = self.the_leaf.enter(applicant)
        self.names[ticket.record.id] = name
        self.keep(ticket.fd)
        return ticket

    def attempt(self, ticket: Ticket) -> object:
        assert self.the_leaf is not None
        got = self.the_leaf.attempt(ticket)
        if isinstance(got, Admitted):
            self.keep(got.fd)
        return got

    def end(self, admitted: Admitted, seconds: int) -> None:
        """The run ends: its length is recorded and its slot and ticket are let go."""
        assert self.the_leaf is not None
        self.the_leaf.finish(admitted.ticket, seconds)
        self.drop(admitted.fd)
        self.drop(admitted.ticket.fd)

    def keep(self, fd: int) -> None:
        self.fds.add(fd)

    def drop(self, fd: int) -> None:
        if fd in self.fds:
            self.fds.discard(fd)
            os.close(fd)

    def drop_all(self) -> None:
        for fd in sorted(self.fds):
            os.close(fd)
        self.fds.clear()

    def name_of(self, ticket: Ticket) -> str:
        return self.names[ticket.record.id]

    def grants(self, tickets: Sequence[Ticket], run_seconds: int = 60) -> List[str]:
        """Polls the tickets, the last to arrive first, and ends each run it grants after
        `run_seconds`, until every ticket is granted; the names in the order they were granted.

        The tickets still waiting poll every ten seconds while a run lasts, as a waiting run does, so
        none of them is passed over for want of a poll.
        """
        waiting = list(tickets)
        granted: List[str] = []
        for _ in range(len(tickets) + 1):
            if not waiting:
                break
            for ticket in reversed(waiting):
                got = self.attempt(ticket)
                if isinstance(got, Admitted):
                    granted.append(self.name_of(ticket))
                    waiting.remove(ticket)
                    self.run_for(run_seconds, waiting)
                    self.end(got, run_seconds)
                    break
        self.assertEqual(waiting, [], "every ticket was granted")
        return granted

    def run_for(self, seconds: int, waiting: Sequence[Ticket]) -> None:
        """Lets `seconds` pass with the only slot held, the tickets in `waiting` polling every ten seconds."""
        left = seconds
        while left > 0:
            step = min(protocol.POLL_SECONDS, left)
            self.clock.advance(step)
            left -= step
            for ticket in reversed(waiting):
                self.assertIsInstance(self.attempt(ticket), Waiting)


class SamplingTest(QueueCase):
    def test_five_waiters_for_a_minute_sample_the_cpu_once_a_poll_and_only_the_first_does(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        tickets = [self.ticket(f"w{n}", session=f"s{n}") for n in range(1, 6)]
        sampled: List[Tuple[str, bool]] = []
        current: List[str] = []
        assert self.family is not None
        family = self.family
        self.machine.inside_sample = lambda: sampled.append((current[-1], gate_is_held(family)))
        written: List[str] = []
        real = self.decisions.write
        self.decisions.write = lambda record: (written.append(current[-1]), real(record))[1]  # type: ignore[assignment]
        for _ in range(6):  # a poll every ten seconds, for a minute
            for ticket in tickets:
                current.append(self.name_of(ticket))
                self.assertIsInstance(leaf.attempt(ticket), Waiting)
            self.clock.advance(10)
        self.assertEqual(sampled, [("w1", True)] * 6)
        self.assertEqual(written, ["w1"] * 6, "the others read the last decision and write none")

    def test_a_waiter_that_is_not_first_says_what_the_first_waits_for(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        tickets = [self.ticket(f"w{n}", session=f"s{n}") for n in range(1, 4)]
        got = [leaf.attempt(ticket) for ticket in tickets]
        busy = "the CPU is 10% idle and a run needs 50%"
        self.assertEqual(
            got,
            [
                Waiting(busy, 1, 0),
                Waiting(f"1 ahead in the queue, and the first waits: {busy}", 2, 0),
                Waiting(f"2 ahead in the queue, and the first waits: {busy}", 3, 0),
            ],
        )
        self.assertEqual(self.machine.cpu_calls, 1)

    def test_a_waiter_that_is_not_first_says_only_its_place_before_the_first_has_waited(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        first, second = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        self.assertEqual(leaf.attempt(second), Waiting("1 ahead in the queue", 2, 0))
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertIsNone(self.decisions.read())
        self.assertIsInstance(leaf.attempt(first), Admitted)

    def test_the_gate_is_not_held_for_a_waiter_that_is_not_first_longer_than_it_reads(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        first, second = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        leaf.attempt(first)
        calls_before = self.machine.cpu_calls
        leaf.attempt(second)
        self.assertEqual(self.machine.cpu_calls, calls_before)


class PromotionTest(QueueCase):
    def test_a_waiter_that_is_killed_drops_out_and_the_ticket_behind_moves_up(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        w1, w2, w3 = (self.ticket(f"w{n}", session=f"s{n}") for n in range(1, 4))
        self.assertEqual([leaf.attempt(t).place for t in (w1, w2, w3)], [1, 2, 3])  # type: ignore[union-attr]
        self.drop(w1.fd)  # killed: the kernel closes what it held
        self.assertEqual([leaf.attempt(t).place for t in (w2, w3)], [1, 2])  # type: ignore[union-attr]

    def test_a_killed_waiters_record_stays_but_it_is_no_place_in_the_order(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        w1, w2 = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        self.drop(w1.fd)
        self.assertEqual(leaf.attempt(w2).place, 1)  # type: ignore[union-attr]
        self.assertTrue(os.path.exists(w1.path))

    def test_a_waiter_another_process_holds_the_ticket_of_is_killed_with_that_process(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        w1 = self.ticket("w1", session="s1")
        w2 = self.ticket("w2", session="s2")
        self.drop(w1.fd)
        other = hold_in_another_process(self, w1.path)  # w1 lives in another process
        self.assertEqual(leaf.attempt(w2).place, 2)  # type: ignore[union-attr]
        stop_process(other)
        self.assertEqual(leaf.attempt(w2).place, 1)  # type: ignore[union-attr]

    def test_the_ticket_behind_the_first_is_the_next_to_be_granted(self) -> None:
        leaf = self.leaf(slots=2, min_idle=50)
        w1, w2 = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        first = self.attempt(w1)
        self.assertIsInstance(first, Admitted)
        # w1 holds slot 0 and started a second ago: w2 is first now, and the settle time holds it.
        self.assertEqual(leaf.attempt(w2), Waiting("a run started less than 90s ago", 1, 0))
        self.clock.advance(90)
        self.assertIsInstance(self.attempt(w2), Admitted)

    def test_a_ticket_that_is_not_granted_stays_first_in_its_class_when_its_take_fails(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50, refuse_takes=1)
        w1, w2 = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        failed = leaf.attempt(w1)
        self.assertEqual(failed, Waiting("all 3 run slots are held", 1, 0))
        self.assertEqual(
            leaf.attempt(w2), Waiting("1 ahead in the queue, and the first waits: all 3 run slots are held", 2, 0)
        )
        self.assertIsInstance(self.attempt(w1), Admitted)  # the same process, at its next attempt


class PassedOverTest(QueueCase):
    """A ticket whose client has stopped polling is passed over, and its client's next poll undoes that.

    A stopped or hung client holds its ticket's flock, so the ticket is alive; only its last poll,
    which each attempt stamps into the record, shows that nobody is waiting behind it.
    """

    def line_up(self) -> Tuple[Admitted, Ticket, Ticket]:
        """The only slot held by a run, and two waiters, of which the first is first in the order."""
        self.leaf(slots=1)
        running = self.attempt(self.ticket("running", project="r", session="r"))
        assert isinstance(running, Admitted)
        first = self.ticket("first", project="a", session="a")
        second = self.ticket("second", project="b", session="b")
        self.assertEqual(self.places(first, second), [1, 2])
        return running, first, second

    def places(self, *tickets: Ticket) -> List[int]:
        """The place each ticket is told at its poll, which the slot being held makes a wait."""
        found = []
        for ticket in tickets:
            got = self.attempt(ticket)
            assert isinstance(got, Waiting), got
            found.append(got.place)
        return found

    def record_of(self, ticket: Ticket) -> Seen:
        (found,) = [seen for seen in self.tickets.scan() if seen.id == ticket.record.id]
        return found

    def test_a_first_ticket_that_stops_polling_is_passed_over_when_its_last_poll_is_over_six_periods_old(
        self,
    ) -> None:
        _, _, second = self.line_up()
        told = []
        for _ in range(8):  # the second waiter polls every ten seconds, and the first has stopped
            self.clock.advance(10)
            told.append(self.places(second)[0])
        # The first's last poll is 10, 20, and so on to 60 seconds old at the first six polls, which is
        # six periods and not over them, and 70 and 80 at the other two.
        self.assertEqual(told, [2, 2, 2, 2, 2, 2, 1, 1])

    def test_the_next_waiter_is_admitted_when_a_slot_frees_though_the_silent_ticket_is_first_by_the_order(
        self,
    ) -> None:
        running, _, second = self.line_up()
        self.clock.advance(100)
        self.end(running, 100)
        self.assertIsInstance(self.attempt(second), Admitted)

    def test_the_silent_ticket_keeps_its_record_and_its_flock_and_is_not_removed(self) -> None:
        _, first, second = self.line_up()
        before = self.record_of(first)
        self.clock.advance(100)
        self.places(second)
        self.assertEqual(self.record_of(first), before)
        self.assertTrue(before.alive)
        self.assertTrue(os.path.exists(first.path))

    def test_the_silent_ticket_regains_its_place_when_its_client_polls_again(self) -> None:
        _, first, second = self.line_up()
        self.clock.advance(100)
        self.assertEqual(self.places(second), [1])
        self.assertEqual(self.places(first), [1])  # its poll stamps it, and then the order is read
        self.assertEqual(self.places(second), [2])

    def test_a_ticket_that_polls_stays_in_the_order_however_long_it_waits(self) -> None:
        _, first, second = self.line_up()
        for _ in range(20):  # 200 seconds, over three times the limit, both polling every ten
            self.clock.advance(10)
            self.assertEqual(self.places(first, second), [1, 2])

    def test_a_ticket_stamped_by_a_clock_that_then_jumped_back_stays_first(self) -> None:
        _, first, second = self.line_up()
        self.clock.advance(10)
        self.places(first)  # stamped with the time of that poll
        self.clock.advance(-(protocol.PASSED_OVER_SECONDS + 100))  # the clock jumps back, past the limit
        self.assertEqual(self.places(second), [2])  # the first's stamp is ahead of the reading, not old

    def test_each_poll_stamps_the_ticket_with_the_time_of_the_poll_and_leaves_the_rest_of_the_record(self) -> None:
        _, first, second = self.line_up()
        arrived = first.record.arrived
        self.clock.advance(10)
        self.places(first)
        self.clock.advance(7)
        self.places(second)
        stamped = {seen.id: seen.record for seen in self.tickets.scan()}
        self.assertEqual(stamped[first.record.id].polled, self.clock.now() - 7)  # type: ignore[union-attr]
        self.assertEqual(stamped[second.record.id].polled, self.clock.now())  # type: ignore[union-attr]
        self.assertEqual(
            stamped[first.record.id],
            dataclasses.replace(first.record, polled=self.clock.now() - 7),
        )
        self.assertEqual(stamped[first.record.id].arrived, arrived)  # type: ignore[union-attr]

    def test_an_attempt_that_is_admitted_leaves_the_record_granted_with_the_time_of_its_poll(self) -> None:
        running, _, second = self.line_up()
        self.clock.advance(100)
        self.end(running, 100)
        got = self.attempt(second)
        assert isinstance(got, Admitted)
        (seen,) = [s for s in self.tickets.scan() if s.id == second.record.id]
        self.assertEqual(seen.record, got.ticket.record)
        self.assertEqual(got.ticket.record.polled, self.clock.now())
        self.assertEqual(got.ticket.record.granted, self.clock.now())


class FairnessTest(QueueCase):
    def test_two_projects_alternate_and_interactive_tickets_go_first(self) -> None:
        self.leaf()
        tickets = [
            self.ticket("p1-batch-1", project="p1", session="s1"),
            self.ticket("p2-batch-1", project="p2", session="s2"),
            self.ticket("p1-int-1", protocol.CLASS_INTERACTIVE, "p1", "s1"),
            self.ticket("p2-int-1", protocol.CLASS_INTERACTIVE, "p2", "s2"),
            self.ticket("p1-int-2", protocol.CLASS_INTERACTIVE, "p1", "s1"),
            self.ticket("p2-int-2", protocol.CLASS_INTERACTIVE, "p2", "s2"),
            self.ticket("p1-batch-2", project="p1", session="s1"),
        ]
        self.assertEqual(
            self.grants(tickets),
            ["p1-int-1", "p2-int-1", "p1-int-2", "p2-int-2", "p1-batch-1", "p2-batch-1", "p1-batch-2"],
        )

    def test_a_project_that_queued_many_does_not_starve_one_that_queued_one(self) -> None:
        self.leaf()
        tickets = [self.ticket(f"a{n}", project="a", session="sa") for n in range(1, 5)]
        tickets.append(self.ticket("b1", project="b", session="sb"))
        self.assertEqual(self.grants(tickets), ["a1", "b1", "a2", "a3", "a4"])

    def test_two_sessions_of_one_project_alternate(self) -> None:
        self.leaf()
        tickets = [
            self.ticket("a1", session="sa"),
            self.ticket("a2", session="sa"),
            self.ticket("b1", session="sb"),
            self.ticket("b2", session="sb"),
        ]
        self.assertEqual(self.grants(tickets), ["a1", "b1", "a2", "b2"])

    def test_the_turns_already_taken_count_for_a_ticket_that_arrives_later(self) -> None:
        leaf = self.leaf()
        early = self.ticket("a-early", project="a", session="sa")
        got = self.attempt(early)
        self.clock.advance(60)
        self.end(got, 60)  # a had its turn
        late_a = self.ticket("a-late", project="a", session="sa", wait=1)
        late_b = self.ticket("b-late", project="b", session="sb", wait=1)
        self.assertEqual(self.grants([late_a, late_b]), ["b-late", "a-late"])
        self.assertIsNotNone(leaf)

    def test_the_order_does_not_depend_on_which_waiter_polls_first(self) -> None:
        self.leaf()
        a, b = self.ticket("a", project="a", session="sa"), self.ticket("b", project="b", session="sb")
        self.assertIsInstance(self.attempt(b), Waiting)  # b polls first and is not first in the order
        self.assertIsInstance(self.attempt(a), Admitted)


class AgingTest(QueueCase):
    def stream(self, minutes: int) -> List[str]:
        """A batch ticket and, every minute, an interactive ticket and one freed slot: the grants."""
        self.leaf()
        batch = self.ticket("batch", wait=0)
        running: Optional[Admitted] = None
        granted: List[str] = []
        for minute in range(1, minutes + 1):
            self.clock.advance(60)
            if running is not None:
                self.end(running, 60)
                running = None
            interactive = self.ticket(f"i{minute}", protocol.CLASS_INTERACTIVE, "q", "q", wait=0)
            for ticket in (batch, interactive):
                got = self.attempt(ticket)
                if isinstance(got, Admitted):
                    granted.append(self.name_of(ticket))
                    running = got
                    break
        return granted

    def test_a_batch_ticket_under_a_stream_of_interactive_ones_is_granted_by_the_tenth_minute(self) -> None:
        self.assertEqual(self.stream(10), [f"i{n}" for n in range(1, 10)] + ["batch"])

    def test_the_batch_ticket_is_still_waiting_a_minute_before(self) -> None:
        self.assertEqual(self.stream(9), [f"i{n}" for n in range(1, 10)])

    def test_a_batch_ticket_that_nothing_overtook_is_not_aged_ahead_of_interactive_ones(self) -> None:
        leaf = self.leaf()
        holder = self.ticket("holder", wait=0)
        held = self.attempt(holder)
        self.assertIsInstance(held, Admitted)
        batch = self.ticket("batch", wait=0)
        self.clock.advance(3600)  # an hour, and no slot freed
        interactive = self.ticket("interactive", protocol.CLASS_INTERACTIVE, "q", "q", wait=0)
        self.end(held, 3600)  # type: ignore[arg-type]
        self.assertIsInstance(leaf.attempt(batch), Waiting)
        self.assertIsInstance(self.attempt(interactive), Admitted)


class EstimateTest(QueueCase):
    def warm(self, runs: int, seconds: int = 100) -> None:
        """`runs` runs of the kind `test`, each `seconds` long, one after another."""
        for n in range(runs):
            got = self.attempt(self.ticket(f"warm-{n}", project="w", session="w"))
            assert isinstance(got, Admitted)
            self.clock.advance(seconds)
            self.end(got, seconds)

    def line_up(self) -> Tuple[Admitted, Ticket, Ticket, Waiting, Waiting]:
        running = self.attempt(self.ticket("running", project="r", session="r"))
        assert isinstance(running, Admitted)
        w1, w2 = self.ticket("w1", project="a", session="a"), self.ticket("w2", project="b", session="b")
        first, second = self.attempt(w1), self.attempt(w2)
        assert isinstance(first, Waiting) and isinstance(second, Waiting)
        return running, w1, w2, first, second

    def test_before_three_runs_of_a_kind_have_run_the_ticket_says_no_estimate(self) -> None:
        self.leaf()
        for finished in (0, 1, 2):
            with self.subTest(runs_finished=finished):
                _, _, _, first, second = self.line_up()
                self.assertEqual((first.estimate, second.estimate), (None, None))
                for fd in sorted(self.fds):  # the line-up ends, and its runs are not counted
                    self.drop(fd)
                self.warm(1)  # one more run has run by the next round

    def test_after_three_runs_each_estimate_is_within_a_factor_of_two_of_the_actual_wait(self) -> None:
        leaf = self.leaf()
        self.warm(3, seconds=100)
        running, w1, w2, first, second = self.line_up()
        asked = self.clock.now()
        estimates = {"w1": first.estimate, "w2": second.estimate}
        # The running one lasts its usual 100 seconds, then each of the other two does.
        self.clock.advance(100 - (asked - running.ticket.record.granted))  # type: ignore[operator]
        self.end(running, 100)
        got1 = self.attempt(w1)
        self.assertIsInstance(got1, Admitted)
        waited = {"w1": self.clock.now() - asked}
        self.clock.advance(100)
        self.end(got1, 100)  # type: ignore[arg-type]
        got2 = self.attempt(w2)
        self.assertIsInstance(got2, Admitted)
        waited["w2"] = self.clock.now() - asked
        self.assertIsNotNone(leaf)
        for name, estimate in estimates.items():
            with self.subTest(ticket=name):
                assert estimate is not None
                self.assertLessEqual(waited[name] / 2, estimate)
                self.assertLessEqual(estimate, waited[name] * 2)

    def test_the_estimate_of_the_next_ticket_is_the_time_left_of_the_run_in_the_slot(self) -> None:
        self.leaf()
        self.warm(3, seconds=100)
        running, _, _, first, second = self.line_up()
        self.assertEqual((first.place, second.place), (1, 2))
        left = 100 - (self.clock.now() - running.ticket.record.granted)  # type: ignore[operator]
        self.assertEqual((first.estimate, second.estimate), (left, left + 100))

    def test_a_slot_the_script_holds_leaves_no_estimate_whatever_the_history_says(self) -> None:
        self.leaf()
        self.warm(3)
        hold_in_another_process(self, self.lock)  # a `sim-lock.sh` run, which names no kind
        got = self.attempt(self.ticket("waiting"))
        self.assertEqual(got, Waiting("all 1 run slots are held", 1, None))


class CreationTest(QueueCase):
    def test_a_reader_under_the_gate_waits_for_a_ticket_being_made_and_then_finds_it_alive(self) -> None:
        leaf = self.leaf()
        assert self.family is not None
        family = self.family
        at_rename, release, reading_done = threading.Event(), threading.Event(), threading.Event()
        real_rename = os.rename
        found: List[Tuple[str, bool]] = []

        def paused_rename(source: str, target: str) -> None:
            at_rename.set()
            self.assertTrue(release.wait(10), "the reader was never let in")
            real_rename(source, target)

        def read_under_the_gate() -> None:
            with family.gate():
                found.extend((seen.id, seen.alive) for seen in self.tickets.scan())
            reading_done.set()

        applicant = Applicant(
            pid=1,
            cwd="/work",
            command=("run",),
            session="s",
            project="p",
            klass=protocol.CLASS_BATCH,
            kind=protocol.KIND_TEST,
        )
        made: List[Ticket] = []
        with mock.patch("broker.tickets.os.rename", paused_rename):
            maker = threading.Thread(target=lambda: made.append(leaf.enter(applicant)))
            maker.start()
            self.assertTrue(at_rename.wait(10))
            reader = threading.Thread(target=read_under_the_gate)
            reader.start()
            self.assertFalse(reading_done.wait(0.3), "the reader went in while the ticket was being made")
            release.set()
            maker.join(10)
            reader.join(10)
        self.keep(made[0].fd)
        self.assertEqual(found, [(made[0].record.id, True)])

    def test_a_ticket_made_by_a_run_that_ends_is_dead_and_its_record_stays(self) -> None:
        leaf = self.leaf()
        ticket = self.ticket("run")
        got = self.attempt(ticket)
        self.assertIsInstance(got, Admitted)
        self.end(got, 1)  # type: ignore[arg-type]
        (seen,) = self.tickets.scan()
        self.assertFalse(seen.alive)
        self.assertTrue(os.path.exists(ticket.path))
        self.assertIsNotNone(leaf)


class LastDecisionTest(QueueCase):
    def test_only_the_first_waiter_writes_the_last_decision_and_an_admission_replaces_it(self) -> None:
        leaf = self.leaf(slots=3, min_idle=50)
        self.machine.cpu = (BUSY,)
        w1, w2 = self.ticket("w1", session="s1"), self.ticket("w2", session="s2")
        leaf.attempt(w1)
        recorded = self.decisions.read()
        self.assertEqual(
            recorded,
            LastDecision(protocol.DECISION_WAIT, "the CPU is 10% idle and a run needs 50%", None, self.clock.now()),
        )
        self.clock.advance(5)
        leaf.attempt(w2)
        self.assertEqual(self.decisions.read(), recorded, "the waiter behind wrote nothing")


if __name__ == "__main__":
    unittest.main()
