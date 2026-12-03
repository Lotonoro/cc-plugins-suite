"""The sweep: deletes the devices of dead runs and retires the tickets whose devices are gone, and ends
the leases of attached devices, which it releases and then shuts down and never deletes.

A sweep holds the sweep lock, a flock of its own in the state directory that the family's gate has
nothing to do with, so a slow tool never holds up admission. It reads, in this order, the ticket
records under the gate and then the leases, and lets the gate go before any tool is called; it lists
the devices of every tool; the decision of `broker.policy` says which to delete, which leases to
release, which devices to shut down, which leases to clear and which tickets to retire; and it
deletes each device, logging the deletion, shuts down each device, logging that, and releases each
lease of an attach that is not live into a release record. If it deleted or shut down any, it lists
again, and clears the leases that are not live and whose devices are gone, or shut down, in that
second listing, and then retires the dead tickets whose devices are gone from it too: the scratch
directory first, then the record under the gate, so a directory that cannot be removed leaves the
record for the next sweep to retry from. A shutdown that fails leaves its release record, which the
next sweep acts on again. A release record keeps the boot time the listing gave when it was made, and a
booted device whose listed boot time is not that one was booted again by someone since: it is left
booted, the sweep log says so, and the record is cleared with no shutdown.

The order is what keeps a device from outliving its record. A ticket is retired only if it was dead
when the records were read and its device was absent from a listing taken after that: a run that is
dead then can make no device any more, and a run alive then keeps its record, whatever it did since.
The leases come after the records for the same reason: a lease a run made before it died is seen by
the sweep that sees the run dead. The time the decision reads comes after the leases and before the
lease is read again under its lock, so a renewal that the sweep did not see is a renewal that finds
its lease past the deadline the sweep acted on.

A listing that fails or times out for any tool ends the sweep, and nothing is deleted, since the
devices it did not list could be anything. A sweep never fails a command: whatever goes wrong is
logged and ends the sweep, and the sweep verb's status says which steps did not finish. Each device
tool is a port (`broker.devicetools`), and so is where the leases are read: a `LeaseSource` says
which leases there are, whether one is still as the decision found it, releases one that is not live
and clears one that is. The lease store is the adapter, and the sweep's own tests give it
`FakeLeases`, which keeps the records in memory and fails a read, a release or a clear when a case
asks, so that the sweep is tried without a directory of records.
"""

from __future__ import annotations

import fcntl
import logging
import os
import shutil
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Callable, Dict, Iterator, List, Optional, Protocol, Sequence, Tuple, Union

from broker import devices, protocol
from broker.clock import Clock
from broker.devicetools import DeviceTool, Failure, Listing
from broker.errors import BrokerError, StateError
from broker.leases import Lease, LeaseReading
from broker.logs import DeletionLog, SweepLog
from broker.policy import Deletion, Device, LeftBooted, Release, Removal, Shutdown, TicketState, plan_sweep
from broker.stateroot import Root
from broker.tickets import Seen, Unreadable

logger = logging.getLogger(__name__)

_LOCK_OPEN = os.O_WRONLY | os.O_APPEND | os.O_CREAT
_LOCK_MODE = 0o666
_LOCK_POLL_SECONDS = 0.25
_ALL_STEPS = sum(protocol.SWEEP_STEPS)


class LeaseSource(Protocol):
    """Where the sweep reads the leases that keep a device past its ticket, and ends one."""

    def read(self) -> LeaseReading:
        """Every lease record now, and the records that are no lease."""
        ...

    def unchanged(self, lease: Lease) -> bool:
        """Whether the lease's record is still the one the decision read, read again under its lock."""
        ...

    def release(self, lease: Lease, booted_at: str) -> Optional[Lease]:
        """Turns the lease of an attach, when it is still the one the decision read and is not live, into a
        release record that keeps `booted_at`, the time the listing gave for its device's last boot; the
        record, or None when it is not as it was read."""
        ...

    def clear(self, lease: Lease) -> bool:
        """Removes the lease's record when it is still the one the decision read; whether it is gone."""
        ...


@dataclass(frozen=True)
class Outcome:
    """How a sweep ended: the status of the sweep verb, and the lines it logged on the way."""

    code: int
    notes: Tuple[str, ...]


