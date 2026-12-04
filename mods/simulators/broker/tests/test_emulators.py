"""Tests for the emulator adapter: what it finds in the process table and how it stops one.

An emulator has no listing of its own that the sweep may ask without a server, so it is a process
whose command line has `-avd` and a name. The listing is read from a stand-in for `ps` that prints
what a test wants it to, and the real `ps` is read once to show that its form is the one parsed. An
emulator is stopped by signalling its process, so the tests that do start stand-ins named as an
emulator is, never an emulator, and signal only the ids they started; the rest inject the signal.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
import unittest
from typing import Callable, List, Optional, Set, Tuple, Union

from broker import devices, emulators, protocol
from broker.devicetools import Deleted, Failure, Listing
from broker.emulators import Emulators
from broker.policy import Device
from broker.tests.support import scratch_dir, stop_process

TICKET = "0123456789ab"
NAME = devices.device_name(TICKET)
STARTED = "Tue Dec 2 20:31:07 2026"
SDK = "/opt/android-sdk/emulator"
QEMU = f"{SDK}/qemu/darwin-aarch64/qemu-system-aarch64-headless"
HANGS = "<hangs>"  # an out of `ps_sequence` that is a call which outlasts any time it is given


def row(pid: int, command: str, started: str = "Tue Dec  2 20:31:07 2026") -> str:
    """A line of `ps -axww -o pid=,lstart=,command=`."""
    return f"{pid:5d} {started} {command}"


class PsStandIn(unittest.TestCase):
    """A stand-in for `ps` that prints what it is told, and writes down its arguments."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.calls = os.path.join(self.dir, "calls")

    def ps(self, out: str = "", err: str = "", status: int = 0, sleep: float = 0) -> List[str]:
        source = (
            "import json, sys, time\n"
            f"with open({self.calls!r}, 'a') as handle:\n"
            "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            f"time.sleep({sleep})\n"
            f"sys.stdout.write({out!r})\n"
            f"sys.stderr.write({err!r})\n"
            f"sys.exit({status})\n"
        )
        script = os.path.join(self.dir, "ps")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(source)
        return [sys.executable, script]

    def table(self, *rows: str) -> List[str]:
        """A stand-in whose process table is `rows`, with a first row for a process that is not an emulator."""
        return self.ps(out="\n".join([row(1, "/sbin/launchd"), *rows]) + "\n")

    def ps_sequence(self, *outs: Optional[str]) -> List[str]:
        """A stand-in whose nth call prints the nth of `outs`, and the last for each call after it.

        An out that is None is a call that fails, with a line on stderr and status 2, an empty one is
        the call of `ps` for an id that no process has, which prints nothing and ends 1, and `HANGS` is
        a call that does not end until it is killed.
        """
        source = (
            "import json, sys, time\n"
            f"with open({self.calls!r}, 'a') as handle:\n"
            "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            f"with open({self.calls!r}) as handle:\n"
            "    number = len(handle.read().splitlines())\n"
            f"outs = {list(outs)!r}\n"
            "out = outs[min(number, len(outs)) - 1]\n"
            f"if out == {HANGS!r}:\n"
            "    time.sleep(30)\n"
            "if out is None:\n"
            "    sys.stderr.write('ps: Operation not permitted\\n')\n"
            "    sys.exit(2)\n"
            "sys.stdout.write(out)\n"
            "sys.exit(0 if out else 1)\n"
        )
        script = os.path.join(self.dir, "ps")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(source)
        return [sys.executable, script]


