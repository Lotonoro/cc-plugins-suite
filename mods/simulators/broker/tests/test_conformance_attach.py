"""The conformance cases of the attach: what `PROTOCOL.md` says of a lease of a device that exists already, of
the release record it becomes and of the move from version 2 to version 3, against the broker's code.

`test_conformance` holds the readers of the file and `SHUTDOWN_LEASE_RULES` and `VERSION_RULES` of
`conformance` the sentences that these cases drive; `NegativeControlTest` shows that a change to any of them is
found. No client of version 2 is in this tree, so what a sentence says of one is driven with the broker's own
reader given what version 2 had: it listed the dispositions of version 2 only, as the reader of a lease does of
the dispositions it lists. A client of version 3 is the broker itself.

- `ReleaseCase`: what a lease of a shutdown is released into, and when.
- `TakeOverCase`: when a release record is taken over, and when a record stands in the way.
- `ReleaseRecordIsNoLeaseCase`: the verbs that find no live lease in a release record.
- `VersionThreeCase`: what a client of version 2 does with the records that version 3 added.
"""

from __future__ import annotations

import contextlib
import dataclasses
import json
import os
from typing import Any, Dict, Iterator, List
from unittest import mock

from broker import protocol
from broker.errors import StateError
from broker.leases import Lease, LeaseReading
from broker.tests.support import EPOCH
from broker.tests.test_conformance import Docs
from broker.tests.test_conformance_leases import LeaseCase
from broker.tests.test_dispatcher_drive import DriveVerbCase
from broker.tests.test_leases import WatchedClock, record_text

UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
CAP = 3600
VERSION_2_DISPOSITIONS = tuple(kept for kept in protocol.DISPOSITIONS if kept != protocol.CHANGED_VERSION_3)


@contextlib.contextmanager
def a_client_of_version_2() -> Iterator[None]:
    """The broker as a client of version 2 is: the dispositions it lists are version 2's, which is all that it reads
    of a lease's form that version 3 changed."""
    with mock.patch.object(protocol, "DISPOSITIONS", VERSION_2_DISPOSITIONS):
        yield


def attached(deadline: int = EPOCH + CAP, session: str = "session-2") -> Lease:
    """The lease of a device that exists already, as the file's second example gives it."""
    shown = Docs.lease_examples()[1]
    return Lease(
        device=UDID,
        ticket=shown[protocol.LEASE_TICKET],
        session=session,
        cwd=shown[protocol.LEASE_CWD],
        command=tuple(shown[protocol.LEASE_COMMAND]),
        deadline=deadline,
        disposition=shown[protocol.LEASE_DISPOSITION],
    )


def release_record(deadline: int) -> Lease:
    """The release record the file's third example gives, running to `deadline`."""
    shown = Docs.lease_examples()[2]
    return Lease(
        device=UDID,
        ticket=shown[protocol.LEASE_TICKET],
        session=shown[protocol.LEASE_SESSION],
        cwd=shown[protocol.LEASE_CWD],
        command=tuple(shown[protocol.LEASE_COMMAND]),
        deadline=deadline,
        disposition=shown[protocol.LEASE_DISPOSITION],
    )


class AttachCase(LeaseCase):
    """The lease store on a scratch root, with the device of a lease of a shutdown."""

    def release_seconds(self) -> int:
        return int(Docs.lease_match(r"its deadline is (\d+) seconds from the time the lock is held").group(1))


