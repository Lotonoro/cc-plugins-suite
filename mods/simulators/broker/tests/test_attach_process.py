"""Process tests of `drive attach`: real clients, wrappers, boots and sweeps, on a scratch state root.

As in `test_drive_process`, each test starts the real client, `python -m broker.dispatcher`, in an environment
whose path has the stand-ins for `xcrun` and `ps` first, so no real simulator is reachable: the simulators are the
stand-in's world, a boot is its `simctl bootstatus ID -b`, which puts a simulator that is shut down in the state
`Booted`, and a test that must wait on a boot makes it block until the test releases it. The simulators here are
named for no one: `my-device` is a persistent device that its user keeps.

A sweep that a client starts outlives the client, so a test waits for the sweeps of its root, by the process ids
the clients noted in the sweep log, before its directories go.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
import unittest
from typing import Dict, List

from broker import devices, protocol
from broker.clock import SystemClock
from broker.leases import Lease
from broker.stateroot import open_root
from broker.tests.process_case import wait_until
from broker.tests.stand_ins import BOOTED_AT
from broker.tests.support import hold_in_another_process, wait_for_the_sweeps_of
from broker.tests.test_dispatcher_drive import CAP_NOT_NAMED
from broker.tests.test_drive_process import DriveProcessCase
from broker.tests.test_sweep_process import ON_MACOS

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
OTHER = "8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15"
NAME = "my-device"
HOLDER = "holder-session"
LINE_NAMES = ["device", "name", "lease", "deadline"]
BOOT_ARGUMENTS = ["simctl", "bootstatus", UDID, "-b"]


class AttachProcessCase(DriveProcessCase):
    def attach(self, argument: str = UDID, session: str = "") -> "subprocess.CompletedProcess[str]":
        """A `drive attach`, ended, and the sweeps its client started ended too."""
        done = self.client("drive", "attach", argument, env=self.session_of(session))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        return done

    @staticmethod
    def session_of(session: str) -> Dict[str, str]:
        return {protocol.SESSION_VARIABLE: session} if session else {}

    def attached(self, argument: str = UDID, session: str = "") -> Dict[str, str]:
        """The lines of an attach that went well, by their names: the last four lines of its output."""
        done = self.attach(argument, session)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        return self.the_lines(done.stdout)

    def the_lines(self, out: str) -> Dict[str, str]:
        """The four lines that end the output of an attach that went well, by their names. Anything the boot
        printed comes before them."""
        lines = self.lines_of("\n".join(out.splitlines()[-len(LINE_NAMES) :]))
        self.assertEqual(list(lines), LINE_NAMES)
        return lines

    def hold_the_device(self, seconds: int, session: str = HOLDER) -> None:
        """Writes the lease of another session on the device, which ends `seconds` from now."""
        leases = open_root(self.root, 12).leases(SystemClock())
        leases.write(
            Lease(UDID, "a" * 12, session, "/work", ("xcrun", *BOOT_ARGUMENTS), int(time.time()) + seconds, "shutdown")
        )

    def hold_every_slot(self) -> None:
        """Every slot of the family held by a process of the test's, which ends with the test."""
        os.makedirs(os.path.dirname(self.lock), exist_ok=True)
        for slot in range(3):
            hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}")

    def state_of_the_device(self) -> str:
        return self.xcrun.states()[UDID]

    def deletion_lines(self) -> List[Dict[str, str]]:
        return [{key: str(value) for key, value in line.items()} for line in self.deletions()]

    def wait_for_the_waiting_line(self, session: str) -> None:
        """Waits until `status` says that a ticket waits for the device held by `session`."""
        said = f"waits: the device is held by session {session} until "
        self.assertTrue(
            wait_until(lambda: said in self.client("status").stdout, within=40.0), "the attach never said it waits"
        )


