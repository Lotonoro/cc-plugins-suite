"""Tests for what the sweep does with the leases of an attach: it releases one that is not live into a release
record, and shuts down the device of a release record that is not live, which is the only thing it shuts down.

The device tools and the leases are fakes, as in `test_sweep`. A device of an attach exists already and bears no
prefix, so the sweep never deletes it: the tests show what it asks of the tool, what it leaves in the leases and
what the logs say. The decision itself is tested apart, from values alone, in `test_shutdown_policy`.
"""

from __future__ import annotations

import dataclasses
from typing import Optional
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure, ShutDown
from broker.errors import StateError
from broker.leases import Lease
from broker.logs import DeletionLog
from broker.policy import Device
from broker.sweep import Outcome
from broker.tests.fake_devices import BOOTED_AGAIN_AT, BOOTED_AT
from broker.tests.test_sweep import NOW, SweepCase

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER_UDID = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
RELEASE = protocol.RELEASE_SECONDS


class AttachCase(SweepCase):
    def device(
        self, udid: str = UDID, state: str = protocol.STATE_BOOTED, name: str = "my-device", booted_at: str = BOOTED_AT
    ) -> Device:
        """A simulator that exists already, which the tool lists as last booted at `booted_at`."""
        found = Device(protocol.TOOL_SIMCTL, name, (udid,), state, booted_at)
        self.sims.add(found)
        return found

    def attached(self, device: Device, seconds_left: int) -> Lease:
        """The lease of an attach that runs `seconds_left` more seconds, which a session holds."""
        kept = Lease(
            device.udid,
            "b81c4e6a09d3",
            "session-2",
            "/work/app",
            ("xcrun", "simctl", "bootstatus", device.udid, "-b"),
            NOW + seconds_left,
            protocol.DISPOSITION_SHUTDOWN,
        )
        self.leases.leases.append(kept)
        return kept

    def released(self, device: Device, seconds_left: int, booted_at: Optional[str] = None) -> Lease:
        """The release record of the device, which runs `seconds_left` more seconds and kept the time the device
        was booted at when it was made, unless `booted_at` says another."""
        kept = Lease(
            device.udid,
            "",
            "",
            "",
            (),
            NOW + seconds_left,
            protocol.DISPOSITION_SHUTDOWN,
            device.booted_at if booted_at is None else booted_at,
        )
        self.leases.leases.append(kept)
        return kept

    def state_of(self, udid: str = UDID) -> str:
        (found,) = [device for device in self.sims.devices if device.udid == udid]
        return found.state


