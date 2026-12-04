"""Tests for the simulator adapter: what it lists, what it deletes, what it shuts down, the command it gives to
boot one and what it refuses.

Each test hands the adapter a stand-in command in the place of `xcrun simctl`, never the tool, so no
result depends on what is installed on this Mac and no simulator is touched. The stand-in writes
down the arguments it was called with, which the tests read to show what the adapter asked of the
tool.
"""

from __future__ import annotations

import json
import os
import sys
import time
import unittest
from typing import Any, Dict, List

from broker import devices, protocol, simctl
from broker.devicetools import Deleted, Failure, Listing, ShutDown
from broker.policy import Device
from broker.simctl import Simctl
from broker.tests.support import scratch_dir

TICKET = "0123456789ab"
NAME = devices.device_name(TICKET)
UDID = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-18-0"


def entry(name: str, udid: str, **more: Any) -> Dict[str, Any]:
    """A device as `simctl list devices --json` gives it."""
    return {
        "dataPath": f"/data/{udid}",
        "logPath": f"/logs/{udid}",
        "udid": udid,
        "isAvailable": True,
        "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        "state": "Shutdown",
        "name": name,
        **more,
    }


def listing_text(**runtimes: Any) -> str:
    """The JSON a listing is, with the runtime `ios` spelled out as the one it stands for."""
    return json.dumps({"devices": {RUNTIME if key == "ios" else key: value for key, value in runtimes.items()}})


class StandIn(unittest.TestCase):
    """A stand-in for `xcrun simctl`, made in a scratch directory, whose calls are written down."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.calls = os.path.join(self.dir, "calls")
        self.pid = os.path.join(self.dir, "pid")

    def tool(self, out: str = "", err: str = "", status: int = 0, sleep: float = 0) -> List[str]:
        """The command of a stand-in that prints `out` and `err`, exits with `status` after `sleep` seconds."""
        source = (
            "import json, os, sys, time\n"
            f"with open({self.calls!r}, 'a') as handle:\n"
            "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            f"with open({self.pid!r}, 'w') as handle:\n"
            "    handle.write(str(os.getpid()))\n"
            f"time.sleep({sleep})\n"
            f"sys.stdout.write({out!r})\n"
            f"sys.stderr.write({err!r})\n"
            f"sys.exit({status})\n"
        )
        script = os.path.join(self.dir, "xcrun")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(source)
        return [sys.executable, script]

    def called(self) -> List[List[str]]:
        if not os.path.exists(self.calls):
            return []
        with open(self.calls, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle.read().splitlines()]

    def stand_in_is_gone(self, within: float = 5.0) -> bool:
        """Whether the stand-in's process is gone, which a killed but unreaped one is not."""
        with open(self.pid, encoding="utf-8") as handle:
            pid = int(handle.read())
        deadline = time.monotonic() + within
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            time.sleep(0.05)
        return False


