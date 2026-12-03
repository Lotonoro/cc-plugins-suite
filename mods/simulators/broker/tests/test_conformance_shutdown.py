"""The conformance cases of the sweep's shutdown: what `PROTOCOL.md` says of what a sweep does with the lease of a
shutdown, with the release record it becomes and with the deletion log's lines of the action `shutdown`, against the
broker's code.

`test_conformance` holds the readers of the file; `SWEEP_SHUTDOWN_RULES`, `LOG_ACTION_RULES`, `SWEEP_EXIT_RULES`
and `VERSION_RULES` of `conformance` hold the sentences these cases drive, and `NegativeControlTest` shows that a
change to any of them is found. The sweeps run on the real lease store over a scratch state root, with fake device
tools, but for the cases of the real simulator adapter, which run on the stand-in of `xcrun` that is the only one on
the path, so that nothing here can reach a real simulator.

- `ReleaseCase`: what a sweep does with the lease of a shutdown that is not live.
- `ShutdownCase`: which device a sweep shuts down, when, and what it leaves.
- `ShutdownLogCase`: the lines of the deletion log of the action `shutdown`, and the retry.
- `ExitCodeCase`: what a shutdown and a release that did not finish add to the code of a sweep.
- `StandInCase`: the real adapter's command, its target and its time.
- `VersionTwoCase`: what a client of version 2 leaves of what version 3 added to a sweep's work.
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
import unittest
from typing import Any, Dict, List, Optional
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure, ShutDown
from broker.emulators import Emulators
from broker.leases import Lease
from broker.logs import DeletionLog, SweepLog
from broker.policy import Device
from broker.simctl import Simctl
from broker.sweep import Outcome, Sweep
from broker.tests import stand_ins
from broker.tests.conformance import REASONS_OF_ACTION, log_line_problems
from broker.tests.fake_devices import BOOTED_AGAIN_AT
from broker.tests.process_case import ONLY_ON_MACOS, wait_until
from broker.tests.support import hold_in_another_process, process_exists
from broker.tests.test_conformance import Docs
from broker.tests.test_conformance_attach import UDID, a_client_of_version_2, attached, kept_boot_time, release_record
from broker.tests.test_leases import record_text
from broker.tests.test_sweep import NOW, SweepCase

ON_MACOS = unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
OTHER_UDID = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
NAME = "my-device"
DELETIONS = "The deletion log"
OTHER_STATES = ("Booting", "Shutting Down", "Creating", "")


class ShutdownSweepCase(SweepCase):
    """A sweep on the real lease store, and the devices of leases that a person made before any sweep did."""

    def setUp(self) -> None:
        super().setUp()
        self.store = self.root.leases(self.clock)

    def sweep(self, wait: int = 0, ended: Optional[str] = None, **changes: Any) -> Outcome:
        arguments: Dict[str, Any] = dict(scratch_parent=self.parent)
        arguments.update(changes)
        return Sweep(self.root, self.clock, [self.emulators, self.sims], self.store, **arguments).run(wait, ended)

    def device(
        self, state: str = protocol.STATE_BOOTED, udid: str = UDID, name: str = NAME, booted_at: Optional[str] = None
    ) -> Device:
        """A simulator that exists already, which the tool lists in the state given, as last booted at the time the
        file's release record keeps unless `booted_at` says another."""
        found = Device(protocol.TOOL_SIMCTL, name, (udid,), state, kept_boot_time() if booted_at is None else booted_at)
        self.sims.add(found)
        return found

    def put(self, lease: Lease) -> Lease:
        """Writes the lease's record as it is, whatever it is."""
        path = os.path.join(self.store.directory, lease.device + protocol.LEASE_SUFFIX)
        os.makedirs(self.store.directory, exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(record_text(lease))
        return lease

    def attach(self, seconds: int, udid: str = UDID, session: str = "session-2") -> Lease:
        """The lease of an attach that a session holds, and that runs `seconds` from now."""
        return self.put(dataclasses.replace(attached(self.clock.now() + seconds, session), device=udid))

    def release(self, seconds: int, udid: str = UDID, booted_at: Optional[str] = None) -> Lease:
        """The release record of a device, which runs `seconds` from now and keeps the boot time the file's does
        unless `booted_at` says another."""
        record = dataclasses.replace(release_record(self.clock.now() + seconds), device=udid)
        return self.put(record if booted_at is None else dataclasses.replace(record, booted_at=booted_at))

    def state_of(self, udid: str = UDID) -> str:
        (found,) = [device for device in self.sims.devices if device.udid == udid]
        return found.state

    def held(self) -> List[Lease]:
        return list(self.store.read().held)

    def deletion_lines(self, action: str) -> List[Dict[str, Any]]:
        return [line for line in self.deletions() if line["action"] == action]


class ReleaseCase(ShutdownSweepCase):
    """The paragraph of "The sweep" that begins "The end of a lease whose disposition is `shutdown`"."""

    def test_the_end_of_a_lease_of_a_shutdown_is_no_deletion(self) -> None:
        self.device()
        self.attach(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.deleted(), [])
        self.assertEqual(self.deletion_lines(Docs.values(DELETIONS, "action")[0]), [])

    def test_a_lease_that_is_not_live_is_released_whatever_state_its_device_is_in(self) -> None:
        for state in (protocol.STATE_BOOTED, protocol.STATE_SHUTDOWN, *OTHER_STATES):
            with self.subTest(state=state):
                self.sims.devices.clear()
                self.device(state)
                lease = self.attach(-1)
                self.assertEqual(self.sweep().code, 0)
                (kept,) = self.held()
                self.assertTrue(kept.is_release, f"{lease} was not released")
                self.assertEqual(self.state_of(), state)
        self.assertEqual(self.sims.shut_down(), [])

    def test_a_lease_that_is_live_is_not_released(self) -> None:
        self.device()
        lease = self.attach(60)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.held(), [lease])

    def test_a_lease_is_released_into_the_release_record_the_file_describes_which_keeps_the_device_as_it_is(self) -> None:
        device = self.device()
        self.attach(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.held(), [release_record(NOW + Docs.release_seconds())])
        self.assertEqual((self.sims.devices, self.sims.calls), ([device], ["list"]))

    def test_the_release_record_keeps_the_boot_time_the_listing_gave_the_device_whatever_state_the_device_is_in(self) -> None:
        for number, state in enumerate((protocol.STATE_BOOTED, protocol.STATE_SHUTDOWN, *OTHER_STATES)):
            listed = f"2026-12-01T10:00:{number:02d}Z"
            with self.subTest(state=state, listed=listed):
                self.sims.devices.clear()
                self.device(state, booted_at=listed)
                self.attach(-1)
                self.assertEqual(self.sweep().code, 0)
                (kept,) = self.held()
                self.assertEqual((kept.is_release, kept.booted_at), (True, listed))

    def test_the_release_record_keeps_the_time_as_the_listing_wrote_it_and_none_when_it_gave_none(self) -> None:
        for listed in ("2026-12-01T10:00:00+00:00", "yesterday, about ten", ""):
            with self.subTest(listed=listed):
                self.sims.devices.clear()
                self.device(booted_at=listed)
                self.attach(-1)
                self.assertEqual(self.sweep().code, 0)
                (kept,) = self.held()
                self.assertEqual(kept.booted_at, listed)

    def test_a_lease_that_changed_after_the_sweep_read_it_is_left_and_counted_among_the_records_it_did_not_remove(self) -> None:
        device = self.device()
        lease = self.attach(-1)
        changed = dataclasses.replace(lease, session="session-3")
        self.sims.during_list = lambda: self.put(changed)
        outcome = self.sweep()
        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(outcome.code, base + removal)
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("a lease could not be released"))
        self.assertIn(UDID, line["detail"])
        self.assertEqual((self.held(), self.sims.devices), ([changed], [device]))

    def test_a_lease_whose_device_is_not_listed_is_cleared_as_any_lease_that_is_not_live_is(self) -> None:
        self.attach(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.held(), [])

    def test_a_lease_that_is_live_is_not_cleared_though_its_device_is_not_listed(self) -> None:
        lease = self.attach(60)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.held(), [lease])

    def test_the_device_of_such_a_lease_is_never_deleted_whatever_it_is_called_and_whether_or_not_the_lease_is_live(self) -> None:
        ticket = self.ticket()  # dead, and the name of a device it made
        for seconds in (-1, 600):
            with self.subTest(seconds=seconds):
                self.sims.devices.clear()
                self.device(name=devices.device_name(ticket))
                self.attach(seconds)
                self.sweep()
                self.assertEqual(self.sims.deleted(), [])
                self.assertEqual(len(self.sims.devices), 1)
                self.clock.advance(1)

    def test_a_listing_that_fails_ends_the_sweep_before_it_deletes_shuts_down_or_releases_anything(self) -> None:
        dead = self.ticket()
        self.sim(dead)
        self.device()
        self.attach(-1)
        self.release(-1, OTHER_UDID)
        self.device(udid=OTHER_UDID, name="my-other-device")
        self.sims.listing_failure = Failure("exit status 72")
        before = self.held()
        base, listing, deletion, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + listing + deletion + removal)
        self.assertEqual((self.sims.deleted(), self.sims.shut_down(), self.held()), ([], [], before))


