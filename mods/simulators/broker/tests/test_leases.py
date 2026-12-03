"""Tests for the lease store: one record for each device, changed only under the lease lock.

The store runs on a scratch state directory with a clock the test moves. A lease is live while the time
is before its deadline, so the transitions are tried at the second before the deadline and at the
deadline itself, and the lock is held by the test's own descriptor, which is a holder to the store
though it is in the same process: a flock belongs to the open file description.
"""

from __future__ import annotations

import dataclasses
import fcntl
import json
import os
import unittest
from typing import Any, Dict, List
from unittest import mock

from broker import devices, protocol
from broker.errors import StateError
from broker.leases import Lease, LeaseReading, LeaseStore, UnreadableLease
from broker.tests.fake_devices import BOOTED_AGAIN_AT, BOOTED_AT
from broker.tests.support import EPOCH, FakeClock, scratch_dir

NOW = EPOCH
TICKET = "3f9a0c5d7e21"
DEVICE = devices.device_name(TICKET)
CAP = 3600
# The identifier of a simulator that is kept, which an attach leases: no device of the broker's.
UDID = "11111111-2222-3333-4444-555555555555"


def lease(device: str = DEVICE, deadline: int = NOW + CAP, ticket: str = TICKET) -> Lease:
    return Lease(
        device=device,
        ticket=ticket,
        session="session-1",
        cwd="/work/app",
        command=("xcrun", "simctl", "create"),
        deadline=deadline,
        disposition=protocol.DISPOSITION_DELETE,
    )


def attach(device: str = UDID, deadline: int = NOW + CAP, session: str = "session-2") -> Lease:
    """The lease of an attach: a lease of a device that was there before, which ends in its shutdown."""
    return Lease(
        device=device,
        ticket="a1b2c3d4e5f6",
        session=session,
        cwd="/work/mod",
        command=("xcrun", "simctl", "bootstatus", device, "-b"),
        deadline=deadline,
        disposition=protocol.DISPOSITION_SHUTDOWN,
    )


def release(device: str = UDID, deadline: int = NOW + protocol.RELEASE_SECONDS, booted_at: str = BOOTED_AT) -> Lease:
    """What an attach lease becomes when it ends: a lease of the same device that no session holds, which keeps
    the time the listing gave for the device's last boot."""
    return Lease(
        device=device,
        ticket="",
        session="",
        cwd="",
        command=(),
        deadline=deadline,
        disposition=protocol.DISPOSITION_SHUTDOWN,
        booted_at=booted_at,
    )


def record_text(kept: Lease) -> str:
    """The text of a valid record of `kept`, for a test that puts it where the store did not: it names every
    field the protocol lists for its disposition, so that a record that the store reads as no lease is never this
    one."""
    record = {
        protocol.LEASE_DEVICE: kept.device,
        protocol.LEASE_TICKET: kept.ticket,
        protocol.LEASE_SESSION: kept.session,
        protocol.LEASE_CWD: kept.cwd,
        protocol.LEASE_COMMAND: list(kept.command),
        protocol.LEASE_DEADLINE: kept.deadline,
        protocol.LEASE_DISPOSITION: kept.disposition,
    }
    if kept.disposition == protocol.DISPOSITION_SHUTDOWN:
        record[protocol.LEASE_BOOTED_AT] = kept.booted_at
    listed = protocol.LEASE_KEYS_SHUTDOWN if kept.disposition == protocol.DISPOSITION_SHUTDOWN else protocol.LEASE_KEYS
    assert set(record) == set(listed), "the record lacks a field the protocol lists, or has one it does not"
    return json.dumps(record) + "\n"


