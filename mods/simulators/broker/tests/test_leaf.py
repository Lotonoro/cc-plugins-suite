"""Tests for the take-time leaf: one admission attempt, all the I/O around the policy core.

The family is real, in a scratch directory, with other holders as real processes. The clock and the
machine are fakes. `SpyFamily` notes whether the gate was held at each call that must be under it.
These tests make one ticket, the first in the queue, and use it for every attempt a test makes more
than once, as a waiting run does; the order of several tickets is `test_queue`'s.
"""

from __future__ import annotations

import dataclasses
import os
import unittest
from typing import Callable, List, Optional, Tuple
from unittest import mock

from broker import protocol
from broker.clock import local_stamp
from broker.decisions import DecisionStore, LastDecision
from broker.errors import FamilyError, StateError
from broker.history import History, HistoryStore
from broker.leaf import Admitted, TakeTimeLeaf, Waiting, queue_of
from broker.leases import LeaseStore
from broker.policy import Grant, Holder, Measured, Queue, Queued, Rules, Sample, TimedOut, Unmeasurable
from broker.tests.support import (
    EPOCH,
    FakeClock,
    FakeMachine,
    SpyFamily,
    gate_is_held,
    hold_in_another_process,
    scratch_dir,
)
from broker.tickets import Applicant, Seen, Ticket, TicketRecord, TicketStore, Unreadable

APPLICANT = Applicant(
    pid=4242,
    cwd="/tmp/work",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/tmp/repo/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)


class LeafCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.lock = os.path.join(self.dir, "lock")
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.decisions = DecisionStore(self.state)
        self.tickets = TicketStore(self.state)
        self.history = HistoryStore(self.state)
        self.leases: Optional[LeaseStore] = None  # a test of the devices a ticket waits for sets it
        self.family: Optional[SpyFamily] = None

    def leaf(
        self,
        slots: int = 3,
        window: Optional[int] = None,
        settle: int = 90,
        min_idle: int = 50,
        refuse_takes: int = 0,
        cpu: Optional[List[Sample]] = None,
    ) -> TakeTimeLeaf:
        window = window or slots
        if cpu is not None:
            self.machine.cpu = tuple(cpu)
        self.family = SpyFamily(self.lock, slots=slots, window=window, refuse_takes=refuse_takes)
        return TakeTimeLeaf(
            self.family,
            settle,
            min_idle,
            self.machine,
            self.clock,
            self.decisions,
            self.tickets,
            self.history,
            self.leases,
        )

    def enter(self, leaf: TakeTimeLeaf, applicant: Applicant = APPLICANT) -> Ticket:
        ticket = leaf.enter(applicant)
        self.addCleanup(self.close_quietly, ticket.fd)
        return ticket

    def attempt(self, leaf: TakeTimeLeaf, ticket: Optional[Ticket] = None) -> object:
        """One attempt, by `ticket` or, with none given, by a ticket made for it."""
        got = leaf.attempt(ticket or self.enter(leaf))
        if isinstance(got, Admitted):
            self.addCleanup(self.close_quietly, got.fd)
        return got

    def close_quietly(self, fd: int) -> None:
        try:
            os.close(fd)
        except OSError:
            pass  # the test closed it already

    def read(self, suffix: str) -> str:
        with open(self.lock + suffix, encoding="utf-8") as handle:
            return handle.read()

    def write(self, suffix: str, text: str) -> None:
        with open(self.lock + suffix, "w", encoding="utf-8") as handle:
            handle.write(text)

    def exists(self, suffix: str) -> bool:
        return os.path.exists(self.lock + suffix)

    def hold(self, *slots: int) -> None:
        for slot in slots:
            hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}")

    def slot_is_held(self, slot: int) -> bool:
        assert self.family is not None
        with self.family.gate():
            return self.family.probe(slot)

    def assert_waits(self, got: object, reason: str) -> None:
        self.assertIsInstance(got, Waiting)
        self.assertEqual(got.reason, reason)  # type: ignore[attr-defined]

    def record_of(self, ticket: Ticket) -> TicketRecord:
        (seen,) = [s for s in self.tickets.scan() if s.id == ticket.record.id]
        assert isinstance(seen.record, TicketRecord)
        return seen.record


