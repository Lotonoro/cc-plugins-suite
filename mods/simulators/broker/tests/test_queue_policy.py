"""Tests for the queue in the policy core: the order, aging, passing over, estimates and a ticket's standing.

Every input is a value: the waiting tickets, the grants already made, who holds each slot, the
history of run lengths and the time. No file, process or clock is involved, and the texts are written
out here, not read from the code, so a changed reason fails a test.
"""

from __future__ import annotations

import unittest
from typing import List, Mapping, Optional, Sequence

from broker import policy
from broker.policy import (
    Grant,
    Holder,
    Holding,
    Measured,
    Queue,
    Queued,
    Rules,
    Verdict,
)

NOW = 1_000_000
RULES = Rules(slots=3, window=3, settle_seconds=90, min_idle_percent=50)
FREE = (False, False, False)
FULL = (True, True, True)
THREE_RUNS = {"test": (600, 600, 600)}
Holders = Mapping[int, Holder]
Runs = Mapping[str, Sequence[int]]


def waiting(
    name: str,
    klass: str = "batch",
    project: str = "p",
    session: Optional[str] = None,
    age: int = 100,
    kind: str = "test",
    polled_ago: int = 0,
    device: Optional[str] = None,
    needs_slot: bool = True,
) -> Queued:
    """A ticket called `name` that arrived `age` seconds ago and was last polled `polled_ago` seconds
    ago; its session is its name unless given. It names `device` when one is given, and needs no slot
    when `needs_slot` is false."""
    return Queued(
        id=name,
        klass=klass,
        kind=kind,
        session=session or name,
        project=project,
        arrived=NOW - age,
        polled=NOW - polled_ago,
        device=device,
        needs_slot=needs_slot,
    )


def grant(
    project: str,
    session: str,
    ago: int,
    klass: str = "batch",
    arrived_ago: Optional[int] = None,
) -> Grant:
    """A grant made `ago` seconds ago to a ticket that arrived `arrived_ago` seconds ago."""
    arrived = ago + 60 if arrived_ago is None else arrived_ago
    return Grant(at=NOW - ago, klass=klass, project=project, session=session, arrived=NOW - arrived)


def queue(
    *tickets: Queued,
    grants: Sequence[Grant] = (),
    holders: Optional[Holders] = None,
    runs: Optional[Runs] = None,
    held_devices: Optional[Mapping[str, Holding]] = None,
) -> Queue:
    return Queue(
        waiting=tuple(tickets),
        grants=tuple(grants),
        holders=holders or {},
        runs={kind: tuple(lengths) for kind, lengths in (runs or {}).items()},
        held_devices=held_devices or {},
    )


def order_of(*tickets: Queued, grants: Sequence[Grant] = ()) -> List[str]:
    return [t.id for t in policy.order(queue(*tickets, grants=grants), NOW)]


class ClassOrderTest(unittest.TestCase):
    def test_one_ticket_is_the_whole_order(self) -> None:
        self.assertEqual(order_of(waiting("a")), ["a"])

    def test_no_ticket_is_an_empty_order(self) -> None:
        self.assertEqual(order_of(), [])

    def test_tickets_of_one_project_and_session_go_in_the_order_they_arrived(self) -> None:
        a = waiting("a", session="s", age=300)
        b = waiting("b", session="s", age=200)
        c = waiting("c", session="s", age=100)
        self.assertEqual(order_of(c, a, b), ["a", "b", "c"])

    def test_tickets_that_arrived_in_the_same_second_go_by_identifier(self) -> None:
        self.assertEqual(order_of(waiting("b", age=5), waiting("a", age=5)), ["a", "b"])

    def test_interactive_tickets_go_ahead_of_batch_whatever_arrived_first(self) -> None:
        batch = waiting("batch", age=900)
        interactive = waiting("interactive", klass="interactive", age=10)
        self.assertEqual(order_of(batch, interactive), ["interactive", "batch"])

    def test_the_class_decides_before_the_project(self) -> None:
        # Project a was granted a turn longest ago, but its ticket is batch: b's interactive one is first.
        grants = [grant("a", "sa", ago=900), grant("b", "sb", ago=100)]
        tickets = [waiting("ta", project="a", session="sa"), waiting("tb", "interactive", "b", "sb")]
        self.assertEqual(order_of(*tickets, grants=grants), ["tb", "ta"])


