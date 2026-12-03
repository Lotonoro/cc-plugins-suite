"""Leases: the record that keeps a device past its ticket until a deadline.

A lease is one JSON record for each device, in the state directory's `leases` directory and named by
the device (`PROTOCOL.md` gives its fields). Where a ticket lives while a process holds a flock, a
lease lives by its deadline: it is live while the time is before it, and a session that sends nothing
between its turns has no heartbeat to keep it alive, so it renews before the deadline it was told.

This module owns the record and every change to it, so that a renew, a mark due, a take-over, a
release, a clear and a sweep's re-reading can never interleave on one record: each is made under the
flock on the lease lock, and the time a renew, a mark due, a take-over or a release compares with the
deadline is read with the lock held. A lease whose deadline has passed can be neither renewed nor
marked due, and a release record whose deadline has passed cannot be taken over, whether or not a sweep
has carried out its end yet, and a sweep reads its time before it reads a lease again under the lock to
see that the record is still the one it decided on: so a renew that reaches the record after the sweep
has looked finds the deadline passed, and one that reached it before is a change the sweep sees. A
device is never both renewed and deleted, nor both taken over and shut down. A read of every record
takes no lock: a record is replaced whole, so a reader sees the old or the new.

A record that cannot be read as a lease is not one the sweep may act on: it is listed with its reason,
and no change here touches it.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Iterator, List, Optional, Tuple, Union

from broker import protocol
from broker.clock import Clock
from broker.errors import StateError
from broker.files import write_whole
from broker.forms import is_whole

# A device's name as a lease is kept under it: a file name that is no path, and no hidden file.
_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_LOCK_OPEN = os.O_WRONLY | os.O_APPEND | os.O_CREAT
_LOCK_MODE = 0o666
# A change waits for the lock in pieces of this many seconds, as far as the protocol's wait goes: the
# holder keeps it for a few file operations, so a lock held longer is a process that stopped, and the
# change is refused.
_LOCK_POLL_SECONDS = 0.25

NOT_JSON = "is not JSON"
NOT_A_LEASE = "is not a lease record"


@dataclass(frozen=True)
class Lease:
    """A device kept past its ticket: the ticket it came from, whose it is and how it ends.

    `session`, `cwd` and `command` are the run's that made it. The lease is live while the time is
    before the deadline, so a lease marked due, which sets the deadline to now, is not live at once.

    An attach's lease, whose disposition is `shutdown`, becomes a release record when it ends: the same
    record with nothing of the run in it and no session, which keeps the device booted for a while, so
    that the next attach finds it so. No session holds a release record, and it is no lease to renew or
    to end. A lease of that disposition has `booted_at`, which is empty until the lease is released and
    then the time the listing gave as the device's last boot, so that the sweep shuts the device down only
    if no one has booted it since; a lease of the disposition `delete` has none, and none is written.
    """

    device: str
    ticket: str
    session: str
    cwd: str
    command: Tuple[str, ...]
    deadline: int
    disposition: str
    booted_at: str = ""

    def is_live(self, now: int) -> bool:
        return now < self.deadline

    @property
    def is_release(self) -> bool:
        """Whether this is a release record: a lease of a shutdown that no session holds."""
        return self.disposition == protocol.DISPOSITION_SHUTDOWN and not self.session


@dataclass(frozen=True)
class UnreadableLease:
    """A record in the leases directory that is no lease, by its file's name without the suffix, and why:
    the clause that follows the name."""

    name: str
    reason: str


@dataclass(frozen=True)
class LeaseReading:
    """Every record in the leases directory, the leases in the order of their devices, and the rest."""

    held: Tuple[Lease, ...]
    unreadable: Tuple[UnreadableLease, ...]


def _text(lease: Lease) -> str:
    fields = {
        protocol.LEASE_DEVICE: lease.device,
        protocol.LEASE_TICKET: lease.ticket,
        protocol.LEASE_SESSION: lease.session,
        protocol.LEASE_CWD: lease.cwd,
        protocol.LEASE_COMMAND: list(lease.command),
        protocol.LEASE_DEADLINE: lease.deadline,
        protocol.LEASE_DISPOSITION: lease.disposition,
    }
    if lease.disposition == protocol.DISPOSITION_SHUTDOWN:
        fields[protocol.LEASE_BOOTED_AT] = lease.booted_at
    elif lease.booted_at:
        raise ValueError(f"{lease.device}: only a lease of a shutdown has a time its device was booted at")
    return json.dumps(fields) + "\n"


def _record(data: object, name: str) -> Union[Lease, UnreadableLease]:
    """The lease `data` is, when it is one, of the device `name` the file is named by.

    The fields a record has are those of its disposition: a lease of a shutdown has one more than a lease of a
    delete, and a record that has too many or too few for its disposition is no lease.
    """
    if not isinstance(data, dict) or not _KEY.fullmatch(name):
        return UnreadableLease(name, NOT_A_LEASE)
    shutdown = data.get(protocol.LEASE_DISPOSITION) == protocol.DISPOSITION_SHUTDOWN
    if set(data) != set(protocol.LEASE_KEYS_SHUTDOWN if shutdown else protocol.LEASE_KEYS):
        return UnreadableLease(name, NOT_A_LEASE)
    command = data[protocol.LEASE_COMMAND]
    booted_at = data.get(protocol.LEASE_BOOTED_AT, "")
    well_formed = (
        data[protocol.LEASE_DEVICE] == name
        and all(isinstance(data[key], str) for key in (protocol.LEASE_TICKET, protocol.LEASE_SESSION, protocol.LEASE_CWD))
        and isinstance(command, list)
        and all(isinstance(part, str) for part in command)
        and is_whole(data[protocol.LEASE_DEADLINE])
        and data[protocol.LEASE_DISPOSITION] in protocol.DISPOSITIONS
        and isinstance(booted_at, str)
    )
    if not well_formed:
        return UnreadableLease(name, NOT_A_LEASE)
    return Lease(
        device=name,
        ticket=data[protocol.LEASE_TICKET],
        session=data[protocol.LEASE_SESSION],
        cwd=data[protocol.LEASE_CWD],
        command=tuple(command),
        deadline=data[protocol.LEASE_DEADLINE],
        disposition=data[protocol.LEASE_DISPOSITION],
        booted_at=booted_at,
    )


def _load(path: str, name: str) -> Optional[Union[Lease, UnreadableLease]]:
    """The record at `path`, named `name`: a lease, why it is none, or None when no file is there."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        return None
    except OSError as err:
        return UnreadableLease(name, f"cannot be read: {err.strerror or err}")
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:  # UnicodeDecodeError and json.JSONDecodeError are both ValueErrors
        return UnreadableLease(name, NOT_JSON)
    return _record(data, name)


