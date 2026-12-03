"""Tests for the sweep's decision: which listed devices to delete, and which tickets to retire.

Every input is a value: the devices a listing gave, what each ticket record says (its flock held or
not, or its record unreadable), the leases and the time. No file, process or tool is involved, and
the texts are written out here, not read from the code. A device is the broker's to delete only
when it bears the prefix and the identifier of a ticket of this state root that is dead, and no
live lease names it; every other case here is a reason to leave it.
"""

from __future__ import annotations

import unittest
from typing import Dict, Iterable, Optional, Sequence

from broker import devices, protocol
from broker.policy import (
    Deletion,
    Device,
    Lease,
    Removal,
    SweepPlan,
    TicketState,
    plan_sweep,
)

NOW = 1_000_000
DEAD_ID = "aaaaaaaaaaaa"
OTHER_DEAD_ID = "bbbbbbbbbbbb"
ALIVE_ID = "cccccccccccc"
BROKEN_ID = "dddddddddddd"
FOREIGN_ID = "eeeeeeeeeeee"  # no record in this state root
PARENT = "/tmp"


def sim(ticket: str, handle: str = "UDID") -> Device:
    """A simulator that bears the name of `ticket`'s device."""
    return Device(protocol.TOOL_SIMCTL, devices.device_name(ticket), (handle,))


def emulator(ticket: str) -> Device:
    return Device(protocol.TOOL_EMULATOR, devices.device_name(ticket), ("4242", "Tue Dec  2 20:31:07 2026"))


STATES = {
    DEAD_ID: TicketState.DEAD,
    OTHER_DEAD_ID: TicketState.DEAD,
    ALIVE_ID: TicketState.ALIVE,
    BROKEN_ID: TicketState.UNREADABLE,
}


def plan(
    listing: Sequence[Device],
    records: Optional[Dict[str, TicketState]] = None,
    leases: Sequence[Lease] = (),
    now: int = NOW,
    parent: str = PARENT,
) -> SweepPlan:
    return plan_sweep(listing, STATES if records is None else records, leases, now, parent)


def deleted(got: SweepPlan) -> Iterable[str]:
    return [deletion.device.name for deletion in got.deletions]


class WhatIsDeletedTest(unittest.TestCase):
    def test_a_device_whose_ticket_is_dead_is_deleted_for_that_reason(self) -> None:
        device = sim(DEAD_ID)
        got = plan([device])
        self.assertEqual(got.deletions, (Deletion(device, protocol.DELETION_DEAD_TICKET),))

    def test_a_device_whose_ticket_is_alive_is_kept(self) -> None:
        self.assertEqual(plan([sim(ALIVE_ID)]).deletions, ())

    def test_a_device_whose_ticket_has_no_record_here_is_another_roots_and_is_kept(self) -> None:
        got = plan([sim(FOREIGN_ID)])
        self.assertEqual((got.deletions, got.unreadable), ((), ()))

    def test_a_device_whose_ticket_record_cannot_be_read_is_kept_and_reported(self) -> None:
        device = sim(BROKEN_ID)
        got = plan([device])
        self.assertEqual((got.deletions, got.unreadable), ((), (device,)))

    def test_every_device_of_a_dead_ticket_is_deleted_whatever_tool_lists_it(self) -> None:
        got = plan([sim(DEAD_ID), emulator(DEAD_ID)])
        self.assertEqual(
            sorted((d.device.tool, d.reason) for d in got.deletions),
            [(protocol.TOOL_EMULATOR, protocol.DELETION_DEAD_TICKET), (protocol.TOOL_SIMCTL, protocol.DELETION_DEAD_TICKET)],
        )

    def test_two_devices_that_bear_one_name_are_both_deleted(self) -> None:
        got = plan([sim(DEAD_ID, "ONE"), sim(DEAD_ID, "TWO")])
        self.assertEqual([d.device.handle for d in got.deletions], [("ONE",), ("TWO",)])

    def test_the_deletions_come_in_the_order_of_the_names_and_then_the_tools(self) -> None:
        got = plan([sim(OTHER_DEAD_ID), emulator(DEAD_ID), sim(DEAD_ID)])
        self.assertEqual(
            [(d.device.name, d.device.tool) for d in got.deletions],
            [
                (devices.device_name(DEAD_ID), protocol.TOOL_EMULATOR),
                (devices.device_name(DEAD_ID), protocol.TOOL_SIMCTL),
                (devices.device_name(OTHER_DEAD_ID), protocol.TOOL_SIMCTL),
            ],
        )

    def test_nothing_is_deleted_from_an_empty_listing_or_with_no_records(self) -> None:
        self.assertEqual(plan([]).deletions, ())
        self.assertEqual(plan([sim(DEAD_ID)], records={}).deletions, ())

    def test_a_listing_is_read_once_per_device_so_one_dead_and_one_live_are_told_apart(self) -> None:
        self.assertEqual(deleted(plan([sim(ALIVE_ID), sim(DEAD_ID)])), [devices.device_name(DEAD_ID)])


