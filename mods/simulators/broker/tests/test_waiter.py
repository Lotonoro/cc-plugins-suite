"""Tests for the waiter: the waiting lines, the poll, the repeats and the timeout of section 5.1.

The waiter runs on the real take-time leaf and a real family in a scratch directory, with a fake
clock and a fake machine, so an hour of waiting takes no time. Other runs are real processes
holding real flocks, with owner records written as the script writes them. The waiter's own ticket
is a real record in the scratch state directory.
"""

from __future__ import annotations

import dataclasses
import io
import os
import subprocess
import unittest
from typing import Any, Callable, Dict, List, Optional, Union
from unittest import mock

from broker import protocol
from broker.decisions import DecisionStore
from broker.errors import StateError
from broker.family import Family
from broker.history import HistoryStore
from broker.leaf import Admitted, Cleared, TakeTimeLeaf, Waiting
from broker.leases import Lease, LeaseStore
from broker.places import PlaceStore
from broker.policy import Holding, Measured, Sample
from broker.tests.support import (
    EPOCH,
    FakeClock,
    FakeMachine,
    SpyFamily,
    gate_is_held,
    hold_in_another_process,
    scratch_dir,
)
from broker.tickets import Applicant, TicketStore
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
ALL_HELD = "all 3 run slots are held"
BUSY = "the CPU is 10% idle and a run needs 50%"
HOLDER_LINES = [
    "  pid=4000 slot=0 cwd=/tmp/work started=2026-11-25T14:00:11 command=xcodebuild test",
    "  pid=4001 slot=1 cwd=/tmp/work started=2026-11-25T14:01:11 command=xcodebuild test",
    "  pid=4002 slot=2 cwd=/tmp/work started=2026-11-25T14:02:11 command=xcodebuild test",
]

Children = List["subprocess.Popen[str]"]


class WaiterCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.lock = os.path.join(self.dir, "lock")
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.err = io.StringIO()
        self.decisions = DecisionStore(self.state)
        self.tickets = TicketStore(self.state)
        self.history = HistoryStore(self.state)

    def waiter(
        self,
        timing: Timing = Timing(),
        notice: Optional[str] = None,
        refuse_takes: int = 0,
        cpu: Optional[List[Sample]] = None,
        slots: int = 3,
        after_first_attempt: Optional[Callable[[], None]] = None,
        leases: Optional[LeaseStore] = None,
        keep_waiting: Optional[Callable[[Waiting], bool]] = None,
        wait_limit: Optional[int] = None,
        places: Optional[PlaceStore] = None,
    ) -> Waiter:
        if cpu is not None:
            self.machine.cpu = tuple(cpu)
        family = SpyFamily(self.lock, slots=slots, window=slots, refuse_takes=refuse_takes)
        leaf = TakeTimeLeaf(
            family, 90, 50, self.machine, self.clock, self.decisions, self.tickets, self.history, leases, places
        )
        return Waiter(leaf, self.clock, self.err, timing, notice, after_first_attempt, keep_waiting, wait_limit)

    def hold_all_slots(self) -> Children:
        """Three other runs, each holding a slot and with an owner record, as the script's runs do."""
        children = []
        for slot in range(3):
            path = self.lock if slot == 0 else f"{self.lock}.{slot}"
            with open(path + ".owner", "w", encoding="utf-8") as handle:
                handle.write(HOLDER_LINES[slot].strip() + "\n")
            children.append(hold_in_another_process(self, path))
        return children

    def free_after_sleeps(self, children: Children, sleeps: int) -> None:
        """Ends the other runs, and so frees their slots, during the waiter's `sleeps`th sleep."""

        def free(count: int) -> None:
            if count == sleeps:
                for child in children:
                    child.kill()
                    child.wait()  # the slot's flock is gone once the process is

        self.clock.on_sleep = free

    def lines(self) -> List[str]:
        return self.err.getvalue().splitlines()

    def wait(self, waiter: Waiter, applicant: Applicant = APPLICANT) -> Union[Admitted, Cleared, GaveUp]:
        got = waiter.wait(applicant)
        if isinstance(got, Admitted):
            self.addCleanup(self.close_quietly, got.fd)
            self.addCleanup(self.close_quietly, got.ticket.fd)
        if isinstance(got, Cleared):
            self.addCleanup(self.close_quietly, got.ticket.fd)
        return got

    def close_quietly(self, fd: int) -> None:
        try:
            os.close(fd)
        except OSError:
            pass  # the test closed it already

    def ticket_line(self, place: int, estimate: str) -> str:
        """The line the run of `APPLICANT` prints about its ticket."""
        (mine,) = [s for s in self.tickets.scan() if getattr(s.record, "session", None) == APPLICANT.session]
        return f"sim-lock: ticket {mine.id}: place {place}, {estimate}"


