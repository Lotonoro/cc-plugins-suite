"""Process tests of the sweep's shutdown: the real client, the real adapter and the real lease store, on a scratch
state root, over the stand-in of `xcrun` (`stand_ins`), whose simulators are a file.

A device that an attach leased exists already, so each test puts a simulator in the stand-in's world, names it
in a lease record of the state root, and runs the `sweep` verb or a call that starts a sweep. What the tool was
asked, what is left in the world and in the records, and what the logs say are read from outside, as a person
would read them. No real simulator is reachable: the path holds the stand-ins first.
"""

from __future__ import annotations

import sys
import time
import unittest
from typing import Dict, List

from broker import protocol
from broker.clock import SystemClock
from broker.leases import Lease
from broker.stateroot import open_root
from broker.tests.process_case import ONLY_ON_MACOS
from broker.tests.stand_ins import BOOTED_AT
from broker.tests.support import wait_for_the_sweeps_of
from broker.tests.test_sweep_process import SweepProcessCase

ON_MACOS = unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER_UDID = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
NAME = "my-persistent-device"
LIST = ["simctl", "list", "devices", "--json"]


@ON_MACOS
class ShutdownProcessCase(SweepProcessCase):
    def put(self, lease: Lease) -> None:
        open_root(self.root, 12).leases(SystemClock()).write(lease)

    def release_record(self, seconds_left: int, udid: str = UDID, booted_at: str = BOOTED_AT) -> Lease:
        """A release record that runs `seconds_left` more seconds, which is none past its deadline, and keeps the
        boot time that the stand-in lists a simulator that is booted with unless another is given."""
        kept = Lease(udid, "", "", "", (), int(time.time()) + seconds_left, protocol.DISPOSITION_SHUTDOWN, booted_at)
        self.put(kept)
        return kept

    def attach_lease(self, seconds_left: int, udid: str = UDID) -> Lease:
        kept = Lease(
            udid,
            "b81c4e6a09d3",
            "session-2",
            "/work/app",
            ("xcrun", "simctl", "bootstatus", udid, "-b"),
            int(time.time()) + seconds_left,
            protocol.DISPOSITION_SHUTDOWN,
        )
        self.put(kept)
        return kept

    def leases(self) -> List[Lease]:
        return list(open_root(self.root, 12).leases(SystemClock()).read().held)

    def states(self) -> Dict[str, str]:
        return self.xcrun.states()