class ShutdownCase(ShutdownSweepCase):
    """The paragraph of "The sweep" that begins "A release record that is not live has its device shut down"."""

    def test_a_release_record_that_is_not_live_has_its_booted_device_shut_down_and_is_then_cleared(self) -> None:
        self.device()
        self.release(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([NAME], protocol.STATE_SHUTDOWN, []))
        self.assertEqual(self.sims.deleted(), [])

    def test_a_device_booted_again_since_the_record_was_made_is_left_booted_and_the_record_cleared_and_the_sweep_says_so(
        self,
    ) -> None:
        self.device()
        self.release(-1)
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)  # a person shuts it down, and boots it again
        self.sims.boot_by_hand(UDID)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, []))
        self.assertEqual(self.deletions(), [])
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("left booted"))
        self.assertIn(NAME, line["detail"])
        self.assertEqual(self.sims.deleted(), [])

    def test_a_device_with_no_boot_time_is_left_booted_whatever_the_record_kept_and_so_is_one_whose_record_kept_none(self) -> None:
        for what, listed, kept in (
            ("none listed", "", kept_boot_time()),
            ("none kept", kept_boot_time(), ""),
            ("none of either, which is not the same", "", ""),
        ):
            with self.subTest(what):
                self.sims.devices.clear()
                self.device(booted_at=listed)
                self.release(-1, booted_at=kept)
                self.assertEqual(self.sweep().code, 0)
                self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, []))
                self.assertEqual(self.notes()[-1]["event"], Docs.event("left booted"))

    def test_two_boot_times_are_the_same_when_their_texts_are_and_a_sweep_reads_none_as_a_time(self) -> None:
        text = kept_boot_time()
        for what, listed, same in (
            ("the same text", text, True),
            ("the same instant written as another text", text.replace("Z", "+00:00"), False),
            ("the same text in another case", text.lower(), False),
            ("a later time", "2099-01-01T00:00:00Z", False),
            ("an earlier time", "1999-01-01T00:00:00Z", False),
        ):
            with self.subTest(what):
                self.sims.devices.clear()
                self.sims.calls.clear()
                self.device(booted_at=listed)
                self.release(-1)
                self.assertEqual(self.sweep().code, 0)
                self.assertEqual(self.sims.shut_down(), [NAME] if same else [])
                self.assertEqual(self.state_of(), protocol.STATE_SHUTDOWN if same else protocol.STATE_BOOTED)
                self.assertEqual(self.held(), [])

    def test_the_record_of_a_device_left_booted_is_cleared_with_the_lease_lock_held_and_only_if_it_is_the_record_the_sweep_read(
        self,
    ) -> None:
        self.device(booted_at=BOOTED_AGAIN_AT)
        record = self.release(-1)
        changed = dataclasses.replace(record, deadline=record.deadline + 1)
        self.sims.during_list = lambda: self.put(changed)
        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + removal)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, [changed]))
        self.assertEqual(
            [line["event"] for line in self.notes()],
            [Docs.event("left booted"), Docs.event("a ticket's or a lease's, could not be removed")],
        )

    def test_a_lock_that_is_held_keeps_the_record_of_a_device_left_booted_and_the_sweep_says_so(self) -> None:
        self.device(booted_at=BOOTED_AGAIN_AT)
        record = self.release(-1)
        os.makedirs(os.path.dirname(self.store.lock_path), exist_ok=True)
        hold_in_another_process(self, self.store.lock_path)
        base, _, _, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + removal)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, [record]))
        self.assertEqual(
            [line["event"] for line in self.notes()],
            [Docs.event("left booted"), Docs.event("a ticket's or a lease's, could not be removed")],
        )

    def test_a_device_someone_booted_again_after_its_release_is_left_booted_by_the_sweep_that_ends_the_record(self) -> None:
        self.device()
        self.attach(-1)
        self.assertEqual(self.sweep().code, 0)  # released: the record keeps the boot time the listing gave
        self.assertEqual([record.booted_at for record in self.held()], [kept_boot_time()])
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)  # a person shuts it down, and boots it again
        self.sims.boot_by_hand(UDID)
        self.clock.advance(Docs.release_seconds())
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, []))

    def test_a_boot_between_the_deadline_of_a_lease_and_the_sweep_that_releases_it_is_the_boot_the_record_keeps(self) -> None:
        self.device()
        self.attach(-1)  # its deadline has passed, and no sweep has released it
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.sims.boot_by_hand(UDID)  # someone boots the device before the sweep
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual([record.booted_at for record in self.held()], [BOOTED_AGAIN_AT])
        self.clock.advance(Docs.release_seconds())
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([NAME], protocol.STATE_SHUTDOWN, []))

    def test_a_boot_between_the_listing_and_the_call_of_the_shutdown_is_not_seen_and_the_device_is_shut_down(self) -> None:
        self.device()
        self.release(-1)
        self.sims.during_shutdown = lambda device: self.sims.boot_by_hand(UDID)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([NAME], protocol.STATE_SHUTDOWN, []))

    def test_a_boot_time_that_changes_while_the_device_stays_booted_is_read_as_a_boot_and_the_device_is_left_booted(
        self,
    ) -> None:
        self.device()
        self.release(-1)
        self.sims.boot_by_hand(UDID)  # the device was booted all along: it is used, and its time moves
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, []))
        self.assertEqual([line["event"] for line in self.notes()], [Docs.event("left booted")])

    def test_a_release_record_is_not_live_at_its_deadline_and_is_live_a_second_before_it(self) -> None:
        self.device()
        self.release(100)
        self.clock.advance(99)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of()), ([], protocol.STATE_BOOTED))
        self.clock.advance(1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.held()), ([NAME], []))

    def test_a_release_record_whose_device_is_shut_down_already_is_cleared_and_nothing_is_shut_down(self) -> None:
        self.device(protocol.STATE_SHUTDOWN)
        self.release(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.held()), ([], []))

    def test_a_release_record_whose_device_is_gone_is_cleared_as_any_lease_that_is_not_live_is(self) -> None:
        self.release(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.held()), ([], []))

    def test_a_device_in_a_state_other_than_booted_and_shutdown_is_left_with_its_record_for_the_next_sweep(self) -> None:
        self.release(-1)
        for state in OTHER_STATES:
            with self.subTest(state=state):
                self.sims.devices.clear()
                self.device(state)
                self.assertEqual(self.sweep().code, 0)
                self.assertEqual((self.sims.shut_down(), len(self.held())), ([], 1))
        self.sims.devices.clear()
        self.device()  # booted at last
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.held()), ([NAME], []))

    def test_the_record_is_read_again_with_the_lease_lock_held_so_a_lock_that_is_held_stops_the_sweep(self) -> None:
        self.device()
        self.release(-1)
        os.makedirs(os.path.dirname(self.store.lock_path), exist_ok=True)
        hold_in_another_process(self, self.store.lock_path)
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + sum(protocol.SWEEP_STEPS))
        self.assertEqual((self.sims.shut_down(), self.state_of()), ([], protocol.STATE_BOOTED))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("could not go on"))
        self.assertIn(self.store.lock_path, line["detail"])

    def test_a_record_that_changed_after_the_sweep_read_it_keeps_its_device_and_its_record_and_the_sweep_says_so(self) -> None:
        self.device()
        record = self.release(-1)
        changed = dataclasses.replace(record, deadline=record.deadline + 1)
        self.sims.during_list = lambda: self.put(changed)
        outcome = self.sweep()
        base, _, deletion, _ = Docs.sweep_steps()
        self.assertEqual(outcome.code, base + deletion)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.held()), ([], protocol.STATE_BOOTED, [changed]))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("was not the record the sweep read"))
        self.assertIn(NAME, line["detail"])

    def test_a_shutdown_that_fails_or_times_out_leaves_the_device_booted_and_the_record_and_the_next_sweep_tries_it_again(self) -> None:
        for failure, result in (
            (Failure("exit status 1: Unable to shutdown"), protocol.RESULT_FAILED),
            (Failure("timed out after 60s", timed_out=True), protocol.RESULT_TIMED_OUT),
        ):
            with self.subTest(result=result):
                self.sims.devices.clear()
                self.device()
                record = self.release(-1)
                self.sims.shutdown_failures[NAME] = failure
                base, _, deletion, _ = Docs.sweep_steps()
                self.assertEqual(self.sweep().code, base + deletion)
                self.assertEqual((self.state_of(), self.held()), (protocol.STATE_BOOTED, [record]))
                line = self.deletion_lines(protocol.ACTION_SHUTDOWN)[-1]
                self.assertEqual((line["result"], line["detail"]), (result, failure.reason))
                self.sims.shutdown_failures.clear()
                self.assertEqual(self.sweep().code, 0)
                self.assertEqual((self.state_of(), self.held()), (protocol.STATE_SHUTDOWN, []))
                retry = self.deletion_lines(protocol.ACTION_SHUTDOWN)[-1]
                self.assertEqual((retry["result"], retry["reason"]), (protocol.RESULT_SHUT_DOWN, protocol.DELETION_RETRY))

    def test_a_sweep_shuts_down_no_device_that_no_release_record_that_is_not_live_names(self) -> None:
        self.device(udid=OTHER_UDID, name="someones-phone")  # booted, and no lease names it
        self.device(udid="0C5D7E19-2F4A-4B6D-8E1C-3A9F5B7D2E40", name="my-held-device")
        self.attach(600, "0C5D7E19-2F4A-4B6D-8E1C-3A9F5B7D2E40")  # a lease a session holds, live
        self.device(udid="1D6E8F2A-3A5B-4C7E-9F2D-4BA06C8E3F51", name="my-due-device")
        self.attach(-1, "1D6E8F2A-3A5B-4C7E-9F2D-4BA06C8E3F51")  # a lease a session holds, not live: released, not shut down
        self.device(udid="2E7F9A3B-4B6C-4D8F-A03E-5CB17D9F4A62", name="my-kept-device")
        self.release(600, "2E7F9A3B-4B6C-4D8F-A03E-5CB17D9F4A62")  # a release record that is live
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.shut_down(), [])
        self.assertEqual(
            sorted(device.state for device in self.sims.devices), [protocol.STATE_BOOTED] * 4
        )
        self.assertEqual(self.sims.deleted(), [])

    def test_a_sweep_shuts_down_the_device_of_a_release_record_that_is_not_live_and_no_other(self) -> None:
        self.device(udid=OTHER_UDID, name="someones-phone")
        self.device()
        self.release(-1)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.shut_down(), [NAME])
        self.assertEqual(
            {device.name: device.state for device in self.sims.devices},
            {"someones-phone": protocol.STATE_BOOTED, NAME: protocol.STATE_SHUTDOWN},
        )

    def test_a_booted_device_no_one_attached_is_neither_shut_down_nor_deleted_by_any_sweep(self) -> None:
        self.device(udid=OTHER_UDID, name="someones-phone")
        for _ in range(3):
            self.clock.advance(protocol.RELEASE_SECONDS * 2)
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.sims.deleted()), ([], []))
        self.assertEqual([device.state for device in self.sims.devices], [protocol.STATE_BOOTED])

    def test_an_emulator_is_never_shut_down_whatever_a_release_record_is_keyed_by(self) -> None:
        emulator = Device(protocol.TOOL_EMULATOR, "my-emulator", ("4242", "Tue Dec 2 20:31:07 2026"))
        self.emulators.add(emulator)
        for key in (emulator.name, *emulator.handle):
            self.release(-1, key)
        self.sweep()
        self.assertEqual((self.emulators.shut_down(), self.emulators.deleted()), ([], []))
        self.assertEqual(self.emulators.devices, [emulator])

    def test_a_sweep_that_has_shut_a_device_down_lists_again_and_clears_the_record_when_the_latest_listing_shows_it_shut_down(
        self,
    ) -> None:
        self.device()
        self.release(-1)
        self.sweep()
        self.assertEqual(self.sims.calls, ["list", f"shutdown {NAME}", "list"])
        self.assertEqual(self.held(), [])

    def test_a_sweep_that_has_shut_nothing_down_lists_once(self) -> None:
        self.device()
        self.release(600)
        self.sweep()
        self.assertEqual(self.sims.calls, ["list"])

    def test_a_record_whose_device_the_latest_listing_still_shows_booted_is_not_cleared(self) -> None:
        self.device()
        record = self.release(-1)
        with mock.patch.object(self.sims, "shutdown", return_value=ShutDown()):  # it says it ended well, and did nothing
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.state_of(), self.held()), (protocol.STATE_BOOTED, [record]))

    def test_a_listing_that_fails_after_a_shutdown_leaves_the_record_and_the_sweep_says_so(self) -> None:
        self.device()
        record = self.release(-1)
        self.sims.during_list = lambda: setattr(self.sims, "listing_failure", Failure("exit status 1"))
        base, listing, _, removal = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + listing + removal)
        self.assertEqual((self.sims.shut_down(), self.held()), ([NAME], [record]))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("went no further"))
        self.assertTrue(line["detail"].endswith("no record is removed"), line["detail"])