class FirstAttemptTest(WaiterCase):
    def test_a_run_admitted_at_its_first_attempt_prints_nothing_and_never_sleeps(self) -> None:
        got = self.wait(self.waiter(notice="a note"))
        self.assertIsInstance(got, Admitted)
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(self.clock.sleeps, [])


class FirstFailedAttemptTest(WaiterCase):
    def waiting_run(self, notice: Optional[str] = None) -> Waiter:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=1)
        return self.waiter(notice=notice)

    def test_the_waiting_line_names_the_reason_and_ends_with_running_now(self) -> None:
        self.wait(self.waiting_run())
        self.assertEqual(
            self.lines()[0],
            "sim-lock: waiting for a simulator run slot: all 3 run slots are held; running now:",
        )

    def test_the_holders_follow_the_line_each_indented_two_spaces_in_slot_order(self) -> None:
        self.wait(self.waiting_run())
        self.assertEqual(self.lines()[1:4], HOLDER_LINES)

    def test_the_holders_are_listed_once_not_at_each_failed_attempt(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=4)
        self.wait(self.waiter())
        self.assertEqual(self.clock.sleeps, [10, 10, 10, 10])
        self.assertEqual(self.lines()[1:4], HOLDER_LINES)
        self.assertEqual(sum(line.startswith("sim-lock: waiting") for line in self.lines()), 1)

    def test_a_notice_comes_once_before_the_waiting_line(self) -> None:
        self.wait(self.waiting_run(notice="sim-lock: a note"))
        self.assertEqual(self.lines()[0], "sim-lock: a note")
        self.assertTrue(self.lines()[1].startswith("sim-lock: waiting for a simulator run slot"))
        self.assertEqual(self.err.getvalue().count("a note"), 1)

    def test_the_first_failed_attempt_prints_the_waiting_line_and_never_a_repeat(self) -> None:
        # A sample takes 5 s of the fake clock and the repeat mark is 1 s, so the first reading is
        # past the mark; the waiting line and a repeat are alternatives, and the repeat is the next.
        self.machine.sample_seconds = 5
        self.wait(self.waiter(timing=Timing(10, 20, 1), cpu=[Measured(10)]))
        self.assertEqual(
            self.lines(),
            [
                f"sim-lock: waiting for a simulator run slot: {BUSY}; running now:",
                self.ticket_line(1, "a slot is free"),
                f"sim-lock: still waiting after 20s: {BUSY}",
                f"sim-lock: gave up after 20s: {BUSY}",
            ],
        )


