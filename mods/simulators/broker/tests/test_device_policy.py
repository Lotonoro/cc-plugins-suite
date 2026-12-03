"""Tests for the devices in the policy core's queue: a ticket that waits for a held device, and one that needs no slot.

A ticket of an attach names the device it is for. The core takes which devices are held as an input, and a ticket
that waits for a held device is in no place of the order, like a ticket that is passed over, but it keeps what its
arrival gives it: the moment its device is free it is in the order again where that puts it, and until then every
other ticket is placed, estimated and admitted as if it were not there. A ticket that needs no slot is in no place
either, waits for the device alone, and is admitted without looking at a slot, the settle time or the CPU. The
texts are written out here, not read from the code, so that a changed reason fails a test.
"""

from __future__ import annotations

import dataclasses
import unittest
from typing import List, Mapping, Optional, Sequence

from broker import policy
from broker.policy import Holding, Measured, Queue, Queued, Verdict
from broker.tests.test_queue_policy import (
    FREE,
    FULL,
    NOW,
    RULES,
    grant,
    line_up,
    runs_held,
    waiting,
)

DEVICE = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
HELD = {DEVICE: Holding("holder-session", until=NOW + 600)}


def attach(
    name: str,
    device: str = DEVICE,
    needs_slot: bool = True,
    age: int = 100,
    polled_ago: int = 0,
    session: Optional[str] = None,
) -> Queued:
    """An interactive ticket called `name` for `device`, as an attach makes it."""
    return dataclasses.replace(
        waiting(name, "interactive", session=session, age=age, polled_ago=polled_ago, kind="startup"),
        device=device,
        needs_slot=needs_slot,
    )


def queue_of(
    *tickets: Queued,
    held: Optional[Mapping[str, Holding]] = None,
    grants: Sequence[policy.Grant] = (),
    holders: Optional[Mapping[int, policy.Holder]] = None,
) -> Queue:
    return Queue(
        waiting=tuple(tickets),
        grants=tuple(grants),
        holders=holders or {},
        runs={"test": (600, 600, 600)},
        held_devices=held or {},
    )


def order_of(*tickets: Queued, held: Optional[Mapping[str, Holding]] = None) -> List[str]:
    return [t.id for t in policy.order(queue_of(*tickets, held=held), NOW)]


def decide(
    tickets: Sequence[Queued],
    me: str,
    held: Optional[Mapping[str, Holding]] = None,
    slots: Sequence[bool] = FREE,
    last_start: Optional[int] = None,
    sample: Optional[policy.Sample] = None,
) -> policy.Decision:
    return policy.decide(RULES, slots, last_start, NOW, queue_of(*tickets, held=held), me, sample)