class FairOrderTest(unittest.TestCase):
    def test_projects_with_no_grant_yet_take_turns_by_arrival(self) -> None:
        a1 = waiting("a1", project="a", session="sa", age=500)
        a2 = waiting("a2", project="a", session="sa", age=400)
        a3 = waiting("a3", project="a", session="sa", age=300)
        b1 = waiting("b1", project="b", session="sb", age=200)
        b2 = waiting("b2", project="b", session="sb", age=100)
        self.assertEqual(order_of(a1, a2, a3, b1, b2), ["a1", "b1", "a2", "b2", "a3"])

    def test_the_order_is_the_sequence_the_grants_will_come_in_so_a_late_project_is_second(self) -> None:
        tickets = [
            waiting("a1", project="a", session="sa", age=500),
            waiting("a2", project="a", session="sa", age=400),
            waiting("a3", project="a", session="sa", age=300),
            waiting("b1", project="b", session="sb", age=100),
        ]
        self.assertEqual(order_of(*tickets), ["a1", "b1", "a2", "a3"])

    def test_the_project_granted_longest_ago_goes_first(self) -> None:
        grants = [grant("a", "sa", ago=100), grant("b", "sb", ago=500)]
        tickets = [waiting("ta", project="a", session="sa", age=900), waiting("tb", project="b", session="sb", age=10)]
        self.assertEqual(order_of(*tickets, grants=grants), ["tb", "ta"])

    def test_a_project_that_was_never_granted_goes_before_any_that_was(self) -> None:
        grants = [grant("a", "sa", ago=10_000)]
        tickets = [waiting("ta", project="a", session="sa", age=900), waiting("tc", project="c", session="sc", age=10)]
        self.assertEqual(order_of(*tickets, grants=grants), ["tc", "ta"])

    def test_a_projects_last_grant_is_its_latest_whatever_order_the_grants_are_given_in(self) -> None:
        grants = [grant("a", "sa", ago=10), grant("a", "sa", ago=9000), grant("b", "sb", ago=500)]
        tickets = [waiting("ta", project="a", session="sa", age=900), waiting("tb", project="b", session="sb", age=10)]
        self.assertEqual(order_of(*tickets, grants=grants), ["tb", "ta"])

    def test_within_a_project_the_session_granted_longest_ago_goes_first(self) -> None:
        grants = [grant("p", "s2", ago=50), grant("p", "s1", ago=100)]
        tickets = [waiting("y", project="p", session="s2", age=900), waiting("x", project="p", session="s1", age=10)]
        self.assertEqual(order_of(*tickets, grants=grants), ["x", "y"])

    def test_the_project_is_weighed_before_the_session(self) -> None:
        # Session s1 of project p was granted longest ago of all, but project p was granted last.
        grants = [grant("p", "s1", ago=1000), grant("p", "s2", ago=10), grant("q", "s3", ago=500)]
        tickets = [waiting("x", project="p", session="s1", age=900), waiting("z", project="q", session="s3", age=10)]
        self.assertEqual(order_of(*tickets, grants=grants), ["z", "x"])

    def test_a_grant_of_either_class_counts_toward_a_projects_turn(self) -> None:
        grants = [grant("a", "sa", ago=10, klass="batch")]
        tickets = [
            waiting("ta", "interactive", "a", "sa", age=900),
            waiting("tb", "interactive", "b", "sb", age=10),
        ]
        self.assertEqual(order_of(*tickets, grants=grants), ["tb", "ta"])

    def test_two_projects_alternate_interactive_first(self) -> None:
        tickets = [
            waiting("ab", project="a", session="sa", age=900),
            waiting("bb", project="b", session="sb", age=800),
            waiting("ai", "interactive", "a", "sa", age=700),
            waiting("bi", "interactive", "b", "sb", age=600),
            waiting("ai2", "interactive", "a", "sa", age=500),
            waiting("bi2", "interactive", "b", "sb", age=400),
        ]
        self.assertEqual(order_of(*tickets), ["ai", "bi", "ai2", "bi2", "ab", "bb"])

    def test_the_inputs_are_left_as_they_were_and_the_same_inputs_give_the_same_order(self) -> None:
        tickets = [waiting("b", project="b", age=5), waiting("a", project="a", age=9)]
        grants = [grant("a", "a", ago=3)]
        given = queue(*tickets, grants=grants)
        first = policy.order(given, NOW)
        self.assertEqual(policy.order(given, NOW), first)
        self.assertEqual(given.waiting, tuple(tickets))
        self.assertEqual(given.grants, tuple(grants))


