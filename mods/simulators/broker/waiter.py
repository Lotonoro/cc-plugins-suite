"""The waiter: attempts until admitted, and says what it is waiting for as the script does.

LOCK-PROTOCOL.md section 5.1 is the contract. The waiter makes its ticket, which puts the run in the
queue, and its first attempt at once, and sleeps the poll time after each failed one. A run admitted
at its first attempt prints nothing. After the first failed attempt it prints the waiting line,
lists the holders and says its ticket, once. After a later failed attempt it prints a repeat when
`waited` has reached the repeat mark, and gives up when `waited` has reached the timeout. `waited`
is read after each failed attempt, in whole seconds since the first attempt began, so the time an
attempt takes counts: a second of `iostat`, or a wait for the gate.

A call may have a wait limit, which takes the timeout's place: the most seconds the call waits, counted from the
first attempt of its first wait and not from that of each, so that a call that waits again, as an attach does when
a lease takes its device between two waits, waits for what is left of it. What is counted is the call's time, so
the time between two waits, such as an attach's boot, counts too. The wait gives up at the first reading that is at
or past the limit, and the lines of giving up and of a repeat say the seconds that reading counted: a repeat in a
later wait says those of the call, while its marks are the wait's own. The limit ends a wait that has not been
granted and no more: it never takes back a grant, nor reaches what the grant is for.

The waiter holds neither the gate nor a slot while it sleeps, so a script waiter can take any
free slot, and its own process is the one that takes when its check passes. It holds its ticket,
which is how the queue knows it is there, and each attempt stamps the ticket with the time of the
poll, which is how the queue knows it is still polling: it lets the ticket go when it gives up or
fails, and hands it on with the slot when it is admitted. A wait that gives up, whatever ended it,
keeps the place of its ticket first, for the ticket of the call that is run again to take (see the
leaf); a ticket that is admitted or cleared keeps none, and nor does one that an exception ends. The places only
advise: a place that cannot be kept, or that the ticket cannot take, is said in one line and costs the call nothing,
which gives up, or waits for its slot, as it would have.

A ticket that names a device, and so waits for it, can be in no place of the order: it then says what it
waits for and that it has no place, and lists no holders of slots, since it waits for no slot. A ticket that
needs no slot is returned cleared, with its ticket, as one that is admitted is returned with its slot. A
client that must not wait on, as an attach must not wait for a holder that renews for ever, gives the waiter a
`keep_waiting`, which is asked after each failed attempt, with what the attempt said, and ends the wait,
as the timeout does, by answering that the wait is not to go on.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, List, Optional, TextIO, Union

from broker import protocol
from broker.clock import Clock
from broker.errors import BrokerError, StateError
from broker.leaf import Admitted, Cleared, TakeTimeLeaf, Waiting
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
    """The wait reached the timeout, or the call's wait limit: the seconds counted at the last reading, and the last
    reason."""

    waited: int
    reason: str


class Waiter:
    """Waits for admission through the take-time leaf, writing what it says to `err`.

    `notice`, when given, is one line printed once before the first waiting line: how a root with
    no configuration says so. `after_first_attempt`, when given, is called once, after the first
    attempt has ended in a slot or in its first lines and before the waiter sleeps or returns, with
    the gate not held; the slot the attempt took, if it took one, is: how the client starts its
    sweep, which must neither delay the ticket's line nor the slot. `keep_waiting`, when given, is called
    after each failed attempt, after the first attempt's lines and its hook, with what the attempt said it
    waits for: the wait ends, as at the timeout, when it answers false. `wait_limit`, when given, is the call's
    limit in seconds, which takes the timeout's place: a waiter serves one call, whatever the number of waits it
    makes.
    """

    def __init__(
        self,
        leaf: TakeTimeLeaf,
        clock: Clock,
        err: TextIO,
        timing: Timing = Timing(),
        notice: Optional[str] = None,
        after_first_attempt: Optional[Callable[[], None]] = None,
        keep_waiting: Optional[Callable[[Waiting], bool]] = None,
        wait_limit: Optional[int] = None,
    ) -> None:
        self.leaf = leaf
        self.clock = clock
        self.err = err
        self.timing = timing
        self.notice = notice
        self.after_first_attempt = after_first_attempt
        self.keep_waiting = keep_waiting
        self.wait_limit = wait_limit
        self._call_began: Optional[int] = None  # the second of the call's first attempt, once it has been made

    def wait(self, applicant: Applicant) -> Union[Admitted, Cleared, GaveUp]:
        """Waits in the queue as `applicant`, and returns the slot taken, the clearing or the giving up.

        An admitted run's ticket, and its slot, are the caller's to close, and so is the ticket of a
        run that is cleared, which took no slot. A run that gives up keeps the place of its ticket and
        lets the ticket go, and one that is stopped by an exception only lets it go.
        """
        not_taken: List[StateError] = []
        ticket = self.leaf.enter(applicant, not_taken.append)
        outcome: Optional[Union[Admitted, Cleared, GaveUp]] = None
        try:
            for err in not_taken:  # the leaf hands over at most the one, and it is said before the first attempt
                self._say(protocol.LINE_PLACE_NOT_TAKEN.format(reason=err))
            outcome = self._attempts(ticket)
            if isinstance(outcome, GaveUp):
                self._keep_place(ticket)
            return outcome
        finally:
            if not isinstance(outcome, (Admitted, Cleared)):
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

    def _keep_place(self, ticket: Ticket) -> None:
        """Keeps the place of the ticket of a call that gave up. A place that cannot be kept is said and costs the
        call nothing: it gives up as it would have."""
        try:
            self.leaf.keep_place(ticket)
        except StateError as err:
            logger.debug("[WAITER] the place of the ticket was not kept: %s", err)
            self._say(protocol.LINE_PLACE_NOT_KEPT.format(reason=err))

    def _attempts(self, ticket: Ticket) -> Union[Admitted, Cleared, GaveUp]:
        started = self.clock.now()
        if self._call_began is None:
            self._call_began = started
        earlier = started - self._call_began  # the seconds of the call before this wait, which are none in its first
        repeat_at = self.timing.status_seconds
        first_attempt = True
        while True:
            attempt = self.leaf.attempt(ticket)
            if isinstance(attempt, (Admitted, Cleared)):
                self._after_the_first(first_attempt)
                return attempt
            waited = self.clock.now() - started
            if self.wait_limit is None:
                counted, bound = waited, self.timing.timeout_seconds
            else:
                counted, bound = earlier + waited, self.wait_limit  # the call's own seconds, against its own limit
            if first_attempt:
                self._say_first(ticket, attempt)
                self._after_the_first(first_attempt)
                first_attempt = False
            elif self.timing.status_seconds > 0 and waited >= repeat_at:
                # The marks are the wait's own, from its first attempt; the seconds the line says are the call's.
                self._say(protocol.LINE_STILL_WAITING.format(waited=counted, reason=attempt.reason))
                repeat_at = waited + self.timing.status_seconds
            go_on = self.keep_waiting is None or self.keep_waiting(attempt)
            if counted >= bound or not go_on:
                self._say(protocol.LINE_GAVE_UP.format(waited=counted, reason=attempt.reason))
                return GaveUp(counted, attempt.reason)
            self.clock.sleep(self.timing.poll_seconds)

    def _after_the_first(self, first_attempt: bool) -> None:
        if first_attempt and self.after_first_attempt is not None:
            self.after_first_attempt()

    def _say_first(self, ticket: Ticket, attempt: Waiting) -> None:
        if self.notice is not None:
            self._say(self.notice)
        if attempt.place is None:  # in no place of the order: it waits for a device, and for no slot
            self._say(protocol.LINE_WAITING_UNPLACED.format(reason=attempt.reason))
            self._say(protocol.LINE_TICKET_UNPLACED.format(id=ticket.record.id))
            return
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
