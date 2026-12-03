"""Tests for the dispatcher: the one entry point, and the one reader of the client's environment.

The dispatcher is handed the environment as a mapping, so a test sets it without touching the
process's, which every test here empties to show that nothing else is read. A `run` runs the real
wrapper and so is run on macOS only; the rest runs anywhere.
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import types
import unittest
from typing import Any, Dict, List, Optional
from unittest import mock

from broker import devices, protocol
from broker.devicetools import Failure
from broker.dispatcher import USAGE, DeviceKit, main
from broker.emulators import Emulators
from broker.history import HistoryStore
from broker.leases import Lease
from broker.policy import Device
from broker.project import project_of
from broker.scratch import Scratch
from broker.simctl import Simctl
from broker.stateroot import open_root
from broker.starter import DetachedSweep
from broker.tests.fake_devices import FakeTool, SpyStarter, every_deletion_is_logged
from broker.tests.process_case import ONLY_ON_MACOS, ROOT
from broker.tests.programs import EXIT_WITH, LEAVE_A_MARK, WRITE_THE_ENVIRONMENT
from broker.tests.support import (
    FakeClock,
    FakeMachine,
    be_there,
    hold_in_another_process,
    in_other_letters,
    inside,
    scratch_dir,
    starts_like,
    sweeps_started_in,
    tree,
    wait_for_the_sweeps_of,
)
from broker.tickets import Applicant

ON_MACOS = unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)


class DispatcherCase(unittest.TestCase):
    def setUp(self) -> None:
        patch = mock.patch.dict(os.environ, {}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.dir = scratch_dir(self)
        self.root = os.path.join(self.dir, "root")
        self.family = os.path.join(self.root, "family", "lock")
        self.env: Dict[str, str] = {protocol.STATE_ROOT_SETTING: self.root}
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.out = io.StringIO()
        self.err = io.StringIO()
        # The directories of the runs are made where a sweep may remove them: under /tmp as /tmp
        # spells it, whereas `scratch_dir` gives the real path, which is not spelled that way.
        self.scratch_parent = os.path.join("/tmp", os.path.basename(self.dir), "scratch")
        self.sims = FakeTool(protocol.TOOL_SIMCTL)
        self.emulators = FakeTool(protocol.TOOL_EMULATOR)
        state_dirs = [os.path.join(self.root, protocol.STATE_DIRECTORY)]
        self.addCleanup(every_deletion_is_logged, self, (self.emulators, self.sims), state_dirs)  # before the directory goes
        self.starter = SpyStarter(self.out, self.err)
        self.kit = DeviceKit(
            scratch=Scratch(self.scratch_parent),
            tools=(self.emulators, self.sims),
            starter=self.starter,
        )

    def main(self, *argv: str, env: Optional[Dict[str, str]] = None) -> int:
        return main(
            list(argv),
            environ=self.env if env is None else env,
            out=self.out,
            err=self.err,
            machine=self.machine,
            clock=self.clock,
            kit=self.kit,
        )

    def python(self, source: str, *args: str) -> List[str]:
        script = os.path.join(self.dir, f"program-{len(os.listdir(self.dir))}.py")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(source)
        return [sys.executable, script, *args]

    def err_lines(self) -> List[str]:
        return self.err.getvalue().splitlines()

    def tickets(self) -> List[Dict[str, Any]]:
        directory = os.path.join(self.root, "state", "tickets")
        found = []
        for name in sorted(os.listdir(directory)):
            with open(os.path.join(directory, name), encoding="utf-8") as handle:
                found.append(json.load(handle))
        return found


class RoutingTest(DispatcherCase):
    def test_the_status_verb_reads_the_root_the_setting_names(self) -> None:
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(self.out.getvalue().splitlines()[0], f"state root: {self.root}")
        self.assertEqual(self.err.getvalue(), "")

    def test_with_no_setting_the_root_is_claude_simulators_in_application_support(self) -> None:
        home = os.path.join(self.dir, "home")
        os.makedirs(home)
        self.assertEqual(self.main("status", env={"HOME": home}), 0)
        expected = os.path.join(home, "Library", "Application Support", "claude-simulators")
        self.assertEqual(self.out.getvalue().splitlines()[0], f"state root: {expected}")

    def test_a_relative_setting_is_made_absolute_from_the_working_directory(self) -> None:
        before = os.getcwd()
        os.chdir(self.dir)
        self.addCleanup(os.chdir, before)
        self.assertEqual(self.main("status", env={protocol.STATE_ROOT_SETTING: "relative-root"}), 0)
        self.assertEqual(
            self.out.getvalue().splitlines()[0], f"state root: {os.path.join(self.dir, 'relative-root')}"
        )

    def test_the_configure_verb_writes_the_configuration_into_the_root(self) -> None:
        self.assertEqual(self.main("configure", "--slots", "2", "--settle-seconds", "30"), 0)
        with open(os.path.join(self.root, "config.json"), encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn('"slots": 2', text)
        self.assertIn('"settle_seconds": 30', text)
        self.assertIn(f"wrote {os.path.join(self.root, 'config.json')}", self.out.getvalue())

    def test_the_configure_verb_takes_every_setting_as_an_option(self) -> None:
        shared = os.path.join(self.dir, "shared")
        os.makedirs(shared)
        argv = [
            "configure", "--family", os.path.join(shared, "lock"), "--shared", "--max-runs", "3",
            "--slots", "2", "--settle-seconds", "45", "--min-idle-percent", "60", "--lease-cap-seconds", "600",
        ]  # fmt: skip
        self.assertEqual(self.main(*argv), 0)
        output = self.out.getvalue()
        for line in (
            "shared with sim-lock.sh: yes",
            "slots: 2",
            "settle seconds: 45",
            "minimum idle percent: 60",
            "lease cap seconds: 600",
        ):
            self.assertIn(line, output)

    def test_the_configure_verb_works_on_a_root_whose_configuration_the_loader_refuses(self) -> None:
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertEqual(self.main("configure"), 0)
        self.assertEqual(self.main("status"), 0)

    def test_a_family_in_a_directory_with_the_default_locks_name_elsewhere_is_configured_and_read_again_whether_the_lock_is_there_or_not(
        self,
    ) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")  # stands for the script's default lock
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            for there in (False, True):
                be_there(default, there)
                for family in inside(os.path.join(self.dir, "elsewhere", "pango-sim-test.flock")):
                    with self.subTest(lock_is_there=there, family=family):
                        self.assertEqual(self.main("configure", "--family", family), 0)  # which makes the directory
                        self.assertEqual(self.main("status"), 0)
                        self.assertEqual(self.main("configure", "--family", family), 0)
        self.assertEqual(self.err.getvalue(), "")

    @ON_MACOS
    def test_the_run_verb_exits_with_the_commands_status_and_prints_nothing_of_its_own(self) -> None:
        self.assertEqual(self.main("run", "--", *self.python(EXIT_WITH, "7")), 7)
        self.assertEqual((self.out.getvalue(), self.err.getvalue()), ("", ""))

    @ON_MACOS
    def test_the_run_verb_takes_a_command_with_flags_of_its_own_with_or_without_the_dashes(self) -> None:
        self.assertEqual(self.main("run", "/bin/sh", "-c", "exit 3"), 3)
        self.assertEqual(self.main("run", "--", "/bin/sh", "-c", "exit 4"), 4)

    @ON_MACOS
    def test_the_run_verb_names_the_client_the_directory_and_the_command_in_the_slots_record(self) -> None:
        record = os.path.join(self.dir, "owner-record")
        source = (
            "import shutil, sys\n"
            f"shutil.copy({self.family + '.owner'!r}, sys.argv[1])\n"
        )
        command = self.python(source, record)
        self.assertEqual(self.main("run", "--", *command), 0)
        with open(record, encoding="utf-8") as handle:
            owner = handle.read()
        self.assertTrue(owner.startswith(f"pid={os.getpid()} slot=0 cwd={os.getcwd()} started="), owner)
        self.assertTrue(owner.endswith(f"command={' '.join(command)}\n"), owner)

    def test_a_run_that_waits_the_whole_timeout_exits_75_and_runs_nothing(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        for slot in range(3):
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}")
        mark = os.path.join(self.dir, "mark")
        self.assertEqual(self.main("run", "--", *self.python(LEAVE_A_MARK, "ran", mark)), protocol.EXIT_TIMEOUT)
        self.assertFalse(os.path.exists(mark))
        lines = self.err_lines()
        self.assertEqual(lines[0].split(";")[0], f"sim-lock: no configuration at {self.root}/config.json")
        self.assertEqual(
            lines[1],
            "sim-lock: waiting for a simulator run slot: all 3 run slots are held; running now:",
        )
        self.assertRegex(lines[2], r"^sim-lock: ticket [0-9a-f]{12}: place 1, no estimate yet$")
        self.assertEqual(lines[-1], "sim-lock: gave up after 3600s: all 3 run slots are held")
        self.assertEqual(self.out.getvalue(), "")


class EnvironmentTest(DispatcherCase):
    def test_a_family_equal_to_the_roots_is_accepted_and_is_not_called_ignored(self) -> None:
        self.env[protocol.FAMILY_VARIABLE] = self.family
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(self.err.getvalue(), "")

    def test_a_family_other_than_the_roots_reports_both_runs_nothing_and_exits_79(self) -> None:
        other = os.path.join(self.dir, "pango-sim-test.flock")
        self.env[protocol.FAMILY_VARIABLE] = other
        mark = os.path.join(self.dir, "mark")
        code = self.main("run", "--", *self.python(LEAVE_A_MARK, "ran", mark))
        self.assertEqual(code, protocol.EXIT_FAMILY_DISAGREES)
        self.assertFalse(os.path.exists(mark))
        line = self.err_lines()[-1]
        self.assertTrue(line.startswith("sim-lock: "), line)
        self.assertIn(other, line)
        self.assertIn(self.family, line)
        self.assertIn("nothing was run", line)
        self.assertFalse(os.path.exists(os.path.join(self.root, "state")))
        self.assertFalse(os.path.exists(os.path.dirname(self.family)))

    def test_each_other_sim_lock_variable_is_named_as_ignored_once_in_name_order(self) -> None:
        self.env.update({"SIM_LOCK_TIMEOUT": "5", "SIM_LOCK_MAX_RUNS": "9", "SIM_LOCK_POLL": "1"})
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(
            self.err_lines(),
            [
                "sim-lock: ignoring SIM_LOCK_MAX_RUNS, SIM_LOCK_POLL, SIM_LOCK_TIMEOUT: the broker "
                "takes its settings from the state root's configuration, never from the environment"
            ],
        )

    def test_only_variables_with_the_prefix_are_named(self) -> None:
        self.env.update({"SIM_LOCKED": "1", "XSIM_LOCK_POLL": "1", "OTHER": "1"})
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(self.err.getvalue(), "")

    def test_the_ignored_notice_comes_before_a_disagreement_and_both_appear(self) -> None:
        self.env.update({"SIM_LOCK_POLL": "1", protocol.FAMILY_VARIABLE: os.path.join(self.dir, "other")})
        self.assertEqual(self.main("status"), protocol.EXIT_FAMILY_DISAGREES)
        lines = self.err_lines()
        self.assertTrue(lines[0].startswith("sim-lock: ignoring SIM_LOCK_POLL"), lines[0])
        self.assertIn("nothing was run", lines[1])

    def test_the_configure_verb_names_a_family_variable_as_ignored_since_it_takes_the_family_as_an_option(
        self,
    ) -> None:
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other")
        self.assertEqual(self.main("configure"), 0)
        self.assertIn("sim-lock: ignoring SIM_LOCK_FILE", self.err_lines()[0])
        self.assertIn(os.path.join(self.root, "family", "lock"), self.out.getvalue())

    def test_the_dispatcher_reads_the_mapping_it_is_given_and_not_the_process_environment(self) -> None:
        self.assertEqual(dict(os.environ), {})
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(self.main("status", env={protocol.STATE_ROOT_SETTING: self.root + "-2"}), 0)
        roots = [line for line in self.out.getvalue().splitlines() if line.startswith("state root: ")]
        self.assertEqual(roots, [f"state root: {self.root}", f"state root: {self.root}-2"])

    def test_a_variable_set_to_nothing_counts_as_unset(self) -> None:
        home = os.path.join(self.dir, "home")
        os.makedirs(home)
        env = {
            "HOME": home,
            protocol.STATE_ROOT_SETTING: "",
            protocol.FAMILY_VARIABLE: "",
            "SIM_LOCK_POLL": "",
        }
        self.assertEqual(self.main("status", env=env), 0)
        expected = os.path.join(home, "Library", "Application Support", "claude-simulators")
        self.assertEqual(self.out.getvalue().splitlines()[0], f"state root: {expected}")
        self.assertEqual(self.err.getvalue(), "")

    def test_with_no_home_the_accounts_home_directory_holds_the_default_root(self) -> None:
        home = os.path.join(self.dir, "home")
        os.makedirs(home)
        account = types.SimpleNamespace(pw_dir=home)
        with mock.patch("broker.dispatcher.pwd.getpwuid", return_value=account) as lookup:
            self.assertEqual(self.main("status", env={}), 0)
        lookup.assert_called_once_with(os.getuid())
        expected = os.path.join(home, "Library", "Application Support", "claude-simulators")
        self.assertEqual(self.out.getvalue().splitlines()[0], f"state root: {expected}")

    def test_a_home_that_holds_a_dot_dot_gives_the_default_root_without_it_and_a_family_that_is_accepted(self) -> None:
        home = os.path.join(self.dir, "home")
        os.makedirs(home)
        env = {"HOME": os.path.join(home, "..", "home")}
        self.assertEqual(self.main("configure", env=env), 0)  # the family it derives from the root has no `..`
        self.assertEqual(self.main("status", env=env), 0)
        root = os.path.join(home, "Library", "Application Support", "claude-simulators")
        self.assertIn(f"state root: {root}", self.out.getvalue().splitlines())
        with open(os.path.join(root, "config.json"), encoding="utf-8") as handle:
            self.assertEqual(json.load(handle)["family"], os.path.join(root, "family", "lock"))
        self.assertEqual(self.err.getvalue(), "")

    # The directory the slot's owner record shows is the one `sim-lock.sh` records, the shell's
    # `$PWD`, when that names the current directory.

    def chdir(self, path: str) -> None:
        before = os.getcwd()
        os.chdir(path)
        self.addCleanup(os.chdir, before)

    def recorded_directory(self, env: Dict[str, str]) -> str:
        """The `cwd` the owner record shows for a run started with the environment `env`."""
        record = os.path.join(self.dir, "owner-record")
        source = f"import shutil, sys\nshutil.copy({self.family + '.owner'!r}, sys.argv[1])\n"
        self.assertEqual(self.main("run", "--", *self.python(source, record), env=env), 0)
        with open(record, encoding="utf-8") as handle:
            owner = handle.read()
        found = re.search(r" cwd=(.*?) started=\d{4}-\d\d-\d\dT", owner)
        assert found is not None, owner
        return found.group(1)

    @ON_MACOS
    def test_the_record_shows_the_directory_pwd_names_when_it_is_the_current_one_through_a_symlink(
        self,
    ) -> None:
        real, link = os.path.join(self.dir, "real"), os.path.join(self.dir, "link")
        os.makedirs(real)
        os.symlink(real, link)
        self.chdir(link)
        self.assertEqual(os.getcwd(), real)  # all the process itself can say is the resolved path
        self.assertEqual(self.recorded_directory({**self.env, "PWD": link}), link)

    @ON_MACOS
    def test_the_record_shows_the_current_directory_when_pwd_is_no_name_for_it(self) -> None:
        other = os.path.join(self.dir, "other")
        os.makedirs(other)
        self.chdir(self.dir)
        for what, pwd in (
            ("unset", None),
            ("empty", ""),
            ("another directory", other),
            ("a relative path", "."),
            ("a path that is not there", os.path.join(self.dir, "gone")),
        ):
            with self.subTest(what=what):
                env = dict(self.env) if pwd is None else {**self.env, "PWD": pwd}
                self.assertEqual(self.recorded_directory(env), self.dir)


class TicketTest(DispatcherCase):
    """What the run verb makes of the run: its ticket's class, kind, session and project, and its history."""

    def sessions(self) -> List[str]:
        return [ticket["session"] for ticket in self.tickets()]

    def run_once(self, env: Optional[Dict[str, str]] = None) -> None:
        self.assertEqual(self.main("run", "--", *self.python(EXIT_WITH, "0"), env=env), 0)

    @ON_MACOS
    def test_a_run_makes_a_batch_ticket_of_kind_test_that_names_its_directory_and_command_and_its_grant(self) -> None:
        command = self.python(EXIT_WITH, "0")
        self.assertEqual(self.main("run", "--", *command), 0)
        (ticket,) = self.tickets()
        self.assertEqual((ticket["class"], ticket["kind"]), ("batch", "test"))
        self.assertEqual((ticket["cwd"], ticket["command"]), (os.getcwd(), command))
        self.assertEqual((ticket["slot"], ticket["needs_slot"], ticket["device"]), (0, True, None))
        self.assertEqual(ticket["granted"], self.clock.now())

    @ON_MACOS
    def test_with_no_session_in_the_environment_the_session_is_the_parent_process_so_two_runs_are_one(self) -> None:
        self.run_once()
        self.run_once()
        self.assertEqual(self.sessions(), [str(os.getppid())] * 2)

    @ON_MACOS
    def test_a_session_the_environment_names_is_the_session(self) -> None:
        self.env[protocol.SESSION_VARIABLE] = "session-from-claude"
        self.run_once()
        self.assertEqual(self.sessions(), ["session-from-claude"])

    @ON_MACOS
    def test_a_session_set_to_nothing_counts_as_unset(self) -> None:
        self.env[protocol.SESSION_VARIABLE] = ""
        self.run_once()
        self.assertEqual(self.sessions(), [str(os.getppid())])

    @ON_MACOS
    def test_the_session_is_read_from_the_mapping_and_not_from_the_process_environment(self) -> None:
        with mock.patch.dict(os.environ, {protocol.SESSION_VARIABLE: "from-the-process"}):
            self.run_once()
        self.assertEqual(self.sessions(), [str(os.getppid())])

    @ON_MACOS
    def test_the_session_variable_is_not_named_as_an_ignored_knob(self) -> None:
        self.env[protocol.SESSION_VARIABLE] = "s"
        self.run_once()
        self.assertEqual(self.err.getvalue(), "")

    @ON_MACOS
    def test_the_project_is_the_one_the_working_directory_belongs_to(self) -> None:
        self.run_once()
        self.assertEqual([ticket["project"] for ticket in self.tickets()], [project_of(os.getcwd())])

    @ON_MACOS
    def test_a_directory_in_no_repository_is_its_own_project(self) -> None:
        elsewhere = os.path.join(self.dir, "plain")
        os.makedirs(elsewhere)
        before = os.getcwd()
        os.chdir(elsewhere)
        self.addCleanup(os.chdir, before)
        self.run_once()
        self.assertEqual([ticket["project"] for ticket in self.tickets()], [elsewhere])

    @ON_MACOS
    def test_a_run_adds_its_grant_and_its_length_to_the_history(self) -> None:
        self.run_once()
        history = HistoryStore(os.path.join(self.root, "state")).read()
        (grant,) = history.grants
        self.assertEqual((grant.klass, grant.session, grant.project), ("batch", str(os.getppid()), project_of(os.getcwd())))
        self.assertEqual(dict(history.runs), {"test": (0,)})  # the fake clock does not move while the command runs


