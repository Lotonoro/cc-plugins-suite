"""The policy core: the whole admission check order and the queue's order, from values alone.

It has no I/O and reads no clock, so every rule is tested from inputs. The order is
`sim-lock.sh`'s, as its `admit()` runs it, with the queue's turn added, and the decision is staged
so that the CPU is sampled only when it can matter:

1. every broker slot held: wait, and nothing else is looked at;
2. another run holding a slot, and the last start less than the settle time ago: wait;
3. a ticket that is not first in the queue's order: wait for the ones ahead of it;
4. a minimum idle above 0 and no sample given: ask for one (`Verdict.SAMPLE`);
5. with the sample given, admit or wait with the reason.

A caller that gets `Verdict.SAMPLE` takes the sample and calls `decide` again with it. Only the
first ticket in the order gets that far, so one sample serves every waiter. Later changes add their
stages to this module, so a new admission rule is one edit here.

The queue's order is the order the grants will come in, found by making them one at a time: the
next grant goes to an interactive ticket before a batch one, within a class to the project, then
the session, granted least recently, then to the ticket that arrived first. A batch ticket that has
waited `AGING_SECONDS`, and has been passed over by the grant of an interactive ticket that arrived
after it, goes ahead of every other, the oldest first. A ticket whose client has not
polled for `PASSED_OVER_SECONDS` is in no place of that order, and the ones behind it move up: its
client may be stopped, and nobody waits behind a ticket that cannot take its turn. The estimates play
the same grants against the slots' holders and the history of run lengths.

A ticket can name the device it is for, which an attach's does, and the core takes which devices are held
as an input. A ticket that waits for a held device is in no place of the order, as one that is passed over
is, and it waits for the holder alone, before any check of a slot or of the CPU: the others are placed,
estimated and admitted as if it were not there, so a slot that is free does not wait for it. It keeps what
its arrival gives it, so that when its device is free it is in the order again where that puts it. A ticket
that needs no slot is in no place either, and is admitted at once when its device is free, whatever the
slots, the settle time and the CPU are.

After an admit the caller takes the slot, and the take can still find none free, as check 5 of
LOCK-PROTOCOL.md section 3 says: `take_failed` is the decision then.

The sweep's decision is here too, from a listing of devices, what each ticket record of the state
root says, the leases and the time: which devices to delete, which dead tickets to retire and which
leases to clear. A device is the broker's to delete only when it bears the prefix and the identifier
of a ticket of this state root that is dead, and no live lease names it. Every other device is left:
one without the prefix is the user's, one whose ticket has no record here is another state root's,
and one whose record, or whose lease's record, cannot be read counts as alive. Whether a lease is
live is the lease's own say (`broker.leases`), so the decision and the lease store never differ.

The decision also says what becomes of the leases of an attach, whose device exists already and is
never deleted: a lease that is not live is released into a release record, and the device of a
release record that is not live is shut down when it is booted and the listing gives the boot time the
record kept, and the record cleared once it is not booted. A device that was booted again since is the
user's: it is left booted and its record cleared. A device is shut down only through a release record
that names it, by its identifier.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Mapping, Optional, Sequence, Tuple, Union

from broker import devices, protocol
from broker.leases import Lease, LeaseReading


class Verdict(Enum):
    ADMIT = "admit"
    WAIT = "wait"
    SAMPLE = "sample"


@dataclass(frozen=True)
class Rules:
    """The settings the check order reads.

    `slots` is the broker's own count, c, which the take loop and checks 1 and 5 use. `window` is
    the number of slots the alone check and the holder listing look at: N, the script's MAX_RUNS,
    on a family the broker shares with the script, and `slots` otherwise. So `window >= slots`.
    """

    slots: int
    window: int
    settle_seconds: int
    min_idle_percent: int


@dataclass(frozen=True)
class Measured:
    """A reading of a percentage: the idle CPU, or the free memory."""

    value: int


@dataclass(frozen=True)
class Unmeasurable:
    """The tool ran and printed nothing the adapter could read as a whole number."""


@dataclass(frozen=True)
class TimedOut:
    """The tool did not finish within `seconds`, and was killed and reaped."""

    seconds: int


Sample = Union[Measured, Unmeasurable, TimedOut]


@dataclass(frozen=True)
class Decision:
    verdict: Verdict
    reason: str


@dataclass(frozen=True)
class Queued:
    """A ticket waiting, as the order reads it; `arrived` and `polled`, the time of its client's latest
    poll, are epoch seconds. It waits for a slot unless `needs_slot` is false, and for the device it names,
    if it names one, to be free."""

    id: str
    klass: str
    kind: str
    session: str
    project: str
    arrived: int
    polled: int
    device: Optional[str] = None
    needs_slot: bool = True


@dataclass(frozen=True)
class Holding:
    """What holds a device a ticket waits for: the `session` that holds it, and `until`, the epoch second its
    lease runs to, or None when it holds the device through a ticket that has made no lease yet, since it is
    starting the device. `ended` is true when the lease is past its deadline and no sweep has yet carried out
    its end: the session is then gone, whatever it is called, and the device is held only until that sweep."""

    session: str
    until: Optional[int] = None
    ended: bool = False


@dataclass(frozen=True)
class Grant:
    """A grant already made: when, to which class, project and session, and when its ticket arrived."""

    at: int
    klass: str
    project: str
    session: str
    arrived: int


@dataclass(frozen=True)
class Holder:
    """The broker's ticket that holds a slot: its kind, how long it has held the slot, and its
    identifier, which the order and the estimates ignore and the status names."""

    kind: str
    seconds: int
    ticket: str


@dataclass(frozen=True)
class Queue:
    """What the order and the estimates read: the tickets waiting, the grants made, the broker's ticket
    in each slot it holds (a slot held without one is held by the script), the lengths of the latest runs
    of each kind, and the devices that are held, by name."""

    waiting: Tuple[Queued, ...]
    grants: Tuple[Grant, ...]
    holders: Mapping[int, Holder]
    runs: Mapping[str, Tuple[int, ...]]
    held_devices: Mapping[str, Holding] = field(default_factory=dict)


@dataclass(frozen=True)
class Standing:
    """A ticket's place in the order, counted from 1, and its estimate in seconds (None: no estimate).

    `overdue` is true when the estimate is 0 and not because a slot is free: every slot is held, and
    the run that frees first has held its slot past the median length of its kind's runs. A ticket that
    waits for a held device, or that needs no slot, has no place and no estimate.
    """

    place: Optional[int]
    estimate: Optional[int]
    overdue: bool = False


@dataclass(frozen=True)
class Row:
    """A waiting ticket with its place, the reason it waits and its estimate.

    A ticket that is in no place of the order has no place and no estimate, and its reason says why:
    `passed_over` is true when it is because its client has stopped polling, and the reason of a ticket
    that waits for a held device names the holder.
    """

    ticket: Queued
    place: Optional[int]
    reason: str
    estimate: Optional[int]
    overdue: bool = False
    passed_over: bool = False


def _wait(reason: str) -> Decision:
    return Decision(Verdict.WAIT, reason)


def _all_held(rules: Rules) -> Decision:
    return _wait(protocol.REASON_ALL_HELD.format(slots=rules.slots))


def _settled(last_start: Optional[int], now: int, settle_seconds: int) -> bool:
    """Whether the settle time has passed; a missing or non-numeric last start counts as settled."""
    return last_start is None or now - last_start >= settle_seconds


def _after_sample(rules: Rules, alone: bool, sample: Sample) -> Decision:
    if isinstance(sample, Measured):
        if sample.value < rules.min_idle_percent:
            return _wait(
                protocol.REASON_BUSY.format(idle=sample.value, min_idle=rules.min_idle_percent)
            )
    elif isinstance(sample, TimedOut):
        # Not the unmeasurable case below, lone run or not: the script has no timeout and would
        # still be waiting on `iostat`, which overruns only on a badly loaded Mac, so admitting a
        # lone run here would start it into the load the check is for.
        return _wait(protocol.REASON_SAMPLE_TIMED_OUT.format(seconds=sample.seconds))
    elif not alone:
        # The idle percentage cannot be measured: a lone run starts, one beside another waits.
        # LOCK-PROTOCOL.md section 3.2 states the rule and how pango decided it.
        return _wait(protocol.REASON_UNMEASURABLE)
    return Decision(Verdict.ADMIT, protocol.REASON_ADMITTED)


def _shared_wait(rules: Rules, held: Sequence[bool], last_start: Optional[int], now: int) -> Optional[Decision]:
    """Checks 1 and 2, whose wait every ticket shares, or None when neither holds."""
    if len(held) != rules.window:
        raise ValueError(f"held has {len(held)} entries for a window of {rules.window}")
    if all(held[: rules.slots]):
        return _all_held(rules)
    if any(held) and not _settled(last_start, now, rules.settle_seconds):
        return _wait(protocol.REASON_SETTLING.format(settle=rules.settle_seconds))
    return None


def _cpu_check(rules: Rules, held: Sequence[bool], sample: Optional[Sample]) -> Decision:
    """The checks on the CPU, which only the first ticket in the order reaches."""
    if rules.min_idle_percent == 0:
        return Decision(Verdict.ADMIT, protocol.REASON_ADMITTED)
    if sample is None:
        return Decision(Verdict.SAMPLE, "")
    return _after_sample(rules, not any(held), sample)


def _behind(ahead: int, first_waits_for: Optional[str]) -> str:
    """The reason of a ticket with `ahead` tickets before it, and what the first waits for if known."""
    if first_waits_for is None:
        return protocol.REASON_BEHIND.format(ahead=ahead)
    return protocol.REASON_BEHIND_THE_FIRST.format(ahead=ahead, reason=first_waits_for)


def median(lengths: Sequence[int]) -> Optional[int]:
    """The median of the run lengths, whole seconds, or None before there are enough runs."""
    if len(lengths) < protocol.MIN_HISTORY_RUNS:
        return None
    ordered = sorted(lengths)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) // 2


def is_passed_over(ticket: Queued, now: int) -> bool:
    """Whether the ticket's client has stopped polling: its latest poll is over `PASSED_OVER_SECONDS` old.

    A client that is stopped or hung still holds its ticket's flock, so the ticket is alive; only
    the age of its poll says that nobody is waiting behind it. The client's next poll stamps the
    ticket before the order is read, and so puts it back.
    """
    return now - ticket.polled > protocol.PASSED_OVER_SECONDS


def holding_of(ticket: Queued, queue: Queue) -> Optional[Holding]:
    """What holds the device the ticket waits for, or None when it names none or its device is free."""
    return None if ticket.device is None else queue.held_devices.get(ticket.device)


def device_held(queue: Queue, me: str) -> Optional[Holding]:
    """What holds the device the ticket `me` waits for; None when it names none, its device is free, or
    `me` is not in the queue."""
    mine = _waiting(queue, me)
    return None if mine is None else holding_of(mine, queue)


def device_reason(holding: Holding) -> str:
    """What a ticket says it waits for when something holds its device."""
    if holding.ended:
        return protocol.REASON_DEVICE_ENDED
    if holding.until is None:
        return protocol.REASON_DEVICE_BOOTING.format(session=holding.session)
    return protocol.REASON_DEVICE_HELD.format(session=holding.session, deadline=holding.until)


def _takes_a_turn(ticket: Queued, queue: Queue) -> bool:
    """Whether the ticket waits for a slot and its device, if it names one, is free: whether it has a place
    to be in the order, if its client is polling."""
    return ticket.needs_slot and holding_of(ticket, queue) is None


def passed_over(queue: Queue, now: int) -> List[Queued]:
    """The waiting tickets that are in no place of the order because their clients have stopped polling,
    the oldest first."""
    return sorted(
        (ticket for ticket in queue.waiting if is_passed_over(ticket, now)),
        key=lambda ticket: (ticket.arrived, ticket.id),
    )


def unplaced(queue: Queue, now: int) -> List[Queued]:
    """The waiting tickets that are in no place of the order, the oldest first: a ticket whose client has
    stopped polling, one that waits for a device that is held, and one that needs no slot."""
    return sorted(
        (
            ticket
            for ticket in queue.waiting
            if is_passed_over(ticket, now) or not _takes_a_turn(ticket, queue)
        ),
        key=lambda ticket: (ticket.arrived, ticket.id),
    )


def order(queue: Queue, now: int) -> List[Queued]:
    """The waiting tickets in the order the grants will come, as made one at a time.

    A project or session that was never granted counts as granted before any that was. Each
    grant made here counts as the latest, so a project with three tickets takes its second turn
    after the other projects have had theirs. The grants of the ledger count whichever class they
    were made to. A ticket that is in no place, as `unplaced` lists them, is not in the order, and
    takes no turn in it.
    """
    waiting = [
        ticket for ticket in queue.waiting if not is_passed_over(ticket, now) and _takes_a_turn(ticket, queue)
    ]
    last_project: Dict[str, int] = {}
    last_session: Dict[str, int] = {}
    for grant in queue.grants:
        last_project[grant.project] = max(last_project.get(grant.project, grant.at), grant.at)
        last_session[grant.session] = max(last_session.get(grant.session, grant.at), grant.at)
    latest = max([now] + [grant.at for grant in queue.grants])
    passed_by = max(
        (grant.arrived for grant in queue.grants if grant.klass == protocol.CLASS_INTERACTIVE),
        default=None,
    )
    aged = {
        ticket.id
        for ticket in waiting
        if ticket.klass == protocol.CLASS_BATCH
        and now - ticket.arrived >= protocol.AGING_SECONDS
        and passed_by is not None
        and passed_by > ticket.arrived
    }

    def turn(ticket: Queued) -> Tuple[int, int, int, int, int, str]:
        if ticket.id in aged:
            return (0, 0, 0, 0, ticket.arrived, ticket.id)
        return (
            1,
            0 if ticket.klass == protocol.CLASS_INTERACTIVE else 1,
            last_project.get(ticket.project, -1),
            last_session.get(ticket.session, -1),
            ticket.arrived,
            ticket.id,
        )

    remaining = list(waiting)
    ordered: List[Queued] = []
    while remaining:
        granted = min(remaining, key=turn)
        remaining.remove(granted)
        ordered.append(granted)
        latest += 1
        last_project[granted.project] = latest
        last_session[granted.session] = latest
    return ordered


@dataclass(frozen=True)
class _Slot:
    """When one of the broker's slots frees, as far as the order can tell.

    `at` is the seconds from now, or None when that is not known, `earliest` the least it can be, and
    `free` whether nobody holds the slot now.
    """

    at: Optional[int]
    earliest: int
    free: bool = False


def _slot_state(slot: int, held: Sequence[bool], queue: Queue) -> _Slot:
    if not held[slot]:
        return _Slot(0, 0, free=True)
    holder = queue.holders.get(slot)
    length = None if holder is None else median(queue.runs.get(holder.kind, ()))
    if holder is None or length is None:
        return _Slot(None, 0)
    left = max(0, length - holder.seconds)
    return _Slot(left, left)


def _next_free(slots: Sequence[_Slot]) -> Optional[int]:
    """When the next slot frees, or None when a slot whose time is not known could free before it."""
    times = [slot.at for slot in slots if slot.at is not None]
    if not times:
        return None
    soonest = min(times)
    if any(slot.at is None and slot.earliest < soonest for slot in slots):
        return None
    return soonest


def _estimates(
    rules: Rules, held: Sequence[bool], queue: Queue, ordered: Sequence[Queued]
) -> Dict[str, Tuple[Optional[int], bool]]:
    """Each ordered ticket's estimate: the seconds until a slot frees for it, or None for no estimate,
    and whether that is 0 for a slot whose holder is late and not for a slot that is free.

    Each ticket in the order takes the broker's slot that frees first, a free slot before a late one,
    and holds it for the median length of its kind. A slot held for a broker run frees when that run
    has held it for the median of its kind, or now if it has already; a free slot frees now. A slot
    the script holds, or a broker run of a kind with too few runs in the history, frees at a time not
    known, and a ticket has no estimate when such a slot could free before the next known one does.
    """
    slots = [_slot_state(slot, held, queue) for slot in range(rules.slots)]
    found: Dict[str, Tuple[Optional[int], bool]] = {}
    sure = True  # a ticket behind one that has no estimate has none either
    for ticket in ordered:
        soonest = _next_free(slots) if sure else None
        if soonest is None:
            found[ticket.id] = (None, False)
            sure = False
            continue
        due = [number for number, slot in enumerate(slots) if slot.at == soonest]
        taken = min(due, key=lambda number: (not slots[number].free, number))
        found[ticket.id] = (soonest, soonest == 0 and not slots[taken].free)
        length = median(queue.runs.get(ticket.kind, ()))
        slots[taken] = _Slot(None, soonest) if length is None else _Slot(soonest + length, soonest + length)
    return found


def _place(ordered: Sequence[Queued], me: str) -> int:
    """The place of the ticket `me` in `ordered`, counted from 1; one not in it is placed behind all."""
    for place, ticket in enumerate(ordered, start=1):
        if ticket.id == me:
            return place
    return len(ordered) + 1


def standing(rules: Rules, held: Sequence[bool], queue: Queue, me: str, now: int) -> Standing:
    """The place and estimate of the ticket `me`; one not in the queue, or passed over, stands behind all of it.

    A ticket that waits for a held device, or needs no slot, has none of either.
    """
    mine = _waiting(queue, me)
    if mine is not None and not _takes_a_turn(mine, queue):
        return Standing(None, None)
    ordered = order(queue, now)
    estimate, overdue = _estimates(rules, held, queue, ordered).get(me, (None, False))
    return Standing(_place(ordered, me), estimate, overdue)


def _waiting(queue: Queue, me: str) -> Optional[Queued]:
    """The ticket `me` among those waiting, or None for one that is not there."""
    return next((ticket for ticket in queue.waiting if ticket.id == me), None)


def explain(
    rules: Rules,
    held: Sequence[bool],
    last_start: Optional[int],
    now: int,
    queue: Queue,
    sample: Sample,
) -> List[Row]:
    """Every waiting ticket, in the order, with what it waits for if the first ticket polled now.

    `sample` is the CPU reading the first ticket would meet. A ticket that is not first waits for
    the ones ahead of it, and for what the first waits for when that is the CPU. The tickets that
    are in no place follow, the oldest first, with no place and no estimate: a ticket whose client has
    stopped polling gives the age of its last poll as the reason, one that waits for a held device names
    the holder, and one that needs no slot, with its device free, says its next poll decides.
    """
    ordered = order(queue, now)
    found = _estimates(rules, held, queue, ordered)
    shared = _shared_wait(rules, held, last_start, now)
    first = _cpu_check(rules, held, sample)
    first_waits_for = first.reason if first.verdict is Verdict.WAIT else None
    rows: List[Row] = []
    for place, ticket in enumerate(ordered, start=1):
        if shared is not None:
            reason = shared.reason
        elif place > 1:
            reason = _behind(place - 1, first_waits_for)
        elif first_waits_for is None:
            reason = protocol.REASON_NEXT_POLL
        else:
            reason = first_waits_for
        estimate, overdue = found[ticket.id]
        rows.append(Row(ticket, place, reason, estimate, overdue))
    for ticket in unplaced(queue, now):
        rows.append(Row(ticket, None, _unplaced_reason(ticket, queue, now), None, passed_over=is_passed_over(ticket, now)))
    return rows


def _unplaced_reason(ticket: Queued, queue: Queue, now: int) -> str:
    """What a ticket in no place of the order waits for: its client's poll, its device, or its next poll."""
    if is_passed_over(ticket, now):
        return protocol.REASON_PASSED_OVER.format(seconds=now - ticket.polled)
    holding = holding_of(ticket, queue)
    return protocol.REASON_NEXT_POLL if holding is None else device_reason(holding)


