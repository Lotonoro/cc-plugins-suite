"""Tests for `drive attach` as a client runs it: through the dispatcher, on a scratch state root.

The simulators are a `FakeTool`, which boots nothing. An attach of a simulator that is booted waits in the queue
alone and takes no slot, so it runs anywhere; one of a simulator that is shut down boots it as the metered run of
the command the tool gives, under the real wrapper; a test whose boot reaches the wrapper's kqueue is run on
macOS only, the command being a Python program of the test's. The same verb with a stand-in `xcrun` on the path,
as separate processes, is in `test_attach_process`.
"""

from __future__ import annotations

import io
import os
import tempfile
import unittest
from typing import Dict, List, Tuple
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure
from broker.dispatcher import USAGE, DeviceKit, main
from broker.history import HistoryStore
from broker.leaf import Admitted
from broker.leases import Lease
from broker.policy import Device, Measured
from broker.scratch import Scratch
from broker.stateroot import open_root
from broker.tests import programs
from broker.tests.fake_devices import BOOTED_AT
from broker.tests.test_dispatcher import ON_MACOS
from broker.tests.test_dispatcher_drive import CAP, CAP_NOT_NAMED, ConfiguredCase, DriveVerbCase
from broker.tickets import Applicant

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
NAME = "my-device"
BOOT = ("/usr/bin/true",)  # what the fake tool gives to boot a device that it has no other command for
HOLDER = "holder-session"


class AttachCase(ConfiguredCase):
    """A configured root, and a simulator that is booted, which `attach` leases."""

    def setUp(self) -> None:
        super().setUp()
        self.booted = self.add()

    def add(self, name: str = NAME, udid: str = UDID, state: str = protocol.STATE_BOOTED) -> Device:
        found = Device(protocol.TOOL_SIMCTL, name, (udid,), state, BOOTED_AT)
        self.sims.add(found)
        return found

    def attach(self, argument: str = UDID, session: str = "") -> int:
        env = dict(self.env)
        if session:
            env[protocol.SESSION_VARIABLE] = session
        return self.main("drive", "attach", argument, env=env)

    def attach_and_hear_the_wrapper(self) -> Tuple[int, str]:
        """The attach's status, and what was written to descriptor 2 meanwhile, which is where the wrapper, a
        process of its own, says what it says."""
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as heard:
            saved = os.dup(2)
            try:
                os.dup2(heard.fileno(), 2)
                status = self.attach()
            finally:
                os.dup2(saved, 2)
                os.close(saved)
            heard.seek(0)
            return status, heard.read()

    def lines(self) -> Dict[str, str]:
        """The lines `attach` printed, by their names."""
        return dict(line.split(": ", 1) for line in self.out.getvalue().splitlines())

    def records(self) -> List[str]:
        directory = self.tickets_directory()
        return sorted(os.listdir(directory)) if os.path.isdir(directory) else []

    def hold_the_device(self, seconds: int = 100, session: str = HOLDER) -> Lease:
        """A lease of another session on the device, live for `seconds` more."""
        made = Lease(UDID, "a" * 12, session, "/p", BOOT, self.clock.now() + seconds, protocol.DISPOSITION_SHUTDOWN)
        self.store().write(made)
        return made

    def another_session_is_booting_the_device(self, session: str = HOLDER) -> None:
        """The device is shut down, and a ticket of `session` has the slot and is booting it, until the test ends."""
        self.sims.devices.clear()
        self.add(NAME, UDID, protocol.STATE_SHUTDOWN)
        booting = Applicant(
            pid=1,
            cwd="/p",
            command=BOOT,
            session=session,
            project="/p/.git",
            klass=protocol.CLASS_INTERACTIVE,
            kind=protocol.KIND_STARTUP,
            device=UDID,
        )
        leaf = open_root(self.root, 12).leaf(self.machine, self.clock)
        admitted = leaf.attempt(leaf.enter(booting))
        assert isinstance(admitted, Admitted), "the booting ticket takes the slot"
        self.addCleanup(os.close, admitted.fd)
        self.addCleanup(os.close, admitted.ticket.fd)

    def status_text(self) -> str:
        """What `status` prints now, as its own client would print it."""
        out = io.StringIO()
        code = main(["status"], self.env, out, io.StringIO(), self.machine, self.clock, self.kit)
        self.assertEqual(code, 0)
        return out.getvalue()

    def end_it(self) -> None:
        self.assertEqual(self.main("drive", "end", UDID), 0)

    def attached_and_ended(self) -> Lease:
        """An attach, and the end of its lease: the release record that is left."""
        self.assertEqual(self.attach(), 0)
        self.forget_output()
        self.end_it()
        (release,) = self.held()
        return release

    def slots(self) -> Tuple[bool, ...]:
        """Which slots of the family are held now, by any process."""
        family = open_root(self.root, 12).family()
        with family.gate():
            return tuple(family.probe_all())

    def assert_nothing_was_made(self) -> None:
        """No ticket, no lease, no sweep, no sample and nothing booted: what a refused attach leaves."""
        self.assertEqual((self.records(), self.held(), self.starter.starts), ([], (), []))
        self.assertEqual((self.machine.cpu_calls, self.out.getvalue()), (0, ""))


