"""Tickets: the record a run waits as, and the flock that keeps it alive.

A ticket is one JSON record in the state directory's `tickets` directory, named by its identifier
(`PROTOCOL.md` gives its fields). The process that made it holds an exclusive flock on the record
for as long as the ticket lives, and hands it to the run's wrapper, so the ticket lives while the
client or the command does. A ticket whose flock nobody holds is dead. A record is the evidence of
what a dead ticket's run owned, so it stays after the ticket dies, and only `remove_dead` removes
it: the sweep calls that once the run's device is gone.

Making a ticket takes three steps in this order, so that no reader ever sees a ticket whose flock
is not yet held, and so takes it for dead: the record is written under a temporary name that
readers skip, its flock is taken, and only then is it renamed into place. The flock follows the
open file, not the name, so the rename leaves it held. The record is not replaced afterwards, which
would leave the flock on a file that has no name: the time of each poll and the grant are written
into the same file through the maker's own descriptor.

Whoever makes, reads, polls or grants tickets holds the family's gate, so a reader never sees a
record half written. A reader probes a ticket's flock shared, as many readers may, so one probe
never makes another see a dead ticket as held.
"""

from __future__ import annotations

import dataclasses
import fcntl
import json
import logging
import os
import re
import secrets
from dataclasses import dataclass
from typing import Callable, List, Optional, Sequence, Tuple, Union

from broker import protocol
from broker.errors import StateError
from broker.forms import is_whole

logger = logging.getLogger(__name__)

_IDENTIFIER = re.compile(r"[0-9a-f]{%d}" % protocol.TICKET_ID_DIGITS)
_MODE = 0o666  # before the umask, as the other records are made
_ATTEMPTS = 8  # the fresh identifiers tried before a store gives up on a free one

NOT_JSON = "is not JSON"
NOT_A_TICKET = "is not a ticket record"


@dataclass(frozen=True)
class Applicant:
    """The run asking for a slot: what its owner record names, and what its ticket records."""

    pid: int
    cwd: str
    command: Sequence[str]
    session: str
    project: str
    klass: str  # protocol.CLASS_INTERACTIVE or protocol.CLASS_BATCH
    kind: str
    device: Optional[str] = None
    needs_slot: bool = True


@dataclass(frozen=True)
class TicketRecord:
    """A ticket as its record says it; `arrived` is the second it was made, or the arrival of the place it took, and
    `polled` is the time of its client's latest poll, which is the second it was made until the first. `slot` and
    `granted` are None until the ticket is granted."""

    id: str
    klass: str
    kind: str
    session: str
    project: str
    cwd: str
    command: Tuple[str, ...]
    device: Optional[str]
    needs_slot: bool
    arrived: int
    polled: int
    slot: Optional[int]
    granted: Optional[int]


@dataclass(frozen=True)
class Ticket:
    """A ticket its maker holds: the record as the maker knows it, the descriptor with the flock,
    and the applicant it was made for."""

    record: TicketRecord
    fd: int
    path: str
    applicant: Applicant


@dataclass(frozen=True)
class Unreadable:
    """A record that cannot be read as a ticket, and why: the clause that follows its identifier."""

    reason: str


@dataclass(frozen=True)
class Seen:
    """A record in the directory: its identifier, whether its flock is held, and what it says."""

    id: str
    alive: bool
    record: Union[TicketRecord, Unreadable]