class HandoffTest(DispatcherCase):
    """What the run verb hands its command: the device's name, the prefix, the ticket and a directory."""

    def reported(self) -> Dict[str, Any]:
        with open(os.path.join(self.dir, "report.json"), encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data

    def run_reporting(self) -> None:
        report = os.path.join(self.dir, "report.json")
        command = self.python(WRITE_THE_ENVIRONMENT, report, protocol.VARIABLE_SCRATCH)
        self.assertEqual(self.main("run", "--", *command), 0)

    @ON_MACOS
    def test_the_command_is_handed_its_tickets_device_name_prefix_identifier_and_directory(self) -> None:
        self.run_reporting()
        (ticket,) = self.tickets()
        environment = self.reported()["environment"]
        self.assertEqual(environment[protocol.VARIABLE_TICKET], ticket["id"])
        self.assertEqual(environment[protocol.VARIABLE_DEVICE], protocol.DEVICE_PREFIX + ticket["id"])
        self.assertEqual(environment[protocol.VARIABLE_DEVICE_PREFIX], protocol.DEVICE_PREFIX)
        self.assertEqual(
            environment[protocol.VARIABLE_SCRATCH],
            os.path.join(self.scratch_parent, protocol.DEVICE_PREFIX + ticket["id"]),
        )
        self.assertTrue(self.reported()["directory"])

    @ON_MACOS
    def test_the_command_starts_in_the_environment_main_was_given_and_not_the_processs_own(self) -> None:
        self.env["KEPT"] = "yes"
        with mock.patch.dict(os.environ, {"ONLY_IN_THE_PROCESS": "leaks"}):
            self.run_reporting()
        environment = self.reported()["environment"]
        self.assertEqual(environment["KEPT"], "yes")
        self.assertEqual(environment[protocol.STATE_ROOT_SETTING], self.root)
        self.assertNotIn("ONLY_IN_THE_PROCESS", environment)

    @ON_MACOS
    def test_the_tickets_device_field_stays_null_since_the_name_is_the_registration(self) -> None:
        self.run_reporting()
        (ticket,) = self.tickets()
        self.assertIsNone(ticket["device"])

    @ON_MACOS
    def test_two_runs_are_handed_two_names_and_two_directories(self) -> None:
        self.run_reporting()
        first = self.reported()["environment"]
        self.run_reporting()
        second = self.reported()["environment"]
        for name in (protocol.VARIABLE_DEVICE, protocol.VARIABLE_TICKET, protocol.VARIABLE_SCRATCH):
            self.assertNotEqual(first[name], second[name])
        self.assertEqual(len(os.listdir(self.scratch_parent)), 2)

    def test_a_run_that_gave_up_made_no_directory(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        for slot in range(3):
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}")
        self.assertEqual(self.main("run", "--", *self.python(EXIT_WITH, "0")), protocol.EXIT_TIMEOUT)
        self.assertFalse(os.path.exists(self.scratch_parent))


class StatusVerbTest(DispatcherCase):
    def test_status_prints_the_state_root_its_slots_its_queue_and_its_load(self) -> None:
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(
            self.out.getvalue().splitlines(),
            [
                f"state root: {self.root}",
                f"family: {self.family}",
                "load: CPU idle 90%, memory free 60%",
                "slots:",
                "  slot 0: free",
                "  slot 1: free",
                "  slot 2: free",
                "queue: empty",
                "leases: none",
                "last decision: none recorded yet",
            ],
        )
        self.assertEqual(self.err.getvalue(), "")

    def test_status_json_prints_one_object_with_the_published_fields(self) -> None:
        self.assertEqual(self.main("status", "--json"), 0)
        data = json.loads(self.out.getvalue())
        self.assertEqual(tuple(data), protocol.STATUS_KEYS)
        self.assertEqual(data["state_root"], self.root)
        self.assertEqual(data["load"], {"cpu_idle_percent": 90, "memory_free_percent": 60})
        self.assertEqual(self.err.getvalue(), "")

    def test_status_lists_a_waiting_run_with_its_session_directory_and_command_in_both_forms(self) -> None:
        root = open_root(self.root, 12)
        for slot in range(3):
            os.makedirs(os.path.dirname(self.family), exist_ok=True)
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}")
        applicant = Applicant(
            pid=1,
            cwd="/work/app",
            command=("xcodebuild", "test"),
            session="session-7",
            project="/work/app/.git",
            klass=protocol.CLASS_BATCH,
            kind=protocol.KIND_TEST,
        )
        ticket = root.leaf(self.machine, self.clock).enter(applicant)
        self.addCleanup(os.close, ticket.fd)
        self.assertEqual(self.main("status", "--json"), 0)
        (item,) = json.loads(self.out.getvalue())["queue"]
        self.assertEqual(
            (item["id"], item["session"], item["cwd"], item["command"], item["place"]),
            (ticket.record.id, "session-7", "/work/app", ["xcodebuild", "test"], 1),
        )
        self.out.truncate(0)
        self.out.seek(0)
        self.assertEqual(self.main("status"), 0)
        self.assertIn("session session-7", self.out.getvalue())
        self.assertIn("    command: xcodebuild test", self.out.getvalue())

    def test_status_names_the_ignored_knobs_before_anything_else_as_every_verb_does(self) -> None:
        self.env["SIM_LOCK_POLL"] = "1"
        self.assertEqual(self.main("status", "--json"), 0)
        self.assertTrue(self.err_lines()[0].startswith("sim-lock: ignoring SIM_LOCK_POLL"))
        json.loads(self.out.getvalue())


