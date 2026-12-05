"""Tests for the open step: a state root's configuration, checked against the family a client was given.

Every test here runs with the process environment emptied, which is the plan's bar for the open
step: it reads no environment, so the dispatcher's reading of it is the only one.
"""

from __future__ import annotations

import dataclasses
import json
import os
import unittest
from unittest import mock

from broker import protocol
from broker.errors import ConfigError, FamilyDisagreement, FamilyError
from broker.leaf import Admitted, TakeTimeLeaf
from broker.leases import Lease
from broker.policy import Rules
from broker.settings import Config
from broker.stateroot import open_root
from broker.tests.support import (
    STATES,
    FakeClock,
    FakeMachine,
    be_there,
    hold_in_another_process,
    in_other_letters,
    inside,
    scratch_dir,
    set_state,
    starts_like,
    tree,
)
from broker.tickets import Applicant

CORES = 12
APPLICANT = Applicant(
    pid=1,
    cwd="/tmp",
    command=("true",),
    session="session-1",
    project="/tmp/repo/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)


def close_quietly(fd: int) -> None:
    try:
        os.close(fd)
    except OSError:
        pass  # the test closed it already


class RootCase(unittest.TestCase):
    def setUp(self) -> None:
        patch = mock.patch.dict(os.environ, {}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.dir = scratch_dir(self)
        self.root = os.path.join(self.dir, "root")

    def attempt(self, leaf: TakeTimeLeaf) -> object:
        """One attempt by a new run of `APPLICANT`; its ticket and any slot it takes are let go at the end."""
        ticket = leaf.enter(APPLICANT)
        self.addCleanup(close_quietly, ticket.fd)
        got = leaf.attempt(ticket)
        if isinstance(got, Admitted):
            self.addCleanup(close_quietly, got.fd)
        return got

    def configure(self, **settings: object) -> None:
        os.makedirs(self.root, exist_ok=True)
        with open(os.path.join(self.root, protocol.CONFIG_FILE), "w", encoding="utf-8") as handle:
            json.dump(settings, handle)

    def full_configuration(self, **overrides: object) -> None:
        base = Config.defaults(self.root, CORES)
        settings = json.loads(base.to_json())
        settings.update(overrides)
        self.configure(**settings)


class EnvironmentTest(RootCase):
    def test_the_environment_is_empty_for_every_test_in_this_module(self) -> None:
        self.assertEqual(dict(os.environ), {})


class OpenTest(RootCase):
    def test_a_root_with_no_configuration_opens_on_the_defaults(self) -> None:
        got = open_root(self.root, CORES)
        self.assertFalse(got.configured)
        self.assertEqual(got.config, Config.defaults(self.root, CORES))
        self.assertEqual(got.config.family, os.path.join(self.root, "family", "lock"))

    def test_a_configured_root_uses_its_configuration(self) -> None:
        self.full_configuration(slots=2, settle_seconds=30, min_idle_percent=40)
        got = open_root(self.root, CORES)
        self.assertTrue(got.configured)
        self.assertEqual((got.config.slots, got.config.settle_seconds, got.config.min_idle_percent), (2, 30, 40))

    def test_a_root_names_the_lease_cap_when_its_configuration_does_and_not_otherwise(self) -> None:
        self.assertFalse(open_root(self.root, CORES).lease_cap_named)
        self.configure(slots=2)
        self.assertFalse(open_root(self.root, CORES).lease_cap_named)
        self.full_configuration()
        self.assertTrue(open_root(self.root, CORES).lease_cap_named)

    def test_the_configuration_file_and_the_state_directory_sit_in_the_root(self) -> None:
        got = open_root(self.root, CORES)
        self.assertEqual(got.config_path, os.path.join(self.root, "config.json"))
        self.assertEqual(got.state_dir, os.path.join(self.root, "state"))
        self.assertEqual(got.decisions().state_dir, got.state_dir)

    def test_the_tickets_and_the_history_are_in_the_state_directory(self) -> None:
        got = open_root(self.root, CORES)
        self.assertEqual(got.tickets().directory, os.path.join(got.state_dir, "tickets"))
        self.assertEqual(got.history().path, os.path.join(got.state_dir, "history.json"))

    def test_the_places_are_in_the_state_directory(self) -> None:
        got = open_root(self.root, CORES)
        self.assertEqual(got.places().path, os.path.join(got.state_dir, "places.json"))

    def test_the_leaf_keeps_and_takes_the_places_of_the_roots_state_directory(self) -> None:
        got = open_root(self.root, CORES)
        clock = FakeClock()
        leaf = got.leaf(FakeMachine(clock=clock), clock)
        first = leaf.enter(APPLICANT)
        self.addCleanup(close_quietly, first.fd)
        clock.advance(180)
        leaf.keep_place(first)
        self.assertEqual([place.arrived for place in got.places().read()], [first.record.arrived])
        clock.advance(15)
        second = leaf.enter(APPLICANT)
        self.addCleanup(close_quietly, second.fd)
        self.assertEqual((second.record.arrived, second.record.polled), (first.record.arrived, clock.now()))
        self.assertEqual(got.places().read(), ())

    def test_the_leases_are_in_the_state_directory_under_the_clock_they_are_given(self) -> None:
        got = open_root(self.root, CORES)
        clock = FakeClock()
        store = got.leases(clock)
        self.assertEqual(store.directory, os.path.join(got.state_dir, "leases"))
        self.assertEqual(store.lock_path, os.path.join(got.state_dir, "lease.lock"))
        self.assertEqual(store.read().held, ())

    def test_the_leaf_waits_for_a_device_the_roots_leases_hold(self) -> None:
        got = open_root(self.root, CORES)
        clock = FakeClock()
        device = "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64"
        deadline = clock.now() + 600
        got.leases(clock).write(
            Lease(device, "a" * 12, "holder", "/p", ("xcrun",), deadline, protocol.DISPOSITION_SHUTDOWN)
        )
        leaf = got.leaf(FakeMachine(), clock)
        ticket = leaf.enter(dataclasses.replace(APPLICANT, device=device, needs_slot=False))
        self.addCleanup(close_quietly, ticket.fd)
        waiting = leaf.attempt(ticket)
        self.assertEqual(getattr(waiting, "reason", None), f"the device is held by session holder until {deadline}")
        self.assertIsNone(getattr(waiting, "place", 0))

    def test_the_lease_cap_is_the_configurations(self) -> None:
        self.full_configuration(lease_cap_seconds=120)
        self.assertEqual(open_root(self.root, CORES).config.lease_cap_seconds, 120)
        self.assertEqual(open_root(os.path.join(self.dir, "none"), CORES).config.lease_cap_seconds, 3600)

    def test_the_leaf_decides_with_the_configured_settings_and_the_window(self) -> None:
        self.full_configuration(shared=True, max_runs=3, slots=2, settle_seconds=45, min_idle_percent=60)
        rules = open_root(self.root, CORES).leaf(FakeMachine(), FakeClock()).rules
        self.assertEqual((rules.slots, rules.window, rules.settle_seconds, rules.min_idle_percent), (2, 3, 45, 60))

    def test_the_rules_are_the_ones_the_leaf_decides_by(self) -> None:
        self.full_configuration(shared=True, max_runs=3, slots=2, settle_seconds=45, min_idle_percent=60)
        got = open_root(self.root, CORES)
        self.assertEqual(got.rules(), Rules(slots=2, window=3, settle_seconds=45, min_idle_percent=60))
        self.assertEqual(got.rules(), got.leaf(FakeMachine(), FakeClock()).rules)

    def test_the_family_is_built_with_the_slots_and_the_window_of_the_configuration(self) -> None:
        self.full_configuration(shared=True, max_runs=3, slots=2)
        family = open_root(self.root, CORES).family()
        self.assertEqual((family.lock_path, family.slots, family.window), (os.path.join(self.root, "family", "lock"), 2, 3))

    def test_a_broker_owned_family_gets_its_directory_made_and_a_shared_one_does_not(self) -> None:
        own = open_root(self.root, CORES).family()
        with own.gate():
            self.assertTrue(os.path.isdir(os.path.join(self.root, "family")))
        other = os.path.join(self.dir, "elsewhere")
        self.full_configuration(shared=True, max_runs=3, family=os.path.join(other, "lock"))
        shared = open_root(self.root, CORES).family()
        with self.assertRaises(FamilyError):
            with shared.gate():
                pass
        self.assertFalse(os.path.exists(other))

    def test_a_configuration_that_cannot_be_read_names_the_file(self) -> None:
        os.makedirs(os.path.join(self.root, "config.json"))
        with self.assertRaisesRegex(ConfigError, "config.json"):
            open_root(self.root, CORES)


class RefusalTest(RootCase):
    """The open step refuses what the loader refuses, naming the configuration file."""

    def test_a_shared_family_with_a_slot_count_above_its_max_runs(self) -> None:
        self.full_configuration(shared=True, max_runs=3, slots=4)
        with self.assertRaisesRegex(ConfigError, "config.json"):
            open_root(self.root, CORES)

    def test_a_settle_time_of_more_than_seven_digits(self) -> None:
        self.full_configuration(settle_seconds=10_000_000)
        with self.assertRaisesRegex(ConfigError, "config.json"):
            open_root(self.root, CORES)

    def test_a_minimum_idle_of_more_than_three_digits(self) -> None:
        self.full_configuration(min_idle_percent=1000)
        with self.assertRaisesRegex(ConfigError, "config.json"):
            open_root(self.root, CORES)

    def test_a_family_with_a_nul_byte_which_no_file_system_call_takes(self) -> None:
        for shared in (False, True):
            with self.subTest(shared=shared):
                self.full_configuration(family="/tmp/a\x00b", shared=shared)
                with self.assertRaisesRegex(ConfigError, r"config\.json: family must not hold a NUL byte") as caught:
                    open_root(self.root, CORES)
                self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)

    def test_a_family_the_file_system_cannot_encode_is_refused_naming_the_file(self) -> None:
        for family in ("/tmp/\ud800/lock", "/tmp/\udc80/lock"):  # the second is a byte, which is no valid UTF-8 alone
            for shared in (False, True):
                with self.subTest(family=family, shared=shared):
                    self.full_configuration(family=family, shared=shared)
                    with self.assertRaisesRegex(
                        ConfigError, r"config\.json: family must be a path the file system can encode"
                    ) as caught:
                        open_root(self.root, CORES)
                    self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)

    def test_a_family_with_a_dot_dot_component_is_refused_naming_the_file_and_the_fix(self) -> None:
        for shared in (False, True):
            with self.subTest(shared=shared):
                self.full_configuration(family="/tmp/nosuch/../lock", shared=shared)
                with self.assertRaisesRegex(ConfigError, r"config\.json: family must not hold a \.\. component") as caught:
                    open_root(self.root, CORES)
                self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
                self.assertIn("spell the family without ..", str(caught.exception))

    def test_a_family_that_is_a_link_is_refused_naming_the_file_and_the_fix(self) -> None:
        link = os.path.join(self.dir, "link")
        os.symlink(os.path.join(self.dir, "gone"), link)
        for shared in (False, True):
            with self.subTest(shared=shared):
                self.full_configuration(family=link, shared=shared)
                with self.assertRaisesRegex(ConfigError, r"config\.json: family must not be a symbolic link") as caught:
                    open_root(self.root, CORES)
                self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
                self.assertIn("name the lock file itself, not a link to it", str(caught.exception))

    def test_the_limits_themselves_are_accepted(self) -> None:
        self.full_configuration(settle_seconds=9_999_999, min_idle_percent=999)
        self.assertEqual(open_root(self.root, CORES).config.settle_seconds, 9_999_999)