class WhatIsNeverDeletedTest(unittest.TestCase):
    """A device without the prefix is the user's, and a name that is not the prefix and an identifier is no ticket's."""

    def test_a_device_without_the_prefix_is_never_deleted_even_when_its_name_holds_a_dead_tickets_identifier(self) -> None:
        for name in (
            DEAD_ID,
            "iPhone 17",
            f"my-{DEAD_ID}",
            f"claude-{DEAD_ID}",
            f"claude-sim{DEAD_ID}",
            f"{protocol.DEVICE_PREFIX.upper()}{DEAD_ID}",
            f" {protocol.DEVICE_PREFIX}{DEAD_ID}",
            f"x{protocol.DEVICE_PREFIX}{DEAD_ID}",
        ):
            with self.subTest(name=name):
                got = plan([Device(protocol.TOOL_SIMCTL, name, ("UDID",))])
                self.assertEqual((got.deletions, got.unreadable), ((), ()))

    def test_a_prefixed_name_that_is_not_a_ticket_is_left_alone(self) -> None:
        prefix = protocol.DEVICE_PREFIX
        for name in (
            prefix,
            prefix + "dead",
            prefix + DEAD_ID + "x",
            prefix + DEAD_ID[:-1],
            prefix + DEAD_ID.upper(),
            prefix + DEAD_ID + "\n",
        ):
            with self.subTest(name=name):
                self.assertEqual(plan([Device(protocol.TOOL_SIMCTL, name, ("UDID",))]).deletions, ())

    def test_the_decision_never_names_a_device_without_the_prefix_in_a_deletion_whatever_it_is_given(self) -> None:
        listing = [
            Device(protocol.TOOL_SIMCTL, name, (name,))
            for name in ("iPhone 17", "Pixel_8", DEAD_ID, f"{DEAD_ID}-{protocol.DEVICE_PREFIX}")
        ]
        listing.append(sim(DEAD_ID))
        for deletion in plan(listing).deletions:
            self.assertTrue(devices.has_prefix(deletion.device.name))


class LeaseTest(unittest.TestCase):
    """A lease keeps its device while its deadline has not passed, whatever its ticket says."""

    def lease(self, ticket: str = DEAD_ID, deadline: int = NOW + 1) -> Lease:
        return Lease(devices.device_name(ticket), ticket, deadline)

    def test_a_dead_tickets_device_is_kept_while_its_lease_is_live(self) -> None:
        got = plan([sim(DEAD_ID)], leases=[self.lease(deadline=NOW + 1)])
        self.assertEqual(got.deletions, ())

    def test_it_is_deleted_for_its_leases_deadline_once_that_has_passed(self) -> None:
        lease = self.lease(deadline=NOW)  # a lease marked due has a deadline of now
        device = sim(DEAD_ID)
        got = plan([device], leases=[lease])
        self.assertEqual(got.deletions, (Deletion(device, protocol.DELETION_LEASE_EXPIRED, lease),))

    def test_a_lease_one_second_from_its_deadline_is_live_and_one_second_past_is_not(self) -> None:
        self.assertEqual(plan([sim(DEAD_ID)], leases=[self.lease(deadline=NOW + 1)]).deletions, ())
        self.assertEqual(len(plan([sim(DEAD_ID)], leases=[self.lease(deadline=NOW - 1)]).deletions), 1)

    def test_a_lease_of_another_device_keeps_nothing(self) -> None:
        got = plan([sim(DEAD_ID)], leases=[self.lease(OTHER_DEAD_ID)])
        self.assertEqual(deleted(got), [devices.device_name(DEAD_ID)])

    def test_a_live_lease_keeps_only_the_device_it_names(self) -> None:
        got = plan([sim(DEAD_ID), sim(OTHER_DEAD_ID)], leases=[self.lease(DEAD_ID)])
        self.assertEqual(deleted(got), [devices.device_name(OTHER_DEAD_ID)])

    def test_a_due_lease_does_not_delete_the_device_of_a_live_ticket(self) -> None:
        got = plan([sim(ALIVE_ID)], leases=[self.lease(ALIVE_ID, deadline=NOW - 100)])
        self.assertEqual(got.deletions, ())

    def test_a_due_lease_does_not_delete_the_device_of_a_ticket_with_no_record_here(self) -> None:
        got = plan([sim(FOREIGN_ID)], leases=[self.lease(FOREIGN_ID, deadline=NOW - 100)])
        self.assertEqual(got.deletions, ())

    def test_a_due_lease_does_not_delete_the_device_of_a_ticket_whose_record_cannot_be_read(self) -> None:
        got = plan([sim(BROKEN_ID)], leases=[self.lease(BROKEN_ID, deadline=NOW - 100)])
        self.assertEqual((got.deletions, got.unreadable), ((), (sim(BROKEN_ID),)))

    def test_of_two_leases_on_one_device_the_one_that_lasts_longer_keeps_it(self) -> None:
        leases = [self.lease(deadline=NOW - 5), self.lease(deadline=NOW + 5)]
        self.assertEqual(plan([sim(DEAD_ID)], leases=leases).deletions, ())
        self.assertEqual(plan([sim(DEAD_ID)], leases=list(reversed(leases))).deletions, ())


