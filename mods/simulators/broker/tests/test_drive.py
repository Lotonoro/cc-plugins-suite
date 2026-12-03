"""Tests for the drive verbs' logic: the lease a startup makes, a renewal, and an end.

The lease store is the real one, on a scratch state root and a clock the test moves; the sweep that an
end runs is a stand-in the test controls, which is handed the device whose end it carries out and
says how it ended. The verbs as a client runs them, through the dispatcher, are in `test_dispatcher`
and `test_drive_process`.
"""

from __future__ import annotations

import io
import json
import os
import unittest
from typing import Any, Dict, List, Optional, Tuple

from broker import devices, protocol
from broker.drive import Drive
from broker.errors import LeaseNotLive, NotEnded, StateError
from broker.leases import Lease, LeaseReading
from broker.scratch import Scratch
from broker.stateroot import open_root
from broker.tests.fake_devices import BOOTED_AT
from broker.tests.support import EPOCH, FakeClock, scratch_dir
from broker.tickets import Applicant, Ticket

CORES = 12
CAP = 3600
SCRATCH_PARENT = "/tmp"


class DriveCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.root = open_root(os.path.join(self.dir, "root"), CORES)
        self.clock = FakeClock(EPOCH)
        self.leases = self.root.leases(self.clock)
        self.out = io.StringIO()
        self.drive = Drive(self.leases, self.clock, CAP, Scratch(SCRATCH_PARENT), self.out)
        self.applicant = Applicant(
            pid=1,
            cwd="/work/app",
            command=("/bin/sh", "-c", "create boot install"),
            session="session-1",
            project="/work/app/.git",
            klass=protocol.CLASS_INTERACTIVE,
            kind=protocol.KIND_STARTUP,
        )

    def ticket(self) -> Ticket:
        """A ticket of a startup, held as a run's client holds it, until the test ends."""
        made = self.root.tickets().create(self.applicant, self.clock.now())
        self.addCleanup(os.close, made.fd)
        return made

    def record(self, device: str) -> Dict[str, Any]:
        with open(os.path.join(self.leases.directory, device + protocol.LEASE_SUFFIX), encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data

    def lease(self, device: str, seconds: int = CAP) -> Lease:
        """Makes a lease on `device` that is live for `seconds` more, and returns it."""
        made = Lease(
            device=device,
            ticket=device[len(protocol.DEVICE_PREFIX) :],
            session="session-1",
            cwd="/work/app",
            command=("/bin/sh", "-c", "create boot install"),
            deadline=self.clock.now() + seconds,
            disposition=protocol.DISPOSITION_DELETE,
        )
        self.leases.write(made)
        return made

    def fresh_lease(self, device: str, seconds: int = CAP) -> Lease:
        """The lease on `device` as `lease` makes it, after the leases there were are cleared."""
        for old in self.leases.read().held:
            self.leases.clear(old)
        return self.lease(device, seconds)


class StartedTest(DriveCase):
    def test_a_command_that_exited_0_gives_the_tickets_device_a_lease_with_the_runs_own_fields_and_the_cap_for_a_deadline(self) -> None:
        ticket = self.ticket()
        self.drive.started(ticket, 0)
        device = devices.device_name(ticket.record.id)
        self.assertEqual(
            self.record(device),
            {
                "device": device,
                "ticket": ticket.record.id,
                "session": "session-1",
                "cwd": "/work/app",
                "command": ["/bin/sh", "-c", "create boot install"],
                "deadline": EPOCH + CAP,
                "disposition": "delete",
            },
        )
        self.assertEqual(list(self.record(device)), list(protocol.LEASE_KEYS))

    def test_it_prints_the_device_the_scratch_directory_the_lease_and_the_deadline_in_that_order(self) -> None:
        ticket = self.ticket()
        self.drive.started(ticket, 0)
        device = devices.device_name(ticket.record.id)
        self.assertEqual(
            self.out.getvalue(),
            f"device: {device}\nscratch: {SCRATCH_PARENT}/{device}\nlease: {device}\ndeadline: {EPOCH + CAP}\n",
        )

    def test_the_deadline_is_the_cap_after_the_time_the_lease_is_made_not_the_time_the_run_began(self) -> None:
        ticket = self.ticket()
        self.clock.advance(1800)  # the startup took half an hour
        self.drive.started(ticket, 0)
        self.assertEqual(self.record(devices.device_name(ticket.record.id))["deadline"], EPOCH + 1800 + CAP)

    def test_a_cap_other_than_the_default_is_the_deadlines(self) -> None:
        drive = Drive(self.leases, self.clock, 60, Scratch(SCRATCH_PARENT), self.out)
        ticket = self.ticket()
        drive.started(ticket, 0)
        self.assertEqual(self.record(devices.device_name(ticket.record.id))["deadline"], EPOCH + 60)

    def test_a_command_that_exited_with_any_other_status_makes_no_lease_and_prints_nothing(self) -> None:
        for status in (1, 7, 75, 124, 126, 127, 130, 143):
            with self.subTest(status=status):
                self.drive.started(self.ticket(), status)
                self.assertEqual((self.leases.read(), self.out.getvalue()), (LeaseReading((), ()), ""))

    def test_a_lease_that_cannot_be_made_is_the_failure_of_the_run_and_prints_nothing(self) -> None:
        ticket = self.ticket()
        device = devices.device_name(ticket.record.id)
        self.lease(device)  # a record is there already, which no change replaces
        with self.assertRaises(StateError):
            self.drive.started(ticket, 0)
        self.assertEqual(self.out.getvalue(), "")

    def test_the_lease_is_the_only_thing_it_writes(self) -> None:
        ticket = self.ticket()
        before = sorted(os.listdir(os.path.join(self.root.state_dir, protocol.TICKETS_DIRECTORY)))
        self.drive.started(ticket, 0)
        self.assertEqual(sorted(os.listdir(os.path.join(self.root.state_dir, protocol.TICKETS_DIRECTORY))), before)
        self.assertEqual(sorted(os.listdir(self.leases.directory)), [devices.device_name(ticket.record.id) + ".json"])


class RenewTest(DriveCase):
    DEVICE = devices.device_name("3f9a0c5d7e21")

    def test_a_live_lease_has_its_deadline_moved_to_the_time_plus_the_cap_and_the_new_deadline_is_printed(self) -> None:
        self.lease(self.DEVICE)
        self.clock.advance(3500)  # 100 seconds before the deadline
        self.drive.renew(self.DEVICE)
        self.assertEqual(self.record(self.DEVICE)["deadline"], EPOCH + 3500 + CAP)
        self.assertEqual(self.out.getvalue(), f"deadline: {EPOCH + 3500 + CAP}\n")

    def test_only_the_deadline_changes(self) -> None:
        self.lease(self.DEVICE)
        before = self.record(self.DEVICE)
        self.clock.advance(10)
        self.drive.renew(self.DEVICE)
        self.assertEqual(self.record(self.DEVICE), {**before, "deadline": EPOCH + 10 + CAP})

    def test_a_lease_at_its_deadline_is_not_live_so_a_renewal_refuses_it_and_leaves_it(self) -> None:
        self.lease(self.DEVICE)
        self.clock.advance(CAP)  # the deadline itself
        with self.assertRaises(LeaseNotLive) as caught:
            self.drive.renew(self.DEVICE)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_RECLAIMED)
        self.assertEqual(
            str(caught.exception), f"the lease {self.DEVICE} is not live: its deadline has passed, or none was made"
        )
        self.assertEqual((self.record(self.DEVICE)["deadline"], self.out.getvalue()), (EPOCH + CAP, ""))

    def test_a_lease_past_its_deadline_is_refused_whether_or_not_a_sweep_has_carried_out_its_end(self) -> None:
        self.lease(self.DEVICE)
        self.clock.advance(CAP + 500)
        with self.assertRaises(LeaseNotLive):
            self.drive.renew(self.DEVICE)  # the record is still there
        os.unlink(os.path.join(self.leases.directory, self.DEVICE + protocol.LEASE_SUFFIX))
        with self.assertRaises(LeaseNotLive):
            self.drive.renew(self.DEVICE)  # a sweep has cleared it

    def test_a_name_no_lease_was_made_for_is_not_live_either(self) -> None:
        for name in (self.DEVICE, "../" + self.DEVICE, "", "a/b"):
            with self.subTest(name=name), self.assertRaises(LeaseNotLive):
                self.drive.renew(name)

    def test_a_record_that_cannot_be_read_is_a_failure_of_the_state_and_is_left_as_it_is(self) -> None:
        os.makedirs(self.leases.directory)
        path = os.path.join(self.leases.directory, self.DEVICE + protocol.LEASE_SUFFIX)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        with self.assertRaises(StateError):
            self.drive.renew(self.DEVICE)
        with open(path, encoding="utf-8") as handle:
            self.assertEqual((handle.read(), self.out.getvalue()), ("not json", ""))