class AdmitTest(LeafCase):
    def test_a_lone_run_on_an_idle_machine_is_admitted_to_slot_0(self) -> None:
        got = self.attempt(self.leaf())
        self.assertIsInstance(got, Admitted)
        self.assertEqual(got.slot, 0)  # type: ignore[attr-defined]

    def test_the_slot_is_held_by_the_descriptor_the_attempt_returns_and_by_nothing_else(self) -> None:
        got = self.attempt(self.leaf())
        self.assertTrue(self.slot_is_held(0))
        os.close(got.fd)  # type: ignore[attr-defined]
        self.assertFalse(self.slot_is_held(0))

    def test_the_last_start_is_the_time_after_the_sample_as_plain_epoch_seconds(self) -> None:
        self.attempt(self.leaf())
        self.assertEqual(self.machine.cpu_calls, 1)
        self.assertEqual(self.read(".last-start"), f"{EPOCH + 1}\n")

    def test_the_owner_record_names_pid_slot_cwd_start_and_command(self) -> None:
        self.attempt(self.leaf())
        stamp = local_stamp(EPOCH + 1)
        self.assertEqual(
            self.read(".owner"),
            f"pid=4242 slot=0 cwd=/tmp/work started={stamp} command=xcodebuild test\n",
        )

    def test_the_owner_record_goes_to_the_slot_taken(self) -> None:
        self.hold(0)
        self.write(".last-start", f"{EPOCH - 100}\n")
        self.attempt(self.leaf())
        self.assertIn("slot=1 ", self.read(".1.owner"))
        self.assertFalse(self.exists(".owner"))

    def test_the_last_decision_names_the_admission_its_slot_and_its_time(self) -> None:
        self.attempt(self.leaf())
        self.assertEqual(
            self.decisions.read(),
            LastDecision(protocol.DECISION_ADMIT, protocol.REASON_ADMITTED, 0, EPOCH + 1),
        )

    def test_a_lone_run_ignores_the_settle_time(self) -> None:
        self.write(".last-start", f"{EPOCH - 1}\n")
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)

    def test_the_lowest_free_slot_is_taken_beside_a_settled_run(self) -> None:
        self.hold(0)
        self.write(".last-start", f"{EPOCH - 100}\n")
        got = self.attempt(self.leaf())
        self.assertEqual(got.slot, 1)  # type: ignore[attr-defined]

    def test_a_missing_last_start_beside_another_run_is_settled(self) -> None:
        self.hold(0)
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)

    def test_a_sample_at_the_minimum_admits(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(cpu=[Measured(50)])), Admitted)

    def test_a_minimum_idle_of_zero_takes_no_sample_and_admits_at_any_load(self) -> None:
        got = self.attempt(self.leaf(min_idle=0, cpu=[Measured(0)]))
        self.assertIsInstance(got, Admitted)
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertEqual(self.read(".last-start"), f"{EPOCH}\n")

    def test_an_unmeasurable_cpu_admits_a_lone_run(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(cpu=[Unmeasurable()])), Admitted)