class AgingTest(unittest.TestCase):
    """A batch ticket waiting ten minutes, after an interactive one that arrived later was granted."""

    def passed_over(self, age: int) -> Grant:
        """An interactive grant, to a ticket that arrived after a batch ticket `age` seconds old."""
        return grant("q", "sq", ago=30, klass="interactive", arrived_ago=age - 20)

    def test_a_batch_ticket_waiting_less_than_ten_minutes_stays_behind_interactive_ones(self) -> None:
        batch = waiting("batch", age=599)
        interactive = waiting("interactive", "interactive", age=10)
        self.assertEqual(
            order_of(batch, interactive, grants=[self.passed_over(599)]), ["interactive", "batch"]
        )

    def test_at_ten_minutes_after_such_a_grant_the_batch_ticket_goes_first(self) -> None:
        batch = waiting("batch", age=600)
        interactive = waiting("interactive", "interactive", age=10)
        self.assertEqual(
            order_of(batch, interactive, grants=[self.passed_over(600)]), ["batch", "interactive"]
        )

    def test_with_no_interactive_grant_since_it_arrived_a_batch_ticket_has_not_been_passed_over(self) -> None:
        # Every slot was held for an hour: nothing was freed, so nothing was taken ahead of it.
        batch = waiting("batch", age=3600)
        interactive = waiting("interactive", "interactive", age=10)
        self.assertEqual(order_of(batch, interactive), ["interactive", "batch"])

    def test_a_grant_to_a_batch_ticket_that_arrived_later_is_no_pass_by_an_interactive_one(self) -> None:
        batch = waiting("batch", age=700)
        interactive = waiting("interactive", "interactive", age=10)
        later_batch = grant("q", "sq", ago=30, klass="batch", arrived_ago=100)
        self.assertEqual(order_of(batch, interactive, grants=[later_batch]), ["interactive", "batch"])

    def test_an_interactive_grant_to_a_ticket_that_arrived_before_it_is_no_pass(self) -> None:
        batch = waiting("batch", age=700)
        interactive = waiting("interactive", "interactive", age=10)
        earlier = grant("q", "sq", ago=30, klass="interactive", arrived_ago=800)
        self.assertEqual(order_of(batch, interactive, grants=[earlier]), ["interactive", "batch"])

    def test_the_oldest_aged_ticket_goes_first_of_several(self) -> None:
        old = waiting("old", project="a", session="sa", age=1500)
        newer = waiting("newer", project="b", session="sb", age=900)
        interactive = waiting("interactive", "interactive", age=10)
        grants = [self.passed_over(900)]
        self.assertEqual(order_of(newer, interactive, old, grants=grants), ["old", "newer", "interactive"])

    def test_an_aged_ticket_goes_ahead_of_interactive_tickets_that_arrived_before_it(self) -> None:
        batch = waiting("batch", age=600)
        earlier = waiting("earlier", "interactive", age=650)
        # The grant was to an interactive ticket that arrived after `batch`.
        self.assertEqual(order_of(batch, earlier, grants=[self.passed_over(600)]), ["batch", "earlier"])

    def test_after_the_aged_ticket_the_rest_go_by_the_usual_rules(self) -> None:
        batch = waiting("batch", project="z", session="sz", age=700)
        i1 = waiting("i1", "interactive", "a", "sa", age=20)
        i2 = waiting("i2", "interactive", "b", "sb", age=10)
        self.assertEqual(
            order_of(i2, i1, batch, grants=[self.passed_over(700)]), ["batch", "i1", "i2"]
        )

    def test_an_interactive_ticket_is_never_aged_ahead_of_another(self) -> None:
        old = waiting("old", "interactive", "a", "sa", age=5000)
        new = waiting("new", "interactive", "b", "sb", age=10)
        grants = [grant("a", "sa", ago=10, klass="interactive", arrived_ago=100)]
        self.assertEqual(order_of(old, new, grants=grants), ["new", "old"])


