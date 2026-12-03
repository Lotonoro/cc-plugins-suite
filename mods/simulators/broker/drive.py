"""The drive verbs: the lease a startup makes, a renewal and an end.

The lease of an attach, which leases a device that was there before, is made by the attach verb; a renewal and
an end change a lease whichever made it, and what the sweep does at its end is its disposition's.

A drive's device is made by the command of `drive start`, which the dispatcher runs as a metered run:
it waits for a slot as an interactive run of kind `startup`, and the command makes the device under the
name the ticket gives it. A command that succeeded leaves a device that must stay its session's while
the session drives it outside admission, and must not outlive the session: `started` makes the device's
lease from the run's own ticket, once the command has ended and while the client still holds the ticket,
so the ticket's flock is the owner until the lease is, and no sweep finds the device with none.

`renew` and `end` change the lease and nothing else. Neither waits for a slot, since an idle device
costs next to nothing. The lease store owns the record and every change to it, so that a renewal and
an end can never interleave with each other or with a sweep's reading; this module decides only what
a verb says of the result. `end` makes the lease due and hands the deletion to the sweep it is given,
the one executor every end of a lease goes through, so a device is deleted once whoever gets to it.

The module reads no environment and starts no process: the dispatcher hands it the store, the clock,
the cap and the sweep.
"""

from __future__ import annotations

from typing import Callable, TextIO

from broker import devices, protocol
from broker.clock import Clock
from broker.errors import LeaseNotLive, NotEnded
from broker.leases import Lease, LeaseStore
from broker.scratch import Scratch
from broker.tickets import Ticket


class Drive:
    """The verbs of a drive on one state root's leases, saying what they print on `out`."""

    def __init__(self, leases: LeaseStore, clock: Clock, cap_seconds: int, scratch: Scratch, out: TextIO) -> None:
        self._leases = leases
        self._clock = clock
        self._cap = cap_seconds
        self._scratch = scratch
        self._out = out

    def started(self, ticket: Ticket, status: int) -> None:
        """Makes the lease of the ticket's device when the command of the startup exited 0.

        This is the run's last write, made while the client holds the ticket's flock. A command that
        exited with another status leaves no lease: its device is a dead ticket's, which the next sweep
        deletes. The lease's session, directory and command are the ticket's, and its deadline is the
        cap from now. It prints the device, the ticket's scratch directory, the lease and the deadline.
        """
        if status != 0:
            return
        record = ticket.record
        device = devices.device_name(record.id)
        deadline = self._clock.now() + self._cap
        self._leases.write(
            Lease(
                device=device,
                ticket=record.id,
                session=record.session,
                cwd=record.cwd,
                command=record.command,
                deadline=deadline,
                disposition=protocol.DISPOSITION_DELETE,
            )
        )
        for line in protocol.DRIVE_START_LINES:
            self._say(line.format(device=device, scratch=self._scratch.path(record.id), lease=device, deadline=deadline))

    def renew(self, name: str) -> None:
        """Moves the deadline of the lease `name` to the cap from now, and prints it.

        A lease that is not live is refused, whether or not a sweep has carried out its end.
        """
        lease = self._leases.renew(name, self._cap)
        if lease is None:
            raise LeaseNotLive(name)
        self._say(protocol.LINE_DRIVE_DEADLINE.format(deadline=lease.deadline))

    def end(self, name: str, sweep: Callable[[str], int]) -> None:
        """Makes the lease `name` due and runs `sweep` for its device, which returns its exit status.

        The end is made when no lease is left afterwards, whoever carried it out: the record is gone, or it
        is a release record, into which the sweep turns the lease of an attach and which holds nothing of
        the session. A sweep that ran another device's deletion and failed it has not failed this one. A
        lease that stays is due, so no renewal can revive it and the next sweep carries out its end.
        """
        if self._leases.mark_due(name) is None:
            raise LeaseNotLive(name)
        code = sweep(name)
        if self._leases.holds(name):
            raise NotEnded(name, self._why_it_stays(code))

    @staticmethod
    def _why_it_stays(sweep_status: int) -> str:
        if sweep_status == protocol.EXIT_SWEEP_NOT_RUN:
            return protocol.NOT_ENDED_NO_SWEEP.format(seconds=protocol.SWEEP_WAIT_SECONDS)
        return protocol.NOT_ENDED_LEFT

    def _say(self, line: str) -> None:
        self._out.write(line + "\n")
        self._out.flush()
