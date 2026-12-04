"""The conformance cases of the wait limit: what `PROTOCOL.md`'s "Verbs", "Attaching a device", "Exit codes", "Version"
and "The configuration" say of `--wait-limit`, against the broker's code.

`test_conformance` holds the readers of the file and `conformance` the sentences of it that these cases drive
(`WAIT_LIMIT_RULES`, `WAIT_LIMIT_ATTACH_RULES`, `WAIT_LIMIT_EXIT_RULES` and the rule of the "Version" section);
`NegativeControlTest` shows that a change to any of them is found. A case expects the numbers, the codes and the lines
the file gives, read out of it and worked out by the rule the file states, and drives the dispatcher on a scratch root
with a fake clock, so a code that drifts from its file fails the case that drives it. A wait that is given up takes no
real time, and a run that is granted is not started: the wrapper is a spy, as in `test_dispatcher_wait_limit`.

- `OptionCase`: where the option goes, what it takes, what a wrong one is refused with, and what does not give it.
- `GivingUpCase`: when a wait gives up at its limit, the line it prints and what it leaves, and what a grant is.
- `WhatItBoundsCase`: that the limit bounds the wait and nothing after it.
- `AttachCase`: the wait limit of a `drive attach`: its count over all its waits and the time between them, the
  seconds its lines say, its code and its bound.
- `VersionCase`: that a call with the option adds nothing to the state root.
"""

from __future__ import annotations

import json
import os
import re
from typing import Dict, Set, Tuple
from unittest import mock

from broker import protocol, runner
from broker.settings import Config
from broker.tests.support import EPOCH
from broker.tests.test_conformance import Docs
from broker.tests.test_dispatcher_attach import HOLDER, UDID
from broker.tests.test_dispatcher_wait_limit import WaitLimitCase, WrapperSpy

# The verbs that take the option, as the words of their command lines that come before it.
WAITING_VERBS: Tuple[Tuple[str, ...], ...] = (("run",), ("drive", "start"), ("drive", "attach"))


class ConformanceWaitLimitCase(WaitLimitCase):
    def option(self) -> str:
        return Docs.wait_limit_option()

    def gave_up(self, waited: int, reason: str = "") -> str:
        """The line of giving up, as the file gives it, for `waited` seconds and a reason: all the slots held, by default."""
        return Docs.gave_up_line().format(waited=waited, reason=reason or Docs.reason(1).format(slots=3))

    def timeout_code(self) -> int:
        return Docs.client_exit_code("the wait reached")

    def held_code(self) -> int:
        return Docs.client_exit_code("gave up waiting")

    def call(self, words: Tuple[str, ...], *limit: str) -> int:
        """`words`, then `limit` as the words of its wait limit, then what the verb needs to be granted at once."""
        needs = (UDID,) if words[-1] == protocol.DRIVE_ATTACH else ("--", "/bin/echo", "hi")
        self.forget_output()
        return self.main(*words, *limit, *needs)