class PassedOverTest(unittest.TestCase):
    """A ticket whose last poll is over six poll periods, 60 seconds, old is in no place of the order.

    Its client may be stopped or hung, and then nobody is waiting behind it; the ticket stays a ticket,
    and its client's next poll, which stamps it before the order is read, puts it back.
    """

    def test_a_ticket_polled_just_now_or_sixty_seconds_ago_is_in_the_order(self) -> None:
        for polled_ago in (0, 10, 30, 60):
            with self.subTest(polled_ago=polled_ago):
                self.assertEqual(order_of(waiting("a", polled_ago=polled_ago)), ["a"])

    def test_a_ticket_polled_over_sixty_seconds_ago_is_in_no_place(self) -> None:
        for polled_ago in (61, 90, 100_000):
            with self.subTest(polled_ago=polled_ago):
                self.assertEqual(order_of(waiting("a", polled_ago=polled_ago)), [])

    def test_a_ticket_polled_in_the_future_of_the_clock_stays_in_the_order_however_far_ahead_it_is(self) -> None:
        # A clock that jumped back leaves the stamp ahead of it: the poll is not before the reading, so
        # it is not over the limit, at any distance, the limit itself and the second after it included.
        for polled_ago in (-5, -60, -61, -100_000):
            with self.subTest(polled_ago=polled_ago):
                self.assertEqual(order_of(waiting("a", polled_ago=polled_ago)), ["a"])

    def test_a_ticket_polled_in_the_future_of_the_clock_is_not_listed_as_unplaced(self) -> None:
        self.assertEqual(policy.unplaced(queue(waiting("a", polled_ago=-100_000)), NOW), [])

    def test_the_tickets_behind_a_passed_over_first_move_up(self) -> None:
        silent = waiting("silent", age=500, polled_ago=90)
        b, c = waiting("b", session="sb", age=300), waiting("c", session="sc", age=200)
        self.assertEqual(order_of(silent, b, c), ["b", "c"])

    def test_the_order_of_the_rest_is_what_it_is_without_the_passed_over_ticket(self) -> None:
        silent = waiting("silent", "interactive", "z", "sz", age=900, polled_ago=75)
        rest = [waiting("batch", project="y", session="sy", age=400), waiting("i", "interactive", "x", "sx", age=100)]
        grants = [grant("x", "sx", ago=50, klass="interactive", arrived_ago=60)]
        self.assertEqual(order_of(silent, *rest, grants=grants), order_of(*rest, grants=grants))

    def test_a_passed_over_batch_ticket_does_not_age_ahead_of_the_others(self) -> None:
        silent = waiting("silent", age=900, polled_ago=70)
        interactive = waiting("interactive", "interactive", age=10)
        passed_by = grant("q", "sq", ago=30, klass="interactive", arrived_ago=880)
        self.assertEqual(order_of(silent, interactive, grants=[passed_by]), ["interactive"])

    def test_a_ticket_behind_a_passed_over_one_is_first_and_goes_on_to_the_cpu_stage(self) -> None:
        silent, behind = waiting("silent", age=500, polled_ago=90), waiting("behind", session="sb", age=300)
        self.assertEqual(decide([silent, behind], "behind").verdict, Verdict.SAMPLE)

    def test_a_passed_over_ticket_stands_behind_all_of_the_queue(self) -> None:
        silent, other = waiting("silent", age=500, polled_ago=90), waiting("other", session="so", age=300)
        got = policy.standing(RULES, FREE, queue(silent, other), "silent", NOW)
        self.assertEqual((got.place, got.estimate), (2, None))

    def test_a_passed_over_ticket_takes_no_slot_in_the_estimates_of_the_others(self) -> None:
        # The slots have 500, 400 and 300 seconds to go. The ticket behind the silent one is the first
        # in the order, and so takes the slot that frees first, and not the next one.
        silent, next_up = waiting("silent", age=500, polled_ago=90), waiting("next", session="sn", age=300)
        given = queue(silent, next_up, holders=runs_held(100, 200, 300), runs=THREE_RUNS)
        self.assertEqual(policy.standing(RULES, FULL, given, "next", NOW).estimate, 300)

    def test_the_tickets_whose_clients_stopped_polling_are_listed_as_unplaced_by_arrival_and_identifier(self) -> None:
        # The identifiers do not sort as the tickets arrived, so that a listing by identifier alone, or by
        # arrival alone, is not this one: "b" and "c" arrived in the same second, and "a" later than both.
        tickets = [
            waiting("c", age=300, polled_ago=70),
            waiting("a", age=100, polled_ago=70),
            waiting("b", age=300, polled_ago=100),
            waiting("fresh", age=50),
        ]
        self.assertEqual([t.id for t in policy.unplaced(queue(*tickets), NOW)], ["b", "c", "a"])

    def test_the_unplaced_tickets_are_listed_by_arrival_and_identifier_whichever_of_the_three_reasons_puts_them_there(
        self,
    ) -> None:
        held = {"held-device": Holding(session="holder", until=NOW + 600)}
        tickets = [
            waiting("stopped", age=200, polled_ago=70),  # its client has stopped polling
            waiting("held", age=300, device="held-device"),  # it waits for a device that is held
            waiting("no-slot", age=300, needs_slot=False),  # it needs no slot
            waiting("placed", age=400),  # it has a place in the order, and is not listed
            waiting("also-placed", age=50, device="free-device"),  # its device is free: a place, and not listed
        ]
        got = [ticket.id for ticket in policy.unplaced(queue(*tickets, held_devices=held), NOW)]
        self.assertEqual(got, ["held", "no-slot", "stopped"])