@ON_MACOS
class BootedProcessTest(AttachProcessCase):
    def setUp(self) -> None:
        super().setUp()
        self.xcrun.add(NAME, UDID, "Booted")

    def test_a_booted_simulator_is_leased_with_no_slot_and_no_boot_and_the_lines_are_printed(self) -> None:
        lines = self.attached()
        self.assertEqual((lines["device"], lines["name"], lines["lease"]), (UDID, NAME, UDID))
        record = self.lease_record(UDID)
        self.assertEqual(
            (record["device"], record["session"], record["disposition"], record["deadline"]),
            (UDID, str(os.getpid()), "shutdown", int(lines["deadline"])),
        )
        self.assertEqual(record["booted_at"], "")  # a release record keeps the boot time, a lease a session holds none
        self.assertAlmostEqual(record["deadline"], time.time() + 3600, delta=60)
        self.assertEqual(record["command"], ["xcrun", *BOOT_ARGUMENTS])
        self.assertEqual(self.xcrun.boots(), [])
        self.assertEqual(self.slots_held(), [False, False, False])
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted(), self.state_of_the_device()), ([], [], "Booted"))

    def test_the_ticket_names_the_device_by_its_identifier_and_needs_no_slot_and_is_kept_by_the_lease_until_it_ends(
        self,
    ) -> None:
        self.attached(NAME)  # by name: the lease and the ticket have the identifier all the same
        self.assertEqual(self.leases(), [UDID + protocol.LEASE_SUFFIX])
        (ticket,) = self.records()
        record = self.ticket_record(ticket)
        self.assertEqual((record["device"], record["needs_slot"], record["slot"]), (UDID, False, None))
        self.sweep_by_a_client_call()  # the ticket is dead, and the lease keeps its record as a drive's keeps its own
        self.assertEqual((self.records(), self.leases()), ([ticket], [UDID + protocol.LEASE_SUFFIX]))
        self.assertEqual(self.lease_record(UDID)["ticket"], ticket)
        self.assertEqual(self.client("drive", "end", UDID).returncode, 0)
        self.sweep_by_a_client_call()  # the release record has no ticket, so the ticket's record goes
        self.assertEqual((self.records(), self.leases()), ([], [UDID + protocol.LEASE_SUFFIX]))

    def test_it_is_granted_with_every_slot_held_by_other_runs(self) -> None:
        self.hold_every_slot()
        self.assertEqual(self.attached()["device"], UDID)
        self.assertEqual((self.xcrun.boots(), self.slots_held()), ([], [True, True, True]))

    def test_a_refused_attach_makes_no_ticket_no_lease_no_boot_and_starts_no_sweep(self) -> None:
        made = devices.device_name("0123456789ab")
        self.xcrun.add(made, OTHER, "Booted")
        prefixed = protocol.TEXT_ATTACH_PREFIXED.format(name=made, identifier=OTHER, prefix=protocol.DEVICE_PREFIX)
        for argument, said in (
            (made, prefixed),
            (OTHER, prefixed),
            ("no-such-device", protocol.TEXT_ATTACH_NONE.format(argument="no-such-device")),
        ):
            with self.subTest(argument=argument):
                done = self.client("drive", "attach", argument)
                self.assertEqual((done.returncode, done.stdout), (protocol.EXIT_ATTACH_REFUSED, ""))
                self.assertEqual(done.stderr, f"sim-lock: {said}\n")
        self.assertEqual((self.records(), self.leases(), self.xcrun.boots()), ([], [], []))
        self.assertEqual(self.log(protocol.SWEEP_LOG_FILE), [], "a sweep ran")
        self.assertEqual(self.xcrun.calls(), [["simctl", "list", "devices", "--json"]] * 3)

    def test_two_simulators_that_share_a_name_are_refused_asking_for_an_identifier(self) -> None:
        self.xcrun.add(NAME, OTHER, "Booted")
        done = self.client("drive", "attach", NAME)
        self.assertEqual((done.returncode, done.stdout), (protocol.EXIT_ATTACH_REFUSED, ""))
        self.assertEqual(
            done.stderr,
            f"sim-lock: 2 simulators are named {NAME}: attach one by its identifier, one of {UDID}, {OTHER}\n",
        )
        self.assertEqual(self.attached(OTHER)["device"], OTHER)

    def test_a_root_whose_configuration_does_not_name_the_cap_is_refused_with_78_and_nothing_is_listed(self) -> None:
        config = os.path.join(self.root, protocol.CONFIG_FILE)
        os.unlink(config)
        done = self.client("drive", "attach", UDID)
        self.assertEqual(
            (done.returncode, done.stdout, done.stderr),
            (protocol.EXIT_CONFIG, "", CAP_NOT_NAMED.format(config=config) + "\n"),
        )
        self.assertEqual((self.xcrun.calls(), self.records(), self.leases()), ([], [], []))
        self.assertEqual(self.log(protocol.SWEEP_LOG_FILE), [], "a sweep ran")