class ListTest(PsStandIn):
    def test_the_adapter_reads_the_whole_process_table_with_each_command_in_full(self) -> None:
        Emulators(ps=self.table()).list()
        with open(self.calls, encoding="utf-8") as handle:
            self.assertEqual(handle.read().strip(), '["-axww", "-o", "pid=,lstart=,command="]')

    def test_an_emulator_is_found_by_the_name_after_its_avd_option(self) -> None:
        got = Emulators(ps=self.table(row(4242, f"{QEMU} -netdelay none -netspeed full -avd {NAME} -no-window"))).list()
        self.assertEqual(got, Listing((Device(protocol.TOOL_EMULATOR, NAME, ("4242", STARTED)),)))

    def test_the_launcher_is_found_as_the_emulator_itself_is(self) -> None:
        got = Emulators(ps=self.table(row(7, f"{SDK}/emulator -avd {NAME}"))).list()
        self.assertEqual(got, Listing((Device(protocol.TOOL_EMULATOR, NAME, ("7", STARTED)),)))

    def test_an_emulator_started_by_its_bare_name_is_found(self) -> None:
        got = Emulators(ps=self.table(row(7, f"emulator -avd {NAME} -no-audio"))).list()
        self.assertEqual(got, Listing((Device(protocol.TOOL_EMULATOR, NAME, ("7", STARTED)),)))

    def test_the_emulators_of_other_names_are_listed_too_for_the_decision_to_leave(self) -> None:
        got = Emulators(ps=self.table(row(7, f"{QEMU} -avd Pixel_8"), row(8, f"{QEMU} -avd {NAME}"))).list()
        self.assertEqual(
            got,
            Listing(
                (
                    Device(protocol.TOOL_EMULATOR, "Pixel_8", ("7", STARTED)),
                    Device(protocol.TOOL_EMULATOR, NAME, ("8", STARTED)),
                )
            ),
        )

    def test_the_start_time_is_given_in_one_form_whatever_the_padding_of_the_day(self) -> None:
        got = Emulators(ps=self.table(row(7, f"{QEMU} -avd {NAME}", started="Tue Dec  2 20:31:07 2026"))).list()
        assert isinstance(got, Listing)
        self.assertEqual(got.devices[0].handle, ("7", "Tue Dec 2 20:31:07 2026"))

    def test_a_process_that_only_mentions_an_emulator_is_not_one(self) -> None:
        got = Emulators(
            ps=self.table(
                row(10, f"/bin/sh -c {SDK}/emulator -avd {NAME}"),
                row(11, f"/bin/zsh -c emulator -avd {NAME}"),
                row(12, f"/usr/bin/grep -avd {NAME}"),
                row(13, f"/usr/bin/tail -f /tmp/emulator-avd {NAME}"),
                row(14, f"{SDK}/emulator"),
                row(15, f"{SDK}/emulator -avd"),
                row(16, f"{SDK}/adb -avd {NAME}"),
                row(17, f"/path/to/qemu-img create -avd {NAME}"),
            )
        ).list()
        self.assertEqual(got, Listing(()))

    def test_a_program_whose_name_only_starts_as_the_launchers_does_is_not_the_launcher(self) -> None:
        got = Emulators(
            ps=self.table(
                row(10, f"{SDK}/emulator-check -avd {NAME}"),
                row(11, f"{SDK}/emulator64-arm -avd {NAME}"),
                row(12, f"{SDK}/emulator.sh -avd {NAME}"),
                row(13, f"{SDK}/emulators -avd {NAME}"),
                row(14, f"emulator-check -avd {NAME}"),
            )
        ).list()
        self.assertEqual(got, Listing(()))

    def test_a_machine_is_found_by_the_start_of_its_name_whatever_comes_after_it(self) -> None:
        got = Emulators(
            ps=self.table(
                row(7, f"{SDK}/qemu/darwin-x86_64/qemu-system-x86_64 -avd {NAME}"),
                row(8, f"{SDK}/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_8"),
            )
        ).list()
        self.assertEqual(
            got,
            Listing(
                (
                    Device(protocol.TOOL_EMULATOR, NAME, ("7", STARTED)),
                    Device(protocol.TOOL_EMULATOR, "Pixel_8", ("8", STARTED)),
                )
            ),
        )

    def test_a_program_with_a_space_in_its_path_is_not_found_because_the_table_shows_its_path_as_arguments(self) -> None:
        got = Emulators(
            ps=self.table(
                row(7, f"/opt/android sdk/emulator/emulator -avd {NAME}"),
                row(8, f"/opt/android sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd {NAME}"),
            )
        ).list()
        self.assertEqual(got, Listing(()))

    def test_every_emulator_of_the_table_is_found_among_other_processes(self) -> None:
        got = Emulators(
            ps=self.table(row(3, "/usr/bin/some thing"), row(4, f"{QEMU} -avd {NAME}"), row(5, "/bin/sleep 1"))
        ).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.handle[0] for device in got.devices], ["4"])

    def test_a_table_with_no_emulator_is_a_listing_with_none(self) -> None:
        self.assertEqual(Emulators(ps=self.table()).list(), Listing(()))

    def test_lines_that_are_not_processes_are_passed_over(self) -> None:
        text = "\n".join(["", "garbage", "abc Tue Dec  2 20:31:07 2026 /x", row(1, "/sbin/launchd"), row(4, f"{QEMU} -avd {NAME}")])
        got = Emulators(ps=self.ps(out=text + "\n")).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.handle[0] for device in got.devices], ["4"])

    def test_a_table_with_no_process_in_it_is_a_failure_and_not_a_listing_with_none(self) -> None:
        for out in ("", "\n", "garbage\n"):
            with self.subTest(out=out):
                self.assertIsInstance(Emulators(ps=self.ps(out=out)).list(), Failure)

    def test_a_ps_that_fails_is_a_failure_with_what_it_said(self) -> None:
        got = Emulators(ps=self.ps(out=row(1, "/sbin/launchd") + "\n", err="ps: Operation not permitted\n", status=1)).list()
        self.assertEqual(got, Failure("exit status 1: ps: Operation not permitted"))

    def test_a_ps_that_is_not_there_is_a_failure_that_says_so(self) -> None:
        self.assertEqual(
            Emulators(ps=["/nonexistent/ps"]).list(), Failure("cannot run /nonexistent/ps: No such file or directory")
        )

    def test_a_ps_that_outlasts_the_timeout_is_a_timeout(self) -> None:
        started = time.monotonic()
        got = Emulators(ps=self.ps(sleep=30), list_seconds=1).list()
        self.assertEqual(got, Failure("timed out after 1s", timed_out=True))
        self.assertLess(time.monotonic() - started, 10)

    def test_the_timeouts_are_10_and_60_seconds(self) -> None:
        adapter = Emulators()
        self.assertEqual((adapter.list_seconds, adapter.delete_seconds), (10, 60))

    def test_the_real_ps_is_read_and_the_emulators_it_shows_are_never_asked_about_beyond_the_listing(self) -> None:
        got = Emulators().list()
        self.assertIsInstance(got, Listing, got)