class MedianTest(unittest.TestCase):
    def test_fewer_than_three_runs_have_no_median(self) -> None:
        for lengths in ((), (5,), (5, 7)):
            with self.subTest(lengths=lengths):
                self.assertIsNone(policy.median(lengths))

    def test_three_runs_give_the_middle_one_whatever_their_order(self) -> None:
        self.assertEqual(policy.median((10, 30, 20)), 20)

    def test_an_even_count_gives_the_mean_of_the_middle_two_rounded_down(self) -> None:
        self.assertEqual(policy.median((10, 41, 30, 20)), 25)

    def test_the_minimum_is_the_published_three(self) -> None:
        self.assertEqual(policy.median((1, 2, 3)), 2)
        self.assertIsNone(policy.median((1, 2)))


def rows_of(
    tickets: Sequence[Queued],
    held: Sequence[bool] = FULL,
    holders: Optional[Holders] = None,
    runs: Optional[Runs] = None,
    rules: Rules = RULES,
) -> List[policy.Row]:
    """What the status says of `tickets`: a row for each, in the order the queue puts them."""
    given = queue(*tickets, holders=holders, runs=THREE_RUNS if runs is None else runs)
    return policy.explain(rules, held, None, NOW, given, Measured(100))


def estimates(
    tickets: Sequence[Queued],
    held: Sequence[bool] = FULL,
    holders: Optional[Holders] = None,
    runs: Optional[Runs] = None,
    rules: Rules = RULES,
) -> List[Optional[int]]:
    """The estimates of `tickets`, in the order the queue puts them."""
    return [row.estimate for row in rows_of(tickets, held, holders, runs, rules)]


def runs_held(*seconds: int, kind: str = "test") -> Holders:
    """Holders of slots 0, 1, ... that have each held theirs for the given seconds."""
    return {slot: Holder(kind, held, f"held{slot}") for slot, held in enumerate(seconds)}


def line_up(count: int) -> List[Queued]:
    return [waiting(f"t{n}", session=f"s{n}", age=1000 - n) for n in range(1, count + 1)]


