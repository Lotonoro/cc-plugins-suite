"""The conformance cases of the leases: what `PROTOCOL.md` says of them, against the broker's code.

`test_conformance` holds the readers of the two protocol files; these read the leases' sentences, the
fields of a lease and the example the file gives of one out of it in the same way, through `Docs`,
and drive the lease store each one describes, on a scratch state root, so that a code that drifts
from its file fails the case that drives it, and `NegativeControlTest` shows that a change to the
file is found.

- `LeaseRecordCase`: the record a lease is, where it is kept and what it is called, its fields, and
  the records that are none.
- `LeaseLifeCase`: when a lease is live, and that a lease that is not live is never made live again.
- `LeaseLockCase`: what a change is made under: the lock, its wait, the time read with it held, a
  record replaced whole, a device given one lease, and a record no change touches.
"""

from __future__ import annotations

import dataclasses
import json
import os
import re
import subprocess
import unittest
from typing import Any, Dict, List
from unittest import mock

from broker import devices, protocol
from broker.errors import StateError
from broker.leases import Lease, LeaseReading
from broker.stateroot import open_root
from broker.tests.support import EPOCH, FakeClock, hold_in_another_process, scratch_dir, stop_process
from broker.tests.test_conformance import Docs
from broker.tests.test_leases import WatchedClock

CORES = 12
TICKET = "3f9a0c5d7e21"  # any ticket's identifier will do
DEVICE = devices.device_name(TICKET)
CAP = 3600


class LeaseCase(unittest.TestCase):
    """A scratch state root, a clock the test moves, and the lease store over them."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.root = open_root(os.path.join(self.dir, "root"), CORES)
        self.clock = FakeClock(EPOCH)
        self.store = self.root.leases(self.clock)

    def lease(self, device: str = DEVICE, deadline: int = EPOCH + CAP) -> Lease:
        return Lease(
            device=device,
            ticket=device[len(protocol.DEVICE_PREFIX) :],
            session="session-1",
            cwd="/work/app",
            command=("xcrun", "simctl", "create"),
            deadline=deadline,
            disposition=protocol.DISPOSITION_DELETE,
        )

    def record_path(self, device: str = DEVICE) -> str:
        """Where the file says the record of the device's lease is."""
        name = Docs.lease_file_form().replace("<device>", device)
        return os.path.join(self.root.path, *Docs.root_path("directory of the leases").split("/"), name)

    def put(self, text: str, device: str = DEVICE) -> None:
        """Puts `text` in the record's file as it is, whatever it says."""
        os.makedirs(os.path.dirname(self.record_path(device)), exist_ok=True)
        with open(self.record_path(device), "w", encoding="utf-8") as handle:
            handle.write(text)

    def text(self, device: str = DEVICE) -> str:
        with open(self.record_path(device), encoding="utf-8") as handle:
            return handle.read()

    def record(self, device: str = DEVICE) -> Dict[str, Any]:
        record: Dict[str, Any] = json.loads(self.text(device))
        return record


class LeaseRecordCase(LeaseCase):
    def test_a_lease_is_one_json_object_in_a_file_the_files_table_names_for_its_device(self) -> None:
        self.store.write(self.lease())
        self.assertEqual(os.listdir(os.path.dirname(self.record_path())), [os.path.basename(self.record_path())])
        self.assertIsInstance(self.record(), dict)

    def test_the_record_has_the_files_fields_in_the_files_order_and_the_device_is_its_files_name(self) -> None:
        self.store.write(self.lease())
        self.assertEqual(list(self.record()), Docs.fields(Docs.LEASE))
        self.assertEqual(self.record()["device"], DEVICE)

    def test_the_directory_and_the_lock_are_in_the_state_directory_where_the_roots_table_puts_them(self) -> None:
        self.store.write(self.lease())
        self.assertEqual(
            os.path.dirname(self.record_path()), os.path.join(self.root.path, *Docs.root_path("directory of the leases").split("/"))
        )
        self.assertTrue(os.path.exists(os.path.join(self.root.path, *Docs.lease_lock().split("/"))))

    def test_the_example_of_a_lease_is_a_record_the_store_reads_as_one(self) -> None:
        example = Docs.lease_example()
        self.put(json.dumps(example), example["device"])
        reading = self.store.read()
        self.assertEqual(reading.unreadable, ())
        (read,) = reading.held
        self.assertEqual({**dataclasses.asdict(read), "command": list(read.command)}, example)

    def test_a_record_that_is_not_the_files_form_is_listed_as_none_and_is_no_lease(self) -> None:
        example = Docs.lease_example()
        name = example["device"]
        forms = {
            "not JSON": "not json",
            "a field left out": json.dumps({key: value for key, value in example.items() if key != "cwd"}),
            "one field more": json.dumps({**example, "extra": 1}),
            "a field of the wrong form": json.dumps({**example, "deadline": "soon"}),
            "a device that is not the file's name": json.dumps({**example, "device": devices.device_name("0a1b2c3d4e5f")}),
        }
        for what, text in forms.items():
            with self.subTest(what):
                self.put(text, name)
                reading = self.store.read()
                self.assertEqual(reading.held, ())
                self.assertEqual([record.name for record in reading.unreadable], [name])


