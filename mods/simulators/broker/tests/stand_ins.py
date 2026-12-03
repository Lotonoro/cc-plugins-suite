"""Stand-ins for the two tools the sweep calls, which a test puts first on the path of its process.

The real adapters run these as they would run the tool, by its name on the path, so a test that makes
`xcrun` or `ps` the only one on the path can never reach a real simulator or a real process table:
`Xcrun` is `xcrun simctl`, whose simulators are a JSON file, and `Ps` is `ps`, whose table is a file
of lines. Each writes every call it gets down in a file, one call to a line.

`xcrun` knows five calls, `simctl list devices --json`, `simctl delete IDENTIFIER`, `simctl shutdown
IDENTIFIER`, `simctl bootstatus IDENTIFIER -b` and `simctl create NAME TYPE RUNTIME`, which makes a
simulator of the identifier `UDID-NAME` and prints it; any other exits 64. A shutdown is the tool's own:
it puts a simulator that is booted in the state `Shutdown`, fails with the tool's status 164 for one that
is not or is not there, and shuts down every simulator that is booted when it is given `all` or
`booted`, so that a call that did so shows in the world and not only in the calls. A `bootstatus` with
the boot flag is the tool's own too: it puts a simulator that is shut down in the state `Booted` and
leaves one that is booted as it is, and fails with the status 164 for one that is not there.

The listing gives a simulator that has been booted the time of its last boot as `lastUsedAt`, as the
listing of Xcode 27.2 does, and a simulator that never was has none: a boot that changes a simulator's
state sets it, to a time later than any a boot set before, and a shutdown leaves it as it was. The call
`xcrun hand-boot IDENTIFIER` is a person's boot, which only a test makes and the calls do not show: it
sets the state `Booted` and the time as a boot does, and does the same to a simulator that is booted.

A file that a test makes in a stand-in's directory changes the calls that follow, for `xcrun` of a
kind of call, `list`, `delete`, `shutdown`, `bootstatus` or `create`: `<kind>.fail` makes it print a line on stderr and exit 70,
`<kind>.hang` makes it start a `sleep` of its own and wait for two minutes, writing its own process
id and the `sleep`'s in `<kind>.pids`, and `<kind>.block` makes it wait until a file named `release`
is there, which `release()` makes. A call that hangs ends by the timeout the adapter gives it, which
kills its group; nothing here sends a signal.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from typing import Any, Dict, List, Optional, Tuple

RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-18-0"
LAUNCHD = "    1 Mon Jan  1 00:00:00 2001 /sbin/launchd"  # a row of the table that is no emulator
# The time a simulator that is added in the state `Booted` is listed as last booted at, unless the test says another.
BOOTED_AT = "2026-12-01T10:00:00Z"

_XCRUN = """#!/usr/bin/python3
import json, os, subprocess, sys, time

HOME = {home!r}


def there(name):
    return os.path.exists(os.path.join(HOME, name))


def write(name, text):
    with open(os.path.join(HOME, name), "w") as handle:
        handle.write(text)


def note(line):
    with open(os.path.join(HOME, "calls"), "a") as handle:
        handle.write(line + chr(10))


def misbehave(kind):
    if there(kind + ".block"):
        while not there("release"):
            time.sleep(0.02)
    if there(kind + ".hang"):
        grandchild = subprocess.Popen(["/bin/sleep", "120"])
        write(kind + ".pids", "%d %d" % (os.getpid(), grandchild.pid))
        time.sleep(120)
    if there(kind + ".fail"):
        sys.stderr.write("stand-in xcrun: " + kind + " failed" + chr(10))
        sys.exit(70)


def load():
    with open(os.path.join(HOME, "world.json")) as handle:
        return json.load(handle)


def save(world):
    path = os.path.join(HOME, "world.json")
    with open(path + "." + str(os.getpid()), "w") as handle:
        json.dump(world, handle)
    os.rename(path + "." + str(os.getpid()), path)


def stamp():
    tick = 0
    if there("tick"):
        with open(os.path.join(HOME, "tick")) as handle:
            tick = int(handle.read())
    tick += 1
    write("tick", str(tick))
    return "2026-12-01T11:%02d:%02dZ" % divmod(tick, 60)


args = sys.argv[1:]
if len(args) == 2 and args[0] == "hand-boot":
    world = load()
    for runtime in world["devices"].values():
        for d in runtime:
            if d["udid"] == args[1]:
                d["state"] = "Booted"
                d["lastUsedAt"] = stamp()
    save(world)
    sys.exit(0)
note(json.dumps(args))
if args == ["simctl", "list", "devices", "--json"]:
    misbehave("list")
    sys.stdout.write(json.dumps(load()))