class DefaultLockFamilyTest(RootCase):
    """A root in the family of the script's default lock opens shared and at a MAX_RUNS of 3.

    The default lock stands in as a file of the scratch directory: no test here names the real one.
    """

    def setUp(self) -> None:
        super().setUp()
        self.default = os.path.join(self.dir, "pango-sim-test.flock")
        patch = mock.patch.object(protocol, "DEFAULT_LOCK_FILE", self.default)
        patch.start()
        self.addCleanup(patch.stop)

    def test_another_max_runs_is_refused_naming_the_file_and_the_setting_and_touching_no_slot(self) -> None:
        self.full_configuration(family=self.default + ".1", shared=True, max_runs=4, slots=3)
        with self.assertRaisesRegex(ConfigError, r"config\.json: max_runs is 4") as caught:
            open_root(self.root, CORES)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
        self.assertEqual(os.listdir(self.dir), ["root"], "nothing of the family was created")

    def test_an_unshared_default_lock_is_refused_naming_the_file_the_setting_and_the_fix_and_touching_no_slot(self) -> None:
        self.full_configuration(family=self.default, shared=False)
        with self.assertRaisesRegex(ConfigError, r"config\.json: shared is false") as caught:
            open_root(self.root, CORES)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
        self.assertIn("set shared to true, or family to another lock file", str(caught.exception))
        self.assertEqual(os.listdir(self.dir), ["root"], "nothing of the family was created")

    def test_an_unshared_file_of_the_default_locks_family_is_refused_naming_the_file_and_the_fix_and_touching_no_slot(
        self,
    ) -> None:
        for suffix in (".gate", ".1", ".last-start", ".1.owner"):
            with self.subTest(suffix=suffix):
                self.full_configuration(family=self.default + suffix, shared=False)
                with self.assertRaisesRegex(ConfigError, r"config\.json: shared is false") as caught:
                    open_root(self.root, CORES)
                self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
                self.assertIn("set shared to true, or family to another lock file", str(caught.exception))
                self.assertEqual(os.listdir(self.dir), ["root"], "nothing of the family was created")

    def test_a_family_inside_a_name_that_starts_like_the_default_lock_is_refused_in_every_state_of_that_name_and_makes_nothing(
        self,
    ) -> None:
        # Opening it would make a file of the script's family a directory, or put the family's files beside them.
        for start in starts_like(self.default):
            for family in inside(start):
                for state in STATES:
                    set_state(start, family, state)
                    for shared, max_runs, words in ((False, 3, "shared is false"), (True, 5, "max_runs is 5")):
                        with self.subTest(family=family, state=state, shared=shared):
                            self.full_configuration(family=family, shared=shared, max_runs=max_runs, slots=3)
                            before = tree(self.dir)
                            with self.assertRaisesRegex(ConfigError, rf"config\.json: {words}") as caught:
                                open_root(self.root, CORES)
                            self.assertEqual(caught.exception.exit_code, protocol.EXIT_CONFIG)
                            self.assertEqual(tree(self.dir), before, "nothing of the family was made")

    def test_the_default_lock_in_other_letters_is_refused_whether_the_lock_is_there_or_not(self) -> None:
        for there in (False, True):
            be_there(self.default, there)
            for spelling in in_other_letters(self.default):
                with self.subTest(there=there, spelling=spelling):
                    self.full_configuration(family=spelling, shared=False)
                    with self.assertRaisesRegex(ConfigError, r"config\.json: shared is false"):
                        open_root(self.root, CORES)
                    self.full_configuration(family=spelling, shared=True, max_runs=5, slots=3)
                    with self.assertRaisesRegex(ConfigError, r"config\.json: max_runs is 5"):
                        open_root(self.root, CORES)

    def test_an_unshared_family_inside_a_directory_with_the_default_locks_name_elsewhere_opens_whether_the_directory_and_the_lock_are_there_or_not(
        self,
    ) -> None:
        family = os.path.join(self.dir, "elsewhere", "pango-sim-test.flock", "family", "lock")
        self.full_configuration(family=family, shared=False, slots=2)
        for directory_is_there in (False, True):
            if directory_is_there:
                os.makedirs(os.path.dirname(family))  # what `configure` makes for an unshared family
            for there in (False, True):
                be_there(self.default, there)
                with self.subTest(directory_is_there=directory_is_there, lock_is_there=there):
                    self.assertEqual(open_root(self.root, CORES).config.family, family)

    def test_a_max_runs_of_3_opens_and_the_window_is_3(self) -> None:
        self.full_configuration(family=self.default, shared=True, max_runs=3, slots=2)
        got = open_root(self.root, CORES)
        self.assertEqual((got.config.family, got.config.slots, got.config.window), (self.default, 2, 3))

    def test_the_brokers_own_family_and_any_other_lock_file_take_any_count_shared_or_not(self) -> None:
        self.full_configuration(shared=True, max_runs=5, slots=5)
        self.assertEqual(open_root(self.root, CORES).config.window, 5)
        scratch = os.path.join(self.dir, "scratch.flock")
        self.full_configuration(family=scratch, shared=True, max_runs=2, slots=2)
        self.assertEqual(open_root(self.root, CORES).config.window, 2)
        self.full_configuration(family=scratch, shared=False, slots=4)
        self.assertEqual(open_root(self.root, CORES).config.window, 4)