class ReleaseTest(AttachCase):
    def test_a_lease_that_is_not_live_is_released_and_its_device_stays_booted_and_listed(self) -> None:
        device = self.device()
        lease = self.attached(device, -1)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual(
            self.leases.leases,
            [Lease(UDID, "", "", "", (), NOW + RELEASE, protocol.DISPOSITION_SHUTDOWN, BOOTED_AT)],
        )
        self.assertEqual((self.leases.released, self.leases.cleared), ([lease], []))
        self.assertEqual((self.sims.devices, self.sims.calls), ([device], ["list"]))
        self.assertEqual((self.deletions(), self.notes()), ([], []))

    def test_the_release_record_keeps_the_time_the_listing_gave_for_the_boot_of_the_device(self) -> None:
        for number, booted_at in enumerate((BOOTED_AT, BOOTED_AGAIN_AT, "")):
            udid = f"3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B{number:02d}"
            with self.subTest(booted_at=booted_at):
                self.attached(self.device(udid, name=f"device-{number}", booted_at=booted_at), -1)
                self.sweep()
                (kept,) = [record for record in self.leases.leases if record.device == udid]
                self.assertEqual((kept.is_release, kept.booted_at), (True, booted_at))

    def test_the_release_record_keeps_the_time_whatever_state_the_device_is_in(self) -> None:
        for number, state in enumerate((protocol.STATE_SHUTDOWN, "Booting", "Shutting Down")):
            udid = f"3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1C{number:02d}"
            with self.subTest(state=state):
                self.attached(self.device(udid, state, f"device-{number}", BOOTED_AGAIN_AT), -1)
                self.sweep()
                (kept,) = [record for record in self.leases.leases if record.device == udid]
                self.assertEqual((kept.is_release, kept.booted_at), (True, BOOTED_AGAIN_AT))

    def test_the_release_record_runs_from_the_time_of_the_release_whenever_the_lease_ended(self) -> None:
        self.attached(self.device(), -5000)
        self.sweep()
        (record,) = self.leases.leases
        self.assertEqual(record.deadline, NOW + RELEASE)

    def test_a_lease_at_its_deadline_is_not_live_and_is_released(self) -> None:
        self.attached(self.device(), 0)
        self.sweep()
        self.assertTrue(self.leases.leases[0].is_release)

    def test_a_lease_that_is_live_is_left_as_it_is(self) -> None:
        lease = self.attached(self.device(), 1)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual((self.leases.leases, self.leases.released), ([lease], []))

    def test_a_release_record_that_is_live_is_neither_released_again_nor_cleared_nor_shut_down(self) -> None:
        record = self.released(self.device(), 60)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual((self.leases.leases, self.leases.released, self.leases.cleared), ([record], [], []))
        self.assertEqual(self.sims.shut_down(), [])

    def test_a_lease_whose_device_is_not_listed_is_cleared_and_not_released(self) -> None:
        lease = self.attached(self.device(), -1)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.leases.cleared, self.leases.released, self.leases.leases), ([lease], [], []))

    def test_a_lease_that_cannot_be_released_keeps_its_record_and_says_so(self) -> None:
        device = self.device()
        lease = self.attached(device, -1)
        self.leases.release_failing = StateError("cannot write the lease")
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "record not removed")
        self.assertIn(UDID, line["detail"])
        self.assertIn("cannot write the lease", line["detail"])
        self.assertEqual((self.leases.leases, self.sims.devices), ([lease], [device]))

    def test_a_lease_that_is_not_the_one_read_when_it_is_to_be_released_stays_and_the_sweep_says_so(self) -> None:
        lease = self.attached(self.device(), -1)
        with mock.patch.object(self.leases, "release", return_value=None):
            outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "record not removed")
        self.assertIn(UDID, line["detail"])
        self.assertEqual(self.leases.leases, [lease])

    def test_a_lease_that_is_released_is_never_shut_down_in_the_sweep_that_releases_it(self) -> None:
        self.attached(self.device(), -1)
        self.sweep()
        self.assertEqual(self.sims.shut_down(), [])
        self.assertEqual(self.state_of(), protocol.STATE_BOOTED)

    def test_the_device_of_a_lease_that_is_not_live_is_never_deleted_whatever_it_is_called(self) -> None:
        ticket = self.ticket()
        device = self.device(name=devices.device_name(ticket))  # a name that is a dead ticket's: it is the lease that rules
        self.attached(device, -1)
        self.sweep()
        self.assertEqual(self.sims.deleted(), [])
        self.assertEqual(self.sims.devices, [device])