APPLICANT = Applicant(
    pid=4242,
    cwd="/work/app",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/work/app/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)


class SweepVerbTest(DispatcherCase):
    """The sweep verb: one sweep of the state root, waited for, with the status naming what it skipped."""

    def dead_run(self) -> Device:
        """A dead ticket of the root with a simulator bearing its name and a scratch directory, as a killed run leaves them."""
        root = open_root(self.root, 12)
        with root.family().gate():
            made = root.tickets().create(APPLICANT, self.clock.now())
        os.close(made.fd)
        device = Device(protocol.TOOL_SIMCTL, devices.device_name(made.record.id), ("UDID-1",))
        self.sims.add(device)
        Scratch(self.scratch_parent).make(made.record.id)
        return device

    def hold_the_sweep_lock(self) -> None:
        os.makedirs(os.path.join(self.root, "state"), exist_ok=True)
        hold_in_another_process(self, os.path.join(self.root, "state", protocol.SWEEP_LOCK_FILE))

    def test_it_deletes_the_devices_of_dead_runs_and_retires_their_tickets_and_exits_0_saying_nothing(self) -> None:
        self.dead_run()
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.out.getvalue(), self.err.getvalue()), ("", ""))
        self.assertEqual(self.sims.devices, [])
        self.assertEqual(os.listdir(os.path.join(self.root, "state", "tickets")), [])
        self.assertEqual(os.listdir(self.scratch_parent), [])
        with open(os.path.join(self.root, "state", protocol.DELETION_LOG_FILE), encoding="utf-8") as handle:
            (line,) = [json.loads(text) for text in handle.read().splitlines()]
        self.assertEqual((line["result"], line["reason"], line["tool"]), ("deleted", "dead ticket", "simctl"))

    def test_it_exits_with_80_plus_the_steps_it_could_not_finish_and_says_why_on_stderr(self) -> None:
        device = self.dead_run()
        self.sims.deletion_failures[device.name] = Failure("exit status 1: Unable to delete")
        self.assertEqual(self.main("sweep"), protocol.EXIT_SWEEP + protocol.STEP_DELETIONS)
        self.assertEqual(
            self.err_lines(), [f"sim-lock: sweep: deletion failed: {device.name}: exit status 1: Unable to delete"]
        )
        self.sims.listing_failure = Failure("exit status 72: xcrun: error: unable to find utility")
        self.assertEqual(self.main("sweep"), protocol.EXIT_SWEEP + 7)
        self.assertEqual(
            self.err_lines()[1:],
            ["sim-lock: sweep: listing failed: simctl: exit status 72: xcrun: error: unable to find utility; nothing is deleted"],
        )
        self.assertEqual(self.out.getvalue(), "")

    def test_it_exits_with_the_listing_step_and_the_removals_step_when_only_the_second_listing_fails(self) -> None:
        self.dead_run()
        failing = Failure("exit status 1")
        self.sims.during_list = lambda: setattr(self.sims, "listing_failure", failing)
        self.assertEqual(
            self.main("sweep"), protocol.EXIT_SWEEP + protocol.STEP_LISTING + protocol.STEP_REMOVALS
        )
        self.assertEqual(self.err_lines(), ["sim-lock: sweep: listing failed: simctl: exit status 1; no record is removed"])

    def test_it_exits_88_when_another_sweep_holds_the_lock_the_whole_wait_and_waits_60_seconds_by_the_clock(self) -> None:
        self.dead_run()
        self.hold_the_sweep_lock()
        started = self.clock.time
        self.assertEqual(self.main("sweep"), protocol.EXIT_SWEEP_NOT_RUN)
        self.assertGreaterEqual(self.clock.time - started, 60)
        self.assertLess(self.clock.time - started, 62)
        self.assertEqual((self.sims.calls, self.err.getvalue()), ([], ""))

    def test_with_no_wait_it_exits_88_at_once_and_says_nothing_when_another_sweep_holds_the_lock(self) -> None:
        self.dead_run()
        self.hold_the_sweep_lock()
        started = self.clock.time
        self.assertEqual(self.main("sweep", "--no-wait"), protocol.EXIT_SWEEP_NOT_RUN)
        self.assertEqual(self.clock.time, started)
        self.assertEqual((self.sims.calls, self.out.getvalue(), self.err.getvalue()), ([], "", ""))

    def test_with_no_wait_it_sweeps_when_the_lock_is_free(self) -> None:
        self.dead_run()
        self.assertEqual(self.main("sweep", "--no-wait"), 0)
        self.assertEqual(self.sims.devices, [])

    def test_it_starts_no_sweep_of_its_own(self) -> None:
        self.main("sweep")
        self.assertEqual(self.starter.starts, [])

    def test_it_uses_the_scratch_directories_of_the_parent_the_clients_are_given(self) -> None:
        device = self.dead_run()
        other = os.path.join(self.dir, "elsewhere")
        os.makedirs(other)
        self.kit = DeviceKit(scratch=Scratch(other), tools=(self.sims,), starter=self.starter)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual(len(os.listdir(self.scratch_parent)), 1, "the directory is not in the parent the kit names")

    def test_it_takes_nothing_but_the_no_wait_option(self) -> None:
        for argv in (["sweep", "extra"], ["sweep", "--bogus"], ["sweep", "--no-wait", "extra"], ["sweep", "--no-wait", "--no-wait"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
        self.assertFalse(os.path.exists(self.root), "a command line that is wrong is refused before the root is read")

    def test_it_refuses_a_family_other_than_the_roots_and_sweeps_nothing(self) -> None:
        self.dead_run()
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.main("sweep"), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual(self.sims.calls, [])

    def test_it_names_the_ignored_knobs_before_anything_else_as_every_verb_does(self) -> None:
        self.env["SIM_LOCK_POLL"] = "1"
        self.assertEqual(self.main("sweep"), 0)
        self.assertTrue(self.err_lines()[0].startswith("sim-lock: ignoring SIM_LOCK_POLL"))

    def lease(self, device: Device, seconds: int) -> Lease:
        """A lease on the device in the leases of the state root itself, that runs `seconds` from now."""
        ticket = devices.ticket_of(device.name)
        assert ticket is not None
        made = Lease(
            device=device.name,
            ticket=ticket,
            session="session-1",
            cwd="/work/app",
            command=("xcrun", "simctl", "create"),
            deadline=self.clock.now() + seconds,
            disposition=protocol.DISPOSITION_DELETE,
        )
        open_root(self.root, 12).leases(self.clock).write(made)
        return made

    def test_it_reads_the_leases_of_the_state_root_so_a_lease_keeps_a_device_until_its_deadline(self) -> None:
        device = self.dead_run()
        self.lease(device, 600)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual((self.sims.devices, self.sims.deleted()), ([device], []))
        self.assertEqual(len(os.listdir(os.path.join(self.root, "state", "tickets"))), 1)
        self.clock.advance(600)
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [])
        self.assertEqual(open_root(self.root, 12).leases(self.clock).read().held, ())
        self.assertEqual(os.listdir(os.path.join(self.root, "state", "tickets")), [])
        self.assertEqual(os.listdir(self.scratch_parent), [])
        with open(os.path.join(self.root, "state", protocol.DELETION_LOG_FILE), encoding="utf-8") as handle:
            (line,) = [json.loads(text) for text in handle.read().splitlines()]
        self.assertEqual((line["result"], line["reason"]), ("deleted", "lease past its deadline"))

    def test_a_lease_record_that_cannot_be_read_keeps_its_device_and_the_sweep_says_so(self) -> None:
        device = self.dead_run()
        leases = os.path.join(self.root, "state", protocol.LEASES_DIRECTORY)
        os.makedirs(leases)
        with open(os.path.join(leases, device.name + protocol.LEASE_SUFFIX), "w", encoding="utf-8") as handle:
            handle.write("not json")
        self.assertEqual(self.main("sweep"), 0)
        self.assertEqual(self.sims.devices, [device])
        self.assertEqual(
            self.err_lines(), [f"sim-lock: sweep: record unreadable: {device.name} is left alone: its lease is not JSON"]
        )


class SweepStartTest(DispatcherCase):
    """Which verbs start a sweep, and when: after their first output, and never before it."""

    def hold_every_slot(self) -> None:
        os.makedirs(os.path.dirname(self.family))
        for slot in range(3):
            hold_in_another_process(self, self.family if slot == 0 else f"{self.family}.{slot}")

    def test_status_starts_one_once_its_output_is_whole(self) -> None:
        self.assertEqual(self.main("status"), 0)
        (start,) = self.starter.starts
        self.assertEqual((start.state_root, start.environ), (self.root, self.env))
        self.assertEqual(start.out, self.out.getvalue())
        self.assertTrue(start.out.endswith("last decision: none recorded yet\n"))

    def test_status_json_starts_one_too(self) -> None:
        self.assertEqual(self.main("status", "--json"), 0)
        (start,) = self.starter.starts
        json.loads(start.out)

    def test_the_state_root_it_is_started_for_is_the_one_the_client_resolved_from_its_environment(self) -> None:
        home = os.path.join(self.dir, "home")
        os.makedirs(home)
        self.main("status", env={"HOME": home})
        (start,) = self.starter.starts
        self.assertEqual(start.state_root, os.path.join(home, "Library", "Application Support", "claude-simulators"))

    def test_a_status_that_fails_starts_none(self) -> None:
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            handle.write('{"slots": 0}')
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertEqual(self.starter.starts, [])

    def test_a_status_of_a_family_the_root_does_not_have_starts_none(self) -> None:
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.main("status"), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual(self.starter.starts, [])

    def test_configure_help_and_a_wrong_command_line_start_none(self) -> None:
        self.main("configure", "--slots", "2")
        self.main("help")
        self.main("launch")
        self.main("status", "extra")
        self.assertEqual(self.starter.starts, [])

    def test_a_run_that_waits_starts_one_right_after_its_ticket_line_and_before_it_gives_up(self) -> None:
        self.hold_every_slot()
        self.assertEqual(self.main("run", "--", *self.python(EXIT_WITH, "0")), protocol.EXIT_TIMEOUT)
        (start,) = self.starter.starts
        self.assertEqual((start.state_root, start.environ), (self.root, self.env))
        self.assertRegex(start.err.splitlines()[-1], r"^sim-lock: ticket [0-9a-f]{12}: place 1, ")
        self.assertIn("gave up after 3600s", self.err.getvalue())
        self.assertEqual(self.clock.sleeps[0], 10)  # the first sleep came after the start

    @ON_MACOS
    def test_a_run_that_is_admitted_at_once_starts_one_before_its_command_runs(self) -> None:
        mark = os.path.join(self.dir, "mark")
        before_the_command: List[bool] = []

        class Marking(SpyStarter):
            def start(self, root: Any, environ: Any) -> None:
                before_the_command.append(os.path.exists(mark))
                super().start(root, environ)

        self.kit = DeviceKit(scratch=Scratch(self.scratch_parent), tools=(self.sims,), starter=Marking(self.out, self.err))
        self.assertEqual(self.main("run", "--", *self.python(LEAVE_A_MARK, "ran", mark)), 0)
        self.assertEqual(before_the_command, [False])
        self.assertTrue(os.path.exists(mark))
        self.assertEqual(self.err.getvalue(), "")

    @ON_MACOS
    def test_a_run_whose_command_cannot_be_started_still_started_its_sweep_once(self) -> None:
        self.assertEqual(self.main("run", "--", "/nonexistent/command"), protocol.EXIT_NOT_FOUND)
        self.assertEqual(len(self.starter.starts), 1)

    def test_a_run_that_is_refused_before_it_waits_starts_none(self) -> None:
        self.env[protocol.FAMILY_VARIABLE] = os.path.join(self.dir, "other-lock")
        self.assertEqual(self.main("run", "--", *self.python(EXIT_WITH, "0")), protocol.EXIT_FAMILY_DISAGREES)
        self.assertEqual(self.starter.starts, [])


class KitTest(unittest.TestCase):
    def test_a_kit_that_is_given_only_a_scratch_directory_has_no_tool_and_starts_no_sweep(self) -> None:
        kit = DeviceKit(scratch=Scratch("/tmp"))
        self.assertEqual(kit.tools, ())
        self.assertIsNone(kit.starter.start(open_root(os.path.join(scratch_dir(self), "root"), cores=1), {}))

    def test_the_entry_gives_the_real_tools_the_real_starter_and_the_clients_scratch_parent(self) -> None:
        from broker import dispatcher

        with mock.patch.object(dispatcher, "main", return_value=0) as main_spy:
            self.assertEqual(dispatcher.entry(), 0)
        kit = main_spy.call_args.args[-1]
        self.assertEqual({type(tool) for tool in kit.tools}, {Emulators, Simctl})
        self.assertEqual({tool.tool for tool in kit.tools}, set(protocol.TOOLS))
        self.assertIsInstance(kit.starter, DetachedSweep)
        self.assertEqual(kit.scratch.parent, protocol.SCRATCH_PARENT)


class ErrorsTest(DispatcherCase):
    def test_no_verb_is_a_usage_error_with_the_usage(self) -> None:
        self.assertEqual(self.main(), protocol.EXIT_USAGE)
        self.assertEqual(self.err_lines()[0], "sim-lock: no verb given")
        self.assertIn(USAGE.splitlines()[0], self.err.getvalue())

    def test_an_unknown_verb_is_a_usage_error_naming_it(self) -> None:
        self.assertEqual(self.main("launch"), protocol.EXIT_USAGE)
        self.assertEqual(self.err_lines()[0], "sim-lock: unknown verb 'launch'")

    def test_a_command_line_that_is_wrong_is_refused_before_the_environment_is_read(self) -> None:
        env = {protocol.STATE_ROOT_SETTING: self.root, "SIM_LOCK_POLL": "1"}
        self.assertEqual(self.main("launch", env=env), protocol.EXIT_USAGE)
        self.assertEqual(self.err_lines()[0], "sim-lock: unknown verb 'launch'")
        self.assertFalse(os.path.exists(self.root))

    def test_run_with_no_command_is_a_usage_error(self) -> None:
        for argv in (["run"], ["run", "--"]):
            with self.subTest(argv=argv):
                self.err.truncate(0)
                self.err.seek(0)
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
                self.assertEqual(self.err_lines()[0], "sim-lock: run needs a command")

    def test_status_takes_no_argument_but_the_json_option(self) -> None:
        for argv in (["status", "extra"], ["status", "--bogus"], ["status", "--json", "extra"], ["status", "--jsonx"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.main(*argv), protocol.EXIT_USAGE)
        self.assertFalse(os.path.exists(self.root), "a command line that is wrong is refused before the root is read")

    def test_configure_refuses_an_option_it_does_not_have_and_a_value_that_is_not_a_whole_number(self) -> None:
        self.assertEqual(self.main("configure", "--bogus"), protocol.EXIT_USAGE)
        self.assertEqual(self.main("configure", "--slots", "many"), protocol.EXIT_USAGE)
        self.assertFalse(os.path.exists(self.root))

    def test_help_prints_the_usage_on_stdout_and_exits_0(self) -> None:
        for argv in (["--help"], ["-h"], ["help"]):
            with self.subTest(argv=argv):
                self.out.truncate(0)
                self.out.seek(0)
                self.assertEqual(self.main(*argv), 0)
                self.assertEqual(self.out.getvalue(), USAGE)
        self.assertEqual(self.err.getvalue(), "")

    def test_the_usage_names_every_verb_and_every_option_of_the_configure_verb(self) -> None:
        for verb in (protocol.VERB_RUN, protocol.VERB_CONFIGURE, protocol.VERB_STATUS, protocol.VERB_SWEEP):
            self.assertIn(verb, USAGE)
        for key in protocol.CONFIG_KEYS:
            self.assertIn("--" + key.replace("_", "-"), USAGE)

    def test_the_usage_names_the_status_verbs_json_option(self) -> None:
        self.assertIn("broker status [--json]", USAGE)

    def test_the_usage_names_the_sweep_verbs_option_and_what_its_status_says(self) -> None:
        self.assertIn("broker sweep [--no-wait]", USAGE)
        self.assertIn(f"{protocol.EXIT_SWEEP}", USAGE)
        self.assertIn(f"{protocol.EXIT_SWEEP_NOT_RUN}", USAGE)

    def test_the_usage_names_the_state_root_setting(self) -> None:
        self.assertIn(protocol.STATE_ROOT_SETTING, USAGE)

    def test_a_configuration_the_loader_refuses_exits_78_naming_the_file(self) -> None:
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            handle.write('{"slots": 0}')
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: .*config\.json")

    def test_a_family_with_a_nul_byte_exits_78_naming_the_file(self) -> None:
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            json.dump({"family": "/tmp/a\x00b"}, handle)
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: .*config\.json: family must not hold a NUL byte")

    def test_a_family_the_file_system_cannot_encode_exits_78_naming_the_file_and_configure_refuses_it_too(self) -> None:
        os.makedirs(self.root)
        for family in ("/tmp/\ud800/lock", "/tmp/\udc80/lock"):  # the second is a byte, which is no valid UTF-8 alone
            with self.subTest(family=family):
                with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
                    json.dump({"family": family}, handle)
                self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
                self.assertRegex(
                    self.err_lines()[-1],
                    r"^sim-lock: .*config\.json: family must be a path the file system can encode, not ",
                )
                self.assertEqual(self.main("configure", "--family", family), protocol.EXIT_CONFIG)
                self.assertRegex(
                    self.err_lines()[-1], r"^sim-lock: family must be a path the file system can encode, not "
                )

    def test_a_family_with_a_dot_dot_component_exits_78_naming_the_file_and_the_fix(self) -> None:
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            json.dump({"family": "/tmp/nosuch/../lock"}, handle)
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertRegex(
            self.err_lines()[0],
            r"^sim-lock: .*config\.json: family must not hold a \.\. component: spell the family without \.\.",
        )

    def test_a_family_that_is_a_link_exits_78_naming_the_file_and_the_fix(self) -> None:
        link = os.path.join(self.dir, "link")
        os.symlink(os.path.join(self.dir, "gone"), link)
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            json.dump({"family": link}, handle)
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertRegex(
            self.err_lines()[0],
            r"^sim-lock: .*config\.json: family must not be a symbolic link, but .* is one: "
            r"name the lock file itself, not a link to it$",
        )

    def test_configure_arguments_the_loader_refuses_exit_78_and_write_nothing(self) -> None:
        self.assertEqual(self.main("configure", "--slots", "0"), protocol.EXIT_CONFIG)
        self.assertFalse(os.path.exists(os.path.join(self.root, "config.json")))

    def test_a_shared_family_in_the_default_locks_family_at_another_max_runs_exits_78_and_runs_nothing(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")  # stands for the script's default lock
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            json.dump({"family": default, "shared": True, "max_runs": 5, "slots": 3}, handle)
        mark = os.path.join(self.dir, "mark")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
            self.assertEqual(self.main("run", "--", *self.python(LEAVE_A_MARK, "ran", mark)), protocol.EXIT_CONFIG)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: .*config\.json: max_runs is 5, .*set max_runs to 3")
        self.assertFalse(os.path.exists(mark))
        self.assertFalse(os.path.exists(default + ".gate"))

    def test_the_default_lock_that_is_not_shared_exits_78_and_runs_nothing(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")  # stands for the script's default lock
        os.makedirs(self.root)
        with open(os.path.join(self.root, "config.json"), "w", encoding="utf-8") as handle:
            json.dump({"family": default, "shared": False, "slots": 3}, handle)
        mark = os.path.join(self.dir, "mark")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
            self.assertEqual(self.main("run", "--", *self.python(LEAVE_A_MARK, "ran", mark)), protocol.EXIT_CONFIG)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: .*config\.json: shared is false, .*set shared to true")
        self.assertFalse(os.path.exists(mark))
        self.assertFalse(os.path.exists(default + ".gate"))

    def test_configure_refuses_the_default_lock_unshared_and_writes_nothing_and_accepts_it_shared(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main("configure", "--family", default, "--slots", "3"), protocol.EXIT_CONFIG)
            self.assertFalse(os.path.exists(os.path.join(self.root, "config.json")))
            self.assertEqual(self.main("configure", "--family", default, "--slots", "3", "--shared"), 0)
        self.assertRegex(self.err_lines()[0], r"^sim-lock: shared is false, .*set shared to true, or family")
        self.assertTrue(os.path.exists(os.path.join(self.root, "config.json")))

    def test_configure_refuses_the_same_and_writes_nothing_and_accepts_the_files_count(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        options = ("configure", "--family", default, "--shared", "--slots", "3")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main(*options, "--max-runs", "4"), protocol.EXIT_CONFIG)
            self.assertFalse(os.path.exists(os.path.join(self.root, "config.json")))
            self.assertEqual(self.main(*options, "--max-runs", "3"), 0)
        self.assertTrue(os.path.exists(os.path.join(self.root, "config.json")))

    def test_configure_refuses_an_unshared_file_of_the_default_locks_family_and_makes_nothing(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        suffixes = (".gate", ".1", ".last-start", ".1.owner")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            for suffix in suffixes:
                with self.subTest(suffix=suffix):
                    self.assertEqual(self.main("configure", "--family", default + suffix), protocol.EXIT_CONFIG)
        self.assertEqual(len(self.err_lines()), len(suffixes))
        for line in self.err_lines():
            self.assertRegex(line, r"^sim-lock: shared is false, .*set shared to true, or family")
        self.assertEqual(os.listdir(self.dir), [], "no directory was made and no configuration written")

    def test_configure_refuses_the_default_lock_in_other_letters_whether_the_lock_is_there_or_not_and_makes_nothing(
        self,
    ) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            for there in (False, True):
                be_there(default, there)
                for spelling in in_other_letters(default):
                    for options in (("--slots", "3"), ("--shared", "--max-runs", "5", "--slots", "3")):
                        with self.subTest(lock_is_there=there, spelling=spelling, options=options):
                            self.assertEqual(
                                self.main("configure", "--family", spelling, *options), protocol.EXIT_CONFIG
                            )
        self.assertEqual(self.out.getvalue(), "")
        self.assertEqual(os.listdir(self.dir), [os.path.basename(default)], "nothing was made but the lock itself")
        self.assertFalse(os.path.exists(default + ".gate"))

    def test_configure_refuses_a_family_inside_a_name_that_starts_like_the_default_lock_and_makes_nothing(
        self,
    ) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        refused = 0
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            for there in (False, True):
                be_there(default, there)
                before = tree(self.dir)
                for start in starts_like(default):
                    for family in inside(start):
                        with self.subTest(lock_is_there=there, family=family):
                            self.assertEqual(self.main("configure", "--family", family), protocol.EXIT_CONFIG)
                            self.assertEqual(tree(self.dir), before, "nothing was made")
                            refused += 1
        self.assertEqual(self.out.getvalue(), "")
        self.assertEqual(len(self.err_lines()), refused)
        for line in self.err_lines():
            self.assertRegex(line, r"^sim-lock: shared is false, .*set shared to true, or family")

    def test_configure_refuses_a_family_spelled_through_a_directory_that_is_not_there_and_makes_nothing(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        family = os.path.join(self.dir, "nosuch", "..", "pango-sim-test.flock")
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main("configure", "--family", family), protocol.EXIT_CONFIG)
        self.assertRegex(
            self.err_lines()[0], r"^sim-lock: family must not hold a \.\. component: spell the family without \.\."
        )
        self.assertEqual(os.listdir(self.dir), [], "no directory was made and no configuration written")

    def test_configure_refuses_a_link_to_a_default_lock_that_is_not_there_and_does_not_make_the_lock(self) -> None:
        default = os.path.join(self.dir, "pango-sim-test.flock")
        link = os.path.join(self.dir, "link")
        os.symlink(default, link)  # dangles: the default lock is not there
        with mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default):
            self.assertEqual(self.main("configure", "--family", link), protocol.EXIT_CONFIG)
        self.assertRegex(
            self.err_lines()[0],
            r"^sim-lock: family must not be a symbolic link, but .* is one: name the lock file itself, not a link to it$",
        )
        self.assertEqual(os.listdir(self.dir), ["link"], "the lock was not made through the link, and nothing else was")

    def test_a_record_that_is_not_ours_exits_78_naming_the_file(self) -> None:
        os.makedirs(os.path.join(self.root, "state"))
        with open(os.path.join(self.root, "state", "last-decision.json"), "w", encoding="utf-8") as handle:
            handle.write("[]")
        self.assertEqual(self.main("status"), protocol.EXIT_CONFIG)
        self.assertIn("last-decision.json", self.err_lines()[0])


FAILS_AT_ONCE = "#!/bin/sh\necho 'stand-in: not for use in a test' >&2\nexit 70\n"


class EntryPointTest(unittest.TestCase):
    """The process entry, run for real: the process's own environment and streams and exit status.

    The environment is built whole, so a `SIM_LOCK_*` or a state root in the developer's shell
    cannot reach it. The real `iostat` runs, so the root's minimum idle is 0, which any reading
    meets, and a run does not wait on whatever else the machine is doing.

    A run and a status start a sweep in a process that outlives the client, which runs the real
    adapters. The directory of stand-ins for `xcrun` and `ps`, each of which fails at once, is first
    on the client's path, so a sweep lists nothing, deletes nothing and touches no simulator or
    emulator of the machine. A test waits for the sweeps its root's clients started, by the process
    ids they noted in the sweep log, before its directories are removed.
    """

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.root = os.path.join(self.dir, "root")
        self.tools = os.path.join(self.dir, "tools")
        os.makedirs(self.tools)
        for name in ("xcrun", "ps"):
            path = os.path.join(self.tools, name)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(FAILS_AT_ONCE)
            os.chmod(path, 0o755)
        self.addCleanup(self.remove_scratch_directories)
        self.addCleanup(wait_for_the_sweeps_of, self, self.root)  # runs first: cleanups run last in, first out

    def remove_scratch_directories(self) -> None:
        """Removes the directories this test's real runs were handed under /tmp, which no sweep removes here.

        Each is named by a ticket of this test's root, so no directory of anyone else's is touched.
        """
        if not os.path.isdir(os.path.join(self.root, "state", "tickets")):
            return
        for ticket in self.tickets():
            path = os.path.join(protocol.SCRATCH_PARENT, protocol.DEVICE_PREFIX + ticket["id"])
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path, ignore_errors=True)

    def client(self, *argv: str, env: Optional[Dict[str, str]] = None) -> "subprocess.CompletedProcess[str]":
        environment = {
            "PATH": f"{self.tools}:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": self.dir,  # so that a default root, if one were reached, is not the account's
            "PYTHONDONTWRITEBYTECODE": "1",
            protocol.STATE_ROOT_SETTING: self.root,
        }
        environment.update(env or {})
        return subprocess.run(
            [sys.executable, "-m", "broker.dispatcher", *argv],
            cwd=ROOT,
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

    def configure(self) -> None:
        """A root of three slots that admits at any load, whatever machine this is."""
        done = self.client("configure", "--slots", "3", "--min-idle-percent", "0")
        self.assertEqual((done.returncode, done.stderr), (0, ""))

    def tickets(self) -> List[Dict[str, Any]]:
        directory = os.path.join(self.root, "state", "tickets")
        found = []
        for name in sorted(os.listdir(directory)):
            with open(os.path.join(directory, name), encoding="utf-8") as handle:
                found.append(json.load(handle))
        return found

    def test_configure_then_status_read_and_write_the_root_the_environment_names(self) -> None:
        configured = self.client("configure", "--slots", "3", "--min-idle-percent", "0")
        self.assertEqual((configured.returncode, configured.stderr), (0, ""))
        self.assertEqual(configured.stdout.splitlines()[0], f"wrote {os.path.join(self.root, 'config.json')}")
        read = self.client("status")
        self.assertEqual((read.returncode, read.stderr), (0, ""))
        lines = read.stdout.splitlines()
        self.assertEqual(lines[:2], [f"state root: {self.root}", f"family: {os.path.join(self.root, 'family', 'lock')}"])
        self.assertRegex(lines[2], r"^load: CPU idle (\d+%|not measured), memory free (\d+%|not measured)$")
        self.assertEqual(
            lines[3:],
            [
                "slots:",
                "  slot 0: free",
                "  slot 1: free",
                "  slot 2: free",
                "queue: empty",
                "leases: none",
                "last decision: none recorded yet",
            ],
        )

    def test_status_json_is_one_object_a_program_reads_with_the_real_load_in_it(self) -> None:
        self.configure()
        read = self.client("status", "--json")
        self.assertEqual((read.returncode, read.stderr), (0, ""))
        data = json.loads(read.stdout)
        self.assertEqual(tuple(data), protocol.STATUS_KEYS)
        self.assertEqual(data["state_root"], self.root)
        for key in protocol.LOAD_KEYS:
            self.assertTrue(data["load"][key] is None or 0 <= data["load"][key] <= 100, data["load"])
        self.assertEqual([slot["holder"] for slot in data["slots"]], ["free"] * 3)

    @ON_MACOS
    def test_a_run_exits_with_its_commands_status_and_the_next_status_reads_its_admission(self) -> None:
        self.configure()
        ran = self.client("run", "--", "/bin/sh", "-c", "exit 3")
        self.assertEqual((ran.returncode, ran.stdout, ran.stderr), (3, "", ""))
        read = self.client("status")
        self.assertRegex(
            read.stdout.splitlines()[-1],
            r"^last decision: admit at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d to slot 0: the checks passed$",
        )

    def sweep_log(self) -> List[Dict[str, Any]]:
        with open(os.path.join(self.root, "state", protocol.SWEEP_LOG_FILE), encoding="utf-8") as handle:
            return [json.loads(line) for line in handle.read().splitlines()]

    @ON_MACOS
    def test_a_run_starts_a_sweep_that_outlives_it_and_notes_its_start_and_why_it_stopped(self) -> None:
        self.configure()
        ran = self.client("run", "--", "/bin/sh", "-c", "exit 0")
        self.assertEqual((ran.returncode, ran.stdout, ran.stderr), (0, "", ""))
        (pid,) = sweeps_started_in(self.root)
        wait_for_the_sweeps_of(self, self.root)
        started, stopped = sorted(self.sweep_log(), key=lambda note: note["event"], reverse=True)
        self.assertEqual((started["event"], started["detail"]), ("sweep started", f"pid={pid}"))
        self.assertEqual(
            (stopped["event"], stopped["detail"]),
            ("listing failed", "emulator: exit status 70: stand-in: not for use in a test; nothing is deleted"),
        )
        (ticket,) = self.tickets()  # the stand-in tools listed nothing, so nothing was judged and nothing removed
        self.assertTrue(os.path.exists(os.path.join(self.root, "state", "tickets", ticket["id"] + ".json")))

    def test_a_status_starts_a_sweep_too_and_the_clients_streams_hold_only_its_own_output(self) -> None:
        self.configure()
        read = self.client("status")
        self.assertEqual((read.returncode, read.stderr), (0, ""))
        self.assertEqual(read.stdout.splitlines()[0], f"state root: {self.root}")
        self.assertEqual(len(sweeps_started_in(self.root)), 1)

    def test_a_sweep_verb_run_for_real_lists_with_the_tools_on_the_clients_path(self) -> None:
        self.configure()
        swept = self.client("sweep")
        self.assertEqual(swept.returncode, 87)  # the first listing failed, so no step was done
        self.assertEqual(swept.stdout, "")
        self.assertIn("listing failed", swept.stderr)
        self.assertEqual(sweeps_started_in(self.root), [], "a sweep verb starts no sweep of its own")

    @ON_MACOS
    def test_two_runs_from_one_parent_are_one_session_when_the_environment_names_none(self) -> None:
        self.configure()
        for _ in range(2):
            self.assertEqual(self.client("run", "--", "/bin/sh", "-c", "exit 0").returncode, 0)
        self.assertEqual([ticket["session"] for ticket in self.tickets()], [str(os.getpid())] * 2)

    @ON_MACOS
    def test_a_run_whose_environment_names_a_session_belongs_to_it(self) -> None:
        self.configure()
        self.assertEqual(
            self.client("run", "--", "/bin/sh", "-c", "exit 0", env={protocol.SESSION_VARIABLE: "abc-123"}).returncode, 0
        )
        self.assertEqual([ticket["session"] for ticket in self.tickets()], ["abc-123"])

    @ON_MACOS
    def test_a_run_is_handed_a_scratch_directory_under_tmp_of_at_most_63_bytes(self) -> None:
        self.configure()
        report = os.path.join(self.dir, "report.json")
        source = WRITE_THE_ENVIRONMENT
        ran = self.client("run", "--", sys.executable, "-c", source, report, protocol.VARIABLE_SCRATCH)
        self.assertEqual((ran.returncode, ran.stderr), (0, ""))
        with open(report, encoding="utf-8") as handle:
            reported = json.load(handle)
        scratch = reported["environment"][protocol.VARIABLE_SCRATCH]
        self.assertRegex(scratch, r"^/tmp/claude-sim-[0-9a-f]{12}$")
        self.assertLessEqual(len(os.fsencode(scratch)), protocol.SCRATCH_PATH_LIMIT)
        self.assertTrue(reported["directory"])
        (ticket,) = self.tickets()
        self.assertEqual(scratch, "/tmp/" + protocol.DEVICE_PREFIX + ticket["id"])

    def test_an_unknown_verb_exits_64_with_the_message_and_the_usage_on_stderr(self) -> None:
        got = self.client("launch")
        self.assertEqual((got.returncode, got.stdout), (protocol.EXIT_USAGE, ""))
        self.assertEqual(got.stderr, "sim-lock: unknown verb 'launch'\n" + USAGE)

    def test_a_family_other_than_the_roots_exits_79_and_runs_nothing(self) -> None:
        mark = os.path.join(self.dir, "mark")
        other = os.path.join(self.dir, "other-lock")
        got = self.client("run", "/usr/bin/touch", mark, env={protocol.FAMILY_VARIABLE: other})
        self.assertEqual(got.returncode, protocol.EXIT_FAMILY_DISAGREES)
        self.assertFalse(os.path.exists(mark))
        self.assertIn("nothing was run", got.stderr)

    def test_the_entry_reads_its_own_process_environment(self) -> None:
        got = self.client("status", env={"SIM_LOCK_POLL": "1"})
        self.assertEqual(got.returncode, 0)
        self.assertTrue(got.stderr.startswith("sim-lock: ignoring SIM_LOCK_POLL: "), got.stderr)


if __name__ == "__main__":
    unittest.main()
