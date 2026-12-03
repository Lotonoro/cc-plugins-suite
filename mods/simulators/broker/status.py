"""The status verb: the slots, the queue, the leases and the load of a state root, as one picture.

Everything the family, the tickets, the history and the last decision hold is read under one hold of
the gate, so the picture is one moment of the queue and no reader of it sees a record half written.
The load is sampled before that, outside the gate, since a sample takes a second and nothing but
the first waiter's own may hold the gate for one. The leases are read after it, with no lock: they
are no part of the queue, and a lease's record is replaced whole, so a reader sees the old or the
new. The reasons and the estimates are the core's, applied as the first waiter would apply them to
the sample taken here: the verb decides nothing and writes nothing, so it changes no waiter's place.

The text and the JSON are both rendered from one `Report`, so they say the same things. The JSON is
the contract (`PROTOCOL.md`): each of its objects has the fields of the published `protocol.*_KEYS`
tuple, in its order, and no others. The text is for a person, and writes any control character of a
command or a directory as an escape, so that a ticket stays within its lines.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Dict, List, Mapping, Optional, TextIO, Tuple

from broker import protocol
from broker.clock import Clock, epoch_of_stamp, local_stamp
from broker.decisions import LastDecision
from broker.history import History
from broker.leaf import queue_of
from broker.leases import Lease, LeaseReading, UnreadableLease
from broker.machine import MachineAdapter
from broker.policy import Measured, Queue, Sample, explain
from broker.stateroot import Root
from broker.tickets import Seen, TicketRecord, Unreadable

# The code points a stream or a reader of lines may not be handed as they are, as (first, last): the
# control characters, the line and paragraph separators Unicode adds to them, and the surrogates that
# stand for the bytes of a name that were not UTF-8.
_UNPRINTABLE = ((0x00, 0x1F), (0x7F, 0x9F), (0x2028, 0x2029), (0xD800, 0xDFFF))
# The time an owner record says its run started: the stamp after ` started=`, up to the next space.
_STARTED = re.compile(r" started=([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?= |$)")


@dataclass(frozen=True)
class Reading:
    """What the one hold of the gate read."""

    held: Tuple[bool, ...]
    last_start: Optional[int]
    now: int
    seen: Tuple[Seen, ...]
    history: History
    last: Optional[LastDecision]
    owners: Mapping[int, Optional[str]]  # the owner record of each slot that is held


@dataclass(frozen=True)
class Load:
    """The idle CPU and the free memory, in percent; None for a reading that could not be made."""

    cpu: Optional[int]
    memory: Optional[int]


@dataclass(frozen=True)
class SlotReport:
    """A slot: free, held by a run of the broker's (its ticket and kind), or held by the script."""

    slot: int
    holder: str  # one of protocol.HOLDERS
    ticket: Optional[str]
    kind: Optional[str]
    seconds: Optional[int]  # how long the holder has held it, where that is known
    owner: Optional[str]  # the slot's owner record, where there is one


@dataclass(frozen=True)
class TicketReport:
    """A waiting run: its record, its place (None when it is in no place of the order: its client has
    stopped polling, which `passed_over` says, or it waits for a held device or needs no slot), what it waits
    for, its estimate in seconds, and whether that estimate is of a holder that is late."""

    record: TicketRecord
    place: Optional[int]
    reason: str
    estimate: Optional[int]
    overdue: bool
    passed_over: bool = False


@dataclass(frozen=True)
class UnreadableReport:
    """A record in the tickets directory that is no ticket, and whether a process holds its flock."""

    id: str
    alive: bool
    reason: str


@dataclass(frozen=True)
class Report:
    """What the status says; `history` is why the history was read as empty, when it was."""

    root: str
    family: str
    now: int
    load: Load
    slots: Tuple[SlotReport, ...]
    queue: Tuple[TicketReport, ...]
    leases: Tuple[Lease, ...]
    unreadable: Tuple[UnreadableReport, ...]
    history: Optional[str]
    unreadable_leases: Tuple[UnreadableLease, ...]
    last: Optional[LastDecision]


