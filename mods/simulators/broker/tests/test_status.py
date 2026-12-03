"""Tests for the status verb: the queue, the slots and the load of a state root, read as one picture.

The state is made as runs make it: tickets from the take-time leaf, on a real family in a scratch
directory, with other holders as real processes. The clock and the machine are fakes. The text and
the JSON are both rendered from one report, and the tests hold them to the same facts.
"""

from __future__ import annotations

import dataclasses
import io
import json
import os
import threading
import time
import unittest
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Type
from unittest import mock

from broker import protocol
from broker.decisions import DecisionStore, LastDecision
from broker.errors import StateError
from broker.family import Family
from broker.history import HistoryStore
from broker.leaf import Admitted, TakeTimeLeaf, Waiting
from broker.leases import Lease
from broker.policy import Measured, TimedOut, Unmeasurable
from broker.stateroot import Root, open_root
from broker.status import status
from broker.tests.support import (
    EPOCH,
    FakeClock,
    FakeMachine,
    gate_is_held,
    hold_in_another_process,
    scratch_dir,
    tree,
)
from broker.tickets import Applicant, Ticket, TicketStore

CORES = 12
APPLICANT = Applicant(
    pid=4242,
    cwd="/work/app",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/work/app/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)
BUSY = "the CPU is 10% idle and a run needs 50%"
LEASE = Lease(  # a drive's, made as the clock starts, and live for an hour
    device="claude-sim-0123456789ab",
    ticket="0123456789ab",
    session="session-1",
    cwd="/work/app",
    command=("xcrun", "simctl", "create"),
    deadline=EPOCH + 3600,
    disposition=protocol.DISPOSITION_DELETE,
)


def stamp(epoch: int) -> str:
    """The UTC time of an epoch second, which is the local time while the zone is UTC."""
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(epoch))


def close_quietly(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        pass  # the test closed it already


class StatusCase(unittest.TestCase):
    def setUp(self) -> None:
        patch = mock.patch.dict(os.environ, {"TZ": "UTC0"}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        time.tzset()
        self.addCleanup(time.tzset)
        self.dir = scratch_dir(self)
        self.root_path = os.path.join(self.dir, "root")
        self.root = open_root(self.root_path, CORES)
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock, sample_seconds=0)

    def reopen(self, **settings: object) -> Root:
        """The root again, on a configuration that holds `settings` over the defaults."""
        os.makedirs(self.root_path, exist_ok=True)
        with open(os.path.join(self.root_path, protocol.CONFIG_FILE), "w", encoding="utf-8") as handle:
            json.dump(settings, handle)
        self.root = open_root(self.root_path, CORES)
        return self.root

    @property
    def family(self) -> str:
        return self.root.config.family

    def leaf(self) -> TakeTimeLeaf:
        return self.root.leaf(self.machine, self.clock)

    def enter(self, **changes: Any) -> Ticket:
        """A run that waits: its ticket is made, as the waiter makes it, and held until the test ends."""
        ticket = self.leaf().enter(dataclasses.replace(APPLICANT, **changes))
        self.addCleanup(close_quietly, ticket.fd)
        return ticket

    def start_run(self, **changes: Any) -> Admitted:
        """A run of the broker's that holds a slot now, as the client does until its command ends."""
        leaf = self.leaf()
        ticket = leaf.enter(dataclasses.replace(APPLICANT, **changes))
        self.addCleanup(close_quietly, ticket.fd)
        got = leaf.attempt(ticket)
        assert isinstance(got, Admitted), got
        self.addCleanup(close_quietly, got.fd)
        return got

    def keep(self, **changes: Any) -> Lease:
        """A lease of the root, made as a drive makes it: `LEASE`, with the fields `changes` give."""
        lease = dataclasses.replace(LEASE, **changes)
        self.root.leases(self.clock).write(lease)
        return lease

    def poll(self, ticket: Ticket) -> None:
        """The run's client polls: its ticket is stamped with the time, as each of its attempts stamps it.

        An attempt would also write the last decision, which these tests read, so the stamp is made alone.
        """
        with self.root.family().gate():
            self.root.tickets().record_poll(ticket, self.clock.now())

    def script_holds(self, slot: int, record: Optional[str]) -> None:
        """A run of `sim-lock.sh` that holds the slot, with the owner record it wrote, if any."""
        os.makedirs(os.path.dirname(self.family), exist_ok=True)
        path = self.family if slot == 0 else f"{self.family}.{slot}"
        if record is not None:
            with open(path + ".owner", "w", encoding="utf-8") as handle:
                handle.write(record + "\n")
        hold_in_another_process(self, path)

    def script_record(self, slot: int, started: int, command: str = "xcodebuild test") -> str:
        return f"pid=77 slot={slot} cwd=/script started={stamp(started)} command={command}"

    def hold_every_slot(self) -> None:
        for slot in range(3):
            self.script_holds(slot, self.script_record(slot, EPOCH - 1000))

    def text(self) -> str:
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock)
        return out.getvalue()

    def lines(self) -> List[str]:
        return self.text().splitlines()

    def data(self) -> Dict[str, Any]:
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock, as_json=True)
        loaded = json.loads(out.getvalue())
        assert isinstance(loaded, dict)
        return loaded

    def fill_history(self, runs: Dict[str, Sequence[int]]) -> None:
        store = self.root.history()
        with self.root.family().gate():
            for kind, lengths in runs.items():
                for length in lengths:
                    store.add_run(kind, length)


class HeaderTest(StatusCase):
    def test_it_names_the_root_and_the_family_first(self) -> None:
        lines = self.lines()
        self.assertEqual(lines[0], f"state root: {self.root_path}")
        self.assertEqual(lines[1], f"family: {os.path.join(self.root_path, 'family', 'lock')}")

    def test_a_root_with_nothing_going_on_says_so_section_by_section(self) -> None:
        self.assertEqual(
            self.lines(),
            [
                f"state root: {self.root_path}",
                f"family: {self.family}",
                "load: CPU idle 90%, memory free 60%",
                "slots:",
                "  slot 0: free",
                "  slot 1: free",
                "  slot 2: free",
                "queue: empty",
                "leases: none",
                "last decision: none recorded yet",
            ],
        )

    def test_the_text_ends_in_a_newline_and_the_json_does_too(self) -> None:
        self.assertTrue(self.text().endswith("last decision: none recorded yet\n"))
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock, as_json=True)
        self.assertTrue(out.getvalue().endswith("}\n"))


