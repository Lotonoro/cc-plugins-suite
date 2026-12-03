"""The simulator adapter: the simulators `xcrun simctl` knows, and the deletion of one.

The listing is the JSON `simctl list devices --json` prints, whole: a call that fails, outlasts its
timeout or prints anything this reads differently is a `Failure`, never a listing with no devices.
A device is deleted by the identifier the listing gave it, and only when it bears the prefix.
`simctl delete` deletes a booted simulator too, so nothing here shuts one down first.

The tool is a parameter so that tests run a stand-in, and it is found as the script's own tools are,
by its name on the path.
"""

from __future__ import annotations

import json
from typing import List, Sequence, Union

from broker import protocol, tools
from broker.devicetools import Deleted, Failure, Listing, failure_of, refusal
from broker.policy import Device

COMMAND = ("xcrun", "simctl")
LIST = ("list", "devices", "--json")
DELETE = "delete"


class Simctl:
    """The real adapter. The command and the timeouts are parameters so that tests run stand-ins."""

    tool = protocol.TOOL_SIMCTL

    def __init__(
        self,
        command: Sequence[str] = COMMAND,
        list_seconds: int = protocol.LISTING_TIMEOUT_SECONDS,
        delete_seconds: int = protocol.DELETION_TIMEOUT_SECONDS,
    ) -> None:
        self.command = tuple(command)
        self.list_seconds = list_seconds
        self.delete_seconds = delete_seconds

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
            found.append(Device(protocol.TOOL_SIMCTL, name, (udid,)))
    return Listing(tuple(found))
