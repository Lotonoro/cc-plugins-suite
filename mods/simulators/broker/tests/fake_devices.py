"""Fakes of the sweep's two ports: the device tools and the leases.

A `FakeTool` is a tool with a machine of its own: the devices it lists now, which its deletions
remove and its shutdowns put in the state `Shutdown`, a note of every call it was made, and the
failures a test scripts. It refuses an unprefixed target of a deletion as the real adapters do, after
noting the call, so a test can say that the sweep never even asked. `FakeLeases` holds the lease
records a test keeps and says whether one is as it was decided. `every_deletion_is_logged` is what the
cases that sweep with fakes check once each test is over, so that a deletion or a shutdown with no line
in the deletion log fails whatever the test was about.
"""

from __future__ import annotations

import dataclasses
import io
import json
import os
import unittest
from collections import Counter
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Set, Tuple, Union

from broker import protocol
from broker.clock import Clock
from broker.devicetools import Deleted, Failure, Listing, ShutDown, refusal
from broker.family import Family
from broker.leases import Lease, LeaseReading, UnreadableLease
from broker.policy import Device
from broker.stateroot import Root
from broker.tests.support import gate_is_held

# The times a listing gives for the last boot of a simulator in the tests: the one a device that is booted at
# the start of a test was booted at, and the later one it is booted at after a person boots it again.
BOOTED_AT = "2026-12-01T10:00:00Z"
BOOTED_AGAIN_AT = "2026-12-01T11:15:42Z"
# The most times a test lists one fake tool. A test lists it a handful of times, and a code that asks again for
# ever, as an attach does that finds a device shut down and never takes the slot to boot it, lists it without end:
# the fake then fails the test with a message, and the run goes on to the tests after it.
LISTING_LIMIT = 200


def _is(kept: Device, asked: Device) -> bool:
    """Whether `asked`, a device a call is made for, is the device the tool keeps: a call names its device by its
    name and handle, and does what it does to the device as it is now, whatever the listing the call was decided on
    said of its state or of its boot time."""
    return (kept.tool, kept.name, kept.handle) == (asked.tool, asked.name, asked.handle)