class GrantedTest(AttachCase):
    def test_a_booted_simulator_is_leased_at_once_and_the_lines_name_the_device_its_name_the_lease_and_the_deadline(
        self,
    ) -> None:
        self.assertEqual(self.attach(), 0)
        self.assertEqual(
            self.out.getvalue().splitlines(),
            [f"device: {UDID}", f"name: {NAME}", f"lease: {UDID}", f"deadline: {self.clock.now() + CAP}"],
        )
        self.assertEqual(self.err.getvalue(), "")
        self.assertEqual(self.clock.sleeps, [])

    def test_the_simulator_is_found_by_its_name_as_well_and_the_lease_is_kept_by_its_identifier(self) -> None:
        self.assertEqual(self.attach(NAME), 0)
        self.assertEqual(self.lines()["device"], UDID)
        self.assertEqual([lease.device for lease in self.held()], [UDID])

    def test_the_identifier_may_be_given_in_either_case(self) -> None:
        self.assertEqual(self.attach(UDID.lower()), 0)
        self.assertEqual([lease.device for lease in self.held()], [UDID])

    def test_the_lease_is_the_one_of_a_shutdown_with_the_runs_session_directory_and_command(self) -> None:
        self.assertEqual(self.attach(), 0)
        (ticket,) = self.tickets()
        self.assertEqual(
            self.held(),
            (Lease(UDID, ticket["id"], str(os.getppid()), os.getcwd(), BOOT, self.clock.now() + CAP, "shutdown"),),
        )

    def test_a_session_the_environment_names_is_the_leases(self) -> None:
        self.assertEqual(self.attach(session="session-from-claude"), 0)
        self.assertEqual([lease.session for lease in self.held()], ["session-from-claude"])

    def test_the_deadline_is_the_cap_the_configuration_gives(self) -> None:
        self.assertEqual(self.main("configure", "--lease-cap-seconds", "600"), 0)
        self.forget_output()
        self.assertEqual(self.attach(), 0)
        (lease,) = self.held()
        self.assertEqual((lease.deadline, self.lines()["deadline"]), (self.clock.now() + 600, str(self.clock.now() + 600)))

    def test_the_ticket_is_an_interactive_one_of_kind_startup_that_names_the_device_and_needs_no_slot(self) -> None:
        self.assertEqual(self.attach(), 0)
        (ticket,) = self.tickets()
        self.assertEqual(
            (ticket["class"], ticket["kind"], ticket["device"], ticket["needs_slot"], ticket["slot"]),
            ("interactive", "startup", UDID, False, None),
        )

    def test_it_takes_no_slot_and_no_cpu_sample_and_no_history_so_it_is_granted_with_every_slot_held(self) -> None:
        self.hold_every_slot()
        self.machine.cpu = (Measured(0),)
        self.assertEqual(self.attach(), 0)
        self.assertEqual((self.machine.cpu_calls, self.clock.sleeps), (0, []))
        history = HistoryStore(os.path.join(self.root, "state")).read()
        self.assertEqual((history.grants, dict(history.runs)), ((), {}))

    def test_it_starts_one_sweep_once_its_first_attempt_is_over(self) -> None:
        self.assertEqual(self.attach(), 0)
        (start,) = self.starter.starts
        self.assertEqual((start.state_root, start.out), (self.root, ""))  # before the lines are printed

    def test_it_names_the_ignored_knobs_before_anything_else_as_every_verb_does(self) -> None:
        self.env["SIM_LOCK_POLL"] = "1"
        self.assertEqual(self.attach(), 0)
        self.assertTrue(self.err_lines()[0].startswith("sim-lock: ignoring SIM_LOCK_POLL"))

    def test_a_family_other_than_the_roots_refuses_it_and_leases_nothing(self) -> None:
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.attach(), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual((self.held(), self.out.getvalue(), self.sims.calls), ((), "", []))

    def test_the_lease_is_taken_by_no_other_name_and_no_other_device_is_leased(self) -> None:
        self.add("my-other-device", OTHER)
        self.assertEqual(self.attach(), 0)
        self.assertEqual([lease.device for lease in self.held()], [UDID])


