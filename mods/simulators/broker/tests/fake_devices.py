"""Fakes of the sweep's two ports: the device tools and the leases.

A `FakeTool` is a tool with a machine of its own: the devices it lists now, which its deletions
remove, a note of every call it was made, and the failures a test scripts. It refuses an unprefixed
target as the real adapters do, after noting the call, so a test can say that the sweep never even
asked. `FakeLeases` holds the lease records a test keeps and says whether one is as it was decided.
"""

from __future__ import annotations

from typing import Callable, Dict, List, Optional, Sequence, Set, Union

from broker.devicetools import Deleted, Failure, Listing, refusal
from broker.family import Family
from broker.policy import Device, Lease
from broker.tests.support import gate_is_held


class FakeTool:
    """A device tool: `devices` is what it lists, and a successful deletion takes the device off it.

    `calls` is every call as text, `list` or `delete NAME`, in order. `listing_failure` makes every
    listing fail, and `deletion_failures` makes the deletion of a device by name fail and leave the
    device listed. `during_list` runs once the listing has been taken and before it is returned, so
    a test can change the world in the sweep's time between its reading and its acting.
    When a `family` is given, every call notes whether the family's gate was held in it.
    """

    def __init__(self, tool: str, devices: Sequence[Device] = (), family: Optional[Family] = None) -> None:
        self.tool = tool
        self.devices: List[Device] = list(devices)
        self.calls: List[str] = []
        self.listing_failure: Optional[Failure] = None
        self.deletion_failures: Dict[str, Failure] = {}
        self.during_list: Optional[Callable[[], None]] = None
        self.during_delete: Optional[Callable[[Device], None]] = None
        self.gate_held_in_a_call: List[bool] = []
        self._family = family

    def add(self, device: Device) -> None:
        assert device.tool == self.tool, "a tool lists only its own devices"
        self.devices.append(device)

    def list(self) -> Union[Listing, Failure]:
        self.calls.append("list")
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
        self.devices = [kept for kept in self.devices if kept != device]
        return Deleted()

    def deleted(self) -> List[str]:
        """The names of the devices a call was made to delete, in the order of the calls."""
        return [call[len("delete ") :] for call in self.calls if call.startswith("delete ")]

    def _watch(self) -> None:
        if self._family is not None:
            self.gate_held_in_a_call.append(gate_is_held(self._family))


class FakeLeases:
    """The lease records of a test: `leases` is what is kept now, `read` counts how often it was read.

    `unchanged` is whether the record a decision rested on is still the record, as the lease lock's
    reader says; it notes each lease it was asked about in `checked`.
    """

    def __init__(self, leases: Sequence[Lease] = ()) -> None:
        self.leases: List[Lease] = list(leases)
        self.reads = 0
        self.checked: List[Lease] = []
        self.failing: Optional[Exception] = None

    def read(self) -> Sequence[Lease]:
        self.reads += 1
        if self.failing is not None:
            raise self.failing
        return tuple(self.leases)

    def unchanged(self, lease: Lease) -> bool:
        self.checked.append(lease)
        return lease in self.leases


def names(devices: Sequence[Device]) -> Set[str]:
    return {device.name for device in devices}