class RealProcess(unittest.TestCase):
    """A stand-in named as an emulator is, started out of reach of this test so that nothing here reaps it."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)

    def start(self, name: str = NAME, ignoring_term: bool = False) -> int:
        """Starts a process whose command line is `<dir>/emulator -avd NAME 60`, and returns its id.

        It is a `sleep` that was started under that name, and with TERM ignored when asked: an
        ignored signal stays ignored across the exec. It is started in a subshell that ends at once, so
        it is the child of no process of ours and its end is reaped by the system, as an emulator's
        is. It is killed again when the test ends.
        """
        ignoring = 'trap "" TERM; ' if ignoring_term else ""
        launcher = f'({ignoring}exec -a "$0 -avd $1" /bin/sleep 60) </dev/null >/dev/null 2>&1 & echo $!'
        out = subprocess.run(
            ["/bin/bash", "-c", launcher, os.path.join(self.dir, "emulator"), name],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout
        pid = int(out.strip())
        self.addCleanup(self.kill, pid)
        return pid

    def start_as_a_child(self, name: str = NAME) -> "subprocess.Popen[str]":
        """Starts a process as `start` does, but as a child of this test, which no one collects until the test does.

        When it is signalled it ends as a zombie: `kill` with signal 0 finds it still, and `ps` prints
        `<defunct>` for it. It is killed and collected again when the test ends.
        """
        child = subprocess.Popen(
            ["/bin/bash", "-c", 'exec -a "$0 -avd $1" /bin/sleep 60', os.path.join(self.dir, "emulator"), name],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        self.addCleanup(stop_process, child)
        return child

    def kill(self, pid: int) -> None:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def alive(self, pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True

    def wait_for(self, predicate: Callable[[], bool], within: float = 10.0) -> bool:
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.05)
        return predicate()

    def listed(self, pid: int) -> Optional[Device]:
        got = Emulators().list()
        assert isinstance(got, Listing)
        found = [device for device in got.devices if device.handle[0] == str(pid)]
        return found[0] if found else None


class RealListTest(RealProcess):
    def test_the_real_ps_shows_a_process_named_as_an_emulator_with_the_name_it_was_given(self) -> None:
        pid = self.start()
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None), "the stand-in was never listed")
        device = self.listed(pid)
        assert device is not None
        self.assertEqual((device.tool, device.name, device.handle[0]), (protocol.TOOL_EMULATOR, NAME, str(pid)))
        self.assertRegex(device.handle[1], r"^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$")


class DeleteTest(RealProcess):
    def adapter(self, **more: float) -> Emulators:
        return Emulators(delete_seconds=3, **more)  # type: ignore[arg-type]

    def test_an_emulator_is_stopped_by_a_term_and_is_gone(self) -> None:
        pid = self.start()
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None))
        device = self.listed(pid)
        assert device is not None
        self.assertEqual(self.adapter().delete(device), Deleted())
        self.assertFalse(self.alive(pid))

    def test_one_that_ignores_the_term_is_killed_after_the_time_it_was_given(self) -> None:
        pid = self.start(ignoring_term=True)
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None))
        device = self.listed(pid)
        assert device is not None
        started = time.monotonic()
        self.assertEqual(self.adapter().delete(device), Deleted())
        self.assertFalse(self.alive(pid))
        self.assertGreaterEqual(time.monotonic() - started, 0.9)  # a third of its 3 seconds, waited for the term

    def test_one_that_ended_and_is_not_collected_by_its_parent_is_deleted_without_waiting_for_its_end(self) -> None:
        child = self.start_as_a_child()
        self.assertTrue(self.wait_for(lambda: self.listed(child.pid) is not None))
        device = self.listed(child.pid)
        assert device is not None
        started = time.monotonic()
        self.assertEqual(self.adapter().delete(device), Deleted())
        self.assertLess(time.monotonic() - started, 0.9)  # the wait for the term is a third of its 3 seconds
        self.assertTrue(self.alive(child.pid), "the process was collected, so this does not show a zombie")
        self.assertEqual(child.wait(timeout=10), -signal.SIGTERM)

    def test_one_that_has_ended_since_it_was_listed_is_deleted_already(self) -> None:
        pid = self.start()
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None))
        device = self.listed(pid)
        assert device is not None
        os.kill(pid, signal.SIGKILL)
        self.assertTrue(self.wait_for(lambda: not self.alive(pid)))
        self.assertEqual(self.adapter().delete(device), Deleted())

    def test_a_process_that_is_not_the_one_listed_is_left_alone_and_the_deletion_fails(self) -> None:
        pid = self.start()
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None))
        device = self.listed(pid)
        assert device is not None
        other = Device(device.tool, device.name, (device.handle[0], "Mon Jan 1 00:00:00 2001"))
        got = self.adapter().delete(other)
        self.assertEqual(got, Failure(f"process {pid} is not the emulator that was listed"))
        self.assertTrue(self.alive(pid))

    def test_a_process_that_bears_another_name_is_left_alone_and_the_deletion_fails(self) -> None:
        pid = self.start(name=devices.device_name("fedcba987654"))
        self.assertTrue(self.wait_for(lambda: self.listed(pid) is not None))
        device = self.listed(pid)
        assert device is not None
        got = self.adapter().delete(Device(device.tool, NAME, device.handle))
        self.assertEqual(got, Failure(f"process {pid} is not the emulator that was listed"))
        self.assertTrue(self.alive(pid))


class Ticker:
    """A clock for the adapter's waits that moves only when the adapter sleeps."""

    def __init__(self) -> None:
        self.time = 0.0

    def monotonic(self) -> float:
        return self.time

    def sleep(self, seconds: float) -> None:
        self.time += seconds