class RefusedTest(AttachCase):
    def refused(self, argument: str, line: str) -> None:
        self.assertEqual(self.attach(argument), protocol.EXIT_ATTACH_REFUSED)
        self.assertEqual(self.err_lines(), [f"sim-lock: {line}"])
        self.assert_nothing_was_made()

    def test_a_simulator_that_bears_the_prefix_is_refused_by_its_name_and_by_its_identifier(self) -> None:
        made = devices.device_name("3f9a0c5d7e21")
        self.add(made, OTHER)
        line = protocol.TEXT_ATTACH_PREFIXED.format(name=made, identifier=OTHER, prefix=protocol.DEVICE_PREFIX)
        self.refused(made, line)
        self.forget_output()
        self.refused(OTHER, line)

    def test_a_name_that_two_simulators_bear_is_refused_asking_for_the_identifier_of_one(self) -> None:
        self.add(NAME, OTHER)
        self.refused(NAME, protocol.TEXT_ATTACH_AMBIGUOUS.format(count=2, name=NAME, identifiers=f"{UDID}, {OTHER}"))
        self.forget_output()
        self.assertEqual(self.attach(OTHER), 0)  # the identifier of either is no ambiguity

    def test_a_simulator_that_is_not_there_is_refused_naming_what_was_given(self) -> None:
        self.refused("no-such-device", protocol.TEXT_ATTACH_NONE.format(argument="no-such-device"))

    def test_a_listing_that_fails_is_a_refusal_with_the_reason(self) -> None:
        self.sims.listing_failure = Failure("exit status 72: xcrun failed")
        self.refused(UDID, protocol.TEXT_ATTACH_UNLISTED.format(reason="exit status 72: xcrun failed"))

    def test_a_kit_with_no_tool_that_lists_simulators_refuses_every_attach(self) -> None:
        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.emulators,), starter=self.starter)
        self.refused(UDID, protocol.TEXT_ATTACH_NO_TOOL)

    def test_the_prefix_is_no_prefix_of_the_name_alone_a_name_that_holds_it_further_in_is_leased(self) -> None:
        self.add("my-" + protocol.DEVICE_PREFIX + "phone", OTHER)
        self.assertEqual(self.attach(OTHER), 0)

    def test_an_emulator_is_no_simulator_so_a_name_that_only_an_emulator_bears_is_not_found(self) -> None:
        self.emulators.add(Device(protocol.TOOL_EMULATOR, "Pixel_8", ("4242", "Tue Dec  2 20:31:07 2026")))
        self.refused("Pixel_8", protocol.TEXT_ATTACH_NONE.format(argument="Pixel_8"))
        self.assertEqual(self.emulators.calls, [])