class EstimateTest(unittest.TestCase):
    def test_a_free_slot_means_the_first_ticket_waits_for_nothing_but_the_checks(self) -> None:
        self.assertEqual(estimates(line_up(1), held=(True, True, False), holders=runs_held(100, 200)), [0])

    def test_with_every_slot_held_by_runs_of_a_known_kind_each_ticket_waits_for_the_next_to_free(self) -> None:
        # The slots have 500, 300 and 100 seconds to go; the tickets ahead then run 600 each.
        got = estimates(line_up(4), holders=runs_held(100, 300, 500))
        self.assertEqual(got, [100, 300, 500, 700])

    def test_a_run_held_past_its_kinds_median_is_due_now(self) -> None:
        self.assertEqual(estimates(line_up(1), holders=runs_held(900, 900, 900)), [0])

    def test_a_run_held_past_its_kinds_median_is_overdue_and_a_free_slot_is_not(self) -> None:
        # Both have an estimate of nothing to wait for, and only one of them is a slot that is free.
        (overdue,) = rows_of(line_up(1), holders=runs_held(900, 900, 900))
        (free,) = rows_of(line_up(1), held=(True, True, False), holders=runs_held(100, 200))
        self.assertEqual((overdue.estimate, overdue.overdue), (0, True))
        self.assertEqual((free.estimate, free.overdue), (0, False))

    def test_a_run_that_has_held_its_slot_the_median_is_overdue_and_one_a_second_short_is_not(self) -> None:
        one = Rules(slots=1, window=1, settle_seconds=90, min_idle_percent=50)
        (at_it,) = rows_of(line_up(1), held=(True,), holders=runs_held(600), rules=one)
        (short,) = rows_of(line_up(1), held=(True,), holders=runs_held(599), rules=one)
        self.assertEqual((at_it.estimate, at_it.overdue), (0, True))
        self.assertEqual((short.estimate, short.overdue), (1, False))

    def test_a_free_slot_is_taken_before_an_overdue_one_whatever_their_numbers(self) -> None:
        # Slot 0 is overdue and slot 1 is free: the first ticket takes the free one, and the second the
        # overdue one, so it is the second that waits for a run that is late.
        first, second = rows_of(line_up(2), held=(True, False, True), holders=runs_held(900, 0, 100))
        self.assertEqual((first.estimate, first.overdue), (0, False))
        self.assertEqual((second.estimate, second.overdue), (0, True))

    def test_only_a_ticket_that_takes_a_slot_due_now_is_overdue(self) -> None:
        # The slots have 500 seconds to go and are overdue twice over: the third ticket waits for the
        # first slot a run frees on time, after the two that take the overdue ones.
        got = rows_of(line_up(3), holders=runs_held(100, 900, 900))
        self.assertEqual([(row.estimate, row.overdue) for row in got], [(0, True), (0, True), (500, False)])
        got = rows_of(line_up(1), holders=runs_held(100, 200, 300))
        self.assertEqual([(row.estimate, row.overdue) for row in got], [(300, False)])

    def test_a_ticket_with_no_estimate_is_not_overdue(self) -> None:
        got = rows_of(line_up(2), holders=runs_held(100, 100, 100), runs={"test": (600, 600)})
        self.assertEqual([(row.estimate, row.overdue) for row in got], [(None, False), (None, False)])

    def test_a_slot_the_script_holds_is_not_overdue(self) -> None:
        (row,) = rows_of(line_up(1), holders={})
        self.assertEqual((row.estimate, row.overdue), (None, False))

    def test_a_holder_of_a_kind_with_too_few_runs_leaves_no_estimate(self) -> None:
        got = estimates(line_up(2), holders=runs_held(100, 100, 100), runs={"test": (600, 600)})
        self.assertEqual(got, [None, None])

    def test_a_holder_of_a_kind_that_was_never_run_leaves_no_estimate(self) -> None:
        self.assertEqual(estimates(line_up(1), holders=runs_held(100, 100, 100, kind="odd")), [None])

    def test_a_slot_the_script_holds_leaves_no_estimate_for_the_tickets_that_wait_for_it(self) -> None:
        # Slot 0 has no holder of the broker's: a `sim-lock.sh` run holds it, and could end at any moment.
        got = estimates(line_up(3), holders={1: Holder("test", 300, "a"), 2: Holder("test", 500, "b")})
        self.assertEqual(got, [None, None, None])

    def test_a_free_slot_beside_one_the_script_holds_still_gives_the_first_ticket_its_estimate(self) -> None:
        got = estimates(line_up(2), held=(True, False, True), holders={2: Holder("test", 100, "a")})
        self.assertEqual(got, [0, None])

    def test_a_ticket_whose_kind_has_too_few_runs_blocks_only_what_depends_on_it(self) -> None:
        # Three slots with 500 seconds to go. t2's own kind has no history, so the slot it takes
        # frees at an unknown time, no sooner than the 500 it starts at: t3 still gets slot 2's 500.
        tickets = [
            waiting("t1", session="s1", age=900),
            waiting("t2", session="s2", age=800, kind="odd"),
            waiting("t3", session="s3", age=700),
            waiting("t4", session="s4", age=600),
        ]
        got = estimates(tickets, holders=runs_held(100, 100, 100))
        self.assertEqual(got, [500, 500, 500, None])

    def test_only_the_brokers_own_slots_are_counted(self) -> None:
        # The window holds a third slot, free here, that a broker ticket can never take.
        rules = Rules(slots=2, window=3, settle_seconds=90, min_idle_percent=50)
        got = estimates(line_up(1), held=(True, True, False), holders=runs_held(100, 300), rules=rules)
        self.assertEqual(got, [300])

    def test_a_slot_held_and_unclaimed_beyond_the_brokers_count_is_not_a_broker_slot(self) -> None:
        rules = Rules(slots=2, window=3, settle_seconds=90, min_idle_percent=50)
        got = estimates(line_up(1), held=(True, True, True), holders=runs_held(100, 300), rules=rules)
        self.assertEqual(got, [300])

    def test_each_estimate_is_given_by_ticket_and_only_for_the_tickets_waiting(self) -> None:
        got = rows_of(line_up(2), holders=runs_held(100, 200, 300))
        self.assertEqual({row.ticket.id: row.estimate for row in got}, {"t1": 300, "t2": 400})

    def test_the_kind_of_each_ticket_sets_how_long_it_holds_the_slot_it_takes(self) -> None:
        runs = {"test": (600, 600, 600), "drive-start": (30, 30, 30)}
        tickets = [
            waiting("t1", "interactive", session="s1", age=900, kind="drive-start"),
            waiting("t2", session="s2", age=800),
        ]
        # One slot, 100 seconds to go: the drive start takes it for 30 seconds, and then t2 gets it.
        rules = Rules(slots=1, window=1, settle_seconds=90, min_idle_percent=50)
        got = estimates(tickets, held=(True,), holders=runs_held(500), runs=runs, rules=rules)
        self.assertEqual(got, [100, 130])


