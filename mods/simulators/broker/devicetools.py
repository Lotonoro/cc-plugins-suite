"""What every device tool gives the sweep: a whole listing or a failure, a deletion or a failure.

A device tool is an adapter at the edge, one for the tool that makes simulators and one for the
emulators the process table shows. Each lists the devices it knows, with the name each bears, and
deletes one it listed. A tool that can also shuts a device down, which leaves the device listed and
shut down, and says which command boots one, which the caller runs; one that cannot refuses both.
A listing is whole or it is a `Failure`: a call that failed, outlasted its timeout or printed what the
adapter cannot read is never an empty listing, because the sweep retires a dead ticket once its device
is gone from the listing, and a device that could not be listed is not gone. A tool never deletes a
device that does not bear the prefix, whatever it is asked: the sweep decides, and this is the second
lock on the same door.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Protocol, Tuple, Union

from broker import devices, protocol, tools
from broker.policy import Device

BRIEF_LIMIT = 200  # characters of a tool's own words that a log line carries


@dataclass(frozen=True)
class Listing:
    """What a tool listed, whole."""

    devices: Tuple[Device, ...]


@dataclass(frozen=True)
class Deleted:
    """The device is gone."""


@dataclass(frozen=True)
class ShutDown:
    """The device is shut down, and still listed."""


@dataclass(frozen=True)
class Failure:
    """A call that did not do what it was asked: why, and whether it outlasted its timeout."""

    reason: str
    timed_out: bool = False


class DeviceTool(Protocol):
    """What the sweep runner and the attach verb need of a tool; tests give them a fake."""

    tool: str

    def list(self) -> Union[Listing, Failure]: ...

    def delete(self, device: Device) -> Union[Deleted, Failure]: ...

    def shutdown(self, device: Device) -> Union[ShutDown, Failure]: ...

    def boot_command(self, device: Device) -> Union[Tuple[str, ...], Failure]: ...


def brief(text: str) -> str:
    """The first line of what a tool said, cut to `BRIEF_LIMIT` characters, for a line of a log."""
    for line in text.splitlines():
        line = line.strip()
        if line:
            return line if len(line) <= BRIEF_LIMIT else line[: BRIEF_LIMIT - 1] + "…"
    return ""


def failure_of(result: tools.Result, name: str) -> Optional[Failure]:
    """What a call that did not end in success says, or None for one that did.

    `name` is the tool as it was called, which a call that could not start is said by.
    """
    if isinstance(result, tools.Outlasted):
        return Failure(f"timed out after {result.seconds}s", timed_out=True)
    if isinstance(result, tools.Unrunnable):
        return Failure(f"cannot run {name}: {result.reason}")
    if result.status == 0:
        return None
    if result.status < 0:
        return Failure(f"killed by signal {-result.status}")
    said = brief(result.err)
    return Failure(f"exit status {result.status}: {said}" if said else f"exit status {result.status}")


def refusal(device: Device) -> Optional[Failure]:
    """The failure that stands for the refusal to delete a device that does not bear the prefix."""
    if devices.has_prefix(device.name):
        return None
    return Failure(f"refused: {device.name!r} does not bear the prefix {protocol.DEVICE_PREFIX!r}")