def status(root: Root, out: TextIO, machine: MachineAdapter, clock: Clock, as_json: bool = False) -> None:
    """Prints the state root's status, as text or as the JSON object `PROTOCOL.md` describes."""
    cpu = machine.cpu_idle()
    memory = machine.memory_free()
    reading = _read(root, clock)
    report = _report(root, reading, root.leases(clock).read(), cpu, memory)
    out.write(_json(report) if as_json else _text(report))


def _read(root: Root, clock: Clock) -> Reading:
    family = root.family()
    with family.gate():
        held = family.probe_all()
        return Reading(
            held=held,
            last_start=family.read_last_start(),
            now=clock.now(),
            seen=tuple(root.tickets().scan()),
            history=root.history().read(),
            last=root.decisions().read(),
            owners={slot: family.read_owner(slot) for slot, taken in enumerate(held) if taken},
        )


def _percent(sample: Sample) -> Optional[int]:
    return sample.value if isinstance(sample, Measured) else None


def _report(root: Root, reading: Reading, leases: LeaseReading, cpu: Sample, memory: Sample) -> Report:
    queue = queue_of(reading.seen, reading.history, reading.held, reading.now, leases.held)
    records = {found.id: found.record for found in reading.seen if isinstance(found.record, TicketRecord)}
    rows = explain(root.rules(), reading.held, reading.last_start, reading.now, queue, cpu)
    return Report(
        root=root.path,
        family=root.config.family,
        now=reading.now,
        load=Load(_percent(cpu), _percent(memory)),
        slots=_slots(reading, queue),
        queue=tuple(
            TicketReport(records[row.ticket.id], row.place, row.reason, row.estimate, row.overdue, row.passed_over)
            for row in rows
        ),
        leases=leases.held,
        unreadable=tuple(
            UnreadableReport(found.id, found.alive, found.record.reason)
            for found in reading.seen
            if isinstance(found.record, Unreadable)
        ),
        history=reading.history.unreadable,
        unreadable_leases=leases.unreadable,
        last=reading.last,
    )


def _slots(reading: Reading, queue: Queue) -> Tuple[SlotReport, ...]:
    """Each slot of the window: free, or held by the broker's ticket that names it, or else by the script."""
    slots: List[SlotReport] = []
    for slot, taken in enumerate(reading.held):
        if not taken:
            slots.append(SlotReport(slot, protocol.HOLDER_FREE, None, None, None, None))
            continue
        owner = _owner(reading.owners.get(slot))
        holder = queue.holders.get(slot)
        if holder is not None:
            slots.append(SlotReport(slot, protocol.HOLDER_BROKER, holder.ticket, holder.kind, holder.seconds, owner))
        else:
            slots.append(SlotReport(slot, protocol.HOLDER_SCRIPT, None, None, _held_for(owner, reading.now), owner))
    return tuple(slots)


def _owner(record: Optional[str]) -> Optional[str]:
    """The owner record without its line end, or None when the slot has none to show."""
    return (record or "").rstrip("\n") or None


def _held_for(owner: Optional[str], now: int) -> Optional[int]:
    """The seconds since the start an owner record states, or None when it states none."""
    found = _STARTED.search(owner or "")
    started = epoch_of_stamp(found.group(1)) if found else None
    return None if started is None else max(0, now - started)


def _object(keys: Tuple[str, ...], values: Mapping[str, object]) -> Dict[str, object]:
    """The JSON object whose fields are the published `keys`, in their order, with the report's `values`."""
    return {key: values[key] for key in keys}


