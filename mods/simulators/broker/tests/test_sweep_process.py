"""Process tests of the sweep: real clients, wrappers, commands and sweeps, on a scratch state root.

Each test starts the real client, `python -m broker.dispatcher`, as a person's session would, in an
environment whose path has the stand-ins for `xcrun` and `ps` first (`stand_ins`). So a sweep lists
and deletes only the simulators of the stand-in's world, which are the ones a test or a run's command
makes in it, and lists no process but a row for `launchd`: no real simulator, emulator or device of
this machine is reachable, and nothing here signals a process it did not start. A test that ends a run
kills the client it started with its own handle, and the processes it learned of from the run: the
command, which wrote its own id, and the wrapper, which is that command's parent. It sends KILL to
each only after seeing that its command line holds the test's own directory, which a process of
another test or of another session has not.

A sweep that a client starts outlives the client, so a test waits for the sweeps its root's clients
started, by the process ids they noted in the sweep log, before its directories go. The wait asks
whether each process is there and sends no signal. A client that a test ends while its run still waits
is ended once it has noted its sweep: a sweep that no note names is one the test cannot wait for.

The directories the runs are handed are the real ones, under `/tmp`, named by tickets of the test's
own root, which a sweep removes and a test removes when its sweep did not.
"""

from __future__ import annotations

import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import time
import unittest
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from broker import devices, protocol
from broker.scratch import Scratch
from broker.stateroot import open_root
from broker.tests import stand_ins
from broker.tests.process_case import ONLY_ON_MACOS, ROOT, ClientCase, pid_is_alive, wait_until
from broker.tests.support import (
    hold_in_another_process,
    process_exists,
    stop_process,
    sweeps_started_in,
    wait_for_the_sweeps_of,
)
from broker.tests.test_sweep import APPLICANT

ON_MACOS = unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)

# A command that makes its device as a run's command does, writes down what a test needs to know of it,
# and then waits for the test to let it end. `$MARKS` is the test's directory, and `$0` is too, so that
# the command line of the process names its test.
MAKES_A_DEVICE = """
echo $$ > "$MARKS/pid"
xcrun simctl create "$CLAUDE_SIMULATORS_DEVICE" type runtime > "$MARKS/udid"
echo "$CLAUDE_SIMULATORS_DEVICE" > "$MARKS/device"
echo "$CLAUDE_SIMULATORS_SCRATCH" > "$MARKS/scratch"
: > "$MARKS/made"
while [ ! -e "$MARKS/release" ]; do sleep 0.1; done
"""
WAITS = """
echo $$ > "$MARKS/pid"
: > "$MARKS/started"
while [ ! -e "$MARKS/release" ]; do sleep 0.1; done
"""
# The line a run that has to wait prints for its ticket, whatever its place is.
TICKET_LINE = rf"sim-lock: ticket [0-9a-f]{{{protocol.TICKET_ID_DIGITS}}}: place [0-9]+, "
# One whose trap does not finish: it ignores TERM, so it is the group's KILL that ends it.
MAKES_A_DEVICE_AND_IGNORES_TERM = 'trap "" TERM\n' + MAKES_A_DEVICE.replace(
    'while [ ! -e "$MARKS/release" ]; do sleep 0.1; done', "while :; do sleep 1; done"
)


@dataclass
class Run:
    """A run whose command has made its device: the client, the command's id and what the command wrote down."""

    client: "subprocess.Popen[str]"
    command: int
    device: str
    udid: str
    scratch: str


