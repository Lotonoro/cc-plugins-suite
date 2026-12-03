"""The attach verb: leases a simulator that exists already, which the broker never deletes.

A drive makes its device and the broker may delete it. An attach is for a device that is somebody's to keep,
such as one signed in to an account: it finds the simulator by its identifier or its name, refuses one the broker
made, and holds it for one session at a time with a lease whose disposition is `shutdown`, so that when the lease
ends the device is shut down once nobody has attached it for a while and is never deleted.

The attach waits as an interactive run of kind `startup`, in the ticket that names the device by its identifier,
and the queue holds it for the device: it waits for the device's holder, takes no place in the order while it
does, and so holds up no one else's slot. A device that is booted needs no slot, and the attach leases it as soon
as nobody holds it; any other needs one, and boots under it, as the command of the run, which is how a drive's
device is made. Either way the lease is made last, with the ticket still held, by the lease store's take-over: a
live release record that an earlier attach left is taken over whole, and a record that stands in the way, a
session's lease or a release record that is past its deadline, sends the attach to wait again.

The wait for a holder is bounded. It ends at the deadline of the lease that held the device when the attach first
saw it held, plus one sweep, so a holder that renews for ever cannot keep an attach waiting for ever; an attach
that waits on a lease past its deadline starts a sweep, since nothing else would carry out the end of a lease
whose session has gone. The two ways of waiting are handed in, for this module runs no process: the dispatcher
makes the boot a metered run under the wrapper, and a booted device's wait a plain wait in the queue.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Callable, Optional, Protocol, Sequence, TextIO, Tuple, Union

from broker import devices, protocol
from broker.clock import Clock
from broker.devicetools import Failure, Listing
from broker.errors import AttachRefused
from broker.leaf import Admitted, Cleared, Waiting
from broker.leases import Lease, LeaseStore
from broker.policy import Device
from broker.tickets import Applicant, Ticket
from broker.waiter import GaveUp


class Simulators(Protocol):
    """What the verb needs of the tool that makes and lists simulators."""

    def list(self) -> Union[Listing, Failure]: ...

    def boot_command(self, device: Device) -> Union[Tuple[str, ...], Failure]: ...


@dataclass(frozen=True)
class Client:
    """Whose attach it is: the client's process, its working directory, its session and its project."""

    pid: int
    cwd: str
    session: str
    project: str


# The run of a boot under a slot, as the dispatcher makes it: waits for the slot, runs the command under the
# wrapper, and calls the hook with the run's ticket and the command's status; returns the run's exit status.
WithSlot = Callable[[Applicant, Callable[[Ticket, int], None]], int]
# The wait of an attach that needs no slot: until its device is free, or the wait ends.
WithoutSlot = Callable[[Applicant], Union[Admitted, Cleared, GaveUp]]


class _Blocked(Exception):
    """The take-over found a record in its way: the device is held again, and the attach waits for it."""