class ShutdownLogCase(ShutdownSweepCase):
    """The deletion log's text of the action `shutdown`: its lines, their results and reasons, and the retry."""

    def test_a_sweep_adds_a_line_for_each_shutdown_it_starts_whether_it_ends_well_or_not(self) -> None:
        self.device()
        self.release(-1)
        self.device(udid=OTHER_UDID, name="my-other-device")
        self.release(-1, OTHER_UDID)
        self.sims.shutdown_failures["my-other-device"] = Failure("timed out after 60s", timed_out=True)
        self.sims.during_shutdown = lambda device: self.clock.advance(7)
        self.sweep()
        lines = self.deletion_lines(Docs.values(DELETIONS, "action")[1])
        self.assertEqual([line["device"] for line in lines], [NAME, "my-other-device"])
        self.assertEqual([line["at"] for line in lines], [NOW, NOW + 7])
        results = Docs.values(DELETIONS, "result")
        self.assertEqual([line["result"] for line in lines], [results[3], results[2]])
        for line in lines:
            self.assertEqual(list(line), Docs.fields(DELETIONS))
            self.assertEqual(line["tool"], protocol.TOOL_SIMCTL)
            self.assertEqual(line["reason"], Docs.fields(DELETIONS, 1)[3])
            self.assertEqual(log_line_problems(line), [])
            self.assertEqual(line["detail"] is None, line["result"] == results[3])
        self.assertEqual(lines[1]["detail"], "timed out after 60s")

    def test_every_line_a_sweep_writes_has_a_result_and_a_reason_that_belong_to_its_action(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)  # a deletion
        self.device()
        self.release(-1)  # a shutdown
        self.device(udid=OTHER_UDID, name="my-other-device")
        self.release(-1, OTHER_UDID)
        self.sims.shutdown_failures["my-other-device"] = Failure("exit status 1")
        self.sweep()
        self.sims.shutdown_failures.clear()
        self.sweep()  # a retry
        lines = self.deletions()
        self.assertEqual({line["action"] for line in lines}, set(protocol.ACTIONS))
        for line in lines:
            with self.subTest(line=line):
                self.assertEqual(log_line_problems(line), [])
                self.assertIn(line["reason"], REASONS_OF_ACTION[line["action"]])

    def test_the_reason_of_a_shutdown_is_the_files_for_a_release_record_past_its_deadline_and_then_a_retry(self) -> None:
        self.device()
        self.release(-1)
        self.sims.shutdown_failures[NAME] = Failure("exit status 1")
        self.sweep()
        self.sims.shutdown_failures.clear()
        self.sweep()
        reasons = Docs.fields(DELETIONS, 1)
        self.assertEqual(
            [line["reason"] for line in self.deletion_lines(protocol.ACTION_SHUTDOWN)], [reasons[3], reasons[4]]
        )

    def test_a_deletion_that_failed_does_not_make_a_shutdown_of_a_device_of_that_name_a_retry_and_nor_the_other_way_round(self) -> None:
        log = DeletionLog(self.root.state_dir)
        log.record(NOW, protocol.TOOL_SIMCTL, NAME, protocol.DELETION_DEAD_TICKET, protocol.RESULT_FAILED, "exit status 1")
        self.device()
        self.release(-1)
        self.sweep()
        self.assertEqual(self.deletion_lines(protocol.ACTION_SHUTDOWN)[-1]["reason"], protocol.SHUTDOWN_RELEASE_EXPIRED)
        log.record(
            NOW, protocol.TOOL_SIMCTL, "my-other-device", protocol.SHUTDOWN_RELEASE_EXPIRED, protocol.RESULT_FAILED,
            "exit status 1", protocol.ACTION_SHUTDOWN,
        )  # fmt: skip
        self.assertEqual(log.last_result("my-other-device"), None)
        self.assertEqual(log.last_result("my-other-device", protocol.ACTION_SHUTDOWN), protocol.RESULT_FAILED)

    def test_the_log_keeps_the_latest_lines_the_file_gives_whatever_their_action(self) -> None:
        kept = Docs.log_kept(DELETIONS)
        log = DeletionLog(self.root.state_dir)
        for number in range(kept + 5):
            action = protocol.ACTIONS[number % 2]
            log.record(NOW + number, protocol.TOOL_SIMCTL, NAME, protocol.DELETION_RETRY, protocol.ACTION_RESULTS[action][0], None, action)
        self.assertEqual([line["at"] for line in self.deletions()], [NOW + number for number in range(5, kept + 5)])