class LoadTest(StatusCase):
    def test_the_load_is_the_idle_cpu_and_the_free_memory_the_machine_measures_now(self) -> None:
        self.machine.cpu = (Measured(87),)
        self.machine.memory = Measured(41)
        self.assertIn("load: CPU idle 87%, memory free 41%", self.lines())

    def test_a_reading_that_cannot_be_made_is_said_so_for_each_of_the_two(self) -> None:
        for cpu, memory, line in (
            (Unmeasurable(), Measured(41), "load: CPU idle not measured, memory free 41%"),
            (Measured(87), Unmeasurable(), "load: CPU idle 87%, memory free not measured"),
            (TimedOut(10), TimedOut(10), "load: CPU idle not measured, memory free not measured"),
        ):
            with self.subTest(line=line):
                self.machine.cpu = (cpu,)
                self.machine.memory = memory
                self.assertIn(line, self.lines())

    def test_each_reading_is_taken_once_per_status(self) -> None:
        self.text()
        self.assertEqual((self.machine.cpu_calls, self.machine.memory_calls), (1, 1))

    def test_the_json_has_the_two_readings_and_null_for_one_not_made(self) -> None:
        self.machine.cpu = (Measured(87),)
        self.machine.memory = Unmeasurable()
        self.assertEqual(self.data()["load"], {"cpu_idle_percent": 87, "memory_free_percent": None})


