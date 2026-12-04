"""The conformance cases of a ticket that names a device or needs no slot: what the queue's section of
`PROTOCOL.md` says of it, against the broker's code.

`test_conformance` holds the readers of the file, `QUEUE_DEVICE_RULES` of `conformance` the sentences that these
cases drive, and the reasons and the lines that they read out of the file; `NegativeControlTest` shows that a
change to any of them is found. The state is made as runs make it, on a state root in a scratch directory, with a
fake clock and machine, and other runs holding slots as real processes.

- `HeldDeviceCase`: when a device is held, and what a ticket for one waits for.
- `NoPlaceCase`: that a ticket for a held device and one that needs no slot are in no place of the order, and
  what that leaves the other tickets and the status.
- `ClearedCase`: what a ticket that needs no slot is cleared by, and what it takes.
- `UnplacedLinesCase`: the two lines of a ticket in no place, and the reasons of the file's table.
"""

from __future__ import annotations

import dataclasses
import io
import json
import os
from typing import Optional

from broker import protocol
from broker.leaf import Admitted, Cleared, TakeTimeLeaf, Waiting
from broker.leases import Lease
from broker.policy import Measured
from broker.stateroot import open_root
from broker.status import status
from broker.tests.support import hold_in_another_process
from broker.tests.test_conformance import APPLICANT, ConformanceCase, Docs
from broker.tickets import Applicant, Ticket
from broker.waiter import GaveUp, Timing, Waiter

CORES = 12
DEVICE = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
BOOT = ("xcrun", "simctl", "bootstatus", DEVICE, "-b")
ATTACH = dataclasses.replace(
    APPLICANT,
    klass=protocol.CLASS_INTERACTIVE,
    kind=protocol.KIND_STARTUP,
    session="attacher",
    command=BOOT,
    device=DEVICE,
)
BOOTED = dataclasses.replace(ATTACH, needs_slot=False)
HELD_BY_A_LEASE = "that a lease keeps"
BEING_STARTED = "that a ticket with a slot is starting"
ENDED = "has reached its deadline"


def reason(phrase: str, **values: object) -> str:
    """The reason the file's table gives where its "When" cell holds `phrase`, with its values written in."""
    return Docs.client_reason(phrase).format(**values)


class DeviceCase(ConformanceCase):
    """A state root on a scratch directory, whose leaf waits for the root's leases."""

    def setUp(self) -> None:
        super().setUp()
        self.root = open_root(os.path.join(self.dir, "root"), CORES)
        self.leases = self.root.leases(self.clock)
        os.makedirs(os.path.dirname(self.root.config.family), exist_ok=True)

    def device_leaf(self) -> TakeTimeLeaf:
        return self.root.leaf(self.machine, self.clock)

    def hold_slots(self, *slots: int) -> None:
        """Other runs, real processes, holding these slots of the root's family."""
        family = self.root.config.family
        for slot in slots:
            hold_in_another_process(self, family if slot == 0 else f"{family}.{slot}")

    def keep(self, deadline: int, session: str = "holder", device: str = DEVICE) -> Lease:
        """The lease of an attach by another session, which ends at `deadline`."""
        lease = Lease(device, "b" * 12, session, "/work", BOOT, deadline, protocol.DISPOSITION_SHUTDOWN)
        self.leases.write(lease)
        return lease

    def release(self, deadline: int) -> Lease:
        """A release record, which no session holds, which ends at `deadline`."""
        record = Lease(DEVICE, "", "", "", (), deadline, protocol.DISPOSITION_SHUTDOWN)
        self.leases.write(record)
        return record

    def clear(self, lease: Lease) -> None:
        """A sweep's end of a lease or a release record: its record is cleared."""
        self.assertTrue(self.leases.clear(lease))

    def waiting(self, got: object) -> Waiting:
        self.assertIsInstance(got, Waiting)
        assert isinstance(got, Waiting)
        return got

    def cleared(self, got: object) -> Cleared:
        self.assertIsInstance(got, Cleared)
        assert isinstance(got, Cleared)
        return got

    def ticket_of(self, leaf: TakeTimeLeaf, applicant: Applicant) -> Ticket:
        return self.enter(leaf, applicant)

    def data(self) -> dict:  # type: ignore[type-arg]
        out = io.StringIO()
        status(self.root, out, self.machine, self.clock, as_json=True)
        loaded = json.loads(out.getvalue())
        assert isinstance(loaded, dict)
        return loaded