class OptionCase(ConformanceWaitLimitCase):
    def test_the_least_and_the_most_the_file_gives_are_taken_by_each_verb_and_run_the_call(self) -> None:
        least, most = Docs.wait_limit_range()
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in WAITING_VERBS:
                for value in (least, most):
                    with self.subTest(verb=words, value=value):
                        before = len(spy.runs)
                        self.assertEqual(self.call(words, self.option(), str(value)), 0, self.err.getvalue())
                        self.assertEqual(len(spy.runs) - before, 0 if words[-1] == protocol.DRIVE_ATTACH else 1)
                        if words[-1] == protocol.DRIVE_ATTACH:
                            self.end_it()  # the lease of the first value is released, for the second to take over

    def test_a_value_beyond_the_range_the_file_gives_is_a_usage_error_that_makes_nothing(self) -> None:
        least, most = Docs.wait_limit_range()
        code = Docs.wait_limit_usage_code()
        self.assertEqual(code, Docs.client_exit_code("is not one the client takes"))
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in WAITING_VERBS:
                for value in (least - 1, most + 1):
                    with self.subTest(verb=words, value=value):
                        self.assertEqual(self.call(words, self.option(), str(value)), code)
                        self.assertEqual((self.out.getvalue(), self.records(), self.held()), ("", [], ()))
        self.assertEqual((spy.runs, self.starter.starts), ([], []))

    def test_a_value_not_written_with_the_digits_0_to_9_and_nothing_else_is_a_usage_error(self) -> None:
        code = Docs.wait_limit_usage_code()
        values = ("-5", "+5", "5.0", "1e1", "0x5", " 5", "5 ", "5s", "five", "", chr(0x0663), "5_0")
        for words in WAITING_VERBS:
            for value in values:
                with self.subTest(verb=words, value=value):
                    self.assertEqual(self.call(words, self.option(), value), code)
        self.assertEqual((self.records(), self.held(), self.starter.starts), ([], (), []))

    def test_an_option_with_no_value_is_a_usage_error(self) -> None:
        code = Docs.wait_limit_usage_code()
        for words in WAITING_VERBS:
            with self.subTest(verb=words):
                self.forget_output()
                self.assertEqual(self.main(*words, self.option()), code)

    def test_a_first_word_that_begins_with_the_option_and_an_equals_sign_is_a_usage_error_that_names_the_form(
        self,
    ) -> None:
        prefix, form, code = Docs.wait_limit_equals_prefix(), Docs.wait_limit_form(), Docs.wait_limit_usage_code()
        self.assertEqual(prefix, self.option() + "=")
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in WAITING_VERBS:
                with self.subTest(verb=words):
                    self.assertEqual(self.call(words, prefix + "5"), code)  # and the call is not the command's
                    self.assertIn(form, self.err_lines()[0])
                    self.assertEqual((self.out.getvalue(), self.records(), self.held()), ("", [], ()))
        self.assertEqual((spy.runs, self.starter.starts, self.clock.sleeps), ([], [], []))

    def test_a_usage_error_is_made_before_the_environment_is_read(self) -> None:
        other_family = os.path.join(self.dir, "another", "lock")
        env = {**self.env, protocol.FAMILY_VARIABLE: other_family, "SIM_LOCK_POLL": "1"}
        self.assertEqual(
            self.main("run", "--", "/bin/echo", "hi", env=env), Docs.client_exit_code("is not the state root's family")
        )  # the environment, read, would have refused the call
        for words in WAITING_VERBS:
            with self.subTest(verb=words):
                self.forget_output()
                self.assertEqual(self.main(*words, self.option(), "0", env=env), Docs.wait_limit_usage_code())
                self.assertFalse([line for line in self.err_lines() if "ignoring" in line], self.err_lines())

    def test_the_option_is_the_first_word_after_the_verb_and_a_later_one_is_the_commands_or_is_refused(self) -> None:
        option = self.option()
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("run", "--", option, "5"), 0)
            self.assertEqual(self.main("run", "/bin/echo", option, "5"), 0)
            self.assertEqual(self.main("drive", "start", "--", option, "5"), 0)
            self.assertEqual(self.main("drive", "start", "/bin/echo", option, "5"), 0)
        self.assertEqual(
            [command for command, _ in spy.runs],
            [(option, "5"), ("/bin/echo", option, "5"), (option, "5"), ("/bin/echo", option, "5")],
        )
        self.forget_output()
        self.assertEqual(self.main("drive", "attach", UDID, option, "5"), Docs.wait_limit_usage_code())

    def test_no_environment_variable_gives_the_limit_and_no_setting_of_the_configuration_gives_it(self) -> None:
        default = Docs.wait_limit_default()
        env = dict(self.env)
        for name in ("SIM_LOCK_TIMEOUT", "SIM_LOCK_WAIT_LIMIT", "CLAUDE_SIMULATORS_WAIT_LIMIT", "WAIT_LIMIT"):
            env[name] = "5"
        self.hold_every_slot_here()
        self.assertEqual(self.main("run", "--", "/bin/true", env=env), self.timeout_code())
        self.assertEqual(self.clock.now() - EPOCH, default)  # and not 5 seconds, nor 10
        settings = json.loads(Config.defaults(self.root, 12).to_json())
        refused = Docs.client_exit_code("cannot be read, written or used")
        for name in ("wait_limit", "wait_limit_seconds", "wait_seconds", "timeout_seconds"):
            with self.subTest(setting=name):
                self.write_configuration({**settings, name: 5})
                self.forget_output()
                self.assertEqual(self.main("status"), refused)
                self.assertIn(name, self.err.getvalue())
        self.assertEqual(self.main("configure", self.option(), "5"), Docs.wait_limit_usage_code())