class ReleaseCase(AttachCase):
    def test_a_lease_of_a_shutdown_that_is_not_live_is_released_into_the_record_the_file_describes(self) -> None:
        self.store.write(attached(deadline=EPOCH + 60))
        self.clock.advance(60)
        released = self.store.release(attached(deadline=EPOCH + 60))
        assert released is not None
        shown = Docs.lease_examples()[2]
        self.assertEqual(list(self.record(UDID)), Docs.fields(Docs.LEASE))
        for key in (
            protocol.LEASE_DEVICE,
            protocol.LEASE_TICKET,
            protocol.LEASE_SESSION,
            protocol.LEASE_CWD,
            protocol.LEASE_COMMAND,
            protocol.LEASE_DISPOSITION,
        ):
            self.assertEqual(self.record(UDID)[key], shown[key], key)
        self.assertTrue(released.is_release)

    def test_the_deadline_of_a_release_record_is_the_files_seconds_from_the_time_the_lock_is_held(self) -> None:
        clock = WatchedClock(self.store.lock_path)
        store = self.root.leases(clock)
        store.write(attached(deadline=EPOCH))
        clock.held_when_read.clear()
        released = store.release(attached(deadline=EPOCH))
        assert released is not None
        self.assertEqual(clock.held_when_read, [True])
        self.assertEqual(released.deadline, EPOCH + self.release_seconds())
        self.assertEqual(self.record(UDID)["deadline"], EPOCH + self.release_seconds())

    def test_a_lease_that_is_released_long_after_its_deadline_runs_from_the_time_of_the_release(self) -> None:
        self.store.write(attached(deadline=EPOCH + 60))
        self.clock.advance(7000)
        released = self.store.release(attached(deadline=EPOCH + 60))
        assert released is not None
        self.assertEqual(released.deadline, EPOCH + 7000 + self.release_seconds())

    def test_a_lease_that_is_live_is_not_released(self) -> None:
        self.store.write(attached(deadline=EPOCH + 60))
        before = self.text(UDID)
        self.clock.advance(59)
        self.assertIsNone(self.store.release(attached(deadline=EPOCH + 60)))
        self.assertEqual(self.text(UDID), before)

    def test_a_lease_that_is_not_the_record_that_was_read_is_not_released(self) -> None:
        self.put(record_text(attached(session="another", deadline=EPOCH + 60)), UDID)
        before = self.text(UDID)
        self.clock.advance(60)
        self.assertIsNone(self.store.release(attached(deadline=EPOCH + 60)))
        self.assertEqual(self.text(UDID), before)

    def test_the_lease_of_a_drive_is_cleared_and_never_released(self) -> None:
        with self.assertRaises(ValueError):
            self.store.release(self.lease(deadline=EPOCH))

    def test_the_example_of_a_release_record_is_a_record_the_store_reads_as_a_lease_that_no_session_holds(self) -> None:
        shown = Docs.lease_examples()[2]
        self.put(json.dumps(shown), shown["device"])
        (read,) = self.store.read().held
        self.assertTrue(read.is_release)
        self.assertEqual({**dataclasses.asdict(read), "command": list(read.command)}, shown)


class TakeOverCase(AttachCase):
    def put_release(self, seconds: int) -> Lease:
        """A release record that runs `seconds` from now, in the record's place."""
        kept = release_record(self.clock.now() + seconds)
        self.put(record_text(kept), UDID)
        return kept

    def test_a_device_with_no_record_is_given_the_lease_whole(self) -> None:
        self.assertIsNone(self.store.take_over(attached()))
        self.assertEqual(self.store.read(), LeaseReading((attached(),), ()))

    def test_a_release_record_that_is_live_is_taken_over_with_the_lock_held_and_replaced_whole(self) -> None:
        self.put_release(100)
        clock = WatchedClock(self.store.lock_path)
        store = self.root.leases(clock)
        self.assertIsNone(store.take_over(attached()))
        self.assertEqual(clock.held_when_read, [True])
        self.assertEqual(self.store.read(), LeaseReading((attached(),), ()))
        self.assertEqual(os.listdir(self.store.directory), [UDID + protocol.LEASE_SUFFIX])

    def test_a_release_record_the_second_before_its_deadline_is_taken_over(self) -> None:
        self.put_release(100)
        self.clock.advance(99)
        self.assertIsNone(self.store.take_over(attached()))
        self.assertEqual(self.store.read(), LeaseReading((attached(),), ()))

    def test_a_release_record_at_its_deadline_is_not_taken_over_so_that_a_take_over_and_a_shutdown_never_meet(self) -> None:
        released = self.put_release(100)
        before = self.text(UDID)
        self.clock.advance(100)  # the deadline itself: from here on only a sweep acts on the record
        self.assertEqual(self.store.take_over(attached()), released)
        self.assertEqual(self.text(UDID), before)

    def test_a_release_record_past_its_deadline_is_not_taken_over_however_late_the_attach_comes(self) -> None:
        released = self.put_release(100)
        before = self.text(UDID)
        self.clock.advance(5000)
        self.assertEqual(self.store.take_over(attached()), released)
        self.assertEqual(self.text(UDID), before)

    def test_a_lease_that_a_session_holds_stands_in_the_way_live_or_not(self) -> None:
        held = attached(session="holder", deadline=EPOCH + 50)
        self.put(record_text(held), UDID)
        before = self.text(UDID)
        for seconds in (0, 50, 500):  # live, at its deadline, past it
            with self.subTest(seconds=seconds):
                self.clock.advance(seconds)
                self.assertEqual(self.store.take_over(attached()), held)
                self.assertEqual(self.text(UDID), before)

    def test_no_change_touches_a_record_that_cannot_be_read_as_a_lease(self) -> None:
        self.put("not json", UDID)
        with self.assertRaises(StateError):
            self.store.take_over(attached())
        self.assertEqual(self.text(UDID), "not json")