class Attach:
    """One attach: finds the device, waits for it, and leases it. An object serves one attach."""

    def __init__(
        self,
        simulators: Simulators,
        leases: LeaseStore,
        clock: Clock,
        cap_seconds: int,
        out: TextIO,
        sweep_started: Callable[[], None],
    ) -> None:
        self._simulators = simulators
        self._leases = leases
        self._clock = clock
        self._cap = cap_seconds
        self._out = out
        self._sweep_started = sweep_started
        self._device: Optional[Device] = None  # the device of the round under way
        self._limit: Optional[int] = None  # when the wait for a holder ends, once something holds the device
        self._waiting: Optional[Waiting] = None  # what the latest failed attempt of the round said
        self._attempts = 0  # the failed attempts of the round
        self._ran = False  # whether the round's boot ran

    # Finding the device ------------------------------------------------------------------------------

    def look_up(self, argument: str) -> Device:
        """The simulator `argument` names, by its identifier in any case or else by its name.

        A simulator that bears the broker's prefix is refused, and so is a name that two simulators share,
        which is asked to be given as the identifier of one of them.
        """
        listed = self._listing()
        by_identifier = [device for device in listed if device.udid and device.udid.upper() == argument.upper()]
        found = by_identifier or [device for device in listed if device.name == argument]
        if not found:
            raise AttachRefused(protocol.TEXT_ATTACH_NONE.format(argument=argument))
        for device in found:
            if devices.has_prefix(device.name):
                raise AttachRefused(
                    protocol.TEXT_ATTACH_PREFIXED.format(
                        name=device.name, identifier=device.udid, prefix=protocol.DEVICE_PREFIX
                    )
                )
        if len(found) > 1:
            raise AttachRefused(
                protocol.TEXT_ATTACH_AMBIGUOUS.format(
                    count=len(found), name=argument, identifiers=", ".join(device.udid for device in found)
                )
            )
        return found[0]

    def _listing(self) -> Sequence[Device]:
        listing = self._simulators.list()
        if isinstance(listing, Failure):
            raise AttachRefused(protocol.TEXT_ATTACH_UNLISTED.format(reason=listing.reason))
        return listing.devices

    # The ticket --------------------------------------------------------------------------------------

    def applicant(self, device: Device, client: Client) -> Applicant:
        """The applicant an attach waits as: an interactive run of kind `startup`, whose ticket names the device
        by its identifier and needs a slot when the device is not booted. Its command is the tool's, to boot it."""
        command = self._simulators.boot_command(device)
        if isinstance(command, Failure):
            raise AttachRefused(command.reason)
        return Applicant(
            pid=client.pid,
            cwd=client.cwd,
            command=command,
            session=client.session,
            project=client.project,
            klass=protocol.CLASS_INTERACTIVE,
            kind=protocol.KIND_STARTUP,
            device=device.udid,
            needs_slot=device.state != protocol.STATE_BOOTED,
        )

    # The wait ----------------------------------------------------------------------------------------

    def keep_waiting(self, waiting: Waiting) -> bool:
        """Whether the wait goes on, asked after each attempt that failed.

        The wait for a holder ends at the deadline of the lease that held the device when the attach first saw
        it held, plus one sweep: a deadline that has passed already is one sweep from now. A device that a ticket
        is booting has no deadline, and that wait is bounded by the wait's own timeout. An attempt that finds
        the holder's lease past its deadline starts a sweep, which carries out its end: the sweep that the
        attach's first attempt started is the first.
        """
        self._waiting = waiting
        first = self._attempts == 0
        self._attempts += 1
        holding = waiting.holding
        if holding is None:
            return True
        now = self._clock.now()
        if self._limit is None and holding.until is not None:
            self._limit = max(holding.until, now) + protocol.SWEEP_WAIT_SECONDS
        if holding.ended and not first:
            self._sweep_started()
        return self._limit is None or now < self._limit

    def _gave_up(self) -> int:
        """The exit status of a wait that ended: for a holder, when something held the device at the end."""
        held = self._waiting is not None and self._waiting.holding is not None
        return protocol.EXIT_ATTACH_HELD if held else protocol.EXIT_TIMEOUT

    # The attach --------------------------------------------------------------------------------------

    def run(self, argument: str, client: Client, with_slot: WithSlot, without_slot: WithoutSlot) -> int:
        """Leases the device `argument` names and returns the exit status: 0 when the device is leased.

        A boot that exits with a status leaves no lease, and its status is the attach's. A wait that ends
        exits with the code for a holder when something held the device at the end, and with the timeout's
        otherwise. Anything that makes the device held again, or finds it no longer booted, starts another
        round with a ticket of its own.
        """
        device = self.look_up(argument)
        while True:
            done = self._round(device, client, with_slot, without_slot)
            if done is not None:
                return done
            device = self.look_up(device.udid)  # as it is now: it may have changed state while the attach waited

    def _round(self, device: Device, client: Client, with_slot: WithSlot, without_slot: WithoutSlot) -> Optional[int]:
        """One wait and, if it ends well, one lease; the exit status, or None when the attach must ask again."""
        self._device, self._waiting, self._attempts, self._ran = device, None, 0, False
        applicant = self.applicant(device, client)
        if applicant.needs_slot:
            try:
                status = with_slot(applicant, self._booted)
            except _Blocked:
                return None
            return status if self._ran else self._gave_up()
        outcome = without_slot(applicant)
        if isinstance(outcome, GaveUp):
            return self._gave_up()
        assert isinstance(outcome, Cleared), "an applicant that needs no slot is cleared and takes none"
        try:
            if self.look_up(device.udid).state != protocol.STATE_BOOTED:
                return None  # a sweep shut the device down while the attach waited: it needs a slot to boot
            self._lease(outcome.ticket)
        except _Blocked:
            return None
        finally:
            os.close(outcome.ticket.fd)
        return 0

    def _booted(self, ticket: Ticket, status: int) -> None:
        """The hook of the run that boots the device, called once the command has ended, with the ticket held."""
        self._ran = True
        if status == 0:
            self._lease(ticket)

    def _lease(self, ticket: Ticket) -> None:
        """Takes the device over with a lease of the ticket's, and prints the lines; a record in the way is
        `_Blocked`."""
        device = self._device
        assert device is not None, "a lease is made in a round"
        record = ticket.record
        lease = Lease(
            device=device.udid,
            ticket=record.id,
            session=record.session,
            cwd=record.cwd,
            command=record.command,
            deadline=self._clock.now() + self._cap,
            disposition=protocol.DISPOSITION_SHUTDOWN,
        )
        if self._leases.take_over(lease) is not None:
            raise _Blocked()
        for line in protocol.DRIVE_ATTACH_LINES:
            self._say(line.format(device=device.udid, name=device.name, lease=device.udid, deadline=lease.deadline))

    def _say(self, line: str) -> None:
        self._out.write(line + "\n")
        self._out.flush()