class GivingUpCase(ConformanceWaitLimitCase):
    def test_a_wait_gives_up_after_the_first_failed_attempt_at_which_the_seconds_counted_have_reached_the_limit(self) -> None:
        poll = Docs.poll_seconds()
        self.hold_every_slot_here()
        for limit in (1, poll - 1, poll, poll + 1, 2 * poll + 5, 3 * poll):
            expected = -(-limit // poll) * poll  # the first multiple of the poll period that is at or past the limit
            with self.subTest(limit=limit):
                before = self.clock.now()
                self.assertEqual(self.call(("run",), self.option(), str(limit)), self.timeout_code())
                self.assertEqual(self.err_lines()[-1], self.gave_up(expected))
                self.assertEqual(self.clock.now() - before, expected)

    def test_a_call_that_gives_up_prints_the_line_of_the_file_leaves_a_dead_ticket_and_runs_nothing(self) -> None:
        self.hold_every_slot_here()
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in (("run",), ("drive", "start")):
                with self.subTest(verb=words):
                    self.assertEqual(self.call(words, self.option(), "25"), self.timeout_code())
                    self.assertEqual(self.err_lines()[-1], self.gave_up(30))
                    self.assertEqual((self.out.getvalue(), self.held()), ("", ()))
        self.assertEqual(spy.runs, [])
        self.assertEqual(self.live(), [False, False])  # the tickets the two calls made are let go, and so are dead

    def test_without_the_option_a_wait_lasts_the_seconds_the_file_gives_and_so_does_the_option_at_its_most(self) -> None:
        default = Docs.wait_limit_default()
        _, most = Docs.wait_limit_range()
        self.assertEqual(default, most)
        self.hold_every_slot_here()
        for limit in ((), (self.option(), str(most))):
            with self.subTest(limit=limit):
                before = self.clock.now()
                self.assertEqual(self.call(("run",), *limit), self.timeout_code())
                self.assertEqual(self.err_lines()[-1], self.gave_up(default))
                self.assertEqual(self.clock.now() - before, default)

    def test_an_attempt_that_takes_a_slot_is_a_grant_at_the_second_that_reaches_the_limit_and_the_call_goes_on(self) -> None:
        poll = Docs.poll_seconds()
        self.hold_every_slot_here()
        self.clock.on_sleep = lambda sleeps: self.free_a_slot_here(0) if sleeps == 2 else None
        spy = WrapperSpy(status=7)
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.call(("run",), self.option(), str(2 * poll)), 7)  # the limit is reached at the third attempt
        self.assertEqual(len(spy.runs), 1)
        self.assertFalse([line for line in self.err_lines() if "gave up" in line], self.err_lines())


class WhatItBoundsCase(ConformanceWaitLimitCase):
    def test_a_command_that_is_granted_its_slot_runs_to_the_run_limit_whatever_the_wait_limit_is(self) -> None:
        run_limit, grace = Docs.default("RUN_LIMIT_SECONDS"), Docs.default("KILL_GRACE_SECONDS")
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in (("run",), ("drive", "start")):
                self.assertEqual(self.call(words, self.option(), "5"), 0)
        self.assertEqual(len(spy.runs), 2)
        for _, limits in spy.runs:
            self.assertEqual((limits.run_limit_seconds, limits.kill_grace_seconds), (run_limit, grace))

    def test_the_boot_of_an_attach_runs_to_its_own_limit_whatever_the_wait_limit_is(self) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.call(("drive", "attach"), self.option(), "5"), 0)
        ((_, limits),) = spy.runs
        self.assertEqual(
            (limits.run_limit_seconds, limits.kill_grace_seconds),
            (Docs.attach_boot_seconds(), Docs.default("KILL_GRACE_SECONDS")),
        )


