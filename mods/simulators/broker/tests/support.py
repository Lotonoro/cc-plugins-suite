"""What the broker's test modules share: scratch directories, fakes and process helpers.

Every scratch directory is made under `/tmp`, except the one a test asks `outside_tmp_dir` for, which
is under `/var/tmp`, and each is removed when its test ends, so a lock family a test builds is its
own and never the default `/tmp/pango-sim-test.flock`. No test here starts a simulator or an
emulator: the machine is `FakeMachine`, and the processes a test starts are `sleep`, `sh` and Python
stand-ins that this module's helpers kill by the id they were started with. The sweeps that a client
of a test's root starts are found by the ids the client noted in the sweep log, and are waited for,
never signalled.
"""

from __future__ import annotations

import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from typing import Callable, List, Optional, Sequence, Tuple

from broker import protocol
from broker.family import Family
from broker.policy import Measured, Sample

# Holds the flock on the file it is given until it is killed, and says so on stdout.
HOLDER_SOURCE = (
    "import fcntl, os, sys, time\n"
    "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)\n"
    "fcntl.flock(fd, fcntl.LOCK_EX)\n"
    "print('held', flush=True)\n"
    "time.sleep(60)\n"
)

# A time to start the fake clock at, a few seconds after an epoch hour.
EPOCH = 1_764_079_200


def scratch_dir(case: unittest.TestCase) -> str:
    """A new directory under /tmp, removed when the test ends; returns its path."""
    path = tempfile.mkdtemp(prefix="broker-test-", dir="/tmp")
    case.addCleanup(shutil.rmtree, path, ignore_errors=True)
    return os.path.realpath(path)


def outside_tmp_dir(case: unittest.TestCase) -> str:
    """A new directory under /var/tmp, which is not under /tmp, removed when the test ends; returns its real path.

    The real path of a directory `scratch_dir` makes is outside /tmp only where /tmp is a link, as on macOS,
    where it is under /private/tmp; where /tmp is a directory, as on Linux, it is under /tmp. /var/tmp is a
    directory of its own on both. The test fails here when the directory made is under /tmp all the same, so
    that a test of what the sweep leaves alone outside /tmp never runs against a directory it may remove.
    """
    path = tempfile.mkdtemp(prefix="broker-test-", dir="/var/tmp")
    case.addCleanup(shutil.rmtree, path, ignore_errors=True)
    real = os.path.realpath(path)
    case.assertFalse(real.startswith(protocol.SCRATCH_PARENT + "/"), f"{real} is under {protocol.SCRATCH_PARENT}")
    return real


def in_other_letters(lock: str) -> List[str]:
    """Spellings of the lock's path in other letters: its name, its directory, and both.

    A file of the lock's family, or a path below the lock, takes one of these as its start.
    """
    directory, name = os.path.split(lock)
    return [
        os.path.join(directory, name.upper()),
        os.path.join(directory, name.title()),
        os.path.join(directory.upper(), name),
        os.path.join(directory.upper(), name.upper()),
        os.path.join(directory.title(), name.title()),
    ]


def be_there(path: str, there: bool) -> None:
    """Makes the file at `path` an empty one that is there, or one that is not."""
    if there:
        with open(path, "a", encoding="utf-8"):
            pass
    elif os.path.lexists(path):
        os.unlink(path)


# What a path in the family of a default lock starts with: the lock, each file of its family
# (LOCK-PROTOCOL.md section 2), and three longer names. The script's own match takes all of them.
STARTS = ("", ".1", ".2", ".gate", ".last-start", ".owner", ".1.owner", ".d", "-mine", "2")

# What a family inside such a name may find there: nothing, its own directory as `configure` makes
# it, or a file where that directory should be.
STATES = ("its directory is not there", "its directory is there", "a file is in the way")


def starts_like(lock: str) -> List[str]:
    """The lock and the names that start with it: each file of its family, and longer names."""
    return [lock + suffix for suffix in STARTS]


def inside(path: str) -> List[str]:
    """Two families that use `path` as a directory: one a level down and one two."""
    return [os.path.join(path, "lock"), os.path.join(path, "x", "lock")]


def set_state(start: str, family: str, state: str) -> None:
    """Puts what is at `start`, the name `family` is inside, in `state`, whatever was there."""
    if os.path.isdir(start) and not os.path.islink(start):
        shutil.rmtree(start)
    elif os.path.lexists(start):
        os.unlink(start)
    if state == STATES[1]:
        os.makedirs(os.path.dirname(family))
    elif state == STATES[2]:
        be_there(start, True)


def tree(path: str) -> List[str]:
    """Every path under `path`, so that a step which was refused can be shown to have made nothing."""
    return sorted(os.path.join(at, name) for at, directories, files in os.walk(path) for name in (*directories, *files))


# macOS also lists the files of its data volume under this directory: `/private/tmp` is
# `/System/Volumes/Data/private/tmp` too, a second path to the same place that `realpath` leaves be.
DATA_VOLUME = "/System/Volumes/Data"


def _data_volume_names_tmp_too() -> bool:
    try:
        return sys.platform == "darwin" and os.path.samestat(os.stat("/tmp"), os.stat(DATA_VOLUME + "/private/tmp"))
    except OSError:
        return False


# Every scratch directory is under /tmp, so a test that spells one through the data volume needs this.
ON_THE_DATA_VOLUME = unittest.skipUnless(
    _data_volume_names_tmp_too(), "only macOS names a place a second way, under /System/Volumes/Data"
)


def through_the_data_volume(path: str) -> str:
    """`path`, a path under a scratch directory, spelled through the data volume."""
    return DATA_VOLUME + os.path.realpath(path)


