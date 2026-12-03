"""Tests for what a ticket that names a device waits for: the holder of the device, and no slot.

The leaf reads the leases and the granted tickets under the gate and gives the core the devices that are
held. A ticket that waits for one is in no place of the order, takes no slot and no CPU sample, and writes no
last decision; a ticket that needs no slot is cleared without a slot when its device is free, whatever the
slots, the settle time and the CPU are. The family is real, in a scratch directory, as in `test_leaf`.
"""

from __future__ import annotations

import dataclasses
import unittest
from typing import Dict, Optional, Sequence
from unittest import mock

from broker import protocol
from broker.errors import StateError
from broker.history import History
from broker.leaf import Admitted, Cleared, Waiting, devices_held, queue_of
from broker.leases import Lease, LeaseStore
from broker.policy import Holding, Measured
from broker.tests.support import EPOCH
from broker.tests.test_leaf import APPLICANT, LeafCase, a_record
from broker.tickets import Seen

DEVICE = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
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
HELD_BY_HOLDER = f"the device is held by session holder until {EPOCH + 600}"


def lease(device: str = DEVICE, session: str = "holder", deadline: int = EPOCH + 600) -> Lease:
    """The lease of an attach: the device kept shut down when it ends."""
    return Lease(device, "a" * 12, session, "/p", BOOT, deadline, protocol.DISPOSITION_SHUTDOWN)


def release(device: str = DEVICE, deadline: int = EPOCH + 1800) -> Lease:
    """What a lease of an attach becomes when it ends: no session, no run."""
    return Lease(device, "", "", "", (), deadline, protocol.DISPOSITION_SHUTDOWN)


def booting(identifier: str = "b" * 12, device: Optional[str] = DEVICE, alive: bool = True) -> Seen:
    """A ticket that holds a slot, and so is starting its device if it names one."""
    return Seen(identifier, alive, a_record(identifier, session="booting", device=device, slot=0, granted=EPOCH - 3))


class DevicesHeldTest(unittest.TestCase):
    def held(self, seen: Sequence[Seen] = (), leases: Sequence[Lease] = (), now: int = EPOCH) -> Dict[str, Holding]:
        return dict(devices_held(seen, leases, now))

    def test_a_live_lease_holds_its_device_to_its_deadline_for_its_session(self) -> None:
        self.assertEqual(self.held(leases=[lease()]), {DEVICE: Holding("holder", EPOCH + 600)})

    def test_a_lease_whose_deadline_has_come_holds_its_device_still_and_has_ended(self) -> None:
        for deadline in (EPOCH, EPOCH - 5):
            with self.subTest(deadline=deadline):
                self.assertEqual(
                    self.held(leases=[lease(deadline=deadline)]), {DEVICE: Holding("holder", deadline, ended=True)}
                )

    def test_a_release_record_that_is_live_holds_nothing_for_the_next_attach_takes_it_over(self) -> None:
        self.assertEqual(self.held(leases=[release(deadline=EPOCH + 1)]), {})

    def test_a_release_record_whose_deadline_has_come_holds_the_device_until_a_sweep_has_ended_it(self) -> None:
        for deadline in (EPOCH, EPOCH - 5):
            with self.subTest(deadline=deadline):
                self.assertEqual(
                    self.held(leases=[release(deadline=deadline)]), {DEVICE: Holding("", deadline, ended=True)}
                )

    def test_a_granted_live_ticket_that_names_a_device_holds_it_for_its_session_with_no_deadline(self) -> None:
        self.assertEqual(self.held([booting()]), {DEVICE: Holding("booting")})

    def test_a_ticket_that_waits_holds_nothing(self) -> None:
        waiting = Seen("c" * 12, True, a_record("c" * 12, device=DEVICE))
        self.assertEqual(self.held([waiting]), {})

    def test_a_ticket_that_is_dead_holds_nothing(self) -> None:
        self.assertEqual(self.held([booting(alive=False)]), {})

    def test_a_granted_ticket_that_names_no_device_holds_none(self) -> None:
        self.assertEqual(self.held([booting(device=None)]), {})

    def test_the_lease_is_what_holds_a_device_that_a_granted_ticket_also_names(self) -> None:
        self.assertEqual(self.held([booting()], [lease()]), {DEVICE: Holding("holder", EPOCH + 600)})

    def test_a_live_release_record_takes_nothing_from_the_ticket_that_is_starting_the_device(self) -> None:
        self.assertEqual(self.held([booting()], [release()]), {DEVICE: Holding("booting")})

    def test_each_device_is_held_by_its_own_holder(self) -> None:
        got = self.held([booting(device=OTHER)], [lease()])
        self.assertEqual(got, {DEVICE: Holding("holder", EPOCH + 600), OTHER: Holding("booting")})