class ShutdownTest(AttachCase):
    def test_the_device_of_a_release_record_that_is_not_live_is_shut_down_and_the_record_cleared(self) -> None:
        device = self.device()
        record = self.released(device, -1)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual(self.sims.calls, ["list", f"shutdown {device.name}", "list"])
        self.assertEqual(self.state_of(), protocol.STATE_SHUTDOWN)
        self.assertEqual((self.leases.cleared, self.leases.leases), ([record], []))
        self.assertEqual(
            self.deletions(),
            [
                {
                    "at": NOW,
                    "action": "shutdown",
                    "result": "shut down",
                    "tool": "simctl",
                    "device": device.name,
                    "reason": "release past its deadline",
                    "detail": None,
                }
            ],
        )

    def test_the_device_stays_listed_and_is_never_deleted(self) -> None:
        device = self.device()
        self.released(device, -1)
        self.sweep()
        self.assertEqual(self.sims.deleted(), [])
        self.assertEqual([found.udid for found in self.sims.devices], [device.udid])

    def test_a_device_booted_again_since_its_record_kept_the_time_is_left_booted_and_the_record_cleared_and_the_sweep_says_so(
        self,
    ) -> None:
        device = self.device(booted_at=BOOTED_AGAIN_AT)
        record = self.released(device, -1, booted_at=BOOTED_AT)
        said = f"{device.name} is left booted: its boot time is {BOOTED_AGAIN_AT} and its release record kept {BOOTED_AT}"
        self.assertEqual(self.sweep(), Outcome(0, (f"device left booted: {said}",)))
        self.assertEqual((self.sims.shut_down(), self.sims.deleted(), self.state_of()), ([], [], protocol.STATE_BOOTED))
        self.assertEqual((self.leases.cleared, self.leases.leases), ([record], []))
        self.assertEqual((self.sims.calls, self.deletions()), (["list"], []))
        (line,) = self.notes()
        self.assertEqual((line["event"], line["detail"]), ("device left booted", said))

    def test_a_device_the_listing_gives_no_boot_time_for_is_left_booted_and_the_sweep_says_so(self) -> None:
        device = self.device(booted_at="")
        record = self.released(device, -1, booted_at=BOOTED_AT)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.leases.cleared), ([], protocol.STATE_BOOTED, [record]))
        (line,) = self.notes()
        self.assertEqual(line["detail"], f"{device.name} is left booted: its boot time is not listed and its release record kept {BOOTED_AT}")

    def test_a_record_that_kept_no_boot_time_leaves_its_device_booted_and_the_sweep_says_so(self) -> None:
        device = self.device()
        record = self.released(device, -1, booted_at="")
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.state_of(), self.leases.cleared), ([], protocol.STATE_BOOTED, [record]))
        (line,) = self.notes()
        self.assertEqual(line["detail"], f"{device.name} is left booted: its boot time is {BOOTED_AT} and its release record kept none")

    def test_a_device_booted_by_hand_after_its_release_is_left_booted_when_the_record_ends_and_one_that_was_not_is_shut_down(
        self,
    ) -> None:
        by_hand = self.device(UDID, name="booted-by-hand")
        untouched = self.device(OTHER_UDID, name="untouched")
        self.attached(by_hand, -1)
        self.attached(untouched, -1)
        self.assertEqual(self.sweep(), Outcome(0, ()))  # the release: both are released with the boot they were listed with
        self.assertEqual(self.sims.shut_down(), [])
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)  # a person shuts it down, and then boots it again
        self.sims.boot_by_hand(UDID)
        self.clock.advance(RELEASE)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.shut_down(), ["untouched"])
        self.assertEqual(
            {found.name: found.state for found in self.sims.devices},
            {"booted-by-hand": protocol.STATE_BOOTED, "untouched": protocol.STATE_SHUTDOWN},
        )
        self.assertEqual(self.leases.leases, [])
        self.assertEqual([line["device"] for line in self.deletions()], ["untouched"])

    def test_a_record_at_its_deadline_is_not_live_and_one_second_before_it_is_live(self) -> None:
        self.released(self.device(), 0)
        self.sweep()
        self.assertEqual(self.sims.shut_down(), ["my-device"])
        other = self.device(OTHER_UDID, name="another")
        self.released(other, 1)
        self.sweep()
        self.assertEqual(self.sims.shut_down(), ["my-device"])

    def test_the_time_of_the_line_is_the_time_the_shutdown_started(self) -> None:
        self.released(self.device(), -1)
        self.sims.during_shutdown = lambda device: self.clock.advance(7)
        self.sweep()
        self.assertEqual([line["at"] for line in self.deletions()], [NOW])
        self.assertEqual(self.clock.now(), NOW + 7)

    def test_the_tool_is_called_with_the_gate_free(self) -> None:
        self.released(self.device(), -1)
        self.sweep()
        self.assertEqual(set(self.sims.gate_held_in_a_call), {False})

    def test_a_device_that_is_shut_down_already_has_its_record_cleared_and_is_not_asked_to_shut_down_again(self) -> None:
        record = self.released(self.device(state=protocol.STATE_SHUTDOWN), -1)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual((self.sims.shut_down(), self.leases.cleared, self.leases.leases), ([], [record], []))
        self.assertEqual(self.deletions(), [])

    def test_a_device_that_is_gone_has_its_record_cleared(self) -> None:
        record = self.released(self.device(), -1)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.leases.cleared), ([], [record]))

    def test_a_device_in_a_state_that_is_neither_is_left_with_its_record_for_the_next_sweep_which_shuts_it_down(self) -> None:
        for state in ("Booting", "Shutting Down"):
            with self.subTest(state=state):
                self.sims.devices.clear()
                self.leases.leases.clear()
                self.sims.calls.clear()
                record = self.released(self.device(state=state), -1)
                self.assertEqual(self.sweep(), Outcome(0, ()))
                self.assertEqual((self.sims.shut_down(), self.leases.leases), ([], [record]))
        self.sims.devices[:] = [dataclasses.replace(self.sims.devices[0], state=protocol.STATE_BOOTED)]
        self.sweep()
        self.assertEqual((self.sims.shut_down(), self.leases.leases), ([self.sims.devices[0].name], []))

    def test_a_booted_device_that_no_record_names_is_never_shut_down_whatever_the_time_or_the_name(self) -> None:
        self.device(UDID, name="my-device")
        self.device(OTHER_UDID, name=devices.device_name("0123456789ab"))
        for seconds in (0, 600, RELEASE, 10 * RELEASE):
            self.clock.advance(seconds)
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.shut_down(), self.sims.deleted(), self.deletions()), ([], [], []))
        self.assertEqual({found.state for found in self.sims.devices}, {protocol.STATE_BOOTED})

    def test_a_record_shuts_down_the_device_it_names_by_its_identifier_and_no_other_that_is_booted(self) -> None:
        mine = self.device(UDID, name="same-name")
        theirs = self.device(OTHER_UDID, name="same-name")
        self.released(mine, -1)
        self.sweep()
        self.assertEqual(self.sims.shut_down(), ["same-name"])
        states = {found.udid: found.state for found in self.sims.devices}
        self.assertEqual(states, {UDID: protocol.STATE_SHUTDOWN, OTHER_UDID: protocol.STATE_BOOTED})
        self.assertIn(theirs, self.sims.devices)

    def test_a_device_the_emulator_tool_lists_is_never_asked_to_shut_down(self) -> None:
        self.emulators.add(Device(protocol.TOOL_EMULATOR, "my-device", ("4242", "Tue Dec 2 20:31:07 2026"), protocol.STATE_BOOTED))
        self.released(self.device(), -1)
        self.sweep()
        self.assertEqual(self.emulators.shut_down(), [])

    def test_the_deletions_and_the_shutdowns_of_one_sweep_are_made_and_the_listing_is_taken_again_once(self) -> None:
        ticket = self.ticket()
        dead = Device(protocol.TOOL_SIMCTL, devices.device_name(ticket), ("DEAD-UDID",), protocol.STATE_SHUTDOWN)
        self.sims.add(dead)
        kept = self.device()
        self.released(kept, -1)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual(self.sims.calls, ["list", f"delete {dead.name}", f"shutdown {kept.name}", "list"])
        self.assertEqual({line["action"] for line in self.deletions()}, {"delete", "shutdown"})