def stop_process(child: "subprocess.Popen[str]") -> None:
    """Kills the child by the id it was started with, reaps it and closes its pipes."""
    if child.poll() is None:
        child.kill()
    child.wait()
    for pipe in (child.stdout, child.stderr, child.stdin):
        if pipe is not None:
            pipe.close()


def hold_in_another_process(case: unittest.TestCase, path: str) -> "subprocess.Popen[str]":
    """A process that holds the flock on `path` until it is killed or the test ends."""
    child = subprocess.Popen(
        [sys.executable, "-c", HOLDER_SOURCE, path], stdout=subprocess.PIPE, text=True
    )
    case.addCleanup(stop_process, child)
    assert child.stdout is not None
    case.assertEqual(child.stdout.readline().strip(), "held")
    return child


def sweeps_started_in(state_root: str) -> List[int]:
    """The ids of the sweeps that the clients of the state root started, from the notes in its sweep log.

    A line that is no note of a start, or whose id is no process's, is passed over.
    """
    path = os.path.join(state_root, protocol.STATE_DIRECTORY, protocol.SWEEP_LOG_FILE)
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except FileNotFoundError:
        return []
    ids = []
    for line in lines:
        try:
            note = json.loads(line)
            if note["event"] == protocol.EVENT_STARTED and note["detail"].startswith(protocol.DETAIL_PID):
                pid = int(note["detail"][len(protocol.DETAIL_PID) :])
                if pid > 0:
                    ids.append(pid)
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    return ids


def process_exists(pid: int) -> bool:
    """Whether a process of this id is there, which signal 0 says without signalling the process."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # it is there, and another user's
    return True


def wait_for_the_sweeps_of(case: unittest.TestCase, state_root: str, within: float = 10.0) -> None:
    """Waits until every sweep that a client of the state root started has ended, or fails the test.

    A sweep outlives the client that started it. A test whose root is removed, or whose test ends,
    while one still runs would find it writing into a directory that is gone, so a test waits first.
    The wait only asks whether each process is there: it sends no signal, so a sweep that does not
    end in time is a failure of the test and is left as it is.
    """
    pending = sweeps_started_in(state_root)
    deadline = time.monotonic() + within
    while True:
        pending = [pid for pid in pending if process_exists(pid)]
        if not pending:
            return
        if time.monotonic() >= deadline:
            case.fail(f"a sweep the clients started still runs after {within:g} seconds: process {pending}")
        time.sleep(0.05)


def gate_is_held(family: Family) -> bool:
    """Whether some open file description holds the family's gate, tried without blocking."""
    fd = os.open(family.gate_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return False
    finally:
        os.close(fd)  # releases the flock when the try took it


class FakeClock:
    """A clock that moves only when a test says so, or when something sleeps or samples.

    `on_sleep`, when set, runs after each sleep with the number of sleeps so far, so a test can
    change the world while a waiter sleeps.
    """

    def __init__(self, start: int = EPOCH) -> None:
        self.time = start
        self.sleeps: List[float] = []
        self.on_sleep: Optional[Callable[[int], None]] = None

    def now(self) -> int:
        return int(self.time)

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.time += seconds
        if self.on_sleep is not None:
            self.on_sleep(len(self.sleeps))

    def advance(self, seconds: float) -> None:
        self.time += seconds


class FakeMachine:
    """A machine adapter with scripted readings, a count of calls and a hook inside a sample.

    `cpu` is the readings in order, the last one repeating. A sample takes `sample_seconds` of the
    fake clock's time, as the real one takes a second, so the time an attempt takes shows in the
    waits that count it.
    """

    def __init__(
        self,
        cpu: Sequence[Sample] = (Measured(90),),
        memory: Sample = Measured(60),
        cores: int = 12,
        clock: Optional[FakeClock] = None,
        sample_seconds: int = 1,
    ) -> None:
        self.cpu = tuple(cpu)
        self.memory = memory
        self.core_count = cores
        self.clock = clock
        self.sample_seconds = sample_seconds
        self.cpu_calls = 0
        self.memory_calls = 0
        self.inside_sample: Optional[Callable[[], None]] = None

    def cpu_idle(self) -> Sample:
        reading = self.cpu[min(self.cpu_calls, len(self.cpu) - 1)]
        self.cpu_calls += 1
        if self.inside_sample is not None:
            self.inside_sample()
        if self.clock is not None:
            self.clock.advance(self.sample_seconds)
        return reading

    def memory_free(self) -> Sample:
        self.memory_calls += 1
        return self.memory

    def cores(self) -> int:
        return self.core_count


class SpyFamily(Family):
    """A family that notes whether the gate was held at each call that must be under it.

    `refuse_takes` is how many takes find no free slot, as when a slot is taken between the
    decision and the take, before the real take runs again.
    """

    UNDER_THE_GATE = ("probe_all", "take_lowest_free", "write_last_start", "write_owner")

    def __init__(self, *args: object, refuse_takes: int = 0, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.refuse_takes = refuse_takes
        self.calls: List[Tuple[str, bool]] = []

    def _note(self, name: str) -> None:
        self.calls.append((name, gate_is_held(self)))

    def probe_all(self) -> Tuple[bool, ...]:
        self._note("probe_all")
        return super().probe_all()

    def take_lowest_free(self) -> Optional[Tuple[int, int]]:
        self._note("take_lowest_free")
        if self.refuse_takes > 0:
            self.refuse_takes -= 1
            return None
        return super().take_lowest_free()

    def write_last_start(self, epoch: int) -> None:
        self._note("write_last_start")
        super().write_last_start(epoch)

    def write_owner(self, slot: int, record: str) -> None:
        self._note("write_owner")
        super().write_owner(slot, record)

    def names(self) -> List[str]:
        return [name for name, _ in self.calls]

    def every_call_held_the_gate(self) -> bool:
        return all(held for _, held in self.calls)