def _json(report: Report) -> str:
    unreadable = list(report.unreadable)
    if report.history is not None:
        unreadable.append(UnreadableReport(protocol.UNREADABLE_HISTORY, False, report.history))
    unreadable.extend(
        UnreadableReport(protocol.UNREADABLE_LEASE.format(name=record.name), False, record.reason)
        for record in report.unreadable_leases
    )
    last = report.last
    data = _object(
        protocol.STATUS_KEYS,
        {
            protocol.STATUS_ROOT: report.root,
            protocol.STATUS_FAMILY: report.family,
            protocol.STATUS_NOW: report.now,
            protocol.STATUS_LOAD: _object(
                protocol.LOAD_KEYS, {protocol.LOAD_CPU: report.load.cpu, protocol.LOAD_MEMORY: report.load.memory}
            ),
            protocol.STATUS_SLOTS: [
                _object(
                    protocol.SLOT_KEYS,
                    {
                        protocol.SLOT_NUMBER: slot.slot,
                        protocol.SLOT_HOLDER: slot.holder,
                        protocol.SLOT_TICKET: slot.ticket,
                        protocol.SLOT_KIND: slot.kind,
                        protocol.SLOT_SECONDS: slot.seconds,
                        protocol.SLOT_OWNER: slot.owner,
                    },
                )
                for slot in report.slots
            ],
            protocol.STATUS_QUEUE: [
                _object(
                    protocol.QUEUE_KEYS,
                    {
                        protocol.TICKET_ID: item.record.id,
                        protocol.TICKET_CLASS: item.record.klass,
                        protocol.TICKET_KIND: item.record.kind,
                        protocol.TICKET_SESSION: item.record.session,
                        protocol.TICKET_PROJECT: item.record.project,
                        protocol.TICKET_CWD: item.record.cwd,
                        protocol.TICKET_COMMAND: list(item.record.command),
                        protocol.TICKET_ARRIVED: item.record.arrived,
                        protocol.QUEUE_PLACE: item.place,
                        protocol.QUEUE_REASON: item.reason,
                        protocol.QUEUE_ESTIMATE: item.estimate,
                        protocol.QUEUE_OVERDUE: item.overdue,
                    },
                )
                for item in report.queue
            ],
            protocol.STATUS_LEASES: [
                _object(
                    protocol.LEASE_KEYS,
                    {
                        protocol.LEASE_DEVICE: lease.device,
                        protocol.LEASE_TICKET: lease.ticket,
                        protocol.LEASE_SESSION: lease.session,
                        protocol.LEASE_CWD: lease.cwd,
                        protocol.LEASE_COMMAND: list(lease.command),
                        protocol.LEASE_DEADLINE: lease.deadline,
                        protocol.LEASE_DISPOSITION: lease.disposition,
                    },
                )
                for lease in report.leases
            ],
            protocol.STATUS_UNREADABLE: [
                _object(
                    protocol.UNREADABLE_KEYS,
                    {
                        protocol.TICKET_ID: item.id,
                        protocol.UNREADABLE_ALIVE: item.alive,
                        protocol.UNREADABLE_REASON: item.reason,
                    },
                )
                for item in unreadable
            ],
            protocol.STATUS_DECISION: None
            if last is None
            else _object(
                protocol.RECORD_KEYS,
                {
                    protocol.RECORD_DECISION: last.decision,
                    protocol.RECORD_REASON: last.reason,
                    protocol.RECORD_SLOT: last.slot,
                    protocol.RECORD_AT: last.at,
                },
            ),
        },
    )
    return json.dumps(data, indent=2) + "\n"


def _escaped(char: str) -> str:
    code = ord(char)
    if not any(first <= code <= last for first, last in _UNPRINTABLE):
        return char
    return f"\\x{code:02x}" if code < 0x100 else f"\\u{code:04x}"


def _plain(text: str) -> str:
    """The text with each character a line may not carry written as an escape: `\\x0a`, `\\udc80`."""
    return "".join(_escaped(char) for char in text)