class ListTest(StandIn):
    def test_the_adapter_asks_for_the_json_listing_of_every_device(self) -> None:
        Simctl(command=self.tool(out=listing_text())).list()
        self.assertEqual(self.called(), [["list", "devices", "--json"]])

    def test_each_device_of_each_runtime_is_listed_with_its_name_and_its_identifier(self) -> None:
        out = listing_text(
            ios=[entry("iPhone 16", "UDID-1"), entry(NAME, "UDID-2")],
            other=[entry("Apple Watch", "UDID-3")],
        )
        got = Simctl(command=self.tool(out=out)).list()
        self.assertEqual(
            got,
            Listing(
                (
                    Device(protocol.TOOL_SIMCTL, "iPhone 16", ("UDID-1",), "Shutdown"),
                    Device(protocol.TOOL_SIMCTL, NAME, ("UDID-2",), "Shutdown"),
                    Device(protocol.TOOL_SIMCTL, "Apple Watch", ("UDID-3",), "Shutdown"),
                )
            ),
        )

    def test_a_device_that_is_not_available_is_listed_too(self) -> None:
        out = listing_text(ios=[entry(NAME, "UDID-1", isAvailable=False, availabilityError="runtime profile not found")])
        got = Simctl(command=self.tool(out=out)).list()
        self.assertEqual(got, Listing((Device(protocol.TOOL_SIMCTL, NAME, ("UDID-1",), "Shutdown"),)))

    def test_each_device_is_listed_in_the_state_the_tool_gives_it(self) -> None:
        states = ("Booted", "Shutdown", "Booting", "Shutting Down", "Creating")
        out = listing_text(ios=[entry(f"d{number}", f"U{number}", state=state) for number, state in enumerate(states)])
        got = Simctl(command=self.tool(out=out)).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.state for device in got.devices], list(states))

    def test_a_device_with_no_state_or_a_state_that_is_no_string_is_listed_in_none_and_never_as_booted(self) -> None:
        missing = entry("no-state", "U1")
        del missing["state"]
        out = listing_text(ios=[missing, entry("number", "U2", state=1), entry("none", "U3", state=None)])
        got = Simctl(command=self.tool(out=out)).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.state for device in got.devices], ["", "", ""])

    def test_a_simulator_is_known_by_its_udid_and_the_name_is_no_part_of_it(self) -> None:
        got = Simctl(command=self.tool(out=listing_text(ios=[entry("x", UDID)]))).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.udid for device in got.devices], [UDID])

    def test_each_device_is_listed_with_the_time_the_tool_says_it_was_last_booted(self) -> None:
        out = listing_text(
            ios=[
                entry("old", "U1", lastBootedAt="2026-12-03T18:50:02Z"),
                entry("new", "U2", lastUsedAt="2026-12-03T18:50:25Z"),
            ]
        )
        got = Simctl(command=self.tool(out=out)).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.booted_at for device in got.devices], ["2026-12-03T18:50:02Z", "2026-12-03T18:50:25Z"])

    def test_the_time_of_lastbootedat_is_the_one_read_when_a_device_has_both_fields(self) -> None:
        out = listing_text(ios=[entry("both", "U1", lastBootedAt="2026-12-03T18:50:02Z", lastUsedAt="2026-12-03T19:00:00Z")])
        got = Simctl(command=self.tool(out=out)).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.booted_at for device in got.devices], ["2026-12-03T18:50:02Z"])

    def test_the_fields_read_for_the_time_are_the_ones_the_protocol_names_in_the_order_it_names_them(self) -> None:
        self.assertEqual(protocol.LISTING_BOOT_TIME_KEYS, ("lastBootedAt", "lastUsedAt"))

    def test_a_device_the_tool_gives_no_time_for_has_none_and_so_has_one_whose_time_is_no_string(self) -> None:
        out = listing_text(
            ios=[
                entry("never-booted", "U1"),
                entry("number", "U2", lastUsedAt=1796323802),
                entry("none", "U3", lastBootedAt=None, lastUsedAt=None),
                entry("empty", "U4", lastUsedAt=""),
            ]
        )
        got = Simctl(command=self.tool(out=out)).list()
        assert isinstance(got, Listing)
        self.assertEqual([device.booted_at for device in got.devices], ["", "", "", ""])

    def test_the_time_is_kept_as_the_tool_wrote_it_and_is_not_read_as_a_time(self) -> None:
        for text in ("2026-12-03T18:50:02Z", "2026-12-03T10:50:02-08:00", "not a time at all"):
            with self.subTest(text=text):
                got = Simctl(command=self.tool(out=listing_text(ios=[entry("x", "U1", lastUsedAt=text)]))).list()
                assert isinstance(got, Listing)
                self.assertEqual([device.booted_at for device in got.devices], [text])

    def test_no_devices_at_all_is_a_listing_with_none(self) -> None:
        self.assertEqual(Simctl(command=self.tool(out=listing_text())).list(), Listing(()))
        self.assertEqual(Simctl(command=self.tool(out=listing_text(ios=[]))).list(), Listing(()))

    def test_what_the_tool_says_on_stderr_beside_a_good_listing_is_no_failure(self) -> None:
        out = listing_text(ios=[entry(NAME, "U")])
        self.assertIsInstance(Simctl(command=self.tool(out=out, err="warning: something")).list(), Listing)

    def test_a_tool_that_exits_with_a_failure_is_a_failure_with_what_it_said_and_never_an_empty_listing(self) -> None:
        err = "xcrun: error: unable to find utility\nmore"
        got = Simctl(command=self.tool(out=listing_text(), err=err, status=72)).list()
        self.assertEqual(got, Failure("exit status 72: xcrun: error: unable to find utility"))

    def test_a_tool_that_exits_with_a_failure_and_says_nothing_is_a_failure_with_its_status(self) -> None:
        self.assertEqual(Simctl(command=self.tool(status=1)).list(), Failure("exit status 1"))

    def test_a_tool_that_a_signal_killed_is_a_failure_that_names_the_signal(self) -> None:
        command = ["/bin/sh", "-c", "kill -9 $$"]
        self.assertEqual(Simctl(command=command).list(), Failure("killed by signal 9"))

    def test_output_that_is_not_json_is_a_failure(self) -> None:
        for out in ("", "not json", "{", "[]", "null", '"devices"'):
            with self.subTest(out=out):
                got = Simctl(command=self.tool(out=out)).list()
                self.assertIsInstance(got, Failure)

    def test_json_in_another_form_is_a_failure_and_not_an_empty_listing(self) -> None:
        for out in (
            "{}",
            '{"devices": []}',
            '{"devices": "none"}',
            '{"devices": {"r": "none"}}',
            '{"devices": {"r": [1]}}',
            '{"devices": {"r": [{"name": "x"}]}}',
            '{"devices": {"r": [{"udid": "x"}]}}',
            '{"devices": {"r": [{"name": 3, "udid": "x"}]}}',
            '{"devices": {"r": [{"name": "x", "udid": 3}]}}',
        ):
            with self.subTest(out=out):
                self.assertIsInstance(Simctl(command=self.tool(out=out)).list(), Failure)

    def test_one_device_that_cannot_be_read_makes_the_whole_listing_a_failure(self) -> None:
        out = json.dumps({"devices": {RUNTIME: [entry(NAME, "UDID-1"), {"name": "no identifier"}]}})
        self.assertIsInstance(Simctl(command=self.tool(out=out)).list(), Failure)

    def test_a_tool_that_is_not_there_is_a_failure_that_says_so(self) -> None:
        got = Simctl(command=["/nonexistent/xcrun"]).list()
        self.assertEqual(got, Failure("cannot run /nonexistent/xcrun: No such file or directory"))

    def test_a_listing_that_outlasts_its_timeout_is_a_timeout_and_the_tool_is_killed_and_reaped(self) -> None:
        started = time.monotonic()
        got = Simctl(command=self.tool(out=listing_text(), sleep=30), list_seconds=1).list()
        self.assertEqual(got, Failure("timed out after 1s", timed_out=True))
        self.assertLess(time.monotonic() - started, 10)
        self.assertTrue(self.stand_in_is_gone(), "the tool is still there, or a zombie")

    def test_the_listing_times_out_at_10_seconds_and_a_deletion_and_a_shutdown_at_60(self) -> None:
        adapter = Simctl()
        self.assertEqual((adapter.list_seconds, adapter.delete_seconds, adapter.shutdown_seconds), (10, 60, 60))
        self.assertEqual(
            (protocol.LISTING_TIMEOUT_SECONDS, protocol.DELETION_TIMEOUT_SECONDS, protocol.SHUTDOWN_TIMEOUT_SECONDS),
            (10, 60, 60),
        )

    def test_the_real_tool_is_run_as_xcrun_simctl(self) -> None:
        self.assertEqual(simctl.COMMAND, ("xcrun", "simctl"))
        self.assertEqual(Simctl().command, ("xcrun", "simctl"))