def decide(
    rules: Rules,
    held: Sequence[bool],
    last_start: Optional[int],
    now: int,
    queue: Queue,
    me: str,
    sample: Optional[Sample] = None,
    last_reason: Optional[str] = None,
) -> Decision:
    """The admission decision of the ticket `me` for one attempt.

    `held` has one entry per slot of the window, true where that slot's flock is held;
    `last_start` is the epoch second in the family's last-start file, or None when it is missing
    or not all digits; `now` is the epoch second; `sample` is the CPU reading, given only after
    this function has asked for it; `last_reason` is what the last decision says the first ticket
    waits for, when that decision is a wait. A ticket not in `queue` stands behind all of it.

    A ticket whose device is held waits for the holder and for nothing else. One that needs no slot is
    admitted once its device is free, and no check of a slot, the settle time or the CPU is made for it.
    """
    mine = _waiting(queue, me)
    if mine is not None:
        holding = holding_of(mine, queue)
        if holding is not None:
            return _wait(device_reason(holding))
        if not mine.needs_slot:
            return Decision(Verdict.ADMIT, protocol.REASON_ADMITTED)
    shared = _shared_wait(rules, held, last_start, now)
    if shared is not None:
        return shared
    ahead = _place(order(queue, now), me) - 1
    if ahead:
        return _wait(_behind(ahead, last_reason))
    return _cpu_check(rules, held, sample)