def _random_identifier() -> str:
    return secrets.token_hex(protocol.TICKET_ID_DIGITS // 2)


def _text(record: TicketRecord) -> str:
    return (
        json.dumps(
            {
                protocol.TICKET_ID: record.id,
                protocol.TICKET_CLASS: record.klass,
                protocol.TICKET_KIND: record.kind,
                protocol.TICKET_SESSION: record.session,
                protocol.TICKET_PROJECT: record.project,
                protocol.TICKET_CWD: record.cwd,
                protocol.TICKET_COMMAND: list(record.command),
                protocol.TICKET_DEVICE: record.device,
                protocol.TICKET_NEEDS_SLOT: record.needs_slot,
                protocol.TICKET_ARRIVED: record.arrived,
                protocol.TICKET_POLLED: record.polled,
                protocol.TICKET_SLOT: record.slot,
                protocol.TICKET_GRANTED: record.granted,
            }
        )
        + "\n"
    )


def _write_all(fd: int, data: bytes) -> None:
    """Writes `data` from the start of the file, through a descriptor whose position is not used."""
    view = memoryview(data)
    offset = 0
    while offset < len(data):
        offset += os.pwrite(fd, view[offset:], offset)


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError as err:
        # Best effort, on a path that is already failing: the failure that got us here is the one
        # raised, and a dot name is skipped by every reader.
        logger.debug("[TICKETS] cannot remove %s: %s", path, err)


def _record(data: object, name: str) -> Union[TicketRecord, Unreadable]:
    """The record `data` is, when it is a ticket's, with the identifier `name` the file is named by."""
    if not isinstance(data, dict) or set(data) != set(protocol.TICKET_KEYS) or not _IDENTIFIER.fullmatch(name):
        return Unreadable(NOT_A_TICKET)
    command = data[protocol.TICKET_COMMAND]
    slot = data[protocol.TICKET_SLOT]
    granted = data[protocol.TICKET_GRANTED]
    device = data[protocol.TICKET_DEVICE]
    well_formed = (
        data[protocol.TICKET_ID] == name
        and data[protocol.TICKET_CLASS] in protocol.CLASSES
        and all(
            isinstance(data[key], str)
            for key in (protocol.TICKET_KIND, protocol.TICKET_SESSION, protocol.TICKET_PROJECT, protocol.TICKET_CWD)
        )
        and isinstance(command, list)
        and all(isinstance(part, str) for part in command)
        and (device is None or isinstance(device, str))
        and type(data[protocol.TICKET_NEEDS_SLOT]) is bool
        and is_whole(data[protocol.TICKET_ARRIVED])
        and is_whole(data[protocol.TICKET_POLLED])
        and (slot is None or (is_whole(slot) and slot >= 0))
        and (granted is None or is_whole(granted))
        and (slot is None) == (granted is None)
    )
    if not well_formed:
        return Unreadable(NOT_A_TICKET)
    return TicketRecord(
        id=name,
        klass=data[protocol.TICKET_CLASS],
        kind=data[protocol.TICKET_KIND],
        session=data[protocol.TICKET_SESSION],
        project=data[protocol.TICKET_PROJECT],
        cwd=data[protocol.TICKET_CWD],
        command=tuple(command),
        device=device,
        needs_slot=data[protocol.TICKET_NEEDS_SLOT],
        arrived=data[protocol.TICKET_ARRIVED],
        polled=data[protocol.TICKET_POLLED],
        slot=slot,
        granted=granted,
    )


def _held(path: str) -> bool:
    """Whether some process holds the flock on the record at `path`; the probe keeps nothing."""
    fd = os.open(path, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    finally:
        os.close(fd)  # releases the flock a successful probe took
    return False


class TicketStore:
    """The tickets of a state directory. The caller holds the family's gate around every call."""

    def __init__(self, state_dir: str, new_id: Callable[[], str] = _random_identifier) -> None:
        self.directory = os.path.join(state_dir, protocol.TICKETS_DIRECTORY)
        self._new_id = new_id

    def _path(self, identifier: str) -> str:
        return os.path.join(self.directory, identifier + protocol.TICKET_SUFFIX)

    def create(self, applicant: Applicant, now: int, arrived: Optional[int] = None) -> Ticket:
        """Makes a ticket for the applicant at `now`, and holds its flock.

        The ticket arrives at `now`, or at `arrived` when it is given one, which is the arrival of the place that the
        ticket takes. Its latest poll is `now` all the same, so a ticket that took an arrival from before is not one
        that has not polled for as long.

        The caller closes the descriptor of the ticket, or hands it on to the run's wrapper.
        """
        try:
            os.makedirs(self.directory, exist_ok=True)
        except OSError as err:
            raise StateError(f"cannot create {self.directory}: {err.strerror or err}") from err
        for _ in range(_ATTEMPTS):
            identifier = self._new_id()
            if os.path.lexists(self._path(identifier)):
                continue
            record = TicketRecord(
                id=identifier,
                klass=applicant.klass,
                kind=applicant.kind,
                session=applicant.session,
                project=applicant.project,
                cwd=applicant.cwd,
                command=tuple(applicant.command),
                device=applicant.device,
                needs_slot=applicant.needs_slot,
                arrived=now if arrived is None else arrived,
                polled=now,
                slot=None,
                granted=None,
            )
            return self._make(record, applicant)
        raise StateError(f"cannot find a free ticket identifier in {self.directory}")

    def _make(self, record: TicketRecord, applicant: Applicant) -> Ticket:
        path = self._path(record.id)
        temporary = os.path.join(self.directory, f".{record.id}.tmp")
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, _MODE)
        except OSError as err:
            raise StateError(f"cannot write {path}: {err.strerror or err}") from err
        try:
            try:
                _write_all(fd, _text(record).encode("utf-8"))
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.rename(temporary, path)
            except OSError as err:
                raise StateError(f"cannot write {path}: {err.strerror or err}") from err
        except BaseException:
            os.close(fd)
            _unlink(temporary)
            raise
        return Ticket(record, fd, path, applicant)

    def record_grant(self, ticket: Ticket, slot: int, at: int) -> Ticket:
        """Writes the grant of `slot` at `at` into the ticket's record, whole, in the file it is."""
        return self._rewrite(ticket, dataclasses.replace(ticket.record, slot=slot, granted=at))

    def record_poll(self, ticket: Ticket, at: int) -> Ticket:
        """Writes `at` as the time of the ticket's latest poll into its record, whole, in the file it is."""
        return self._rewrite(ticket, dataclasses.replace(ticket.record, polled=at))

    def _rewrite(self, ticket: Ticket, record: TicketRecord) -> Ticket:
        """Makes `record` the whole content of the ticket's file, through the maker's descriptor.

        The flock stays held. The record is written before the file is cut to its length, so a
        record that gets shorter has nothing of the old one after it.
        """
        data = _text(record).encode("utf-8")
        try:
            _write_all(ticket.fd, data)
            os.ftruncate(ticket.fd, len(data))
        except OSError as err:
            raise StateError(f"cannot write {ticket.path}: {err.strerror or err}") from err
        return dataclasses.replace(ticket, record=record)

    def scan(self) -> List[Seen]:
        """Every record in the directory, by identifier, with whether its ticket is alive.

        A record that cannot be read as a ticket is listed with the reason; one that cannot be
        opened counts as alive, as a ticket whose flock cannot be probed may well be held.
        """
        try:
            names = sorted(os.listdir(self.directory))
        except FileNotFoundError:
            return []
        except OSError as err:
            raise StateError(f"cannot read {self.directory}: {err.strerror or err}") from err
        found = [self._look(name) for name in names if name.endswith(protocol.TICKET_SUFFIX) and not name.startswith(".")]
        return [seen for seen in found if seen is not None]

    def remove_dead(self, identifier: str) -> bool:
        """Removes the record of the ticket `identifier` if its flock is held by nobody.

        True when the record is gone, removed now or before; False when the ticket is alive, whose
        record stays, or when `identifier` is no identifier, which names no record. The probe is the
        scan's, so a ticket another reader is probing is not taken for alive. The caller holds the
        gate, as for every call here. Raises StateError when a dead ticket's record cannot be removed.
        """
        if not _IDENTIFIER.fullmatch(identifier):
            return False
        path = self._path(identifier)
        try:
            if _held(path):
                return False
            os.unlink(path)
        except FileNotFoundError:
            return True
        except OSError as err:
            raise StateError(f"cannot remove {path}: {err.strerror or err}") from err
        return True

    def _look(self, name: str) -> Optional[Seen]:
        identifier = name[: -len(protocol.TICKET_SUFFIX)]
        path = os.path.join(self.directory, name)
        try:
            alive = _held(path)
            with open(path, "rb") as handle:
                raw = handle.read()
        except FileNotFoundError:
            return None  # gone since the directory was listed
        except OSError as err:
            return Seen(identifier, True, Unreadable(f"cannot be read: {err.strerror or err}"))
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError:  # UnicodeDecodeError and json.JSONDecodeError are both ValueErrors
            return Seen(identifier, alive, Unreadable(NOT_JSON))
        return Seen(identifier, alive, _record(data, identifier))