class LeaseLifeCase(LeaseCase):
    def test_a_lease_is_live_until_its_deadline_and_the_file_says_whether_it_is_live_at_it(self) -> None:
        lease = self.lease(deadline=EPOCH + 60)
        self.assertTrue(lease.is_live(EPOCH + 59))
        self.assertEqual(lease.is_live(EPOCH + 60), Docs.lease_live_at_its_deadline())
        self.assertFalse(lease.is_live(EPOCH + 61))

    def test_a_lease_that_is_not_live_is_never_made_live_again_by_a_renewal_whether_or_not_a_sweep_has_run(self) -> None:
        self.store.write(self.lease(deadline=EPOCH + 60))
        for seconds in (60, 1, 600):
            with self.subTest(seconds_past=seconds):
                self.clock.advance(seconds)
                self.assertIsNone(self.store.renew(DEVICE, CAP))
                self.assertEqual(self.record()["deadline"], EPOCH + 60)

    def test_a_lease_that_is_not_live_is_never_made_live_again_by_a_lease_marked_due_either(self) -> None:
        self.store.write(self.lease(deadline=EPOCH + 60))
        self.clock.advance(60)
        self.assertIsNone(self.store.mark_due(DEVICE))
        self.assertEqual(self.record()["deadline"], EPOCH + 60)

    def test_a_lease_that_is_live_is_renewed_to_the_time_and_the_cap(self) -> None:
        self.store.write(self.lease(deadline=EPOCH + 60))
        self.clock.advance(59)
        renewed = self.store.renew(DEVICE, CAP)
        assert renewed is not None
        self.assertEqual(renewed.deadline, EPOCH + 59 + CAP)
        self.assertEqual(self.record()["deadline"], EPOCH + 59 + CAP)


class LeaseLockCase(LeaseCase):
    def lock(self) -> str:
        return os.path.join(self.root.path, *Docs.lease_lock().split("/"))

    def hold_the_lock(self) -> "subprocess.Popen[str]":
        os.makedirs(os.path.dirname(self.lock()), exist_ok=True)
        return hold_in_another_process(self, self.lock())

    def test_a_change_waits_for_the_lock_the_file_names_for_the_seconds_it_gives_and_then_fails_naming_it(self) -> None:
        self.hold_the_lock()
        with self.assertRaisesRegex(StateError, re.escape(self.lock())):
            self.store.write(self.lease())
        self.assertGreaterEqual(sum(self.clock.sleeps), Docs.lease_lock_wait())
        self.assertLess(sum(self.clock.sleeps), Docs.lease_lock_wait() + 1)
        self.assertFalse(os.path.exists(self.record_path()))

    def test_a_change_goes_ahead_when_the_lock_is_let_go_within_the_wait(self) -> None:
        holder = self.hold_the_lock()
        self.clock.on_sleep = lambda sleeps: stop_process(holder) if sleeps == 8 else None
        self.store.write(self.lease())
        self.assertEqual(self.record()["device"], DEVICE)
        self.assertLess(sum(self.clock.sleeps), Docs.lease_lock_wait())

    def test_the_time_a_change_compares_with_the_deadline_is_read_once_the_lock_is_held(self) -> None:
        clock = WatchedClock(self.lock())
        store = self.root.leases(clock)
        store.write(self.lease())
        clock.held_when_read.clear()
        store.renew(DEVICE, CAP)
        store.mark_due(DEVICE)
        self.assertEqual(clock.held_when_read, [True, True])

    def test_a_record_is_replaced_whole_so_a_reader_that_takes_no_lock_reads_the_old_one_or_the_new_one(self) -> None:
        self.store.write(self.lease(deadline=EPOCH + 100))
        before = self.store.read()
        seen: List[LeaseReading] = []
        real = os.replace

        def replacing(source: str, target: str) -> None:
            seen.append(self.store.read())  # the new record is written, under a name no reader takes, and not yet in place
            real(source, target)

        with mock.patch("broker.files.os.replace", replacing):
            self.store.renew(DEVICE, CAP)
        self.assertEqual(seen, [before])
        self.assertEqual(self.store.read(), LeaseReading((self.lease(deadline=EPOCH + CAP),), ()))

    def test_a_device_is_given_one_lease_and_a_second_is_refused_whether_the_first_is_live_or_not_readable_or_not(self) -> None:
        for what, text in (
            ("live", json.dumps(dataclasses.asdict(self.lease(deadline=EPOCH + 60)))),
            ("not live", json.dumps(dataclasses.asdict(self.lease(deadline=EPOCH - 1)))),
            ("not readable", "not json"),
        ):
            with self.subTest(what):
                self.put(text)
                with self.assertRaises(StateError):
                    self.store.write(self.lease())
                self.assertEqual(self.text(), text)

    def test_no_change_touches_a_record_that_cannot_be_read_as_a_lease(self) -> None:
        self.put("not json")
        with self.assertRaises(StateError):
            self.store.renew(DEVICE, CAP)
        with self.assertRaises(StateError):
            self.store.mark_due(DEVICE)
        self.assertFalse(self.store.clear(self.lease()))
        self.assertFalse(self.store.unchanged(self.lease()))
        self.assertEqual(self.text(), "not json")


if __name__ == "__main__":
    unittest.main()
