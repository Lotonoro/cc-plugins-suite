"""Tests for the fake device tool of the sweep's ports: what a call does to the device it names, a person's boot, and
the bound on the listings that ends a test whose code asks again for ever.
"""

from __future__ import annotations

import unittest

from broker import protocol
from broker.devicetools import Deleted, Failure, ShutDown
from broker.policy import Device
from broker.tests.fake_devices import BOOTED_AGAIN_AT, BOOTED_AT, LISTING_LIMIT, FakeTool

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"


def booted(udid: str = UDID, name: str = "my-device", booted_at: str = BOOTED_AT) -> Device:
    return Device(protocol.TOOL_SIMCTL, name, (udid,), protocol.STATE_BOOTED, booted_at)


class CallTest(unittest.TestCase):
    def test_a_shutdown_acts_on_the_device_as_it_is_now_whatever_the_call_was_decided_on(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL, [booted()])
        decided_on = tool.devices[0]
        tool.boot_by_hand(UDID)  # the device was booted again after the listing the call was decided on
        self.assertIsInstance(tool.shutdown(decided_on), ShutDown)
        (kept,) = tool.devices
        self.assertEqual((kept.state, kept.booted_at), (protocol.STATE_SHUTDOWN, BOOTED_AGAIN_AT))

    def test_a_deletion_acts_on_the_device_as_it_is_now_too(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL, [booted(name="claude-sim-aaaaaaaaaaaa")])
        decided_on = tool.devices[0]
        tool.boot_by_hand(UDID)
        self.assertIsInstance(tool.delete(decided_on), Deleted)
        self.assertEqual(tool.devices, [])

    def test_a_call_changes_the_device_it_names_and_no_other(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL, [booted(), booted(OTHER, "my-other-device")])
        tool.shutdown(tool.devices[0])
        states = [(kept.name, kept.state) for kept in tool.devices]
        self.assertEqual(states, [("my-device", protocol.STATE_SHUTDOWN), ("my-other-device", protocol.STATE_BOOTED)])

    def test_a_boot_by_hand_boots_the_device_with_the_time_it_is_given_or_the_later_one(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL, [booted(), booted(OTHER, "my-other-device")])
        tool.set_state(UDID, protocol.STATE_SHUTDOWN)
        tool.boot_by_hand(UDID)
        tool.set_state(OTHER, protocol.STATE_SHUTDOWN)
        tool.boot_by_hand(OTHER, "2026-12-02T00:00:00Z")
        self.assertEqual(
            [(kept.state, kept.booted_at) for kept in tool.devices],
            [(protocol.STATE_BOOTED, BOOTED_AGAIN_AT), (protocol.STATE_BOOTED, "2026-12-02T00:00:00Z")],
        )


class ListingLimitTest(unittest.TestCase):
    def test_the_listing_after_the_limit_of_them_fails_the_test_with_a_message(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL, [booted()])
        for _ in range(LISTING_LIMIT):
            tool.list()
        with self.assertRaises(AssertionError) as failed:
            tool.list()
        self.assertEqual(
            str(failed.exception),
            f"the simctl tool was listed more than {LISTING_LIMIT} times in one test: something asks again for ever",
        )

    def test_each_tool_counts_its_own_listings(self) -> None:
        simulators, emulators = FakeTool(protocol.TOOL_SIMCTL), FakeTool(protocol.TOOL_EMULATOR)
        for _ in range(LISTING_LIMIT):
            simulators.list()
        emulators.list()  # a tool of its own has its own count
        self.assertEqual((simulators.listings, emulators.listings), (LISTING_LIMIT, 1))

    def test_a_listing_that_fails_counts_too(self) -> None:
        tool = FakeTool(protocol.TOOL_SIMCTL)
        tool.listing_failure = Failure("exit status 1")
        tool.list()
        self.assertEqual(tool.listings, 1)


if __name__ == "__main__":
    unittest.main()