class OrderTest(unittest.TestCase):
    def test_a_ticket_for_a_held_device_is_in_no_place_of_the_order(self) -> None:
        self.assertEqual(order_of(attach("a"), held=HELD), [])

    def test_every_other_ticket_is_placed_as_if_it_were_not_there(self) -> None:
        # "a" arrived first, so it would be first, and it is the older of the interactive tickets.
        blocked = attach("a", age=900)
        rest = [waiting("b", session="sb", age=300), waiting("c", "interactive", session="sc", age=100)]
        self.assertEqual(order_of(blocked, *rest, held=HELD), order_of(*rest))
        self.assertEqual(order_of(blocked, *rest, held=HELD), ["c", "b"])

    def test_a_ticket_keeps_what_its_arrival_gives_it_for_when_its_device_is_free(self) -> None:
        blocked = attach("a", age=900)
        rest = [waiting("b", session="sb", age=300), waiting("c", "interactive", session="sc", age=100)]
        self.assertEqual(order_of(blocked, *rest, held=HELD), ["c", "b"])
        self.assertEqual(order_of(blocked, *rest, held={}), ["a", "c", "b"])

    def test_a_ticket_for_a_device_nothing_holds_is_in_the_order_like_any_other(self) -> None:
        self.assertEqual(order_of(attach("a"), held={OTHER: Holding("someone", until=NOW + 60)}), ["a"])

    def test_only_the_tickets_for_a_held_device_are_left_out(self) -> None:
        both = [attach("a", age=500), attach("b", device=OTHER, age=400, session="sb")]
        self.assertEqual(order_of(*both, held=HELD), ["b"])

    def test_two_tickets_for_one_held_device_are_both_left_out(self) -> None:
        self.assertEqual(order_of(attach("a", age=500), attach("b", age=400, session="sb"), held=HELD), [])

    def test_a_ticket_that_needs_no_slot_is_in_no_place_whether_its_device_is_held_or_not(self) -> None:
        for held in (HELD, {}):
            with self.subTest(held=bool(held)):
                self.assertEqual(order_of(attach("a", needs_slot=False), held=held), [])

    def test_a_ticket_that_needs_no_slot_takes_no_turn_from_the_others(self) -> None:
        free = attach("a", needs_slot=False, age=900)
        rest = line_up(2)
        self.assertEqual(order_of(free, *rest), ["t1", "t2"])

    def test_the_held_devices_of_a_queue_that_has_none_are_none(self) -> None:
        self.assertEqual(Queue((), (), {}, {}).held_devices, {})

    def test_a_ticket_for_no_device_is_never_left_out_by_the_devices_held(self) -> None:
        self.assertEqual(order_of(waiting("a"), held=HELD), ["a"])


class DecideTest(unittest.TestCase):
    def test_a_ticket_for_a_held_device_waits_for_its_holder_and_names_the_session_and_the_deadline(self) -> None:
        got = decide([attach("a")], "a", HELD)
        self.assertEqual(
            got, policy.Decision(Verdict.WAIT, f"the device is held by session holder-session until {NOW + 600}")
        )

    def test_it_waits_with_every_slot_free_and_the_cpu_idle_and_takes_no_sample(self) -> None:
        got = decide([attach("a")], "a", HELD, sample=Measured(100))
        self.assertEqual(got.verdict, Verdict.WAIT)

    def test_the_device_is_the_reason_before_every_slot_held_and_before_the_settle_time(self) -> None:
        self.assertEqual(decide([attach("a")], "a", HELD, slots=FULL).reason, decide([attach("a")], "a", HELD).reason)
        settling = decide([attach("a")], "a", HELD, slots=(True, False, False), last_start=NOW - 5)
        self.assertEqual(settling.reason, f"the device is held by session holder-session until {NOW + 600}")

    def test_a_device_held_through_a_ticket_that_has_no_lease_yet_says_so(self) -> None:
        got = decide([attach("a")], "a", {DEVICE: Holding("booting-session")})
        self.assertEqual(got, policy.Decision(Verdict.WAIT, "the device is held by session booting-session, which is booting it"))

    def test_a_device_whose_lease_has_ended_waits_for_the_sweep_that_carries_the_end_out(self) -> None:
        got = decide([attach("a")], "a", {DEVICE: Holding("gone-session", until=NOW - 5, ended=True)})
        self.assertEqual(
            got,
            policy.Decision(Verdict.WAIT, "the lease on the device has ended, and a sweep has not carried out its end"),
        )

    def test_a_ticket_for_a_device_that_is_free_goes_on_to_the_checks_of_every_ticket(self) -> None:
        self.assertEqual(decide([attach("a")], "a").verdict, Verdict.SAMPLE)
        self.assertEqual(decide([attach("a")], "a", slots=FULL).reason, "all 3 run slots are held")

    def test_a_batch_ticket_behind_the_waiting_attach_is_first_and_goes_on_to_the_cpu_stage(self) -> None:
        blocked, batch = attach("a", age=900), waiting("batch", session="sb", age=100)
        self.assertEqual(decide([blocked, batch], "batch", HELD).verdict, Verdict.SAMPLE)
        self.assertEqual(decide([blocked, batch], "batch", HELD, sample=Measured(90)).verdict, Verdict.ADMIT)

    def test_a_batch_ticket_is_admitted_whatever_the_attach_that_is_older_and_interactive_waits_for(self) -> None:
        blocked = attach("a", age=5000)
        batch = waiting("batch", session="sb", age=100)
        got = decide([blocked, batch], "batch", HELD, sample=Measured(90))
        self.assertEqual(got, policy.Decision(Verdict.ADMIT, "the checks passed"))

    def test_the_last_decisions_wait_is_not_quoted_to_a_ticket_that_waits_for_a_device(self) -> None:
        got = policy.decide(RULES, FREE, None, NOW, queue_of(attach("a"), held=HELD), "a", None, "the CPU is 10% idle")
        self.assertEqual(got.reason, f"the device is held by session holder-session until {NOW + 600}")