class ExitCodeCase(ShutdownSweepCase):
    """The row of "Exit codes" for a sweep that left steps undone: what a shutdown and a release add to it."""

    def test_a_shutdown_that_did_not_happen_adds_the_deletion_step_to_the_base(self) -> None:
        self.device()
        self.release(-1)
        self.sims.shutdown_failures[NAME] = Failure("exit status 1")
        base, _, deletion, _ = Docs.sweep_steps()
        self.assertEqual(self.sweep().code, base + deletion)

    def test_a_lease_that_was_not_released_adds_the_removal_step_to_the_base(self) -> None:
        self.device()
        self.attach(-1)
        base, _, _, removal = Docs.sweep_steps()
        with mock.patch.object(self.store, "release", return_value=None):
            self.assertEqual(self.sweep().code, base + removal)


class StandInCase(SweepCase):
    """The real simulator adapter, on the stand-in of `xcrun` that is the only one on the path."""

    def setUp(self) -> None:
        super().setUp()
        self.xcrun = stand_ins.Xcrun(self.dir)
        self.ps = stand_ins.Ps(self.dir)
        self.store = self.root.leases(self.clock)
        patch = mock.patch.dict(os.environ, {"PATH": os.pathsep.join((self.xcrun.bin, self.ps.bin))})
        patch.start()
        self.addCleanup(patch.stop)

    def real(self, simctl: Optional[Simctl] = None) -> Sweep:
        return Sweep(
            self.root, self.clock, [Emulators(), simctl or Simctl()], self.store, scratch_parent=self.parent
        )

    def due(self, state: str = protocol.STATE_BOOTED) -> Lease:
        """A device the stand-in lists in the state given, and the release record that is not live which names it and
        keeps the time the stand-in lists the device as last booted at."""
        self.xcrun.add(NAME, UDID, state, kept_boot_time())
        kept = release_record(NOW - 1)
        os.makedirs(self.store.directory, exist_ok=True)
        with open(os.path.join(self.store.directory, UDID + protocol.LEASE_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write(record_text(kept))
        return kept

    def test_a_simulator_is_shut_down_by_the_files_command_with_the_identifier_its_listing_gave_it_and_no_other_target(self) -> None:
        listing, _, _ = Docs.sweep_commands()
        shutdown = Docs.shutdown_command()
        self.assertEqual(shutdown[0], "xcrun")
        self.due()
        self.assertEqual(self.real().run(0), Outcome(0, ()))
        self.assertEqual(self.xcrun.calls(), [listing[1:], [*shutdown[1:], UDID], listing[1:]])
        self.assertEqual(self.xcrun.states(), {UDID: protocol.STATE_SHUTDOWN})
        self.assertEqual((self.xcrun.deleted(), self.store.read().held), ([], ()))

    def test_a_simulator_booted_again_since_the_record_was_made_is_left_booted_and_no_call_shuts_it_down(self) -> None:
        listing, _, _ = Docs.sweep_commands()
        self.due()
        self.xcrun.hand_boot(UDID)  # a person boots it again: the stand-in lists it with a time of its own
        self.assertNotEqual(self.xcrun.booted_ats()[UDID], kept_boot_time())
        outcome = self.real().run(0)
        self.assertEqual(outcome.code, 0)
        self.assertEqual(self.xcrun.calls(), [listing[1:]])
        self.assertEqual((self.xcrun.states(), self.xcrun.shut_down(), self.store.read().held), ({UDID: protocol.STATE_BOOTED}, [], ()))
        self.assertEqual(len(outcome.notes), 1)
        self.assertTrue(outcome.notes[0].startswith(Docs.event("left booted")), outcome.notes)

    def test_the_boot_time_of_a_simulator_is_the_text_of_the_first_of_the_files_two_fields_that_its_entry_has_as_a_text(
        self,
    ) -> None:
        first, second = Docs.boot_time_keys()
        self.assertEqual((first, second), tuple(protocol.LISTING_BOOT_TIME_KEYS))
        self.xcrun.add(NAME, UDID, protocol.STATE_BOOTED, "")
        for what, fields, wanted in (
            ("only the second", {second: "second"}, "second"),
            ("both", {first: "first", second: "second"}, "first"),
            ("only the first", {first: "first", second: None}, "first"),
            ("the first is no text", {first: 12, second: "second"}, "second"),
            ("neither", {first: None, second: None}, ""),
            ("neither is a text", {first: None, second: ["second"]}, ""),
        ):
            with self.subTest(what):
                self.xcrun.give(UDID, **fields)
                got = Simctl().list()
                assert hasattr(got, "devices")
                (found,) = got.devices
                self.assertEqual(found.booted_at, wanted)

    def test_a_target_that_is_no_identifier_is_refused_before_the_tool_is_called_and_so_is_an_emulator(self) -> None:
        for handle in (("all",), ("booted",), (NAME,), (), (UDID, UDID), (UDID + " ",), ("-" + UDID,)):
            with self.subTest(handle=handle):
                got = Simctl().shutdown(Device(protocol.TOOL_SIMCTL, NAME, handle, protocol.STATE_BOOTED))
                self.assertIsInstance(got, Failure)
        self.assertIsInstance(
            Simctl().shutdown(Device(protocol.TOOL_EMULATOR, NAME, (UDID,), protocol.STATE_BOOTED)), Failure
        )
        self.assertIsInstance(Emulators().shutdown(Device(protocol.TOOL_EMULATOR, NAME, ("4242", "x"))), Failure)
        self.assertEqual(self.xcrun.calls(), [])

    def test_a_call_is_given_the_seconds_the_file_gives_a_shutdown(self) -> None:
        self.assertEqual(Simctl().shutdown_seconds, Docs.shutdown_seconds())

    def test_the_sweep_reads_the_state_the_listing_gives_each_simulator(self) -> None:
        self.xcrun.add("a", "UDID-A", protocol.STATE_BOOTED)
        self.xcrun.add("b", "UDID-B", protocol.STATE_SHUTDOWN)
        got = Simctl().list()
        assert hasattr(got, "devices")
        self.assertEqual([(device.name, device.state) for device in got.devices], [("a", "Booted"), ("b", "Shutdown")])

    @ON_MACOS
    def test_a_shutdown_that_outlasts_its_time_is_killed_with_its_process_group_and_reaped(self) -> None:
        self.xcrun.add(NAME, UDID, protocol.STATE_BOOTED)
        self.xcrun.make("shutdown.hang")
        got = Simctl(shutdown_seconds=1).shutdown(Device(protocol.TOOL_SIMCTL, NAME, (UDID,), protocol.STATE_BOOTED))
        self.assertEqual(got, Failure("timed out after 1s", timed_out=True))
        direct, grandchild = self.xcrun.wait_for_pids("shutdown")
        self.assertTrue(wait_until(lambda: not process_exists(direct) and not process_exists(grandchild), within=5.0))
        self.assertEqual(self.xcrun.states(), {UDID: protocol.STATE_BOOTED})

    def check_the_shutdown_is_tried_again(self, control: str, simctl: Simctl, result: str, detail: str) -> None:
        record = self.due()
        self.xcrun.make(control)
        base, _, deletion, _ = Docs.sweep_steps()
        self.assertEqual(self.real(simctl).run(0).code, base + deletion)
        self.assertEqual((self.xcrun.states(), self.store.read().held), ({UDID: protocol.STATE_BOOTED}, (record,)))
        (line,) = self.deletions()
        self.assertEqual((line["action"], line["result"], line["detail"]), (protocol.ACTION_SHUTDOWN, result, detail))
        self.xcrun.unmake(control)
        self.assertEqual(self.real(simctl).run(0).code, 0)
        self.assertEqual((self.xcrun.states(), self.store.read().held), ({UDID: protocol.STATE_SHUTDOWN}, ()))
        retry = self.deletions()[-1]
        self.assertEqual((retry["result"], retry["reason"]), (protocol.RESULT_SHUT_DOWN, protocol.DELETION_RETRY))

    def test_a_shutdown_that_fails_leaves_the_simulator_booted_and_the_next_sweep_tries_it_again(self) -> None:
        self.check_the_shutdown_is_tried_again(
            "shutdown.fail", Simctl(), protocol.RESULT_FAILED, "exit status 70: stand-in xcrun: shutdown failed"
        )

    @ON_MACOS
    def test_a_shutdown_that_times_out_leaves_the_simulator_booted_and_the_next_sweep_tries_it_again(self) -> None:
        self.check_the_shutdown_is_tried_again(
            "shutdown.hang", Simctl(shutdown_seconds=1), protocol.RESULT_TIMED_OUT, "timed out after 1s"
        )
        direct, grandchild = self.xcrun.wait_for_pids("shutdown")
        self.assertTrue(wait_until(lambda: not process_exists(direct) and not process_exists(grandchild), within=5.0))

    def test_no_call_of_a_sweep_that_shuts_a_device_down_names_all_or_booted(self) -> None:
        self.due()
        self.xcrun.add("someones-phone", OTHER_UDID, protocol.STATE_BOOTED)
        self.real().run(0)
        words = {word for call in self.xcrun.calls() for word in call}
        self.assertEqual(words & {"all", "booted"}, set())
        self.assertEqual(self.xcrun.shut_down(), [UDID])
        self.assertEqual(self.xcrun.states(), {UDID: protocol.STATE_SHUTDOWN, OTHER_UDID: protocol.STATE_BOOTED})


class VersionTwoCase(ShutdownSweepCase):
    """What a client of version 2 leaves of what version 3 added to a sweep's work."""

    def test_a_sweep_of_version_2_leaves_the_booted_device_of_a_release_record_alone_and_never_clears_the_record(self) -> None:
        self.device()
        record = self.release(-1)
        path = os.path.join(self.store.directory, UDID + protocol.LEASE_SUFFIX)
        with open(path, encoding="utf-8") as handle:
            before = handle.read()
        with a_client_of_version_2():
            self.assertEqual(self.store.read().held, ())
            self.assertEqual([item.name for item in self.store.read().unreadable], [UDID])
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of()), ([], protocol.STATE_BOOTED))
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), before)
        self.assertEqual(self.held(), [record])  # version 3 reads it again as the record it is

    def test_a_sweep_of_version_2_leaves_the_lease_of_an_attach_and_its_device_alone_too(self) -> None:
        self.device()
        lease = self.attach(-1)
        with a_client_of_version_2():
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.deleted(), self.sims.shut_down(), self.held()), ([], [], [lease]))

    def test_a_client_of_version_2_reads_the_lines_of_the_action_it_writes_and_passes_over_the_rest(self) -> None:
        log = DeletionLog(self.root.state_dir)
        log.record(NOW, protocol.TOOL_SIMCTL, NAME, protocol.SHUTDOWN_RELEASE_EXPIRED, protocol.RESULT_FAILED, "x", protocol.ACTION_SHUTDOWN)
        self.assertIsNone(log.last_result(NAME))  # what a client of version 2 asks: the latest line of its own action
        self.assertEqual(log.last_result(NAME, protocol.ACTION_SHUTDOWN), protocol.RESULT_FAILED)
        with open(log.path, encoding="utf-8") as handle:
            (line,) = [json.loads(text) for text in handle.read().splitlines()]
        self.assertEqual(list(line), Docs.fields(DELETIONS))  # the lines keep the form version 2 writes

    def test_no_client_reads_a_line_of_the_sweep_log_by_its_event_so_an_event_added_to_it_is_an_addition(self) -> None:
        self.assertEqual(sorted(name for name in dir(SweepLog) if not name.startswith("_")), ["note", "path"])
        self.assertEqual(Docs.version_event(), protocol.EVENT_LEFT_BOOTED)
        self.assertEqual(Docs.version_event(), Docs.event("left booted"))
        self.assertIn(Docs.version_event(), protocol.SWEEP_EVENTS)

    def test_a_deletion_of_version_2_is_still_a_line_of_the_action_it_wrote(self) -> None:
        ticket = self.ticket()
        self.sim(ticket)
        self.sweep()
        (line,) = self.deletions()
        self.assertEqual(line["action"], protocol.ACTION_DELETE)
        self.assertEqual(line["result"], protocol.RESULT_DELETED)


if __name__ == "__main__":
    unittest.main()