def remove_directory(path: str) -> None:
    """Removes the directory at `path` with all that is in it, or the link that is there, and what
    the link leads to stays. A path that is not there is no error; a file or a directory that
    cannot be removed raises OSError."""
    try:
        if os.path.islink(path):
            os.unlink(path)
        else:
            shutil.rmtree(path)
    except FileNotFoundError:
        logger.debug("[SWEEP] %s is already gone", path)


@contextmanager
def _sweep_lock(state_dir: str, clock: Clock, wait_seconds: int) -> Iterator[bool]:
    """Holds the sweep lock for the body when it is free within `wait_seconds`; says whether it is held."""
    os.makedirs(state_dir, exist_ok=True)
    fd = os.open(os.path.join(state_dir, protocol.SWEEP_LOCK_FILE), _LOCK_OPEN, _LOCK_MODE)
    try:
        yield _take(fd, clock, wait_seconds)
    finally:
        os.close(fd)  # releases the flock


def _take(fd: int, clock: Clock, wait_seconds: int) -> bool:
    started = clock.now()
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            if clock.now() - started >= wait_seconds:
                return False
            clock.sleep(_LOCK_POLL_SECONDS)


def _state(seen: Seen) -> TicketState:
    if isinstance(seen.record, Unreadable):
        return TicketState.UNREADABLE
    return TicketState.ALIVE if seen.alive else TicketState.DEAD


def _left_booted(left: LeftBooted) -> str:
    """The sweep log's sentence for a device left booted: the time the listing gave for its boot and the one its
    release record kept, either of which may be none."""
    listed = left.device.booted_at or "not listed"
    kept = left.lease.booted_at or "none"
    return f"{left.device.name} is left booted: its boot time is {listed} and its release record kept {kept}"