class FakeTool:
    """A device tool: `devices` is what it lists, and a successful deletion takes the device off it.

    `calls` is every call as text, `list`, `delete NAME`, `shutdown NAME` or `boot-command NAME`, in order.
    `listing_failure` makes every listing fail, and `deletion_failures` makes the deletion of a device by name
    fail and leave the device listed, as `shutdown_failures` does a shutdown. The listing that is made more than
    `LISTING_LIMIT` times fails the test: something asks again for ever. A successful shutdown leaves the
    device listed, in the state `Shutdown`. A tool of emulators refuses a shutdown and a boot, as the real
    adapter does. `during_list` runs once the listing has been taken and before it is returned, so a test can
    change the world in the sweep's time between its reading and its acting. When a `family` is given, every
    call notes whether the family's gate was held in it.

    The command that boots a device is data: `boot_commands` gives it by the device's name, and a device it
    does not name gets one that exits 0; `boot_failures` makes the tool refuse to give one. The tool boots
    nothing, so a test that stands in for a boot puts the device in the state `Booted` with `set_state`.
    """

    def __init__(self, tool: str, devices: Sequence[Device] = (), family: Optional[Family] = None) -> None:
        self.tool = tool
        self.devices: List[Device] = list(devices)
        self.calls: List[str] = []
        self.listing_failure: Optional[Failure] = None
        self.deletion_failures: Dict[str, Failure] = {}
        self.shutdown_failures: Dict[str, Failure] = {}
        self.boot_commands: Dict[str, Tuple[str, ...]] = {}
        self.boot_failures: Dict[str, Failure] = {}
        self.during_list: Optional[Callable[[], None]] = None
        self.during_delete: Optional[Callable[[Device], None]] = None
        self.during_shutdown: Optional[Callable[[Device], None]] = None
        self.gate_held_in_a_call: List[bool] = []
        self.listings = 0
        self._family = family

    def add(self, device: Device) -> None:
        assert device.tool == self.tool, "a tool lists only its own devices"
        self.devices.append(device)

    def set_state(self, identifier: str, state: str) -> None:
        """Puts the device of the identifier in `state`, as a boot or a shutdown that the tool did not make would."""
        (found,) = [device for device in self.devices if device.udid == identifier]
        self.devices = [dataclasses.replace(kept, state=state) if kept == found else kept for kept in self.devices]

    def boot_by_hand(self, identifier: str, booted_at: str = BOOTED_AGAIN_AT) -> None:
        """Has a person boot the device of the identifier, which the tool did not do: it is `Booted`, and the
        listing gives `booted_at` as the time it was last booted, as a boot sets it."""
        (found,) = [device for device in self.devices if device.udid == identifier]
        booted = dataclasses.replace(found, state=protocol.STATE_BOOTED, booted_at=booted_at)
        self.devices = [booted if kept == found else kept for kept in self.devices]

    def boot_command(self, device: Device) -> Union[Tuple[str, ...], Failure]:
        self.calls.append(f"boot-command {device.name}")
        if self.tool == protocol.TOOL_EMULATOR:
            return Failure(f"refused: {device.name!r} is an emulator, which the broker does not attach")
        failure = self.boot_failures.get(device.name)
        if failure is not None:
            return failure
        return self.boot_commands.get(device.name, ("/usr/bin/true",))

    def list(self) -> Union[Listing, Failure]:
        self.calls.append("list")
        self.listings += 1
        if self.listings > LISTING_LIMIT:
            raise AssertionError(
                f"the {self.tool} tool was listed more than {LISTING_LIMIT} times in one test: "
                "something asks again for ever"
            )
        self._watch()
        if self.listing_failure is not None:
            return self.listing_failure
        listed = Listing(tuple(self.devices))
        if self.during_list is not None:
            self.during_list()
        return listed

    def delete(self, device: Device) -> Union[Deleted, Failure]:
        self.calls.append(f"delete {device.name}")
        self._watch()
        if self.during_delete is not None:
            self.during_delete(device)
        refused = refusal(device)
        if refused is not None:
            return refused
        failure = self.deletion_failures.get(device.name)
        if failure is not None:
            return failure
        self.devices = [kept for kept in self.devices if not _is(kept, device)]
        return Deleted()

    def shutdown(self, device: Device) -> Union[ShutDown, Failure]:
        self.calls.append(f"shutdown {device.name}")
        self._watch()
        if self.during_shutdown is not None:
            self.during_shutdown(device)
        if self.tool == protocol.TOOL_EMULATOR:
            return Failure(f"refused: {device.name!r} is an emulator, which is deleted and never shut down")
        failure = self.shutdown_failures.get(device.name)
        if failure is not None:
            return failure
        self.devices = [
            dataclasses.replace(kept, state=protocol.STATE_SHUTDOWN) if _is(kept, device) else kept
            for kept in self.devices
        ]
        return ShutDown()

    def deleted(self) -> List[str]:
        """The names of the devices a call was made to delete, in the order of the calls."""
        return [call[len("delete ") :] for call in self.calls if call.startswith("delete ")]

    def shut_down(self) -> List[str]:
        """The names of the devices a call was made to shut down, in the order of the calls."""
        return [call[len("shutdown ") :] for call in self.calls if call.startswith("shutdown ")]

    def _watch(self) -> None:
        if self._family is not None:
            self.gate_held_in_a_call.append(gate_is_held(self._family))