elif len(args) == 3 and args[:2] == ["simctl", "delete"]:
    misbehave("delete")
    world = load()
    for runtime in world["devices"]:
        world["devices"][runtime] = [d for d in world["devices"][runtime] if d["udid"] != args[2]]
    save(world)
elif len(args) == 3 and args[:2] == ["simctl", "shutdown"]:
    misbehave("shutdown")
    world = load()
    every = [d for runtime in world["devices"].values() for d in runtime]
    if args[2] in ("all", "booted"):
        for d in every:
            if d["state"] == "Booted":
                d["state"] = "Shutdown"
    else:
        found = [d for d in every if d["udid"] == args[2]]
        if not found:
            sys.stderr.write("Invalid device: " + args[2] + chr(10))
            sys.exit(164)
        if found[0]["state"] != "Booted":
            sys.stderr.write("Unable to shutdown device in current state: " + found[0]["state"] + chr(10))
            sys.exit(164)
        found[0]["state"] = "Shutdown"
    save(world)
elif len(args) == 4 and args[:2] == ["simctl", "bootstatus"] and args[3] == "-b":
    misbehave("bootstatus")
    world = load()
    found = [d for runtime in world["devices"].values() for d in runtime if d["udid"] == args[2]]
    if not found:
        sys.stderr.write("Invalid device: " + args[2] + chr(10))
        sys.exit(164)
    if found[0]["state"] == "Booted":
        sys.stdout.write("Device already booted, nothing to do." + chr(10))
    else:
        found[0]["state"] = "Booted"
        found[0]["lastUsedAt"] = stamp()
        sys.stdout.write("Status=0, isTransitioning=NO" + chr(10))
    save(world)
elif len(args) == 5 and args[:2] == ["simctl", "create"]:
    misbehave("create")
    world = load()
    udid = "UDID-" + args[2]
    world["devices"][sorted(world["devices"])[0]].append(
        {{"name": args[2], "udid": udid, "state": "Shutdown", "isAvailable": True}}
    )
    save(world)
    sys.stdout.write(udid + chr(10))
else:
    sys.stderr.write("stand-in xcrun: not a call it knows" + chr(10))
    sys.exit(64)
"""

_PS = """#!/usr/bin/python3
import json, os, sys

HOME = {home!r}
args = sys.argv[1:]
with open(os.path.join(HOME, "calls"), "a") as handle:
    handle.write(json.dumps(args) + chr(10))
with open(os.path.join(HOME, "table")) as handle:
    rows = handle.read().splitlines()
if args == ["-axww", "-o", "pid=,lstart=,command="]:
    sys.stdout.write("".join(row + chr(10) for row in rows))
elif len(args) == 5 and args[0] == "-p" and args[2:] == ["-ww", "-o", "lstart=,command="]:
    for row in rows:
        if row.split(None, 1)[0] == args[1]:
            sys.stdout.write(row.split(None, 1)[1] + chr(10))
            sys.exit(0)
    sys.exit(1)
else:
    sys.stderr.write("stand-in ps: not a call it knows" + chr(10))
    sys.exit(64)