class TicketLineTest(WaiterCase):
    """After the holders, once, a run says its ticket, its place and what it can say of the wait."""

    def test_the_ticket_line_is_the_last_of_the_lines_of_the_first_failed_attempt(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=1)
        self.wait(self.waiter())
        self.assertEqual(len(self.lines()), 5)
        self.assertEqual(self.lines()[4], self.ticket_line(1, "no estimate yet"))

    def test_the_ticket_line_names_a_twelve_digit_identifier_and_the_place(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=1)
        self.wait(self.waiter())
        self.assertRegex(self.lines()[4], r"^sim-lock: ticket [0-9a-f]{12}: place 1, no estimate yet$")

    def test_it_is_printed_once_whatever_the_number_of_failed_attempts(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=4)
        self.wait(self.waiter())
        self.assertEqual(sum(line.startswith("sim-lock: ticket") for line in self.lines()), 1)

    def test_it_is_printed_by_the_first_attempt_before_the_first_sleep(self) -> None:
        self.hold_all_slots()
        before_the_first_poll: List[str] = []
        self.clock.on_sleep = lambda count: before_the_first_poll.extend(self.lines()) if count == 1 else None
        self.wait(self.waiter(timing=Timing(10, 10, 0)))
        self.assertIn(self.ticket_line(1, "no estimate yet"), before_the_first_poll)

    def test_a_slot_the_script_holds_leaves_no_estimate(self) -> None:
        self.hold_all_slots()
        self.wait(self.waiter(timing=Timing(10, 10, 0)))
        self.assertIn(self.ticket_line(1, "no estimate yet"), self.lines())

    def test_a_wait_for_the_cpu_with_a_slot_free_says_a_slot_is_free(self) -> None:
        self.wait(self.waiter(timing=Timing(10, 10, 0), cpu=[Measured(10)]))
        self.assertIn(self.ticket_line(1, "a slot is free"), self.lines())

    def hold_the_only_slot_for(self, seconds: int) -> None:
        """The only slot, held by a broker run of the kind `test` that was granted it `seconds` ago, of
        a kind that has run three times for 100 seconds."""
        family = Family(self.lock, slots=1, window=1)
        holder = self.tickets.create(dataclasses.replace(APPLICANT, session="other"), EPOCH - seconds - 10)
        self.addCleanup(os.close, holder.fd)
        with family.gate():
            taken = family.take_lowest_free()
        assert taken is not None
        self.addCleanup(os.close, taken[1])
        self.tickets.record_grant(holder, taken[0], EPOCH - seconds)
        for _ in range(3):
            self.history.add_run("test", 100)

    def test_an_estimate_is_said_in_minutes_and_seconds(self) -> None:
        # The holder has had the slot for 40 seconds of the 100 its kind lasts: this run waits about a minute.
        self.hold_the_only_slot_for(40)
        self.wait(self.waiter(timing=Timing(10, 10, 0), slots=1))
        self.assertIn(self.ticket_line(1, "about 1m00s to wait"), self.lines())

    def test_a_holder_that_has_run_past_its_kinds_median_is_said_to_be_due_any_moment_now(self) -> None:
        # Every slot is held, so no slot is free: the line says the holder is late, not that a slot is free.
        self.hold_the_only_slot_for(150)
        self.wait(self.waiter(timing=Timing(10, 10, 0), slots=1))
        self.assertIn(self.ticket_line(1, "any moment now"), self.lines())
        self.assertNotIn(self.ticket_line(1, "a slot is free"), self.lines())

    def test_a_holder_that_has_run_exactly_its_kinds_median_is_due_any_moment_now(self) -> None:
        self.hold_the_only_slot_for(100)
        self.wait(self.waiter(timing=Timing(10, 10, 0), slots=1))
        self.assertIn(self.ticket_line(1, "any moment now"), self.lines())

    def test_a_holder_a_second_short_of_its_kinds_median_is_a_second_to_wait(self) -> None:
        self.hold_the_only_slot_for(99)
        self.wait(self.waiter(timing=Timing(10, 10, 0), slots=1))
        self.assertIn(self.ticket_line(1, "about 1s to wait"), self.lines())

    def test_a_run_behind_another_says_its_place_and_that_one_is_ahead(self) -> None:
        # Another run's ticket, made first and held by this process, is ahead in the queue.
        family = Family(self.lock, slots=3, window=3)
        ahead = TakeTimeLeaf(family, 90, 50, self.machine, self.clock, self.decisions, self.tickets, self.history)
        other = ahead.enter(dataclasses.replace(APPLICANT, session="other"))
        self.addCleanup(os.close, other.fd)
        self.clock.advance(1)
        got = self.wait(self.waiter(timing=Timing(10, 10, 0)))
        self.assertIsInstance(got, GaveUp)
        ours = [s for s in self.tickets.scan() if s.id != other.record.id]
        (mine,) = ours
        self.assertEqual(
            self.lines()[:2],
            [
                "sim-lock: waiting for a simulator run slot: 1 ahead in the queue; running now:",
                f"sim-lock: ticket {mine.id}: place 2, a slot is free",
            ],
        )


class TicketLifeTest(WaiterCase):
    """The waiter holds the ticket while it waits, and lets it go unless it was admitted."""

    def live(self) -> List[bool]:
        return [seen.alive for seen in self.tickets.scan()]

    def test_a_run_that_is_admitted_keeps_its_ticket_alive_and_granted(self) -> None:
        got = self.wait(self.waiter())
        self.assertIsInstance(got, Admitted)
        self.assertEqual(self.live(), [True])
        self.assertEqual((got.ticket.record.slot, got.ticket.record.granted), (0, EPOCH + 1))  # type: ignore[union-attr]

    def test_a_run_that_gave_up_lets_its_ticket_go_and_the_record_stays(self) -> None:
        self.hold_all_slots()
        got = self.wait(self.waiter(timing=Timing(10, 20, 0)))
        self.assertIsInstance(got, GaveUp)
        self.assertEqual(self.live(), [False])
        (seen,) = self.tickets.scan()
        self.assertTrue(os.path.exists(os.path.join(self.state, "tickets", seen.id + ".json")))

    def test_an_interrupted_wait_lets_its_ticket_go(self) -> None:
        self.hold_all_slots()

        def interrupt(count: int) -> None:
            raise KeyboardInterrupt

        self.clock.on_sleep = interrupt
        with self.assertRaises(KeyboardInterrupt):
            self.wait(self.waiter())
        self.assertEqual(self.live(), [False])

    def test_a_wait_that_fails_lets_its_ticket_go(self) -> None:
        waiter = self.waiter()
        with mock.patch.object(waiter.leaf, "attempt", side_effect=StateError("a record is broken")):
            with self.assertRaises(StateError):
                self.wait(waiter)
        self.assertEqual(self.live(), [False])

    def test_the_ticket_is_made_once_for_all_the_attempts(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=3)
        self.wait(self.waiter())
        self.assertEqual(len(self.tickets.scan()), 1)

    def test_a_ticket_that_cannot_be_made_is_the_runs_failure(self) -> None:
        os.makedirs(self.state)
        with open(os.path.join(self.state, "tickets"), "w", encoding="utf-8") as handle:
            handle.write("in the way")
        with self.assertRaises(StateError):
            self.wait(self.waiter())