class FakeLeases:
    """The lease records of a test: `leases` is what is kept now, `unreadable` the records that are none,
    and `reads` counts how often they were read.

    `unchanged` is whether the record a decision rested on is still the record, as the lease lock's
    reader says; it notes each lease it was asked about in `checked`. `clear` removes the record when
    it is as it was read, says so when none is there, and says no when another is; it notes each
    lease it was asked to clear in `cleared`, and `clear_failing` makes it raise. `release` turns a lease
    of an attach that is as it was read and is not live into the release record the store makes, with the
    time of the clock it is given and the boot time it is given, and returns None for a record that is not
    as it was read or is live; it notes each lease it was asked to release in `released`, and
    `release_failing` makes it raise.
    """

    def __init__(
        self,
        leases: Sequence[Lease] = (),
        unreadable: Sequence[UnreadableLease] = (),
        clock: Optional[Clock] = None,
    ) -> None:
        self.leases: List[Lease] = list(leases)
        self.unreadable: List[UnreadableLease] = list(unreadable)
        self.reads = 0
        self.checked: List[Lease] = []
        self.cleared: List[Lease] = []
        self.released: List[Lease] = []
        self.failing: Optional[Exception] = None
        self.clear_failing: Optional[Exception] = None
        self.release_failing: Optional[Exception] = None
        self._clock = clock

    def read(self) -> LeaseReading:
        self.reads += 1
        if self.failing is not None:
            raise self.failing
        return LeaseReading(tuple(self.leases), tuple(self.unreadable))

    def unchanged(self, lease: Lease) -> bool:
        self.checked.append(lease)
        return lease in self.leases

    def clear(self, lease: Lease) -> bool:
        self.cleared.append(lease)
        if self.clear_failing is not None:
            raise self.clear_failing
        if lease in self.leases:
            self.leases.remove(lease)
            return True
        return all(kept.device != lease.device for kept in self.leases)

    def release(self, lease: Lease, booted_at: str) -> Optional[Lease]:
        self.released.append(lease)
        if self.release_failing is not None:
            raise self.release_failing
        assert self._clock is not None, "a test that releases a lease gives the fake the clock the sweep reads"
        now = self._clock.now()
        if lease not in self.leases or lease.is_live(now):
            return None
        made = Lease(
            lease.device, "", "", "", (), now + protocol.RELEASE_SECONDS, protocol.DISPOSITION_SHUTDOWN, booted_at
        )
        self.leases[self.leases.index(lease)] = made
        return made


@dataclass(frozen=True)
class Start:
    """One start of a sweep: the state root and the environment it was given, and what the client had
    written to its two streams by then."""

    state_root: str
    environ: Dict[str, str]
    out: str
    err: str


class SpyStarter:
    """A sweep starter that starts nothing and notes each start, with the client's output at that time."""

    def __init__(self, out: Optional[io.StringIO] = None, err: Optional[io.StringIO] = None) -> None:
        self.starts: List[Start] = []
        self._out = out
        self._err = err

    def start(self, root: Root, environ: Mapping[str, str]) -> None:
        self.starts.append(
            Start(
                root.path,
                dict(environ),
                self._out.getvalue() if self._out is not None else "",
                self._err.getvalue() if self._err is not None else "",
            )
        )


def names(devices: Sequence[Device]) -> Set[str]:
    return {device.name for device in devices}


def every_deletion_is_logged(case: unittest.TestCase, tools: Sequence[FakeTool], state_dirs: Sequence[str]) -> None:
    """Fails the test unless each deletion a tool was asked for is a line of the deletion log of a state directory.

    A line names the tool and the device, and has a time and one of the reasons the protocol lists. A
    device that was asked for twice has two lines, and a log that was never written has none. The
    directories are those of every state root the test swept.
    """
    lines: List[Dict[str, Any]] = []
    for state_dir in state_dirs:
        try:
            with open(os.path.join(state_dir, protocol.DELETION_LOG_FILE), encoding="utf-8") as handle:
                lines.extend(json.loads(line) for line in handle.read().splitlines())
        except FileNotFoundError:
            pass
    for tool in tools:
        for action, asked in ((protocol.ACTION_DELETE, tool.deleted()), (protocol.ACTION_SHUTDOWN, tool.shut_down())):
            logged = Counter(
                line[protocol.LOG_DEVICE]
                for line in lines
                if line[protocol.LOG_TOOL] == tool.tool and line[protocol.LOG_ACTION] == action
            )
            case.assertEqual(Counter(asked) - logged, Counter(), f"{tool.tool} {action}s with no line in the log")
    for line in lines:
        case.assertIsInstance(line[protocol.LOG_AT], int)
        case.assertIn(line[protocol.LOG_REASON], protocol.DELETION_REASONS)
