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
- `LeaseStatusCase`: the sentences of "The status object" that name a lease: the order they are listed
  in, when they are read, that the verb changes none, and the records of the leases directory that
  are listed as unreadable.
- `LeaseSweepCase`: the sentences of "The sweep" that name a lease, on the real lease store: what a
  live lease keeps, what one that is not live gets deleted for and cleared by, what a lease that
  changed or cannot be read keeps, and the order the sweep reads the records, the leases and the time in.
"""

from __future__ import annotations

import dataclasses
import io
import json
import os
import re
import subprocess
import unittest
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure
from broker.errors import StateError
from broker.leases import Lease, LeaseReading, LeaseStore
from broker.policy import Device
from broker.stateroot import open_root
from broker.status import status
from broker.sweep import Outcome, Sweep
from broker.tests.support import (
    EPOCH,
    FakeClock,
    FakeMachine,
    gate_is_held,
    hold_in_another_process,
    scratch_dir,
    stop_process,
)
from broker.tests.test_conformance import Docs
from broker.tests.test_conformance_sweep import reason_with
from broker.tests.test_leases import WatchedClock
from broker.tests.test_sweep import SweepCase
from broker.tickets import TicketStore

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
        self.assertEqual(list(self.record()), Docs.lease_fields(protocol.DISPOSITION_DELETE))
        self.assertEqual(self.record()["device"], DEVICE)

    def test_the_table_gives_a_lease_of_a_shutdown_every_field_and_a_lease_of_a_delete_all_but_the_boot_time(self) -> None:
        self.assertEqual(Docs.lease_fields(protocol.DISPOSITION_SHUTDOWN), Docs.fields(Docs.LEASE))
        self.assertEqual(
            [name for name in Docs.fields(Docs.LEASE) if name not in Docs.lease_fields(protocol.DISPOSITION_DELETE)],
            [protocol.LEASE_BOOTED_AT],
        )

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
        record = {**dataclasses.asdict(read), "command": list(read.command)}
        self.assertEqual({key: record[key] for key in Docs.lease_fields(read.disposition)}, example)

    def test_a_record_that_is_not_the_files_form_is_listed_as_none_and_is_no_lease(self) -> None:
        example = Docs.lease_example()
        name = example["device"]
        forms = {
            "not JSON": "not json",
            "a field left out": json.dumps({key: value for key, value in example.items() if key != "cwd"}),
            "one field more": json.dumps({**example, "extra": 1}),
            "a field of the other disposition": json.dumps({**example, protocol.LEASE_BOOTED_AT: ""}),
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


class LeaseStatusCase(LeaseCase):
    """The sentences of "The status object" that name a lease, on the real lease store."""

    TITLE = "The status object"
    LEASE_TABLE = 3
    UNREADABLE_TABLE = 4

    def setUp(self) -> None:
        super().setUp()
        self.machine = FakeMachine(clock=self.clock, sample_seconds=0)

    def data(self) -> Dict[str, Any]:
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock, as_json=True)
        data: Dict[str, Any] = json.loads(out.getvalue())
        return data

    def kept(self) -> Dict[str, bytes]:
        """The leases directory as it is: each record's bytes, by the name of its file."""
        found: Dict[str, bytes] = {}
        for name in sorted(os.listdir(self.store.directory)):
            with open(os.path.join(self.store.directory, name), "rb") as handle:
                found[name] = handle.read()
        return found

    def test_the_leases_are_listed_in_the_order_of_the_devices_names_with_the_fields_of_a_lease(self) -> None:
        # A device whose name another's begins with comes after it by name, and before it by file name:
        # a `-` sorts before the `.json` that ends the shorter name.
        names = [DEVICE, DEVICE + "-2", devices.device_name("0123456789aa")]
        for name in names:
            self.store.write(self.lease(name, EPOCH + CAP + len(name)))
        data = self.data()
        listed = data[protocol.STATUS_LEASES]
        self.assertEqual([item[protocol.LEASE_DEVICE] for item in listed], sorted(names))
        self.assertNotEqual(sorted(names), sorted(names, key=lambda name: name + protocol.LEASE_SUFFIX))
        for item in listed:
            self.assertEqual(list(item), Docs.fields(self.TITLE, self.LEASE_TABLE))
        self.assertEqual(
            [item[protocol.LEASE_DEADLINE] for item in listed], [EPOCH + CAP + len(name) for name in sorted(names)]
        )

    def test_the_times_of_the_leases_are_read_against_the_time_of_the_reading(self) -> None:
        self.store.write(self.lease(deadline=EPOCH + 100))
        self.clock.advance(100)  # the deadline is the epoch second the record says, whatever the time is
        data = self.data()
        (leased,) = data[protocol.STATUS_LEASES]
        self.assertEqual((data[protocol.STATUS_NOW], leased[protocol.LEASE_DEADLINE]), (EPOCH + 100, EPOCH + 100))

    def test_the_leases_are_read_after_the_gate_is_let_go_and_take_no_lock(self) -> None:
        self.store.write(self.lease())
        gate: List[bool] = []
        real = LeaseStore.read

        def noting(store: LeaseStore) -> LeaseReading:
            gate.append(gate_is_held(self.root.family()))
            return real(store)

        hold_in_another_process(self, self.store.lock_path)  # a change that is under way
        with mock.patch.object(LeaseStore, "read", noting):
            listed = self.data()[protocol.STATUS_LEASES]
        self.assertEqual(([item[protocol.LEASE_DEVICE] for item in listed], gate), ([DEVICE], [False]))

    def test_the_verb_changes_no_lease(self) -> None:
        self.store.write(self.lease())
        self.store.write(self.lease(devices.device_name("0123456789aa"), EPOCH - 5))  # not live: a sweep would clear it
        self.put("not json", devices.device_name("0123456789ab"))
        before = self.kept()
        self.data()
        self.clock.advance(CAP)
        self.data()
        self.assertEqual(self.kept(), before)

    def test_the_unreadable_records_are_the_tickets_then_the_history_then_the_leases_and_none_is_alive_but_a_ticket_that_is_held(
        self,
    ) -> None:
        tickets = self.root.tickets().directory
        os.makedirs(tickets)
        os.makedirs(self.root.state_dir, exist_ok=True)
        paths = {
            "ticket": os.path.join(tickets, "0a1b2c3d4e5f.json"),
            "history": self.root.history().path,
        }
        for path in paths.values():
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("not json")
        self.put("not json")
        for path in (paths["history"], self.record_path()):  # a process that holds a flock on a record that no flock owns
            hold_in_another_process(self, path)
        (form,) = [
            v for v in Docs.values(self.TITLE, protocol.TICKET_ID, self.UNREADABLE_TABLE) if "{name}" in v and "/" in v
        ]
        listed = self.data()[protocol.STATUS_UNREADABLE]
        self.assertEqual(
            [item[protocol.TICKET_ID] for item in listed],
            ["0a1b2c3d4e5f", protocol.UNREADABLE_HISTORY, form.format(name=DEVICE)],
        )
        self.assertEqual([item[protocol.UNREADABLE_ALIVE] for item in listed], [False, False, False])
        for item in listed:
            self.assertEqual(list(item), Docs.fields(self.TITLE, self.UNREADABLE_TABLE))

    def test_a_record_that_is_no_lease_is_not_listed_among_the_leases(self) -> None:
        self.put("not json")
        self.assertEqual(self.data()[protocol.STATUS_LEASES], [])