class FinishTest(WaiterCase):
    def test_the_length_of_the_run_is_the_time_since_the_grant_recorded_under_its_kind(self) -> None:
        waiter = self.waiter()
        got = self.wait(waiter)
        assert isinstance(got, Admitted)
        self.clock.advance(37)
        waiter.finish(got)
        self.assertEqual(self.history.read().runs, {"test": (37,)})
        self.assertEqual(self.err.getvalue(), "")

    def test_a_length_that_cannot_be_recorded_is_said_and_costs_the_run_nothing(self) -> None:
        waiter = self.waiter()
        got = self.wait(waiter)
        assert isinstance(got, Admitted)
        os.unlink(self.history.path)  # the grant made it
        os.makedirs(self.history.path)  # a directory where the record goes
        waiter.finish(got)
        self.assertEqual(
            self.lines(),
            [f"sim-lock: the length of the run was not recorded: cannot read {self.history.path}: Is a directory"],
        )

    def test_a_history_that_is_not_ours_does_not_stop_the_length_being_recorded(self) -> None:
        waiter = self.waiter()
        got = self.wait(waiter)
        assert isinstance(got, Admitted)
        with open(self.history.path, "w", encoding="utf-8") as handle:
            handle.write("[]")
        self.clock.advance(5)
        waiter.finish(got)
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(self.history.read().runs, {"test": (5,)})


class PollTest(WaiterCase):
    def test_a_failed_attempt_is_followed_by_a_sleep_of_the_poll_time(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=2)
        self.wait(self.waiter())
        self.assertEqual(self.clock.sleeps, [protocol.POLL_SECONDS] * 2)

    def test_a_run_waits_until_the_slots_free_and_is_then_admitted_to_the_lowest(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=3)
        got = self.wait(self.waiter())
        self.assertIsInstance(got, Admitted)
        self.assertEqual(got.slot, 0)  # type: ignore[union-attr]
        self.assertEqual(self.clock.sleeps, [10, 10, 10])


class RepeatTest(WaiterCase):
    def test_the_first_repeat_is_at_the_status_mark_and_the_next_one_status_seconds_after_it(
        self,
    ) -> None:
        self.hold_all_slots()
        self.wait(self.waiter(timing=Timing(10, 700, 300)))
        repeats = [line for line in self.lines() if "still waiting" in line]
        self.assertEqual(
            repeats,
            [
                f"sim-lock: still waiting after 300s: {ALL_HELD}",
                f"sim-lock: still waiting after 600s: {ALL_HELD}",
            ],
        )

    def test_the_time_an_attempt_takes_counts_toward_the_repeats_and_moves_each_mark(self) -> None:
        # A failed attempt takes a second of sampling and the poll is ten, so the readings are
        # 1, 12, 23, ...: the first at or past 300 is 309, and the next mark is 309 + 300.
        self.wait(self.waiter(timing=Timing(10, 700, 300), cpu=[Measured(10)]))
        repeats = [line for line in self.lines() if "still waiting" in line]
        self.assertEqual(
            repeats,
            [
                f"sim-lock: still waiting after 309s: {BUSY}",
                f"sim-lock: still waiting after 617s: {BUSY}",
            ],
        )

    def test_a_status_time_of_zero_prints_no_repeats(self) -> None:
        self.hold_all_slots()
        self.wait(self.waiter(timing=Timing(10, 1000, 0)))
        self.assertEqual(sum("still waiting" in line for line in self.lines()), 0)
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 1000s: {ALL_HELD}")