class NeedsNoSlotTest(unittest.TestCase):
    def test_a_ticket_that_needs_no_slot_and_waits_for_no_device_is_admitted_with_no_sample(self) -> None:
        got = decide([attach("a", needs_slot=False)], "a")
        self.assertEqual(got, policy.Decision(Verdict.ADMIT, "the checks passed"))

    def test_it_is_admitted_with_every_slot_held_and_the_settle_time_not_over(self) -> None:
        got = decide([attach("a", needs_slot=False)], "a", slots=FULL, last_start=NOW - 1)
        self.assertEqual(got.verdict, Verdict.ADMIT)

    def test_it_is_admitted_whatever_stands_before_it_in_the_queue(self) -> None:
        ahead = waiting("ahead", "interactive", session="sx", age=900)
        got = decide([ahead, attach("a", needs_slot=False, age=10)], "a")
        self.assertEqual(got.verdict, Verdict.ADMIT)

    def test_it_waits_for_the_device_when_the_device_is_held(self) -> None:
        got = decide([attach("a", needs_slot=False)], "a", HELD)
        self.assertEqual(got, policy.Decision(Verdict.WAIT, f"the device is held by session holder-session until {NOW + 600}"))

    def test_it_waits_with_the_slots_free_and_a_sample_that_would_pass(self) -> None:
        self.assertEqual(decide([attach("a", needs_slot=False)], "a", HELD, sample=Measured(100)).verdict, Verdict.WAIT)

    def test_the_slots_are_no_concern_of_it_while_it_waits(self) -> None:
        self.assertEqual(
            decide([attach("a", needs_slot=False)], "a", HELD, slots=FULL).reason,
            f"the device is held by session holder-session until {NOW + 600}",
        )


class StandingTest(unittest.TestCase):
    def standing(self, me: str, tickets: Sequence[Queued], held: Optional[Mapping[str, Holding]] = None) -> policy.Standing:
        given = queue_of(*tickets, held=held, holders=runs_held(100, 200, 300))
        return policy.standing(RULES, FULL, given, me, NOW)

    def test_a_ticket_for_a_held_device_has_no_place_and_no_estimate(self) -> None:
        got = self.standing("a", [attach("a"), *line_up(2)], HELD)
        self.assertEqual(got, policy.Standing(None, None, False))

    def test_a_ticket_that_needs_no_slot_has_no_place_and_no_estimate(self) -> None:
        got = self.standing("a", [attach("a", needs_slot=False), *line_up(2)])
        self.assertEqual(got, policy.Standing(None, None, False))

    def test_the_places_and_the_estimates_of_the_others_are_as_if_the_blocked_ticket_were_not_there(self) -> None:
        blocked = attach("a", age=2000)
        for me in ("t1", "t2"):
            with self.subTest(me=me):
                self.assertEqual(self.standing(me, [blocked, *line_up(2)], HELD), self.standing(me, line_up(2)))
        self.assertEqual(self.standing("t1", [blocked, *line_up(2)], HELD), policy.Standing(1, 300, False))

    def test_a_ticket_for_a_device_that_is_free_has_its_place_in_the_order_and_its_estimate(self) -> None:
        got = self.standing("a", [attach("a", age=2000), *line_up(2)])
        self.assertEqual((got.place, got.estimate), (1, 300))

    def test_a_ticket_that_is_not_in_the_queue_still_stands_behind_all_of_it(self) -> None:
        got = self.standing("missing", [attach("a"), *line_up(2)], HELD)
        self.assertEqual((got.place, got.estimate), (3, None))