class HeldDeviceCase(DeviceCase):
    """Item "The queue", when a device is held: a lease, a ticket that starts it, a release record."""

    def test_a_ticket_waits_for_the_device_it_names_as_well_as_for_its_place(self) -> None:
        deadline = self.clock.now() + 600
        lease = self.keep(deadline)
        leaf = self.device_leaf()
        ticket = self.enter(leaf, ATTACH)
        self.assertEqual(
            self.waiting(leaf.attempt(ticket)).reason, reason(HELD_BY_A_LEASE, session="holder", deadline=deadline)
        )
        self.clear(lease)
        self.assertIsInstance(self.attempt(leaf, ticket), Admitted)  # its place, and the slot

    def test_a_ticket_whose_device_is_free_waits_for_nothing_the_device_does(self) -> None:
        self.keep(self.clock.now() + 600, device="8A4E1D07-5B3C-4F96-A2D8-0C7B9E6F3A15")
        self.assertIsInstance(self.attempt(self.device_leaf(), self.enter(self.device_leaf(), ATTACH)), Admitted)

    def test_a_lease_holds_its_device_to_its_deadline_and_until_a_sweep_has_carried_out_its_end(self) -> None:
        deadline = self.clock.now() + 600
        lease = self.keep(deadline)
        leaf = self.device_leaf()
        ticket = self.enter(leaf, BOOTED)
        self.clock.advance(599)
        self.assertEqual(
            self.waiting(leaf.attempt(ticket)).reason, reason(HELD_BY_A_LEASE, session="holder", deadline=deadline)
        )
        self.clock.advance(1)  # the deadline has come, and no sweep has carried out the end of the lease
        self.assertEqual(self.waiting(leaf.attempt(ticket)).reason, reason(ENDED))
        self.clock.advance(3600)
        self.assertEqual(self.waiting(leaf.attempt(ticket)).reason, reason(ENDED))
        self.clear(lease)
        self.cleared(leaf.attempt(ticket))

    def test_a_ticket_that_has_its_slot_and_names_the_device_is_starting_it_and_holds_it(self) -> None:
        leaf = self.device_leaf()
        starter = self.enter(leaf, dataclasses.replace(ATTACH, session="starter"))
        self.assertIsInstance(self.attempt(leaf, starter), Admitted)
        second = self.enter(leaf, dataclasses.replace(BOOTED, session="second"))
        self.assertEqual(self.waiting(leaf.attempt(second)).reason, reason(BEING_STARTED, session="starter"))

    def test_a_ticket_that_waits_for_its_slot_holds_nothing_for_the_device_is_not_yet_being_started(self) -> None:
        self.hold_slots(0, 1, 2)
        leaf = self.device_leaf()
        first = self.enter(leaf, dataclasses.replace(ATTACH, session="first"))
        self.assertIsInstance(leaf.attempt(first), Waiting)  # every slot is held
        second = self.enter(leaf, dataclasses.replace(BOOTED, session="second"))
        self.cleared(leaf.attempt(second))

    def test_a_release_record_holds_its_device_from_its_deadline_until_a_sweep_has_shut_it_down(self) -> None:
        deadline = self.clock.now() + 1800
        record = self.release(deadline)
        leaf = self.device_leaf()
        ticket = self.enter(leaf, BOOTED)
        self.clock.advance(1800)
        self.assertEqual(self.waiting(leaf.attempt(ticket)).reason, reason(ENDED))
        self.clear(record)  # the sweep has shut the device down, and cleared the record
        self.cleared(leaf.attempt(ticket))

    def test_a_release_record_whose_deadline_has_not_come_holds_nothing_for_the_next_attach_takes_it_over(self) -> None:
        self.release(self.clock.now() + 1)
        leaf = self.device_leaf()
        self.cleared(leaf.attempt(self.enter(leaf, BOOTED)))