class GivenFamilyTest(RootCase):
    def test_no_given_family_is_no_check(self) -> None:
        self.assertFalse(open_root(self.root, CORES).configured)

    def test_a_given_family_equal_to_the_roots_is_accepted(self) -> None:
        family = os.path.join(self.root, "family", "lock")
        self.assertEqual(open_root(self.root, CORES, given_family=family).config.family, family)

    def test_the_same_family_by_another_path_is_accepted(self) -> None:
        os.makedirs(os.path.join(self.root, "family"))
        link = os.path.join(self.dir, "link")
        os.symlink(os.path.join(self.root, "family"), link)
        self.assertIsNotNone(open_root(self.root, CORES, given_family=os.path.join(link, "lock")))

    def test_a_given_family_other_than_the_roots_reports_both_and_runs_nothing(self) -> None:
        given = os.path.join(self.dir, "pango-sim-test.flock")
        with self.assertRaises(FamilyDisagreement) as caught:
            open_root(self.root, CORES, given_family=given)
        message = str(caught.exception)
        self.assertIn(given, message)
        self.assertIn(os.path.join(self.root, "family", "lock"), message)
        self.assertIn("nothing was run", message)
        self.assertEqual(caught.exception.exit_code, protocol.EXIT_FAMILY_DISAGREES)

    def test_the_report_names_the_configuration_file_when_there_is_one(self) -> None:
        self.full_configuration(family=os.path.join(self.dir, "mine", "lock"))
        with self.assertRaises(FamilyDisagreement) as caught:
            open_root(self.root, CORES, given_family=os.path.join(self.dir, "theirs"))
        self.assertIn(os.path.join(self.root, "config.json"), str(caught.exception))

    def test_the_report_names_the_state_root_when_there_is_no_configuration(self) -> None:
        with self.assertRaises(FamilyDisagreement) as caught:
            open_root(self.root, CORES, given_family=os.path.join(self.dir, "theirs"))
        self.assertIn(f"the state root {self.root}", str(caught.exception))