class DeleteTest(StandIn):
    def device(self, name: str = NAME, udid: str = "UDID-1") -> Device:
        return Device(protocol.TOOL_SIMCTL, name, (udid,))

    def test_a_device_is_deleted_by_its_identifier(self) -> None:
        got = Simctl(command=self.tool()).delete(self.device(udid="UDID-9"))
        self.assertEqual(got, Deleted())
        self.assertEqual(self.called(), [["delete", "UDID-9"]])

    def test_a_deletion_that_fails_is_a_failure_with_what_the_tool_said(self) -> None:
        got = Simctl(command=self.tool(err="Unable to delete device\n", status=1)).delete(self.device())
        self.assertEqual(got, Failure("exit status 1: Unable to delete device"))

    def test_a_deletion_that_outlasts_its_timeout_is_a_timeout_and_the_tool_is_killed_and_reaped(self) -> None:
        started = time.monotonic()
        got = Simctl(command=self.tool(sleep=30), delete_seconds=1).delete(self.device())
        self.assertEqual(got, Failure("timed out after 1s", timed_out=True))
        self.assertLess(time.monotonic() - started, 10)
        self.assertTrue(self.stand_in_is_gone(), "the tool is still there, or a zombie")

    def test_a_tool_that_is_not_there_is_a_failure_that_says_so(self) -> None:
        got = Simctl(command=["/nonexistent/xcrun"]).delete(self.device())
        self.assertEqual(got, Failure("cannot run /nonexistent/xcrun: No such file or directory"))

    def test_a_device_without_the_prefix_is_refused_and_the_tool_is_never_called(self) -> None:
        for name in ("iPhone 16", TICKET, "claude-sim", f"my-{NAME}", NAME.upper(), ""):
            with self.subTest(name=name):
                got = Simctl(command=self.tool()).delete(self.device(name))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)
        self.assertEqual(self.called(), [])

    def test_a_device_with_no_identifier_to_act_by_is_refused_and_the_tool_is_never_called(self) -> None:
        got = Simctl(command=self.tool()).delete(Device(protocol.TOOL_SIMCTL, NAME, ()))
        self.assertIsInstance(got, Failure)
        self.assertEqual(self.called(), [])

    def test_a_device_of_another_tool_is_refused_and_the_tool_is_never_called(self) -> None:
        got = Simctl(command=self.tool()).delete(Device(protocol.TOOL_EMULATOR, NAME, ("1", "t")))
        self.assertIsInstance(got, Failure)
        self.assertEqual(self.called(), [])