class ExplainTest(unittest.TestCase):
    def explain(self, tickets: Sequence[Queued], held: Optional[Mapping[str, Holding]] = None) -> List[policy.Row]:
        return policy.explain(RULES, FREE, None, NOW, queue_of(*tickets, held=held), Measured(90))

    def test_a_ticket_for_a_held_device_is_listed_after_the_ordered_ones_with_no_place_and_the_holder_named(self) -> None:
        rows = self.explain([attach("a", age=2000), *line_up(2)], HELD)
        self.assertEqual([(r.ticket.id, r.place) for r in rows], [("t1", 1), ("t2", 2), ("a", None)])
        self.assertEqual(rows[-1].reason, f"the device is held by session holder-session until {NOW + 600}")
        self.assertEqual((rows[-1].estimate, rows[-1].overdue), (None, False))

    def test_the_rows_of_the_others_are_as_if_the_blocked_ticket_were_not_there(self) -> None:
        self.assertEqual(self.explain([attach("a", age=2000), *line_up(2)], HELD)[:2], self.explain(line_up(2)))

    def test_a_ticket_that_needs_no_slot_is_listed_with_no_place_and_its_next_poll_decides_when_its_device_is_free(self) -> None:
        rows = self.explain([attach("a", needs_slot=False), *line_up(1)])
        self.assertEqual([(r.ticket.id, r.place) for r in rows], [("t1", 1), ("a", None)])
        self.assertEqual(rows[-1].reason, "its next poll decides")

    def test_a_ticket_that_needs_no_slot_and_waits_for_a_held_device_names_the_holder(self) -> None:
        rows = self.explain([attach("a", needs_slot=False)], HELD)
        self.assertEqual([(r.ticket.id, r.place, r.reason) for r in rows], [
            ("a", None, f"the device is held by session holder-session until {NOW + 600}"),
        ])

    def test_a_ticket_whose_client_stopped_polling_says_so_and_not_what_its_device_is_held_by(self) -> None:
        rows = self.explain([attach("a", polled_ago=95)], HELD)
        self.assertEqual(rows[0].reason, "its client has not polled for 95s, so it is passed over")

    def test_the_rows_without_a_place_are_listed_by_arrival_and_identifier(self) -> None:
        silent = waiting("silent", age=300, polled_ago=70)
        rows = self.explain([attach("later", age=100), silent, attach("earlier", age=500, needs_slot=False)], HELD)
        self.assertEqual([r.ticket.id for r in rows], ["earlier", "silent", "later"])


class OrderOfTheDevicesHeldTest(unittest.TestCase):
    def test_the_grants_made_count_for_the_tickets_that_are_placed_and_not_for_the_blocked_one(self) -> None:
        # "a" would be first, as the project granted longest ago; blocked, it takes no turn, so "b" is.
        grants = [grant("pa", "sa", ago=900), grant("pb", "sb", ago=100)]
        blocked = dataclasses.replace(waiting("a", "interactive", "pa", "sa"), device=DEVICE)
        other = waiting("b", "interactive", "pb", "sb")
        got = policy.order(queue_of(blocked, other, held=HELD, grants=grants), NOW)
        self.assertEqual([t.id for t in got], ["b"])


if __name__ == "__main__":
    unittest.main()