@ON_MACOS
class ShutdownByTheSweepVerbCase(ShutdownProcessCase):
    def test_the_booted_device_of_a_release_record_that_is_not_live_is_shut_down_and_the_record_cleared(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        self.release_record(-5)
        done = self.client("sweep")
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))
        self.assertEqual(self.states(), {UDID: "Shutdown"})
        self.assertEqual((self.leases(), self.xcrun.deleted()), ([], []))
        self.assertEqual(self.xcrun.calls(), [LIST, ["simctl", "shutdown", UDID], LIST])
        (line,) = self.deletions()
        self.assertEqual(
            (line["action"], line["result"], line["tool"], line["device"], line["reason"], line["detail"]),
            ("shutdown", "shut down", "simctl", NAME, "release past its deadline", None),
        )
        self.assertEqual(list(line), list(protocol.DELETION_KEYS))

    def test_a_shutdown_that_fails_leaves_the_device_booted_and_the_record_and_the_next_sweep_tries_it_again(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        kept = self.release_record(-5)
        self.xcrun.make("shutdown.fail")
        failed = self.client("sweep")
        self.assertEqual(failed.returncode, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertIn(f"shutdown failed: {NAME}: exit status 70: stand-in xcrun: shutdown failed", failed.stderr)
        self.assertEqual((self.states(), self.leases()), ({UDID: "Booted"}, [kept]))
        self.xcrun.unmake("shutdown.fail")
        done = self.client("sweep")
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))
        self.assertEqual((self.states(), self.leases()), ({UDID: "Shutdown"}, []))
        self.assertEqual(
            [(line["action"], line["result"], line["reason"]) for line in self.deletions()],
            [("shutdown", "failed", "release past its deadline"), ("shutdown", "shut down", "retry")],
        )

    def test_a_device_booted_again_since_the_record_was_made_is_left_booted_and_the_record_cleared_and_never_shut_down(
        self,
    ) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        self.release_record(-5)
        self.xcrun.hand_boot(UDID)  # a person boots it again, and the listing gives another time for it
        listed = self.xcrun.booted_ats()[UDID]
        self.assertNotEqual(listed, BOOTED_AT)
        done = self.client("sweep")
        self.assertEqual((done.returncode, done.stdout), (0, ""))
        self.assertEqual(  # the sweep that leaves a device booted says so, as it says what else it left undone
            done.stderr,
            f"sim-lock: sweep: device left booted: {NAME} is left booted: its boot time is {listed} and its "
            f"release record kept {BOOTED_AT}\n",
        )
        self.assertEqual((self.states(), self.leases()), ({UDID: "Booted"}, []))
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted(), self.deletions()), ([], [], []))
        self.assertEqual(self.xcrun.calls(), [LIST])  # the listing, and no call that changes a device
        (line,) = self.notes()
        self.assertEqual(line["event"], protocol.EVENT_LEFT_BOOTED)
        self.assertIn(NAME, line["detail"])

    def test_a_listing_that_gives_the_device_no_boot_time_leaves_it_booted_whatever_the_record_kept(self) -> None:
        for kept in (BOOTED_AT, ""):
            with self.subTest(kept=kept):
                self.xcrun.add(NAME, UDID, "Booted", "")
                self.release_record(-5, booted_at=kept)
                done = self.client("sweep")
                self.assertEqual((done.returncode, done.stdout), (0, ""))
                self.assertIn(f"device left booted: {NAME} is left booted: its boot time is not listed", done.stderr)
                self.assertEqual((self.states(), self.leases(), self.xcrun.shut_down()), ({UDID: "Booted"}, [], []))

    def test_a_record_that_is_live_leaves_its_device_booted_and_the_record_in_place(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        kept = self.release_record(600)
        self.assertEqual(self.client("sweep").returncode, 0)
        self.assertEqual((self.states(), self.leases(), self.xcrun.shut_down()), ({UDID: "Booted"}, [kept], []))

    def test_a_booted_device_no_one_attached_is_neither_shut_down_nor_deleted_by_any_sweep(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        self.xcrun.add("another", OTHER_UDID, "Booted")
        self.release_record(-5, OTHER_UDID)  # the record of one device is no say about another
        self.client("sweep")
        self.assertEqual(self.xcrun.shut_down(), [OTHER_UDID])
        for _ in range(3):
            self.sweep_by_a_client_call()
            self.assertEqual(self.client("sweep").returncode, 0)
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted()), ([OTHER_UDID], []))
        self.assertEqual(self.states(), {UDID: "Booted", OTHER_UDID: "Shutdown"})
        self.assertEqual([line["device"] for line in self.deletions()], ["another"])

    def test_no_call_of_a_sweep_that_shuts_a_device_down_names_all_or_booted_or_anything_but_the_identifier(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        self.xcrun.add("another", OTHER_UDID, "Booted")
        self.release_record(-5)
        self.client("sweep")
        self.assertEqual(self.xcrun.calls(), [LIST, ["simctl", "shutdown", UDID], LIST])
        self.assertEqual(self.states(), {UDID: "Shutdown", OTHER_UDID: "Booted"})


@ON_MACOS
class ReleaseByAClientCallCase(ShutdownProcessCase):
    def test_a_lease_that_is_not_live_is_released_by_the_sweep_a_client_call_starts_and_its_device_stays_booted(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        self.attach_lease(-5)
        before = int(time.time())
        self.sweep_by_a_client_call()
        (kept,) = self.leases()
        self.assertTrue(kept.is_release)
        self.assertEqual(kept.booted_at, BOOTED_AT)  # the time that the listing gave the device
        self.assertGreaterEqual(kept.deadline, before + protocol.RELEASE_SECONDS)
        self.assertLessEqual(kept.deadline, int(time.time()) + protocol.RELEASE_SECONDS)
        self.assertEqual((self.states(), self.xcrun.shut_down(), self.deletions()), ({UDID: "Booted"}, [], []))
        wait_for_the_sweeps_of(self, self.root, within=30.0)

    def test_a_lease_that_is_live_is_left_as_it_is(self) -> None:
        self.xcrun.add(NAME, UDID, "Booted")
        kept = self.attach_lease(600)
        self.sweep_by_a_client_call()
        self.assertEqual((self.leases(), self.states()), ([kept], {UDID: "Booted"}))


if __name__ == "__main__":
    unittest.main()
