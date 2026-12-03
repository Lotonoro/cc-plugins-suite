"""The waiter: attempts until admitted, and says what it is waiting for as the script does.

LOCK-PROTOCOL.md section 5.1 is the contract. The waiter makes its ticket, which puts the run in the
queue, and its first attempt at once, and sleeps the poll time after each failed one. A run admitted
at its first attempt prints nothing. After the first failed attempt it prints the waiting line,
lists the holders and says its ticket, once. After a later failed attempt it prints a repeat when
`waited` has reached the repeat mark, and gives up when `waited` has reached the timeout. `waited`
is read after each failed attempt, in whole seconds since the first attempt began, so the time an
attempt takes counts: a second of `iostat`, or a wait for the gate.

The waiter holds neither the gate nor a slot while it sleeps, so a script waiter can take any
free slot, and its own process is the one that takes when its check passes. It holds its ticket,
which is how the queue knows it is there, and each attempt stamps the ticket with the time of the
poll, which is how the queue knows it is still polling: it lets the ticket go when it gives up or
fails, and hands it on with the slot when it is admitted.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, Optional, TextIO, Union

from broker import protocol
from broker.clock import Clock
from broker.errors import BrokerError
from broker.leaf import Admitted, TakeTimeLeaf, Waiting
from broker.tickets import Applicant, Ticket

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Timing:
    """The seconds a wait runs by. They are constants, not settings: the script's own."""

    poll_seconds: int = protocol.POLL_SECONDS
    timeout_seconds: int = protocol.TIMEOUT_SECONDS
    status_seconds: int = protocol.STATUS_SECONDS  # 0 for no repeats


@dataclass(frozen=True)
class GaveUp:
    """The wait reached the timeout: the seconds waited at the last reading, and the last reason."""

    waited: int
    reason: str


class Waiter:
    """Waits for admission through the take-time leaf, writing what it says to `err`.

    `notice`, when given, is one line printed once before the first waiting line: how a root with
    no configuration says so. `after_first_attempt`, when given, is called once, after the first
    attempt has ended in a slot or in its first lines and before the waiter sleeps or returns, with
    the gate not held; the slot the attempt took, if it took one, is: how the client starts its
    sweep, which must neither delay the ticket's line nor the slot.
    """

    def __init__(
        self,
        leaf: TakeTimeLeaf,
        clock: Clock,
        err: TextIO,
        timing: Timing = Timing(),
        notice: Optional[str] = None,
        after_first_attempt: Optional[Callable[[], None]] = None,
    ) -> None:
        self.leaf = leaf
        self.clock = clock
        self.err = err
        self.timing = timing
        self.notice = notice
        self.after_first_attempt = after_first_attempt

    def wait(self, applicant: Applicant) -> Union[Admitted, GaveUp]:
        """Waits in the queue as `applicant`, and returns the slot taken or the giving up.

        An admitted run's ticket, and its slot, are the caller's to close. A run that gives up, or
        is stopped by an exception, lets its ticket go.
        """
        ticket = self.leaf.enter(applicant)
        outcome: Optional[Union[Admitted, GaveUp]] = None
        try:
            outcome = self._attempts(ticket)
            return outcome
        finally:
            if not isinstance(outcome, Admitted):
                os.close(ticket.fd)

    def finish(self, admitted: Admitted) -> None:
        """Records how long the run lasted, from its grant to now.

        A length that cannot be recorded is said and costs the run nothing: its status is the
        command's.
        """
        granted = admitted.ticket.record.granted
        assert granted is not None, "an admitted ticket is granted"
        seconds = self.clock.now() - granted
        try:
            self.leaf.finish(admitted.ticket, seconds)
        except BrokerError as err:
            logger.debug("[WAITER] the length of the run was not recorded: %s", err)
            self._say(protocol.LINE_NOT_RECORDED.format(reason=err))

    def _attempts(self, ticket: Ticket) -> Union[Admitted, GaveUp]:
        started = self.clock.now()
        repeat_at = self.timing.status_seconds
        first_attempt = True
        while True:
            attempt = self.leaf.attempt(ticket)
            if isinstance(attempt, Admitted):
                self._after_the_first(first_attempt)
                return attempt
            waited = self.clock.now() - started
            if first_attempt:
                self._say_first(ticket, attempt)
                self._after_the_first(first_attempt)
                first_attempt = False
            elif self.timing.status_seconds > 0 and waited >= repeat_at:
                self._say(protocol.LINE_STILL_WAITING.format(waited=waited, reason=attempt.reason))
                repeat_at = waited + self.timing.status_seconds
            if waited >= self.timing.timeout_seconds:
                self._say(protocol.LINE_GAVE_UP.format(waited=waited, reason=attempt.reason))
                return GaveUp(waited, attempt.reason)
            self.clock.sleep(self.timing.poll_seconds)

    def _after_the_first(self, first_attempt: bool) -> None:
        if first_attempt and self.after_first_attempt is not None:
            self.after_first_attempt()

    def _say_first(self, ticket: Ticket, attempt: Waiting) -> None:
        if self.notice is not None:
            self._say(self.notice)
        self._say(protocol.LINE_WAITING.format(reason=attempt.reason))
        for holder in self.leaf.family.list_holders():
            self._say(holder)
        self._say(
            protocol.LINE_TICKET.format(
                id=ticket.record.id,
                place=attempt.place,
                estimate=protocol.estimate_text(attempt.estimate, attempt.overdue),
            )
        )

    def _say(self, line: str) -> None:
        self.err.write(line + "\n")
        self.err.flush()