class WaitTest(LeafCase):
    def test_every_broker_slot_held_waits_with_that_reason_and_takes_no_sample(self) -> None:
        self.hold(0, 1, 2)
        got = self.attempt(self.leaf())
        self.assert_waits(got, "all 3 run slots are held")
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_an_unsettled_start_beside_another_run_waits_and_takes_no_sample(self) -> None:
        self.hold(0)
        self.write(".last-start", f"{EPOCH - 10}\n")
        got = self.attempt(self.leaf())
        self.assert_waits(got, "a run started less than 90s ago")
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_a_busy_cpu_waits_with_the_reading_in_the_reason(self) -> None:
        got = self.attempt(self.leaf(cpu=[Measured(20)]))
        self.assert_waits(got, "the CPU is 20% idle and a run needs 50%")

    def test_a_waiting_attempt_changes_nothing_in_the_family(self) -> None:
        self.attempt(self.leaf(cpu=[Measured(20)]))
        self.assertFalse(self.exists(".last-start"))
        self.assertFalse(self.exists(".owner"))
        self.assertFalse(self.slot_is_held(0))

    def test_an_unmeasurable_cpu_beside_another_run_waits(self) -> None:
        self.hold(1)
        self.write(".last-start", f"{EPOCH - 100}\n")
        got = self.attempt(self.leaf(cpu=[Unmeasurable()]))
        self.assert_waits(got, "the CPU's idle percentage cannot be measured")

    def test_a_cpu_sample_that_timed_out_waits_a_lone_run_and_records_the_wait(self) -> None:
        got = self.attempt(self.leaf(cpu=[TimedOut(10)]))
        self.assert_waits(got, "the CPU sample timed out after 10s")
        self.assertEqual(
            self.decisions.read(),
            LastDecision(protocol.DECISION_WAIT, "the CPU sample timed out after 10s", None, EPOCH + 1),
        )
        self.assertFalse(self.slot_is_held(0))
        self.assertFalse(self.exists(".last-start"))

    def test_a_sample_that_timed_out_beside_another_run_waits_with_that_reason(self) -> None:
        self.hold(1)
        self.write(".last-start", f"{EPOCH - 100}\n")
        got = self.attempt(self.leaf(cpu=[TimedOut(10)]))
        self.assert_waits(got, "the CPU sample timed out after 10s")
        self.assertEqual(
            self.decisions.read(),
            LastDecision(protocol.DECISION_WAIT, "the CPU sample timed out after 10s", None, EPOCH + 1),
        )

    def test_every_decision_is_recorded_with_its_reason_and_no_slot(self) -> None:
        self.attempt(self.leaf(cpu=[Measured(20)]))
        self.assertEqual(
            self.decisions.read(),
            # The sample took the fake clock a second, and the record is written after it.
            LastDecision(
                protocol.DECISION_WAIT, "the CPU is 20% idle and a run needs 50%", None, EPOCH + 1
            ),
        )

    def test_a_later_wait_replaces_an_earlier_admission_in_the_record(self) -> None:
        leaf = self.leaf()
        self.assertIsInstance(self.attempt(leaf), Admitted)
        # This process holds slot 0 now, and its own last start is a second old.
        got = self.attempt(leaf)
        self.assert_waits(got, "a run started less than 90s ago")
        record = self.decisions.read()
        assert record is not None
        self.assertEqual(record.decision, protocol.DECISION_WAIT)

    def test_a_slot_above_the_brokers_count_is_never_taken_but_is_seen_as_another_run(self) -> None:
        # c = 2 and N = 3: slot 2 is held, as by a script run, and nothing else is.
        self.hold(2)
        self.write(".last-start", f"{EPOCH - 10}\n")
        got = self.attempt(self.leaf(slots=2, window=3))
        self.assert_waits(got, "a run started less than 90s ago")

    def test_with_both_broker_slots_held_the_reason_counts_the_brokers_slots(self) -> None:
        self.hold(0, 1)
        got = self.attempt(self.leaf(slots=2, window=3))
        self.assert_waits(got, "all 2 run slots are held")
        self.assertFalse(self.slot_is_held(2))

    def test_the_wait_carries_the_tickets_place_and_estimate(self) -> None:
        self.hold(0, 1, 2)
        got = self.attempt(self.leaf())
        self.assertEqual(got, Waiting("all 3 run slots are held", 1, None))

    def test_a_wait_for_the_cpu_with_a_slot_free_has_the_estimate_of_a_free_slot(self) -> None:
        got = self.attempt(self.leaf(cpu=[Measured(20)]))
        self.assertEqual(got, Waiting("the CPU is 20% idle and a run needs 50%", 1, 0))


