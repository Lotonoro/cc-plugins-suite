"""Tests for the ticket store: the record a run waits as, held by a flock.

The store is real, in a scratch directory. A ticket's maker is this test process, which holds the
descriptor `create` returns, or another process that holds the flock on a record the test wrote.
Every read of the store is made as the leaf makes it, under the family's gate, and nothing here
needs one: the properties that matter hold of the files alone.
"""

from __future__ import annotations

import dataclasses
import errno
import fcntl
import json
import os
import unittest
from typing import Callable, Dict, Iterator, List, Optional, Tuple
from unittest import mock

from broker import protocol
from broker.errors import StateError
from broker.tests.support import hold_in_another_process, scratch_dir, stop_process
from broker.tickets import Applicant, Seen, Ticket, TicketRecord, TicketStore, Unreadable

APPLICANT = Applicant(
    pid=4242,
    cwd="/tmp/work",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/tmp/repo/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)
NOW = 1_764_079_200


def ids(*names: str) -> Callable[[], str]:
    """An identifier factory that gives `names` in turn, then the last one for ever."""
    pending: Iterator[str] = iter(names)
    last: List[str] = []

    def new() -> str:
        for name in pending:
            last[:] = [name]
            return name
        return last[0]

    return new


def can_lock_exclusively(path: str) -> bool:
    """Whether the flock on `path` is free, tried without blocking and not kept."""
    fd = os.open(path, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    finally:
        os.close(fd)
    return True


class StoreCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.state = os.path.join(self.dir, "state")
        self.store = TicketStore(self.state)

    def made(self, applicant: Applicant = APPLICANT, now: int = NOW, store: Optional[TicketStore] = None) -> Ticket:
        ticket = (store or self.store).create(applicant, now)
        self.addCleanup(self.close_quietly, ticket.fd)
        return ticket

    def close_quietly(self, fd: int) -> None:
        try:
            os.close(fd)
        except OSError:
            pass  # the test closed it already

    def text_of(self, path: str) -> str:
        with open(path, encoding="utf-8") as handle:
            return handle.read()

    def path_of(self, name: str) -> str:
        return os.path.join(self.state, protocol.TICKETS_DIRECTORY, name + protocol.TICKET_SUFFIX)

    def write_record(self, name: str, text: str) -> str:
        path = self.path_of(name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def valid(self, name: str, **changes: object) -> str:
        """The text of a well-formed record of the ticket `name`, with `changes` made to its fields."""
        fields: Dict[str, object] = {
            protocol.TICKET_ID: name,
            protocol.TICKET_CLASS: "batch",
            protocol.TICKET_KIND: "test",
            protocol.TICKET_SESSION: "s",
            protocol.TICKET_PROJECT: "p",
            protocol.TICKET_CWD: "/tmp",
            protocol.TICKET_COMMAND: ["true"],
            protocol.TICKET_DEVICE: None,
            protocol.TICKET_NEEDS_SLOT: True,
            protocol.TICKET_ARRIVED: NOW,
            protocol.TICKET_POLLED: NOW,
            protocol.TICKET_SLOT: None,
            protocol.TICKET_GRANTED: None,
        }
        fields.update(changes)
        return json.dumps(fields)

    def seen(self) -> List[Seen]:
        return self.store.scan()


class CreateTest(StoreCase):
    def test_the_record_is_made_in_the_tickets_directory_named_by_its_identifier(self) -> None:
        ticket = self.made()
        self.assertEqual(ticket.path, os.path.join(self.state, "tickets", ticket.record.id + ".json"))
        self.assertEqual(os.listdir(os.path.join(self.state, "tickets")), [ticket.record.id + ".json"])

    def test_the_identifier_is_twelve_lowercase_hexadecimal_digits(self) -> None:
        for _ in range(20):
            self.assertRegex(self.made().record.id, r"^[0-9a-f]{12}$")

    def test_tickets_have_identifiers_of_their_own(self) -> None:
        found = {self.made().record.id for _ in range(50)}
        self.assertEqual(len(found), 50)

    def test_the_record_holds_the_applicants_fields_the_arrival_and_no_grant(self) -> None:
        ticket = self.made(dataclasses.replace(APPLICANT, klass="interactive", kind="drive-start", device="udid-1"))
        self.assertEqual(
            ticket.record,
            TicketRecord(
                id=ticket.record.id,
                klass="interactive",
                kind="drive-start",
                session="session-1",
                project="/tmp/repo/.git",
                cwd="/tmp/work",
                command=("xcodebuild", "test"),
                device="udid-1",
                needs_slot=True,
                arrived=NOW,
                polled=NOW,
                slot=None,
                granted=None,
            ),
        )

    def test_a_new_ticket_counts_as_polled_when_it_arrives(self) -> None:
        ticket = self.made(now=NOW + 7)
        self.assertEqual((ticket.record.arrived, ticket.record.polled), (NOW + 7, NOW + 7))
        (found,) = self.seen()
        self.assertEqual(found.record.polled, NOW + 7)  # type: ignore[union-attr]

    def test_a_ticket_made_with_an_arrival_of_its_place_has_it_and_counts_as_polled_when_it_is_made(self) -> None:
        ticket = self.store.create(APPLICANT, NOW + 195, arrived=NOW)
        self.addCleanup(self.close_quietly, ticket.fd)
        self.assertEqual((ticket.record.arrived, ticket.record.polled), (NOW, NOW + 195))
        (found,) = self.seen()
        assert isinstance(found.record, TicketRecord)
        self.assertEqual((found.record.arrived, found.record.polled), (NOW, NOW + 195))
        self.assertEqual(found.record, ticket.record)

    def test_a_ticket_made_with_an_arrival_has_the_published_keys_and_nothing_else_of_it_changes(self) -> None:
        plain = self.made(now=NOW + 195)
        placed = self.store.create(APPLICANT, NOW + 195, arrived=NOW)
        self.addCleanup(self.close_quietly, placed.fd)
        with open(placed.path, encoding="utf-8") as handle:
            data = json.load(handle)
        self.assertEqual(list(data), list(protocol.TICKET_KEYS))
        self.assertEqual(
            dataclasses.replace(placed.record, id=plain.record.id, arrived=plain.record.arrived), plain.record
        )

    def test_the_makers_handle_carries_the_applicant_it_was_made_for(self) -> None:
        ticket = self.made()
        self.assertEqual(ticket.applicant, APPLICANT)
        granted = self.store.record_grant(ticket, 0, NOW)
        self.assertEqual(granted.applicant, APPLICANT)

    def test_the_file_is_one_json_object_with_the_published_keys(self) -> None:
        ticket = self.made(dataclasses.replace(APPLICANT, needs_slot=False))
        with open(ticket.path, encoding="utf-8") as handle:
            data = json.load(handle)
        self.assertEqual(
            data,
            {
                "id": ticket.record.id,
                "class": "batch",
                "kind": "test",
                "session": "session-1",
                "project": "/tmp/repo/.git",
                "cwd": "/tmp/work",
                "command": ["xcodebuild", "test"],
                "device": None,
                "needs_slot": False,
                "arrived": NOW,
                "polled": NOW,
                "slot": None,
                "granted": None,
            },
        )
        self.assertEqual(set(data), set(protocol.TICKET_KEYS))
        self.assertEqual(list(data), list(protocol.TICKET_KEYS), "the keys are written in the published order")

    def test_the_flock_is_held_by_the_descriptor_it_returns_and_by_nothing_else(self) -> None:
        ticket = self.made()
        self.assertFalse(can_lock_exclusively(ticket.path))
        os.close(ticket.fd)
        self.assertTrue(can_lock_exclusively(ticket.path))

    def test_the_directory_is_made_when_it_is_missing(self) -> None:
        self.assertFalse(os.path.exists(self.state))
        self.made()
        self.assertTrue(os.path.isdir(os.path.join(self.state, "tickets")))

    def test_nothing_but_the_record_is_left_in_the_directory(self) -> None:
        self.made()
        self.made()
        names = os.listdir(os.path.join(self.state, "tickets"))
        self.assertEqual(len(names), 2)
        self.assertTrue(all(name.endswith(".json") and not name.startswith(".") for name in names), names)

    def test_a_taken_identifier_is_not_used_again_and_its_record_is_left_alone(self) -> None:
        store = TicketStore(self.state, new_id=ids("aaaaaaaaaaaa", "aaaaaaaaaaaa", "bbbbbbbbbbbb"))
        first = self.made(store=store)
        before = self.text_of(first.path)
        second = self.made(dataclasses.replace(APPLICANT, session="other"), store=store)
        self.assertEqual((first.record.id, second.record.id), ("aaaaaaaaaaaa", "bbbbbbbbbbbb"))
        self.assertEqual(self.text_of(first.path), before)

    def test_a_dead_tickets_record_still_holds_its_identifier(self) -> None:
        store = TicketStore(self.state, new_id=ids("aaaaaaaaaaaa", "aaaaaaaaaaaa", "bbbbbbbbbbbb"))
        first = self.made(store=store)
        os.close(first.fd)
        self.assertEqual(self.made(store=store).record.id, "bbbbbbbbbbbb")
        self.assertTrue(os.path.exists(first.path))

    def test_a_factory_that_only_gives_taken_identifiers_is_a_state_error_and_no_loop(self) -> None:
        store = TicketStore(self.state, new_id=ids("aaaaaaaaaaaa"))
        self.made(store=store)
        with self.assertRaises(StateError) as caught:
            store.create(APPLICANT, NOW)
        self.assertIn("identifier", str(caught.exception))

    def test_a_directory_that_cannot_be_made_is_a_state_error_naming_it(self) -> None:
        os.makedirs(self.state)
        with open(os.path.join(self.state, "tickets"), "w", encoding="utf-8") as handle:
            handle.write("in the way")
        with self.assertRaises(StateError) as caught:
            self.store.create(APPLICANT, NOW)
        self.assertIn(os.path.join(self.state, "tickets"), str(caught.exception))

    def test_a_record_that_cannot_be_put_in_place_leaves_no_file_and_no_open_descriptor(self) -> None:
        opened: List[int] = []
        real_open = os.open

        def spy(*args: object, **kwargs: object) -> int:
            fd = real_open(*args, **kwargs)  # type: ignore[arg-type]
            opened.append(fd)
            return fd

        with mock.patch("broker.tickets.os.open", spy), mock.patch(
            "broker.tickets.os.rename", side_effect=OSError(errno.EIO, "boom")
        ):
            with self.assertRaises(StateError):
                self.store.create(APPLICANT, NOW)
        self.assertEqual(os.listdir(os.path.join(self.state, "tickets")), [])
        self.assertEqual(len(opened), 1)
        with self.assertRaises(OSError):
            os.fstat(opened[0])


class CreationOrderTest(StoreCase):
    """No reader ever sees a ticket whose flock is not held, whichever moment it looks at."""

    def test_the_flock_is_held_and_the_name_is_not_yet_there_when_the_record_is_renamed_into_place(self) -> None:
        real = os.rename
        seen: List[Tuple[bool, bool]] = []

        def spy(source: str, target: str) -> None:
            seen.append((can_lock_exclusively(source), os.path.exists(target)))
            real(source, target)

        with mock.patch("broker.tickets.os.rename", spy):
            self.made()
        self.assertEqual(seen, [(False, False)])

    def test_a_reader_finds_no_ticket_before_the_rename_and_a_live_one_after_it(self) -> None:
        real = os.rename
        views: List[List[Seen]] = []

        def spy(source: str, target: str) -> None:
            views.append(self.store.scan())
            real(source, target)
            views.append(self.store.scan())

        with mock.patch("broker.tickets.os.rename", spy):
            ticket = self.made()
        before, after = views
        self.assertEqual(before, [])
        self.assertEqual([(s.id, s.alive) for s in after], [(ticket.record.id, True)])

    def test_the_record_is_complete_when_it_is_renamed_into_place(self) -> None:
        real = os.rename
        contents: List[str] = []

        def spy(source: str, target: str) -> None:
            with open(source, encoding="utf-8") as handle:
                contents.append(handle.read())
            real(source, target)

        with mock.patch("broker.tickets.os.rename", spy):
            ticket = self.made()
        (content,) = contents
        self.assertEqual(json.loads(content)[protocol.TICKET_ID], ticket.record.id)


class ScanTest(StoreCase):
    def test_no_directory_is_no_tickets(self) -> None:
        self.assertEqual(self.seen(), [])

    def test_an_empty_directory_is_no_tickets(self) -> None:
        os.makedirs(os.path.join(self.state, "tickets"))
        self.assertEqual(self.seen(), [])

    def test_the_tickets_come_by_identifier(self) -> None:
        store = TicketStore(self.state, new_id=ids("ccccccccccc1", "aaaaaaaaaaa1", "bbbbbbbbbbb1"))
        for _ in range(3):
            self.made(store=store)
        self.assertEqual([s.id for s in self.seen()], ["aaaaaaaaaaa1", "bbbbbbbbbbb1", "ccccccccccc1"])

    def test_a_ticket_is_alive_while_its_descriptor_is_open_and_dead_after(self) -> None:
        ticket = self.made()
        (alive,) = self.seen()
        self.assertEqual((alive.id, alive.alive, alive.record), (ticket.record.id, True, ticket.record))
        os.close(ticket.fd)
        (dead,) = self.seen()
        self.assertEqual((dead.id, dead.alive), (ticket.record.id, False))

    def test_a_dead_tickets_record_is_still_there_and_is_still_read(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        self.assertTrue(os.path.exists(ticket.path))
        (dead,) = self.seen()
        self.assertEqual(dead.record, ticket.record)

    def test_a_ticket_another_process_holds_is_alive_until_that_process_ends(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        child = hold_in_another_process(self, ticket.path)
        (held,) = self.seen()
        self.assertTrue(held.alive)
        stop_process(child)
        (gone,) = self.seen()
        self.assertFalse(gone.alive)

    def test_a_ticket_the_wrapper_inherited_stays_alive_when_its_maker_lets_go(self) -> None:
        ticket = self.made()
        inherited = os.dup(ticket.fd)  # the same open file, as a child's copy is
        self.addCleanup(self.close_quietly, inherited)
        os.close(ticket.fd)
        (held,) = self.seen()
        self.assertTrue(held.alive)
        os.close(inherited)
        (gone,) = self.seen()
        self.assertFalse(gone.alive)

    def test_a_scan_keeps_no_flock_of_its_own(self) -> None:
        ticket = self.made()
        dead = self.made()
        os.close(dead.fd)
        self.seen()
        self.assertFalse(can_lock_exclusively(ticket.path))
        self.assertTrue(can_lock_exclusively(dead.path))

    def test_a_ticket_another_reader_is_probing_is_not_taken_for_alive(self) -> None:
        dead = self.made()
        os.close(dead.fd)
        probing = os.open(dead.path, os.O_RDONLY)
        self.addCleanup(self.close_quietly, probing)
        fcntl.flock(probing, fcntl.LOCK_SH | fcntl.LOCK_NB)  # the other reader's probe, still in flight
        (found,) = self.seen()
        self.assertFalse(found.alive)

    def test_what_is_not_a_ticket_record_is_left_out(self) -> None:
        ticket = self.made()
        directory = os.path.dirname(ticket.path)
        for name in (".hidden.json", f".{ticket.record.id}.tmp", "notes.txt", "README"):
            with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
                handle.write("{}")
        self.assertEqual([s.id for s in self.seen()], [ticket.record.id])


class UnreadableTest(StoreCase):
    def test_what_is_not_json_is_unreadable_with_that_reason(self) -> None:
        for what, content in (("text", "not json"), ("empty", ""), ("bytes", None)):
            with self.subTest(what=what):
                path = self.path_of("aaaaaaaaaaaa")
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as handle:
                    handle.write(b"\xff\xfe\x00" if content is None else content.encode())
                (found,) = self.seen()
                self.assertIsInstance(found.record, Unreadable)
                self.assertEqual(found.record.reason, "is not JSON")  # type: ignore[union-attr]

    def test_json_that_is_not_a_ticket_record_is_unreadable_with_that_reason(self) -> None:
        name = "aaaaaaaaaaaa"
        good = json.loads(self.valid(name))
        wrong = {
            "an array": [],
            "a number": 3,
            "an empty object": {},
            "a missing key": {k: v for k, v in good.items() if k != "kind"},
            "an extra key": {**good, "extra": 1},
            "a class that is not one": {**good, "class": "urgent"},
            "a kind that is no text": {**good, "kind": 3},
            "a session that is no text": {**good, "session": None},
            "a project that is no text": {**good, "project": 1},
            "a working directory that is no text": {**good, "cwd": ["/tmp"]},
            "a command that is no list": {**good, "command": "true"},
            "a command of things that are not text": {**good, "command": ["true", 1]},
            "a device that is a number": {**good, "device": 7},
            "needs_slot that is no boolean": {**good, "needs_slot": "yes"},
            "an arrival that is a boolean": {**good, "arrived": True},
            "an arrival that is text": {**good, "arrived": "now"},
            "a missing poll time": {k: v for k, v in good.items() if k != "polled"},
            "a poll time that is a boolean": {**good, "polled": True},
            "a poll time that is text": {**good, "polled": "now"},
            "a poll time that is not whole": {**good, "polled": 1.5},
            "a poll time that is null": {**good, "polled": None},
            "a slot that is negative": {**good, "slot": -1, "granted": NOW},
            "a slot that is a boolean": {**good, "slot": True, "granted": NOW},
            "a slot without a grant time": {**good, "slot": 0},
            "a grant time without a slot": {**good, "granted": NOW},
            "an identifier that is another's": {**good, "id": "bbbbbbbbbbbb"},
        }
        for what, data in wrong.items():
            with self.subTest(what=what):
                self.write_record(name, json.dumps(data))
                (found,) = self.seen()
                self.assertEqual(found.id, name)
                self.assertEqual(found.record, Unreadable("is not a ticket record"))

    def test_a_name_that_is_no_identifier_is_unreadable_though_what_it_holds_is_well_formed(self) -> None:
        for name in ("notes", "AAAAAAAAAAAA", "aaaaaaaaaaa", "aaaaaaaaaaaaa", "gggggggggggg"):
            with self.subTest(name=name):
                self.write_record(name, self.valid(name))
                found = [s for s in self.seen() if s.id == name]
                self.assertEqual([s.record for s in found], [Unreadable("is not a ticket record")])
                os.unlink(self.path_of(name))

    def test_a_well_formed_record_reads_back_whole(self) -> None:
        self.write_record(
            "aaaaaaaaaaaa", self.valid("aaaaaaaaaaaa", slot=2, granted=NOW + 5, device="d", needs_slot=False, polled=NOW + 3)
        )
        (found,) = self.seen()
        self.assertEqual(
            found.record,
            TicketRecord(
                id="aaaaaaaaaaaa",
                klass="batch",
                kind="test",
                session="s",
                project="p",
                cwd="/tmp",
                command=("true",),
                device="d",
                needs_slot=False,
                arrived=NOW,
                polled=NOW + 3,
                slot=2,
                granted=NOW + 5,
            ),
        )

    def test_an_unreadable_record_says_whether_it_is_alive(self) -> None:
        ticket = self.made()
        with open(ticket.path, "w", encoding="utf-8") as handle:  # the same file, so the flock stays
            handle.write("garbage")
        (held,) = self.seen()
        self.assertEqual((held.alive, held.record), (True, Unreadable("is not JSON")))
        os.close(ticket.fd)
        (gone,) = self.seen()
        self.assertEqual((gone.alive, gone.record), (False, Unreadable("is not JSON")))

    @unittest.skipIf(os.geteuid() == 0, "root can read any file")
    def test_a_record_that_cannot_be_opened_is_listed_as_alive_with_the_reason(self) -> None:
        path = self.write_record("aaaaaaaaaaaa", self.valid("aaaaaaaaaaaa"))
        os.chmod(path, 0)
        (found,) = self.seen()
        self.assertTrue(found.alive, "a ticket whose flock cannot be probed counts as held")
        self.assertIsInstance(found.record, Unreadable)
        self.assertIn("Permission denied", found.record.reason)  # type: ignore[union-attr]

    def test_a_record_removed_while_it_is_listed_is_no_ticket(self) -> None:
        self.write_record("aaaaaaaaaaaa", self.valid("aaaaaaaaaaaa"))
        real = os.listdir

        def listing(path: str) -> List[str]:
            names = real(path)
            os.unlink(os.path.join(path, "aaaaaaaaaaaa.json"))
            return names

        with mock.patch("broker.tickets.os.listdir", listing):
            self.assertEqual(self.seen(), [])


class GrantTest(StoreCase):
    def test_the_grant_is_written_into_the_record_and_read_back(self) -> None:
        ticket = self.made()
        granted = self.store.record_grant(ticket, 2, NOW + 30)
        self.assertEqual((granted.record.slot, granted.record.granted), (2, NOW + 30))
        self.assertEqual(granted.record, dataclasses.replace(ticket.record, slot=2, granted=NOW + 30))
        (found,) = self.seen()
        self.assertEqual(found.record, granted.record)

    def test_the_handle_goes_on_with_the_same_descriptor_and_path(self) -> None:
        ticket = self.made()
        granted = self.store.record_grant(ticket, 0, NOW)
        self.assertEqual((granted.fd, granted.path), (ticket.fd, ticket.path))

    def test_the_record_stays_the_same_file_and_its_flock_stays_held(self) -> None:
        ticket = self.made()
        before = os.stat(ticket.path).st_ino
        self.store.record_grant(ticket, 0, NOW)
        self.assertEqual(os.stat(ticket.path).st_ino, before)
        self.assertFalse(can_lock_exclusively(ticket.path))
        (found,) = self.seen()
        self.assertTrue(found.alive)

    def test_a_grant_that_makes_the_record_shorter_leaves_nothing_of_the_old_one_after_it(self) -> None:
        ticket = self.made(now=1_000_000_000)
        before = os.path.getsize(ticket.path)
        self.store.record_grant(ticket, 0, 5)
        self.assertLess(os.path.getsize(ticket.path), before)
        (found,) = self.seen()
        self.assertEqual((found.record.slot, found.record.granted), (0, 5))  # type: ignore[union-attr]

    def test_a_grant_that_makes_the_record_longer_is_whole_too(self) -> None:
        ticket = self.made()
        self.store.record_grant(ticket, 11, NOW + 123456789)
        (found,) = self.seen()
        self.assertEqual((found.record.slot, found.record.granted), (11, NOW + 123456789))  # type: ignore[union-attr]

    def test_a_grant_mends_a_record_that_had_become_unreadable(self) -> None:
        ticket = self.made()
        with open(ticket.path, "w", encoding="utf-8") as handle:
            handle.write("garbage")
        self.assertIsInstance(self.seen()[0].record, Unreadable)
        self.store.record_grant(ticket, 0, NOW)
        self.assertEqual(self.seen()[0].record, dataclasses.replace(ticket.record, slot=0, granted=NOW))

    def test_a_record_that_cannot_be_written_is_a_state_error_naming_it(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        with self.assertRaises(StateError) as caught:
            self.store.record_grant(ticket, 0, NOW)
        self.assertIn(ticket.path, str(caught.exception))


class PollTest(StoreCase):
    """A poll is written as a grant is: into the file the ticket is, through its maker's descriptor."""

    def test_the_poll_is_written_into_the_record_and_read_back(self) -> None:
        ticket = self.made()
        polled = self.store.record_poll(ticket, NOW + 30)
        self.assertEqual(polled.record.polled, NOW + 30)
        self.assertEqual(polled.record, dataclasses.replace(ticket.record, polled=NOW + 30))
        (found,) = self.seen()
        self.assertEqual(found.record, polled.record)

    def test_nothing_of_the_record_but_the_poll_time_changes(self) -> None:
        ticket = self.made()
        polled = self.store.record_poll(ticket, NOW + 30)
        self.assertEqual(
            dataclasses.replace(polled.record, polled=ticket.record.polled), ticket.record, "a poll time apart"
        )
        self.assertEqual((polled.record.arrived, polled.record.slot, polled.record.granted), (NOW, None, None))

    def test_a_poll_of_a_granted_ticket_keeps_its_grant(self) -> None:
        granted = self.store.record_grant(self.made(), 1, NOW + 5)
        polled = self.store.record_poll(granted, NOW + 9)
        self.assertEqual((polled.record.slot, polled.record.granted, polled.record.polled), (1, NOW + 5, NOW + 9))
        (found,) = self.seen()
        self.assertEqual(found.record, polled.record)

    def test_a_grant_after_a_poll_keeps_the_poll(self) -> None:
        polled = self.store.record_poll(self.made(), NOW + 9)
        granted = self.store.record_grant(polled, 0, NOW + 9)
        self.assertEqual((granted.record.polled, granted.record.slot, granted.record.granted), (NOW + 9, 0, NOW + 9))
        (found,) = self.seen()
        self.assertEqual(found.record, granted.record)

    def test_the_handle_goes_on_with_the_same_descriptor_path_and_applicant(self) -> None:
        ticket = self.made()
        polled = self.store.record_poll(ticket, NOW + 10)
        self.assertEqual((polled.fd, polled.path, polled.applicant), (ticket.fd, ticket.path, ticket.applicant))

    def test_the_record_stays_the_same_file_and_its_flock_stays_held(self) -> None:
        ticket = self.made()
        before = os.stat(ticket.path).st_ino
        self.store.record_poll(ticket, NOW + 10)
        self.assertEqual(os.stat(ticket.path).st_ino, before)
        self.assertFalse(can_lock_exclusively(ticket.path))
        (found,) = self.seen()
        self.assertTrue(found.alive)

    def test_a_poll_that_makes_the_record_shorter_leaves_nothing_of_the_old_one_after_it(self) -> None:
        ticket = self.made(now=1_000_000_000)
        before = os.path.getsize(ticket.path)
        self.store.record_poll(ticket, 5)
        self.assertLess(os.path.getsize(ticket.path), before)
        (found,) = self.seen()
        self.assertEqual(found.record.polled, 5)  # type: ignore[union-attr]

    def test_a_poll_that_makes_the_record_longer_is_whole_too(self) -> None:
        ticket = self.made(now=5)
        self.store.record_poll(ticket, 1_000_000_000_000)
        (found,) = self.seen()
        self.assertEqual(found.record.polled, 1_000_000_000_000)  # type: ignore[union-attr]

    def test_a_poll_mends_a_record_that_had_become_unreadable(self) -> None:
        ticket = self.made()
        with open(ticket.path, "w", encoding="utf-8") as handle:
            handle.write("garbage")
        self.assertIsInstance(self.seen()[0].record, Unreadable)
        self.store.record_poll(ticket, NOW + 10)
        self.assertEqual(self.seen()[0].record, dataclasses.replace(ticket.record, polled=NOW + 10))

    def test_each_poll_replaces_the_last(self) -> None:
        ticket = self.made()
        for at in (NOW + 10, NOW + 20, NOW + 30):
            ticket = self.store.record_poll(ticket, at)
        (found,) = self.seen()
        self.assertEqual(found.record.polled, NOW + 30)  # type: ignore[union-attr]
        self.assertEqual(self.text_of(ticket.path).count("\n"), 1, "one line, however many polls")

    def test_a_record_that_cannot_be_written_is_a_state_error_naming_it(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        with self.assertRaises(StateError) as caught:
            self.store.record_poll(ticket, NOW + 10)
        self.assertIn(ticket.path, str(caught.exception))


class RemoveDeadTest(StoreCase):
    def test_the_record_of_a_dead_ticket_is_removed(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        self.assertTrue(self.store.remove_dead(ticket.record.id))
        self.assertFalse(os.path.lexists(ticket.path))
        self.assertEqual(self.seen(), [])

    def test_the_record_of_a_ticket_that_is_alive_is_never_removed(self) -> None:
        ticket = self.made()
        self.assertFalse(self.store.remove_dead(ticket.record.id))
        self.assertTrue(os.path.exists(ticket.path))
        self.assertTrue(self.seen()[0].alive)

    def test_a_ticket_that_another_process_holds_is_alive_and_stays(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        child = hold_in_another_process(self, ticket.path)
        self.assertFalse(self.store.remove_dead(ticket.record.id))
        self.assertTrue(os.path.exists(ticket.path))
        stop_process(child)
        self.assertTrue(self.store.remove_dead(ticket.record.id))

    def test_a_record_that_is_already_gone_is_as_good_as_removed(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        os.unlink(ticket.path)
        self.assertTrue(self.store.remove_dead(ticket.record.id))

    def test_a_directory_that_is_not_there_holds_no_record_either(self) -> None:
        self.assertTrue(self.store.remove_dead("0123456789ab"))

    def test_only_the_named_record_goes(self) -> None:
        first, second = self.made(), self.made()
        os.close(first.fd)
        os.close(second.fd)
        self.store.remove_dead(first.record.id)
        self.assertEqual([seen.id for seen in self.seen()], [second.record.id])

    def test_the_probe_keeps_no_flock_and_takes_none_from_a_live_ticket(self) -> None:
        dead, alive = self.made(), self.made()
        os.close(dead.fd)
        self.store.remove_dead(dead.record.id)
        self.assertFalse(self.store.remove_dead(alive.record.id))
        self.assertFalse(can_lock_exclusively(alive.path))  # still held by its maker
        os.close(alive.fd)
        self.assertTrue(can_lock_exclusively(alive.path))  # and by nobody else

    def test_a_record_that_cannot_be_removed_is_a_state_error_naming_it(self) -> None:
        ticket = self.made()
        os.close(ticket.fd)
        with mock.patch("os.unlink", side_effect=PermissionError(errno.EACCES, "Permission denied")):
            with self.assertRaises(StateError) as caught:
                self.store.remove_dead(ticket.record.id)
        self.assertIn(ticket.path, str(caught.exception))
        self.assertTrue(os.path.exists(ticket.path))

    def test_a_name_that_is_no_identifier_is_never_a_path_out_of_the_directory(self) -> None:
        outside = os.path.join(self.dir, "outside.json")
        with open(outside, "w", encoding="utf-8") as handle:
            handle.write("{}")
        self.made()
        for name in ("../../outside", "../outside", "", "a/b", "ABCDEF123456", "0123456789a", "0123456789abc"):
            with self.subTest(name=name):
                self.assertFalse(self.store.remove_dead(name))
        self.assertTrue(os.path.exists(outside))


if __name__ == "__main__":
    unittest.main()
