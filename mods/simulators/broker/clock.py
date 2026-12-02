"""The clock: the epoch second the admission rule reads, and the sleep between a waiter's attempts.

The take-time leaf and the waiter are given a `Clock`, so a test moves time by hand and a run of
minutes takes no time. `SystemClock` is the real one. The epoch second is a whole number, as
`date +%s` prints it, which is what the last-start file holds. The functions below the clocks put a
time in the words a person reads, and back: a stamp for an epoch second and the epoch second a
stamp says.
"""

from __future__ import annotations

import time
from typing import Optional, Protocol

from broker import protocol


class Clock(Protocol):
    def now(self) -> int: ...

    def sleep(self, seconds: float) -> None: ...


class SystemClock:
    def now(self) -> int:
        return int(time.time())

    def sleep(self, seconds: float) -> None:
        time.sleep(seconds)


def local_stamp(epoch: int) -> str:
    """The local time of an epoch second to the second, with no zone: the owner record's `started`."""
    return time.strftime(protocol.OWNER_TIME_FORMAT, time.localtime(epoch))


def epoch_of_stamp(text: str) -> Optional[int]:
    """The epoch second a `local_stamp` says, or None when `text` is not one."""
    try:
        return int(time.mktime(time.strptime(text, protocol.OWNER_TIME_FORMAT)))
    except (ValueError, OverflowError):  # not a stamp, or one the platform's time cannot hold
        return None