class WhatIsRetiredTest(unittest.TestCase):
    """A dead ticket's record and scratch directory end once its device is gone from the listing."""

    def test_a_dead_ticket_with_no_device_listed_is_retired_with_its_scratch_directory(self) -> None:
        got = plan([])
        self.assertEqual(
            got.removals,
            (
                Removal(DEAD_ID, f"{PARENT}/{protocol.DEVICE_PREFIX}{DEAD_ID}"),
                Removal(OTHER_DEAD_ID, f"{PARENT}/{protocol.DEVICE_PREFIX}{OTHER_DEAD_ID}"),
            ),
        )

    def test_a_dead_ticket_whose_device_is_listed_is_not_retired_even_when_the_device_is_to_be_deleted(self) -> None:
        got = plan([sim(DEAD_ID)])
        self.assertEqual(len(got.deletions), 1)
        self.assertEqual([removal.ticket for removal in got.removals], [OTHER_DEAD_ID])

    def test_a_dead_ticket_is_not_retired_while_a_device_of_either_tool_bears_its_name(self) -> None:
        for device in (sim(DEAD_ID), emulator(DEAD_ID)):
            with self.subTest(tool=device.tool):
                self.assertNotIn(DEAD_ID, [removal.ticket for removal in plan([device]).removals])

    def test_a_device_without_the_prefix_does_not_hold_a_ticket(self) -> None:
        got = plan([Device(protocol.TOOL_SIMCTL, DEAD_ID, ("UDID",))])
        self.assertIn(DEAD_ID, [removal.ticket for removal in got.removals])

    def test_a_ticket_that_is_alive_or_whose_record_cannot_be_read_is_never_retired(self) -> None:
        got = plan([])
        self.assertEqual({removal.ticket for removal in got.removals}, {DEAD_ID, OTHER_DEAD_ID})

    def test_a_dead_ticket_a_live_lease_names_is_not_retired_though_its_device_is_gone(self) -> None:
        lease = Lease(devices.device_name(DEAD_ID), DEAD_ID, NOW + 60)
        got = plan([], leases=[lease])
        self.assertEqual([removal.ticket for removal in got.removals], [OTHER_DEAD_ID])

    def test_a_lease_past_its_deadline_no_longer_holds_its_ticket(self) -> None:
        lease = Lease(devices.device_name(DEAD_ID), DEAD_ID, NOW)
        got = plan([], leases=[lease])
        self.assertEqual({removal.ticket for removal in got.removals}, {DEAD_ID, OTHER_DEAD_ID})

    def test_a_lease_names_its_ticket_whatever_its_device_is_called(self) -> None:
        lease = Lease("claude-sim-some-other-name", DEAD_ID, NOW + 60)
        self.assertNotIn(DEAD_ID, [removal.ticket for removal in plan([], leases=[lease]).removals])

    def test_a_scratch_path_outside_the_directory_scratch_directories_are_made_in_is_never_named(self) -> None:
        for parent in ("/var/db", "/", "/tmpx", "/tmp/../etc", "relative/tmp", "/home/someone"):
            with self.subTest(parent=parent):
                got = plan([], records={DEAD_ID: TicketState.DEAD}, parent=parent)
                self.assertEqual(got.removals, (Removal(DEAD_ID, None),))

    def test_a_path_in_a_directory_below_the_scratch_directory_is_one_the_sweep_may_name(self) -> None:
        got = plan([], records={DEAD_ID: TicketState.DEAD}, parent="/tmp/some-test-root")
        self.assertEqual(got.removals, (Removal(DEAD_ID, f"/tmp/some-test-root/{protocol.DEVICE_PREFIX}{DEAD_ID}"),))

    def test_the_removals_come_in_the_order_of_the_identifiers(self) -> None:
        records = {OTHER_DEAD_ID: TicketState.DEAD, DEAD_ID: TicketState.DEAD}
        self.assertEqual([r.ticket for r in plan([], records=records).removals], [DEAD_ID, OTHER_DEAD_ID])

    def test_nothing_is_retired_when_no_ticket_is_dead(self) -> None:
        records = {ALIVE_ID: TicketState.ALIVE, BROKEN_ID: TicketState.UNREADABLE}
        self.assertEqual(plan([], records=records).removals, ())


class DeterminismTest(unittest.TestCase):
    def test_the_same_inputs_give_the_same_plan_whatever_order_the_listing_came_in(self) -> None:
        listing = [sim(DEAD_ID), sim(OTHER_DEAD_ID), emulator(DEAD_ID)]
        self.assertEqual(plan(listing), plan(list(reversed(listing))))


if __name__ == "__main__":
    unittest.main()