class TakeFailureTest(LeafCase):
    def test_a_take_that_finds_no_slot_after_the_checks_passed_waits_with_check_5s_reason(self) -> None:
        got = self.attempt(self.leaf(refuse_takes=1))
        self.assert_waits(got, "all 3 run slots are held")
        self.assertEqual(
            self.decisions.read(),
            LastDecision(protocol.DECISION_WAIT, "all 3 run slots are held", None, EPOCH + 1),
        )
        self.assertFalse(self.exists(".last-start"))
        self.assertFalse(self.exists(".owner"))

    def test_a_take_that_finds_no_slot_counts_the_brokers_slots_and_not_the_window(self) -> None:
        # c = 2 and N = 3, with nothing held: the checks pass, and the take is refused.
        got = self.attempt(self.leaf(slots=2, window=3, refuse_takes=1))
        self.assert_waits(got, "all 2 run slots are held")
        self.assertEqual(
            self.decisions.read(),
            LastDecision(protocol.DECISION_WAIT, "all 2 run slots are held", None, EPOCH + 1),
        )

    def test_the_same_leaf_admits_at_its_next_attempt_once_the_take_succeeds(self) -> None:
        leaf = self.leaf(refuse_takes=1)
        ticket = self.enter(leaf)
        self.assertIsInstance(self.attempt(leaf, ticket), Waiting)
        self.assertIsInstance(self.attempt(leaf, ticket), Admitted)

    def test_the_ticket_keeps_its_place_at_the_front_and_grants_nothing_on_a_failed_take(self) -> None:
        leaf = self.leaf(refuse_takes=1)
        ticket = self.enter(leaf)
        got = self.attempt(leaf, ticket)
        self.assertEqual(got, Waiting("all 3 run slots are held", 1, 0))
        self.assertEqual(self.record_of(ticket), ticket.record)
        self.assertEqual(self.history.read().grants, ())

    def test_a_decision_record_that_cannot_be_written_releases_the_slot_and_leaves_no_family_record(
        self,
    ) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        os.makedirs(self.decisions.path)  # a directory where the record goes
        with self.assertRaises(StateError):
            leaf.attempt(ticket)
        self.assertFalse(self.slot_is_held(0))
        self.assertFalse(self.exists(".last-start"))
        self.assertFalse(self.exists(".owner"))

    def test_an_owner_record_that_cannot_be_written_releases_the_slot(self) -> None:
        os.makedirs(self.lock + ".owner")  # a directory where the record goes
        leaf = self.leaf()
        with self.assertRaises(FamilyError):
            leaf.attempt(self.enter(leaf))
        self.assertFalse(self.slot_is_held(0))

    def test_a_failing_attempt_lets_the_gate_go(self) -> None:
        os.makedirs(self.lock + ".owner")
        leaf = self.leaf()
        with self.assertRaises(FamilyError):
            leaf.attempt(self.enter(leaf))
        assert self.family is not None
        self.assertFalse(gate_is_held(self.family))

    def test_a_ticket_that_cannot_be_granted_releases_the_slot_and_records_nothing(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        with mock.patch.object(self.tickets, "record_grant", side_effect=StateError("cannot write the ticket")):
            with self.assertRaises(StateError):
                leaf.attempt(ticket)
        self.assertFalse(self.slot_is_held(0))
        self.assertEqual(self.history.read().grants, ())
        self.assertIsNone(self.decisions.read())
        self.assertFalse(self.exists(".last-start"))

    def test_a_history_that_cannot_be_read_stops_the_attempt_before_it_takes_a_slot(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        os.makedirs(self.history.path)  # a directory where the record goes
        with self.assertRaises(StateError) as caught:
            leaf.attempt(ticket)
        self.assertIn("history.json", str(caught.exception))
        self.assertFalse(self.slot_is_held(0))
        assert self.family is not None
        self.assertEqual(self.family.names(), ["probe_all"])


class AdvisoryHistoryTest(LeafCase):
    """The history only advises the order and the estimates, so a file that is not one does not stop a run."""

    def break_history(self, text: str = "[]") -> None:
        os.makedirs(self.state, exist_ok=True)
        with open(self.history.path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_a_history_that_is_not_ours_does_not_stop_an_attempt_that_is_admitted(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        self.break_history()
        got = self.attempt(leaf, ticket)
        self.assertIsInstance(got, Admitted)
        self.assertEqual(
            self.history.read(),
            History(grants=(Grant(EPOCH + 1, "batch", "/tmp/repo/.git", "session-1", EPOCH),), runs={}),
            "the grant replaced the file whole, which is a history again",
        )

    def test_a_history_that_is_not_ours_does_not_stop_an_attempt_that_waits_and_is_left_as_it_was(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        ticket = self.enter(leaf)
        self.break_history("not json")
        self.assert_waits(self.attempt(leaf, ticket), "the CPU is 10% idle and a run needs 50%")
        with open(self.history.path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "not json", "a read of it writes nothing")

    def test_the_queue_is_ordered_as_if_the_history_were_empty(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        first = self.enter(leaf)
        self.clock.advance(1)
        second = self.enter(leaf, dataclasses.replace(APPLICANT, session="session-2"))
        self.break_history("[]")
        self.assertEqual(
            [leaf.attempt(first).place, leaf.attempt(second).place], [1, 2]  # type: ignore[union-attr]
        )

    def test_the_length_of_a_run_is_recorded_over_a_history_that_is_not_ours(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        self.break_history('{"grants": 3, "runs": {}}')
        leaf.finish(ticket, 12)
        self.assertEqual(self.history.read(), History(grants=(), runs={"test": (12,)}))


class GrantTest(LeafCase):
    """An admission grants the ticket its slot, in its record and in the history."""

    def test_the_ticket_is_granted_the_slot_and_the_time_after_the_sample(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        got = self.attempt(leaf, ticket)
        self.assertEqual(got.ticket.record.slot, 0)  # type: ignore[attr-defined]
        self.assertEqual(got.ticket.record.granted, EPOCH + 1)  # type: ignore[attr-defined]
        self.assertEqual(self.record_of(ticket), got.ticket.record)  # type: ignore[attr-defined]

    def test_the_admitted_ticket_is_the_one_the_run_entered_with_and_holds_the_same_descriptor(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        got = self.attempt(leaf, ticket)
        self.assertEqual((got.ticket.fd, got.ticket.path), (ticket.fd, ticket.path))  # type: ignore[attr-defined]
        self.assertNotEqual(got.fd, ticket.fd)  # type: ignore[attr-defined]
        self.assertEqual(got.ticket.record, dataclasses.replace(ticket.record, slot=0, granted=EPOCH + 1))  # type: ignore[attr-defined]

    def test_the_grant_goes_into_the_history_with_the_tickets_class_project_session_and_arrival(self) -> None:
        leaf = self.leaf()
        applicant = dataclasses.replace(APPLICANT, klass=protocol.CLASS_INTERACTIVE, project="/p/.git", session="sx")
        ticket = self.enter(leaf, applicant)
        self.clock.advance(7)
        self.attempt(leaf, ticket)
        self.assertEqual(
            self.history.read().grants,
            (Grant(at=EPOCH + 8, klass="interactive", project="/p/.git", session="sx", arrived=EPOCH),),
        )

    def test_a_wait_grants_nothing(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        ticket = self.enter(leaf)
        self.attempt(leaf, ticket)
        self.assertEqual(self.history.read().grants, ())
        self.assertEqual(self.record_of(ticket), ticket.record)

    def test_the_grant_is_written_before_the_records_the_script_reads(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        assert self.family is not None
        order: List[str] = []

        def noting(owner: object, name: str, label: str) -> None:
            real: Callable[..., object] = getattr(owner, name)

            def note(*args: object) -> object:
                order.append(label)
                return real(*args)

            setattr(owner, name, note)

        noting(self.tickets, "record_grant", "ticket")
        noting(self.history, "add_grant", "history")
        noting(self.family, "write_last_start", "last-start")
        self.attempt(leaf, ticket)
        self.assertEqual(order, ["ticket", "history", "last-start"])


class SecondaryRecordsTest(LeafCase):
    """The decision before it, and what a waiter that is not first reads of it."""

    def test_a_last_decision_that_is_not_ours_does_not_stop_a_waiter_that_only_reads_it(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        first = self.enter(leaf)
        self.clock.advance(1)
        second = self.enter(leaf, dataclasses.replace(APPLICANT, session="session-2"))
        with open(self.decisions.path, "w", encoding="utf-8") as handle:
            handle.write("[]")
        got = leaf.attempt(second)
        self.assertEqual(got, Waiting("1 ahead in the queue", 2, 0))
        self.assertEqual(self.machine.cpu_calls, 0)
        leaf.attempt(first)  # the first waiter writes its own over the one that was not ours
        self.assertEqual(self.decisions.read().decision, protocol.DECISION_WAIT)  # type: ignore[union-attr]


class GateTest(LeafCase):
    def test_the_helper_that_checks_the_gate_tells_a_held_gate_from_a_free_one(self) -> None:
        # The assertions below that the gate was held mean nothing if the helper says held always.
        family = SpyFamily(self.lock, slots=3, window=3)
        self.assertFalse(gate_is_held(family))
        with family.gate():
            self.assertTrue(gate_is_held(family))
        self.assertFalse(gate_is_held(family))

    def test_the_probe_the_take_and_both_records_are_made_under_the_gate_in_order(self) -> None:
        self.attempt(self.leaf())
        assert self.family is not None
        self.assertEqual(
            self.family.names(),
            ["probe_all", "take_lowest_free", "write_last_start", "write_owner"],
        )
        self.assertTrue(self.family.every_call_held_the_gate())

    def test_the_gate_is_let_go_when_the_attempt_ends(self) -> None:
        self.attempt(self.leaf())
        assert self.family is not None
        self.assertFalse(gate_is_held(self.family))

    def test_a_waiter_that_passes_both_checks_takes_a_fresh_sample_inside_the_gate_every_attempt(
        self,
    ) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        ticket = self.enter(leaf)
        assert self.family is not None
        family = self.family
        inside: List[bool] = []
        self.machine.inside_sample = lambda: inside.append(gate_is_held(family))
        self.attempt(leaf, ticket)
        self.attempt(leaf, ticket)
        self.assertEqual(self.machine.cpu_calls, 2)
        self.assertEqual(inside, [True, True])

    def test_the_decision_record_is_written_under_the_gate_too(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        assert self.family is not None
        family = self.family
        held: List[bool] = []
        real = self.decisions.write

        def spy(record: LastDecision) -> None:
            held.append(gate_is_held(family))
            real(record)

        self.decisions.write = spy  # type: ignore[assignment]
        self.attempt(leaf)
        self.assertEqual(held, [True])

    def test_every_call_on_the_tickets_and_the_history_is_made_under_the_gate(self) -> None:
        leaf = self.leaf()
        assert self.family is not None
        family = self.family
        calls: List[Tuple[str, bool]] = []

        def spying(owner: object, name: str) -> None:
            real: Callable[..., object] = getattr(owner, name)

            def spy(*args: object) -> object:
                calls.append((name, gate_is_held(family)))
                return real(*args)

            setattr(owner, name, spy)

        for name in ("create", "scan", "record_poll", "record_grant"):
            spying(self.tickets, name)
        for name in ("read", "add_grant"):
            spying(self.history, name)
        ticket = self.enter(leaf)
        self.attempt(leaf, ticket)
        self.assertEqual(
            {name for name, _ in calls}, {"create", "scan", "read", "record_poll", "record_grant", "add_grant"}
        )
        self.assertTrue(all(held for _, held in calls), calls)

    def test_the_poll_is_stamped_before_the_records_are_read_so_a_ticket_is_never_passed_over_at_its_own_poll(
        self,
    ) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        order: List[str] = []

        def noting(owner: object, name: str) -> None:
            real: Callable[..., object] = getattr(owner, name)

            def note(*args: object) -> object:
                order.append(name)
                return real(*args)

            setattr(owner, name, note)

        noting(self.tickets, "record_poll")
        noting(self.tickets, "scan")
        self.clock.advance(1000)  # its client was silent for a long time
        self.attempt(leaf, ticket)
        self.assertEqual(order, ["record_poll", "scan"])

    def test_a_poll_that_cannot_be_written_stops_the_attempt_before_it_takes_a_slot(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        with mock.patch.object(self.tickets, "record_poll", side_effect=StateError("cannot write the ticket")):
            with self.assertRaises(StateError):
                leaf.attempt(ticket)
        self.assertFalse(self.slot_is_held(0))
        assert self.family is not None
        self.assertEqual(self.family.names(), ["probe_all"])
        self.assertFalse(gate_is_held(self.family))


class FinishTest(LeafCase):
    def test_the_length_of_a_run_is_recorded_under_the_kind_of_its_ticket_under_the_gate(self) -> None:
        leaf = self.leaf()
        got = self.attempt(leaf)
        assert self.family is not None
        family = self.family
        held: List[bool] = []
        real = self.history.add_run

        def spy(kind: str, seconds: int) -> None:
            held.append(gate_is_held(family))
            real(kind, seconds)

        self.history.add_run = spy  # type: ignore[assignment]
        leaf.finish(got.ticket, 42)  # type: ignore[attr-defined]
        self.assertEqual(held, [True])
        self.assertEqual(self.history.read().runs, {"test": (42,)})

    def test_the_kind_of_the_ticket_is_the_kind_recorded(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, dataclasses.replace(APPLICANT, kind="drive-start"))
        leaf.finish(ticket, 9)
        self.assertEqual(self.history.read().runs, {"drive-start": (9,)})

    def test_a_history_that_cannot_be_read_is_a_state_error(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        os.makedirs(self.history.path)  # a directory where the record goes
        with self.assertRaises(StateError):
            leaf.finish(ticket, 1)

    def test_the_gate_is_let_go_when_it_fails(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        os.makedirs(self.history.path)
        with self.assertRaises(StateError):
            leaf.finish(ticket, 1)
        assert self.family is not None
        self.assertFalse(gate_is_held(self.family))


class ConstructionTest(LeafCase):
    """The family is the one source of the slot count and the window, so the two cannot disagree."""

    def test_the_rules_take_the_slots_and_the_window_of_the_family_and_the_two_settings_given(self) -> None:
        leaf = self.leaf(slots=2, window=3, settle=45, min_idle=60)
        self.assertEqual(
            leaf.rules, Rules(slots=2, window=3, settle_seconds=45, min_idle_percent=60)
        )


def a_record(identifier: str, **changes: object) -> TicketRecord:
    base = TicketRecord(
        id=identifier,
        klass=protocol.CLASS_BATCH,
        kind="test",
        session="s",
        project="/p/.git",
        cwd="/p",
        command=("true",),
        device=None,
        needs_slot=True,
        arrived=EPOCH - 100,
        polled=EPOCH - 100,
        slot=None,
        granted=None,
    )
    return dataclasses.replace(base, **changes)


class QueueOfTest(unittest.TestCase):
    """What the core reads of the records: the live, readable tickets that wait, and each slot's holder."""

    HELD = (True, True, False)

    def queue(self, *seen: Seen, held: Tuple[bool, ...] = HELD, history: Optional[History] = None) -> Queue:
        return queue_of(seen, history or History(grants=(), runs={}), held, EPOCH)

    def test_a_live_ticket_that_waits_is_queued_with_what_the_order_reads(self) -> None:
        got = self.queue(Seen("a" * 12, True, a_record("a" * 12, arrived=EPOCH - 7, polled=EPOCH - 2, kind="odd")))
        self.assertEqual(
            got.waiting, (Queued("a" * 12, protocol.CLASS_BATCH, "odd", "s", "/p/.git", EPOCH - 7, EPOCH - 2),)
        )

    def test_a_dead_ticket_and_an_unreadable_one_are_not_queued(self) -> None:
        got = self.queue(
            Seen("a" * 12, False, a_record("a" * 12)),
            Seen("b" * 12, True, Unreadable("is not JSON")),
        )
        self.assertEqual((got.waiting, dict(got.holders)), ((), {}))

    def test_a_ticket_that_needs_no_slot_is_queued_as_one_that_needs_none_and_the_core_places_it_nowhere(self) -> None:
        got = self.queue(Seen("a" * 12, True, a_record("a" * 12, needs_slot=False)))
        self.assertEqual(
            got.waiting,
            (Queued("a" * 12, protocol.CLASS_BATCH, "test", "s", "/p/.git", EPOCH - 100, EPOCH - 100, None, False),),
        )

    def test_the_device_a_ticket_names_goes_to_the_core_with_it(self) -> None:
        got = self.queue(Seen("a" * 12, True, a_record("a" * 12, device="the-device")))
        self.assertEqual([(t.id, t.device, t.needs_slot) for t in got.waiting], [("a" * 12, "the-device", True)])

    def test_a_granted_live_ticket_holds_its_slot_for_the_time_since_its_grant_and_names_itself(self) -> None:
        granted = a_record("c" * 12, slot=1, granted=EPOCH - 40, kind="drive")
        got = self.queue(Seen("c" * 12, True, granted))
        self.assertEqual(got.waiting, ())
        self.assertEqual(dict(got.holders), {1: Holder("drive", 40, "c" * 12)})

    def test_a_grant_in_the_future_of_the_clock_has_held_its_slot_for_no_time(self) -> None:
        got = self.queue(Seen("c" * 12, True, a_record("c" * 12, slot=0, granted=EPOCH + 5)))
        self.assertEqual(dict(got.holders), {0: Holder("test", 0, "c" * 12)})

    def test_a_granted_ticket_of_a_slot_beyond_the_window_holds_nothing_the_core_sees(self) -> None:
        got = self.queue(Seen("c" * 12, True, a_record("c" * 12, slot=5, granted=EPOCH - 1)))
        self.assertEqual(dict(got.holders), {})

    def test_the_history_goes_to_the_core_whole(self) -> None:
        history = History(grants=(Grant(EPOCH - 5, "batch", "/p/.git", "s", EPOCH - 9),), runs={"test": (1, 2, 3)})
        got = self.queue(history=history)
        self.assertEqual((got.grants, dict(got.runs)), (history.grants, {"test": (1, 2, 3)}))


if __name__ == "__main__":
    unittest.main()