class ReleaseRecordIsNoLeaseCase(DriveVerbCase):
    """`drive renew` and `drive end` through the dispatcher, on a root with a release record."""

    def test_a_drive_renew_and_a_drive_end_of_its_device_find_no_live_lease_and_leave_the_record(self) -> None:
        path = os.path.join(self.root, "state", protocol.LEASES_DIRECTORY, UDID + protocol.LEASE_SUFFIX)
        os.makedirs(os.path.dirname(path))
        kept = record_text(release_record(self.clock.now() + 600))
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(kept)
        code = Docs.client_exit_code("found no live lease")
        for action in ("renew", "end"):
            with self.subTest(action=action):
                self.forget_output()
                self.assertEqual(self.main("drive", action, UDID), code)
                self.assertEqual(self.out.getvalue(), "")
                with open(path, encoding="utf-8") as handle:
                    self.assertEqual(handle.read(), kept)


class VersionThreeCase(DriveVerbCase):
    """What a client of version 2 does with the records that version 3 added, and that a record of version 2 is read
    by version 3 as it was."""

    def put(self, lease: Lease) -> None:
        path = os.path.join(self.root, "state", protocol.LEASES_DIRECTORY, lease.device + protocol.LEASE_SUFFIX)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(record_text(lease))

    def status(self) -> Dict[str, Any]:
        self.forget_output()
        self.assertEqual(self.main("status", "--json"), 0)
        data: Dict[str, Any] = json.loads(self.out.getvalue())
        self.forget_output()
        return data

    def unreadable_names(self, data: Dict[str, Any]) -> List[str]:
        return [item[protocol.TICKET_ID] for item in data[protocol.STATUS_UNREADABLE]]

    def test_a_record_of_version_2_is_a_record_of_version_3(self) -> None:
        kept = self.leased_run()
        with a_client_of_version_2():
            as_version_2 = self.held()
        self.assertEqual(self.held(), as_version_2)
        self.assertEqual([lease.device for lease in self.held()], [kept.name])
        self.assertEqual(self.unreadable_names(self.status()), [])

    def test_a_client_of_version_2_lists_the_lease_of_an_attach_and_its_release_record_among_the_unreadable_records(self) -> None:
        (form,) = [v for v in Docs.values("The status object", protocol.TICKET_ID, 4) if "{name}" in v and "/" in v]
        for kept in (attached(deadline=self.clock.now() + 600), release_record(self.clock.now() + 600)):
            with self.subTest(session=kept.session):
                self.put(kept)
                version_3 = self.status()
                self.assertEqual([lease[protocol.LEASE_DEVICE] for lease in version_3[protocol.STATUS_LEASES]], [UDID])
                self.assertEqual(self.unreadable_names(version_3), [])
                with a_client_of_version_2():
                    version_2 = self.status()
                self.assertEqual(version_2[protocol.STATUS_LEASES], [])
                self.assertEqual(self.unreadable_names(version_2), [form.format(name=UDID)])
