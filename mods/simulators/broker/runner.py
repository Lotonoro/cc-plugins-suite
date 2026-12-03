"""The metered runner: the client that waits for a slot, holds it, and runs the command under it.

One process does all of it, as `sim-lock.sh` does, so a take-time check that fails leaves the
process that failed still waiting, and the process's exit is the session's notice that the run
ended. After the waiter admits it, the client holds the slot's flock and its ticket's on two
descriptors and starts the wrapper with both inherited, so the client and the wrapper both hold
the flocks. It then waits until the wrapper is gone. Killing the client therefore leaves the slot
held and the ticket alive until the command's group leader has exited, and killing the wrapper
frees both. The command gets neither descriptor, so a daemon it leaves holds neither.

Before admission nothing handles INT, TERM or HUP, as in the script: the process ends by the
signal. After it, the client passes each to the wrapper, which sends it to the command's group,
and goes on waiting, so the slot stays held until the command is gone.

A client that is given a `Handoff` makes its ticket's scratch directory once the ticket is
admitted, and starts the command in the client's environment with the name its device must bear,
the prefix, the ticket's identifier and that directory added: the name alone ties whatever device
the command makes to the ticket, which the sweep reads when the run is gone.

A client that is given an `after` hook calls it once the command has ended and its length is
recorded, while it still holds the slot's flock and the ticket's: a record it makes there takes over
from the ticket with the ticket alive until the record is made, so a device is never left with no
owner between the two.
"""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Union

from broker import devices, protocol, wrapper
from broker.errors import WrapperError
from broker.leaf import Admitted, Cleared
from broker.scratch import Scratch
from broker.tickets import Applicant, Ticket
from broker.waiter import GaveUp, Waiter

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RunLimits:
    """How long a command may run, how long its leader has between TERM and KILL, and what is said at the limit."""

    run_limit_seconds: int = protocol.RUN_LIMIT_SECONDS  # 0 for no limit
    kill_grace_seconds: int = protocol.KILL_GRACE_SECONDS
    limit_line: str = protocol.LINE_RUN_LIMIT  # with `{limit}` in it


@dataclass(frozen=True)
class Handoff:
    """What the command of a run is handed: the client's environment, and where its directory is made."""

    environ: Mapping[str, str]
    scratch: Scratch

    def environment(self, ticket_id: str) -> Dict[str, str]:
        """Makes the ticket's scratch directory, and returns the environment its command starts in."""
        return devices.handoff(self.environ, ticket_id, self.scratch.make(ticket_id))


class SignalForwarder:
    """Passes signals to the wrapper, holding those that arrive before it exists."""

    SIGNALS = wrapper.SIGNALS

    def __init__(self) -> None:
        self._wrapper: Optional["subprocess.Popen[bytes]"] = None
        self._pending: List[int] = []

    def handle(self, signum: int, frame: object = None) -> None:
        if self._wrapper is None:
            self._pending.append(signum)
        else:
            self._wrapper.send_signal(signum)

    def attach(self, process: "subprocess.Popen[bytes]") -> None:
        """Starts passing signals to `process`, after those held, in the order they came."""
        self._wrapper = process
        while self._pending:
            process.send_signal(self._pending.pop(0))


@contextmanager
def _handlers(forwarder: SignalForwarder) -> Iterator[None]:
    previous: Dict[int, Any] = {}
    for sig in forwarder.SIGNALS:
        previous[sig] = signal.signal(sig, forwarder.handle)
    try:
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


@contextmanager
def _interrupt_ends_the_process() -> Iterator[None]:
    """Gives INT its default effect while the run waits, as the script's has: Python would raise."""
    previous = signal.signal(signal.SIGINT, signal.SIG_DFL)
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, previous)


def wait_in_the_queue(waiter: Waiter, applicant: Applicant) -> Union[Admitted, Cleared, GaveUp]:
    """The waiter's wait for the applicant, in which INT ends the process, as it does while a run waits.

    A run under a slot waits so, and so does a client that waits for a device and takes no slot.
    """
    with _interrupt_ends_the_process():
        return waiter.wait(applicant)


def run_in_wrapper(
    held: Sequence[int],
    command: Sequence[str],
    limits: RunLimits,
    python: str = sys.executable,
    environment: Optional[Mapping[str, str]] = None,
) -> int:
    """Runs `command` under the wrapper, which inherits the descriptors `held`; returns the status.

    The descriptors are the run's slot and ticket, whose flocks the wrapper then holds for as long
    as the command's leader lives. The caller keeps and closes its own. The status is the command's,
    128+N when signal N killed it, and 124 when it ran past the limit; a wrapper that cannot be
    started is a WrapperError. The wrapper, and so the command, starts in `environment` when one is
    given, and in the process's own otherwise.
    """
    forwarder = SignalForwarder()
    with _handlers(forwarder):
        try:
            process = subprocess.Popen(
                wrapper.argv(limits.run_limit_seconds, limits.kill_grace_seconds, command, python, limits.limit_line),
                pass_fds=tuple(held),
                env=environment,
            )
        except OSError as err:
            raise WrapperError(f"cannot start the wrapper {python}: {err.strerror or err}") from err
        forwarder.attach(process)
        logger.debug("[RUNNER] wrapper %s started for %s", process.pid, command[0])
        return wrapper.exit_status(process.wait())


def metered_run(
    waiter: Waiter,
    applicant: Applicant,
    limits: RunLimits = RunLimits(),
    python: str = sys.executable,
    handoff: Optional[Handoff] = None,
    after: Optional[Callable[[Ticket, int], None]] = None,
) -> int:
    """Waits for a slot, runs the applicant's command under it, and returns the run's exit status.

    75 when the wait reached the timeout, and the command did not run. A command that ran has its
    length recorded, whatever its status, once it is over and before the slot and the ticket are let
    go. With a `handoff` the command is handed its ticket's device name and directory, and a
    directory that cannot be made ends the run before the command starts.

    `after`, when given, is called with the run's ticket and the command's status once the length is
    recorded, while the slot and the ticket are still held: the one place a client can make a record
    that takes over from the ticket, with the ticket alive until it is made. A failure of it ends the
    run with that failure, the descriptors closed, and the command's status is lost.

    The command runs under a slot, so an applicant that needs none is no run for this: it is a ValueError,
    raised before any ticket is made.
    """
    if not applicant.needs_slot:
        raise ValueError("a run under a slot is made of an applicant that needs one")
    outcome = wait_in_the_queue(waiter, applicant)
    if isinstance(outcome, GaveUp):
        return protocol.EXIT_TIMEOUT
    assert isinstance(outcome, Admitted), "an applicant that needs a slot is admitted with one"
    try:
        environment = None if handoff is None else handoff.environment(outcome.ticket.record.id)
        status = run_in_wrapper((outcome.fd, outcome.ticket.fd), applicant.command, limits, python, environment)
        waiter.finish(outcome)
        if after is not None:
            after(outcome.ticket, status)
        return status
    finally:
        os.close(outcome.fd)
        os.close(outcome.ticket.fd)