class WatchedClock(FakeClock):
    """A clock that notes, at each reading, whether another descriptor of the lease lock could take it."""

    def __init__(self, lock: str) -> None:
        super().__init__(NOW)
        self.lock = lock
        self.held_when_read: List[bool] = []

    def now(self) -> int:
        self.held_when_read.append(self.is_held())
        return super().now()

    def is_held(self) -> bool:
        fd = os.open(self.lock, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            return False
        finally:
            os.close(fd)


class StoreCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock(NOW)
        self.store = LeaseStore(self.state, self.clock)

    def path(self, device: str = DEVICE) -> str:
        return os.path.join(self.state, protocol.LEASES_DIRECTORY, device + protocol.LEASE_SUFFIX)

    def record(self, device: str = DEVICE) -> Dict[str, Any]:
        with open(self.path(device), encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data

    def text(self, device: str = DEVICE) -> str:
        with open(self.path(device), encoding="utf-8") as handle:
            return handle.read()

    def put(self, text: str, device: str = DEVICE) -> None:
        """Puts `text` in the record's file as it is, whatever it says."""
        os.makedirs(os.path.dirname(self.path(device)), exist_ok=True)
        with open(self.path(device), "w", encoding="utf-8") as handle:
            handle.write(text)

    def hold_the_lock(self) -> int:
        fd = os.open(self.store.lock_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
        fcntl.flock(fd, fcntl.LOCK_EX)
        self.addCleanup(os.close, fd)
        return fd


class LivenessTest(unittest.TestCase):
    def test_a_lease_is_live_until_its_deadline_and_not_at_it(self) -> None:
        kept = lease(deadline=NOW + 60)
        self.assertTrue(kept.is_live(NOW))
        self.assertTrue(kept.is_live(NOW + 59))
        self.assertFalse(kept.is_live(NOW + 60))
        self.assertFalse(kept.is_live(NOW + 61))


class WriteTest(StoreCase):
    def test_a_lease_is_one_json_object_in_a_file_named_by_its_device(self) -> None:
        self.store.write(lease())
        self.assertEqual(
            self.record(),
            {
                "device": DEVICE,
                "ticket": TICKET,
                "session": "session-1",
                "cwd": "/work/app",
                "command": ["xcrun", "simctl", "create"],
                "deadline": NOW + CAP,
                "disposition": "delete",
            },
        )
        self.assertEqual(list(self.record()), list(protocol.LEASE_KEYS))
        with open(self.path(), encoding="utf-8") as handle:
            self.assertTrue(handle.read().endswith("\n"))

    def test_the_directories_are_made_and_no_temporary_name_is_left(self) -> None:
        self.store.write(lease())
        self.assertEqual(os.listdir(os.path.dirname(self.path())), [DEVICE + ".json"])

    def test_a_device_has_one_lease_and_a_second_is_refused_whether_the_first_is_live_or_not(self) -> None:
        self.store.write(lease(deadline=NOW + 60))
        for deadline in (NOW + 60, NOW - 1):
            with self.subTest(deadline=deadline):
                with self.assertRaisesRegex(StateError, "already"):
                    self.store.write(lease(deadline=deadline))
        self.assertEqual(self.record()["deadline"], NOW + 60)

    def test_a_record_that_cannot_be_read_keeps_its_device_from_a_second_lease(self) -> None:
        self.put("not json")
        with self.assertRaisesRegex(StateError, "already"):
            self.store.write(lease())

    def test_a_record_that_cannot_be_written_is_a_state_error_naming_the_file(self) -> None:
        os.makedirs(self.state)
        with open(os.path.join(self.state, protocol.LEASES_DIRECTORY), "w", encoding="utf-8"):
            pass  # a file where the directory of the records should be
        with self.assertRaisesRegex(StateError, protocol.LEASES_DIRECTORY):
            self.store.write(lease())

    def test_a_device_that_is_no_file_name_is_refused_and_nothing_is_written(self) -> None:
        for device in ("", ".hidden", "a/b", "../x", "a\0b", "x" * 300):
            with self.subTest(device=device), self.assertRaises(StateError):
                self.store.write(lease(device=device))
        self.assertFalse(os.path.exists(os.path.join(self.state, protocol.LEASES_DIRECTORY)))

    def test_the_lease_lock_is_not_held_once_the_call_has_ended_even_when_it_failed(self) -> None:
        self.store.write(lease())
        with self.assertRaises(StateError):
            self.store.write(lease())
        self.assertFalse(WatchedClock(self.store.lock_path).is_held())


class RenewTest(StoreCase):
    def test_a_renew_moves_the_deadline_to_now_plus_the_cap_and_returns_the_lease(self) -> None:
        self.store.write(lease())
        self.clock.advance(3500)
        renewed = self.store.renew(DEVICE, CAP)
        self.assertEqual(renewed, lease(deadline=NOW + 3500 + CAP))
        self.assertEqual(self.record()["deadline"], NOW + 3500 + CAP)

    def test_a_renew_changes_nothing_but_the_deadline(self) -> None:
        self.store.write(lease())
        before = self.record()
        self.clock.advance(10)
        self.store.renew(DEVICE, 120)
        after = self.record()
        self.assertEqual({k: v for k, v in after.items() if k != "deadline"}, {k: v for k, v in before.items() if k != "deadline"})
        self.assertEqual(after["deadline"], NOW + 10 + 120)

    def test_a_renew_the_second_before_the_deadline_keeps_the_lease(self) -> None:
        self.store.write(lease(deadline=NOW + 100))
        self.clock.advance(99)
        self.assertIsNotNone(self.store.renew(DEVICE, CAP))

    def test_a_renew_at_the_deadline_is_a_reclaim_and_writes_nothing(self) -> None:
        self.store.write(lease(deadline=NOW + 100))
        before = self.record()
        self.clock.advance(100)
        self.assertIsNone(self.store.renew(DEVICE, CAP))
        self.assertEqual(self.record(), before)

    def test_a_renew_of_a_device_with_no_lease_is_a_reclaim(self) -> None:
        self.assertIsNone(self.store.renew(DEVICE, CAP))
        self.assertFalse(os.path.exists(self.path()))

    def test_a_renew_of_a_record_that_cannot_be_read_is_a_state_error_and_leaves_it(self) -> None:
        self.put("not json")
        with self.assertRaisesRegex(StateError, "is not JSON"):
            self.store.renew(DEVICE, CAP)
        with open(self.path(), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "not json")

    def test_the_time_is_read_with_the_lock_held(self) -> None:
        clock = WatchedClock(os.path.join(self.state, protocol.LEASE_LOCK_FILE))
        store = LeaseStore(self.state, clock)
        store.write(lease())
        clock.held_when_read.clear()
        store.renew(DEVICE, CAP)
        self.assertEqual(clock.held_when_read, [True])

    def test_a_renew_that_cannot_take_the_lock_is_a_state_error_that_names_it_and_changes_nothing(self) -> None:
        self.store.write(lease())
        before = self.record()
        self.hold_the_lock()
        with self.assertRaisesRegex(StateError, protocol.LEASE_LOCK_FILE):
            self.store.renew(DEVICE, CAP)
        self.assertEqual(self.record(), before)
        self.assertGreater(len(self.clock.sleeps), 0)  # it waited, by the clock, before it gave up


class MarkDueTest(StoreCase):
    def test_mark_due_sets_the_deadline_to_now_and_adds_no_other_state(self) -> None:
        self.store.write(lease())
        before = self.record()
        self.clock.advance(5)
        due = self.store.mark_due(DEVICE)
        self.assertEqual(due, lease(deadline=NOW + 5))
        after = self.record()
        self.assertEqual(list(after), list(before))
        self.assertEqual({k: v for k, v in after.items() if k != "deadline"}, {k: v for k, v in before.items() if k != "deadline"})
        self.assertEqual(after["deadline"], NOW + 5)

    def test_a_lease_marked_due_is_not_live_at_once_and_cannot_be_renewed(self) -> None:
        self.store.write(lease())
        due = self.store.mark_due(DEVICE)
        assert due is not None
        self.assertFalse(due.is_live(self.clock.now()))
        self.assertIsNone(self.store.renew(DEVICE, CAP))
        self.assertIsNone(self.store.mark_due(DEVICE))

    def test_mark_due_of_a_lease_past_its_deadline_or_of_none_is_a_reclaim_and_writes_nothing(self) -> None:
        self.assertIsNone(self.store.mark_due(DEVICE))
        self.store.write(lease(deadline=NOW + 10))
        self.clock.advance(10)
        before = self.record()
        self.assertIsNone(self.store.mark_due(DEVICE))
        self.assertEqual(self.record(), before)

    def test_the_time_is_read_with_the_lock_held(self) -> None:
        clock = WatchedClock(os.path.join(self.state, protocol.LEASE_LOCK_FILE))
        store = LeaseStore(self.state, clock)
        store.write(lease())
        clock.held_when_read.clear()
        store.mark_due(DEVICE)
        self.assertEqual(clock.held_when_read, [True])


class ClearTest(StoreCase):
    def test_a_lease_as_it_was_read_is_cleared(self) -> None:
        kept = lease(deadline=NOW - 1)
        self.store.write(kept)
        self.assertTrue(self.store.clear(kept))
        self.assertFalse(os.path.exists(self.path()))

    def test_a_lease_that_is_already_gone_counts_as_cleared(self) -> None:
        self.assertTrue(self.store.clear(lease()))

    def test_a_lease_that_has_changed_since_it_was_read_is_left_and_not_cleared(self) -> None:
        self.store.write(lease(deadline=NOW + 100))
        read = lease(deadline=NOW + 100)
        self.clock.advance(10)
        self.store.renew(DEVICE, CAP)
        self.assertFalse(self.store.clear(read))
        self.assertEqual(self.record()["deadline"], NOW + 10 + CAP)

    def test_a_record_that_cannot_be_read_is_never_cleared(self) -> None:
        self.put("not json")
        self.assertFalse(self.store.clear(lease()))
        self.assertTrue(os.path.exists(self.path()))

    def test_a_record_that_cannot_be_removed_is_a_state_error(self) -> None:
        kept = lease()
        self.store.write(kept)
        os.chmod(os.path.dirname(self.path()), 0o500)
        self.addCleanup(os.chmod, os.path.dirname(self.path()), 0o700)
        with self.assertRaisesRegex(StateError, "cannot remove"):
            self.store.clear(kept)


class UnchangedTest(StoreCase):
    def test_a_lease_is_unchanged_while_its_record_is_the_one_read(self) -> None:
        self.store.write(lease())
        self.assertTrue(self.store.unchanged(lease()))

    def test_a_renewed_lease_is_changed(self) -> None:
        self.store.write(lease())
        self.clock.advance(1)
        self.store.renew(DEVICE, CAP)
        self.assertFalse(self.store.unchanged(lease()))

    def test_a_lease_that_is_gone_or_unreadable_is_changed(self) -> None:
        self.assertFalse(self.store.unchanged(lease()))
        self.put("[]")
        self.assertFalse(self.store.unchanged(lease()))

    def test_the_record_is_read_under_the_lock_so_a_lock_that_is_held_stops_the_check(self) -> None:
        self.store.write(lease())
        self.hold_the_lock()
        with self.assertRaisesRegex(StateError, protocol.LEASE_LOCK_FILE):
            self.store.unchanged(lease())


class ReadTest(StoreCase):
    def test_no_leases_directory_is_no_leases(self) -> None:
        self.assertEqual(self.store.read(), LeaseReading((), ()))

    def test_every_lease_is_read_in_the_order_of_its_device(self) -> None:
        other = devices.device_name("0a1b2c3d4e5f")
        self.store.write(lease())
        self.store.write(lease(device=other, ticket="0a1b2c3d4e5f", deadline=NOW + 5))
        self.assertEqual(
            self.store.read(),
            LeaseReading((lease(device=other, ticket="0a1b2c3d4e5f", deadline=NOW + 5), lease()), ()),
        )

    def test_the_order_is_that_of_the_names_of_the_devices_and_not_of_their_files(self) -> None:
        # In the names of the files a `-` comes before the `.json` that ends the shorter name, so the
        # device whose name the other's begins with would come last.
        longer = lease(device=DEVICE + "-2", deadline=NOW + 5)
        self.store.write(longer)
        self.store.write(lease())
        self.put("not json", "claude-sim-aaaaaaaaaaa1-2")
        self.put("not json", "claude-sim-aaaaaaaaaaa1")
        got = self.store.read()
        self.assertEqual(got.held, (lease(), longer))
        self.assertEqual(
            got.unreadable,
            (UnreadableLease("claude-sim-aaaaaaaaaaa1", "is not JSON"), UnreadableLease("claude-sim-aaaaaaaaaaa1-2", "is not JSON")),
        )

    def test_a_read_takes_no_lock(self) -> None:
        self.store.write(lease())
        self.hold_the_lock()
        self.assertEqual(self.store.read().held, (lease(),))

    def test_a_record_that_cannot_be_read_as_a_lease_is_listed_with_its_reason(self) -> None:
        good = lease()
        self.store.write(good)
        base = self.record()
        bad = {
            "claude-sim-aaaaaaaaaaa1": ("not json", "is not JSON"),
            "claude-sim-aaaaaaaaaaa2": (json.dumps([base]), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa3": (json.dumps({**base, "device": "claude-sim-other"}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa4": (json.dumps({**base, "extra": 1}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa5": (json.dumps({**base, "deadline": "soon"}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa6": (json.dumps({**base, "deadline": True}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa7": (json.dumps({**base, "command": "xcrun"}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa8": (json.dumps({**base, "disposition": "shutdown"}), "is not a lease record"),
            "claude-sim-aaaaaaaaaaa9": (json.dumps({k: v for k, v in base.items() if k != "cwd"}), "is not a lease record"),
        }
        for device, (text, _) in bad.items():
            self.put(text, device)
        got = self.store.read()
        self.assertEqual(got.held, (good,))
        self.assertEqual(got.unreadable, tuple(UnreadableLease(name, reason) for name, (_, reason) in sorted(bad.items())))

    def test_a_record_whose_name_is_no_device_is_unreadable_and_a_stray_name_is_passed_over(self) -> None:
        directory = os.path.dirname(self.path())
        os.makedirs(directory)
        for name in (".claude-sim-x.json.123.tmp", "notes.txt", ".hidden.json"):
            with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
                handle.write("x")
        with open(os.path.join(directory, "has space.json"), "w", encoding="utf-8") as handle:
            handle.write("{}")
        self.assertEqual(self.store.read(), LeaseReading((), (UnreadableLease("has space", "is not a lease record"),)))

    def test_a_valid_record_whose_name_does_not_begin_with_a_letter_or_digit_or_is_too_long_is_unreadable(self) -> None:
        names = ("-lead", "_lead", "x" * 129)
        directory = os.path.dirname(self.path())
        os.makedirs(directory)
        for name in names:
            with open(os.path.join(directory, name + protocol.LEASE_SUFFIX), "w", encoding="utf-8") as handle:
                handle.write(record_text(lease(device=name)))
        unreadable = tuple(UnreadableLease(name, "is not a lease record") for name in sorted(names))
        self.assertEqual(self.store.read(), LeaseReading((), unreadable))

    def test_a_leases_directory_that_cannot_be_listed_is_a_state_error(self) -> None:
        os.makedirs(self.state)
        with open(os.path.join(self.state, protocol.LEASES_DIRECTORY), "w", encoding="utf-8"):
            pass
        with self.assertRaisesRegex(StateError, protocol.LEASES_DIRECTORY):
            self.store.read()

    def test_a_record_that_is_gone_since_the_directory_was_listed_is_passed_over(self) -> None:
        self.store.write(lease())
        real = os.listdir

        def listed(path: str) -> List[str]:
            names = real(path)
            if path == os.path.dirname(self.path()):
                os.unlink(self.path())
            return names

        with mock.patch("broker.leases.os.listdir", listed):
            self.assertEqual(self.store.read(), LeaseReading((), ()))


class HasTest(StoreCase):
    def test_a_device_has_a_lease_while_a_record_is_there_even_one_that_cannot_be_read(self) -> None:
        self.assertFalse(self.store.has(DEVICE))
        self.put("not json")
        self.assertTrue(self.store.has(DEVICE))
        os.unlink(self.path())
        self.store.write(lease())
        self.assertTrue(self.store.has(DEVICE))
        self.assertTrue(self.store.clear(lease()))
        self.assertFalse(self.store.has(DEVICE))


class ReachTest(StoreCase):
    """A name that is no key names no lease, though a valid, live record of a device of that name is kept where
    the name reaches. `../outside` reaches `state/outside.json`, which is no file of the leases directory, and
    so does `valid/../../beyond`, which begins with a key and goes back out through a directory that is there:
    a key that a name need only begin with lets it through. An absolute name reaches the file it spells; `.hidden`
    and `has space` are kept in the directory, where a read passes over the one and lists the other as no lease.
    No call finds, renews, marks due or removes the record, so none changes a file that is not a lease of the
    store."""

    def planted(self) -> Dict[str, str]:
        """Each such name, and the path of the file a record of the device of that name is put in."""
        directory = os.path.join(self.state, protocol.LEASES_DIRECTORY)
        return {
            "../outside": os.path.join(self.state, "outside.json"),
            "valid/../../beyond": os.path.join(self.state, "beyond.json"),
            os.path.join(self.dir, "elsewhere"): os.path.join(self.dir, "elsewhere.json"),
            ".hidden": os.path.join(directory, ".hidden.json"),
            "has space": os.path.join(directory, "has space.json"),
        }

    def plant(self) -> Dict[str, bytes]:
        """Puts the record of each name in its file, live and as the store would write it, and returns
        the bytes of each file by its path."""
        os.makedirs(os.path.join(self.state, protocol.LEASES_DIRECTORY, "valid"))  # the way `valid/..` goes through
        files: Dict[str, bytes] = {}
        for device, path in self.planted().items():
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(record_text(lease(device=device)))
            files[path] = self.bytes_of(path)
        return files

    @staticmethod
    def bytes_of(path: str) -> bytes:
        with open(path, "rb") as handle:
            return handle.read()

    def files(self, planted: Dict[str, bytes]) -> Dict[str, bytes]:
        return {path: self.bytes_of(path) for path in planted}

    def test_a_renew_and_a_mark_due_of_such_a_name_find_no_lease_and_write_nothing(self) -> None:
        planted = self.plant()
        for device in self.planted():
            with self.subTest(device=device):
                self.assertIsNone(self.store.renew(device, CAP))
                self.assertIsNone(self.store.mark_due(device))
        self.assertEqual(self.files(planted), planted)

    def test_such_a_name_has_no_lease_and_a_clear_of_it_removes_nothing(self) -> None:
        planted = self.plant()
        for device in self.planted():
            with self.subTest(device=device):
                self.assertFalse(self.store.has(device))
                self.assertFalse(self.store.unchanged(lease(device=device)))
                self.assertTrue(self.store.clear(lease(device=device)), "a name that is no key has no record to be there")
        self.assertEqual(self.files(planted), planted)

    def test_the_text_that_is_planted_is_a_valid_lease_where_a_key_names_it(self) -> None:
        """The control of the cases above: the same text, in the file of a name that is a key, is a lease
        the store reads and renews, so that what those cases leave alone is a lease and nothing less."""
        self.put(record_text(lease()))
        self.assertEqual(self.store.read(), LeaseReading((lease(),), ()))
        self.assertEqual(self.store.renew(DEVICE, CAP), lease())


class AttachRecordTest(StoreCase):
    """The lease of an attach and the release record it becomes, which a lease of a drive is neither of."""

    def test_an_attach_lease_and_a_release_record_are_read_as_leases(self) -> None:
        for kept in (attach(), release()):
            with self.subTest(session=kept.session):
                self.put(record_text(kept), UDID)
                self.assertEqual(self.store.read(), LeaseReading((kept,), ()))

    def test_a_record_with_a_disposition_the_protocol_does_not_list_is_no_lease(self) -> None:
        self.put(record_text(attach()).replace(protocol.DISPOSITION_SHUTDOWN, "erase"), UDID)
        reading = self.store.read()
        self.assertEqual((reading.held, [record.name for record in reading.unreadable]), ((), [UDID]))

    def test_the_fields_of_a_record_are_those_of_its_disposition(self) -> None:
        self.assertEqual(protocol.LEASE_KEYS_SHUTDOWN, (*protocol.LEASE_KEYS, protocol.LEASE_BOOTED_AT))
        self.store.write(lease())
        self.store.write(attach())
        self.assertEqual(list(self.record(DEVICE)), list(protocol.LEASE_KEYS))  # as version 2 wrote it
        self.assertEqual(list(self.record(UDID)), list(protocol.LEASE_KEYS_SHUTDOWN))
        self.assertEqual(self.record(UDID)[protocol.LEASE_BOOTED_AT], "")  # nothing is kept until the lease is released

    def test_a_record_that_has_a_field_its_disposition_has_not_or_lacks_one_it_has_is_no_lease(self) -> None:
        delete = json.loads(record_text(lease()))
        shutdown = json.loads(record_text(release()))
        too_many = {**delete, protocol.LEASE_BOOTED_AT: BOOTED_AT}
        too_few = {key: value for key, value in shutdown.items() if key != protocol.LEASE_BOOTED_AT}
        for what, data, device in (("a delete with a boot time", too_many, DEVICE), ("a shutdown with none", too_few, UDID)):
            with self.subTest(what):
                self.put(json.dumps(data), device)
                reading = self.store.read()
                self.assertEqual((reading.held, [record.name for record in reading.unreadable]), ((), [device]))
                os.unlink(self.path(device))

    def test_a_record_whose_boot_time_is_no_string_is_no_lease(self) -> None:
        for bad in (None, 7, ["2026-12-01T10:00:00Z"], {"at": BOOTED_AT}):
            with self.subTest(bad=bad):
                self.put(json.dumps({**json.loads(record_text(release())), protocol.LEASE_BOOTED_AT: bad}), UDID)
                reading = self.store.read()
                self.assertEqual((reading.held, [record.name for record in reading.unreadable]), ((), [UDID]))

    def test_a_lease_of_a_delete_that_has_a_boot_time_is_refused_and_nothing_is_written(self) -> None:
        with self.assertRaises(ValueError):
            self.store.write(dataclasses.replace(lease(), booted_at=BOOTED_AT))
        self.assertFalse(os.path.exists(self.path(DEVICE)))

    def test_a_release_record_is_a_lease_of_a_shutdown_that_no_session_holds(self) -> None:
        self.assertTrue(release().is_release)
        self.assertFalse(attach().is_release)
        self.assertFalse(lease().is_release)
        self.assertFalse(dataclasses.replace(lease(), session="").is_release)  # a drive's lease is deleted, not released

    def test_a_release_record_is_live_until_its_deadline_like_any_lease(self) -> None:
        kept = release(deadline=NOW + 100)
        self.assertEqual((kept.is_live(NOW + 99), kept.is_live(NOW + 100)), (True, False))


class TakeOverTest(StoreCase):
    def test_a_device_with_no_record_is_given_the_attach_lease_whole(self) -> None:
        self.assertIsNone(self.store.take_over(attach()))
        self.assertEqual(self.record(UDID), json.loads(record_text(attach())))
        self.assertEqual(self.store.read(), LeaseReading((attach(),), ()))
        self.assertEqual(os.listdir(os.path.dirname(self.path(UDID))), [UDID + protocol.LEASE_SUFFIX])

    def test_a_release_record_before_its_deadline_is_taken_over_whole(self) -> None:
        self.put(record_text(release(deadline=NOW + 100)), UDID)
        self.clock.advance(99)
        self.assertIsNone(self.store.take_over(attach(deadline=NOW + 99 + CAP)))
        self.assertEqual(self.store.read(), LeaseReading((attach(deadline=NOW + 99 + CAP),), ()))

    def test_the_boot_time_of_a_release_record_that_is_taken_over_goes_with_it_and_the_new_lease_has_none(self) -> None:
        self.put(record_text(release(deadline=NOW + 100)), UDID)
        self.assertIsNone(self.store.take_over(attach()))
        self.assertEqual(self.record(UDID)[protocol.LEASE_BOOTED_AT], "")

    def test_a_release_record_at_its_deadline_is_not_taken_over_and_is_left_as_it_is(self) -> None:
        # The sweep shuts a device down once its release record is not live, and only the sweep acts on a record that
        # is not live: a take-over at the deadline would be one that meets that shutdown, so it is refused, and the
        # attach waits for the sweep instead.
        self.put(record_text(release(deadline=NOW + 100)), UDID)
        before = self.text(UDID)
        self.clock.advance(100)
        self.assertEqual(self.store.take_over(attach()), release(deadline=NOW + 100))
        self.assertEqual(self.text(UDID), before)

    def test_a_release_record_past_its_deadline_is_not_taken_over_either(self) -> None:
        self.put(record_text(release(deadline=NOW + 100)), UDID)
        before = self.text(UDID)
        self.clock.advance(5000)
        self.assertEqual(self.store.take_over(attach()), release(deadline=NOW + 100))
        self.assertEqual(self.text(UDID), before)

    def test_a_lease_that_a_session_holds_stays_whether_it_is_live_or_not_and_is_what_stands_in_the_way(self) -> None:
        holder = attach(session="holder", deadline=NOW + 50)
        self.put(record_text(holder), UDID)
        before = self.text(UDID)
        for seconds in (0, 50, 500):  # live, at its deadline, past it: due, and awaiting the sweep that releases it
            with self.subTest(seconds=seconds):
                self.clock.advance(seconds)
                self.assertEqual(self.store.take_over(attach()), holder)
                self.assertEqual(self.text(UDID), before)

    def test_a_record_that_cannot_be_read_is_a_state_error_that_leaves_it(self) -> None:
        self.put("not json", UDID)
        with self.assertRaisesRegex(StateError, "is not JSON"):
            self.store.take_over(attach())
        self.assertEqual(self.text(UDID), "not json")

    def test_only_the_lease_of_an_attach_is_taken_over_in(self) -> None:
        for what, refused in (
            ("a drive's lease", lease()),
            ("a lease of no session", dataclasses.replace(attach(), session="")),
            ("a release record", release()),
        ):
            with self.subTest(what), self.assertRaises(ValueError):
                self.store.take_over(refused)
        self.assertFalse(os.path.exists(os.path.dirname(self.path(UDID))))

    def test_a_device_that_is_no_file_name_is_refused_and_nothing_is_written(self) -> None:
        with self.assertRaises(StateError):
            self.store.take_over(attach(device="../outside"))
        self.assertFalse(os.path.exists(os.path.join(self.state, "outside" + protocol.LEASE_SUFFIX)))

    def test_the_time_is_read_with_the_lock_held(self) -> None:
        clock = WatchedClock(os.path.join(self.state, protocol.LEASE_LOCK_FILE))
        LeaseStore(self.state, clock).take_over(attach())
        self.assertEqual(clock.held_when_read, [True])

    def test_a_take_over_that_cannot_take_the_lock_is_a_state_error_that_names_it_and_changes_nothing(self) -> None:
        self.put(record_text(release(deadline=NOW + 100)), UDID)
        before = self.text(UDID)
        self.hold_the_lock()
        with self.assertRaisesRegex(StateError, protocol.LEASE_LOCK_FILE):
            self.store.take_over(attach())
        self.assertEqual(self.text(UDID), before)


class ReleaseTest(StoreCase):
    def test_an_attach_lease_that_is_not_live_becomes_a_release_record_that_holds_nothing_of_its_session(self) -> None:
        self.store.write(attach(deadline=NOW + 100))
        self.clock.advance(100)
        released = self.store.release(attach(deadline=NOW + 100), BOOTED_AT)
        self.assertEqual(released, release(deadline=NOW + 100 + protocol.RELEASE_SECONDS))
        self.assertEqual(self.store.read(), LeaseReading((release(deadline=NOW + 100 + protocol.RELEASE_SECONDS),), ()))
        self.assertEqual(list(self.record(UDID)), list(protocol.LEASE_KEYS_SHUTDOWN))

    def test_the_release_record_keeps_the_boot_time_it_is_given_as_the_listing_gave_it(self) -> None:
        for number, booted_at in enumerate((BOOTED_AT, BOOTED_AGAIN_AT, "not a time at all", "")):
            device = f"{number:08d}-2222-3333-4444-555555555555"
            with self.subTest(booted_at=booted_at):
                self.store.write(attach(device, deadline=NOW))
                released = self.store.release(attach(device, deadline=NOW), booted_at)
                assert released is not None
                self.assertEqual(released.booted_at, booted_at)
                self.assertEqual(self.record(device)[protocol.LEASE_BOOTED_AT], booted_at)
                self.assertIn(release(device, released.deadline, booted_at), self.store.read().held)

    def test_the_release_runs_from_the_time_of_the_release_and_not_from_the_deadline_it_had(self) -> None:
        self.store.write(attach(deadline=NOW + 100))
        self.clock.advance(7000)  # a reclaim that a sweep made long after the deadline
        released = self.store.release(attach(deadline=NOW + 100), BOOTED_AT)
        assert released is not None
        self.assertEqual(released.deadline, NOW + 7000 + protocol.RELEASE_SECONDS)

    def test_a_lease_that_an_end_made_due_is_released(self) -> None:
        self.store.write(attach())
        self.clock.advance(5)
        due = self.store.mark_due(UDID)
        assert due is not None
        self.assertEqual(self.store.release(due, BOOTED_AT), release(deadline=NOW + 5 + protocol.RELEASE_SECONDS))

    def test_a_lease_that_is_live_is_not_released_and_stays(self) -> None:
        self.store.write(attach(deadline=NOW + 100))
        before = self.text(UDID)
        self.clock.advance(99)
        self.assertIsNone(self.store.release(attach(deadline=NOW + 100), BOOTED_AT))
        self.assertEqual(self.text(UDID), before)

    def test_a_lease_that_changed_since_it_was_read_is_not_released(self) -> None:
        self.put(record_text(attach(session="another", deadline=NOW + 100)), UDID)  # a record that is not the one read
        self.clock.advance(200)
        before = self.text(UDID)
        self.assertIsNone(self.store.release(attach(deadline=NOW + 100), BOOTED_AT))
        self.assertEqual(self.text(UDID), before)

    def test_a_record_that_is_gone_or_cannot_be_read_is_not_released(self) -> None:
        self.assertIsNone(self.store.release(attach(deadline=NOW), BOOTED_AT))
        self.put("not json", UDID)
        self.assertIsNone(self.store.release(attach(deadline=NOW), BOOTED_AT))
        self.assertEqual(self.text(UDID), "not json")

    def test_only_the_lease_of_an_attach_is_released(self) -> None:
        for what, refused in (
            ("a drive's lease", lease(deadline=NOW)),
            ("a record that is released already", release(deadline=NOW)),
        ):
            with self.subTest(what), self.assertRaises(ValueError):
                self.store.release(refused, BOOTED_AT)

    def test_the_time_is_read_with_the_lock_held(self) -> None:
        clock = WatchedClock(os.path.join(self.state, protocol.LEASE_LOCK_FILE))
        store = LeaseStore(self.state, clock)
        store.write(attach(deadline=NOW))
        clock.held_when_read.clear()
        store.release(attach(deadline=NOW), BOOTED_AT)
        self.assertEqual(clock.held_when_read, [True])

    def test_a_release_that_cannot_take_the_lock_is_a_state_error_that_names_it_and_changes_nothing(self) -> None:
        self.store.write(attach(deadline=NOW))
        before = self.text(UDID)
        self.hold_the_lock()
        with self.assertRaisesRegex(StateError, protocol.LEASE_LOCK_FILE):
            self.store.release(attach(deadline=NOW), BOOTED_AT)
        self.assertEqual(self.text(UDID), before)


class ReleaseRecordIsNoLeaseToChangeTest(StoreCase):
    """A release record is held by no session, so no session renews it, ends it or revives it."""

    def test_a_renew_finds_no_live_lease_in_a_release_record_and_writes_nothing(self) -> None:
        self.put(record_text(release()), UDID)
        before = self.text(UDID)
        self.assertIsNone(self.store.renew(UDID, CAP))
        self.assertEqual(self.text(UDID), before)

    def test_a_mark_due_finds_no_live_lease_in_a_release_record_and_writes_nothing(self) -> None:
        self.put(record_text(release()), UDID)
        before = self.text(UDID)
        self.assertIsNone(self.store.mark_due(UDID))
        self.assertEqual(self.text(UDID), before)


class HoldsTest(StoreCase):
    def test_a_device_is_held_by_every_record_but_a_release_record_and_none(self) -> None:
        self.assertFalse(self.store.holds(UDID))
        self.put("not json", UDID)  # a record that cannot be read may be a lease that a session holds
        self.assertTrue(self.store.holds(UDID))
        self.put(record_text(attach()), UDID)
        self.assertTrue(self.store.holds(UDID))
        self.put(record_text(attach(deadline=NOW - 5)), UDID)  # one whose end is due and not carried out
        self.assertTrue(self.store.holds(UDID))
        self.put(record_text(release()), UDID)
        self.assertFalse(self.store.holds(UDID))
        self.assertTrue(self.store.has(UDID))  # the record is there all the same

    def test_a_device_that_is_no_file_name_is_held_by_nothing(self) -> None:
        self.assertFalse(self.store.holds("../outside"))


class LockTest(StoreCase):
    def test_the_lock_is_a_file_of_the_state_directory(self) -> None:
        self.assertEqual(self.store.lock_path, os.path.join(self.state, protocol.LEASE_LOCK_FILE))

    def test_every_transition_takes_the_lock_and_none_leaves_it_held(self) -> None:
        watch = WatchedClock(os.path.join(self.state, protocol.LEASE_LOCK_FILE))
        store = LeaseStore(self.state, watch)
        store.write(lease())
        store.renew(DEVICE, CAP)
        store.mark_due(DEVICE)
        store.unchanged(lease())
        store.clear(lease())
        store.take_over(attach(deadline=NOW))
        store.release(attach(deadline=NOW), BOOTED_AT)
        self.assertFalse(watch.is_held())


if __name__ == "__main__":
    unittest.main()