def _text(report: Report) -> str:
    lines = [
        f"state root: {_plain(report.root)}",
        f"family: {_plain(report.family)}",
        _load_line(report.load),
        "slots:",
    ]
    for slot in report.slots:
        lines.extend(_slot_lines(slot))
    lines.extend(_queue_lines(report))
    lines.extend(_lease_lines(report))
    if report.unreadable or report.history is not None or report.unreadable_leases:
        lines.append("unreadable records:")
        for item in report.unreadable:
            lines.append(f"  ticket {_plain(item.id)} {_plain(item.reason)}; {'alive' if item.alive else 'dead'}")
        if report.history is not None:
            lines.append(f"  history {_plain(report.history)}; read as empty")
        for record in report.unreadable_leases:
            lines.append(f"  lease {_plain(record.name)} {_plain(record.reason)}; the sweep leaves its device alone")
    lines.append(_decision_line(report.last))
    return "\n".join(lines) + "\n"


def _load_line(load: Load) -> str:
    cpu = "not measured" if load.cpu is None else f"{load.cpu}%"
    memory = "not measured" if load.memory is None else f"{load.memory}%"
    return f"load: CPU idle {cpu}, memory free {memory}"


def _slot_lines(slot: SlotReport) -> List[str]:
    if slot.holder == protocol.HOLDER_FREE:
        return [f"  slot {slot.slot}: free"]
    if slot.holder == protocol.HOLDER_BROKER:
        who = f"ticket {_plain(slot.ticket or '')} ({_plain(slot.kind or '')})"
    else:
        who = protocol.HOLDER_SCRIPT
    held_for = "" if slot.seconds is None else f" for {protocol.duration_text(slot.seconds)}"
    lines = [f"  slot {slot.slot}: held by {who}{held_for}"]
    if slot.owner is not None:
        lines.append(f"    owner: {_plain(slot.owner)}")
    return lines


def _queue_lines(report: Report) -> List[str]:
    if not report.queue:
        return ["queue: empty"]
    lines = [f"queue: {len(report.queue)} waiting"]
    for item in report.queue:
        record = item.record
        if item.place is not None:
            where = f"place {item.place}"
        else:
            where = "passed over" if item.passed_over else "no place"
        lines.append(
            f"  {where}: ticket {record.id}, {record.klass} {_plain(record.kind)}, "
            f"session {_plain(record.session)}, project {_plain(record.project)}, "
            f"waiting {protocol.duration_text(max(0, report.now - record.arrived))}"
        )
        lines.append(f"    cwd: {_plain(record.cwd)}")
        lines.append(f"    command: {_plain(' '.join(record.command))}")
        if item.place is None:
            lines.append(f"    waits: {item.reason}")
        else:
            lines.append(f"    waits: {item.reason}; {protocol.estimate_text(item.estimate, item.overdue)}")
    return lines


def _lease_lines(report: Report) -> List[str]:
    if not report.leases:
        return ["leases: none"]
    lines = [f"leases: {len(report.leases)}"]
    for lease in report.leases:
        if lease.is_live(report.now):
            when = f"ends in {protocol.duration_text(lease.deadline - report.now)}"
        else:
            when = f"ended {protocol.duration_text(report.now - lease.deadline)} ago"
        if lease.is_release:  # no session holds it, and it has no run to show
            lines.append(
                f"  lease {lease.device}: {when}, released, held by no session, disposition {lease.disposition}"
            )
            continue
        lines.append(
            f"  lease {lease.device}: {when}, ticket {_plain(lease.ticket)}, "
            f"session {_plain(lease.session)}, disposition {lease.disposition}"
        )
        lines.append(f"    cwd: {_plain(lease.cwd)}")
        lines.append(f"    command: {_plain(' '.join(lease.command))}")
    return lines


def _decision_line(record: Optional[LastDecision]) -> str:
    if record is None:
        return "last decision: none recorded yet"
    where = f" to slot {record.slot}" if record.slot is not None else ""
    return f"last decision: {record.decision} at {local_stamp(record.at)}{where}: {record.reason}"