class LeaseStore:
    """The leases of a state directory, and the one place they change.

    The clock is the one the lock's waiting sleeps by and the one a renew and a mark due read the time
    from, with the lock held.
    """

    def __init__(self, state_dir: str, clock: Clock) -> None:
        self._state_dir = state_dir
        self._clock = clock
        self.directory = os.path.join(state_dir, protocol.LEASES_DIRECTORY)
        self.lock_path = os.path.join(state_dir, protocol.LEASE_LOCK_FILE)

    def _path(self, device: str) -> str:
        return os.path.join(self.directory, device + protocol.LEASE_SUFFIX)

    # The changes, each under the lock -----------------------------------------------------------------

    def write(self, lease: Lease) -> None:
        """Makes the lease's record. A device has one lease: the record is refused when a file is there,
        live or past its deadline, readable or not, since a change of a lease that exists is a renew."""
        if not _KEY.fullmatch(lease.device):
            raise StateError(f"{lease.device!r} is no name a lease can be kept under")
        path = self._path(lease.device)
        with self._locked():
            if os.path.lexists(path):
                raise StateError(f"{path} is there already: a device has one lease")
            self._put(path, lease)

    def take_over(self, lease: Lease) -> Optional[Lease]:
        """Makes the lease of an attach and returns None, or returns the record that stands in its way.

        A device with no record is given the lease, and so is a device whose record is a release record
        that is live: the release record is replaced whole, and the device, still booted, needs no boot.
        A release record that is not live is not taken over. The sweep shuts a device down once its
        release record is not live, and only the sweep acts on a record that is not live, so a take-over
        there would meet that shutdown: the attach waits for the sweep, and the device is then booted
        or found booted, and never shut down under the lease. A lease that a session holds stands in
        the way as it is, live or past its deadline, until the sweep that carries out its end has
        released it. A record that cannot be read is a StateError, and no change touches it.
        """
        if lease.disposition != protocol.DISPOSITION_SHUTDOWN or not lease.session:
            raise ValueError(f"{lease.device}: only the lease of an attach, which a session holds, is taken over in")
        if not _KEY.fullmatch(lease.device):
            raise StateError(f"{lease.device!r} is no name a lease can be kept under")
        path = self._path(lease.device)
        with self._locked():
            now = self._clock.now()
            found = self._look(lease.device)
            if isinstance(found, UnreadableLease):
                raise StateError(f"{path} {found.reason}")
            if found is not None and not (found.is_release and found.is_live(now)):
                return found
            self._put(path, lease)
            return None

    def release(self, lease: Lease, booted_at: str) -> Optional[Lease]:
        """Turns the attach lease the sweep read, once it is not live, into a release record, and returns it.

        The release record holds nothing of the run and no session, and runs for `RELEASE_SECONDS` from
        the time read with the lock held, so that a lease that a sweep reclaims long after its deadline
        keeps its device booted for as long as one that its drive ended. It keeps `booted_at`, the time
        the sweep's listing gave for the device's last boot, which an empty string is when it gave none.
        None when the record is no longer `lease` as the sweep read it, or `lease` is live: the holder is
        still there.
        """
        if lease.disposition != protocol.DISPOSITION_SHUTDOWN or not lease.session:
            raise ValueError(f"{lease.device}: only the lease of an attach, which a session holds, is released")
        with self._locked():
            now = self._clock.now()
            if self._look(lease.device) != lease or lease.is_live(now):
                return None
            released = Lease(
                device=lease.device,
                ticket="",
                session="",
                cwd="",
                command=(),
                deadline=now + protocol.RELEASE_SECONDS,
                disposition=protocol.DISPOSITION_SHUTDOWN,
                booted_at=booted_at,
            )
            self._put(self._path(lease.device), released)
            return released

    def renew(self, device: str, cap_seconds: int) -> Optional[Lease]:
        """Moves the deadline to now plus the cap and returns the lease so, or None when the device has
        no live lease: the deadline has passed, or there is none, or the record is a release record,
        which no session holds. A lease that is past its deadline is never revived, whether or not a
        sweep has carried out its end."""
        with self._locked():
            now = self._clock.now()
            kept = self._live(device, now)
            if kept is None:
                return None
            renewed = replace(kept, deadline=now + cap_seconds)
            self._put(self._path(device), renewed)
            return renewed

    def mark_due(self, device: str) -> Optional[Lease]:
        """Sets the deadline to now, which adds no other state, and returns the lease so; None when the
        device has no live lease. The sweep acts on a deadline that has passed, and on nothing else."""
        with self._locked():
            now = self._clock.now()
            kept = self._live(device, now)
            if kept is None:
                return None
            due = replace(kept, deadline=now)
            self._put(self._path(device), due)
            return due

    def clear(self, lease: Lease) -> bool:
        """Removes the record when it is still `lease`, as a sweep read it: True when the record is gone,
        removed now or before, and False when a record that is not `lease` is there, which stays."""
        with self._locked():
            current = self._look(lease.device)
            if current is None:
                return True
            if current != lease:
                return False
            path = self._path(lease.device)
            try:
                os.unlink(path)
            except FileNotFoundError:
                return True
            except OSError as err:
                raise StateError(f"cannot remove {path}: {err.strerror or err}") from err
            return True

    def unchanged(self, lease: Lease) -> bool:
        """Whether the record is still `lease`, read again under the lock: the check a sweep makes before
        it acts on a lease it decided about."""
        with self._locked():
            return self._look(lease.device) == lease

    # The readings --------------------------------------------------------------------------------------

    def read(self) -> LeaseReading:
        """Every record now, without the lock: the leases and the records that are none, each in the
        order of the device's name, which is not that of the files' names where one name begins the
        other's: the `-` after it comes before the `.json` that ends it."""
        try:
            names = os.listdir(self.directory)
        except FileNotFoundError:
            return LeaseReading((), ())
        except OSError as err:
            raise StateError(f"cannot read {self.directory}: {err.strerror or err}") from err
        held: List[Lease] = []
        unreadable: List[UnreadableLease] = []
        for name in names:
            if name.startswith(".") or not name.endswith(protocol.LEASE_SUFFIX):
                continue  # a temporary name of a write, or a file that is no record
            device = name[: -len(protocol.LEASE_SUFFIX)]
            found = _load(os.path.join(self.directory, name), device)
            if isinstance(found, Lease):
                held.append(found)
            elif found is not None:  # None: the record was removed since the directory was listed
                unreadable.append(found)
        held.sort(key=lambda lease: lease.device)
        unreadable.sort(key=lambda record: record.name)
        return LeaseReading(tuple(held), tuple(unreadable))

    def has(self, device: str) -> bool:
        """Whether a record is kept for the device, whatever it holds."""
        return bool(_KEY.fullmatch(device)) and os.path.lexists(self._path(device))

    def holds(self, device: str) -> bool:
        """Whether the device has a record other than a release record: a lease, live or not, which a
        session held, or a record that cannot be read, which may be one. A release record is there to be
        shut down or taken over, and no session holds the device through it."""
        found = self._look(device)
        return found is not None and not (isinstance(found, Lease) and found.is_release)

    # Inside the lock -----------------------------------------------------------------------------------

    def _look(self, device: str) -> Optional[Union[Lease, UnreadableLease]]:
        if not _KEY.fullmatch(device):
            return None  # a name that is no key names no record
        return _load(self._path(device), device)

    def _live(self, device: str, now: int) -> Optional[Lease]:
        """The lease of the device if it is live at `now`; None when there is none, it is not live, or it
        is a release record, which no session holds."""
        found = self._look(device)
        if found is None:
            return None
        if isinstance(found, UnreadableLease):
            raise StateError(f"{self._path(device)} {found.reason}")
        return found if found.is_live(now) and not found.is_release else None

    def _put(self, path: str, lease: Lease) -> None:
        try:
            write_whole(path, _text(lease))
        except OSError as err:
            raise StateError(f"cannot write {path}: {err.strerror or err}") from err

    @contextmanager
    def _locked(self) -> Iterator[None]:
        """Holds the lease lock for the body, waiting for it as far as the lock's wait goes."""
        try:
            os.makedirs(self._state_dir, exist_ok=True)
            fd = os.open(self.lock_path, _LOCK_OPEN, _LOCK_MODE)
        except OSError as err:
            raise StateError(f"cannot open {self.lock_path}: {err.strerror or err}") from err
        try:
            self._take(fd)
            yield
        finally:
            os.close(fd)  # releases the flock

    def _take(self, fd: int) -> None:
        waited = 0.0
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if waited >= protocol.LEASE_LOCK_WAIT_SECONDS:
                    raise StateError(
                        f"{self.lock_path} stayed held for {protocol.LEASE_LOCK_WAIT_SECONDS}s"
                    ) from None
                self._clock.sleep(_LOCK_POLL_SECONDS)
                waited += _LOCK_POLL_SECONDS
            except OSError as err:
                raise StateError(f"cannot lock {self.lock_path}: {err.strerror or err}") from err
