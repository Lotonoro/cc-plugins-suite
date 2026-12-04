"""Tests for the part of the sweep's decision that is about a device that exists already: which lease of an
attach to release, which device to shut down and which record to clear.

Every input is a value, as in `test_sweep_policy`. A lease of the disposition `shutdown` names its device by the
identifier the tool lists it by, which is a simulator's UDID, and not by its name. The sweep shuts a device down
only when a release record that is not live names it, the listing shows it booted and the time the listing gives
for its boot is the one the record kept; it deletes no device of such a lease; and a booted device that no lease
names is left as it is, whatever it is called.
"""

from __future__ import annotations

import unittest
from typing import Dict, Optional, Sequence

from broker import devices, protocol
from broker.leases import Lease, LeaseReading, UnreadableLease
from broker.policy import Device, LeftBooted, Release, Shutdown, SweepPlan, TicketState, plan_sweep
from broker.tests.fake_devices import BOOTED_AGAIN_AT, BOOTED_AT

NOW = 1_000_000
UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER_UDID = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
THIRD_UDID = "C27D9E41-6F08-4B3A-8E15-7A9D0B2C4F63"
DEAD_ID = "aaaaaaaaaaaa"
ATTACH_TICKET = "b81c4e6a09d3"
PARENT = "/tmp"
BOOT = ("xcrun", "simctl", "bootstatus", UDID, "-b")


def simulator(
    udid: str = UDID, state: str = protocol.STATE_BOOTED, name: str = "my-device", booted_at: str = BOOTED_AT
) -> Device:
    """A simulator as its listing gives it, that bears no prefix and was last booted at `booted_at`."""
    return Device(protocol.TOOL_SIMCTL, name, (udid,), state, booted_at)


def attached(deadline: int, udid: str = UDID, session: str = "session-2") -> Lease:
    """The lease of an attach, which a session holds."""
    return Lease(udid, ATTACH_TICKET, session, "/work/app", BOOT, deadline, protocol.DISPOSITION_SHUTDOWN)


def released(deadline: int, udid: str = UDID, booted_at: str = BOOTED_AT) -> Lease:
    """A release record, which no session holds, made when its device was last booted at `booted_at`."""
    return Lease(udid, "", "", "", (), deadline, protocol.DISPOSITION_SHUTDOWN, booted_at)


def drive(deadline: int, ticket: str = DEAD_ID) -> Lease:
    """The lease of a drive's device, which the sweep deletes."""
    return Lease(
        devices.device_name(ticket), ticket, "session-1", "/work/app", ("xcrun",), deadline, protocol.DISPOSITION_DELETE
    )


def plan(
    listing: Sequence[Device],
    leases: Sequence[Lease] = (),
    now: int = NOW,
    unreadable: Sequence[str] = (),
    records: Optional[Dict[str, TicketState]] = None,
) -> SweepPlan:
    reading = LeaseReading(tuple(leases), tuple(UnreadableLease(name, "is not JSON") for name in unreadable))
    return plan_sweep(listing, {DEAD_ID: TicketState.DEAD} if records is None else records, reading, now, PARENT)


class ReleaseTest(unittest.TestCase):
    """The lease of an attach that is not live is released, once its device is listed: its end is not its clearing."""

    def test_a_lease_of_a_shutdown_that_is_not_live_is_released_and_its_device_is_left_booted(self) -> None:
        lease = attached(NOW - 1)
        got = plan([simulator()], [lease])
        self.assertEqual(
            (got.releases, got.shutdowns, got.deletions, got.clearances),
            ((Release(simulator(), lease),), (), (), ()),
        )

    def test_a_release_names_the_device_as_the_listing_gave_it_so_that_the_record_can_keep_its_boot_time(self) -> None:
        device = simulator(booted_at=BOOTED_AGAIN_AT)
        (release,) = plan([device], [attached(NOW)]).releases
        self.assertEqual((release.device, release.device.booted_at), (device, BOOTED_AGAIN_AT))

    def test_a_lease_at_its_deadline_is_not_live_and_is_released_and_one_second_before_it_is_live_and_is_not(self) -> None:
        self.assertEqual(plan([simulator()], [attached(NOW)]).releases, (Release(simulator(), attached(NOW)),))
        self.assertEqual(plan([simulator()], [attached(NOW + 1)]).releases, ())

    def test_a_lease_is_released_whatever_state_its_device_is_in(self) -> None:
        for state in (protocol.STATE_BOOTED, protocol.STATE_SHUTDOWN, "Booting", "Shutting Down", ""):
            with self.subTest(state=state):
                self.assertEqual(
                    plan([simulator(state=state)], [attached(NOW)]).releases,
                    (Release(simulator(state=state), attached(NOW)),),
                )

    def test_a_lease_whose_device_is_not_listed_is_cleared_and_not_released_for_there_is_nothing_to_keep_booted(self) -> None:
        lease = attached(NOW)
        got = plan([], [lease])
        self.assertEqual((got.releases, got.clearances), ((), (lease,)))

    def test_a_device_of_another_identifier_does_not_keep_the_lease_of_one_that_is_gone(self) -> None:
        lease = attached(NOW)
        got = plan([simulator(OTHER_UDID)], [lease])
        self.assertEqual((got.releases, got.clearances), ((), (lease,)))

    def test_the_lease_of_a_drive_is_never_released(self) -> None:
        self.assertEqual(plan([simulator()], [drive(NOW - 1)]).releases, ())

    def test_a_release_record_is_not_released_again(self) -> None:
        self.assertEqual(plan([simulator()], [released(NOW - 1)]).releases, ())

    def test_the_leases_are_released_in_the_order_of_their_devices(self) -> None:
        late, early = attached(NOW, THIRD_UDID), attached(NOW, OTHER_UDID)
        got = plan([simulator(THIRD_UDID), simulator(OTHER_UDID)], [late, early])
        self.assertEqual([release.lease for release in got.releases], [early, late])