class CapNotNamedTest(DriveVerbCase):
    """A root a client of version 1 may still use: its sweep reads no lease, so a lease would not keep the device."""

    def test_an_attach_on_a_root_with_no_configuration_is_refused_with_78_and_the_line_and_nothing_is_made(self) -> None:
        self.sims.add(Device(protocol.TOOL_SIMCTL, NAME, (UDID,), protocol.STATE_BOOTED))
        self.assertEqual(self.main("drive", "attach", UDID), protocol.EXIT_CONFIG)
        self.assertEqual(
            (self.err_lines(), self.out.getvalue()),
            ([CAP_NOT_NAMED.format(config=os.path.join(self.root, "config.json"))], ""),
        )
        self.assertEqual((self.sims.calls, self.starter.starts, self.held()), ([], [], ()))
        self.assertFalse(os.path.exists(self.tickets_directory()), "a ticket was made")
        self.assertFalse(os.path.exists(os.path.join(self.root, "config.json")), "the refusal wrote a configuration")

    def test_a_root_whose_configuration_does_not_name_the_cap_is_refused_the_same_way(self) -> None:
        self.write_configuration(self.version_1_configuration())
        self.assertEqual(self.main("drive", "attach", UDID), protocol.EXIT_CONFIG)
        self.assertIn("does not name lease_cap_seconds", self.err_lines()[0])
        self.assertEqual((self.sims.calls, self.starter.starts, self.held()), ([], [], ()))


class CommandLineTest(DriveVerbCase):
    def test_an_attach_takes_the_identifier_or_the_name_of_one_simulator_and_nothing_else(self) -> None:
        for argv in (["drive", "attach"], ["drive", "attach", "a", "b"], ["drive", "attach", "--bogus"], ["drive", "attach", "-"]):
            with self.subTest(argv=argv):
                self.forget_output()
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
                self.assertEqual(
                    self.err_lines()[0], "sim-lock: drive attach takes the identifier or the name of one simulator"
                )
                self.assertIn(USAGE.splitlines()[0], self.err.getvalue())

    def test_a_command_line_that_is_wrong_is_refused_before_the_environment_is_read(self) -> None:
        self.assertEqual(self.main("drive", "attach", env={protocol.STATE_ROOT_SETTING: self.root, "SIM_LOCK_POLL": "1"}), 64)
        self.assertFalse(os.path.exists(self.root))