def take_failed(rules: Rules) -> Decision:
    """The decision when the checks passed and the take then found no free broker slot.

    It is a wait with check 1's reason: every one of the broker's slots is held, as the count `c`
    of the rules says, whatever the window holds.
    """
    return _all_held(rules)


@dataclass(frozen=True)
class Device:
    """A device a tool listed: the tool it belongs to, the name it bears and what the tool acts on it by.

    The `handle` is the tool's own: a simulator's identifier, or an emulator's process id with the start
    time of that process. The decision reads only a simulator's identifier from it, as `udid`, which the
    lease of an attach names its device by, since a name is nobody's alone. `state` is the state the tool
    listed the device in, and is empty for a tool that gives none. `booted_at` is the time the tool listed
    the device as last booted, as the tool wrote it, and is empty for a tool or a device that gives none. It is
    compared for being the same and never read as a time, and an empty one is the same as none, not even another
    empty one.
    """

    tool: str
    name: str
    handle: Tuple[str, ...] = ()
    state: str = ""
    booted_at: str = ""

    @property
    def udid(self) -> str:
        """The identifier a simulator is listed by, or an empty string for a device of another tool."""
        return self.handle[0] if self.tool == protocol.TOOL_SIMCTL and len(self.handle) == 1 else ""


class TicketState(Enum):
    """What the sweep knows of a ticket whose record is in this state root."""

    ALIVE = "alive"  # some process holds its flock
    DEAD = "dead"  # no process does, and its record can be read
    UNREADABLE = "unreadable"  # its record cannot be read, so it counts as alive