class ShutdownTest(unittest.TestCase):
    """A release record that is not live shuts its device down when the listing shows it booted."""

    def test_a_booted_device_whose_release_record_is_not_live_is_shut_down_for_that_reason(self) -> None:
        device, record = simulator(), released(NOW - 1)
        got = plan([device], [record])
        self.assertEqual(got.shutdowns, (Shutdown(device, protocol.SHUTDOWN_RELEASE_EXPIRED, record),))
        self.assertEqual((got.releases, got.deletions, got.clearances), ((), (), ()))

    def test_a_booted_device_that_was_booted_again_since_its_record_kept_the_time_is_left_booted_and_the_record_cleared(
        self,
    ) -> None:
        device, record = simulator(booted_at=BOOTED_AGAIN_AT), released(NOW - 1, booted_at=BOOTED_AT)
        got = plan([device], [record])
        self.assertEqual((got.shutdowns, got.releases, got.deletions), ((), (), ()))
        self.assertEqual((got.clearances, got.left_booted), ((record,), (LeftBooted(device, record),)))

    def test_a_booted_device_the_listing_gives_no_boot_time_for_is_left_booted_whatever_its_record_kept(self) -> None:
        device = simulator(booted_at="")
        for kept in (BOOTED_AT, ""):
            with self.subTest(kept=kept):
                record = released(NOW - 1, booted_at=kept)
                got = plan([device], [record])
                self.assertEqual((got.shutdowns, got.clearances), ((), (record,)))
                self.assertEqual(got.left_booted, (LeftBooted(device, record),))

    def test_a_record_that_kept_no_boot_time_shuts_nothing_down_whatever_the_listing_gives(self) -> None:
        record = released(NOW - 1, booted_at="")
        for listed in (BOOTED_AT, BOOTED_AGAIN_AT):
            with self.subTest(listed=listed):
                got = plan([simulator(booted_at=listed)], [record])
                self.assertEqual((got.shutdowns, got.clearances), ((), (record,)))

    def test_a_boot_time_is_the_same_only_when_it_is_the_same_text(self) -> None:
        for listed in ("2026-12-01T10:00:00+00:00", "2026-12-01T10:00:00", "2026-12-01t10:00:00z", BOOTED_AT + " "):
            with self.subTest(listed=listed):
                got = plan([simulator(booted_at=listed)], [released(NOW - 1)])
                self.assertEqual((got.shutdowns, len(got.left_booted)), ((), 1))

    def test_a_device_that_is_left_booted_is_not_shut_down_in_any_order_of_the_listing(self) -> None:
        left, shut = simulator(UDID, booted_at=BOOTED_AGAIN_AT), simulator(OTHER_UDID, name="my-other-device")
        for listing in ([left, shut], [shut, left]):
            got = plan(listing, [released(NOW - 1, UDID), released(NOW - 1, OTHER_UDID)])
            self.assertEqual([found.device.udid for found in got.shutdowns], [OTHER_UDID])
            self.assertEqual([found.device.udid for found in got.left_booted], [UDID])

    def test_a_record_that_is_live_leaves_its_device_and_says_nothing_of_the_boot_whatever_time_the_listing_gives(self) -> None:
        got = plan([simulator(booted_at=BOOTED_AGAIN_AT)], [released(NOW + 1)])
        self.assertEqual((got.shutdowns, got.clearances, got.left_booted), ((), (), ()))

    def test_a_device_that_is_shut_down_has_its_record_cleared_whatever_time_the_listing_gives_and_is_not_left_booted(
        self,
    ) -> None:
        record = released(NOW - 1)
        for listed in (BOOTED_AT, BOOTED_AGAIN_AT, ""):
            with self.subTest(listed=listed):
                got = plan([simulator(state=protocol.STATE_SHUTDOWN, booted_at=listed)], [record])
                self.assertEqual((got.shutdowns, got.clearances, got.left_booted), ((), (record,), ()))

    def test_a_record_at_its_deadline_is_not_live_and_one_second_before_it_is_live(self) -> None:
        self.assertEqual(len(plan([simulator()], [released(NOW)]).shutdowns), 1)
        self.assertEqual(plan([simulator()], [released(NOW + 1)]).shutdowns, ())

    def test_a_record_that_is_live_leaves_its_device_booted_and_is_neither_cleared_nor_released(self) -> None:
        got = plan([simulator()], [released(NOW + 1)])
        self.assertEqual((got.shutdowns, got.releases, got.clearances), ((), (), ()))

    def test_a_device_that_is_shut_down_has_its_record_cleared_and_is_not_shut_down_again(self) -> None:
        record = released(NOW - 1)
        got = plan([simulator(state=protocol.STATE_SHUTDOWN)], [record])
        self.assertEqual((got.shutdowns, got.clearances), ((), (record,)))

    def test_a_device_that_is_listed_in_any_other_state_is_left_with_its_record_for_the_next_sweep(self) -> None:
        for state in ("Booting", "Shutting Down", "Creating", "booted", ""):
            with self.subTest(state=state):
                got = plan([simulator(state=state)], [released(NOW - 1)])
                self.assertEqual((got.shutdowns, got.clearances, got.releases), ((), (), ()))

    def test_a_device_that_is_gone_has_its_record_cleared(self) -> None:
        record = released(NOW - 1)
        got = plan([], [record])
        self.assertEqual((got.shutdowns, got.clearances), ((), (record,)))

    def test_a_record_that_is_live_is_not_cleared_though_its_device_is_gone(self) -> None:
        self.assertEqual(plan([], [released(NOW + 60)]).clearances, ())

    def test_a_device_is_found_by_its_identifier_and_never_by_its_name(self) -> None:
        namesake = Device(protocol.TOOL_SIMCTL, UDID, (OTHER_UDID,), protocol.STATE_BOOTED)
        got = plan([namesake], [released(NOW - 1)])
        self.assertEqual((got.shutdowns, got.clearances), ((), (released(NOW - 1),)))

    def test_a_device_of_another_tool_is_never_shut_down_whatever_it_is_called(self) -> None:
        emulator = Device(protocol.TOOL_EMULATOR, UDID, ("4242", "Tue Dec  2 20:31:07 2026"), protocol.STATE_BOOTED)
        self.assertEqual(plan([emulator], [released(NOW - 1)]).shutdowns, ())

    def test_a_device_of_another_tool_is_not_found_by_any_word_of_its_handle_either(self) -> None:
        emulator = Device(protocol.TOOL_EMULATOR, "my-emulator", ("4242", "Tue Dec  2 20:31:07 2026"), protocol.STATE_BOOTED)
        for key in (emulator.name, *emulator.handle):
            for lease in (released(NOW - 1, key), attached(NOW - 1, key)):
                with self.subTest(key=key, session=lease.session):
                    got = plan([emulator], [lease])
                    self.assertEqual((got.shutdowns, got.releases, got.deletions), ((), (), ()))
                    self.assertEqual(got.clearances, (lease,))  # it names no device the listing holds

    def test_only_the_device_a_record_names_is_shut_down(self) -> None:
        mine, other = simulator(UDID), simulator(OTHER_UDID)
        got = plan([other, mine], [released(NOW - 1, UDID)])
        self.assertEqual([shutdown.device for shutdown in got.shutdowns], [mine])

    def test_the_shutdowns_come_in_the_order_of_the_identifiers(self) -> None:
        listing = [simulator(THIRD_UDID), simulator(UDID), simulator(OTHER_UDID)]
        leases = [released(NOW, THIRD_UDID), released(NOW, UDID), released(NOW, OTHER_UDID)]
        got = plan(listing, leases)
        self.assertEqual([shutdown.device.udid for shutdown in got.shutdowns], sorted([UDID, OTHER_UDID, THIRD_UDID]))

    def test_a_record_that_cannot_be_read_names_no_device_to_shut_down_and_clears_nothing(self) -> None:
        got = plan([simulator()], unreadable=[UDID])
        self.assertEqual((got.shutdowns, got.releases, got.clearances, got.deletions), ((), (), (), ()))
        self.assertEqual(plan([], unreadable=[UDID]).clearances, ())