class TimeoutTest(WaiterCase):
    def test_the_wait_ends_with_a_gave_up_line_and_returns_the_reading_and_the_reason(self) -> None:
        self.hold_all_slots()
        got = self.wait(self.waiter(timing=Timing(10, 100, 0)))
        self.assertEqual(got, GaveUp(100, ALL_HELD))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 100s: {ALL_HELD}")

    def test_the_number_in_the_last_line_is_the_first_reading_at_or_past_the_timeout(self) -> None:
        # Readings of 1, 12, 23, ...: the first at or past 3600 is 3609, not 3600.
        got = self.wait(self.waiter(cpu=[Measured(10)]))
        self.assertEqual(got, GaveUp(3609, BUSY))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 3609s: {BUSY}")

    def test_the_timeout_is_tested_after_the_repeat_on_the_same_attempt(self) -> None:
        # With every slot held an attempt takes no time: the readings are 0, 10, ..., 3600, and
        # the one that reaches the timeout is at a repeat mark too.
        self.hold_all_slots()
        got = self.wait(self.waiter())
        self.assertEqual(got, GaveUp(3600, ALL_HELD))
        self.assertEqual(
            self.lines()[-2:],
            [
                f"sim-lock: still waiting after 3600s: {ALL_HELD}",
                f"sim-lock: gave up after 3600s: {ALL_HELD}",
            ],
        )
        self.assertEqual(sum("still waiting" in line for line in self.lines()), 12)

    def test_the_default_timing_is_the_scripts_constants(self) -> None:
        self.assertEqual(Timing(), Timing(poll_seconds=10, timeout_seconds=3600, status_seconds=300))

    def test_a_timed_out_wait_takes_no_slot_and_writes_no_family_record(self) -> None:
        got = self.wait(self.waiter(timing=Timing(10, 30, 0), cpu=[Measured(10)]))
        self.assertIsInstance(got, GaveUp)
        self.assertFalse(os.path.exists(self.lock + ".owner"))
        self.assertFalse(os.path.exists(self.lock + ".last-start"))


class TakeTimeCheckTest(WaiterCase):
    def test_a_run_whose_take_time_check_fails_keeps_waiting_and_starts_once_it_passes(self) -> None:
        got = self.wait(self.waiter(refuse_takes=2))
        self.assertIsInstance(got, Admitted)
        self.assertEqual(self.clock.sleeps, [10, 10])
        self.assertEqual(
            self.lines(),
            [
                f"sim-lock: waiting for a simulator run slot: {ALL_HELD}; running now:",
                self.ticket_line(1, "a slot is free"),
            ],
        )

    def test_the_same_ticket_is_the_one_that_is_granted_after_the_failed_takes(self) -> None:
        got = self.wait(self.waiter(refuse_takes=2))
        (seen,) = self.tickets.scan()
        self.assertEqual(got.ticket.record.id, seen.id)  # type: ignore[union-attr]


class AfterTheFirstAttemptTest(WaiterCase):
    """The hook a client gives the waiter to start its sweep: once, after the first attempt's outcome."""

    def hook(self) -> Callable[[], None]:
        """A hook that notes what the waiter had done when it was called."""
        self.noted: List[Dict[str, Any]] = []

        def note() -> None:
            family = Family(self.lock, slots=3, window=3)
            self.noted.append(
                {
                    "lines": self.lines(),
                    "sleeps": list(self.clock.sleeps),
                    "tickets": [seen.alive for seen in self.tickets.scan()],
                    "gate_held": gate_is_held(family),
                    "slot_zero_held": family.probe(0),
                }
            )

        return note

    def test_a_run_admitted_at_its_first_attempt_calls_it_once_after_its_slot_is_taken_and_with_no_gate_held(self) -> None:
        got = self.wait(self.waiter(after_first_attempt=self.hook()))
        self.assertIsInstance(got, Admitted)
        (noted,) = self.noted
        self.assertEqual((noted["lines"], noted["sleeps"], noted["tickets"]), ([], [], [True]))
        self.assertEqual((noted["gate_held"], noted["slot_zero_held"]), (False, True))
        self.assertEqual(self.err.getvalue(), "")

    def test_a_run_that_waits_calls_it_once_after_its_first_lines_and_before_its_first_sleep(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=3)
        got = self.wait(self.waiter(after_first_attempt=self.hook()))
        self.assertIsInstance(got, Admitted)
        (noted,) = self.noted
        self.assertEqual(noted["sleeps"], [])
        self.assertEqual(len(noted["lines"]), 1 + 3 + 1)  # the waiting line, three holders, the ticket line
        self.assertTrue(noted["lines"][-1].startswith("sim-lock: ticket "))
        self.assertFalse(noted["gate_held"])
        self.assertEqual(self.clock.sleeps, [10, 10, 10])

    def test_it_is_called_after_the_first_attempt_whatever_its_outcome_and_not_after_a_later_one(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=2)
        self.wait(self.waiter(after_first_attempt=self.hook()))
        self.assertEqual(len(self.noted), 1)

    def test_a_run_that_gives_up_has_called_it_once(self) -> None:
        got = self.wait(self.waiter(timing=Timing(10, 30, 0), cpu=[Measured(10)], after_first_attempt=self.hook()))
        self.assertIsInstance(got, GaveUp)
        self.assertEqual(len(self.noted), 1)

    def test_no_hook_is_no_call_and_changes_nothing_a_waiter_does(self) -> None:
        self.free_after_sleeps(self.hold_all_slots(), sleeps=1)
        got = self.wait(self.waiter())
        self.assertIsInstance(got, Admitted)
        self.assertEqual(self.clock.sleeps, [10])