def made_lease(device: str, ticket: str, deadline: int) -> Lease:
    return Lease(
        device=device,
        ticket=ticket,
        session="session-1",
        cwd="/work/app",
        command=("xcrun", "simctl", "create"),
        deadline=deadline,
        disposition=protocol.DISPOSITION_DELETE,
    )


class LeaseSweepCase(SweepCase):
    """What the sweep does with a lease: the sentences of "The sweep" that name one, on the real store."""

    def setUp(self) -> None:
        super().setUp()
        self.store = self.root.leases(self.clock)

    def sweep(self, wait: int = 0, ended: Optional[str] = None) -> Outcome:
        return Sweep(
            self.root, self.clock, [self.emulators, self.sims], self.store, scratch_parent=self.parent
        ).run(wait, ended)

    def leased(self, seconds: int) -> Tuple[str, Device, Lease]:
        """A dead ticket, its simulator, and a lease on the simulator that runs `seconds` from now."""
        ticket = self.ticket()
        device = self.sim(ticket)
        made = made_lease(device.name, ticket, self.clock.now() + seconds)
        self.store.write(made)
        return ticket, device, made

    def lease_path(self, device: str) -> str:
        return os.path.join(self.store.directory, device + protocol.LEASE_SUFFIX)

    # What a lease keeps and what it is deleted for ---------------------------------------------

    def test_a_device_whose_ticket_is_dead_is_kept_with_its_record_and_its_scratch_directory_while_its_lease_is_live(self) -> None:
        ticket, device, _ = self.leased(CAP)
        scratch = self.scratch(ticket)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))
        self.assertEqual((self.deletions(), len(self.store.read().held)), ([], 1))

    def test_a_ticket_that_a_lease_names_is_not_retired_though_its_device_is_gone(self) -> None:
        ticket, _, _ = self.leased(CAP)
        scratch = self.scratch(ticket)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))

    def test_the_device_of_a_lease_that_is_not_live_is_deleted_for_the_files_reason_and_its_lease_and_ticket_end(self) -> None:
        ticket, device, _ = self.leased(60)
        scratch = self.scratch(ticket)
        self.clock.advance(60)  # the deadline itself: a lease is not live at it
        self.assertEqual(self.sweep().code, 0)
        (line,) = self.deletions()
        self.assertEqual(
            (line["device"], line["reason"], line["result"]), (device.name, reason_with("lease past its deadline"), "deleted")
        )
        self.assertEqual((self.sims.devices, self.store.read(), self.records()), ([], LeaseReading((), ()), []))
        self.assertFalse(os.path.isdir(scratch))

    def test_the_reason_of_a_lease_that_the_end_of_a_drive_made_due_is_the_files_for_the_end_of_a_drive(self) -> None:
        _, device, _ = self.leased(CAP)
        self.assertIsNotNone(self.store.mark_due(device.name))
        self.assertEqual(self.sweep(ended=device.name).code, 0)
        (line,) = self.deletions()
        self.assertEqual(line["reason"], reason_with("drive end"))
        self.assertEqual(self.store.read(), LeaseReading((), ()))

    def test_a_lease_that_was_made_due_gives_the_reason_of_its_deadline_to_a_sweep_that_is_not_the_end_of_its_drive(self) -> None:
        _, device, _ = self.leased(CAP)
        self.store.mark_due(device.name)
        self.sweep()
        self.assertEqual([line["reason"] for line in self.deletions()], [reason_with("lease past its deadline")])

    def test_a_renewal_before_the_deadline_keeps_the_device_past_the_deadline_it_had(self) -> None:
        _, device, _ = self.leased(CAP)
        self.clock.advance(CAP - 100)
        renewed = self.store.renew(device.name, CAP)
        assert renewed is not None
        self.clock.advance(100)  # the first deadline
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.deletions()), ([device], []))
        self.clock.advance(CAP - 100)  # the renewed one
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.devices, [])

    def test_a_lease_never_deletes_a_device_without_the_prefix_or_the_device_another_lease_names(self) -> None:
        ticket, device, _ = self.leased(60)
        _, kept, _ = self.leased(CAP)
        user = Device(protocol.TOOL_SIMCTL, "my-own-phone", ("UDID-USER",))
        self.sims.add(user)
        self.store.write(made_lease(user.name, ticket, self.clock.now() + 60))
        self.clock.advance(60)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual(sorted(listed.name for listed in self.sims.devices), sorted([kept.name, user.name]))

    # What a lease that changed or cannot be read keeps -------------------------------------------

    def test_a_lease_that_changed_after_the_sweep_read_it_keeps_its_device_and_the_sweep_says_so(self) -> None:
        ticket, device, _ = self.leased(60)
        scratch = self.scratch(ticket)

        def renewed_just_before_the_deadline_and_the_sweeps_time_comes_after() -> None:
            self.clock.advance(59)
            self.assertIsNotNone(self.store.renew(device.name, CAP))
            self.clock.advance(2)

        self.sims.during_list = renewed_just_before_the_deadline_and_the_sweeps_time_comes_after
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual((self.sims.deleted(), self.sims.devices), ([], [device]))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("was not the record the sweep read"))
        self.assertIn(device.name, line["detail"])
        self.assertEqual([lease.deadline for lease in self.store.read().held], [EPOCH + 59 + CAP])
        self.assertEqual((self.records(), os.path.isdir(scratch)), ([ticket], True))

    def test_a_renewal_that_comes_after_the_sweep_has_read_the_lease_again_finds_it_past_its_deadline(self) -> None:
        _, device, _ = self.leased(60)
        self.clock.advance(60)
        renewals: List[Optional[Lease]] = []
        self.sims.during_delete = lambda deleted: renewals.append(self.store.renew(deleted.name, CAP))
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((renewals, self.sims.deleted(), self.sims.devices), ([None], [device.name], []))
        self.assertEqual(self.store.read(), LeaseReading((), ()))

    def test_a_lease_is_read_again_with_the_lease_lock_held_so_a_lock_that_is_held_stops_the_sweep(self) -> None:
        self.leased(60)
        self.clock.advance(60)
        os.makedirs(os.path.dirname(self.store.lock_path), exist_ok=True)
        hold_in_another_process(self, self.store.lock_path)
        outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + sum(protocol.SWEEP_STEPS))
        self.assertEqual(self.sims.deleted(), [])
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("could not go on"))
        self.assertIn(self.store.lock_path, line["detail"])

    def test_a_device_whose_lease_cannot_be_read_is_left_with_its_ticket_and_the_sweep_logs_it(self) -> None:
        ticket = self.ticket()
        device = self.sim(ticket)
        scratch = self.scratch(ticket)
        os.makedirs(self.store.directory)
        with open(self.lease_path(device.name), "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.records(), os.path.isdir(scratch)), ([device], [ticket], True))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("cannot be read"))
        self.assertIn(device.name, line["detail"])
        self.sims.devices.clear()  # the device goes, and the record that cannot be read is still neither cleared nor retired
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.records(), os.path.exists(self.lease_path(device.name))), ([ticket], True))

    # What a lease that is not live is cleared by -------------------------------------------------

    def test_a_lease_that_is_not_live_is_cleared_once_its_device_is_gone_and_before_its_ticket_is_retired(self) -> None:
        self.leased(60)
        self.clock.advance(60)
        order: List[str] = []
        real_clear, real_remove = self.store.clear, TicketStore.remove_dead

        def clear(lease: Lease) -> bool:
            order.append("lease")
            return real_clear(lease)

        def remove_dead(store: TicketStore, identifier: str) -> bool:
            order.append("ticket")
            return real_remove(store, identifier)

        with mock.patch.object(self.store, "clear", clear), mock.patch.object(TicketStore, "remove_dead", remove_dead):
            self.assertEqual(self.sweep().code, 0)
        self.assertEqual(order, ["lease", "ticket"])
        self.assertEqual((self.store.read(), self.records()), (LeaseReading((), ()), []))

    def test_a_lease_whose_device_is_not_in_the_latest_listing_is_cleared_whether_or_not_the_sweep_deleted_it(self) -> None:
        self.leased(60)
        self.sims.devices.clear()
        self.clock.advance(60)
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.deleted(), self.store.read(), self.records()), ([], LeaseReading((), ()), []))

    def test_a_lease_that_is_live_is_not_cleared_though_its_device_is_not_listed(self) -> None:
        self.leased(60)
        self.sims.devices.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual(len(self.store.read().held), 1)

    def test_a_lease_whose_device_is_still_listed_is_not_cleared_so_the_deletion_that_failed_is_tried_again(self) -> None:
        _, device, _ = self.leased(60)
        self.clock.advance(60)
        self.sims.deletion_failures[device.name] = Failure("exit status 1", False)
        self.assertEqual(self.sweep().code, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(len(self.store.read().held), 1)
        self.sims.deletion_failures.clear()
        self.assertEqual(self.sweep().code, 0)
        self.assertEqual((self.sims.devices, self.store.read()), ([], LeaseReading((), ())))

    def test_a_lease_is_cleared_only_when_it_is_still_the_record_the_sweep_read(self) -> None:
        _, device, _ = self.leased(60)
        self.clock.advance(60)
        real = self.store.clear

        def changed_then_cleared(lease: Lease) -> bool:
            with open(self.lease_path(device.name), "w", encoding="utf-8") as handle:
                handle.write(json.dumps({**dataclasses.asdict(lease), "deadline": lease.deadline + 1}))
            return real(lease)

        with mock.patch.object(self.store, "clear", changed_then_cleared):
            outcome = self.sweep()
        self.assertEqual(outcome.code, protocol.EXIT_SWEEP + protocol.STEP_REMOVALS)
        self.assertTrue(os.path.exists(self.lease_path(device.name)))
        (line,) = self.notes()
        self.assertEqual(line["event"], Docs.event("or a lease's"))
        self.assertIn(device.name, line["detail"])

    # The order of its reads -------------------------------------------------------------------

    def test_the_records_are_read_then_the_leases_then_the_listing_and_then_the_time(self) -> None:
        self.leased(CAP)
        events: List[str] = []
        real_scan, real_read, real_now = TicketStore.scan, self.store.read, self.clock.now

        def scan(store: TicketStore) -> Any:
            events.append("records")
            return real_scan(store)

        def read() -> LeaseReading:
            events.append("leases")
            return real_read()

        def now() -> int:
            events.append("time")
            return real_now()

        self.sims.during_list = lambda: events.append("listing")
        with mock.patch.object(TicketStore, "scan", scan), mock.patch.object(self.store, "read", read), mock.patch.object(
            self.clock, "now", now
        ):
            self.sweep()
        start = events.index("records")
        self.assertEqual(events[start : start + 4], ["records", "leases", "listing", "time"])


if __name__ == "__main__":
    unittest.main()