@dataclass(frozen=True)
class Deletion:
    """A device to delete, why, and the lease the decision found not live, if one."""

    device: Device
    reason: str
    lease: Optional[Lease] = None


@dataclass(frozen=True)
class Shutdown:
    """A device to shut down, why, and the release record the decision found not live."""

    device: Device
    reason: str
    lease: Lease


@dataclass(frozen=True)
class Release:
    """A lease of an attach to release, and the device it keeps as the listing gave it: the release record keeps
    the time the device was booted at, which is how a later sweep tells the boot it released from another."""

    device: Device
    lease: Lease


@dataclass(frozen=True)
class LeftBooted:
    """A device whose release record is not live that is left booted, with the record: the time the listing gives
    for its boot is not the one the record kept, or one of them is none."""

    device: Device
    lease: Lease


@dataclass(frozen=True)
class Removal:
    """A dead ticket whose device is gone: its record is to be removed, after its scratch directory.

    `scratch` is None when the directory the ticket's would be in is not one the sweep may remove.
    """

    ticket: str
    scratch: Optional[str]


@dataclass(frozen=True)
class SweepPlan:
    """What a sweep does: the devices to delete, the tickets to retire, the leases to clear, and the
    devices it leaves only because a record cannot be read, which it says: a ticket's, or a lease's.
    The leases of an attach that are not live are to be released, and the devices of the release records
    that are not live are to be shut down, or left booted, with their records cleared, when they were
    booted again."""

    deletions: Tuple[Deletion, ...]
    removals: Tuple[Removal, ...]
    unreadable: Tuple[Device, ...]
    clearances: Tuple[Lease, ...]
    unreadable_leases: Tuple[Device, ...]
    releases: Tuple[Release, ...] = ()
    shutdowns: Tuple[Shutdown, ...] = ()
    left_booted: Tuple[LeftBooted, ...] = ()