"""


def _executable(directory: str, name: str, source: str) -> None:
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, name)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(source)
    os.chmod(path, 0o755)


def _read(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except FileNotFoundError:
        return ""


class Xcrun:
    """A stand-in `xcrun simctl`, in `directory`: `bin` is what goes on the path."""

    def __init__(self, directory: str) -> None:
        self.home = os.path.join(directory, "xcrun-state")
        self.bin = os.path.join(directory, "xcrun-bin")
        os.makedirs(self.home)
        _executable(self.bin, "xcrun", _XCRUN.format(home=self.home))
        self._save({"devices": {RUNTIME: []}})

    def _save(self, world: object) -> None:
        with open(os.path.join(self.home, "world.json"), "w", encoding="utf-8") as handle:
            json.dump(world, handle)

    def _world(self) -> Dict[str, Any]:
        with open(os.path.join(self.home, "world.json"), encoding="utf-8") as handle:
            data = json.load(handle)
        assert isinstance(data, dict)
        return data

    def add(self, name: str, udid: str, state: str = "Shutdown", booted_at: Optional[str] = None) -> None:
        """A simulator the listing shows from now on, in the state given, with `booted_at` for the time it was last
        booted at: `BOOTED_AT` for one that is booted, none for any other, unless the test says, and none at all
        when `booted_at` is an empty string."""
        world = self._world()
        entry = {"name": name, "udid": udid, "state": state, "isAvailable": True}
        kept = (BOOTED_AT if state == "Booted" else "") if booted_at is None else booted_at
        if kept:
            entry["lastUsedAt"] = kept
        world["devices"][RUNTIME].append(entry)
        self._save(world)

    def give(self, udid: str, **fields: Any) -> None:
        """Sets fields of the simulator's entry of the listing as they are given, and takes out one that is None, as a
        listing of another version of the tool would give, or give differently, a field the tests read."""
        world = self._world()
        for items in world["devices"].values():
            for item in items:
                if item["udid"] == udid:
                    for key, value in fields.items():
                        if value is None:
                            item.pop(key, None)
                        else:
                            item[key] = value
        self._save(world)

    def hand_boot(self, udid: str) -> None:
        """Has a person boot the simulator, or use one that is booted: it is listed `Booted` with a later time, and
        the calls do not show it."""
        subprocess.run([os.path.join(self.bin, "xcrun"), "hand-boot", udid], check=True, capture_output=True)

    def booted_ats(self) -> Dict[str, str]:
        """The time each simulator that is still there is listed as last booted at, by its identifier, or an empty
        string for one that has none."""
        return {
            item["udid"]: item.get("lastUsedAt", "") for items in self._world()["devices"].values() for item in items
        }

    def devices(self) -> List[Tuple[str, str]]:
        """The name and the identifier of each simulator that is still there, in order."""
        return [(item["name"], item["udid"]) for items in self._world()["devices"].values() for item in items]

    def states(self) -> Dict[str, str]:
        """The state of each simulator that is still there, by its identifier."""
        return {item["udid"]: item["state"] for items in self._world()["devices"].values() for item in items}

    def calls(self) -> List[List[str]]:
        """The arguments of each call the stand-in got, in order, after `xcrun`."""
        return [json.loads(line) for line in _read(os.path.join(self.home, "calls")).splitlines()]

    def listings(self) -> int:
        """How many calls were listings."""
        return len([call for call in self.calls() if call[:2] == ["simctl", "list"]])

    def deleted(self) -> List[str]:
        """The identifiers the calls to delete were given, in order."""
        return [call[2] for call in self.calls() if call[:2] == ["simctl", "delete"]]

    def shut_down(self) -> List[str]:
        """The targets the calls to shut down were given, in order: an identifier, or `all` or `booted`."""
        return [call[2] for call in self.calls() if call[:2] == ["simctl", "shutdown"]]

    def boots(self) -> List[str]:
        """The identifiers the calls to boot were given, in order."""
        return [call[2] for call in self.calls() if call[:2] == ["simctl", "bootstatus"]]

    def make(self, control: str) -> None:
        """Makes the file `control` in the stand-in's directory, as `list.fail` does."""
        with open(os.path.join(self.home, control), "w", encoding="utf-8"):
            pass

    def unmake(self, control: str) -> None:
        try:
            os.unlink(os.path.join(self.home, control))
        except FileNotFoundError:
            pass

    def release(self) -> None:
        """Lets the calls that wait on a `.block` go on."""
        self.make("release")

    def pids(self, kind: str) -> List[int]:
        """The process ids of the call of this kind that hangs, its own and its `sleep`'s, once it has started."""
        return [int(word) for word in _read(os.path.join(self.home, kind + ".pids")).split()]

    def wait_for_calls(self, count: int, within: float = 10.0) -> bool:
        """Whether the stand-in has got `count` calls within `within` seconds."""
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            if len(self.calls()) >= count:
                return True
            time.sleep(0.02)
        return len(self.calls()) >= count

    def wait_for_pids(self, kind: str, within: float = 10.0) -> List[int]:
        """The ids of a hanging call, waited for until it has written them down."""
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            found = self.pids(kind)
            if len(found) == 2:
                return found
            time.sleep(0.02)
        return self.pids(kind)


class Ps:
    """A stand-in `ps`, in `directory`: `bin` is what goes on the path, and `show` sets the table."""

    def __init__(self, directory: str) -> None:
        self.home = os.path.join(directory, "ps-state")
        self.bin = os.path.join(directory, "ps-bin")
        os.makedirs(self.home)
        _executable(self.bin, "ps", _PS.format(home=self.home))
        self.show()

    def show(self, *rows: str) -> None:
        """Sets the table to a row for a process that is no emulator, and then `rows`, as `ps` prints them."""
        with open(os.path.join(self.home, "table"), "w", encoding="utf-8") as handle:
            handle.write("\n".join([LAUNCHD, *rows]) + "\n")

    def calls(self) -> List[List[str]]:
        """The arguments of each call the stand-in got."""
        return [json.loads(line) for line in _read(os.path.join(self.home, "calls")).splitlines()]


def row(pid: int, command: str, started: str = "Tue Dec  2 20:31:07 2026") -> str:
    """A line of `ps -axww -o pid=,lstart=,command=`."""
    return f"{pid:5d} {started} {command}"