class HolderTest(AttachCase):
    """An attach of a device that is held waits for its holder, without a place in the queue and without a slot."""

    def test_it_waits_for_the_holder_says_whose_session_and_until_when_and_takes_the_device_once_it_is_let_go(self) -> None:
        self.assertEqual(self.attach(session=HOLDER), 0)
        (held,) = self.held()
        self.clock.on_sleep = lambda sleeps: self.end_it() if sleeps == 3 else None
        self.forget_output()
        self.assertEqual(self.attach(session="second"), 0)
        reason = protocol.REASON_DEVICE_HELD.format(session=HOLDER, deadline=held.deadline)
        self.assertEqual(self.err_lines()[0], f"sim-lock: waiting: {reason}")
        self.assertEqual(self.clock.sleeps, [10, 10, 10])
        (taken,) = self.held()
        self.assertEqual((taken.session, taken.is_release, taken.deadline), ("second", False, self.clock.now() + CAP))
        self.assertEqual(self.lines()["lease"], UDID)
        self.assertEqual((self.machine.cpu_calls, self.sims.shut_down()), (0, []))

    def test_status_names_the_holders_session_for_the_attach_that_waits_and_says_it_has_no_place(self) -> None:
        held = self.hold_the_device(seconds=100)
        seen: List[str] = []

        def look(sleeps: int) -> None:
            if sleeps == 2:
                seen.append(self.status_text())
                self.end_it()

        self.clock.on_sleep = look
        self.assertEqual(self.attach(session="second"), 0)
        (text,) = seen
        self.assertIn("no place", text)
        self.assertIn("waits: " + protocol.REASON_DEVICE_HELD.format(session=HOLDER, deadline=held.deadline), text)

    def test_an_attach_behind_a_holder_that_renews_exits_92_at_the_holders_first_deadline_plus_one_sweep(self) -> None:
        first = self.hold_the_device(seconds=100)

        def renew(sleeps: int) -> None:
            self.assertIsNotNone(self.store().renew(UDID, CAP))

        self.clock.on_sleep = renew
        started = self.clock.now()
        self.assertEqual(self.attach(session="second"), protocol.EXIT_ATTACH_HELD)
        self.assertGreaterEqual(self.clock.now(), first.deadline + protocol.SWEEP_WAIT_SECONDS)
        self.assertLess(self.clock.now(), first.deadline + protocol.SWEEP_WAIT_SECONDS + protocol.POLL_SECONDS)
        (kept,) = self.held()
        self.assertEqual(kept.session, HOLDER)
        self.assertEqual(self.out.getvalue(), "")
        waited = self.clock.now() - started
        reason = protocol.REASON_DEVICE_HELD.format(session=HOLDER, deadline=kept.deadline)
        self.assertEqual(self.err_lines()[-1], protocol.LINE_GAVE_UP.format(waited=waited, reason=reason))
        self.assertFalse(any(seen.alive for seen in open_root(self.root, 12).tickets().scan()), "the ticket was kept")

    def sweep_once_the_lease_is_past_its_deadline(self, sleeps: int) -> None:
        """What a client's sweep does while an attach waits: it carries out the end of the lease that has ended."""
        if self.clock.now() >= self.held()[0].deadline:
            self.assertEqual(self.main("sweep"), 0)

    def test_a_holder_that_stops_renewing_is_waited_for_to_its_deadline_and_then_the_sweep_releases_it(self) -> None:
        self.hold_the_device(seconds=30)
        self.clock.on_sleep = self.sweep_once_the_lease_is_past_its_deadline
        self.assertEqual(self.attach(session="second"), 0)
        (taken,) = self.held()
        self.assertEqual((taken.session, taken.is_release), ("second", False))
        self.assertEqual(self.sims.shut_down(), [])  # the release record was live: nothing was shut down under it

    def test_an_attach_that_finds_the_lease_ended_already_starts_a_sweep_at_each_attempt_after_its_first(self) -> None:
        self.hold_the_device(seconds=-5)
        self.clock.on_sleep = lambda sleeps: self.end_the_wait_with_a_sweep(sleeps, 2)
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(len(self.starter.starts), 2)  # the first attempt's and the second's; the third took the device

    def end_the_wait_with_a_sweep(self, sleeps: int, at: int) -> None:
        if sleeps == at:
            self.assertEqual(self.main("sweep"), 0)

    def test_a_device_whose_holder_is_booting_it_is_waited_for_with_no_deadline_to_the_waits_own_timeout(self) -> None:
        self.another_session_is_booting_the_device()
        self.assertEqual(self.attach(session="second"), protocol.EXIT_ATTACH_HELD)
        self.assertGreaterEqual(self.clock.now(), protocol.TIMEOUT_SECONDS)
        self.assertEqual(
            self.err_lines()[-1],
            protocol.LINE_GAVE_UP.format(
                waited=protocol.TIMEOUT_SECONDS, reason=protocol.REASON_DEVICE_BOOTING.format(session=HOLDER)
            ),
        )