class NoticeTest(RootCase):
    def test_a_root_with_no_configuration_says_so_and_names_its_family(self) -> None:
        got = open_root(self.root, CORES)
        self.assertEqual(
            got.notice(),
            f"sim-lock: no configuration at {self.root}/config.json; the broker's own defaults "
            f"apply, with the family {self.root}/family/lock",
        )

    def test_a_configured_root_has_no_notice(self) -> None:
        self.full_configuration()
        self.assertIsNone(open_root(self.root, CORES).notice())


class IsolationTest(RootCase):
    def test_two_roots_with_different_families_never_see_each_others_runs(self) -> None:
        first = open_root(os.path.join(self.dir, "first"), CORES)
        second = open_root(os.path.join(self.dir, "second"), CORES)
        self.assertNotEqual(first.config.family, second.config.family)
        # Every slot of the first root's family is held, each with an owner record.
        for slot in range(first.config.slots):
            path = first.config.family if slot == 0 else f"{first.config.family}.{slot}"
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path + ".owner", "w", encoding="utf-8") as handle:
                handle.write(f"pid=1 slot={slot} cwd=/ started=t command=first-root-run\n")
            hold_in_another_process(self, path)
        full = first.leaf(FakeMachine(), FakeClock())
        self.assertEqual(self.attempt(full).reason, "all 3 run slots are held")  # type: ignore[attr-defined]
        # The second root sees none of them: it lists no holder and admits a run to its slot 0.
        self.assertEqual(second.family().list_holders(), [])
        free = second.leaf(FakeMachine(), FakeClock())
        self.assertIsInstance(self.attempt(free), Admitted)
        self.assertEqual(len(first.family().list_holders()), 3)

    def test_each_root_keeps_its_own_last_decision(self) -> None:
        first = open_root(os.path.join(self.dir, "first"), CORES)
        second = open_root(os.path.join(self.dir, "second"), CORES)
        self.attempt(first.leaf(FakeMachine(), FakeClock()))
        self.assertIsNotNone(first.decisions().read())
        self.assertIsNone(second.decisions().read())

    def test_each_root_keeps_its_own_tickets_and_history(self) -> None:
        first = open_root(os.path.join(self.dir, "first"), CORES)
        second = open_root(os.path.join(self.dir, "second"), CORES)
        self.attempt(first.leaf(FakeMachine(), FakeClock()))
        self.assertEqual(len(first.tickets().scan()), 1)
        self.assertEqual(len(first.history().read().grants), 1)
        self.assertEqual(second.tickets().scan(), [])
        self.assertEqual(second.history().read().grants, ())


if __name__ == "__main__":
    unittest.main()