class FakeSweep:
    """The sweep an end runs, as the test makes it behave: it clears the lease it was handed, releases it into
    a release record, which is the end of an attach's, or leaves it."""

    def __init__(self, case: DriveCase, code: int = 0, clears: bool = True, releases: bool = False) -> None:
        self.case = case
        self.code = code
        self.clears = clears and not releases
        self.releases = releases
        self.calls: List[Tuple[str, Optional[int]]] = []

    def __call__(self, ended: str) -> int:
        held = [lease for lease in self.case.leases.read().held if lease.device == ended]
        self.calls.append((ended, held[0].deadline if held else None))
        if self.clears and held:
            self.case.leases.clear(held[0])
        if self.releases and held:
            assert self.case.leases.release(held[0], BOOTED_AT) is not None
        return self.code


class EndTest(DriveCase):
    DEVICE = devices.device_name("3f9a0c5d7e21")

    def test_the_lease_is_made_due_before_the_sweep_runs_and_the_sweep_is_told_the_device_it_ends(self) -> None:
        self.lease(self.DEVICE)
        self.clock.advance(120)
        sweep = FakeSweep(self)
        self.drive.end(self.DEVICE, sweep)
        self.assertEqual(sweep.calls, [(self.DEVICE, EPOCH + 120)])  # the deadline was the time, so it was not live

    def test_an_end_whose_lease_is_gone_afterwards_prints_nothing_and_ends_well(self) -> None:
        self.lease(self.DEVICE)
        self.drive.end(self.DEVICE, FakeSweep(self))
        self.assertEqual((self.leases.read(), self.out.getvalue()), (LeaseReading((), ()), ""))

    def test_a_lease_that_is_not_live_is_refused_and_no_sweep_runs(self) -> None:
        self.lease(self.DEVICE)
        self.clock.advance(CAP)
        sweep = FakeSweep(self)
        with self.assertRaises(LeaseNotLive) as caught:
            self.drive.end(self.DEVICE, sweep)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_RECLAIMED)
        self.assertEqual(sweep.calls, [])

    def test_a_name_no_lease_was_made_for_is_refused_and_no_sweep_runs(self) -> None:
        sweep = FakeSweep(self)
        with self.assertRaises(LeaseNotLive):
            self.drive.end(self.DEVICE, sweep)
        self.assertEqual(sweep.calls, [])

    def test_a_sweep_that_ran_and_left_the_lease_is_an_end_that_did_not_end_with_the_sweeps_not_ending_it_as_its_reason(self) -> None:
        for code in (0, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS, protocol.EXIT_SWEEP + sum(protocol.SWEEP_STEPS)):
            with self.subTest(code=code):
                self.fresh_lease(self.DEVICE)
                with self.assertRaises(NotEnded) as caught:
                    self.drive.end(self.DEVICE, FakeSweep(self, code=code, clears=False))
                self.assertEqual(caught.exception.exit_code, protocol.EXIT_NOT_ENDED)
                self.assertEqual(
                    str(caught.exception),
                    f"the lease {self.DEVICE} is due and its device stays until the next sweep: the sweep did not end it",
                )

    def test_a_sweep_that_took_no_lock_in_its_wait_gives_the_wait_as_its_reason(self) -> None:
        self.lease(self.DEVICE)
        with self.assertRaises(NotEnded) as caught:
            self.drive.end(self.DEVICE, FakeSweep(self, code=protocol.EXIT_SWEEP_NOT_RUN, clears=False))
        self.assertEqual(
            str(caught.exception),
            f"the lease {self.DEVICE} is due and its device stays until the next sweep: "
            f"another sweep held the sweep lock for {protocol.SWEEP_WAIT_SECONDS}s",
        )

    def test_a_lease_that_stays_is_due_so_a_renewal_is_refused_and_the_next_sweep_carries_out_its_end(self) -> None:
        self.lease(self.DEVICE)
        with self.assertRaises(NotEnded):
            self.drive.end(self.DEVICE, FakeSweep(self, clears=False))
        with self.assertRaises(LeaseNotLive):
            self.drive.renew(self.DEVICE)
        self.assertEqual([lease.deadline for lease in self.leases.read().held], [self.clock.now()])

    def test_an_end_whose_lease_another_sweep_cleared_while_it_waited_is_an_end(self) -> None:
        self.lease(self.DEVICE)
        sweep = FakeSweep(self, clears=False)

        def another_sweep_clears_it(ended: str) -> int:
            self.leases.clear(self.leases.read().held[0])
            return sweep(ended)

        self.drive.end(self.DEVICE, another_sweep_clears_it)
        self.assertEqual(self.leases.read(), LeaseReading((), ()))

    def test_a_record_that_cannot_be_read_is_a_failure_of_the_state_and_no_sweep_runs(self) -> None:
        os.makedirs(self.leases.directory)
        with open(os.path.join(self.leases.directory, self.DEVICE + protocol.LEASE_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write("not json")
        sweep = FakeSweep(self)
        with self.assertRaises(StateError):
            self.drive.end(self.DEVICE, sweep)
        self.assertEqual(sweep.calls, [])


class EndOfAnAttachTest(DriveCase):
    """The end of an attach's lease: the sweep releases it into a record that no session holds, and the device
    stays as it is, so the end is made where the record is a release record and not only where it is gone."""

    UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"

    def attach(self, seconds: int = CAP) -> Lease:
        made = Lease(
            device=self.UDID,
            ticket="a1b2c3d4e5f6",
            session="session-1",
            cwd="/work/app",
            command=("xcrun", "simctl", "bootstatus", self.UDID, "-b"),
            deadline=self.clock.now() + seconds,
            disposition=protocol.DISPOSITION_SHUTDOWN,
        )
        self.leases.write(made)
        return made

    def test_an_end_whose_lease_the_sweep_released_into_a_release_record_is_an_end_and_prints_nothing(self) -> None:
        self.attach()
        sweep = FakeSweep(self, releases=True)
        self.drive.end(self.UDID, sweep)
        self.assertEqual(sweep.calls, [(self.UDID, EPOCH)])  # made due: its deadline was the time
        (kept,) = self.leases.read().held
        self.assertEqual((kept.is_release, kept.session, kept.deadline), (True, "", EPOCH + protocol.RELEASE_SECONDS))
        self.assertEqual(self.out.getvalue(), "")

    def test_an_end_whose_lease_stays_due_is_an_end_that_did_not_end_as_the_end_of_a_drive_is(self) -> None:
        self.attach()
        with self.assertRaises(NotEnded) as caught:
            self.drive.end(self.UDID, FakeSweep(self, clears=False))
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_NOT_ENDED)
        (kept,) = self.leases.read().held
        self.assertEqual((kept.is_release, kept.deadline), (False, EPOCH))

    def test_a_release_record_is_no_lease_to_end_so_the_end_is_refused_and_no_sweep_runs(self) -> None:
        self.attach()
        self.drive.end(self.UDID, FakeSweep(self, releases=True))
        sweep = FakeSweep(self, releases=True)
        with self.assertRaises(LeaseNotLive) as caught:
            self.drive.end(self.UDID, sweep)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_RECLAIMED)
        self.assertEqual(sweep.calls, [])

    def test_a_release_record_is_no_lease_to_renew_either(self) -> None:
        self.attach()
        self.drive.end(self.UDID, FakeSweep(self, releases=True))
        with self.assertRaises(LeaseNotLive):
            self.drive.renew(self.UDID)
        (kept,) = self.leases.read().held
        self.assertEqual(kept.deadline, EPOCH + protocol.RELEASE_SECONDS)

    def test_a_live_attach_lease_is_renewed_as_a_drives_is_and_prints_the_deadline(self) -> None:
        self.attach()
        self.clock.advance(100)
        self.drive.renew(self.UDID)
        self.assertEqual(self.out.getvalue(), protocol.LINE_DRIVE_DEADLINE.format(deadline=EPOCH + 100 + CAP) + "\n")


if __name__ == "__main__":
    unittest.main()