class Sweep:
    """One sweep of a state root, over the tools and leases it is given."""

    def __init__(
        self,
        root: Root,
        clock: Clock,
        device_tools: Sequence[DeviceTool],
        leases: LeaseSource,
        scratch_parent: str = protocol.SCRATCH_PARENT,
        remove_tree: Callable[[str], None] = remove_directory,
    ) -> None:
        self._root = root
        self._clock = clock
        self._tools = tuple(device_tools)
        self._by_name: Dict[str, DeviceTool] = {tool.tool: tool for tool in self._tools}
        self._leases = leases
        self._scratch_parent = scratch_parent
        self._remove_tree = remove_tree
        self._deletions = DeletionLog(root.state_dir)
        self._log = SweepLog(root.state_dir)
        self._notes: List[str] = []

    def run(self, wait_seconds: int, ended: Optional[str] = None) -> Outcome:
        """Sweeps once the sweep lock is held, which it waits up to `wait_seconds` for.

        `ended` is the device whose lease `drive end` has just made due, so that the log says that
        its deletion is the end of the drive and no reclaim. No failure of the state or of a tool is
        raised: it is logged, and the outcome says which steps did not finish. Another sweep holding
        the lock for the whole wait is the outcome that says none ran.
        """
        self._notes = []
        try:
            with _sweep_lock(self._root.state_dir, self._clock, wait_seconds) as taken:
                if not taken:
                    return Outcome(protocol.EXIT_SWEEP_NOT_RUN, ())
                steps = self._sweep(ended)
        except (BrokerError, OSError) as err:
            self._note(protocol.EVENT_FAILED, str(err))
            steps = _ALL_STEPS
        return Outcome(protocol.EXIT_SWEEP + steps if steps else 0, tuple(self._notes))

    def _sweep(self, ended: Optional[str]) -> int:
        states, reasons = self._read_records()
        leases = self._leases.read()
        listing = self._list()
        if isinstance(listing, Failure):
            self._note(protocol.EVENT_LISTING_FAILED, f"{listing.reason}; nothing is deleted")
            return _ALL_STEPS
        plan = plan_sweep(listing.devices, states, leases, self._clock.now(), self._scratch_parent, ended)
        for device in plan.unreadable:
            ticket = devices.ticket_of(device.name)
            assert ticket is not None, "the plan lists only the devices that bear a ticket's name"
            self._note(
                protocol.EVENT_RECORD_UNREADABLE,
                f"{device.name} is left alone: the record of its ticket {ticket} {reasons.get(ticket, 'cannot be read')}",
            )
        why = {record.name: record.reason for record in leases.unreadable}
        for device in plan.unreadable_leases:
            self._note(
                protocol.EVENT_RECORD_UNREADABLE,
                f"{device.name} is left alone: its lease {why.get(device.name, 'cannot be read')}",
            )
        for left in plan.left_booted:
            self._note(protocol.EVENT_LEFT_BOOTED, _left_booted(left))
        steps, deleted = self._delete(plan.deletions)
        shutdown_steps, shut_down = self._shutdown(plan.shutdowns)
        steps |= shutdown_steps | self._release(plan.releases)
        removals, clearances = plan.removals, plan.clearances
        if deleted or shut_down:
            again = self._list()
            if isinstance(again, Failure):
                self._note(protocol.EVENT_LISTING_FAILED, f"{again.reason}; no record is removed")
                return steps | protocol.STEP_LISTING | protocol.STEP_REMOVALS
            later = plan_sweep(again.devices, states, self._leases.read(), self._clock.now(), self._scratch_parent)
            removals, clearances = later.removals, later.clearances
        steps |= self._clear(clearances)
        return steps | self._remove(removals)

    def _read_records(self) -> Tuple[Dict[str, TicketState], Dict[str, str]]:
        """Every ticket record's state, and why each unreadable one is, read under the gate and no longer."""
        with self._root.family().gate():
            seen = self._root.tickets().scan()
        reasons = {s.id: s.record.reason for s in seen if isinstance(s.record, Unreadable)}
        return {s.id: _state(s) for s in seen}, reasons

    def _list(self) -> Union[Listing, Failure]:
        """The devices of every tool, or the first listing that failed, named by its tool."""
        found: List[Device] = []
        for tool in self._tools:
            listed = tool.list()
            if isinstance(listed, Failure):
                return Failure(f"{tool.tool}: {listed.reason}", listed.timed_out)
            found.extend(listed.devices)
        return Listing(tuple(found))

    def _delete(self, deletions: Sequence[Deletion]) -> Tuple[int, int]:
        """Deletes each device and logs it; returns the steps left unfinished and the devices deleted."""
        steps = 0
        deleted = 0
        for deletion in deletions:
            device = deletion.device
            if deletion.lease is not None and not self._leases.unchanged(deletion.lease):
                self._note(
                    protocol.EVENT_LEASE_CHANGED,
                    f"{device.name} is left alone: its lease changed after the sweep read it",
                )
                steps |= protocol.STEP_DELETIONS
                continue
            at = self._clock.now()
            result = self._by_name[device.tool].delete(device)
            if isinstance(result, Failure):
                outcome = protocol.RESULT_TIMED_OUT if result.timed_out else protocol.RESULT_FAILED
                detail: Optional[str] = result.reason
                steps |= protocol.STEP_DELETIONS
                self._notes.append(f"deletion {outcome}: {device.name}: {result.reason}")  # the deletion log has it
            else:
                outcome, detail = protocol.RESULT_DELETED, None
                deleted += 1
            reason = self._reason(device, deletion.reason, protocol.ACTION_DELETE)
            self._deletions.record(at, device.tool, device.name, reason, outcome, detail)
        return steps, deleted

    def _shutdown(self, shutdowns: Sequence[Shutdown]) -> Tuple[int, int]:
        """Shuts down each device whose release record is still as it was read, and logs it; returns the steps
        left unfinished and the devices shut down."""
        steps = 0
        done = 0
        for shutdown in shutdowns:
            device = shutdown.device
            if not self._leases.unchanged(shutdown.lease):
                self._note(
                    protocol.EVENT_LEASE_CHANGED,
                    f"{device.name} is left alone: its lease changed after the sweep read it",
                )
                steps |= protocol.STEP_DELETIONS
                continue
            at = self._clock.now()
            result = self._by_name[device.tool].shutdown(device)
            if isinstance(result, Failure):
                outcome = protocol.RESULT_TIMED_OUT if result.timed_out else protocol.RESULT_FAILED
                detail: Optional[str] = result.reason
                steps |= protocol.STEP_DELETIONS
                self._notes.append(f"shutdown {outcome}: {device.name}: {result.reason}")  # the deletion log has it
            else:
                outcome, detail = protocol.RESULT_SHUT_DOWN, None
                done += 1
            reason = self._reason(device, shutdown.reason, protocol.ACTION_SHUTDOWN)
            self._deletions.record(at, device.tool, device.name, reason, outcome, detail, protocol.ACTION_SHUTDOWN)
        return steps, done

    def _reason(self, device: Device, reason: str, action: str) -> str:
        """Why the device is deleted or shut down: one the log says failed before, in the same action, is a retry,
        whatever its first reason."""
        before = self._deletions.last_result(device.name, action)
        if before in (protocol.RESULT_FAILED, protocol.RESULT_TIMED_OUT):
            return protocol.DELETION_RETRY
        return reason

    def _release(self, releases: Sequence[Release]) -> int:
        """Releases each lease of an attach that is not live into a release record that keeps the boot time its
        device was listed with; returns the step left unfinished, if any."""
        steps = 0
        for release in releases:
            lease = release.lease
            try:
                released = self._leases.release(lease, release.device.booted_at)
            except StateError as err:
                self._note(protocol.EVENT_RECORD_KEPT, f"the lease of {lease.device} stays: {err}")
                steps |= protocol.STEP_REMOVALS
                continue
            if released is None:
                self._note(
                    protocol.EVENT_RECORD_KEPT,
                    f"the lease of {lease.device} stays: it changed after the sweep read it",
                )
                steps |= protocol.STEP_REMOVALS
        return steps

    def _clear(self, leases: Sequence[Lease]) -> int:
        """Clears each lease that is not live and whose device is gone; returns the step left unfinished, if any."""
        steps = 0
        for lease in leases:
            try:
                gone = self._leases.clear(lease)
            except StateError as err:
                self._note(protocol.EVENT_RECORD_KEPT, f"the lease of {lease.device} stays: {err}")
                steps |= protocol.STEP_REMOVALS
                continue
            if not gone:
                self._note(
                    protocol.EVENT_RECORD_KEPT,
                    f"the lease of {lease.device} stays: it changed after the sweep read it",
                )
                steps |= protocol.STEP_REMOVALS
        return steps

    def _remove(self, removals: Sequence[Removal]) -> int:
        """Removes each retired ticket's scratch directory, then the records of those whose directory is gone."""
        steps = 0
        cleared: List[str] = []
        for removal in removals:
            if removal.scratch is not None:
                try:
                    self._remove_tree(removal.scratch)
                except OSError as err:
                    self._note(
                        protocol.EVENT_SCRATCH_KEPT,
                        f"{removal.scratch} stays, and so does the record of ticket {removal.ticket}: {err.strerror or err}",
                    )
                    steps |= protocol.STEP_REMOVALS
                    continue
            cleared.append(removal.ticket)
        return steps | (self._retire(cleared) if cleared else 0)

    def _retire(self, tickets: Sequence[str]) -> int:
        """Removes the records of dead tickets under the gate; returns the step left unfinished, if any."""
        store = self._root.tickets()
        steps = 0
        try:
            with self._root.family().gate():
                for ticket in tickets:
                    try:
                        if not store.remove_dead(ticket):
                            self._note(protocol.EVENT_RECORD_KEPT, f"the record of ticket {ticket} stays: it is alive")
                            steps |= protocol.STEP_REMOVALS
                    except StateError as err:
                        self._note(protocol.EVENT_RECORD_KEPT, f"the record of ticket {ticket} stays: {err}")
                        steps |= protocol.STEP_REMOVALS
        except BrokerError as err:  # the gate itself
            self._note(protocol.EVENT_RECORD_KEPT, f"no record is removed: {err}")
            steps |= protocol.STEP_REMOVALS
        return steps

    def _note(self, event: str, detail: str) -> None:
        self._log.note(self._clock.now(), event, detail)
        self._notes.append(f"{event}: {detail}")