def _device_key(device: Device) -> Tuple[str, str, Tuple[str, ...]]:
    return (device.name, device.tool, device.handle)


def _same_boot(device: Device, lease: Lease) -> bool:
    """Whether the listing shows the device booted as it was when the release record was made: it gives a time
    for the boot, the record kept one, and they are the same. A time that is not there is never the same."""
    return bool(device.booted_at) and device.booted_at == lease.booted_at


def _plan_attached(
    listing: Sequence[Device], leases: Sequence[Lease], now: int
) -> Tuple[List[Release], List[Shutdown], List[Lease], List[LeftBooted]]:
    """What the sweep does with the leases of a shutdown, which name their device by its identifier.

    A lease that is not live is released when its device is listed, whatever state the device is in, and
    cleared when it is not: there is nothing left for a release record to keep booted. A release record
    that is not live has its device shut down when the listing shows it booted and shows the boot the record
    kept, and is cleared when the device is shut down or gone. A device that is booted and was booted at
    another time, or at one the listing or the record does not give, was booted by someone after the release:
    it is left booted, and its record is cleared. A device listed in any other state is left, and so is its
    record, for the next sweep. No other device is shut down: the decision names a device only through a
    release record. Returns the leases to release, the shutdowns, the records to clear and the devices left
    booted.
    """
    by_udid: Dict[str, Device] = {}
    for device in sorted(listing, key=_device_key):
        if device.udid:
            by_udid.setdefault(device.udid, device)
    releases: List[Release] = []
    shutdowns: List[Shutdown] = []
    clearances: List[Lease] = []
    left_booted: List[LeftBooted] = []
    ours = [lease for lease in leases if lease.disposition == protocol.DISPOSITION_SHUTDOWN]
    for lease in sorted(ours, key=lambda lease: (lease.device, lease.deadline)):
        if lease.is_live(now):
            continue
        device = by_udid.get(lease.device)
        if device is None:
            clearances.append(lease)
        elif lease.session:
            releases.append(Release(device, lease))
        elif device.state == protocol.STATE_BOOTED:
            if _same_boot(device, lease):
                shutdowns.append(Shutdown(device, protocol.SHUTDOWN_RELEASE_EXPIRED, lease))
            else:
                left_booted.append(LeftBooted(device, lease))
                clearances.append(lease)
        elif device.state == protocol.STATE_SHUTDOWN:
            clearances.append(lease)
    return releases, shutdowns, clearances, left_booted