@ON_MACOS
class BootProcessTest(AttachProcessCase):
    def setUp(self) -> None:
        super().setUp()
        self.xcrun.add(NAME, UDID)  # shut down
        self.addCleanup(self.xcrun.release)  # a boot that a failed test left blocked ends

    def blocked_attach(self) -> "subprocess.Popen[str]":
        """An attach whose boot is blocked in the stand-in, once the boot has been called."""
        self.xcrun.make("bootstatus.block")
        client = self.spawn("drive", "attach", NAME)
        self.assertTrue(wait_until(lambda: self.xcrun.boots() == [UDID], within=60.0), "the boot was never called")
        return client

    def test_a_shut_down_simulator_is_booted_under_a_slot_and_leased_when_the_boot_exits(self) -> None:
        client = self.blocked_attach()
        self.assertEqual(self.slots_held(), [True, False, False])
        self.assertEqual(self.leases(), [], "the lease was made before the boot ended")
        (ticket,) = self.records()
        record = self.ticket_record(ticket)
        self.assertEqual(
            (record["class"], record["kind"], record["device"], record["needs_slot"], record["slot"]),
            (protocol.CLASS_INTERACTIVE, protocol.KIND_STARTUP, UDID, True, 0),
        )
        self.assertEqual(record["command"], ["xcrun", *BOOT_ARGUMENTS])
        self.xcrun.release()
        status, out, err = self.finish(client)
        self.assertEqual((status, err), (0, ""))
        lines = self.the_lines(out)
        self.assertEqual((lines["device"], lines["name"]), (UDID, NAME))
        self.assertEqual(out.splitlines()[:-4], ["Status=0, isTransitioning=NO"])  # the boot's own output, first
        self.assertEqual(self.state_of_the_device(), "Booted")
        self.assertEqual(self.slots_held(), [False, False, False])
        self.assertEqual(self.lease_record(UDID)["ticket"], ticket)
        self.assertEqual(self.lease_record(UDID)["deadline"], int(lines["deadline"]))

    def test_a_client_killed_during_the_boot_leaves_the_slot_held_until_the_boot_ends_and_the_device_booted_alone(
        self,
    ) -> None:
        client = self.blocked_attach()
        self.assertEqual(self.slots_held(), [True, False, False])
        client.kill()  # this test's own client, by the handle it started it with
        client.wait(timeout=30)
        time.sleep(0.5)
        self.assertEqual(self.slots_held(), [True, False, False], "the slot was freed while the boot ran")
        self.assertEqual(self.state_of_the_device(), "Shutdown")
        self.xcrun.release()
        self.assertTrue(wait_until(lambda: self.slots_held() == [False, False, False], within=30.0), "the slot stayed")
        self.assertEqual(self.state_of_the_device(), "Booted")
        self.assertEqual(self.leases(), [], "a client that was killed made a lease")
        # Nobody attached it, so no sweep shuts it down or deletes it: not one that a client call starts, and not the verb.
        self.sweep_by_a_client_call()
        self.assertEqual(self.client("sweep").returncode, 0)
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted(), self.state_of_the_device()), ([], [], "Booted"))
        self.assertEqual((self.records(), self.leases(), self.deletion_lines()), ([], [], []))

    def test_a_boot_that_fails_exits_with_its_status_and_makes_no_lease_and_prints_no_line(self) -> None:
        self.xcrun.make("bootstatus.fail")
        done = self.attach()
        self.assertEqual((done.returncode, done.stdout), (70, ""))
        self.assertIn("stand-in xcrun: bootstatus failed", done.stderr)
        self.assertEqual((self.leases(), self.slots_held(), self.state_of_the_device()), ([], [False] * 3, "Shutdown"))
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted()), ([], []))


@ON_MACOS
class HolderProcessTest(AttachProcessCase):
    def setUp(self) -> None:
        super().setUp()
        self.xcrun.add(NAME, UDID, "Booted")

    def test_an_attach_waits_for_the_holder_with_no_place_while_a_run_behind_it_goes_and_takes_the_device_when_it_ends(
        self,
    ) -> None:
        self.hold_the_device(seconds=600)
        client = self.spawn("drive", "attach", UDID, env=self.session_of("second"))
        self.wait_for_the_waiting_line(HOLDER)
        status = self.client("status")
        self.assertIn("no place", status.stdout)
        run = self.client("run", "--", "/bin/sh", "-c", "exit 0")  # behind the waiting attach, with a slot free
        self.assertEqual((run.returncode, run.stderr), (0, ""))
        self.assertIsNone(client.poll(), "the attach went on while its holder held the device")
        ended = self.client("drive", "end", UDID)  # the holder's end: its lease is released
        self.assertEqual((ended.returncode, ended.stdout, ended.stderr), (0, "", ""))
        status_code, out, err = self.finish(client, within=60.0)
        self.assertEqual(status_code, 0, err)
        self.the_lines(out)
        record = self.lease_record(UDID)
        self.assertEqual((record["session"], record["disposition"]), ("second", "shutdown"))
        self.assertEqual((self.xcrun.boots(), self.xcrun.shut_down(), self.xcrun.deleted()), ([], [], []))

    def test_an_attach_that_waits_on_a_lease_past_its_deadline_starts_the_sweep_that_releases_it_and_takes_the_device(
        self,
    ) -> None:
        self.hold_the_device(seconds=-5)
        done = self.attach(session="second")
        self.assertEqual((done.returncode, done.stderr.count("waiting")), (0, 1), done.stderr)
        record = self.lease_record(UDID)
        self.assertEqual((record["session"], record["disposition"]), ("second", "shutdown"))
        self.assertEqual((self.xcrun.boots(), self.xcrun.shut_down(), self.xcrun.deleted()), ([], [], []))
        self.assertTrue(self.log(protocol.SWEEP_LOG_FILE), "the attach started no sweep")