class SignalTest(PsStandIn):
    """The signal and the check that a process is there are injected, so no process is signalled; the
    table a stand-in prints is the one the process is verified against."""

    def setUp(self) -> None:
        super().setUp()
        self.sent: List[Tuple[int, int]] = []
        self.reads_at_a_signal: List[int] = []
        self.ended: Set[int] = set()
        self.ticker = Ticker()

    def kill(self, pid: int, sig: int) -> None:
        self.sent.append((pid, sig))
        self.reads_at_a_signal.append(self.reads())

    def reads(self) -> int:
        """How many times the stand-in `ps` has been called."""
        try:
            with open(self.calls, encoding="utf-8") as handle:
                return len(handle.read().splitlines())
        except FileNotFoundError:
            return 0

    def exists(self, pid: int) -> bool:
        return pid not in self.ended

    def device(self, pid: int = 4242, started: str = STARTED, name: str = NAME) -> Device:
        return Device(protocol.TOOL_EMULATOR, name, (str(pid), started))

    def adapter(
        self,
        ps: List[str],
        kill: Optional[Callable[[int, int], None]] = None,
        exists: Optional[Callable[[int], bool]] = None,
        list_seconds: int = 10,
    ) -> Emulators:
        return Emulators(
            ps=ps,
            list_seconds=list_seconds,
            delete_seconds=3,
            kill=kill or self.kill,
            exists=exists or self.exists,
            monotonic=self.ticker.monotonic,
            sleep=self.ticker.sleep,
        )

    def verified(self, command: str = f"{QEMU} -avd {NAME}") -> List[str]:
        return self.ps(out=f"Tue Dec  2 20:31:07 2026 {command}\n")

    def after_the_wait_the_read_gives(self, last: Optional[str]) -> Union[Deleted, Failure]:
        """What the deletion gives for a process that stays through the wait for the term, when the read
        just before the kill gives `last`, an out of `ps_sequence`.

        The sleep lets the whole of the wait pass at once, so the wait is two reads long, after the
        first one that verifies the process before the term: the read before the kill is the fourth.
        Each call starts over, so a test may make it more than once.
        """
        if os.path.exists(self.calls):
            os.remove(self.calls)
        self.sent.clear()
        self.reads_at_a_signal.clear()
        self.ticker.time = 0.0
        emulator = f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n"
        adapter = Emulators(
            ps=self.ps_sequence(emulator, emulator, emulator, last),
            delete_seconds=3,
            kill=self.kill,
            exists=lambda pid: True,
            monotonic=self.ticker.monotonic,
            sleep=lambda seconds: self.ticker.sleep(3),
        )
        return adapter.delete(self.device())

    def test_the_process_is_read_again_by_its_id_in_the_call_that_stops_it(self) -> None:
        self.adapter(self.verified()).delete(self.device(pid=4242))
        with open(self.calls, encoding="utf-8") as handle:
            self.assertEqual(handle.read().splitlines()[0], '["-p", "4242", "-ww", "-o", "lstart=,command="]')

    def test_a_verified_process_gets_a_term_first(self) -> None:
        self.adapter(self.verified()).delete(self.device())
        self.assertEqual(self.sent[0], (4242, signal.SIGTERM))

    def test_a_process_whose_start_time_has_changed_is_never_signalled(self) -> None:
        got = self.adapter(self.verified()).delete(self.device(started="Mon Jan 1 00:00:00 2001"))
        self.assertEqual(got, Failure("process 4242 is not the emulator that was listed"))
        self.assertEqual(self.sent, [])

    def test_a_process_whose_command_is_no_emulator_of_that_name_is_never_signalled(self) -> None:
        for command in (
            f"{QEMU} -avd Pixel_8",
            "/bin/sleep 60",
            f"/bin/sh -c emulator -avd {NAME}",
            f"{QEMU}",
            f"{SDK}/emulator-check -avd {NAME}",
        ):
            with self.subTest(command=command):
                got = self.adapter(self.verified(command=command)).delete(self.device())
                self.assertEqual(got, Failure("process 4242 is not the emulator that was listed"))
        self.assertEqual(self.sent, [])

    def test_a_process_that_is_not_in_the_table_is_deleted_already_and_is_never_signalled(self) -> None:
        self.assertEqual(self.adapter(self.ps(out="", status=1)).delete(self.device()), Deleted())
        self.assertEqual(self.sent, [])

    def test_a_ps_that_fails_for_another_reason_stops_nothing_and_fails_the_deletion(self) -> None:
        got = self.adapter(self.ps(err="ps: Operation not permitted\n", status=2)).delete(self.device())
        self.assertEqual(got, Failure("exit status 2: ps: Operation not permitted"))
        self.assertEqual(self.sent, [])

    def test_a_ps_that_outlasts_the_timeout_stops_nothing_and_fails_the_deletion(self) -> None:
        adapter = self.adapter(self.ps(sleep=30), list_seconds=1)
        self.assertEqual(adapter.delete(self.device()), Failure("timed out after 1s", timed_out=True))
        self.assertEqual(self.sent, [])

    def test_a_signal_the_system_refuses_is_a_failure_that_says_so(self) -> None:
        def refuse(pid: int, sig: int) -> None:
            raise PermissionError(1, "Operation not permitted")

        got = self.adapter(self.verified(), refuse).delete(self.device())
        self.assertEqual(got, Failure("cannot signal process 4242: Operation not permitted"))

    def test_a_process_that_does_not_end_after_term_and_kill_is_a_timeout(self) -> None:
        got = self.adapter(self.verified()).delete(self.device())
        self.assertEqual(got, Failure("process 4242 is still running after a kill", timed_out=True))
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM, signal.SIGKILL])

    def test_a_process_that_ends_after_the_term_is_not_killed(self) -> None:
        def end_at_term(pid: int, sig: int) -> None:
            self.sent.append((pid, sig))
            if sig == signal.SIGTERM:
                self.ended.add(pid)

        self.assertEqual(self.adapter(self.verified(), end_at_term).delete(self.device()), Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_a_process_that_ends_only_after_the_kill_is_deleted(self) -> None:
        def end_at_kill(pid: int, sig: int) -> None:
            self.sent.append((pid, sig))
            if sig == signal.SIGKILL:
                self.ended.add(pid)

        self.assertEqual(self.adapter(self.verified(), end_at_kill).delete(self.device()), Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM, signal.SIGKILL])
        self.assertGreaterEqual(self.ticker.time, 1.0)  # the third of its 3 seconds was waited for the term
        self.assertLess(self.ticker.time, 1.5)

    def test_a_process_gone_when_the_term_is_sent_is_deleted_and_needs_no_wait(self) -> None:
        def gone(pid: int, sig: int) -> None:
            raise ProcessLookupError(3, "No such process")

        self.assertEqual(self.adapter(self.verified(), gone).delete(self.device()), Deleted())

    def test_a_process_that_ended_and_is_not_collected_yet_is_stopped_though_kill_finds_it(self) -> None:
        # `exists` is true throughout, as `kill` with signal 0 is for a zombie; `ps` prints it as <defunct>.
        ps = self.ps_sequence(f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n", "Tue Dec  2 20:31:07 2026 <defunct>\n")
        got = self.adapter(ps, exists=lambda pid: True).delete(self.device())
        self.assertEqual(got, Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])
        self.assertLess(self.ticker.time, 0.5)  # no wait for the term's time

    def test_a_process_that_took_the_id_after_the_emulator_ended_is_no_emulator_and_the_stop_is_done(self) -> None:
        ps = self.ps_sequence(f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n", "Wed Dec  3 09:00:00 2026 /bin/sleep 60\n")
        got = self.adapter(ps, exists=lambda pid: True).delete(self.device())
        self.assertEqual(got, Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_a_process_that_is_no_more_in_the_table_though_kill_still_finds_it_is_stopped(self) -> None:
        ps = self.ps_sequence(f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n", "")
        got = self.adapter(ps, exists=lambda pid: True).delete(self.device())
        self.assertEqual(got, Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_a_read_that_fails_while_the_process_is_waited_for_is_no_sign_that_it_ended_and_no_kill_is_sent(self) -> None:
        ps = self.ps_sequence(f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n", None)
        got = self.adapter(ps, exists=lambda pid: True).delete(self.device())
        self.assertEqual(
            got,
            Failure(
                "process 4242 could not be read again before a kill, so none was sent: "
                "exit status 2: ps: Operation not permitted"
            ),
        )
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])
        self.assertGreaterEqual(self.ticker.time, 1.0)  # the third of its 3 seconds was waited for the term all the same

    def test_a_read_that_times_out_before_a_kill_sends_no_kill_and_is_a_timeout(self) -> None:
        got = self.after_the_wait_the_read_gives(HANGS)
        self.assertEqual(
            got,
            Failure("process 4242 could not be read again before a kill, so none was sent: timed out after 2s", timed_out=True),
        )
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_a_kill_is_sent_after_a_read_just_before_it_that_shows_the_emulator_that_was_listed(self) -> None:
        got = self.after_the_wait_the_read_gives(f"Tue Dec  2 20:31:07 2026 {QEMU} -avd {NAME}\n")
        self.assertEqual(got, Failure("process 4242 is still running after a kill", timed_out=True))
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM, signal.SIGKILL])
        self.assertEqual(self.reads_at_a_signal, [1, 4])  # the read before the term, and a fourth after the wait's two

    def test_no_kill_is_sent_when_the_read_just_before_it_fails(self) -> None:
        got = self.after_the_wait_the_read_gives(None)
        self.assertIsInstance(got, Failure)
        assert isinstance(got, Failure)
        self.assertFalse(got.timed_out)
        self.assertIn("so none was sent: exit status 2: ps: Operation not permitted", got.reason)
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_no_kill_is_sent_to_a_process_the_read_just_before_it_finds_gone(self) -> None:
        self.assertEqual(self.after_the_wait_the_read_gives(""), Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_no_kill_is_sent_to_a_process_the_read_just_before_it_finds_ended_and_not_collected(self) -> None:
        self.assertEqual(self.after_the_wait_the_read_gives("Tue Dec  2 20:31:07 2026 <defunct>\n"), Deleted())
        self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_no_kill_is_sent_to_a_process_the_read_just_before_it_shows_to_have_taken_the_id_since(self) -> None:
        for what, last in (
            ("another start time", f"Wed Dec  3 09:00:00 2026 {QEMU} -avd {NAME}\n"),
            ("another command", "Tue Dec  2 20:31:07 2026 /bin/sleep 60\n"),
            ("another name", f"Tue Dec  2 20:31:07 2026 {QEMU} -avd Pixel_8\n"),
        ):
            with self.subTest(what=what):
                self.assertEqual(self.after_the_wait_the_read_gives(last), Deleted())
                self.assertEqual([sig for _, sig in self.sent], [signal.SIGTERM])

    def test_a_process_that_was_not_collected_when_it_was_read_first_is_deleted_and_never_signalled(self) -> None:
        got = self.adapter(self.ps(out="Tue Dec  2 20:31:07 2026 <defunct>\n")).delete(self.device())
        self.assertEqual(got, Deleted())
        self.assertEqual(self.sent, [])

    def test_a_device_without_the_prefix_is_refused_and_nothing_is_read_or_signalled(self) -> None:
        for name in ("Pixel_8", TICKET, "claude-sim", f"my-{NAME}", ""):
            with self.subTest(name=name):
                got = self.adapter(self.verified()).delete(self.device(name=name))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.calls))

    def test_a_device_with_no_process_to_act_on_is_refused_and_nothing_is_read_or_signalled(self) -> None:
        for handle in ((), ("4242",), ("not a number", STARTED), ("-1", STARTED), ("0", STARTED), ("4242", "")):
            with self.subTest(handle=handle):
                got = self.adapter(self.verified()).delete(Device(protocol.TOOL_EMULATOR, NAME, handle))
                self.assertIsInstance(got, Failure)
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.calls))

    def test_a_device_of_another_tool_is_refused_and_nothing_is_read_or_signalled(self) -> None:
        got = self.adapter(self.verified()).delete(Device(protocol.TOOL_SIMCTL, NAME, ("4242", STARTED)))
        self.assertIsInstance(got, Failure)
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.calls))

    def test_an_emulator_is_never_shut_down_whatever_it_is_called_and_nothing_is_read_or_signalled(self) -> None:
        """An emulator is deleted by stopping its process and is never shut down: the broker has no shutdown of one."""
        for name in (NAME, "Pixel_8", ""):
            with self.subTest(name=name):
                got = self.adapter(self.verified()).shutdown(self.device(name=name))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.calls))

    def test_an_emulator_has_no_command_to_boot_it_whatever_it_is_called_and_nothing_is_read_or_signalled(self) -> None:
        """An emulator is made by a run's command and never attached, so the broker boots none."""
        for name in (NAME, "Pixel_8", ""):
            with self.subTest(name=name):
                got = self.adapter(self.verified()).boot_command(self.device(name=name))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)
        self.assertEqual(self.sent, [])
        self.assertFalse(os.path.exists(self.calls))


class WhatIsReadTest(unittest.TestCase):
    def test_the_adapter_reads_the_process_table_as_ps_prints_it_by_its_name_on_the_path(self) -> None:
        self.assertEqual(emulators.PS, ("ps",))
        self.assertEqual(Emulators().ps, ("ps",))


if __name__ == "__main__":
    unittest.main()