class ShutdownTest(StandIn):
    def device(self, udid: str = UDID, name: str = "my-device", state: str = "Booted") -> Device:
        return Device(protocol.TOOL_SIMCTL, name, (udid,), state)

    def test_a_device_is_shut_down_by_its_identifier_and_only_that_is_asked_of_the_tool(self) -> None:
        got = Simctl(command=self.tool()).shutdown(self.device())
        self.assertEqual(got, ShutDown())
        self.assertEqual(self.called(), [["shutdown", UDID]])

    def test_a_device_is_shut_down_by_the_identifier_whatever_its_name_is(self) -> None:
        for name in ("all", "booted", "iPhone 16", NAME, ""):
            with self.subTest(name=name):
                Simctl(command=self.tool()).shutdown(self.device(name=name))
        self.assertEqual(self.called(), [["shutdown", UDID]] * 5)

    def test_a_shutdown_that_fails_is_a_failure_with_what_the_tool_said(self) -> None:
        err = "Unable to shutdown device in current state: Shutdown\n"
        got = Simctl(command=self.tool(err=err, status=164)).shutdown(self.device())
        self.assertEqual(got, Failure("exit status 164: Unable to shutdown device in current state: Shutdown"))

    def test_a_shutdown_that_outlasts_its_timeout_is_a_timeout_and_the_tool_is_killed_and_reaped(self) -> None:
        started = time.monotonic()
        got = Simctl(command=self.tool(sleep=30), shutdown_seconds=1).shutdown(self.device())
        self.assertEqual(got, Failure("timed out after 1s", timed_out=True))
        self.assertLess(time.monotonic() - started, 10)
        self.assertTrue(self.stand_in_is_gone(), "the tool is still there, or a zombie")

    def test_a_tool_that_is_not_there_is_a_failure_that_says_so(self) -> None:
        got = Simctl(command=["/nonexistent/xcrun"]).shutdown(self.device())
        self.assertEqual(got, Failure("cannot run /nonexistent/xcrun: No such file or directory"))

    def test_a_target_that_is_no_identifier_is_refused_and_the_tool_is_never_called(self) -> None:
        """`simctl shutdown` takes `all` and `booted` where it takes an identifier, and either one would shut down
        the devices of everyone: nothing but a simulator's own identifier is passed."""
        for target in ("all", "booted", "ALL", "-h", "--help", "", " ", UDID + " ", " " + UDID, UDID[:-1], UDID + "0", "UDID-1"):
            with self.subTest(target=target):
                got = Simctl(command=self.tool()).shutdown(self.device(udid=target))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)
        self.assertEqual(self.called(), [])

    def test_a_device_with_no_identifier_or_with_two_is_refused_and_the_tool_is_never_called(self) -> None:
        for handle in ((), (UDID, UDID)):
            with self.subTest(handle=handle):
                got = Simctl(command=self.tool()).shutdown(Device(protocol.TOOL_SIMCTL, "x", handle, "Booted"))
                self.assertIsInstance(got, Failure)
        self.assertEqual(self.called(), [])

    def test_a_device_of_another_tool_is_refused_and_the_tool_is_never_called(self) -> None:
        got = Simctl(command=self.tool()).shutdown(Device(protocol.TOOL_EMULATOR, "x", (UDID, "t"), "Booted"))
        self.assertIsInstance(got, Failure)
        self.assertEqual(self.called(), [])

    def test_the_identifier_may_be_in_either_case(self) -> None:
        Simctl(command=self.tool()).shutdown(self.device(udid=UDID.lower()))
        self.assertEqual(self.called(), [["shutdown", UDID.lower()]])