class SlotsTest(StatusCase):
    def test_a_slot_a_broker_run_holds_names_its_ticket_its_kind_and_how_long_it_has_held_it(self) -> None:
        got = self.start_run(kind="drive")
        self.clock.advance(125)
        lines = self.lines()
        at = lines.index("slots:")
        self.assertEqual(lines[at + 1], f"  slot 0: held by ticket {got.ticket.record.id} (drive) for 2m05s")
        self.assertEqual(
            lines[at + 2],
            f"    owner: pid=4242 slot=0 cwd=/work/app started={stamp(EPOCH)} command=xcodebuild test",
        )
        self.assertEqual(lines[at + 3], "  slot 1: free")

    def test_a_slot_the_script_holds_names_the_script_its_owner_record_and_how_long_by_the_record(self) -> None:
        record = self.script_record(1, EPOCH - 600)
        self.script_holds(1, record)
        lines = self.lines()
        at = lines.index("slots:")
        self.assertEqual(
            lines[at + 1 : at + 4],
            ["  slot 0: free", "  slot 1: held by sim-lock.sh for 10m00s", f"    owner: {record}"],
        )

    def test_a_slot_the_script_holds_with_no_record_has_no_time_and_no_owner(self) -> None:
        self.script_holds(0, None)
        lines = self.lines()
        at = lines.index("slots:")
        self.assertEqual(lines[at + 1 : at + 3], ["  slot 0: held by sim-lock.sh", "  slot 1: free"])

    def test_a_record_with_no_stamp_gives_the_owner_and_no_time(self) -> None:
        self.script_holds(0, "pid=9 slot=0 cwd=/ command=x")
        lines = self.lines()
        at = lines.index("slots:")
        self.assertEqual(
            lines[at + 1 : at + 3], ["  slot 0: held by sim-lock.sh", "    owner: pid=9 slot=0 cwd=/ command=x"]
        )

    def test_a_record_left_by_a_run_that_ended_is_not_shown_for_a_free_slot(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        with open(self.family + ".owner", "w", encoding="utf-8") as handle:
            handle.write(self.script_record(0, EPOCH - 5) + "\n")
        self.assertNotIn("owner", self.text())

    def test_the_slots_the_script_may_hold_beyond_the_brokers_own_are_listed_too(self) -> None:
        self.reopen(shared=True, max_runs=3, slots=2, family=os.path.join(self.dir, "shared", "lock"))
        self.script_holds(2, self.script_record(2, EPOCH - 30))
        lines = self.lines()
        at = lines.index("slots:")
        self.assertEqual(
            lines[at + 1 : at + 5],
            [
                "  slot 0: free",
                "  slot 1: free",
                "  slot 2: held by sim-lock.sh for 30s",
                f"    owner: {self.script_record(2, EPOCH - 30)}",
            ],
        )

    def test_the_json_slots_say_who_holds_each_and_null_for_what_is_not_known(self) -> None:
        got = self.start_run(kind="drive")
        self.clock.advance(100)
        record = self.script_record(1, EPOCH + 95)
        self.script_holds(1, record)
        slots = self.data()["slots"]
        self.assertEqual([tuple(slot) for slot in slots], [tuple(protocol.SLOT_KEYS)] * 3)
        self.assertEqual(
            slots[0],
            {
                "slot": 0,
                "holder": "broker",
                "ticket": got.ticket.record.id,
                "kind": "drive",
                "seconds": 100,
                "owner": f"pid=4242 slot=0 cwd=/work/app started={stamp(EPOCH)} command=xcodebuild test",
            },
        )
        self.assertEqual(
            slots[1],
            {"slot": 1, "holder": "sim-lock.sh", "ticket": None, "kind": None, "seconds": 5, "owner": record},
        )
        self.assertEqual(
            slots[2],
            {"slot": 2, "holder": "free", "ticket": None, "kind": None, "seconds": None, "owner": None},
        )


class QueueTest(StatusCase):
    def test_a_waiting_run_is_listed_with_its_place_its_run_and_what_it_waits_for(self) -> None:
        self.hold_every_slot()
        ticket = self.enter(session="session-9", command=("xcodebuild", "-scheme", "App", "test"))
        self.clock.advance(60)
        self.poll(ticket)  # the run polls every ten seconds, and a minute on it has polled again
        self.clock.advance(5)
        lines = self.lines()
        at = lines.index("queue: 1 waiting")
        self.assertEqual(
            lines[at : at + 5],
            [
                "queue: 1 waiting",
                f"  place 1: ticket {ticket.record.id}, batch test, session session-9, project /work/app/.git, waiting 1m05s",
                "    cwd: /work/app",
                "    command: xcodebuild -scheme App test",
                "    waits: all 3 run slots are held; no estimate yet",
            ],
        )
        self.assertEqual(lines[at + 5 :], ["leases: none", "last decision: none recorded yet"])

    def test_the_json_queue_has_every_field_of_the_run_and_its_standing(self) -> None:
        self.hold_every_slot()
        ticket = self.enter(session="session-9", device="iPhone")
        (item,) = self.data()["queue"]
        self.assertEqual(tuple(item), protocol.QUEUE_KEYS)
        self.assertEqual(
            item,
            {
                "id": ticket.record.id,
                "class": "batch",
                "kind": "test",
                "session": "session-9",
                "project": "/work/app/.git",
                "cwd": "/work/app",
                "command": ["xcodebuild", "test"],
                "arrived": EPOCH,
                "place": 1,
                "reason": "all 3 run slots are held",
                "estimate": None,
                "overdue": False,
            },
        )

    def test_the_runs_are_listed_in_the_order_the_slots_will_be_granted_in(self) -> None:
        self.hold_every_slot()
        batch = self.enter(session="a")
        self.clock.advance(1)
        interactive = self.enter(session="b", klass=protocol.CLASS_INTERACTIVE, kind="drive")
        self.clock.advance(1)
        later = self.enter(session="c")
        listed = self.data()["queue"]
        self.assertEqual([item["id"] for item in listed], [interactive.record.id, batch.record.id, later.record.id])
        self.assertEqual([item["place"] for item in listed], [1, 2, 3])

    def test_the_place_the_reason_and_the_estimate_are_what_each_runs_own_attempt_finds(self) -> None:
        self.machine.cpu = (Measured(10),)
        leaf = self.leaf()
        tickets = []
        for n in range(3):
            tickets.append(self.enter(session=f"s{n}", project=f"/p{n}/.git"))
            self.clock.advance(1)
        shown = [(item["place"], item["reason"], item["estimate"]) for item in self.data()["queue"]]
        found = []
        for ticket in tickets:
            got = leaf.attempt(ticket)
            assert isinstance(got, Waiting)
            found.append((got.place, got.reason, got.estimate))
        self.assertEqual(shown, found)
        self.assertEqual(shown[0], (1, BUSY, 0))
        self.assertEqual(shown[1], (2, f"1 ahead in the queue, and the first waits: {BUSY}", 0))

    def test_the_first_run_waits_for_its_next_poll_when_the_load_would_let_it_start(self) -> None:
        self.enter(session="a")
        self.clock.advance(1)
        self.enter(session="b")
        reasons = [item["reason"] for item in self.data()["queue"]]
        self.assertEqual(reasons, ["its next poll decides", "1 ahead in the queue"])

    def test_the_first_run_waits_for_a_load_that_would_stop_it_and_the_ones_behind_it_say_so(self) -> None:
        self.machine.cpu = (Measured(10),)
        self.enter(session="a")
        self.clock.advance(1)
        self.enter(session="b")
        reasons = [item["reason"] for item in self.data()["queue"]]
        self.assertEqual(reasons, [BUSY, f"1 ahead in the queue, and the first waits: {BUSY}"])

    def test_a_settle_time_that_has_not_passed_is_every_runs_reason(self) -> None:
        self.start_run(session="holder")
        self.clock.advance(10)
        self.enter(session="a")
        self.enter(session="b")
        reasons = {item["reason"] for item in self.data()["queue"]}
        self.assertEqual(reasons, {"a run started less than 90s ago"})

    def test_a_slot_a_broker_run_holds_gives_the_estimate_its_kinds_median_leaves(self) -> None:
        self.reopen(slots=1)
        self.fill_history({"test": (100, 100, 100)})
        self.start_run(session="holder")
        self.clock.advance(40)
        self.enter(session="a")
        self.assertEqual(self.data()["queue"][0]["estimate"], 60)
        self.assertIn("    waits: all 1 run slots are held; about 1m00s to wait", self.lines())

    def test_a_holder_past_its_kinds_median_is_said_to_be_due_any_moment_now_and_no_slot_is_free(self) -> None:
        self.reopen(slots=1)
        self.fill_history({"test": (100, 100, 100)})
        self.start_run(session="holder")
        self.clock.advance(150)
        self.enter(session="a")
        (item,) = self.data()["queue"]
        self.assertEqual((item["estimate"], item["overdue"]), (0, True))
        self.assertIn("    waits: all 1 run slots are held; any moment now", self.lines())
        self.assertNotIn("a slot is free", self.text())

    def test_a_free_slot_is_said_to_be_free_and_is_not_overdue(self) -> None:
        self.machine.cpu = (Measured(10),)
        self.enter(session="a")
        (item,) = self.data()["queue"]
        self.assertEqual((item["estimate"], item["overdue"]), (0, False))
        self.assertIn(f"    waits: {BUSY}; a slot is free", self.lines())

    def test_a_run_that_has_not_polled_for_over_six_poll_periods_is_listed_after_the_others_with_no_place(
        self,
    ) -> None:
        self.hold_every_slot()
        silent = self.enter(session="silent")
        self.clock.advance(1)
        polling = self.enter(session="polling")
        for _ in range(7):
            self.clock.advance(10)
            self.poll(polling)
        listed = self.data()["queue"]
        self.assertEqual([(item["id"], item["place"]) for item in listed], [(polling.record.id, 1), (silent.record.id, None)])
        self.assertEqual(
            (listed[1]["reason"], listed[1]["estimate"], listed[1]["overdue"]),
            ("its client has not polled for 71s, so it is passed over", None, False),
        )
        self.assertEqual(tuple(listed[1]), protocol.QUEUE_KEYS)

    def test_a_run_that_has_not_polled_is_in_the_text_as_passed_over_and_with_no_estimate(self) -> None:
        self.hold_every_slot()
        silent = self.enter(session="silent")
        self.clock.advance(61)
        lines = self.lines()
        at = lines.index("queue: 1 waiting")
        self.assertEqual(
            lines[at : at + 5],
            [
                "queue: 1 waiting",
                f"  passed over: ticket {silent.record.id}, batch test, session silent, project /work/app/.git, waiting 1m01s",
                "    cwd: /work/app",
                "    command: xcodebuild test",
                "    waits: its client has not polled for 61s, so it is passed over",
            ],
        )

    def test_a_run_that_polled_sixty_seconds_ago_is_still_in_its_place(self) -> None:
        self.hold_every_slot()
        self.enter(session="a")
        self.clock.advance(60)
        (item,) = self.data()["queue"]
        self.assertEqual(item["place"], 1)

    def test_a_run_that_polls_again_is_back_in_its_place(self) -> None:
        self.hold_every_slot()
        silent = self.enter(session="silent")
        self.clock.advance(1)
        other = self.enter(session="other")
        self.clock.advance(70)
        self.poll(other)
        self.assertEqual([(i["id"], i["place"]) for i in self.data()["queue"]], [(other.record.id, 1), (silent.record.id, None)])
        self.poll(silent)
        self.assertEqual([(i["id"], i["place"]) for i in self.data()["queue"]], [(silent.record.id, 1), (other.record.id, 2)])

    def test_the_runs_behind_a_run_that_has_not_polled_are_placed_as_if_it_were_not_there(self) -> None:
        self.hold_every_slot()
        self.enter(session="silent")
        self.clock.advance(1)
        behind = self.enter(session="behind")
        self.clock.advance(70)
        self.poll(behind)
        got = [item for item in self.data()["queue"] if item["id"] == behind.record.id]
        self.assertEqual((got[0]["place"], got[0]["reason"]), (1, "all 3 run slots are held"))

    def test_a_kind_with_fewer_than_three_runs_has_no_estimate(self) -> None:
        self.reopen(slots=1)
        self.fill_history({"test": (100, 100)})
        self.start_run(session="holder")
        self.enter(session="a")
        self.assertIsNone(self.data()["queue"][0]["estimate"])
        self.assertIn("    waits: all 1 run slots are held; no estimate yet", self.lines())

    def test_a_slot_the_script_holds_gives_no_estimate_whatever_the_history(self) -> None:
        self.reopen(slots=1)
        self.fill_history({"test": (100, 100, 100)})
        self.script_holds(0, self.script_record(0, EPOCH - 10))
        self.enter(session="a")
        self.assertIsNone(self.data()["queue"][0]["estimate"])

    def test_a_dead_run_is_not_in_the_queue_and_one_that_needs_no_slot_follows_those_that_do_with_no_place(self) -> None:
        dead = self.leaf().enter(dataclasses.replace(APPLICANT, session="gone"))
        os.close(dead.fd)  # the run ended, or was killed: nothing holds its ticket
        quiet = self.enter(session="quiet", needs_slot=False)
        alive = self.enter(session="here")
        queue = self.data()["queue"]
        self.assertEqual([item["id"] for item in queue], [alive.record.id, quiet.record.id])
        self.assertEqual([item["place"] for item in queue], [1, None])
        self.assertTrue(os.path.exists(dead.path), "the dead run's record is the sweep's to remove")

    def test_a_run_that_holds_a_slot_is_in_the_slots_and_not_in_the_queue(self) -> None:
        got = self.start_run()
        data = self.data()
        self.assertEqual(data["queue"], [])
        self.assertEqual(data["slots"][0]["ticket"], got.ticket.record.id)

    def contents(self) -> Dict[str, Optional[bytes]]:
        found: Dict[str, Optional[bytes]] = {}
        for path in tree(self.root_path):
            if os.path.isfile(path):
                with open(path, "rb") as handle:
                    found[path] = handle.read()
            else:
                found[path] = None
        return found

    def test_the_status_of_a_queue_changes_no_record(self) -> None:
        self.machine.cpu = (Measured(10),)
        self.enter(session="a")
        self.enter(session="b")
        self.text()  # the first status makes the family's directory and its gate, if they are not there
        contents = self.contents()
        self.text()
        self.data()
        self.assertEqual(self.contents(), contents)
        self.assertIsNone(self.root.decisions().read())

    def test_a_command_that_holds_control_characters_stays_on_the_lines_of_its_record(self) -> None:
        self.hold_every_slot()
        self.enter(cwd="/tmp/a\nb", command=("echo", "x\ty\x07", "bad\udc80byte"), session="s\r1")
        text = self.text()
        text.encode("utf-8")  # the stream can take it: no byte that was not UTF-8 is left in it
        lines = text.splitlines()
        at = [i for i, line in enumerate(lines) if line.startswith("  place 1:")][0]
        self.assertIn("session s\\x0d1", lines[at])
        self.assertEqual(lines[at + 1], "    cwd: /tmp/a\\x0ab")
        self.assertEqual(lines[at + 2], "    command: echo x\\x09y\\x07 bad\\udc80byte")
        (item,) = self.data()["queue"]
        self.assertEqual(item["cwd"], "/tmp/a\nb")
        self.assertEqual(item["command"], ["echo", "x\ty\x07", "bad\udc80byte"])


DEVICE = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
BOOT = ("xcrun", "simctl", "bootstatus", DEVICE, "-b")


class DeviceQueueTest(StatusCase):
    """A ticket that waits for a device is in the queue with no place, and the status names the holder."""

    def attach(self, **changes: Any) -> Ticket:
        """An attach that waits: interactive, of kind startup, for the device, as `drive attach` makes it."""
        defaults: Dict[str, Any] = dict(
            klass=protocol.CLASS_INTERACTIVE, kind=protocol.KIND_STARTUP, session="attacher", command=BOOT, device=DEVICE
        )
        return self.enter(**{**defaults, **changes})

    def hold(self, **changes: Any) -> Lease:
        """The lease of an attach by another session on the device, live for ten minutes."""
        fields: Dict[str, Any] = dict(
            device=DEVICE,
            ticket="b" * 12,
            session="holder",
            command=BOOT,
            deadline=EPOCH + 600,
            disposition=protocol.DISPOSITION_SHUTDOWN,
        )
        return self.keep(**{**fields, **changes})

    def test_an_attach_that_waits_for_a_held_device_is_listed_with_no_place_and_the_holders_session(self) -> None:
        self.hold()
        ticket = self.attach()
        (item,) = self.data()["queue"]
        self.assertEqual(tuple(item), protocol.QUEUE_KEYS)
        self.assertEqual(
            (item["id"], item["class"], item["kind"], item["session"], item["command"]),
            (ticket.record.id, "interactive", "startup", "attacher", list(BOOT)),
        )
        self.assertEqual(
            (item["place"], item["reason"], item["estimate"], item["overdue"]),
            (None, f"the device is held by session holder until {EPOCH + 600}", None, False),
        )

    def test_the_text_says_no_place_and_what_the_ticket_waits_for(self) -> None:
        self.hold()
        ticket = self.attach()
        lines = self.lines()
        at = lines.index("queue: 1 waiting")
        self.assertEqual(
            lines[at : at + 5],
            [
                "queue: 1 waiting",
                f"  no place: ticket {ticket.record.id}, interactive startup, session attacher, "
                "project /work/app/.git, waiting 0s",
                "    cwd: /work/app",
                f"    command: xcrun simctl bootstatus {DEVICE} -b",
                f"    waits: the device is held by session holder until {EPOCH + 600}",
            ],
        )

    def test_a_ticket_that_needs_no_slot_and_whose_device_is_free_says_its_next_poll_decides(self) -> None:
        self.attach(needs_slot=False)
        (item,) = self.data()["queue"]
        self.assertEqual((item["place"], item["reason"], item["estimate"]), (None, "its next poll decides", None))
        self.assertIn("    waits: its next poll decides", self.lines())

    def test_a_ticket_that_is_starting_the_device_holds_it_for_its_session(self) -> None:
        self.start_run(session="booting", device=DEVICE, command=BOOT, klass=protocol.CLASS_INTERACTIVE)
        self.attach(needs_slot=False)
        (item,) = self.data()["queue"]
        self.assertEqual(item["reason"], "the device is held by session booting, which is booting it")

    def test_a_lease_that_has_ended_says_a_sweep_has_not_carried_out_its_end(self) -> None:
        self.hold(deadline=EPOCH - 1)
        self.attach()
        (item,) = self.data()["queue"]
        self.assertEqual(item["reason"], "the lease on the device has ended, and a sweep has not carried out its end")

    def test_a_release_record_that_is_live_holds_nothing_for_the_next_attach_takes_it_over(self) -> None:
        self.keep(
            device=DEVICE, ticket="", session="", cwd="", command=(), deadline=EPOCH + 1800,
            disposition=protocol.DISPOSITION_SHUTDOWN,
        )
        self.attach(needs_slot=False)
        (item,) = self.data()["queue"]
        self.assertEqual(item["reason"], "its next poll decides")

    def test_the_tickets_that_wait_for_a_slot_are_listed_first_whatever_their_arrival(self) -> None:
        self.hold_every_slot()
        self.hold()
        blocked = self.attach()
        self.clock.advance(1)
        batch = self.enter(session="batch")
        self.assertEqual(
            [(i["id"], i["place"]) for i in self.data()["queue"]], [(batch.record.id, 1), (blocked.record.id, None)]
        )

    def test_a_batch_ticket_behind_an_attach_that_waits_for_a_device_is_placed_and_estimated_as_if_it_were_not_there(
        self,
    ) -> None:
        self.hold()
        self.attach()
        self.clock.advance(1)
        batch = self.enter(session="batch")
        got = [item for item in self.data()["queue"] if item["id"] == batch.record.id]
        self.assertEqual((got[0]["place"], got[0]["estimate"]), (1, 0))

    def test_an_attach_whose_client_has_stopped_polling_is_passed_over_whatever_holds_its_device(self) -> None:
        self.hold()
        ticket = self.attach()
        self.clock.advance(61)
        (item,) = self.data()["queue"]
        self.assertEqual(item["reason"], "its client has not polled for 61s, so it is passed over")
        self.assertIn(
            f"  passed over: ticket {ticket.record.id}, interactive startup, session attacher, "
            "project /work/app/.git, waiting 1m01s",
            self.lines(),
        )


class LeasesTest(StatusCase):
    @staticmethod
    def lease_line(when: str) -> str:
        """The line of `LEASE` when it says `when` of its deadline."""
        return f"  lease claude-sim-0123456789ab: {when}, ticket 0123456789ab, session session-1, disposition delete"

    def test_a_lease_is_listed_with_its_device_its_run_and_the_time_it_has_left(self) -> None:
        self.keep()
        lines = self.lines()
        at = lines.index("leases: 1")
        self.assertEqual(
            lines[at:],
            [
                "leases: 1",
                self.lease_line("ends in 1h00m"),
                "    cwd: /work/app",
                "    command: xcrun simctl create",
                "last decision: none recorded yet",
            ],
        )

    def test_a_lease_that_is_not_live_says_how_long_ago_it_ended(self) -> None:
        self.keep()
        self.clock.advance(3600 + 65)
        self.assertIn(self.lease_line("ended 1m05s ago"), self.lines())

    def test_a_lease_is_not_live_at_its_deadline(self) -> None:
        self.keep()
        self.clock.advance(3600 - 1)
        self.assertIn(self.lease_line("ends in 1s"), self.lines())
        self.clock.advance(1)
        self.assertIn(self.lease_line("ended 0s ago"), self.lines())

    def test_the_leases_are_listed_in_the_order_of_their_devices_in_both_forms(self) -> None:
        names = ["claude-sim-0123456789ac", "claude-sim-0123456789aa", "claude-sim-0123456789ab"]
        for name in names:
            self.keep(device=name, ticket=name[len(protocol.DEVICE_PREFIX) :])
        self.assertEqual([item["device"] for item in self.data()["leases"]], sorted(names))
        listed = [line.split(":")[0].split()[-1] for line in self.lines() if line.startswith("  lease ")]
        self.assertEqual(listed, sorted(names))
        self.assertIn("leases: 3", self.lines())

    def test_the_json_lease_has_every_field_of_the_record_and_the_deadline_is_read_against_now(self) -> None:
        self.keep()
        data = self.data()
        (item,) = data["leases"]
        self.assertEqual(tuple(item), protocol.LEASE_KEYS)
        self.assertEqual(
            item,
            {
                "device": "claude-sim-0123456789ab",
                "ticket": "0123456789ab",
                "session": "session-1",
                "cwd": "/work/app",
                "command": ["xcrun", "simctl", "create"],
                "deadline": EPOCH + 3600,
                "disposition": "delete",
            },
        )
        self.assertEqual(data["now"], EPOCH)

    def test_the_lease_of_an_attach_is_listed_by_its_session_and_its_disposition(self) -> None:
        self.keep(
            device="3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64",
            ticket="b81c4e6a09d3",
            disposition=protocol.DISPOSITION_SHUTDOWN,
            command=("xcrun", "simctl", "bootstatus", "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64", "-b"),
        )
        lines = self.lines()
        at = lines.index("leases: 1")
        self.assertEqual(
            lines[at : at + 4],
            [
                "leases: 1",
                "  lease 3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64: ends in 1h00m, ticket b81c4e6a09d3, session session-1, "
                "disposition shutdown",
                "    cwd: /work/app",
                "    command: xcrun simctl bootstatus 3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64 -b",
            ],
        )

    def test_a_release_record_is_listed_as_held_by_no_session_with_the_time_it_has_left_and_no_run(self) -> None:
        self.keep(
            device="3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64",
            ticket="",
            session="",
            cwd="",
            command=(),
            disposition=protocol.DISPOSITION_SHUTDOWN,
            deadline=EPOCH + 1800,
        )
        lines = self.lines()
        at = lines.index("leases: 1")
        self.assertEqual(
            lines[at:],
            [
                "leases: 1",
                "  lease 3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64: ends in 30m00s, released, held by no session, "
                "disposition shutdown",
                "last decision: none recorded yet",
            ],
        )
        (item,) = self.data()["leases"]
        self.assertEqual((item["ticket"], item["session"], item["cwd"], item["command"]), ("", "", "", []))

    def test_a_root_with_no_lease_has_an_empty_list(self) -> None:
        self.assertEqual(self.data()["leases"], [])

    def test_a_lease_whose_ticket_is_gone_is_listed_all_the_same(self) -> None:
        self.keep(ticket="ffffffffffff")  # no record of it is there, as after a sweep retired it
        self.assertEqual([item["ticket"] for item in self.data()["leases"]], ["ffffffffffff"])

    def test_a_lease_beside_a_record_that_is_no_lease_is_listed(self) -> None:
        self.keep()
        directory = self.root.leases(self.clock).directory
        with open(os.path.join(directory, "claude-sim-ba9876543210.json"), "w", encoding="utf-8") as handle:
            handle.write("[]")
        self.assertEqual([item["device"] for item in self.data()["leases"]], ["claude-sim-0123456789ab"])

    def test_a_command_that_holds_control_characters_stays_on_the_lines_of_its_record(self) -> None:
        self.keep(cwd="/tmp/a\nb", command=("echo", "x\ty\x07", "bad\udc80byte"), session="s\r1")
        text = self.text()
        text.encode("utf-8")  # the stream can take it: no byte that was not UTF-8 is left in it
        lines = text.splitlines()
        at = [i for i, line in enumerate(lines) if line.startswith("  lease ")][0]
        self.assertIn("session s\\x0d1", lines[at])
        self.assertEqual(lines[at + 1], "    cwd: /tmp/a\\x0ab")
        self.assertEqual(lines[at + 2], "    command: echo x\\x09y\\x07 bad\\udc80byte")
        (item,) = self.data()["leases"]
        self.assertEqual((item["cwd"], item["command"]), ("/tmp/a\nb", ["echo", "x\ty\x07", "bad\udc80byte"]))

    def contents(self) -> Dict[str, Optional[bytes]]:
        found: Dict[str, Optional[bytes]] = {}
        for path in tree(self.root_path):
            found[path] = None
            if os.path.isfile(path):
                with open(path, "rb") as handle:
                    found[path] = handle.read()
        return found

    def test_the_status_of_a_lease_changes_no_record_and_waits_for_no_lock(self) -> None:
        self.keep()
        self.keep(device="claude-sim-0123456789ac", ticket="0123456789ac", deadline=EPOCH - 1)  # not live
        self.text()  # the first status makes the family's directory and its gate, if they are not there
        contents = self.contents()
        hold_in_another_process(self, self.root.leases(self.clock).lock_path)  # a change that is under way
        self.text()  # a reading that took the lock would be refused once the fake clock had waited its ten seconds
        self.data()
        self.assertEqual(self.contents(), contents)

    def test_a_leases_directory_that_cannot_be_read_is_a_state_error_naming_it(self) -> None:
        os.makedirs(self.root.state_dir)
        with open(self.root.leases(self.clock).directory, "w", encoding="utf-8") as handle:
            handle.write("")  # a file where the directory goes
        with self.assertRaisesRegex(StateError, "state/leases"):
            self.text()
        self.assertFalse(gate_is_held(self.root.family()))


class UnreadableTest(StatusCase):
    def put(self, name: str, text: str) -> str:
        directory = self.root.tickets().directory
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def put_lease(self, name: str, text: str) -> str:
        directory = self.root.leases(self.clock).directory
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path

    def put_history(self, text: str) -> str:
        os.makedirs(self.root.state_dir, exist_ok=True)
        with open(self.root.history().path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return self.root.history().path

    def test_a_record_that_is_not_a_ticket_is_listed_with_why_and_whether_it_is_held(self) -> None:
        self.put("0123456789ab.json", "not json")
        path = self.put("ba9876543210.json", "[]")
        hold_in_another_process(self, path)
        lines = self.lines()
        at = lines.index("unreadable records:")
        self.assertEqual(
            lines[at + 1 : at + 3],
            ["  ticket 0123456789ab is not JSON; dead", "  ticket ba9876543210 is not a ticket record; alive"],
        )

    def test_a_history_that_is_not_ours_is_listed_with_why_and_is_read_as_empty(self) -> None:
        for text, reason in (("not json", "is not JSON"), ("[]", "is not a history record")):
            with self.subTest(reason=reason):
                self.put_history(text)
                lines = self.lines()
                at = lines.index("unreadable records:")
                self.assertEqual(lines[at + 1], f"  history {reason}; read as empty")

    def test_the_json_lists_a_history_that_is_not_ours_after_the_tickets_by_its_path(self) -> None:
        self.put("0123456789ab.json", "not json")
        self.put_history("[]")
        listed = self.data()["unreadable"]
        self.assertEqual([tuple(item) for item in listed], [tuple(protocol.UNREADABLE_KEYS)] * 2)
        self.assertEqual(
            listed,
            [
                {"id": "0123456789ab", "alive": False, "reason": "is not JSON"},
                {"id": "state/history.json", "alive": False, "reason": "is not a history record"},
            ],
        )

    def test_a_ticket_file_named_history_is_not_taken_for_the_history(self) -> None:
        self.put("history.json", "not json")
        self.assertEqual(self.data()["unreadable"], [{"id": "history", "alive": False, "reason": "is not JSON"}])
        self.assertIn("  ticket history is not JSON; dead", self.lines())

    def test_a_record_that_is_not_a_lease_is_listed_with_why_and_the_sweep_is_said_to_leave_its_device(self) -> None:
        self.put_lease("claude-sim-0123456789ab.json", "not json")
        self.put_lease("claude-sim-ba9876543210.json", "[]")
        lines = self.lines()
        at = lines.index("unreadable records:")
        self.assertEqual(
            lines[at + 1 : at + 3],
            [
                "  lease claude-sim-0123456789ab is not JSON; the sweep leaves its device alone",
                "  lease claude-sim-ba9876543210 is not a lease record; the sweep leaves its device alone",
            ],
        )

    def test_the_json_lists_a_record_that_is_not_a_lease_after_the_history_by_its_path(self) -> None:
        self.put("0123456789ab.json", "not json")
        self.put_history("[]")
        self.put_lease("claude-sim-0123456789ab.json", "not json")
        listed = self.data()["unreadable"]
        self.assertEqual([tuple(item) for item in listed], [tuple(protocol.UNREADABLE_KEYS)] * 3)
        self.assertEqual(
            listed,
            [
                {"id": "0123456789ab", "alive": False, "reason": "is not JSON"},
                {"id": "state/history.json", "alive": False, "reason": "is not a history record"},
                {"id": "state/leases/claude-sim-0123456789ab.json", "alive": False, "reason": "is not JSON"},
            ],
        )

    def test_a_record_that_is_not_a_lease_is_no_lease_of_the_list_and_stays_as_it_is(self) -> None:
        path = self.put_lease("claude-sim-0123456789ab.json", "not json")
        self.text()
        self.assertEqual(self.data()["leases"], [])
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "not json")

    def test_the_name_of_a_record_that_is_not_a_lease_stays_on_its_line(self) -> None:
        self.put_lease("a\nb.json", "[]")
        self.assertIn("  lease a\\x0ab is not a lease record; the sweep leaves its device alone", self.lines())
        self.assertEqual(self.data()["unreadable"][0]["id"], "state/leases/a\nb.json")

    def test_a_status_over_a_history_that_is_not_ours_goes_on_and_writes_nothing(self) -> None:
        self.machine.cpu = (Measured(10),)
        first = self.enter(session="a")
        self.clock.advance(1)
        self.enter(session="b")
        path = self.put_history("not json")
        self.text()
        self.data()
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "not json")
        self.assertEqual([item["place"] for item in self.data()["queue"]], [1, 2])
        self.assertEqual(self.data()["queue"][0]["id"], first.record.id)

    def test_a_history_that_cannot_be_read_at_all_is_a_state_error_naming_the_file(self) -> None:
        os.makedirs(self.root.history().path)  # a directory where the record goes
        with self.assertRaisesRegex(StateError, "history.json"):
            self.text()

    def test_the_json_lists_the_same_two_with_their_reasons(self) -> None:
        self.put("0123456789ab.json", "not json")
        path = self.put("ba9876543210.json", "[]")
        hold_in_another_process(self, path)
        listed = self.data()["unreadable"]
        self.assertEqual([tuple(item) for item in listed], [tuple(protocol.UNREADABLE_KEYS)] * 2)
        self.assertEqual(
            listed,
            [
                {"id": "0123456789ab", "alive": False, "reason": "is not JSON"},
                {"id": "ba9876543210", "alive": True, "reason": "is not a ticket record"},
            ],
        )

    def test_a_run_waits_in_the_queue_beside_an_unreadable_record_and_is_listed(self) -> None:
        self.put("0123456789ab.json", "not json")
        mine = self.enter()
        self.assertEqual([item["id"] for item in self.data()["queue"]], [mine.record.id])

    def test_a_status_with_no_unreadable_record_has_no_such_section(self) -> None:
        self.enter()
        self.assertNotIn("unreadable records:", self.text())
        self.assertEqual(self.data()["unreadable"], [])