class FailureTest(AttachCase):
    def test_a_shutdown_that_fails_leaves_the_device_booted_and_the_record_in_place_and_the_sweep_says_so(self) -> None:
        device = self.device()
        record = self.released(device, -1)
        self.sims.shutdown_failures[device.name] = Failure("exit status 164: boom")
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(outcome.notes, (f"shutdown failed: {device.name}: exit status 164: boom",))
        self.assertEqual((self.leases.leases, self.leases.cleared, self.state_of()), ([record], [], protocol.STATE_BOOTED))
        (line,) = self.deletions()
        self.assertEqual(
            (line["action"], line["result"], line["reason"], line["detail"]),
            ("shutdown", "failed", "release past its deadline", "exit status 164: boom"),
        )

    def test_the_next_sweep_tries_it_again_with_the_reason_a_retry_and_clears_the_record_once_it_is_shut_down(self) -> None:
        device = self.device()
        self.released(device, -1)
        self.sims.shutdown_failures[device.name] = Failure("exit status 164: boom")
        self.sweep()
        self.sims.shutdown_failures.clear()
        self.clock.advance(60)
        self.assertEqual(self.sweep(), Outcome(0, ()))
        self.assertEqual((self.leases.leases, self.state_of()), ([], protocol.STATE_SHUTDOWN))
        self.assertEqual(
            [(line["result"], line["reason"], line["at"]) for line in self.deletions()],
            [("failed", "release past its deadline", NOW), ("shut down", "retry", NOW + 60)],
        )

    def test_a_shutdown_that_times_out_is_logged_so_and_is_retried_the_same_way(self) -> None:
        device = self.device()
        self.released(device, -1)
        self.sims.shutdown_failures[device.name] = Failure("timed out after 60s", timed_out=True)
        self.assertEqual(self.sweep().code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(self.deletions()[0]["result"], "timed out")
        self.sims.shutdown_failures.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual([line["reason"] for line in self.deletions()], ["release past its deadline", "retry"])

    def test_a_retry_is_a_retry_only_while_the_latest_line_of_a_shutdown_of_the_device_says_failed_or_timed_out(self) -> None:
        device = self.device()
        self.released(device, -1)
        self.sims.shutdown_failures[device.name] = Failure("boom")
        self.sweep()
        self.sweep()
        self.sims.shutdown_failures.clear()
        self.sweep()
        self.assertEqual([line["reason"] for line in self.deletions()], ["release past its deadline", "retry", "retry"])
        self.leases.leases.clear()
        self.sims.devices[:] = [dataclasses.replace(self.sims.devices[0], state=protocol.STATE_BOOTED)]
        self.released(self.sims.devices[0], -1)
        self.sweep()
        self.assertEqual(self.deletions()[-1]["reason"], "release past its deadline")

    def test_a_failed_deletion_of_a_device_of_that_name_does_not_make_a_shutdown_a_retry(self) -> None:
        device = self.device()
        self.released(device, -1)
        DeletionLog(self.root.state_dir).record(
            NOW - 5, protocol.TOOL_SIMCTL, device.name, protocol.DELETION_DEAD_TICKET, protocol.RESULT_FAILED, "x"
        )
        self.sweep()
        self.assertEqual(self.deletions()[-1]["reason"], "release past its deadline")

    def test_a_shutdown_that_ends_well_but_leaves_the_device_booted_keeps_the_record_for_the_next_sweep(self) -> None:
        device = self.device()
        record = self.released(device, -1)
        with mock.patch.object(self.sims, "shutdown", return_value=ShutDown()) as shutdown:
            self.assertEqual(self.sweep().code, 0)
        shutdown.assert_called_once()
        self.assertEqual((self.leases.leases, self.leases.cleared), ([record], []))
        self.assertEqual(self.state_of(), protocol.STATE_BOOTED)
        self.sims.calls.clear()
        self.sweep()
        self.assertEqual((self.sims.shut_down(), self.leases.leases), ([device.name], []))

    def test_a_listing_that_fails_after_the_shutdown_leaves_the_record_and_says_so(self) -> None:
        device = self.device()
        record = self.released(device, -1)
        def second_listing_fails() -> None:  # runs once the first listing is taken: the listing after the shutdown fails
            self.sims.listing_failure = Failure("simctl: boom")

        self.sims.during_list = second_listing_fails
        outcome = self.sweep()
        self.assertEqual(self.sims.shut_down(), [device.name])
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_LISTING + protocol.STEP_REMOVALS)
        self.assertEqual(self.leases.leases, [record])
        (line,) = self.notes()
        self.assertEqual(line["event"], "listing failed")

    def test_a_record_that_cannot_be_cleared_once_the_device_is_shut_down_stays_and_the_sweep_says_so(self) -> None:
        device = self.device()
        self.released(device, -1)
        self.leases.clear_failing = StateError("cannot remove the lease")
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        self.assertEqual(self.state_of(), protocol.STATE_SHUTDOWN)
        (line,) = self.notes()
        self.assertEqual(line["event"], "record not removed")
        self.assertIn(UDID, line["detail"])
        self.sims.calls.clear()
        self.leases.clear_failing = None
        self.assertEqual(self.sweep().code, 0)  # shut down already: the next sweep only clears the record
        self.assertEqual((self.sims.shut_down(), self.leases.leases), ([], []))