class BootCommandTest(StandIn):
    """The command that boots a simulator is the caller's to run: the adapter gives it and never runs it."""

    def device(self, udid: str = UDID, name: str = "my-device", state: str = "Shutdown") -> Device:
        return Device(protocol.TOOL_SIMCTL, name, (udid,), state)

    def test_the_command_is_the_tools_own_and_a_bootstatus_of_the_identifier_that_boots_a_device_that_is_not(
        self,
    ) -> None:
        tool = self.tool()
        self.assertEqual(Simctl(command=tool).boot_command(self.device()), (*tool, "bootstatus", UDID, "-b"))

    def test_the_default_command_is_xcrun_simctl_bootstatus_with_the_boot_flag(self) -> None:
        self.assertEqual(
            Simctl().boot_command(self.device()), ("xcrun", "simctl", "bootstatus", UDID, "-b")
        )

    def test_giving_the_command_calls_nothing(self) -> None:
        Simctl(command=self.tool()).boot_command(self.device())
        self.assertEqual(self.called(), [])

    def test_the_command_names_the_identifier_whatever_the_name_is_and_whatever_the_state(self) -> None:
        for name in ("all", "booted", "iPhone 16", NAME, ""):
            for state in ("Shutdown", "Booted", "Booting", ""):
                with self.subTest(name=name, state=state):
                    got = Simctl(command=["xcrun", "simctl"]).boot_command(self.device(name=name, state=state))
                    self.assertEqual(got, ("xcrun", "simctl", "bootstatus", UDID, "-b"))

    def test_a_target_that_is_no_identifier_is_refused_and_no_command_is_given(self) -> None:
        """`all` and `booted` are targets of the tool too, and a command with either would act on everyone's."""
        for target in ("all", "booted", "ALL", "-h", "--help", "", " ", UDID + " ", " " + UDID, UDID[:-1], "UDID-1"):
            with self.subTest(target=target):
                got = Simctl(command=self.tool()).boot_command(self.device(udid=target))
                self.assertIsInstance(got, Failure)
                assert isinstance(got, Failure)
                self.assertIn("refused", got.reason)

    def test_a_device_with_no_identifier_or_with_two_is_refused(self) -> None:
        for handle in ((), (UDID, UDID)):
            with self.subTest(handle=handle):
                got = Simctl().boot_command(Device(protocol.TOOL_SIMCTL, "x", handle, "Shutdown"))
                self.assertIsInstance(got, Failure)

    def test_a_device_of_another_tool_is_refused(self) -> None:
        got = Simctl().boot_command(Device(protocol.TOOL_EMULATOR, "x", (UDID, "t"), "Shutdown"))
        self.assertEqual(got, Failure("refused: 'x' is not a simulator"))

    def test_the_identifier_may_be_in_either_case(self) -> None:
        got = Simctl().boot_command(self.device(udid=UDID.lower()))
        self.assertEqual(got, ("xcrun", "simctl", "bootstatus", UDID.lower(), "-b"))

    def test_a_refusal_for_a_boot_says_boot_and_one_for_a_shutdown_says_shut_down(self) -> None:
        bad = self.device(udid="all")
        boot = Simctl().boot_command(bad)
        shut = Simctl().shutdown(bad)
        assert isinstance(boot, Failure) and isinstance(shut, Failure)
        self.assertEqual(
            (boot.reason, shut.reason),
            (
                "refused: 'my-device' has no identifier to be booted by",
                "refused: 'my-device' has no identifier to be shut down by",
            ),
        )


class WhatIsAskedTest(StandIn):
    def test_the_calls_the_adapter_makes_name_a_listing_a_deletion_and_a_shutdown_and_nothing_else(self) -> None:
        adapter = Simctl(command=self.tool(out=listing_text(ios=[entry(NAME, "U")])))
        adapter.list()
        adapter.delete(Device(protocol.TOOL_SIMCTL, NAME, ("U",)))
        adapter.shutdown(Device(protocol.TOOL_SIMCTL, "x", (UDID,), "Booted"))
        self.assertEqual(self.called(), [["list", "devices", "--json"], ["delete", "U"], ["shutdown", UDID]])

    def test_a_listing_and_a_deletion_never_shut_a_device_down(self) -> None:
        adapter = Simctl(command=self.tool(out=listing_text(ios=[entry(NAME, "U", state="Booted")])))
        adapter.list()
        adapter.delete(Device(protocol.TOOL_SIMCTL, NAME, ("U",), "Booted"))
        self.assertNotIn("shutdown", {word for call in self.called() for word in call})


if __name__ == "__main__":
    unittest.main()
