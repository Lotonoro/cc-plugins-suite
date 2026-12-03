"""The emulator adapter: the emulators the process table shows, and the stopping of one.

An emulator is a process whose command line has `-avd` and the name of its virtual device, and the
name is all the sweep needs to tell whose it is. Reading the table is the whole of the listing: no
adb server is contacted, since the server a dead session left is its own and its port is not one
this knows, and a missing adb cannot stop a sweep for a device it never asks about. The virtual
device itself is a directory in the ticket's scratch directory, which goes when the ticket does.

An emulator is stopped by its process: the table is read again by the process's id, in the call that
stops it, and the process is signalled only if its start time and its command line are still those
that were listed, so a process that took the id since is never signalled. It gets TERM, then KILL
if it is still there after a third of the deletion's time, and the call is a failure that says so if
it is still there after a sixth more. The table is read again just before the KILL, which is sent only
if that read shows the emulator that was listed: a process that is gone or is another's by then has
ended, and a read that fails shows nothing, so no KILL is sent and the deletion fails.

A process that ended and that its parent has not collected yet is stopped: `kill` with signal 0 finds
it as it finds a live one, so the wait for the end reads the table again by the id, where `ps` prints
`<defunct>` for it. The same read shows a process that took the id after the emulator ended, which is
no emulator of the name either. A read that fails shows nothing, and is no sign that the process ended.

The table is read as `ps -axww -o pid=,lstart=,command=` prints it, one process to a line, its
command with the arguments joined by spaces, so a command's program is told from its arguments only
when its path has no space in it, and a program whose path has one is not found. An emulator is found
when the first word of its command, by any path, is the launcher, named `emulator`, or a machine,
whose name starts with `qemu-system-`, and its arguments have `-avd` and then the name.
"""

from __future__ import annotations

import os
import re
import signal
import time
from typing import Callable, List, Optional, Sequence, Tuple, Union

from broker import protocol, tools
from broker.devicetools import Deleted, Failure, Listing, ShutDown, failure_of, refusal
from broker.policy import Device

PS = ("ps",)
LIST = ("-axww", "-o", "pid=,lstart=,command=")
_POLL_SECONDS = 0.1
_CHECK_SECONDS = 2  # the time one read of a process may take while the wait for its end goes on
_DEFUNCT = "<defunct>"  # what `ps` prints as the command of a process that ended and was not collected
# The first word of an emulator's command is its program, by any path that has no space in it: the
# launcher, whose name is `emulator` and no more, or a machine the launcher starts, whose name starts
# with `qemu-system-` and goes on as a file name does; then any arguments, then the option that names
# the virtual device, and the name.
LAUNCHER = "emulator"
MACHINE_PREFIX = "qemu-system-"
AVD_OPTION = "-avd"
_EMULATOR = re.compile(
    r"^(?:\S*/)?(?:"
    + re.escape(LAUNCHER)
    + "|"
    + re.escape(MACHINE_PREFIX)
    + r"[^\s/]*)(?:\s+\S+)*?\s+"
    + re.escape(AVD_OPTION)
    + r"\s+(?P<name>\S+)(?:\s|$)"
)


def _exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # it is there, and is not ours
    return True


def _name_of(command: str) -> Optional[str]:
    found = _EMULATOR.match(command)
    return found.group("name") if found else None


def _is_the_emulator(seen: Tuple[str, str], started: str, name: str) -> bool:
    """Whether the start time and the command of a process read are those the emulator was listed with."""
    return seen[0] == started and _name_of(seen[1]) == name


def _listed(text: str) -> Union[Listing, Failure]:
    found: List[Device] = []
    seen = False
    for line in text.splitlines():
        parts = line.split(None, 6)
        if len(parts) < 7 or not parts[0].isdigit():
            continue
        seen = True
        name = _name_of(parts[6])
        if name is not None:
            found.append(Device(protocol.TOOL_EMULATOR, name, (parts[0], " ".join(parts[1:6]))))
    if not seen:
        return Failure("the process table has no process in a form this reads")
    return Listing(tuple(found))


def _process_of(handle: Sequence[str]) -> Optional[Tuple[int, str]]:
    """The process id and start time a listed emulator is acted on by, or None when it has none."""
    if len(handle) != 2 or not handle[0].isdigit() or int(handle[0]) <= 0 or not handle[1]:
        return None
    return int(handle[0]), handle[1]