class ChangedRecordTest(AttachCase):
    def test_a_record_that_changed_between_the_decision_and_the_shutdown_is_skipped_and_logged(self) -> None:
        device = self.device()
        record = self.released(device, -1)

        def renewed() -> None:
            self.leases.leases[:] = [dataclasses.replace(record, deadline=NOW + 600)]

        self.sims.during_list = renewed
        outcome = self.sweep()
        self.assertEqual(self.sims.shut_down(), [])
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        (line,) = self.notes()
        self.assertEqual(line["event"], "lease changed")
        self.assertIn(device.name, line["detail"])
        self.assertEqual((self.deletions(), self.state_of()), ([], protocol.STATE_BOOTED))
        self.assertEqual(self.leases.checked, [record])

    def test_an_attach_that_took_the_record_over_after_the_sweep_read_it_keeps_the_device_booted(self) -> None:
        device = self.device()
        record = self.released(device, -1)
        taken = self.attached(device, 3600)
        self.leases.leases.remove(record)  # the take-over replaced the record whole, after the sweep read it

        def put_back_what_was_read() -> None:
            self.leases.leases[:] = [record]

        def taken_over() -> None:
            self.leases.leases[:] = [taken]

        self.sims.during_list = lambda: (put_back_what_was_read(), taken_over())
        self.sweep()
        self.assertEqual(self.sims.shut_down(), [])
        self.assertEqual((self.leases.leases, self.state_of()), ([taken], protocol.STATE_BOOTED))

    def test_a_record_that_is_gone_between_the_decision_and_the_shutdown_is_skipped_too(self) -> None:
        self.released(self.device(), -1)
        self.sims.during_list = lambda: self.leases.leases.clear()
        self.sweep()
        self.assertEqual(self.sims.shut_down(), [])

    def test_a_device_whose_record_was_not_in_the_decision_is_not_read_again(self) -> None:
        self.device()
        self.sweep()
        self.assertEqual(self.leases.checked, [])