class ReleaseTest(AttachCase):
    """A drive's end releases an attach's lease, and the device stays as it is for the minutes after."""

    def test_the_end_leaves_the_device_booted_and_listed_and_a_release_record_for_30_minutes(self) -> None:
        release = self.attached_and_ended()
        self.assertEqual(
            (release.device, release.session, release.is_release, release.deadline),
            (UDID, "", True, self.clock.now() + protocol.RELEASE_SECONDS),
        )
        self.assertEqual(self.sims.devices, [self.booted])
        self.assertEqual((self.sims.shut_down(), self.sims.deleted(), self.out.getvalue()), ([], [], ""))
        self.assertEqual(self.deletion_log(), [])

    def test_an_attach_within_30_minutes_takes_the_record_over_with_no_boot_no_slot_and_no_shutdown(self) -> None:
        self.attached_and_ended()
        self.clock.advance(protocol.RELEASE_SECONDS - 1)
        self.assertEqual(self.attach(session="second"), 0)
        (taken,) = self.held()
        self.assertEqual((taken.session, taken.is_release), ("second", False))
        self.assertEqual(self.tickets()[-1]["needs_slot"], False)
        self.assertEqual((self.sims.shut_down(), self.clock.sleeps, self.machine.cpu_calls), ([], [], 0))

    def test_with_no_attach_the_first_sweep_at_30_minutes_shuts_the_device_down_clears_the_record_and_deletes_nothing(
        self,
    ) -> None:
        self.attached_and_ended()
        self.clock.advance(protocol.RELEASE_SECONDS - 1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.shut_down(), len(self.held())), ([], 1))  # a second early: the record is live
        self.clock.advance(1)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.shut_down(), [NAME])
        self.assertEqual(self.held(), ())
        self.assertEqual([(device.name, device.state) for device in self.sims.devices], [(NAME, "Shutdown")])
        (line,) = self.deletion_log()
        self.assertEqual(
            (line["action"], line["device"], line["result"], line["reason"]),
            ("shutdown", NAME, "shut down", "release past its deadline"),
        )

    def test_no_sweep_deletes_the_device_whatever_the_time_the_lease_or_the_record(self) -> None:
        self.assertEqual(self.attach(), 0)
        for seconds in (0, CAP - 1, 1, protocol.RELEASE_SECONDS - 1, 1, 1, 10 * CAP):
            self.clock.advance(seconds)
            self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.deleted(), self.held()), ([], ()))
        self.assertEqual([device.name for device in self.sims.devices], [NAME])
        self.assertEqual([(line["action"], line["device"]) for line in self.deletion_log()], [("shutdown", NAME)])

    def test_a_lease_that_runs_out_is_released_by_the_sweep_and_then_shut_down_once_the_record_runs_out(self) -> None:
        self.assertEqual(self.attach(), 0)
        self.clock.advance(CAP)
        self.assertEqual(self.main("sweep"), 0)
        (release,) = self.held()
        self.assertEqual((release.is_release, release.deadline), (True, self.clock.now() + protocol.RELEASE_SECONDS))
        self.assertEqual(self.sims.shut_down(), [])
        self.clock.advance(protocol.RELEASE_SECONDS)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.shut_down(), self.held(), self.sims.deleted()), ([NAME], (), []))

    def test_a_device_that_nobody_attached_is_left_as_it_is_whatever_else_the_sweeps_do(self) -> None:
        other = self.add("my-other-device", OTHER)
        self.attached_and_ended()
        self.clock.advance(protocol.RELEASE_SECONDS)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.shut_down(), [NAME])  # the attached one, and not the other
        self.assertEqual((other in self.sims.devices, self.sims.deleted()), (True, []))

    def test_a_shutdown_that_fails_leaves_the_record_and_the_next_sweep_retries_it(self) -> None:
        self.attached_and_ended()
        self.sims.shutdown_failures[NAME] = Failure("exit status 1: Unable to shut down")
        self.clock.advance(protocol.RELEASE_SECONDS)
        self.assertEqual(self.main("sweep"), protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual((len(self.held()), self.sims.devices[0].state), (1, protocol.STATE_BOOTED))
        self.sims.shutdown_failures.clear()
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.held(), self.sims.devices[0].state), ((), "Shutdown"))
        self.assertEqual(
            [(line["result"], line["reason"]) for line in self.deletion_log()],
            [("failed", "release past its deadline"), ("shut down", "retry")],
        )

    def test_an_end_of_a_release_record_is_refused_as_an_end_of_a_lease_that_is_not_live_is(self) -> None:
        self.attached_and_ended()
        self.forget_output()
        self.assertEqual(self.main("drive", "end", UDID), protocol.EXIT_RECLAIMED)
        self.assertEqual(self.main("drive", "renew", UDID), protocol.EXIT_RECLAIMED)
        (release,) = self.held()
        self.assertTrue(release.is_release)

    def test_a_renewal_moves_the_deadline_of_an_attach_as_it_does_a_drives(self) -> None:
        self.assertEqual(self.attach(), 0)
        self.clock.advance(100)
        self.forget_output()
        self.assertEqual(self.main("drive", "renew", UDID), 0)
        self.assertEqual(self.out.getvalue(), f"deadline: {self.clock.now() + CAP}\n")