DEVICE = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
BOOT = ("xcrun", "simctl", "bootstatus", DEVICE, "-b")
ATTACH = dataclasses.replace(
    APPLICANT,
    klass=protocol.CLASS_INTERACTIVE,
    kind=protocol.KIND_STARTUP,
    session="attacher",
    command=BOOT,
    device=DEVICE,
)
BOOTED = dataclasses.replace(ATTACH, needs_slot=False)
HELD = f"the device is held by session holder until {EPOCH + 600}"


class DeviceWaitCase(WaiterCase):
    def setUp(self) -> None:
        super().setUp()
        self.leases = LeaseStore(self.state, self.clock)

    def hold_device(self, deadline: int = EPOCH + 600) -> Lease:
        held = Lease(DEVICE, "a" * 12, "holder", "/p", BOOT, deadline, protocol.DISPOSITION_SHUTDOWN)
        self.leases.write(held)
        return held

    def alive(self) -> List[bool]:
        return [seen.alive for seen in self.tickets.scan()]

    def clear_at_sleep(self, held: Lease, sleeps: int) -> None:
        """Clears the lease during the waiter's `sleeps`th sleep, as the end of a lease does."""

        def clear(count: int) -> None:
            if count == sleeps:
                self.leases.clear(held)

        self.clock.on_sleep = clear


class DeviceWaitTest(DeviceWaitCase):
    """A ticket that waits for a device is in no place, and says so, and lists no holders of slots."""

    def test_a_ticket_that_needs_no_slot_and_waits_for_no_device_is_cleared_and_prints_nothing(self) -> None:
        got = self.wait(self.waiter(leases=self.leases), BOOTED)
        self.assertIsInstance(got, Cleared)
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(self.alive(), [True])  # its ticket stays alive, for the caller to close

    def test_the_hook_after_the_first_attempt_is_called_once_for_a_ticket_that_is_cleared(self) -> None:
        calls: List[int] = []
        self.wait(self.waiter(leases=self.leases, after_first_attempt=lambda: calls.append(1)), BOOTED)
        self.assertEqual(calls, [1])

    def test_a_ticket_that_waits_for_a_held_device_says_what_it_waits_for_and_that_it_has_no_place(self) -> None:
        self.hold_device()
        got = self.wait(self.waiter(timing=Timing(10, 25, 0), leases=self.leases), BOOTED)
        self.assertEqual(got, GaveUp(30, HELD))
        (mine,) = self.tickets.scan()
        self.assertEqual(
            self.lines(),
            [
                f"sim-lock: waiting: {HELD}",
                f"sim-lock: ticket {mine.id}: no place in the queue while the device is held",
                f"sim-lock: gave up after 30s: {HELD}",
            ],
        )

    def test_it_lists_no_holders_of_slots_for_it_waits_for_none_though_every_slot_is_held(self) -> None:
        self.hold_all_slots()
        self.hold_device()
        self.wait(self.waiter(timing=Timing(10, 10, 0), leases=self.leases), ATTACH)
        self.assertEqual([line.startswith("sim-lock: ") for line in self.lines()], [True, True, True])
        self.assertEqual(self.lines()[0], f"sim-lock: waiting: {HELD}")

    def test_it_is_cleared_at_its_poll_after_the_lease_is_gone_and_says_nothing_more(self) -> None:
        self.clear_at_sleep(self.hold_device(), 2)
        got = self.wait(self.waiter(leases=self.leases), BOOTED)
        self.assertIsInstance(got, Cleared)
        self.assertEqual(self.clock.sleeps, [10, 10])
        self.assertEqual(len(self.lines()), 2)  # the waiting line and the ticket line

    def test_it_is_admitted_with_a_slot_once_the_lease_is_gone_when_it_needs_one(self) -> None:
        self.clear_at_sleep(self.hold_device(), 1)
        got = self.wait(self.waiter(leases=self.leases), ATTACH)
        self.assertIsInstance(got, Admitted)
        self.assertEqual(got.slot, 0)  # type: ignore[union-attr]

    def test_a_ticket_that_waits_for_a_slot_after_its_device_is_free_says_so_in_the_lines_of_a_slot(self) -> None:
        self.clear_at_sleep(self.hold_device(), 1)
        self.hold_all_slots()
        self.wait(self.waiter(timing=Timing(10, 25, 5), leases=self.leases), ATTACH)
        self.assertEqual(self.lines()[0], f"sim-lock: waiting: {HELD}")
        self.assertIn(f"sim-lock: still waiting after 10s: {ALL_HELD}", self.lines())
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 30s: {ALL_HELD}")


