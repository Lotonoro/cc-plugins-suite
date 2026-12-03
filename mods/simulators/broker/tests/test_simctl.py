"""Tests for the simulator adapter: what it lists, what it deletes and what it refuses.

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
from broker.devicetools import Deleted, Failure, Listing
from broker.policy import Device
from broker.simctl import Simctl
from broker.tests.support import scratch_dir

TICKET = "0123456789ab"
NAME = devices.device_name(TICKET)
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
                    Device(protocol.TOOL_SIMCTL, "iPhone 16", ("UDID-1",)),
                    Device(protocol.TOOL_SIMCTL, NAME, ("UDID-2",)),
                    Device(protocol.TOOL_SIMCTL, "Apple Watch", ("UDID-3",)),
                )
            ),
        )

    def test_a_device_that_is_not_available_is_listed_too(self) -> None:
        out = listing_text(ios=[entry(NAME, "UDID-1", isAvailable=False, availabilityError="runtime profile not found")])
        got = Simctl(command=self.tool(out=out)).list()
        self.assertEqual(got, Listing((Device(protocol.TOOL_SIMCTL, NAME, ("UDID-1",)),)))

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

    def test_the_listing_times_out_at_10_seconds_and_a_deletion_at_60(self) -> None:
        adapter = Simctl()
        self.assertEqual((adapter.list_seconds, adapter.delete_seconds), (10, 60))
        self.assertEqual((protocol.LISTING_TIMEOUT_SECONDS, protocol.DELETION_TIMEOUT_SECONDS), (10, 60))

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


class WhatIsAskedTest(StandIn):
    def test_no_call_the_adapter_makes_names_a_shutdown_or_anything_but_list_and_delete(self) -> None:
        adapter = Simctl(command=self.tool(out=listing_text(ios=[entry(NAME, "U")])))
        adapter.list()
        adapter.delete(Device(protocol.TOOL_SIMCTL, NAME, ("U",)))
        words = {word for call in self.called() for word in call}
        self.assertEqual(words, {"list", "devices", "--json", "delete", "U"})


if __name__ == "__main__":
    unittest.main()