class StandingTest(unittest.TestCase):
    def standing(self, me: str, count: int = 3) -> policy.Standing:
        given = queue(*line_up(count), holders=runs_held(100, 200, 300), runs=THREE_RUNS)
        return policy.standing(RULES, FULL, given, me, NOW)

    def test_the_place_counts_from_one_in_the_order(self) -> None:
        self.assertEqual([self.standing(f"t{n}").place for n in (1, 2, 3)], [1, 2, 3])

    def test_the_standing_carries_the_tickets_estimate(self) -> None:
        self.assertEqual(self.standing("t2").estimate, 400)

    def test_the_standing_says_whether_the_estimate_is_for_a_slot_that_is_overdue(self) -> None:
        overdue = queue(*line_up(2), holders=runs_held(900, 900, 900), runs=THREE_RUNS)
        free = queue(*line_up(2), holders=runs_held(100, 200), runs=THREE_RUNS)
        self.assertEqual(policy.standing(RULES, FULL, overdue, "t1", NOW), policy.Standing(1, 0, True))
        self.assertEqual(policy.standing(RULES, (True, True, False), free, "t1", NOW), policy.Standing(1, 0, False))
        self.assertEqual(self.standing("t2"), policy.Standing(2, 400, False))

    def test_a_ticket_that_is_not_in_the_queue_stands_behind_every_one_that_is(self) -> None:
        got = self.standing("missing")
        self.assertEqual((got.place, got.estimate), (4, None))
        self.assertFalse(got.overdue)


def decide(
    tickets: Sequence[Queued],
    me: str,
    held: Sequence[bool] = FREE,
    last_start: Optional[int] = None,
    sample: Optional[policy.Sample] = None,
    last_reason: Optional[str] = None,
    rules: Rules = RULES,
) -> policy.Decision:
    return policy.decide(rules, held, last_start, NOW, queue(*tickets), me, sample, last_reason)


class FirstInOrderStageTest(unittest.TestCase):
    def test_the_first_ticket_goes_on_to_the_cpu_stage(self) -> None:
        self.assertEqual(decide(line_up(2), "t1").verdict, Verdict.SAMPLE)

    def test_a_ticket_behind_another_waits_for_it_and_asks_for_no_sample(self) -> None:
        got = decide(line_up(3), "t3")
        self.assertEqual(got, policy.Decision(Verdict.WAIT, "2 ahead in the queue"))

    def test_the_reason_names_what_the_first_waits_for_when_the_last_decision_says(self) -> None:
        got = decide(line_up(2), "t2", last_reason="the CPU is 10% idle and a run needs 50%")
        self.assertEqual(
            got.reason, "1 ahead in the queue, and the first waits: the CPU is 10% idle and a run needs 50%"
        )

    def test_a_ticket_behind_another_is_not_admitted_even_with_a_sample_that_passes(self) -> None:
        got = decide(line_up(2), "t2", sample=Measured(100))
        self.assertEqual(got.verdict, Verdict.WAIT)

    def test_a_minimum_idle_of_zero_admits_the_first_and_not_the_second(self) -> None:
        rules = Rules(slots=3, window=3, settle_seconds=90, min_idle_percent=0)
        self.assertEqual(decide(line_up(2), "t1", rules=rules).verdict, Verdict.ADMIT)
        self.assertEqual(decide(line_up(2), "t2", rules=rules).verdict, Verdict.WAIT)

    def test_every_slot_held_is_the_reason_of_a_ticket_behind_too(self) -> None:
        got = decide(line_up(3), "t3", held=FULL)
        self.assertEqual(got, policy.Decision(Verdict.WAIT, "all 3 run slots are held"))

    def test_the_settle_time_is_the_reason_of_a_ticket_behind_too(self) -> None:
        got = decide(line_up(3), "t3", held=(True, False, False), last_start=NOW - 10)
        self.assertEqual(got, policy.Decision(Verdict.WAIT, "a run started less than 90s ago"))

    def test_a_ticket_that_is_not_in_the_queue_stands_behind_all_of_it(self) -> None:
        got = decide(line_up(2), "missing")
        self.assertEqual(got, policy.Decision(Verdict.WAIT, "2 ahead in the queue"))

    def test_a_ticket_alone_in_an_empty_queue_is_first(self) -> None:
        self.assertEqual(decide([], "missing").verdict, Verdict.SAMPLE)

    def test_the_stage_comes_after_the_settle_time_and_before_the_sample(self) -> None:
        # Settle passes; the first ticket is asked for a sample, the second is not.
        held = (True, False, False)
        self.assertEqual(decide(line_up(2), "t1", held=held, last_start=NOW - 90).verdict, Verdict.SAMPLE)
        self.assertEqual(decide(line_up(2), "t2", held=held, last_start=NOW - 90, sample=Measured(0)).reason, "1 ahead in the queue")