class KeepWaitingTest(DeviceWaitCase):
    """The hook a client gives the waiter to end a wait that must not go on: asked after each failed attempt."""

    def keeper(self, go_on: int = 0) -> Callable[[Waiting], bool]:
        """A hook that notes what it was asked, and when, and says to go on for the first `go_on` times."""
        self.asked: List[Waiting] = []
        self.times: List[int] = []

        def keep(waiting: Waiting) -> bool:
            self.asked.append(waiting)
            self.times.append(self.clock.now() - EPOCH)
            return len(self.asked) <= go_on

        return keep

    def test_it_is_asked_after_each_failed_attempt_with_what_the_attempt_said_and_what_holds_the_device(self) -> None:
        self.hold_device()
        got = self.wait(self.waiter(leases=self.leases, keep_waiting=self.keeper(go_on=2)), BOOTED)
        self.assertEqual(got, GaveUp(20, HELD))
        self.assertEqual(self.times, [0, 10, 20])
        self.assertEqual([w.reason for w in self.asked], [HELD, HELD, HELD])
        self.assertEqual({w.holding for w in self.asked}, {Holding("holder", EPOCH + 600)})
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 20s: {HELD}")

    def test_it_is_asked_after_the_lines_and_the_hook_of_the_first_attempt(self) -> None:
        self.hold_device()
        order: List[str] = []

        def first() -> None:
            order.append(f"first after {len(self.lines())} lines")

        def keep(waiting: Waiting) -> bool:
            order.append("keep")
            return False

        self.wait(self.waiter(leases=self.leases, after_first_attempt=first, keep_waiting=keep), BOOTED)
        self.assertEqual(order, ["first after 2 lines", "keep"])

    def test_a_wait_it_ended_lets_the_ticket_go_as_a_wait_that_timed_out_does(self) -> None:
        self.hold_device()
        got = self.wait(self.waiter(leases=self.leases, keep_waiting=self.keeper()), BOOTED)
        self.assertEqual(got, GaveUp(0, HELD))
        self.assertEqual(self.alive(), [False])

    def test_the_timeout_ends_the_wait_whatever_it_says(self) -> None:
        self.hold_device()
        keep = self.keeper(go_on=100)
        got = self.wait(self.waiter(timing=Timing(10, 25, 0), leases=self.leases, keep_waiting=keep), BOOTED)
        self.assertEqual(got, GaveUp(30, HELD))
        self.assertEqual(self.times, [0, 10, 20, 30])

    def test_it_is_not_asked_when_the_ticket_is_admitted(self) -> None:
        keep = self.keeper(go_on=100)
        self.assertIsInstance(self.wait(self.waiter(leases=self.leases, keep_waiting=keep), ATTACH), Admitted)
        self.assertEqual(self.asked, [])

    def test_it_is_not_asked_when_the_ticket_is_cleared(self) -> None:
        keep = self.keeper(go_on=100)
        self.assertIsInstance(self.wait(self.waiter(leases=self.leases, keep_waiting=keep), BOOTED), Cleared)
        self.assertEqual(self.asked, [])

    def test_a_ticket_that_has_its_slot_and_is_booting_the_device_holds_it_against_another_attach(self) -> None:
        self.assertIsInstance(self.wait(self.waiter(leases=self.leases), ATTACH), Admitted)
        got = self.wait(self.waiter(timing=Timing(10, 10, 0), leases=self.leases), BOOTED)
        self.assertEqual(got, GaveUp(10, "the device is held by session attacher, which is booting it"))

    def test_no_hook_changes_nothing_a_waiter_does_for_a_device(self) -> None:
        self.hold_device()
        got = self.wait(self.waiter(timing=Timing(10, 25, 0), leases=self.leases), BOOTED)
        self.assertEqual(got, GaveUp(30, HELD))


