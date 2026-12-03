"""The sweep: deletes the devices of dead runs and retires the tickets whose devices are gone.

A sweep holds the sweep lock, a flock of its own in the state directory that the family's gate has
nothing to do with, so a slow tool never holds up admission. It reads, in this order, the ticket
records under the gate and then the leases, and lets the gate go before any tool is called; it lists
the devices of every tool; the decision of `broker.policy` says which to delete and which tickets to
retire; and it deletes each device, logging the deletion. If it deleted any, it lists again, and
retires the dead tickets whose devices are gone from that second listing: the scratch directory
first, then the record under the gate, so a directory that cannot be removed leaves the record for
the next sweep to retry from.

The order is what keeps a device from outliving its record. A ticket is retired only if it was dead
when the records were read and its device was absent from a listing taken after that: a run that is
dead then can make no device any more, and a run alive then keeps its record, whatever it did since.
The leases come after the records for the same reason: a lease a run made before it died is seen by
the sweep that sees the run dead.

A listing that fails or times out for any tool ends the sweep, and nothing is deleted, since the
devices it did not list could be anything. A sweep never fails a command: whatever goes wrong is
logged and ends the sweep, and the sweep verb's status says which steps did not finish. Each device
tool is a port (`broker.devicetools`), and so are the leases, which are another sub-plan's: a
`LeaseSource` says which are kept and whether one is still as the decision found it.
"""

from __future__ import annotations

import fcntl
import logging
import os
import shutil
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Callable, Dict, Iterator, List, Optional, Protocol, Sequence, Tuple, Union

from broker import protocol
from broker.clock import Clock
from broker.devicetools import DeviceTool, Failure, Listing
from broker.errors import BrokerError, StateError
from broker.logs import DeletionLog, SweepLog
from broker.policy import Deletion, Device, Lease, Removal, TicketState, plan_sweep
from broker.stateroot import Root
from broker.tickets import Seen, Unreadable

logger = logging.getLogger(__name__)

_LOCK_OPEN = os.O_WRONLY | os.O_APPEND | os.O_CREAT
_LOCK_MODE = 0o666
_LOCK_POLL_SECONDS = 0.25
_ALL_STEPS = sum(protocol.SWEEP_STEPS)


class LeaseSource(Protocol):
    """Where the sweep reads the leases that keep a device past its ticket."""

    def read(self) -> Sequence[Lease]:
        """Every lease record now."""
        ...

    def unchanged(self, lease: Lease) -> bool:
        """Whether the lease's record is still the one the decision read, read again under its lock."""
        ...


class NoLeases:
    """The lease source of a broker that keeps no lease: none, so none is ever as a decision found it."""

    def read(self) -> Sequence[Lease]:
        return ()

    def unchanged(self, lease: Lease) -> bool:
        return False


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

    def run(self, wait_seconds: int) -> Outcome:
        """Sweeps once the sweep lock is held, which it waits up to `wait_seconds` for.

        No failure of the state or of a tool is raised: it is logged, and the outcome says which
        steps did not finish. Another sweep holding the lock for the whole wait is the outcome that
        says none ran.
        """
        self._notes = []
        try:
            with _sweep_lock(self._root.state_dir, self._clock, wait_seconds) as taken:
                if not taken:
                    return Outcome(protocol.EXIT_SWEEP_NOT_RUN, ())
                steps = self._sweep()
        except (BrokerError, OSError) as err:
            self._note(protocol.EVENT_FAILED, str(err))
            steps = _ALL_STEPS
        return Outcome(protocol.EXIT_SWEEP + steps if steps else 0, tuple(self._notes))

    def _sweep(self) -> int:
        states, reasons = self._read_records()
        leases = self._leases.read()
        listing = self._list()
        if isinstance(listing, Failure):
            self._note(protocol.EVENT_LISTING_FAILED, f"{listing.reason}; nothing is deleted")
            return _ALL_STEPS
        plan = plan_sweep(listing.devices, states, leases, self._clock.now(), self._scratch_parent)
        for device in plan.unreadable:
            ticket = _ticket_of(device)
            self._note(
                protocol.EVENT_RECORD_UNREADABLE,
                f"{device.name} is left alone: the record of its ticket {ticket} {reasons.get(ticket, 'cannot be read')}",
            )
        steps, deleted = self._delete(plan.deletions)
        removals = plan.removals
        if deleted:
            again = self._list()
            if isinstance(again, Failure):
                self._note(protocol.EVENT_LISTING_FAILED, f"{again.reason}; no record is removed")
                return steps | protocol.STEP_LISTING | protocol.STEP_REMOVALS
            removals = plan_sweep(
                again.devices, states, self._leases.read(), self._clock.now(), self._scratch_parent
            ).removals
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
            self._deletions.record(at, device.tool, device.name, self._reason(deletion), outcome, detail)
        return steps, deleted

    def _reason(self, deletion: Deletion) -> str:
        """Why the device is deleted: a deletion the log says failed before is a retry, whatever its first reason."""
        before = self._deletions.last_result(deletion.device.name)
        if before in (protocol.RESULT_FAILED, protocol.RESULT_TIMED_OUT):
            return protocol.DELETION_RETRY
        return deletion.reason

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


def _ticket_of(device: Device) -> str:
    """The identifier in the name of a device the decision found to bear a ticket's."""
    return device.name[len(protocol.DEVICE_PREFIX) :]