class DecisionTest(StatusCase):
    """After each decision the record names it and its reason, and the reading says the same."""

    def last_line(self) -> str:
        return self.lines()[-1]

    def test_a_wait_is_read_with_its_time_and_reason(self) -> None:
        self.root.decisions().write(LastDecision("wait", "all 3 run slots are held", None, EPOCH))
        self.assertEqual(self.last_line(), f"last decision: wait at {stamp(EPOCH)}: all 3 run slots are held")

    def test_an_admit_is_read_with_its_slot(self) -> None:
        self.root.decisions().write(LastDecision("admit", "the checks passed", 2, EPOCH))
        self.assertEqual(
            self.last_line(), f"last decision: admit at {stamp(EPOCH)} to slot 2: the checks passed"
        )

    def test_the_json_has_the_record_as_it_is_or_null(self) -> None:
        self.assertIsNone(self.data()["last_decision"])
        self.root.decisions().write(LastDecision("admit", "the checks passed", 2, EPOCH))
        self.assertEqual(
            self.data()["last_decision"],
            {"decision": "admit", "reason": "the checks passed", "slot": 2, "at": EPOCH},
        )

    def test_a_record_that_is_not_ours_is_a_state_error_naming_the_file(self) -> None:
        os.makedirs(self.root.state_dir)
        with open(self.root.decisions().path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        with self.assertRaisesRegex(StateError, "last-decision.json"):
            self.text()

    def check(self, decision: str, reason: str, slot: object, line: str) -> None:
        record = self.root.decisions().read()
        assert record is not None
        self.assertEqual((record.decision, record.reason, record.slot), (decision, reason, slot))
        self.assertEqual(self.last_line(), line)

    def test_the_decisions_the_leaf_writes_read_back_as_they_were_written(self) -> None:
        self.machine.cpu = (Measured(10),)
        ticket = self.enter()
        self.leaf().attempt(ticket)
        self.check("wait", BUSY, None, f"last decision: wait at {stamp(EPOCH)}: {BUSY}")
        self.machine.cpu = (Measured(90),)
        self.clock.advance(5)
        got = self.leaf().attempt(ticket)
        self.assertIsInstance(got, Admitted)
        self.addCleanup(close_quietly, got.fd)  # type: ignore[union-attr]
        self.check(
            "admit",
            "the checks passed",
            0,
            f"last decision: admit at {stamp(EPOCH + 5)} to slot 0: the checks passed",
        )


class JsonTest(StatusCase):
    def busy_root(self) -> Dict[str, Any]:
        """Three slots held, by a broker run and by the script, and three runs waiting, on a busy CPU."""
        self.start_run(session="holder")
        self.machine.cpu = (Measured(10),)
        self.clock.advance(100)
        self.script_holds(1, self.script_record(1, EPOCH + 10))
        self.script_holds(2, None)
        self.enter(session="a")
        self.clock.advance(1)
        self.enter(session="b", klass=protocol.CLASS_INTERACTIVE, kind="drive")
        self.clock.advance(1)
        self.enter(session="c")
        return self.data()

    def test_it_is_one_object_with_the_published_fields_in_order(self) -> None:
        data = self.busy_root()
        self.assertEqual(tuple(data), protocol.STATUS_KEYS)
        self.assertEqual(data["state_root"], self.root_path)
        self.assertEqual(data["family"], self.family)
        self.assertEqual(tuple(data["load"]), protocol.LOAD_KEYS)
        self.assertEqual(data["now"], EPOCH + 102)

    def test_it_lists_every_run_and_every_holder_the_text_lists(self) -> None:
        data = self.busy_root()
        text = self.text()
        for item in data["queue"]:
            with self.subTest(ticket=item["id"]):
                self.assertIn(f"ticket {item['id']}, {item['class']} {item['kind']}, session {item['session']}", text)
                self.assertIn(f"    cwd: {item['cwd']}", text)
                self.assertIn("    command: " + " ".join(item["command"]), text)
                self.assertIn(f"place {item['place']}: ", text)
                self.assertIn(f"    waits: {item['reason']}; ", text)
        for slot in data["slots"]:
            with self.subTest(slot=slot["slot"]):
                self.assertIn(f"  slot {slot['slot']}: ", text)
                if slot["owner"] is not None:
                    self.assertIn(f"    owner: {slot['owner']}", text)
                if slot["ticket"] is not None:
                    self.assertIn(f"held by ticket {slot['ticket']} ({slot['kind']})", text)
        self.assertEqual(text.count("  place "), len(data["queue"]))
        self.assertEqual(text.count("  slot "), len(data["slots"]))
        self.assertEqual(data["load"], {"cpu_idle_percent": 10, "memory_free_percent": 60})
        self.assertIn("load: CPU idle 10%, memory free 60%", text)

    def test_the_interactive_run_that_came_second_is_first_in_the_queue(self) -> None:
        data = self.busy_root()
        self.assertEqual([item["class"] for item in data["queue"]], ["interactive", "batch", "batch"])
        self.assertEqual({item["reason"] for item in data["queue"]}, {"all 3 run slots are held"})

    def test_it_is_plain_ascii_json_that_a_program_reads_back_whole(self) -> None:
        self.busy_root()
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock, as_json=True)
        self.assertIsInstance(json.loads(out.getvalue()), dict)
        self.assertTrue(out.getvalue().isascii(), "the JSON is ASCII, so no stream can fail to encode it")

    def test_the_fields_of_each_object_are_the_published_ones_in_their_order_and_no_others(self) -> None:
        # The published tuple decides the fields: reversed and one short, the objects follow it. The
        # last decision's `RECORD_KEYS` and a lease's `LEASE_KEYS` are left out, since the record's own
        # reader reads them too.
        self.busy_root()
        os.makedirs(self.root.tickets().directory, exist_ok=True)
        with open(os.path.join(self.root.tickets().directory, "0123456789ab.json"), "w", encoding="utf-8") as handle:
            handle.write("not json")
        found: Dict[str, Callable[[Dict[str, Any]], Dict[str, Any]]] = {
            "STATUS_KEYS": lambda data: data,
            "LOAD_KEYS": lambda data: data["load"],
            "SLOT_KEYS": lambda data: data["slots"][0],
            "QUEUE_KEYS": lambda data: data["queue"][0],
            "UNREADABLE_KEYS": lambda data: data["unreadable"][0],
        }
        for name, pick in found.items():
            with self.subTest(keys=name):
                changed = tuple(reversed(getattr(protocol, name)))[:-1]
                with mock.patch.object(protocol, name, changed):
                    self.assertEqual(tuple(pick(self.data())), changed)