class WaitLimitTest(DeviceWaitCase):
    """The limit a call gives its own wait: it ends the wait in place of the timeout, as a reading that is at or
    past it, and counts from the first attempt of the call, whatever number of waits the call makes.

    The device is held by a lease that outlasts every wait here, so a wait makes no sample, the poll is ten
    seconds and the readings are 0, 10, 20, and so on.
    """

    def test_a_wait_gives_up_at_the_first_reading_at_or_past_its_limit_with_the_line_of_giving_up(self) -> None:
        self.hold_device()
        got = self.wait(self.waiter(leases=self.leases, wait_limit=25), BOOTED)
        self.assertEqual(got, GaveUp(30, HELD))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 30s: {HELD}")
        self.assertEqual(self.clock.sleeps, [10, 10, 10])

    def test_a_limit_reached_by_a_reading_ends_the_wait_there_and_one_past_it_at_the_next(self) -> None:
        self.hold_device()
        for limit, reading in ((1, 10), (10, 10), (11, 20), (19, 20), (20, 20), (21, 30)):
            with self.subTest(limit=limit):
                got = self.wait(self.waiter(leases=self.leases, wait_limit=limit), BOOTED)
                self.assertEqual(got, GaveUp(reading, HELD))

    def test_a_grant_at_the_reading_that_reaches_the_limit_is_a_grant_and_no_giving_up(self) -> None:
        self.clear_at_sleep(self.hold_device(), 2)  # the device is free at the reading of 20 seconds
        got = self.wait(self.waiter(leases=self.leases, wait_limit=20), BOOTED)
        self.assertIsInstance(got, Cleared)
        self.assertNotIn("gave up", self.err.getvalue())

    def test_a_wait_that_gave_up_at_its_limit_lets_its_ticket_go_and_the_record_stays(self) -> None:
        self.hold_device()
        self.wait(self.waiter(leases=self.leases, wait_limit=25), BOOTED)
        self.assertEqual(self.alive(), [False])
        (seen,) = self.tickets.scan()
        self.assertTrue(os.path.exists(os.path.join(self.state, "tickets", seen.id + ".json")))

    def test_the_limit_counts_from_the_first_attempt_of_the_call_over_all_its_waits(self) -> None:
        waiter = self.waiter(leases=self.leases, wait_limit=50)
        self.clear_at_sleep(self.hold_device(), 3)
        self.assertIsInstance(self.wait(waiter, BOOTED), Cleared)  # the first wait ends at 30 seconds
        self.clock.on_sleep = None
        self.hold_device()  # another session holds the device again, and the call waits again
        got = self.wait(waiter, BOOTED)
        self.assertEqual(got, GaveUp(50, HELD))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 50s: {HELD}")
        self.assertEqual(self.clock.sleeps, [10] * 5)  # three in the first wait and two in the second

    def test_the_time_between_two_waits_counts_and_a_wait_that_begins_past_the_limit_gives_up_at_its_first_failed_attempt(
        self,
    ) -> None:
        waiter = self.waiter(leases=self.leases, wait_limit=50)
        self.clear_at_sleep(self.hold_device(), 1)
        self.assertIsInstance(self.wait(waiter, BOOTED), Cleared)  # the first wait ends at 10 seconds
        self.clock.on_sleep = None
        self.clock.advance(100)  # the call does something else for 100 seconds, as an attach does that boots a simulator
        self.hold_device()
        got = self.wait(waiter, BOOTED)
        self.assertEqual(got, GaveUp(110, HELD))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 110s: {HELD}")
        self.assertEqual(self.clock.sleeps, [10])  # the second wait never slept: its first attempt was past the limit

    def test_a_repeat_in_a_later_wait_says_the_seconds_of_the_call_as_the_line_of_giving_up_does(self) -> None:
        waiter = self.waiter(leases=self.leases, wait_limit=700)
        self.clear_at_sleep(self.hold_device(), 4)
        self.assertIsInstance(self.wait(waiter, BOOTED), Cleared)  # the first wait ends at 40 seconds
        self.clock.on_sleep = None
        self.hold_device(deadline=EPOCH + 5000)  # the call waits again, for a lease that outlasts the limit
        got = self.wait(waiter, BOOTED)
        reason = f"the device is held by session holder until {EPOCH + 5000}"
        self.assertEqual(got, GaveUp(700, reason))
        # The marks of the repeats are the second wait's own, at 300 and 600 seconds from its first attempt, which
        # is 40 seconds into the call.
        self.assertEqual(
            [line for line in self.lines() if "still waiting" in line or "gave up" in line],
            [
                f"sim-lock: still waiting after 340s: {reason}",
                f"sim-lock: still waiting after 640s: {reason}",
                f"sim-lock: gave up after 700s: {reason}",
            ],
        )

    def test_the_limit_ends_the_wait_whatever_the_hook_of_the_client_says(self) -> None:
        self.hold_device()
        asked: List[int] = []

        def keep(waiting: Waiting) -> bool:
            asked.append(self.clock.now() - EPOCH)
            return True

        got = self.wait(self.waiter(leases=self.leases, keep_waiting=keep, wait_limit=25), BOOTED)
        self.assertEqual(got, GaveUp(30, HELD))
        self.assertEqual(asked, [0, 10, 20, 30])

    def test_a_wait_for_a_slot_is_read_against_the_limit_with_the_time_its_attempts_take(self) -> None:
        # With the CPU busy a failed attempt takes a second of sampling and the poll is ten: 1, 12, 23, 34.
        got = self.wait(self.waiter(cpu=[Measured(10)], wait_limit=25))
        self.assertEqual(got, GaveUp(34, BUSY))
        self.assertEqual(self.lines()[-1], f"sim-lock: gave up after 34s: {BUSY}")


if __name__ == "__main__":
    unittest.main()