class QueueOfDevicesTest(unittest.TestCase):
    def test_the_devices_held_go_to_the_core_with_the_queue(self) -> None:
        history = History(grants=(), runs={})
        got = queue_of([booting()], history, (False, False, False), EPOCH, [lease(OTHER)])
        self.assertEqual(
            dict(got.held_devices), {DEVICE: Holding("booting"), OTHER: Holding("holder", EPOCH + 600)}
        )

    def test_a_queue_read_with_no_leases_holds_only_what_tickets_hold(self) -> None:
        got = queue_of([booting()], History(grants=(), runs={}), (False, False, False), EPOCH)
        self.assertEqual(dict(got.held_devices), {DEVICE: Holding("booting")})


class DeviceCase(LeafCase):
    def setUp(self) -> None:
        super().setUp()
        self.leases = LeaseStore(self.state, self.clock)

    def holds(self, put: Lease) -> None:
        assert self.leases is not None
        self.leases.write(put)

    def clears(self, found: Lease) -> None:
        assert self.leases is not None
        self.assertTrue(self.leases.clear(found))


class ClearedTest(DeviceCase):
    """A ticket that needs no slot is cleared when its device is free, and takes nothing."""

    def test_a_ticket_that_needs_no_slot_and_waits_for_no_device_is_cleared_with_its_own_ticket(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, BOOTED)
        got = leaf.attempt(ticket)
        self.assertIsInstance(got, Cleared)
        self.assertEqual(got.ticket.record.id, ticket.record.id)  # type: ignore[union-attr]
        self.assertEqual(got.ticket.fd, ticket.fd)  # type: ignore[union-attr]

    def test_it_is_cleared_with_every_slot_held_and_the_settle_time_not_over(self) -> None:
        self.hold(0, 1, 2)
        self.write(".last-start", f"{EPOCH - 1}\n")
        self.assertIsInstance(self.attempt(self.leaf(), self.enter(self.leaf(), BOOTED)), Cleared)

    def test_it_takes_no_cpu_sample_though_the_cpu_is_busy(self) -> None:
        leaf = self.leaf(cpu=[Measured(0)])
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, BOOTED)), Cleared)
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_it_takes_no_slot_and_writes_no_grant_no_history_no_last_start_no_owner_and_no_decision(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, BOOTED)
        self.attempt(leaf, ticket)
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])
        self.assertEqual((self.record_of(ticket).slot, self.record_of(ticket).granted), (None, None))
        self.assertEqual(self.history.read(), History(grants=(), runs={}))
        self.assertIsNone(self.decisions.read())
        self.assertFalse(self.exists(".last-start"))
        self.assertFalse(self.exists(".owner"))

    def test_its_poll_is_stamped_like_any_ticket_s(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, BOOTED)
        self.clock.advance(7)
        self.attempt(leaf, ticket)
        self.assertEqual(self.record_of(ticket).polled, EPOCH + 7)

    def test_a_ticket_that_needs_a_slot_and_waits_for_a_device_that_is_free_is_admitted_as_any(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, ATTACH)
        got = self.attempt(leaf, ticket)
        self.assertIsInstance(got, Admitted)
        self.assertEqual(got.slot, 0)  # type: ignore[attr-defined]
        self.assertEqual(self.record_of(ticket).device, DEVICE)

    def test_a_live_release_record_holds_nothing_so_the_ticket_is_cleared(self) -> None:
        self.holds(release())
        leaf = self.leaf()
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, BOOTED)), Cleared)