def plan_sweep(
    listing: Sequence[Device],
    tickets: Mapping[str, TicketState],
    leases: LeaseReading,
    now: int,
    scratch_parent: str,
    ended: Optional[str] = None,
) -> SweepPlan:
    """What a sweep does with `listing`, the devices every tool listed.

    `tickets` has every record of this state root by the identifier its file is named by. A device
    is deleted when it bears the prefix and the identifier of a ticket in `tickets` that is dead,
    and no lease that is live names it. A lease that is not live gives the reason, `drive end` for
    the device `ended` names and the lease's own deadline for any other, and the lease itself, so
    the one that carries the deletion out can read the record again first. A device whose lease
    cannot be read is left, and so is its ticket: the record could be a live lease. A device of a
    lease whose disposition is `shutdown` is never deleted, whatever the lease's state: it is not the
    broker's to delete.

    A lease that is not live is cleared once nothing the listing holds bears its device's name, so
    that a deletion that failed keeps the lease the next sweep needs. A dead ticket is retired,
    record and scratch directory, when nothing the listing holds bears its name and no live lease
    names it: so a record outlasts its device, and a failed deletion keeps the record that the next
    sweep needs. `listing` must be one a tool gave whole, never what a failed call left.

    The leases of a shutdown are those of an attach, and `_plan_attached` says what becomes of them.
    """
    leased: Dict[str, Lease] = {}
    for lease in leases.held:
        held = leased.get(lease.device)
        if held is None or lease.deadline > held.deadline:
            leased[lease.device] = lease
    unreadable_leases = {record.name for record in leases.unreadable}
    attached = {lease.device for lease in leases.held if lease.disposition == protocol.DISPOSITION_SHUTDOWN}
    deletions: List[Deletion] = []
    unreadable: List[Device] = []
    left_for_their_leases: List[Device] = []
    on_the_machine = set()
    for device in sorted(listing, key=_device_key):
        ticket = devices.ticket_of(device.name)
        if ticket is None:
            continue
        on_the_machine.add(ticket)
        state = tickets.get(ticket)
        if state is TicketState.UNREADABLE:
            unreadable.append(device)
        elif state is TicketState.DEAD:
            lease = leased.get(device.name)
            if device.name in unreadable_leases:
                left_for_their_leases.append(device)
            elif device.udid and device.udid in attached:
                continue  # an attach holds it, whatever it is called: it is not the broker's to delete
            elif lease is None:
                deletions.append(Deletion(device, protocol.DELETION_DEAD_TICKET))
            elif lease.disposition == protocol.DISPOSITION_DELETE and not lease.is_live(now):
                reason = protocol.DELETION_DRIVE_END if device.name == ended else protocol.DELETION_LEASE_EXPIRED
                deletions.append(Deletion(device, reason, lease))
    listed = {device.name for device in listing}
    clearances = [
        lease
        for _, lease in sorted(leased.items())
        if lease.disposition == protocol.DISPOSITION_DELETE and not lease.is_live(now) and lease.device not in listed
    ]
    releases, shutdowns, attach_clearances, left_booted = _plan_attached(listing, leases.held, now)
    clearances = sorted([*clearances, *attach_clearances], key=lambda lease: (lease.device, lease.deadline))
    kept = {lease.ticket for lease in leases.held if lease.is_live(now)}
    kept.update(ticket for ticket in map(devices.ticket_of, unreadable_leases) if ticket is not None)
    removals = [
        Removal(ticket, devices.removable_scratch(ticket, scratch_parent))
        for ticket, state in sorted(tickets.items())
        if state is TicketState.DEAD and ticket not in on_the_machine and ticket not in kept
    ]
    return SweepPlan(
        tuple(deletions),
        tuple(removals),
        tuple(unreadable),
        tuple(clearances),
        tuple(left_for_their_leases),
        tuple(releases),
        tuple(shutdowns),
        tuple(left_booted),
    )
