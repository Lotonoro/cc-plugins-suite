"""The take-time leaf: one admission attempt, which is the I/O around the policy core.

A run enters the queue by making its ticket (`enter`) and then attempts again and again with it.
Under the gate an attempt stamps its ticket with the time of the poll, reads the family's records,
the tickets and the history, and calls the core. When the core asks for a sample it takes one,
inside the gate, and calls the core again; only the first ticket in the order is asked, so one
sample serves every waiter. On an admit it takes the lowest free broker slot, grants the ticket the
slot and writes the records. It decides nothing itself, so a new admission rule is an edit to the
core alone.

The slot is taken in the process that waited, and the descriptor that holds its flock goes to the
caller with the ticket's. A take that finds no slot, though the checks passed, is a wait like any
other (check 5 of LOCK-PROTOCOL.md section 3): the process that failed is the one that keeps
waiting, and its ticket stays first.

A ticket can name the device it is for, and then the core is told which devices are held: by a lease,
which holds its device to its deadline, and by a ticket that has its slot and so is starting the device.
A ticket that needs no slot is cleared when the core admits it, and takes none: no grant, no history, no
last start and no owner record are written for it, since they are the slot's. The leases are read only
when a ticket that waits names a device, so a root whose leases cannot be read still runs what names none.

A call that gives up keeps the place of its ticket (`keep_place`), and a ticket that is made takes the place of a call
that gave up, when the session, the project, the class and the kind are the same: it arrives when that ticket did, or the
timeout before it is made if that is later, which is what the order and the history read. Both are done inside a hold of
the gate, and a ticket takes its place in the hold that makes it. A leaf given no places keeps none and takes none. The
places only advise: a ticket is made as if there were none when they cannot be used, and the caller is told.

The records are written in this order, all inside the one hold of the gate: the ticket's grant, the
history's, the decision, then the family's `.last-start`, then the slot's owner record, which is the
order LOCK-PROTOCOL.md section 2.3 gives for the two the script reads. A failure after the take
closes the descriptor first, so a broken record never leaves a slot held by a run that will not
start. Only the ticket that is first writes the last decision, at each wait: the others read it.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Sequence, Union

from broker import protocol
from broker.clock import Clock, local_stamp
from broker.decisions import DecisionStore, LastDecision
from broker.errors import StateError
from broker.family import Family
from broker.history import History, HistoryStore
from broker.leases import Lease, LeaseStore
from broker.machine import MachineAdapter
from broker.places import Place, PlaceStore
from broker.policy import (
    Grant,
    Holder,
    Holding,
    Queue,
    Queued,
    Rules,
    Standing,
    Verdict,
    decide,
    device_held,
    standing,
    take_failed,
)
from broker.tickets import Applicant, Seen, Ticket, TicketRecord, TicketStore

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Admitted:
    """The slot taken, and the descriptor holding its flock: the caller closes it or hands it on.

    `ticket` is the run's ticket as granted, with its own descriptor, which the caller keeps for as
    long as the run lasts.
    """

    slot: int
    fd: int
    ticket: Ticket


@dataclass(frozen=True)
class Cleared:
    """The checks passed for a ticket that needs no slot: it took none, and keeps its ticket.

    `ticket` is the run's ticket, with its own descriptor, which the caller keeps for as long as the run
    lasts and then closes.
    """

    ticket: Ticket


@dataclass(frozen=True)
class Waiting:
    """The reason the run waits, its ticket's place in the queue and its estimate: seconds, or None.

    `overdue` is true when the estimate is 0 because the holder that frees first is late, and no
    slot is free. A ticket that waits for a device that is held has no place, and no estimate; `holding`
    is then what holds the device.
    """

    reason: str
    place: Optional[int]
    estimate: Optional[int]
    overdue: bool = False
    holding: Optional[Holding] = None


Attempt = Union[Admitted, Cleared, Waiting]


def owner_record(applicant: Applicant, slot: int, at: int) -> str:
    """The one-line owner record, with nothing quoted or escaped, as the script writes it."""
    return protocol.OWNER_RECORD.format(
        pid=applicant.pid,
        slot=slot,
        cwd=applicant.cwd,
        started=local_stamp(at),
        command=" ".join(applicant.command),
    )


def devices_held(seen: Sequence[Seen], leases: Sequence[Lease], now: int) -> Dict[str, Holding]:
    """The devices that something holds, by the device's name, and what holds each.

    A live ticket that has its slot and names a device is starting it, and holds it, for its session and to
    no deadline. A lease holds its device to its deadline, for its session, and has ended once the deadline
    has come, while its record is there for a sweep to carry out the end of. A release record has no session:
    it holds nothing while it is live, for the next attach takes it over, and holds its device from its
    deadline until a sweep has shut the device down and cleared it. The lease is what a device is said to be
    held by when a ticket that is starting it is there too.
    """
    held: Dict[str, Holding] = {}
    for found in seen:
        record = found.record
        if found.alive and isinstance(record, TicketRecord) and record.device is not None:
            if record.slot is not None and record.granted is not None:
                held[record.device] = Holding(record.session)
    for lease in leases:
        live = lease.is_live(now)
        if lease.is_release and live:
            continue
        held[lease.device] = Holding(lease.session, lease.deadline, ended=not live)
    return held


def queue_of(
    seen: Sequence[Seen], history: History, held: Sequence[bool], now: int, leases: Sequence[Lease] = ()
) -> Queue:
    """What the core reads of the records: the live, readable tickets that wait, for each slot a ticket
    holds how long it has held it, and the devices that are held.

    A ticket that is dead or cannot be read is not in it. A ticket that needs no slot is, for the core
    puts it in no place of the order and admits it when its device is free. A slot held with no ticket of
    the broker's holding it is held by the script. The core reads each waiting ticket's latest poll, and puts
    a ticket that has not polled for a while in no place of the order.
    """
    waiting: List[Queued] = []
    holders: Dict[int, Holder] = {}
    for found in seen:
        record = found.record
        if not found.alive or not isinstance(record, TicketRecord):
            continue
        if record.slot is None or record.granted is None:
            waiting.append(
                Queued(
                    record.id,
                    record.klass,
                    record.kind,
                    record.session,
                    record.project,
                    record.arrived,
                    record.polled,
                    record.device,
                    record.needs_slot,
                )
            )
        elif record.slot < len(held):
            holders[record.slot] = Holder(record.kind, max(0, now - record.granted), record.id)
    return Queue(tuple(waiting), history.grants, holders, history.runs, devices_held(seen, leases, now))


def _device_awaited(seen: Sequence[Seen]) -> bool:
    """Whether a live ticket that has no slot yet names a device: the leases matter to a ticket like that."""
    return any(
        found.alive
        and isinstance(found.record, TicketRecord)
        and found.record.device is not None
        and (found.record.slot is None or found.record.granted is None)
        for found in seen
    )


class TakeTimeLeaf:
    """One admission attempt at a time, on the family it is given.

    The family is the one source of the slot count and the window: the core's rules take both from
    it, with the two settings that are the core's alone. A leaf given no `leases` knows of no lease:
    no device it is asked about is held by one. A leaf given no `places` keeps none and takes none.
    """

    def __init__(
        self,
        family: Family,
        settle_seconds: int,
        min_idle_percent: int,
        machine: MachineAdapter,
        clock: Clock,
        decisions: DecisionStore,
        tickets: TicketStore,
        history: HistoryStore,
        leases: Optional[LeaseStore] = None,
        places: Optional[PlaceStore] = None,
    ) -> None:
        self.family = family
        self.rules = Rules(
            slots=family.slots,
            window=family.window,
            settle_seconds=settle_seconds,
            min_idle_percent=min_idle_percent,
        )
        self.machine = machine
        self.clock = clock
        self.decisions = decisions
        self.tickets = tickets
        self.history = history
        self.leases = leases
        self.places = places

    def enter(self, applicant: Applicant, place_not_taken: Optional[Callable[[StateError], None]] = None) -> Ticket:
        """Makes the applicant's ticket, which puts it in the queue, blocking only on the gate.

        The ticket arrives when it is made, unless a live place has the applicant's session, project, class and kind:
        it then arrives when the ticket of the call that kept the place did, or `TIMEOUT_SECONDS` before it is made if
        that is later, since no wait lasts longer, and the place is gone, all in the one hold of the gate that makes the
        ticket. A place taken by a ticket that then cannot be made is lost with it, as the call that fails is one its
        caller runs again.

        The places only advise. When they cannot be read, or the place cannot be taken out of them, no place is taken
        and the ticket arrives when it is made; the failure is given to `place_not_taken`, if there is one, once the gate
        is let go. The callback runs before the ticket is returned, so it only notes the failure: a callback that failed
        would leave a ticket that nobody holds, and what the caller says of the failure is said once it holds the ticket.

        The caller keeps the ticket's descriptor open for as long as the run waits or runs, and
        closes it, or hands it to the run's wrapper, as the run ends.
        """
        failure: Optional[StateError] = None
        with self.family.gate():
            now = self.clock.now()
            arrived = None
            if self.places is not None:
                try:
                    kept = self.places.take(applicant.session, applicant.project, applicant.klass, applicant.kind, now)
                except StateError as err:
                    logger.debug("[LEAF] no place was taken: %s", err)
                    failure = err
                else:
                    if kept is not None:
                        arrived = max(kept, now - protocol.TIMEOUT_SECONDS)
            ticket = self.tickets.create(applicant, now, arrived)
        if failure is not None and place_not_taken is not None:
            place_not_taken(failure)
        return ticket

    def keep_place(self, ticket: Ticket) -> None:
        """Keeps the place of the ticket of a call that gave up, blocking only on the gate.

        The place has the ticket's session, project, class, kind and arrival, and is kept for `PLACE_GRACE_SECONDS`
        from the second it is kept, which is read once the gate is held, for the ticket of the call that is run again
        to take. The ticket stays as it is, and the caller lets it go. A leaf given no places keeps none. A
        `StateError` says the places cannot be read or written: the places only advise, and the caller goes on without.
        """
        if self.places is None:
            return
        record = ticket.record
        with self.family.gate():
            now = self.clock.now()
            place = Place(
                record.session,
                record.project,
                record.klass,
                record.kind,
                record.arrived,
                now + protocol.PLACE_GRACE_SECONDS,
            )
            self.places.keep(place, now)

    def attempt(self, ticket: Ticket) -> Attempt:
        """Makes one attempt for the ticket, blocking only on the gate.

        The attempt is the poll of the ticket's client: it stamps the ticket with the time before it
        reads any record, so the ticket is never passed over at its own poll, and a ticket whose
        client has stopped polling is. A ticket that needs a slot is admitted with one; a ticket that
        needs none is cleared, and takes nothing.
        """
        with self.family.gate():
            held = self.family.probe_all()
            last_start = self.family.read_last_start()
            now = self.clock.now()
            ticket = self.tickets.record_poll(ticket, now)
            seen = self.tickets.scan()
            queue = queue_of(seen, self.history.read(), held, now, self._leases_read(seen))
            me = ticket.record.id
            first_waits_for = self._first_waits_for()
            decision = decide(self.rules, held, last_start, now, queue, me, None, first_waits_for)
            if decision.verdict is Verdict.SAMPLE:
                sample = self.machine.cpu_idle()
                decision = decide(self.rules, held, last_start, now, queue, me, sample, first_waits_for)
            position = standing(self.rules, held, queue, me, now)
            if decision.verdict is Verdict.ADMIT:
                if not ticket.record.needs_slot:
                    return self._clear(ticket)
                return self._admit(ticket, decision.reason, position)
            return self._wait(decision.reason, position, device_held(queue, me))

    def finish(self, ticket: Ticket, seconds: int) -> None:
        """Records that the run `ticket` was granted lasted `seconds`, blocking only on the gate."""
        with self.family.gate():
            self.history.add_run(ticket.record.kind, seconds)

    def _leases_read(self, seen: Sequence[Seen]) -> Sequence[Lease]:
        """The leases, when a ticket that waits names a device and the leaf has leases to read; else none."""
        if self.leases is None or not _device_awaited(seen):
            return ()
        return self.leases.read().held

    def _first_waits_for(self) -> Optional[str]:
        """What the last decision says the first ticket waits for, when it is a wait.

        The first ticket writes the decision at each wait, so a record that is not ours is
        replaced at its next one, and a ticket that only reads it quotes nothing meanwhile.
        """
        try:
            last = self.decisions.read()
        except StateError as err:
            logger.debug("[LEAF] no last decision to quote: %s", err)
            return None
        if last is None or last.decision != protocol.DECISION_WAIT:
            return None
        return last.reason

    def _admit(self, ticket: Ticket, reason: str, position: Standing) -> Attempt:
        taken = self.family.take_lowest_free()
        if taken is None:
            logger.debug("[LEAF] the checks passed and no broker slot could be locked")
            return self._wait(take_failed(self.rules).reason, position)
        slot, fd = taken
        try:
            at = self.clock.now()
            granted = self.tickets.record_grant(ticket, slot, at)
            record = granted.record
            self.history.add_grant(Grant(at, record.klass, record.project, record.session, record.arrived))
            self.decisions.write(LastDecision(protocol.DECISION_ADMIT, reason, slot, at))
            self.family.write_last_start(at)
            self.family.write_owner(slot, owner_record(ticket.applicant, slot, at))
        except BaseException:
            os.close(fd)
            raise
        logger.debug("[LEAF] admitted to slot %s", slot)
        return Admitted(slot, fd, granted)

    def _clear(self, ticket: Ticket) -> Cleared:
        logger.debug("[LEAF] cleared, with no slot taken")
        return Cleared(ticket)

    def _wait(self, reason: str, position: Standing, holding: Optional[Holding] = None) -> Waiting:
        if position.place == 1:
            self.decisions.write(LastDecision(protocol.DECISION_WAIT, reason, None, self.clock.now()))
        logger.debug("[LEAF] waiting at place %s: %s", position.place, reason)
        return Waiting(reason, position.place, position.estimate, position.overdue, holding)