class NoPlaceCase(DeviceCase):
    """Item "The queue", the place of a ticket that waits for a held device or needs no slot."""

    def blocked(self, leaf: TakeTimeLeaf) -> Ticket:
        """An attach that arrived first, waiting for a device that a lease keeps."""
        self.keep(self.clock.now() + 600)
        ticket = self.enter(leaf, ATTACH)
        self.assertIsNone(self.waiting(leaf.attempt(ticket)).place)
        self.clock.advance(1)
        return ticket

    def test_a_ticket_for_a_held_device_is_in_no_place_of_the_order_and_has_no_estimate(self) -> None:
        leaf = self.device_leaf()
        got = self.waiting(leaf.attempt(self.blocked(leaf)))
        self.assertEqual((got.place, got.estimate, got.overdue), (None, None, False))

    def test_it_waits_for_the_holder_alone_whatever_the_slots_the_settle_time_and_the_cpu_are(self) -> None:
        self.hold_slots(0, 1, 2)
        self.machine.cpu = (Measured(0),)
        leaf = self.device_leaf()
        ticket = self.blocked(leaf)
        want = self.waiting(leaf.attempt(ticket)).reason
        self.assertEqual(want, reason(HELD_BY_A_LEASE, session="holder", deadline=self.clock.now() + 599))
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertFalse(os.path.exists(self.root.config.family + ".last-start"))

    def test_it_takes_no_sample_and_no_slot_with_every_slot_free_and_the_cpu_idle(self) -> None:
        leaf = self.device_leaf()
        ticket = self.blocked(leaf)
        self.assertIsInstance(leaf.attempt(ticket), Waiting)
        self.assertEqual(self.machine.cpu_calls, 0)
        self.assertEqual(self.root.family().list_holders(), [])

    def test_every_other_ticket_is_placed_estimated_and_admitted_as_if_it_were_not_there(self) -> None:
        leaf = self.device_leaf()
        self.blocked(leaf)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch"))
        self.assertIsInstance(self.attempt(leaf, batch), Admitted)  # a slot is free, and the attach is not first

    def test_the_place_and_the_estimate_of_the_others_do_not_count_it(self) -> None:
        self.hold_slots(0, 1, 2)
        leaf = self.device_leaf()
        self.blocked(leaf)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch"))
        got = self.waiting(leaf.attempt(batch))
        self.assertEqual(got.place, 1)

    def test_it_keeps_what_its_arrival_gives_it_and_is_in_the_order_again_when_its_device_is_free(self) -> None:
        self.hold_slots(0, 1, 2)
        leaf = self.device_leaf()
        attach = self.blocked(leaf)  # arrived first, and interactive
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch"))
        self.assertEqual(self.waiting(leaf.attempt(batch)).place, 1)
        for lease in self.leases.read().held:
            self.clear(lease)
        self.assertEqual(self.waiting(leaf.attempt(attach)).place, 1)
        self.assertEqual(self.waiting(leaf.attempt(batch)).place, 2)

    def test_a_ticket_that_needs_no_slot_is_in_no_place_of_the_order_and_takes_none_from_the_others(self) -> None:
        self.hold_slots(0, 1, 2)
        leaf = self.device_leaf()
        quiet = self.enter(leaf, BOOTED)
        self.clock.advance(1)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch"))
        self.assertEqual(self.waiting(leaf.attempt(batch)).place, 1)
        self.cleared(leaf.attempt(quiet))

    def test_the_status_lists_the_tickets_in_no_place_after_those_that_are_the_oldest_first(self) -> None:
        self.hold_slots(0, 1, 2)
        leaf = self.device_leaf()
        deadline = self.clock.now() + 600
        self.keep(deadline)
        older = self.enter(leaf, ATTACH)
        self.clock.advance(1)
        newer = self.enter(leaf, dataclasses.replace(ATTACH, session="newer"))
        self.clock.advance(1)
        batch = self.enter(leaf, dataclasses.replace(APPLICANT, session="batch"))
        queue = self.data()[protocol.STATUS_QUEUE]
        self.assertEqual(
            [(item[protocol.TICKET_ID], item[protocol.QUEUE_PLACE]) for item in queue],
            [(batch.record.id, 1), (older.record.id, None), (newer.record.id, None)],
        )
        self.assertEqual([item[protocol.QUEUE_ESTIMATE] for item in queue[1:]], [None, None])
        self.assertEqual(
            queue[1][protocol.QUEUE_REASON], reason(HELD_BY_A_LEASE, session="holder", deadline=deadline)
        )


