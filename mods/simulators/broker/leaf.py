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
from typing import Dict, List, Optional, Sequence, Union

from broker import protocol
from broker.clock import Clock, local_stamp
from broker.decisions import DecisionStore, LastDecision
from broker.errors import StateError
from broker.family import Family
from broker.history import History, HistoryStore
from broker.machine import MachineAdapter
from broker.policy import Grant, Holder, Queue, Queued, Rules, Standing, Verdict, decide, standing, take_failed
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
class Waiting:
    """The reason the run waits, its ticket's place in the queue and its estimate: seconds, or None.

    `overdue` is true when the estimate is 0 because the holder that frees first is late, and no
    slot is free.
    """

    reason: str
    place: int
    estimate: Optional[int]
    overdue: bool = False


Attempt = Union[Admitted, Waiting]


def owner_record(applicant: Applicant, slot: int, at: int) -> str:
    """The one-line owner record, with nothing quoted or escaped, as the script writes it."""
    return protocol.OWNER_RECORD.format(
        pid=applicant.pid,
        slot=slot,
        cwd=applicant.cwd,
        started=local_stamp(at),
        command=" ".join(applicant.command),
    )


def queue_of(seen: Sequence[Seen], history: History, held: Sequence[bool], now: int) -> Queue:
    """What the core reads of the records: the live, readable tickets that wait for a slot, and
    for each slot a ticket holds, how long it has held it.

    A ticket that is dead or cannot be read is not in it, and a ticket that needs no slot does not
    wait for one. A slot held with no ticket of the broker's holding it is held by the script. The
    core reads each waiting ticket's latest poll, and puts a ticket that has not polled for a while
    in no place of the order.
    """
    waiting: List[Queued] = []
    holders: Dict[int, Holder] = {}
    for found in seen:
        record = found.record
        if not found.alive or not isinstance(record, TicketRecord):
            continue
        if record.slot is None or record.granted is None:
            if record.needs_slot:
                waiting.append(
                    Queued(
                        record.id, record.klass, record.kind, record.session, record.project, record.arrived, record.polled
                    )
                )
        elif record.slot < len(held):
            holders[record.slot] = Holder(record.kind, max(0, now - record.granted), record.id)
    return Queue(tuple(waiting), history.grants, holders, history.runs)


class TakeTimeLeaf:
    """One admission attempt at a time, on the family it is given.

    The family is the one source of the slot count and the window: the core's rules take both from
    it, with the two settings that are the core's alone.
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

    def enter(self, applicant: Applicant) -> Ticket:
        """Makes the applicant's ticket, which puts it in the queue, blocking only on the gate.

        The caller keeps the ticket's descriptor open for as long as the run waits or runs, and
        closes it, or hands it to the run's wrapper, as the run ends.
        """
        with self.family.gate():
            return self.tickets.create(applicant, self.clock.now())

    def attempt(self, ticket: Ticket) -> Attempt:
        """Makes one attempt for the ticket, which needs a slot, blocking only on the gate.

        The attempt is the poll of the ticket's client: it stamps the ticket with the time before it
        reads any record, so the ticket is never passed over at its own poll, and a ticket whose
        client has stopped polling is.
        """
        with self.family.gate():
            held = self.family.probe_all()
            last_start = self.family.read_last_start()
            now = self.clock.now()
            ticket = self.tickets.record_poll(ticket, now)
            queue = queue_of(self.tickets.scan(), self.history.read(), held, now)
            me = ticket.record.id
            first_waits_for = self._first_waits_for()
            decision = decide(self.rules, held, last_start, now, queue, me, None, first_waits_for)
            if decision.verdict is Verdict.SAMPLE:
                sample = self.machine.cpu_idle()
                decision = decide(self.rules, held, last_start, now, queue, me, sample, first_waits_for)
            position = standing(self.rules, held, queue, me, now)
            if decision.verdict is Verdict.ADMIT:
                return self._admit(ticket, decision.reason, position)
            return self._wait(decision.reason, position)

    def finish(self, ticket: Ticket, seconds: int) -> None:
        """Records that the run `ticket` was granted lasted `seconds`, blocking only on the gate."""
        with self.family.gate():
            self.history.add_run(ticket.record.kind, seconds)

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

    def _wait(self, reason: str, position: Standing) -> Waiting:
        if position.place == 1:
            self.decisions.write(LastDecision(protocol.DECISION_WAIT, reason, None, self.clock.now()))
        logger.debug("[LEAF] waiting at place %s: %s", position.place, reason)
        return Waiting(reason, position.place, position.estimate, position.overdue)
