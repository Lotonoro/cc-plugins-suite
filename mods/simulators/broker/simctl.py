"""The simulator adapter: the simulators `xcrun simctl` knows, with the state each is in, and the deletion,
the shutdown and the boot of one.

The listing is the JSON `simctl list devices --json` prints, whole: a call that fails, outlasts its
timeout or prints anything this reads differently is a `Failure`, never a listing with no devices.
Each device is listed with the time the entry gives for its last boot, which is how the sweep tells
a boot it released from one a person made after.
A device is deleted by the identifier the listing gave it, and only when it bears the prefix.
`simctl delete` deletes a booted simulator too, so nothing here shuts one down first. A device is
shut down by its identifier too, and only an identifier: `simctl shutdown` takes `all` and `booted`
where it takes one, which would shut down every simulator of every user of this Mac, so a target that
is not the shape of a simulator's identifier is refused before the tool is called. A boot is the same:
its command names the identifier and nothing else, and is the caller's to run.

The tool is a parameter so that tests run a stand-in, and it is found as the script's own tools are,
by its name on the path.
"""

from __future__ import annotations

import json
import re
from typing import List, Mapping, Sequence, Tuple, Union

from broker import protocol, tools
from broker.devicetools import Deleted, Failure, Listing, ShutDown, failure_of, refusal
from broker.policy import Device

COMMAND = ("xcrun", "simctl")
LIST = ("list", "devices", "--json")
DELETE = "delete"
SHUTDOWN = "shutdown"
BOOTSTATUS = "bootstatus"  # with the flag below, it boots the device when it is not booted and returns once it is
BOOT_FLAG = "-b"
# The shape of the identifier of a simulator: a UUID. The only target a shutdown or a boot is given.
_UDID = re.compile(r"[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}")


class Simctl:
    """The real adapter. The command and the timeouts are parameters so that tests run stand-ins."""

    tool = protocol.TOOL_SIMCTL

    def __init__(
        self,
        command: Sequence[str] = COMMAND,
        list_seconds: int = protocol.LISTING_TIMEOUT_SECONDS,
        delete_seconds: int = protocol.DELETION_TIMEOUT_SECONDS,
        shutdown_seconds: int = protocol.SHUTDOWN_TIMEOUT_SECONDS,
    ) -> None:
        self.command = tuple(command)
        self.list_seconds = list_seconds
        self.delete_seconds = delete_seconds
        self.shutdown_seconds = shutdown_seconds

    def list(self) -> Union[Listing, Failure]:
        """Every simulator the tool lists, unavailable ones included, or why it could not."""
        result = tools.run([*self.command, *LIST], self.list_seconds)
        failure = failure_of(result, self.command[0])
        if failure is not None:
            return failure
        assert isinstance(result, tools.Finished)
        return _parse(result.out)

    def delete(self, device: Device) -> Union[Deleted, Failure]:
        """Deletes the simulator by the identifier it was listed with, or says why it did not."""
        refused = refusal(device)
        if refused is not None:
            return refused
        if device.tool != self.tool:
            return Failure(f"refused: {device.name!r} is not a simulator")
        if len(device.handle) != 1 or not device.handle[0] or device.handle[0].startswith("-"):
            return Failure(f"refused: {device.name!r} has no identifier to be deleted by")
        result = tools.run([*self.command, DELETE, device.handle[0]], self.delete_seconds)
        failure = failure_of(result, self.command[0])
        return Deleted() if failure is None else failure

    def shutdown(self, device: Device) -> Union[ShutDown, Failure]:
        """Shuts the simulator down by the identifier it was listed with, or says why it did not.

        The device stays listed, in the state `Shutdown`. Its name is no part of the call, whatever it is.
        """
        target = _identifier(device, "shut down")
        if isinstance(target, Failure):
            return target
        result = tools.run([*self.command, SHUTDOWN, target], self.shutdown_seconds)
        failure = failure_of(result, self.command[0])
        return ShutDown() if failure is None else failure

    def boot_command(self, device: Device) -> Union[Tuple[str, ...], Failure]:
        """The command that boots the simulator, when it is not booted, and returns once it has booted.

        The command is the caller's to run, under the wrapper, which gives it its limit and kills its group:
        a boot is the heavy part of an attach, and runs as the command of a startup. The simulator's
        identifier is its only target, as for a shutdown.
        """
        target = _identifier(device, "booted")
        if isinstance(target, Failure):
            return target
        return (*self.command, BOOTSTATUS, target, BOOT_FLAG)


def _identifier(device: Device, what: str) -> Union[str, Failure]:
    """The identifier a simulator is `what` by, or why it has none: only a simulator, with one identifier that
    has the shape of a simulator's, is ever a target of a shutdown or a boot."""
    if device.tool != protocol.TOOL_SIMCTL:
        return Failure(f"refused: {device.name!r} is not a simulator")
    if len(device.handle) != 1 or _UDID.fullmatch(device.handle[0]) is None:
        return Failure(f"refused: {device.name!r} has no identifier to be {what} by")
    return device.handle[0]


def _parse(text: str) -> Union[Listing, Failure]:
    try:
        data = json.loads(text)
    except ValueError:
        return Failure("the listing is not JSON")
    runtimes = data.get("devices") if isinstance(data, dict) else None
    if not isinstance(runtimes, dict):
        return Failure("the listing has no devices object")
    found: List[Device] = []
    for entries in runtimes.values():
        if not isinstance(entries, list):
            return Failure("the listing's devices of a runtime are not a list")
        for item in entries:
            name = item.get("name") if isinstance(item, dict) else None
            udid = item.get("udid") if isinstance(item, dict) else None
            if not isinstance(name, str) or not isinstance(udid, str):
                return Failure("a device in the listing has no name or no identifier")
            state = item.get("state")  # a device that says none is in no state the sweep acts on
            state = state if isinstance(state, str) else ""
            found.append(Device(protocol.TOOL_SIMCTL, name, (udid,), state, _boot_time(item)))
    return Listing(tuple(found))


def _boot_time(item: Mapping[str, object]) -> str:
    """The time the listing gives for the simulator's last boot, as it wrote it, or an empty string.

    It is the first of the fields the protocol names that the entry has as a text, and is never
    read as a time: the sweep compares it with the one a release record kept, for being the same.
    """
    for key in protocol.LISTING_BOOT_TIME_KEYS:
        value = item.get(key)
        if isinstance(value, str) and value:
            return value
    return ""