class AttachCase(ConformanceWaitLimitCase):
    def test_an_attach_counts_the_limit_from_its_first_attempt_over_all_its_waits(self) -> None:
        poll = Docs.poll_seconds()
        limit = 6 * poll  # the first wait ends at the third attempt, which began at two poll periods
        self.assertEqual(self.attach_that_waits_twice(limit), self.held_code())
        self.assertEqual(self.clock.now() - EPOCH, limit)  # and not the whole limit again, after the first wait
        held = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=EPOCH + 2 * poll + 100)
        self.assertEqual(self.err_lines()[-1], self.gave_up(limit, held))

    def test_an_attach_whose_second_round_waits_for_a_slot_gives_up_at_the_limit_of_the_call_with_the_code_of_the_timeout(
        self,
    ) -> None:
        poll = Docs.poll_seconds()
        limit = 4 * poll + poll // 2  # the first round ends at two poll periods, and the second reads at every poll
        ends = -(-limit // poll) * poll  # the first multiple of the poll period that is at or past the limit
        self.assertEqual(self.attach_whose_second_round_waits_for_a_slot(limit), self.timeout_code())
        self.assertEqual(self.err_lines()[-1], self.gave_up(ends))
        self.assertEqual(self.clock.now() - EPOCH, ends)  # and not the whole limit again, after the first round
        self.assertEqual((self.held(), self.out.getvalue(), self.live()), ((), "", [False, False]))

    def test_the_time_between_two_waits_counts_against_the_limit_and_the_next_wait_gives_up_at_its_first_failed_attempt(
        self,
    ) -> None:
        boot = Docs.attach_boot_seconds()  # the most a boot takes, which is the time between the two waits here
        self.assertEqual(self.attach_whose_boot_finds_the_device_held(boot // 2, boot), self.held_code())
        held = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=EPOCH + boot + 1000)
        self.assertEqual(self.err_lines()[-1], self.gave_up(boot, held))
        self.assertEqual((self.clock.now() - EPOCH, self.clock.sleeps), (boot, []))  # no wait went on

    def test_the_line_of_a_repeat_in_a_second_wait_says_the_seconds_counted_from_the_first_attempt_of_the_call(
        self,
    ) -> None:
        poll, repeat = Docs.poll_seconds(), Docs.default("STATUS_SECONDS")
        earlier = 2 * poll  # the first wait ends at the third attempt, which began at two poll periods
        limit = earlier + repeat + 2 * poll  # the second wait reads at every poll, and its first mark is at `repeat`
        self.assertEqual(self.attach_that_waits_twice(limit, seconds=10 * repeat), self.held_code())
        held = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=EPOCH + earlier + 10 * repeat)
        self.assertEqual(
            self.err_lines()[-2:],
            [Docs.repeat_line().format(waited=earlier + repeat, reason=held), self.gave_up(limit, held)],
        )

    def test_an_attach_ends_its_wait_at_the_first_of_the_limit_and_the_bound_that_it_has(self) -> None:
        bound = Docs.attach_bound_seconds()
        deadline = 100
        for limit, ends in ((25, 30), (deadline + bound + 500, deadline + bound)):
            with self.subTest(limit=limit):
                self.hold_the_device(seconds=deadline)
                before = self.clock.now()
                self.assertEqual(self.attach_within(limit), self.held_code())
                self.assertEqual(self.clock.now() - before, ends)
                self.assertEqual((self.held()[0].session, self.out.getvalue()), (HOLDER, ""))
                self.store().clear(self.held()[0])
                self.forget_output()

    def test_an_attach_that_gives_up_at_its_limit_exits_with_the_code_of_a_held_simulator_and_leases_nothing(self) -> None:
        held = Docs.client_reason("a lease keeps").format(session=HOLDER, deadline=EPOCH + 100)
        self.hold_the_device(seconds=100)
        self.assertEqual(self.attach_within(25), self.held_code())
        self.assertEqual(self.err_lines()[-1], self.gave_up(30, held))
        self.assertEqual([lease.session for lease in self.held()], [HOLDER])  # the one that was there, and no other
        self.assertEqual((self.out.getvalue(), self.live()), ("", [False]))

    def test_an_attach_that_gives_up_at_its_limit_with_the_simulator_free_exits_with_the_code_of_the_timeout(self) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.hold_every_slot_here()
        self.assertEqual(self.attach_within(25), self.timeout_code())
        self.assertEqual(self.err_lines()[-1], self.gave_up(30))
        self.assertEqual((self.held(), self.out.getvalue(), self.live()), ((), "", [False]))

    def test_an_attempt_that_clears_a_ticket_that_needs_no_slot_is_a_grant_at_the_second_that_reaches_the_limit(self) -> None:
        poll = Docs.poll_seconds()
        lease = self.hold_the_device(seconds=100)
        self.clock.on_sleep = lambda sleeps: self.assertTrue(self.store().clear(lease)) if sleeps == 2 else None
        self.assertEqual(self.attach_within(2 * poll, session="second"), 0)  # the limit is reached at the third attempt
        self.assertEqual([held.session for held in self.held()], ["second"])


class VersionCase(ConformanceWaitLimitCase):
    def shapes(self) -> Dict[str, Set[Tuple[str, ...]]]:
        """The files of the state root by their paths, a ticket's identifier made `<id>`, each with the keys of the JSON
        object it holds; the keys that each path has in all its files."""
        found: Dict[str, Set[Tuple[str, ...]]] = {}
        for directory, _, names in os.walk(self.root):
            for name in names:
                path = os.path.join(directory, name)
                keys: Tuple[str, ...] = ()
                if name.endswith(".json"):
                    with open(path, encoding="utf-8") as handle:
                        keys = tuple(sorted(json.load(handle)))
                shown = re.sub(r"[0-9a-f]{12}", "<id>", os.path.relpath(path, self.root))
                found.setdefault(shown, set()).add(keys)
        return found

    def test_a_call_with_the_option_adds_no_file_and_no_field_to_the_state_root(self) -> None:
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            for words in WAITING_VERBS:
                with self.subTest(verb=words):
                    self.assertEqual(self.call(words), 0, self.err.getvalue())
                    if words[-1] == protocol.DRIVE_ATTACH:
                        self.end_it()
                    without = self.shapes()
                    self.assertEqual(self.call(words, self.option(), "5"), 0, self.err.getvalue())
                    self.assertEqual(self.shapes(), without)
                    if words[-1] == protocol.DRIVE_ATTACH:
                        self.end_it()