class WhatIsNeverShutDownTest(unittest.TestCase):
    """A booted device that no attach leased is the user's, and stays as it is."""

    def test_a_booted_device_with_no_lease_is_not_shut_down_whatever_it_is_called(self) -> None:
        for name in ("my-other-device", "iPhone 17", UDID, devices.device_name(DEAD_ID), ""):
            with self.subTest(name=name):
                got = plan([simulator(name=name)])
                self.assertEqual((got.shutdowns, got.releases, got.clearances), ((), (), ()))

    def test_a_booted_device_whose_lease_is_live_is_not_shut_down(self) -> None:
        got = plan([simulator()], [attached(NOW + 1)])
        self.assertEqual((got.shutdowns, got.releases, got.clearances), ((), (), ()))

    def test_a_record_of_one_device_shuts_down_no_other_that_is_booted(self) -> None:
        listing = [simulator(UDID), simulator(OTHER_UDID), simulator(THIRD_UDID, name="my-other-device")]
        got = plan(listing, [released(NOW - 1, UDID)])
        self.assertEqual([shutdown.device.udid for shutdown in got.shutdowns], [UDID])

    def test_the_lease_of_a_drive_shuts_nothing_down(self) -> None:
        named = Device(protocol.TOOL_SIMCTL, devices.device_name(DEAD_ID), (UDID,), protocol.STATE_BOOTED)
        self.assertEqual(plan([named], [drive(NOW - 1)]).shutdowns, ())