class GateTest(StatusCase):
    @contextmanager
    def counting_the_gate(self) -> Iterator[List[int]]:
        entered: List[int] = []
        real = Family.gate

        @contextmanager
        def counting(family: Family) -> Iterator[None]:
            entered.append(1)
            with real(family):
                yield

        with mock.patch.object(Family, "gate", counting):
            yield entered

    def noting(self, owner: Type[object], name: str) -> List[bool]:
        """Notes whether the gate was held at each call of `owner.name`, which still runs."""
        real: Callable[..., object] = getattr(owner, name)
        notes: List[bool] = []

        def spy(instance: object, *args: object, **kwargs: object) -> object:
            notes.append(gate_is_held(self.root.family()))
            return real(instance, *args, **kwargs)

        patch = mock.patch.object(owner, name, spy)
        patch.start()
        self.addCleanup(patch.stop)
        return notes

    def test_everything_but_the_load_is_read_under_one_hold_of_the_gate(self) -> None:
        self.start_run()
        notes = {
            "probe_all": self.noting(Family, "probe_all"),
            "read_last_start": self.noting(Family, "read_last_start"),
            "read_owner": self.noting(Family, "read_owner"),
            "scan": self.noting(TicketStore, "scan"),
            "history": self.noting(HistoryStore, "read"),
            "decision": self.noting(DecisionStore, "read"),
        }
        with self.counting_the_gate() as entered:
            self.text()
        self.assertEqual(len(entered), 1, "the reading holds the gate once")
        for name, held in notes.items():
            with self.subTest(read=name):
                self.assertTrue(held, f"{name} was not called")
                self.assertTrue(all(held), f"{name} was called without the gate")

    def test_the_load_is_sampled_outside_the_gate(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        outside: List[bool] = []
        self.machine.inside_sample = lambda: outside.append(gate_is_held(self.root.family()))
        self.text()
        self.assertEqual(outside, [False])

    def test_the_reading_waits_for_the_gate_as_every_reader_of_the_record_does(self) -> None:
        family = self.root.family()
        done = threading.Event()
        starting = threading.Event()

        def read() -> None:
            starting.set()
            self.text()
            done.set()

        with family.gate():
            thread = threading.Thread(target=read, daemon=True)
            thread.start()
            self.assertTrue(starting.wait(5))
            self.assertFalse(done.wait(0.3), "the reading did not wait for the gate")
        self.assertTrue(done.wait(5))
        thread.join(5)

    def test_the_gate_is_let_go_when_the_reading_fails(self) -> None:
        os.makedirs(self.root.state_dir)
        with open(self.root.decisions().path, "w", encoding="utf-8") as handle:
            handle.write("not json")
        with self.assertRaises(StateError):
            self.text()
        self.assertFalse(gate_is_held(self.root.family()))


if __name__ == "__main__":
    unittest.main()