@ON_MACOS
class ReleaseProcessTest(AttachProcessCase):
    def setUp(self) -> None:
        super().setUp()
        self.xcrun.add(NAME, UDID, "Booted")

    def test_the_end_leaves_the_device_booted_and_an_attach_within_30_minutes_takes_it_with_no_boot_and_none_shuts_it_down(
        self,
    ) -> None:
        self.attached()
        ended = self.client("drive", "end", UDID)
        self.assertEqual((ended.returncode, ended.stdout, ended.stderr), (0, "", ""))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        release = self.lease_record(UDID)
        self.assertEqual((release["session"], release["ticket"], release["command"], release["disposition"]), ("", "", [], "shutdown"))
        self.assertEqual(release["booted_at"], BOOTED_AT)  # the time that the listing gave the device at the release
        self.assertAlmostEqual(release["deadline"], time.time() + protocol.RELEASE_SECONDS, delta=60)
        self.assertEqual((self.state_of_the_device(), self.xcrun.shut_down(), self.xcrun.deleted()), ("Booted", [], []))

        self.age(UDID, 120)  # two minutes of the thirty are left
        again = self.attached(session="second")
        self.assertEqual(again["device"], UDID)
        self.assertEqual((self.xcrun.boots(), self.xcrun.shut_down(), self.slots_held()), ([], [], [False] * 3))
        self.assertEqual(self.lease_record(UDID)["session"], "second")

        ended = self.client("drive", "end", UDID)
        self.assertEqual(ended.returncode, 0, ended.stderr)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.age(UDID, 120)
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.shut_down(), self.leases()), ([], [UDID + protocol.LEASE_SUFFIX]), "shut down early")
        self.age(UDID, -5)
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.shut_down(), self.state_of_the_device(), self.leases()), ([UDID], "Shutdown", []))
        self.assertEqual(self.xcrun.deleted(), [])
        (line,) = self.deletion_lines()
        self.assertEqual(
            (line["action"], line["device"], line["result"], line["reason"]),
            ("shutdown", NAME, "shut down", "release past its deadline"),
        )
        self.sweep_by_a_client_call()  # no sweep deletes it, nor shuts it down twice
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted(), self.xcrun.devices()), ([UDID], [], [(NAME, UDID)]))

    def test_a_simulator_booted_again_since_the_end_is_left_booted_by_the_sweep_that_the_record_made_due(self) -> None:
        self.attached()
        self.client("drive", "end", UDID)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual(self.lease_record(UDID)["booted_at"], BOOTED_AT)
        self.xcrun.hand_boot(UDID)  # a person boots it again, and the listing gives another time for it
        self.age(UDID, -5)
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.shut_down(), self.xcrun.deleted(), self.state_of_the_device()), ([], [], "Booted"))
        self.assertEqual((self.leases(), self.deletion_lines()), ([], []))
        self.sweep_by_a_client_call()  # nor does a later sweep, with no record to go by
        self.assertEqual((self.xcrun.shut_down(), self.state_of_the_device()), ([], "Booted"))

    def test_a_simulator_nobody_attached_is_left_as_found_by_every_sweep_whatever_its_state_or_name(self) -> None:
        self.xcrun.add("my-other-device", OTHER, "Booted")
        self.xcrun.add("my-third-device", "C0FFEE00-0000-4000-8000-000000000001", "Shutdown")
        self.attached()
        self.client("drive", "end", UDID)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.age(UDID, -5)
        self.sweep_by_a_client_call()
        self.assertEqual(self.xcrun.shut_down(), [UDID])
        self.assertEqual(
            self.xcrun.states(),
            {UDID: "Shutdown", OTHER: "Booted", "C0FFEE00-0000-4000-8000-000000000001": "Shutdown"},
        )
        self.assertEqual(self.xcrun.deleted(), [])

    def test_a_shutdown_that_fails_leaves_the_record_and_the_next_sweep_retries_it(self) -> None:
        self.attached()
        self.client("drive", "end", UDID)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.age(UDID, -5)
        self.xcrun.make("shutdown.fail")
        self.sweep_by_a_client_call()
        self.assertEqual((self.state_of_the_device(), self.leases()), ("Booted", [UDID + protocol.LEASE_SUFFIX]))
        self.xcrun.unmake("shutdown.fail")
        self.sweep_by_a_client_call()
        self.assertEqual((self.state_of_the_device(), self.leases()), ("Shutdown", []))
        self.assertEqual(
            [(line["result"], line["reason"]) for line in self.deletion_lines()],
            [("failed", "release past its deadline"), ("shut down", "retry")],
        )


if __name__ == "__main__":
    unittest.main()