class ShutDownTest(AttachCase):
    """A simulator that is not booted is booted by the tool's command, as the metered run of an interactive startup."""

    def setUp(self) -> None:
        super().setUp()
        self.sims.devices.clear()
        self.sleeping = self.add(NAME, UDID, protocol.STATE_SHUTDOWN)
        self.mark = os.path.join(self.dir, "ran")

    def boots_by(self, source: str, *args: str) -> None:
        self.sims.boot_commands[NAME] = tuple(self.python(source, *args))

    @ON_MACOS
    def test_the_command_runs_under_a_slot_and_when_it_exits_0_the_lease_is_made_and_the_lines_printed(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.assertEqual(self.attach(), 0)
        with open(self.mark, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "booted")
        (ticket,) = self.tickets()
        self.assertEqual(
            (ticket["class"], ticket["kind"], ticket["device"], ticket["needs_slot"]),
            ("interactive", "startup", UDID, True),
        )
        (lease,) = self.held()
        self.assertEqual((lease.device, lease.ticket, lease.disposition, lease.command), (UDID, ticket["id"], "shutdown", tuple(ticket["command"])))
        self.assertEqual(list(self.lines()), ["device", "name", "lease", "deadline"])
        self.assertEqual(self.err.getvalue(), "")

    @ON_MACOS
    def test_the_boots_length_is_recorded_under_the_kind_startup(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.assertEqual(self.attach(), 0)
        history = HistoryStore(os.path.join(self.root, "state")).read()
        self.assertEqual(dict(history.runs), {"startup": (0,)})
        self.assertEqual([grant.klass for grant in history.grants], ["interactive"])

    @ON_MACOS
    def test_the_deadline_is_the_cap_from_the_time_the_boot_has_ended(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.assertEqual(self.attach(), 0)
        (lease,) = self.held()
        self.assertEqual(lease.deadline, self.clock.now() + CAP)

    @ON_MACOS
    def test_the_slot_is_free_and_the_ticket_dead_once_the_attach_has_exited(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.assertEqual(self.attach(), 0)
        self.assertEqual(self.slots(), (False, False, False))
        (seen,) = open_root(self.root, 12).tickets().scan()
        self.assertFalse(seen.alive)

    @ON_MACOS
    def test_a_boot_that_exits_with_a_status_makes_no_lease_prints_nothing_and_exits_with_that_status(self) -> None:
        self.boots_by(programs.EXIT_WITH, "7")
        self.assertEqual(self.attach(), 7)
        self.assertEqual((self.held(), self.out.getvalue(), self.err.getvalue()), ((), "", ""))

    @ON_MACOS
    def test_a_boot_that_runs_past_its_limit_is_ended_and_exits_124_with_no_lease_and_no_advice_to_delete(self) -> None:
        self.boots_by("import time\ntime.sleep(60)\n")
        with mock.patch.object(protocol, "BOOT_TIMEOUT_SECONDS", 1):
            status, heard = self.attach_and_hear_the_wrapper()
        self.assertEqual(status, protocol.EXIT_RUN_LIMIT)
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))
        self.assertEqual(heard, protocol.LINE_BOOT_LIMIT.format(limit=1) + "\n")
        self.assertNotIn("delete", heard)

    def test_the_boot_waits_for_a_slot_and_gives_up_75_when_none_is_free_in_the_waits_time(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.hold_every_slot()
        self.assertEqual(self.attach(), protocol.EXIT_TIMEOUT)
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))
        self.assertFalse(os.path.exists(self.mark), "the boot ran")
        self.assertIn(f"gave up after {protocol.TIMEOUT_SECONDS}s", self.err.getvalue())

    @ON_MACOS
    def test_a_device_that_is_held_is_waited_for_without_a_slot_and_booted_under_one_once_its_holder_is_gone(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.hold_the_device(seconds=100)
        slots_while_it_waits: List[Tuple[bool, ...]] = []

        def look_and_let_go(sleeps: int) -> None:
            if sleeps == 2:
                slots_while_it_waits.append(self.slots())
                self.end_it()

        self.clock.on_sleep = look_and_let_go
        self.assertEqual(self.attach(session="second"), 0)
        self.assertEqual(slots_while_it_waits, [(False, False, False)])
        self.assertTrue(os.path.exists(self.mark), "the boot did not run")
        (lease,) = self.held()
        self.assertEqual((lease.session, lease.is_release), ("second", False))

    @ON_MACOS
    def test_the_sweep_the_attach_starts_is_started_once_with_the_slot_held(self) -> None:
        self.boots_by(programs.LEAVE_A_MARK, "booted", self.mark)
        self.assertEqual(self.attach(), 0)
        (start,) = self.starter.starts
        self.assertEqual(start.out, "")  # the first attempt's: before the boot, so before the lines


if __name__ == "__main__":
    unittest.main()