class WaitsForDeviceTest(DeviceCase):
    """A ticket that waits for a held device has no place, and takes nothing while it waits."""

    def test_a_ticket_for_a_device_a_lease_holds_has_no_place_and_names_the_holder_and_the_deadline(self) -> None:
        self.holds(lease())
        leaf = self.leaf()
        got = leaf.attempt(self.enter(leaf, BOOTED))
        self.assertEqual(got, Waiting(HELD_BY_HOLDER, None, None, False, Holding("holder", EPOCH + 600)))

    def test_a_ticket_that_needs_a_slot_waits_the_same_with_every_slot_free_and_the_cpu_idle(self) -> None:
        self.holds(lease())
        leaf = self.leaf()
        ticket = self.enter(leaf, ATTACH)
        self.assert_waits(leaf.attempt(ticket), HELD_BY_HOLDER)
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])
        self.assertEqual(self.record_of(ticket).slot, None)

    def test_it_writes_no_last_decision_for_it_has_no_place_to_write_one_from(self) -> None:
        self.holds(lease())
        leaf = self.leaf()
        leaf.attempt(self.enter(leaf, ATTACH))
        self.assertIsNone(self.decisions.read())

    def test_a_ticket_that_is_starting_the_device_holds_it_for_its_session(self) -> None:
        leaf = self.leaf()
        booter = self.enter(leaf, dataclasses.replace(ATTACH, session="booting"))
        self.assertIsInstance(self.attempt(leaf, booter), Admitted)
        second = self.enter(leaf, dataclasses.replace(BOOTED, session="second"))
        got = leaf.attempt(second)
        self.assert_waits(got, "the device is held by session booting, which is booting it")
        self.assertEqual(got.holding, Holding("booting"))  # type: ignore[attr-defined]

    def test_a_lease_whose_deadline_has_passed_says_a_sweep_has_not_carried_out_its_end(self) -> None:
        self.holds(lease(deadline=EPOCH - 1))
        leaf = self.leaf()
        got = leaf.attempt(self.enter(leaf, BOOTED))
        self.assert_waits(got, "the lease on the device has ended, and a sweep has not carried out its end")
        self.assertEqual(got.holding, Holding("holder", EPOCH - 1, ended=True))  # type: ignore[attr-defined]

    def test_a_release_record_whose_deadline_has_passed_is_waited_for_in_the_same_way(self) -> None:
        self.holds(release(deadline=EPOCH))
        leaf = self.leaf()
        self.assert_waits(
            leaf.attempt(self.enter(leaf, BOOTED)),
            "the lease on the device has ended, and a sweep has not carried out its end",
        )

    def test_the_ticket_is_cleared_at_its_next_attempt_once_the_lease_is_gone(self) -> None:
        held = lease()
        self.holds(held)
        leaf = self.leaf()
        ticket = self.enter(leaf, BOOTED)
        self.assertIsInstance(leaf.attempt(ticket), Waiting)
        self.clears(held)
        self.assertIsInstance(leaf.attempt(ticket), Cleared)

    def test_a_ticket_for_another_device_is_not_kept_waiting_by_the_lease(self) -> None:
        self.holds(lease(OTHER))
        leaf = self.leaf()
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, BOOTED)), Cleared)

    def test_a_leaf_made_with_no_leases_sees_none(self) -> None:
        self.holds(lease())
        self.leases = None
        leaf = self.leaf()
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, BOOTED)), Cleared)


class LeasesAreReadOnlyWhereTheyMatterTest(DeviceCase):
    """A root whose leases cannot be read still runs what names no device."""

    def test_the_leases_are_not_read_for_a_ticket_that_names_no_device(self) -> None:
        leaf = self.leaf()
        with mock.patch.object(LeaseStore, "read", side_effect=StateError("cannot read the leases")):
            self.assertIsInstance(self.attempt(leaf), Admitted)

    def test_they_are_not_read_while_the_only_ticket_that_names_a_device_has_its_slot_already(self) -> None:
        leaf = self.leaf()
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, ATTACH)), Admitted)
        self.clock.advance(100)  # past the settle time of the run that started
        other = self.enter(leaf, dataclasses.replace(APPLICANT, session="b"))
        with mock.patch.object(LeaseStore, "read", side_effect=StateError("cannot read the leases")):
            self.assertIsInstance(self.attempt(leaf, other), Admitted)

    def test_a_ticket_that_names_a_device_is_stopped_by_leases_that_cannot_be_read(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf, BOOTED)
        with mock.patch.object(LeaseStore, "read", side_effect=StateError("cannot read the leases")):
            with self.assertRaises(StateError):
                leaf.attempt(ticket)


class OthersPassTheBlockedTicketTest(DeviceCase):
    """Every other ticket is placed, estimated and admitted as if a ticket for a held device were not there."""

    def test_a_batch_ticket_behind_a_waiting_attach_is_admitted_when_a_slot_is_free(self) -> None:
        self.holds(lease())
        leaf = self.leaf()
        self.assertIsInstance(leaf.attempt(self.enter(leaf, ATTACH)), Waiting)
        self.clock.advance(1)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch-session"))
        got = self.attempt(leaf, batch)
        self.assertIsInstance(got, Admitted)
        self.assertEqual(got.slot, 0)  # type: ignore[attr-defined]

    def test_the_places_of_the_others_do_not_count_it_and_it_is_first_again_when_its_device_is_free(self) -> None:
        held = lease()
        self.holds(held)
        self.hold(0, 1, 2)
        leaf = self.leaf()
        attach = self.enter(leaf, ATTACH)
        self.assertIsNone(leaf.attempt(attach).place)  # type: ignore[union-attr]
        self.clock.advance(1)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch-session"))
        self.assertEqual(leaf.attempt(batch).place, 1)  # type: ignore[union-attr]
        self.clears(held)
        self.assertEqual(leaf.attempt(attach).place, 1)  # type: ignore[union-attr]
        self.assertEqual(leaf.attempt(batch).place, 2)  # type: ignore[union-attr]

    def test_a_ticket_that_needs_no_slot_takes_no_place_from_those_that_do(self) -> None:
        self.hold(0, 1, 2)
        leaf = self.leaf()
        free = self.enter(leaf, BOOTED)
        self.clock.advance(1)
        other = self.enter(leaf, dataclasses.replace(APPLICANT, session="other"))
        self.assertEqual(leaf.attempt(other).place, 1)  # type: ignore[union-attr]
        self.assertIsInstance(leaf.attempt(free), Cleared)


if __name__ == "__main__":
    unittest.main()