class WhatIsNeverDeletedTest(unittest.TestCase):
    """No device of a lease of a shutdown is deleted: it is not the broker's to delete."""

    def test_a_device_whose_name_is_a_dead_tickets_is_not_deleted_while_a_lease_of_a_shutdown_names_it(self) -> None:
        name = devices.device_name(DEAD_ID)
        device = Device(protocol.TOOL_SIMCTL, name, (UDID,), protocol.STATE_BOOTED)
        for lease in (attached(NOW - 1, name), released(NOW - 1, name), attached(NOW + 60, name)):
            with self.subTest(session=lease.session, live=lease.deadline > NOW):
                self.assertEqual(plan([device], [lease]).deletions, ())

    def test_a_device_whose_identifier_a_lease_of_a_shutdown_names_is_not_deleted_whatever_its_name_is(self) -> None:
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(DEAD_ID), (UDID,), protocol.STATE_BOOTED)
        for lease in (attached(NOW - 1), released(NOW - 1), attached(NOW + 60)):
            with self.subTest(session=lease.session, live=lease.deadline > NOW):
                self.assertEqual(plan([device], [lease]).deletions, ())

    def test_a_lease_of_a_shutdown_that_names_another_device_keeps_nothing_from_deletion(self) -> None:
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(DEAD_ID), (UDID,), protocol.STATE_BOOTED)
        self.assertEqual(len(plan([device], [attached(NOW - 1, OTHER_UDID)]).deletions), 1)

    def test_a_device_without_a_lease_is_still_deleted_for_its_dead_ticket(self) -> None:
        name = devices.device_name(DEAD_ID)
        device = Device(protocol.TOOL_SIMCTL, name, (UDID,), protocol.STATE_BOOTED)
        self.assertEqual([deletion.device for deletion in plan([device]).deletions], [device])

    def test_the_lease_of_a_drive_still_deletes_its_device_once_it_is_not_live(self) -> None:
        name = devices.device_name(DEAD_ID)
        device = Device(protocol.TOOL_SIMCTL, name, (UDID,), protocol.STATE_BOOTED)
        got = plan([device], [drive(NOW - 1)])
        self.assertEqual([(d.device, d.reason) for d in got.deletions], [(device, protocol.DELETION_LEASE_EXPIRED)])


class ClearanceOfADriveTest(unittest.TestCase):
    """The lease of a drive is cleared once its device's name is gone from the listing, as it was before."""

    def test_a_lease_of_a_drive_is_cleared_when_no_device_bears_its_name_whatever_the_identifiers_are(self) -> None:
        lease = drive(NOW - 1)
        self.assertEqual(plan([simulator()], [lease]).clearances, (lease,))

    def test_the_clearances_of_both_kinds_come_in_the_order_of_the_devices(self) -> None:
        mine, theirs = released(NOW - 1, UDID), drive(NOW - 1)
        got = plan([], [mine, theirs])
        self.assertEqual([lease.device for lease in got.clearances], sorted([UDID, theirs.device]))


class DeterminismTest(unittest.TestCase):
    def test_the_same_inputs_give_the_same_plan_whatever_order_the_listing_and_the_leases_came_in(self) -> None:
        listing = [simulator(UDID), simulator(OTHER_UDID), simulator(THIRD_UDID)]
        leases = [attached(NOW, UDID), released(NOW - 1, OTHER_UDID), attached(NOW + 5, THIRD_UDID)]
        self.assertEqual(plan(listing, leases), plan(list(reversed(listing)), list(reversed(leases))))


if __name__ == "__main__":
    unittest.main()