class Emulators:
    """The real adapter. The tool, the signal and the clock are parameters so that tests run stand-ins."""

    tool = protocol.TOOL_EMULATOR

    def __init__(
        self,
        ps: Sequence[str] = PS,
        list_seconds: int = protocol.LISTING_TIMEOUT_SECONDS,
        delete_seconds: int = protocol.DELETION_TIMEOUT_SECONDS,
        kill: Callable[[int, int], None] = os.kill,
        exists: Callable[[int], bool] = _exists,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.ps = tuple(ps)
        self.list_seconds = list_seconds
        self.delete_seconds = delete_seconds
        self._kill = kill
        self._exists = exists
        self._monotonic = monotonic
        self._sleep = sleep

    def list(self) -> Union[Listing, Failure]:
        """Every emulator the process table shows, whatever its name, or why it could not be read."""
        result = tools.run([*self.ps, *LIST], self.list_seconds)
        failure = failure_of(result, self.ps[0])
        if failure is not None:
            return failure
        assert isinstance(result, tools.Finished)
        return _listed(result.out)

    def delete(self, device: Device) -> Union[Deleted, Failure]:
        """Stops the emulator if its process is still the one that was listed, or says why not."""
        refused = refusal(device)
        if refused is not None:
            return refused
        if device.tool != self.tool:
            return Failure(f"refused: {device.name!r} is not an emulator")
        process = _process_of(device.handle)
        if process is None:
            return Failure(f"refused: {device.name!r} has no process to be stopped by")
        pid, started = process
        seen = self._read(pid, self.list_seconds)
        if seen is None:
            return Deleted()  # no such process: it ended since it was listed
        if isinstance(seen, Failure):
            return seen
        if seen[1] == _DEFUNCT:
            return Deleted()  # it ended since it was listed, and its parent has not collected it
        if not _is_the_emulator(seen, started, device.name):
            return Failure(f"process {pid} is not the emulator that was listed")
        return self._stop(pid, started, device.name)

    def shutdown(self, device: Device) -> Union[ShutDown, Failure]:
        """Refuses: an emulator is stopped by its deletion, and the broker has no other end of one."""
        return Failure(f"refused: {device.name!r} is an emulator, which is deleted and never shut down")

    def boot_command(self, device: Device) -> Union[Tuple[str, ...], Failure]:
        """Refuses: an emulator is made by a run's command and is never attached, so the broker boots none."""
        return Failure(f"refused: {device.name!r} is an emulator, which the broker does not attach")

    def _read(self, pid: int, seconds: int) -> Union[Tuple[str, str], None, Failure]:
        """The start time and the command of the process, None when there is no such process, or why it could not be read."""
        result = tools.run([*self.ps, "-p", str(pid), "-ww", "-o", "lstart=,command="], seconds)
        if isinstance(result, tools.Finished) and result.status == 1 and not result.out.strip() and not result.err.strip():
            return None
        failure = failure_of(result, self.ps[0])
        if failure is not None:
            return failure
        assert isinstance(result, tools.Finished)
        parts = result.out.split(None, 5)
        if len(parts) < 6:
            return "", result.out.strip()
        return " ".join(parts[:5]), parts[5].strip()

    def _stop(self, pid: int, started: str, name: str) -> Union[Deleted, Failure]:
        """Signals the process with TERM, and with KILL if it stays, and says how the deletion ended."""
        done = self._signal(pid, signal.SIGTERM)
        if done is not None:
            return done
        if self._ends_within(pid, started, name, self.delete_seconds / 3):
            return Deleted()
        done = self._before_a_kill(pid, started, name)
        if done is not None:
            return done
        done = self._signal(pid, signal.SIGKILL)
        if done is not None:
            return done
        if self._ends_within(pid, started, name, self.delete_seconds / 6):
            return Deleted()
        return Failure(f"process {pid} is still running after a kill", timed_out=True)

    def _signal(self, pid: int, sig: int) -> Union[Deleted, Failure, None]:
        """None when the signal was sent, and else how the deletion ends without it."""
        try:
            self._kill(pid, sig)
        except ProcessLookupError:
            return Deleted()
        except OSError as err:
            return Failure(f"cannot signal process {pid}: {err.strerror or err}")
        return None

    def _before_a_kill(self, pid: int, started: str, name: str) -> Union[Deleted, Failure, None]:
        """None when a read now shows the emulator that was listed, and else how the deletion ends with no KILL.

        A process that is gone, or that is no longer that emulator, has ended. A read that fails shows
        nothing, and a KILL is never sent to a process that was not seen to be the emulator.
        """
        seen = self._read(pid, _CHECK_SECONDS)
        if isinstance(seen, Failure):
            return Failure(f"process {pid} could not be read again before a kill, so none was sent: {seen.reason}", seen.timed_out)
        if seen is None or not _is_the_emulator(seen, started, name):
            return Deleted()
        return None

    def _ends_within(self, pid: int, started: str, name: str, seconds: float) -> bool:
        deadline = self._monotonic() + seconds
        while self._running(pid, started, name):
            if self._monotonic() >= deadline:
                return False
            self._sleep(_POLL_SECONDS)
        return True

    def _running(self, pid: int, started: str, name: str) -> bool:
        """Whether the process is still the emulator that was listed, and has not ended."""
        if not self._exists(pid):
            return False
        seen = self._read(pid, _CHECK_SECONDS)
        if seen is None:
            return False
        if isinstance(seen, Failure):
            return True  # a read that failed shows nothing: the process is not known to have ended
        return _is_the_emulator(seen, started, name)