def parent_of(pid: int) -> int:
    got = subprocess.run(["/bin/ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True, check=True)
    return int(got.stdout.strip())


def group_of(pid: int) -> int:
    got = subprocess.run(["/bin/ps", "-o", "pgid=", "-p", str(pid)], capture_output=True, text=True, check=True)
    return int(got.stdout.strip())


class SweepProcessCase(ClientCase):
    def setUp(self) -> None:
        super().setUp()
        self.root = self.path("root")
        self.lock = os.path.join(self.root, "family", "lock")  # the family the clients use by default
        self.state = os.path.join(self.root, protocol.STATE_DIRECTORY)
        self.scratch = protocol.SCRATCH_PARENT  # where the clients make the directories of their runs
        self.xcrun = stand_ins.Xcrun(self.dir)
        self.ps = stand_ins.Ps(self.dir)
        self.directories: List[str] = []
        self.roots = [self.root]
        self.addCleanup(self.remove_scratch_directories)
        self.addCleanup(self.wait_for_every_sweep)  # runs first: cleanups run last in, first out
        self.configure(self.root)

    # What the tests run -------------------------------------------------------------------------

    def environment(self, **more: str) -> Dict[str, str]:
        """The client's environment: the stand-ins first on the path, and this test's root and home."""
        environment = {
            "PATH": f"{self.xcrun.bin}:{self.ps.bin}:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": self.dir,
            "PYTHONDONTWRITEBYTECODE": "1",
            protocol.STATE_ROOT_SETTING: self.root,
            "MARKS": self.dir,
        }
        environment.update(more)
        return environment

    def client(self, *argv: str, env: Optional[Dict[str, str]] = None, timeout: int = 90) -> "subprocess.CompletedProcess[str]":
        return subprocess.run(
            [sys.executable, "-m", "broker.dispatcher", *argv],
            cwd=ROOT,
            env=self.environment(**(env or {})),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    def spawn(self, *argv: str, env: Optional[Dict[str, str]] = None) -> "subprocess.Popen[str]":
        """A client that a test lets run while it does something else, and that ends with the test."""
        child = subprocess.Popen(
            [sys.executable, "-m", "broker.dispatcher", *argv],
            cwd=ROOT,
            env=self.environment(**(env or {})),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(stop_process, child)
        return child

    def configure(self, root: str) -> None:
        """A root of three slots that admits at any load and has no settle time, whatever machine this is."""
        done = self.client(
            "configure", "--slots", "3", "--min-idle-percent", "0", "--settle-seconds", "0",
            env={protocol.STATE_ROOT_SETTING: root},
        )  # fmt: skip
        self.assertEqual((done.returncode, done.stderr), (0, ""))

    def wait_for_every_sweep(self) -> None:
        for root in self.roots:
            wait_for_the_sweeps_of(self, root, within=30.0)

    def sweep_by_a_client_call(self, root: Optional[str] = None) -> None:
        """A call that starts a sweep, and the end of that sweep."""
        done = self.client("status", env={protocol.STATE_ROOT_SETTING: root or self.root})
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        wait_for_the_sweeps_of(self, root or self.root, within=30.0)

    def start_run(self, script: str = MAKES_A_DEVICE, wait: str = "made") -> "subprocess.Popen[str]":
        """A run of `script`, as a client of this root starts it, once the script has written `wait`."""
        client = self.spawn("run", "--", "/bin/sh", "-c", script, self.dir)
        self.assertTrue(wait_until(lambda: os.path.exists(self.path(wait)), within=60.0), f"the command never wrote {wait}")
        return client

    def run_that_made_a_device(self) -> Run:
        client = self.start_run()
        wait_for_the_sweeps_of(self, self.root, within=30.0)  # the run's own, which left it: its ticket was alive
        scratch = self.written("scratch")
        self.directories.append(scratch)
        command = int(self.written("pid"))
        self.addCleanup(self.kill_if_still_the_command, command)
        return Run(client, command, self.written("device"), self.written("udid"), scratch)

    def written(self, name: str) -> str:
        with open(self.path(name), encoding="utf-8") as handle:
            return handle.read().strip()

    def named_by_this_test(self, pid: int) -> bool:
        """Whether the process is one this test's run started: its command line holds the test's directory.

        The command has it as the argument after its script, the wrapper and the client have the command's
        words in theirs, and a process of another test, or of another session, has not.
        """
        named = subprocess.run(["/bin/ps", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True)
        return pid > 1 and self.dir in named.stdout

    def end(self, *pids: int) -> None:
        """Sends KILL to processes this test's run started, after seeing that each one is such a process."""
        for pid in pids:
            self.assertTrue(self.named_by_this_test(pid), f"process {pid} is not one this test's run started")
            os.kill(pid, signal.SIGKILL)

    def kill_if_still_the_command(self, pid: int) -> None:
        """Ends a command a failed test left running: the process the command wrote down, if it is still the test's."""
        if self.named_by_this_test(pid):
            try:
                os.kill(pid, signal.SIGKILL)  # its `sleep` ends with its own loop's next turn
            except (ProcessLookupError, PermissionError):
                pass

    def remove_scratch_directories(self) -> None:
        """Removes the directories this test's runs were handed under /tmp that no sweep removed."""
        names = list(self.directories)
        for root in self.roots:
            tickets = os.path.join(root, protocol.STATE_DIRECTORY, protocol.TICKETS_DIRECTORY)
            if os.path.isdir(tickets):
                names += [
                    os.path.join(protocol.SCRATCH_PARENT, protocol.DEVICE_PREFIX + name[: -len(protocol.TICKET_SUFFIX)])
                    for name in os.listdir(tickets)
                    if name.endswith(protocol.TICKET_SUFFIX)
                ]
        for path in names:
            if re.fullmatch(r"/tmp/claude-sim-[0-9a-f]{12}", path) and os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path, ignore_errors=True)

    def dead_simulator(self, root: Optional[str] = None) -> Tuple[str, str, str]:
        """A dead ticket of the root, a simulator bearing its name in the stand-in's world and its directory."""
        opened = open_root(root or self.root, 12)
        with opened.family().gate():
            made = opened.tickets().create(APPLICANT, int(time.time()))
        os.close(made.fd)
        ticket = made.record.id
        name, udid = devices.device_name(ticket), "UDID-" + ticket
        self.xcrun.add(name, udid)
        self.directories.append(Scratch().make(ticket))
        return ticket, name, udid

    # What the tests read -------------------------------------------------------------------------

    def records(self, root: Optional[str] = None) -> List[str]:
        directory = os.path.join(root or self.root, protocol.STATE_DIRECTORY, protocol.TICKETS_DIRECTORY)
        try:
            return sorted(name[: -len(protocol.TICKET_SUFFIX)] for name in os.listdir(directory) if name.endswith(protocol.TICKET_SUFFIX))
        except FileNotFoundError:
            return []

    def log(self, name: str, root: Optional[str] = None) -> List[Dict[str, Any]]:
        try:
            with open(os.path.join(root or self.root, protocol.STATE_DIRECTORY, name), encoding="utf-8") as handle:
                return [json.loads(line) for line in handle.read().splitlines()]
        except FileNotFoundError:
            return []

    def deletions(self) -> List[Dict[str, Any]]:
        return self.log(protocol.DELETION_LOG_FILE)

    def notes(self) -> List[Dict[str, Any]]:
        return [note for note in self.log(protocol.SWEEP_LOG_FILE) if note["event"] != protocol.EVENT_STARTED]

    def gone(self, *pids: int) -> bool:
        return not any(pid_is_alive(pid) for pid in pids)

    def the_device_was_deleted(self, run: Run) -> None:
        """The device is not listed, its record and directory are gone, and the log says why it was deleted."""
        self.assertEqual((self.xcrun.devices(), self.records(), os.path.exists(run.scratch)), ([], [], False))
        (line,) = self.deletions()
        self.assertEqual(
            (line["action"], line["result"], line["tool"], line["device"], line["reason"], line["detail"]),
            ("delete", "deleted", "simctl", run.device, "dead ticket", None),
        )
        self.assertEqual(list(line), list(protocol.DELETION_KEYS))
        self.assertGreater(line["at"], 0)


class KilledRunsCase(SweepProcessCase):
    @ON_MACOS
    def test_a_run_whose_wrapper_and_command_are_killed_mid_run_leaves_its_device_until_the_next_client_call(self) -> None:
        run = self.run_that_made_a_device()
        wrapper = parent_of(run.command)
        self.end(wrapper, run.command)
        run.client.wait(timeout=30)  # the client ends once its wrapper is gone
        self.assertEqual(self.xcrun.devices(), [(run.device, run.udid)])
        self.assertEqual(self.records(), [run.device[len(protocol.DEVICE_PREFIX) :]])
        self.assertTrue(os.path.isdir(run.scratch))
        self.sweep_by_a_client_call()
        self.the_device_was_deleted(run)

    @ON_MACOS
    def test_a_run_whose_client_alone_is_killed_keeps_its_device_while_its_command_runs_and_loses_it_once_it_ends(self) -> None:
        run = self.run_that_made_a_device()
        wrapper = parent_of(run.command)
        run.client.kill()
        run.client.wait(timeout=30)
        self.sweep_by_a_client_call()
        self.assertEqual(self.xcrun.devices(), [(run.device, run.udid)], "the sweep deleted a device whose command runs")
        self.assertEqual((len(self.records()), os.path.isdir(run.scratch), self.deletions()), (1, True, []))
        self.release()  # the command ends, and the wrapper with it
        self.assertTrue(wait_until(lambda: self.gone(run.command, wrapper), within=30.0), "the run did not end")
        self.sweep_by_a_client_call()
        self.the_device_was_deleted(run)

    @ON_MACOS
    def test_a_run_killed_right_after_its_command_made_its_device_has_it_deleted_the_same_way(self) -> None:
        run = self.run_that_made_a_device()
        wrapper = parent_of(run.command)
        self.end(run.client.pid, wrapper, run.command)
        run.client.wait(timeout=30)
        self.assertTrue(wait_until(lambda: self.gone(wrapper, run.command), within=30.0))
        self.assertEqual(self.xcrun.devices(), [(run.device, run.udid)])
        self.sweep_by_a_client_call()
        self.the_device_was_deleted(run)

    @ON_MACOS
    def test_a_run_that_exits_124_at_the_run_limit_with_a_trap_that_does_not_finish_has_its_device_deleted_by_the_next_call(self) -> None:
        client = self.start("/bin/sh", "-c", MAKES_A_DEVICE_AND_IGNORES_TERM, self.dir, run_limit=1, grace=1, env=self.environment())
        status, _, err = self.finish(client)
        self.assertEqual(status, protocol.EXIT_RUN_LIMIT)
        self.assertIn("ran over the run limit of 1s", err)
        self.directories.append(self.written("scratch"))
        command = int(self.written("pid"))
        self.assertTrue(self.gone(command), "the command was left running")
        run = Run(client, command, self.written("device"), self.written("udid"), self.written("scratch"))
        self.assertEqual(self.xcrun.devices(), [(run.device, run.udid)])
        self.sweep_by_a_client_call()
        self.the_device_was_deleted(run)

    def test_a_device_of_another_state_root_is_left_alone_by_a_client_of_this_one(self) -> None:
        other = self.path("other-root")
        self.roots.append(other)
        self.configure(other)
        _, name, udid = self.dead_simulator(other)
        self.sweep_by_a_client_call()  # a client of this root, whose records do not have the ticket
        self.assertEqual(self.xcrun.devices(), [(name, udid)])
        self.assertEqual(self.deletions(), [])
        self.sweep_by_a_client_call(other)  # a client of the root whose ticket it was
        self.assertEqual((self.xcrun.devices(), self.records(other)), ([], []))


class HungListingCase(SweepProcessCase):
    """A listing that hangs holds up a sweep and nothing else, and is killed at the time the file gives."""

    def read_until(self, client: "subprocess.Popen[str]", pattern: str, within: float) -> str:
        assert client.stderr is not None
        fd = client.stderr.fileno()
        text = ""
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            if select.select([fd], [], [], 0.1)[0]:
                chunk = os.read(fd, 4096)
                if not chunk:
                    break
                text += chunk.decode("utf-8", errors="replace")
                if re.search(pattern, text):
                    return text
        self.fail(f"the client did not print {pattern!r} within {within}s: {text!r}")

    def the_listing_is_killed_at_its_time(self, seen: float) -> None:
        direct, grandchild = self.xcrun.wait_for_pids("list")
        self.assertTrue(wait_until(lambda: self.gone(direct, grandchild), within=20.0), "the hung call was left running")
        killed_after = time.monotonic() - seen
        self.assertGreaterEqual(killed_after, protocol.LISTING_TIMEOUT_SECONDS - 1.5)
        self.assertLessEqual(killed_after, protocol.LISTING_TIMEOUT_SECONDS + 4)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        (note,) = self.notes()
        self.assertEqual(note["event"], protocol.EVENT_LISTING_FAILED)
        self.assertEqual(note["detail"], f"simctl: timed out after {protocol.LISTING_TIMEOUT_SECONDS}s; nothing is deleted")

    def seconds_until_the_command_runs(self, tag: str) -> float:
        """Seconds from starting a run, which has a free slot, to the first thing its command does; the run is then ended."""
        marks = self.path("marks-" + tag)
        os.makedirs(marks)
        started = time.monotonic()
        client = self.spawn("run", "--", "/bin/sh", "-c", WAITS, marks, env={"MARKS": marks})
        self.assertTrue(wait_until(lambda: os.path.exists(os.path.join(marks, "started")), within=60.0), "the command never ran")
        took = time.monotonic() - started
        with open(os.path.join(marks, "release"), "w", encoding="utf-8"):
            pass
        self.assertEqual(self.finish(client)[0], 0)
        return took

    def seconds_until_the_ticket_line(self) -> float:
        """Seconds from starting a run, whose slots are all held, to its ticket line; the run is then ended.

        The client prints its line before it starts its sweep and notes the start, so it is ended once the
        note is there: one ended between the two leaves a sweep that no note names, which the test cannot
        wait for, and which writes into the test's root after the root is removed.
        """
        noted = len(sweeps_started_in(self.root))
        started = time.monotonic()
        client = self.spawn("run", "--", "/bin/sh", "-c", "exit 0")
        self.read_until(client, TICKET_LINE, within=30.0)
        took = time.monotonic() - started
        self.assertTrue(
            wait_until(lambda: len(sweeps_started_in(self.root)) > noted, within=30.0), "the client never noted its sweep"
        )
        stop_process(client)  # it waits for a slot that nothing frees
        return took

    @ON_MACOS
    def test_a_run_takes_a_free_slot_on_its_first_attempt_and_its_command_runs_while_the_sweeps_listing_hangs(self) -> None:
        healthy = self.seconds_until_the_command_runs("healthy")  # the same run with a listing that does not hang
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.xcrun.make("list.hang")
        started = time.monotonic()
        client = self.start_run(WAITS, wait="started")
        took = time.monotonic() - started
        self.assertLess(took, healthy + 1.0, f"the command ran after {took:.2f}s, and after {healthy:.2f}s with a healthy listing")
        direct, _ = self.xcrun.wait_for_pids("list")
        seen = time.monotonic()
        self.assertTrue(process_exists(direct), "the listing was over before the command ran")
        self.release()
        status, _, err = self.finish(client)
        self.assertEqual((status, err), (0, ""))  # the command's own status, the sweep's trouble unsaid
        self.the_listing_is_killed_at_its_time(seen)

    def test_a_waiting_run_prints_its_ticket_while_the_sweeps_listing_hangs_and_the_listing_is_killed_at_10_seconds(self) -> None:
        os.makedirs(os.path.dirname(self.lock), exist_ok=True)
        for slot in range(3):
            hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}")
        healthy = self.seconds_until_the_ticket_line()  # the same run with a listing that does not hang
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.xcrun.make("list.hang")
        started = time.monotonic()
        client = self.spawn("run", "--", "/bin/sh", "-c", "exit 0")
        self.read_until(client, TICKET_LINE, within=protocol.LISTING_TIMEOUT_SECONDS - 2)
        printed_after = time.monotonic() - started
        self.assertLess(printed_after, healthy + 1.0, f"the ticket line came after {printed_after:.2f}s, and after {healthy:.2f}s with a healthy listing")
        direct, _ = self.xcrun.wait_for_pids("list")
        seen = time.monotonic()
        self.assertTrue(process_exists(direct))
        self.assertIsNone(client.poll(), "the client ended: it waits for a slot")
        self.the_listing_is_killed_at_its_time(seen)


class SweepVerbProcessCase(SweepProcessCase):
    def test_the_verb_exits_0_when_every_step_finished_and_80_plus_the_steps_it_skipped_otherwise(self) -> None:
        _, name, udid = self.dead_simulator()
        self.xcrun.make("delete.fail")
        failed = self.client("sweep")
        self.assertEqual(failed.returncode, protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(failed.stdout, "")
        self.assertIn(f"deletion failed: {name}: exit status 70: stand-in xcrun: delete failed", failed.stderr)
        self.assertEqual(self.xcrun.devices(), [(name, udid)])
        self.xcrun.unmake("delete.fail")
        self.xcrun.make("list.fail")
        self.assertEqual(self.client("sweep").returncode, protocol.EXIT_SWEEP + sum(protocol.SWEEP_STEPS))
        self.xcrun.unmake("list.fail")
        done = self.client("sweep")
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))
        self.assertEqual((self.xcrun.devices(), self.records()), ([], []))
        self.assertEqual([line["reason"] for line in self.deletions()], ["dead ticket", "retry"])
        self.assertEqual([line["result"] for line in self.deletions()], ["failed", "deleted"])

    def test_two_clients_sweeping_at_once_delete_each_device_once_and_the_second_skips_while_the_first_holds_the_lock(self) -> None:
        _, name, udid = self.dead_simulator()
        self.xcrun.make("list.block")
        first = self.spawn("sweep")
        self.assertTrue(self.xcrun.wait_for_calls(1), "the first sweep never listed")
        skipped = self.client("sweep", protocol.SWEEP_NO_WAIT_OPTION)
        self.assertEqual((skipped.returncode, skipped.stdout, skipped.stderr), (protocol.EXIT_SWEEP_NOT_RUN, "", ""))
        waiting = self.spawn("sweep")
        time.sleep(1.5)
        self.assertIsNone(waiting.poll(), "the second sweep did not wait for the first")
        self.assertIsNone(first.poll())
        self.xcrun.release()
        self.assertEqual((first.communicate(timeout=60)[0], first.returncode), ("", 0))
        self.assertEqual((waiting.communicate(timeout=60)[0], waiting.returncode), ("", 0))
        self.assertEqual(self.xcrun.deleted(), [udid])
        self.assertEqual(self.xcrun.listings(), 3)  # the first's two, and the second's one that found nothing
        (line,) = self.deletions()
        self.assertEqual((line["device"], line["result"]), (name, "deleted"))

    def test_a_sweep_that_a_client_starts_is_a_process_of_its_own_that_the_client_does_not_wait_for(self) -> None:
        self.xcrun.make("list.block")
        done = self.client("status")  # returns while the sweep it started is held in its listing
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        (pid,) = sweeps_started_in(self.root)
        self.assertTrue(process_exists(pid), "the client waited for its sweep")
        self.assertEqual(group_of(pid), pid)
        self.assertNotEqual(group_of(pid), os.getpgid(0))
        self.assertTrue(self.xcrun.wait_for_calls(1))
        self.xcrun.release()
        wait_for_the_sweeps_of(self, self.root, within=30.0)

    @ON_MACOS
    def test_with_xcrun_missing_the_command_runs_and_exits_with_its_own_status_and_the_log_says_why_nothing_was_deleted(self) -> None:
        _, name, udid = self.dead_simulator()
        ran = self.client("run", "--", "/bin/sh", "-c", "exit 5", env={"PATH": f"{self.ps.bin}:/usr/sbin:/sbin"})
        self.assertEqual((ran.returncode, ran.stdout, ran.stderr), (5, "", ""))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        (note,) = self.notes()
        self.assertEqual(note["event"], protocol.EVENT_LISTING_FAILED)
        self.assertEqual(note["detail"], "simctl: cannot run xcrun: No such file or directory; nothing is deleted")
        self.assertEqual((self.xcrun.calls(), self.xcrun.devices(), self.deletions()), ([], [(name, udid)], []))

    @ON_MACOS
    def test_with_a_listing_that_fails_the_command_runs_and_exits_with_its_own_status_and_nothing_is_deleted(self) -> None:
        _, name, udid = self.dead_simulator()
        self.xcrun.make("list.fail")
        ran = self.client("run", "--", "/bin/sh", "-c", "exit 5")
        self.assertEqual((ran.returncode, ran.stdout, ran.stderr), (5, "", ""))
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        (note,) = self.notes()
        self.assertEqual(note["detail"], "simctl: exit status 70: stand-in xcrun: list failed; nothing is deleted")
        self.assertEqual((self.xcrun.deleted(), self.xcrun.devices(), self.deletions()), ([], [(name, udid)], []))

    def test_a_deletion_that_fails_leaves_the_device_listed_and_the_next_sweep_tries_it_again_and_both_are_logged(self) -> None:
        ticket, name, udid = self.dead_simulator()
        self.xcrun.make("delete.fail")
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.devices(), self.records()), ([(name, udid)], [ticket]))
        (first,) = self.deletions()
        self.assertEqual(
            (first["result"], first["reason"], first["detail"]),
            ("failed", "dead ticket", "exit status 70: stand-in xcrun: delete failed"),
        )
        self.xcrun.unmake("delete.fail")
        self.sweep_by_a_client_call()
        self.assertEqual((self.xcrun.devices(), self.records()), ([], []))
        self.assertEqual([(line["result"], line["reason"]) for line in self.deletions()], [("failed", "dead ticket"), ("deleted", "retry")])

    def test_no_call_of_a_sweep_names_what_the_suite_forbids(self) -> None:
        _, _, udid = self.dead_simulator()
        self.client("sweep")
        listing = ["simctl", "list", "devices", "--json"]
        self.assertEqual(self.xcrun.calls(), [listing, ["simctl", "delete", udid], listing])
        words = {word for call in self.xcrun.calls() for word in call} | {word for call in self.ps.calls() for word in call}
        self.assertEqual(words & {"5037", "-allow-host-audio", "pkill", "killall", "shutdown", "all"}, set())


if __name__ == "__main__":
    unittest.main()