class ClearedCase(DeviceCase):
    """Item "The queue", a ticket that needs no slot: cleared at its first poll with its device free."""

    def test_it_is_cleared_whatever_the_slots_the_settle_time_and_the_cpu_are(self) -> None:
        self.hold_slots(0, 1, 2)
        self.machine.cpu = (Measured(0),)
        family = self.root.config.family
        with open(family + ".last-start", "w", encoding="utf-8") as handle:
            handle.write(f"{self.clock.now()}\n")  # a run started this second
        leaf = self.device_leaf()
        ticket = self.enter(leaf, BOOTED)
        got = self.cleared(leaf.attempt(ticket))
        self.assertEqual(got.ticket.record.id, ticket.record.id)
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_it_takes_no_slot_and_no_grant_history_last_start_or_owner_record_is_written_for_it(self) -> None:
        leaf = self.device_leaf()
        ticket = self.enter(leaf, BOOTED)
        self.cleared(leaf.attempt(ticket))
        family = self.root.config.family
        self.assertEqual(self.root.family().list_holders(), [])
        self.assertEqual([os.path.exists(family + suffix) for suffix in (".last-start", ".owner")], [False, False])
        self.assertEqual(self.root.history().read().grants, ())
        self.assertIsNone(self.root.decisions().read())
        (seen,) = [found for found in self.root.tickets().scan() if found.id == ticket.record.id]
        self.assertEqual((seen.record.slot, seen.record.granted), (None, None))  # type: ignore[union-attr]

    def test_it_is_cleared_at_the_first_poll_after_its_device_is_free(self) -> None:
        lease = self.keep(self.clock.now() + 600)
        leaf = self.device_leaf()
        ticket = self.enter(leaf, BOOTED)
        self.assertIsInstance(leaf.attempt(ticket), Waiting)
        self.clock.advance(1)
        self.clear(lease)
        self.assertIsInstance(leaf.attempt(ticket), Cleared)


class UnplacedLinesCase(DeviceCase):
    """Item "Lines on stderr": a ticket in no place says two lines at its first attempt, and no holders."""

    def waiter(self, leaf: TakeTimeLeaf, timing: Timing) -> "tuple[Waiter, io.StringIO]":
        err = io.StringIO()
        return Waiter(leaf, self.clock, err, timing), err

    def test_a_ticket_in_no_place_prints_the_files_two_lines_in_place_of_the_waiting_line(self) -> None:
        self.hold_slots(0, 1, 2)
        deadline = self.clock.now() + 600
        self.keep(deadline)
        waiter, err = self.waiter(self.device_leaf(), Timing(10, 10, 0))
        got = waiter.wait(BOOTED)
        self.assertEqual(got, GaveUp(10, reason(HELD_BY_A_LEASE, session="holder", deadline=deadline)))
        (name,) = os.listdir(self.root.tickets().directory)
        identifier = name[: -len(protocol.TICKET_SUFFIX)]
        waiting_line = Docs.client_line("in place of the waiting line")
        ticket_line = Docs.client_line("in place of the line of its place")
        _, _, gave_up = Docs.waiting_lines()
        self.assertEqual(
            err.getvalue().splitlines(),
            [
                waiting_line.format(reason=got.reason),
                ticket_line.format(id=identifier),
                gave_up.format(waited=10, reason=got.reason),
            ],
        )

    def test_the_reasons_of_the_table_are_the_ones_a_ticket_in_no_place_gives_the_status(self) -> None:
        deadline = self.clock.now() + 600
        lease = self.keep(deadline)
        leaf = self.device_leaf()
        self.enter(leaf, BOOTED)
        (item,) = self.data()[protocol.STATUS_QUEUE]
        self.assertEqual(item[protocol.QUEUE_REASON], reason(HELD_BY_A_LEASE, session="holder", deadline=deadline))
        self.clear(lease)
        (item,) = self.data()[protocol.STATUS_QUEUE]
        self.assertEqual(item[protocol.QUEUE_REASON], Docs.next_poll())

    def test_a_ticket_that_needs_a_slot_and_waits_for_the_device_gives_the_same_lines(self) -> None:
        self.hold_slots(0, 1, 2)
        deadline: Optional[int] = self.clock.now() + 600
        assert deadline is not None
        self.keep(deadline)
        waiter, err = self.waiter(self.device_leaf(), Timing(10, 10, 0))
        waiter.wait(ATTACH)
        self.assertEqual(len(err.getvalue().splitlines()), 3)  # no holders of slots are listed