class ExplainTest(unittest.TestCase):
    """What the status says each ticket in the queue waits for, from the status's own sample."""

    def explain(
        self,
        tickets: Sequence[Queued],
        held: Sequence[bool] = FREE,
        last_start: Optional[int] = None,
        sample: policy.Sample = Measured(90),
        rules: Rules = RULES,
    ) -> List[policy.Row]:
        return policy.explain(rules, held, last_start, NOW, queue(*tickets, runs=THREE_RUNS), sample)

    def test_the_rows_follow_the_order_with_each_places_and_estimate(self) -> None:
        rows = self.explain(line_up(3), held=FULL)
        self.assertEqual([(r.ticket.id, r.place) for r in rows], [("t1", 1), ("t2", 2), ("t3", 3)])
        self.assertEqual([r.estimate for r in rows], [None, None, None])

    def test_every_slot_held_is_every_rows_reason(self) -> None:
        reasons = {r.reason for r in self.explain(line_up(3), held=FULL)}
        self.assertEqual(reasons, {"all 3 run slots are held"})

    def test_the_settle_time_is_every_rows_reason(self) -> None:
        rows = self.explain(line_up(2), held=(True, False, False), last_start=NOW - 5)
        self.assertEqual({r.reason for r in rows}, {"a run started less than 90s ago"})

    def test_the_first_row_waits_for_the_cpu_when_the_sample_says_busy(self) -> None:
        rows = self.explain(line_up(3), sample=Measured(10))
        self.assertEqual(rows[0].reason, "the CPU is 10% idle and a run needs 50%")
        self.assertEqual(rows[1].reason, "1 ahead in the queue, and the first waits: the CPU is 10% idle and a run needs 50%")
        self.assertEqual(rows[2].reason, "2 ahead in the queue, and the first waits: the CPU is 10% idle and a run needs 50%")

    def test_when_the_first_would_start_the_first_row_says_its_next_poll_decides(self) -> None:
        rows = self.explain(line_up(2), sample=Measured(90))
        self.assertEqual(rows[0].reason, "its next poll decides")
        self.assertEqual(rows[1].reason, "1 ahead in the queue")

    def test_a_minimum_idle_of_zero_needs_no_sample(self) -> None:
        rules = Rules(slots=3, window=3, settle_seconds=90, min_idle_percent=0)
        rows = self.explain(line_up(1), sample=Measured(0), rules=rules)
        self.assertEqual(rows[0].reason, "its next poll decides")

    def test_a_free_slot_gives_the_first_row_an_estimate_of_nothing_to_wait_for(self) -> None:
        rows = self.explain(line_up(2), held=(True, False, True))
        self.assertEqual((rows[0].estimate, rows[0].overdue), (0, False))

    def test_a_passed_over_ticket_is_listed_after_the_others_with_no_place_and_no_estimate(self) -> None:
        silent = waiting("silent", age=500, polled_ago=95)
        rows = self.explain([silent, *line_up(2)])
        self.assertEqual([(r.ticket.id, r.place) for r in rows], [("t1", 1), ("t2", 2), ("silent", None)])
        self.assertEqual(rows[-1].reason, "its client has not polled for 95s, so it is passed over")
        self.assertEqual((rows[-1].estimate, rows[-1].overdue), (None, False))

    def test_the_rows_of_the_others_are_as_if_the_passed_over_ticket_were_not_there(self) -> None:
        silent = waiting("silent", age=2000, polled_ago=95)  # it arrived first, so it would be first
        self.assertEqual(self.explain([silent, *line_up(2)])[:2], self.explain(line_up(2)))

    def test_a_queue_of_passed_over_tickets_alone_has_only_their_rows_the_oldest_first(self) -> None:
        # "b" arrived before "a", so a listing by identifier alone is not this one.
        rows = self.explain([waiting("a", age=100, polled_ago=90), waiting("b", age=200, polled_ago=70)])
        self.assertEqual([(r.ticket.id, r.place, r.reason) for r in rows], [
            ("b", None, "its client has not polled for 70s, so it is passed over"),
            ("a", None, "its client has not polled for 90s, so it is passed over"),
        ])


if __name__ == "__main__":
    unittest.main()
