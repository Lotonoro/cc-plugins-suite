"""Tests for the wait limit of `run`, `drive start` and `drive attach`: the option `--wait-limit SECONDS`, as a client
runs it, through the dispatcher on a scratch state root and a fake clock.

A wait that is given up takes no real time, since the clock is the test's, and a slot that stays held is a flock of the
test's own. A run that is granted its slot is not started: the wrapper is a spy that notes the limits it was handed,
so what the limit does not bound is shown without a process, and these tests run anywhere. The same option given to
a real client is in `test_wait_limit_process`, and what `PROTOCOL.md` says of it in `test_conformance_wait_limit`.

- `CommandLineTest`: what the option takes, and the usage error that a wrong one is refused with.
- `GiveUpTest`: a `run` and a `drive start` whose slot stays held, at their limit.
- `AttachTest`: a `drive attach` that waits for a holder or for a slot, how its limit and its bound combine, and how
  its limit counts over its waits and the time between them.
- `OnlyTheWaitTest`: that the limit is the wait's, and not the run limit of a command nor the limit of a boot.
"""

from __future__ import annotations

import builtins
import fcntl
import os
from typing import List, Mapping, Optional, Sequence, Tuple, Union
from unittest import mock

from broker import dispatcher, protocol, runner
from broker.dispatcher import USAGE
from broker.runner import RunLimits
from broker.stateroot import open_root
from broker.tests.programs import LEAVE_A_MARK
from broker.tests.support import EPOCH
from broker.tests.test_dispatcher_attach import HOLDER, UDID, AttachCase
from broker.tests.test_dispatcher_drive import DriveVerbCase

# What a limit out of its range, or that is not a whole number of seconds, is refused with, and what a limit with no
# value is.
REFUSED = "sim-lock: --wait-limit takes a whole number of seconds from 1 to 3600, not {value}"
NO_VALUE = "sim-lock: --wait-limit needs a number of seconds"
# What a first word that begins with the option and an equals sign, as `--wait-limit=5` does, is refused with: it is
# neither the option nor the command, and the line names the form to write.
EQUALS_REFUSED = (
    "sim-lock: {word} is not the form of the option: write --wait-limit SECONDS, with the number as a word of its own"
)
# The three verbs that take the option, as the words that name each, and the refusal each makes of a command line that
# has the option and nothing else: the one that a command line meets once the option itself is taken.
VERBS: Tuple[Tuple[Tuple[str, ...], str], ...] = (
    (("run",), "sim-lock: run needs a command"),
    (("drive", "start"), "sim-lock: drive start needs a command"),
    (("drive", "attach"), "sim-lock: drive attach takes the identifier or the name of one simulator"),
)
ALL_HELD = "all 3 run slots are held"


def an_int_that_refuses_more_than_4300_digits(text: Union[str, int], *base: int) -> int:
    """`int` as CPython 3.11 reads a string, and the later releases of 3.9 and 3.10: more than 4300 digits are a
    ValueError, which no dispatcher catches. The Python that the check runs on a Mac is 3.9.6, which has no such limit,
    so a test that is to bite there gives the dispatcher this one."""
    if isinstance(text, str) and len(text) > 4300:
        raise ValueError("Exceeds the limit (4300 digits) for integer string conversion")
    return builtins.int(text, *base)


class WrapperSpy:
    """Stands in for the wrapper: notes the command and the limits of each run it is asked to make, and ends it with
    a status of its choosing."""

    def __init__(self, status: int = 0) -> None:
        self.status = status
        self.runs: List[Tuple[Tuple[str, ...], RunLimits]] = []

    def __call__(
        self,
        held: Sequence[int],
        command: Sequence[str],
        limits: RunLimits,
        python: str = "",
        environment: Optional[Mapping[str, str]] = None,
    ) -> int:
        self.runs.append((tuple(command), limits))
        return self.status


class WaitLimitCase(AttachCase):
    """A configured root with a simulator that is booted, and the means to hold its slots from the test."""

    def hold_every_slot_here(self) -> None:
        """Every slot held by this process, through a descriptor of its own, until the test ends or frees it."""
        os.makedirs(os.path.dirname(self.family), exist_ok=True)
        self.slot_descriptors: List[Optional[int]] = []
        for slot in range(3):
            path = self.family if slot == 0 else f"{self.family}.{slot}"
            fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.slot_descriptors.append(fd)
        self.addCleanup(self.free_every_slot_here)

    def free_a_slot_here(self, slot: int) -> None:
        """Lets go of one slot that `hold_every_slot_here` took."""
        fd = self.slot_descriptors[slot]
        assert fd is not None, f"slot {slot} is free already"
        os.close(fd)
        self.slot_descriptors[slot] = None

    def free_every_slot_here(self) -> None:
        for slot, fd in enumerate(self.slot_descriptors):
            if fd is not None:
                self.free_a_slot_here(slot)

    def live(self) -> List[bool]:
        """Whether each ticket of the root is alive."""
        return [seen.alive for seen in open_root(self.root, 12).tickets().scan()]

    def attach_within(self, limit: int, session: str = "") -> int:
        """An attach of the simulator, with `limit` as its wait limit."""
        env = dict(self.env)
        if session:
            env[protocol.SESSION_VARIABLE] = session
        return self.main("drive", "attach", "--wait-limit", str(limit), UDID, env=env)

    def attach_that_waits_twice(self, limit: int, seconds: int = 100) -> int:
        """An attach of the simulator that waits twice, and its exit status.

        The device is held by a session's lease, which lets go of it at 20 seconds. At the look-up that follows,
        another session's lease is made on it, which runs `seconds` from then and so is in the way of the attach:
        its second wait begins at 20 seconds, and it has the limit's seconds that are left. The first session's lease
        runs `seconds` from the start.
        """
        first = self.hold_the_device(seconds=seconds)
        lists: List[int] = []

        def another_session_leases_it() -> None:
            lists.append(1)
            if len(lists) == 2:  # the look-up after the first wait, which the take-over follows
                self.hold_the_device(seconds=seconds)

        def first_session_lets_go(sleeps: int) -> None:
            if sleeps == 2:  # at 20 seconds
                self.assertTrue(self.store().clear(first))

        self.sims.during_list = another_session_leases_it
        self.clock.on_sleep = first_session_lets_go
        return self.attach_within(limit, session="second")

    def attach_whose_second_round_waits_for_a_slot(self, limit: int) -> int:
        """An attach of the simulator whose first round waits for a holder and whose second waits for a slot, and its
        exit status.

        The device is held by a session's lease, which lets go of it at 20 seconds, and the device is shut down by
        then, as a sweep that ended the lease would have left it: the attach needs a slot to boot it, and every slot is
        held, so its second round begins at 20 seconds and waits for one.
        """
        first = self.hold_the_device(seconds=100)
        self.hold_every_slot_here()

        def first_session_lets_go_and_a_sweep_shuts_the_device_down(sleeps: int) -> None:
            if sleeps == 2:  # at 20 seconds
                self.assertTrue(self.store().clear(first))
                self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)

        self.clock.on_sleep = first_session_lets_go_and_a_sweep_shuts_the_device_down
        return self.attach_within(limit)

    def attach_whose_boot_finds_the_device_held(self, limit: int, boot_seconds: int) -> int:
        """An attach of the simulator that is shut down, whose boot takes `boot_seconds`, and its exit status.

        The device is leased by another session while it boots, which leaves it booted: the attach's lease is in the
        way, and its second round waits for the other session's. The boot takes the seconds of the clock and a sample
        of the CPU takes none, so the attach has used `boot_seconds` of its limit when the second round begins, with
        no wait having gone on in the meantime.
        """
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.machine.sample_seconds = 0

        def boot(
            held: Sequence[int],
            command: Sequence[str],
            limits: RunLimits,
            python: str = "",
            environment: Optional[Mapping[str, str]] = None,
        ) -> int:
            self.clock.advance(boot_seconds)
            self.hold_the_device(seconds=1000)
            self.sims.set_state(UDID, protocol.STATE_BOOTED)
            return 0

        with mock.patch.object(runner, "run_in_wrapper", boot):
            return self.attach_within(limit, session="second")


class CommandLineTest(DriveVerbCase):
    """No state root is configured here, so that a command line that is refused is seen to make nothing."""

    def assert_refused_with(self, argv: Sequence[str], line: str) -> None:
        self.forget_output()
        self.assertEqual(self.main(*argv), 64, argv)
        self.assertEqual(self.err_lines()[0], line)

    def test_a_limit_of_1_and_one_of_3600_are_taken_and_one_of_0_and_one_of_3601_are_refused(self) -> None:
        for words, missing in VERBS:
            for value in ("1", "3600"):
                with self.subTest(verb=words, value=value):
                    self.assert_refused_with([*words, "--wait-limit", value], missing)  # the option was taken
            for value in ("0", "3601"):
                with self.subTest(verb=words, value=value):
                    self.assert_refused_with([*words, "--wait-limit", value], REFUSED.format(value=repr(value)))

    def test_a_value_that_is_not_a_whole_number_written_with_the_digits_0_to_9_is_refused(self) -> None:
        values = (
            "-1", "+5", "5.0", "1e2", "0x10", "", " 5", "5 ", "5\n", "5s", "five", "--", chr(0x0663), chr(0xFF11) + chr(0xFF12),
            "1_0", "99999999999999999999",
        )  # fmt: skip
        for words, _ in VERBS:
            for value in values:
                with self.subTest(verb=words, value=value):
                    self.assert_refused_with([*words, "--wait-limit", value], REFUSED.format(value=repr(value)))

    def test_a_value_of_more_digits_than_int_reads_is_refused_as_any_number_out_of_range_is(self) -> None:
        value = "9" * 5000
        with mock.patch.object(dispatcher, "int", an_int_that_refuses_more_than_4300_digits, create=True):
            for words, _ in VERBS:
                with self.subTest(verb=words):
                    self.assert_refused_with([*words, "--wait-limit", value], REFUSED.format(value=repr(value)))

    def test_a_value_padded_with_more_zeros_than_int_reads_is_the_number_it_writes(self) -> None:
        with mock.patch.object(dispatcher, "int", an_int_that_refuses_more_than_4300_digits, create=True):
            for words, missing in VERBS:
                with self.subTest(verb=words):
                    self.assert_refused_with([*words, "--wait-limit", "0" * 5000 + "5"], missing)  # taken as 5

    def test_a_limit_with_no_value_is_refused(self) -> None:
        for words, _ in VERBS:
            with self.subTest(verb=words):
                self.assert_refused_with([*words, "--wait-limit"], NO_VALUE)

    def test_a_first_word_that_begins_with_the_option_and_an_equals_sign_is_refused_with_the_form_to_write(self) -> None:
        for words, _ in VERBS:
            needs = (UDID,) if words[-1] == protocol.DRIVE_ATTACH else ("/bin/true",)
            for word in ("--wait-limit=5", "--wait-limit=", "--wait-limit=3601", "--wait-limit=--"):
                for rest in ((), needs):
                    with self.subTest(verb=words, word=word, rest=rest):
                        self.assert_refused_with([*words, word, *rest], EQUALS_REFUSED.format(word=repr(word)))
        self.assertFalse(os.path.exists(self.root))
        self.assertEqual((self.starter.starts, self.sims.calls, self.out.getvalue(), self.clock.sleeps), ([], [], "", []))

    def test_a_refused_limit_is_refused_before_the_environment_is_read_and_makes_nothing(self) -> None:
        env = {protocol.STATE_ROOT_SETTING: self.root, "SIM_LOCK_POLL": "1"}
        for words, _ in VERBS:
            with self.subTest(verb=words):
                self.forget_output()
                self.assertEqual(self.main(*words, "--wait-limit", "0", env=env), 64)
                self.assertEqual(self.err_lines()[0], REFUSED.format(value="'0'"))  # and no line of the ignored variable
        self.assertFalse(os.path.exists(self.root))
        self.assertEqual((self.starter.starts, self.sims.calls, self.out.getvalue()), ([], [], ""))

    def test_no_other_verb_takes_the_option(self) -> None:
        for argv in (
            ["status", "--wait-limit", "5"],
            ["sweep", "--wait-limit", "5"],
            ["configure", "--wait-limit", "5"],
            ["drive", "renew", "--wait-limit", "5", "a-lease"],
            ["drive", "end", "--wait-limit", "5", "a-lease"],
        ):
            with self.subTest(argv=argv):
                self.forget_output()
                self.assertEqual(self.main(*argv), 64)
        self.assertFalse(os.path.exists(self.root))

    def test_an_attach_takes_the_option_before_its_device_and_not_after_it(self) -> None:
        self.assert_refused_with(
            ["drive", "attach", UDID, "--wait-limit", "5"],
            "sim-lock: drive attach takes the identifier or the name of one simulator",
        )

    def test_the_usage_gives_the_option_to_the_three_verbs_and_says_what_it_takes_and_what_it_does(self) -> None:
        for line in (
            "broker run [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]",
            "broker drive start [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]",
            "broker drive attach [--wait-limit SECONDS] DEVICE",
        ):
            self.assertIn(line, USAGE)
        text = " ".join(USAGE.split())
        self.assertIn("--wait-limit SECONDS", text.split("The state root is")[0].split("broker help")[1])
        self.assertIn("from 1 to 3600", text)
        self.assertIn("its number is the next word, as in --wait-limit 30 and not --wait-limit=30.", text)


class GiveUpTest(WaitLimitCase):
    """A run and a drive start whose slot stays held end their wait at their limit."""

    def test_a_run_whose_slot_stays_held_gives_up_at_its_limit_exits_75_and_runs_nothing(self) -> None:
        self.hold_every_slot_here()
        mark = os.path.join(self.dir, "mark")
        status = self.main("run", "--wait-limit", "25", "--", *self.python(LEAVE_A_MARK, "ran", mark))
        self.assertEqual(status, 75)
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 30s: {ALL_HELD}")
        self.assertEqual(self.clock.now() - EPOCH, 30)
        self.assertFalse(os.path.exists(mark), "the command ran")
        self.assertFalse(os.path.exists(self.scratch_parent), "a directory was made for a run that never started")
        self.assertEqual((self.out.getvalue(), self.live()), ("", [False]))

    def test_a_limit_ends_the_wait_at_the_first_reading_at_or_past_it(self) -> None:
        self.hold_every_slot_here()
        for limit, shown in ((1, 10), (10, 10), (11, 20), (20, 20), (21, 30)):
            with self.subTest(limit=limit):
                self.forget_output()
                self.assertEqual(self.main("run", "--wait-limit", str(limit), "--", "/bin/true"), 75)
                self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after {shown}s: {ALL_HELD}")

    def test_a_slot_that_frees_at_the_attempt_that_reaches_the_limit_is_a_grant_and_the_command_runs(self) -> None:
        self.hold_every_slot_here()
        self.clock.on_sleep = lambda sleeps: self.free_a_slot_here(0) if sleeps == 2 else None  # at 20 seconds
        spy = WrapperSpy(status=7)
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("run", "--wait-limit", "20", "--", "/bin/echo", "hi"), 7)
        self.assertEqual([command for command, _ in spy.runs], [("/bin/echo", "hi")])
        self.assertEqual(self.clock.sleeps, [10, 10])  # the third attempt, which began at 20 seconds, was the grant
        self.assertFalse([line for line in self.err_lines() if "gave up" in line], self.err_lines())

    def test_without_the_option_a_run_waits_3600_seconds_and_gives_up_as_it_always_did(self) -> None:
        self.hold_every_slot_here()
        self.assertEqual(self.main("run", "--", "/bin/true"), 75)
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 3600s: {ALL_HELD}")
        self.assertEqual(self.clock.now() - EPOCH, 3600)

    def test_a_drive_start_whose_slot_stays_held_gives_up_the_same_and_makes_no_lease(self) -> None:
        self.hold_every_slot_here()
        mark = os.path.join(self.dir, "mark")
        for dashes in (["--"], []):
            with self.subTest(dashes=dashes):
                self.forget_output()
                command = self.python(LEAVE_A_MARK, "ran", mark)
                self.assertEqual(self.main("drive", "start", "--wait-limit", "25", *dashes, *command), 75)
                self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 30s: {ALL_HELD}")
                self.assertEqual((self.held(), self.out.getvalue()), ((), ""))
        self.assertFalse(os.path.exists(mark), "the command ran")
        self.assertEqual(self.live(), [False, False])


class AttachTest(WaitLimitCase):
    """An attach waits for a holder, or for a slot, and ends the wait at the first of its limit and its bound."""

    def test_an_attach_that_waits_for_a_lease_gives_up_at_its_limit_exits_92_and_leases_nothing(self) -> None:
        self.hold_the_device(seconds=600)
        self.assertEqual(self.attach_within(25), 92)
        held = f"the device is held by session {HOLDER} until {EPOCH + 600}"
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 30s: {held}")
        self.assertEqual(self.clock.now() - EPOCH, 30)
        (kept,) = self.held()
        self.assertEqual(kept.session, HOLDER)
        self.assertEqual((self.out.getvalue(), self.live()), ("", [False]))

    def test_an_attach_that_waits_for_a_simulator_a_ticket_is_booting_gives_up_at_its_limit_exits_92(self) -> None:
        self.another_session_is_booting_the_device()
        self.assertEqual(self.attach_within(25, session="second"), 92)
        booting = f"the device is held by session {HOLDER}, which is booting it"
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 30s: {booting}")
        self.assertEqual(sorted(self.live()), [False, True])  # the ticket that boots it lives, the attach's does not
        self.assertEqual((self.held(), self.out.getvalue()), ((), ""))

    def test_an_attach_that_waits_for_a_slot_with_the_simulator_free_gives_up_at_its_limit_exits_75(self) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        self.hold_every_slot_here()
        self.assertEqual(self.attach_within(25), 75)
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 30s: {ALL_HELD}")
        self.assertEqual((self.held(), self.out.getvalue(), self.live()), ((), "", [False]))

    def test_a_limit_that_is_longer_than_the_bound_of_the_lease_moves_the_bound_nowhere(self) -> None:
        self.hold_the_device(seconds=100)
        self.assertEqual(self.attach_within(1000), 92)
        ended = "the lease on the device has ended, and a sweep has not carried out its end"
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 160s: {ended}")  # the deadline, and one sweep
        self.assertEqual(self.clock.now() - EPOCH, 160)

    def test_the_limit_is_counted_from_the_first_attempt_over_the_waits_of_an_attach(self) -> None:
        self.assertEqual(self.attach_that_waits_twice(60), 92)
        self.assertEqual(self.clock.now() - EPOCH, 60)  # the second wait had 40 seconds of the limit to run
        held = f"the device is held by session {HOLDER} until {EPOCH + 120}"
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 60s: {held}")

    def test_the_second_round_of_an_attach_that_waits_for_a_slot_gives_up_at_the_limit_of_the_call_and_exits_75(
        self,
    ) -> None:
        self.assertEqual(self.attach_whose_second_round_waits_for_a_slot(45), 75)
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 50s: {ALL_HELD}")
        self.assertEqual(self.clock.now() - EPOCH, 50)  # the second round had 25 seconds of the limit to run, not 45
        self.assertEqual(self.clock.sleeps, [10] * 5)  # two in the first round and three in the second
        self.assertEqual((self.held(), self.out.getvalue(), self.live()), ((), "", [False, False]))

    def test_the_time_a_boot_takes_before_the_attach_waits_again_counts_against_the_limit(self) -> None:
        self.assertEqual(self.attach_whose_boot_finds_the_device_held(limit=60, boot_seconds=120), 92)
        held = f"the device is held by session {HOLDER} until {EPOCH + 120 + 1000}"
        self.assertEqual(self.err_lines()[-1], f"sim-lock: gave up after 120s: {held}")
        self.assertEqual((self.clock.now() - EPOCH, self.clock.sleeps), (120, []))  # at the second round's first attempt

    def test_a_repeat_in_the_second_wait_of_an_attach_says_the_seconds_of_the_call_as_the_line_of_giving_up_does(
        self,
    ) -> None:
        self.assertEqual(self.attach_that_waits_twice(400, seconds=1000), 92)
        held = f"the device is held by session {HOLDER} until {EPOCH + 1020}"
        self.assertEqual(
            [line for line in self.err_lines() if "still waiting" in line or "gave up" in line],
            [f"sim-lock: still waiting after 320s: {held}", f"sim-lock: gave up after 400s: {held}"],
        )


class OnlyTheWaitTest(WaitLimitCase):
    """The limit ends the wait for a grant, and nothing after it: a command runs to its run limit, and a boot to its own."""

    def test_the_command_of_a_run_that_is_granted_runs_to_the_run_limit_whatever_the_wait_limit_is(self) -> None:
        spy = WrapperSpy(status=7)
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("run", "--wait-limit", "5", "--", "/bin/echo", "hi"), 7)
        ((command, limits),) = spy.runs
        self.assertEqual(command, ("/bin/echo", "hi"))
        self.assertEqual((limits.run_limit_seconds, limits.kill_grace_seconds), (3600, 10))

    def test_the_command_of_a_drive_start_that_is_granted_runs_to_the_run_limit_whatever_the_wait_limit_is(self) -> None:
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("drive", "start", "--wait-limit", "5", "--", "/bin/echo", "hi"), 0)
        ((command, limits),) = spy.runs
        self.assertEqual(command, ("/bin/echo", "hi"))
        self.assertEqual((limits.run_limit_seconds, limits.kill_grace_seconds), (3600, 10))
        self.assertEqual(len(self.held()), 1)  # the start made its lease

    def test_the_boot_of_an_attach_that_is_granted_runs_to_the_limit_of_a_boot_whatever_the_wait_limit_is(self) -> None:
        self.sims.set_state(UDID, protocol.STATE_SHUTDOWN)
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.attach_within(5), 0)
        ((_, limits),) = spy.runs
        self.assertEqual((limits.run_limit_seconds, limits.kill_grace_seconds), (120, 10))
        (lease,) = self.held()
        self.assertEqual(lease.device, UDID)

    def test_words_after_the_option_and_the_dashes_are_the_command_and_so_are_an_options_after_the_command(self) -> None:
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("run", "/bin/echo", "--wait-limit", "5"), 0)
            self.assertEqual(self.main("run", "--", "--wait-limit", "5"), 0)
            self.assertEqual(self.main("run", "--wait-limit", "9", "--", "--wait-limit", "5"), 0)
        self.assertEqual(
            [command for command, _ in spy.runs],
            [("/bin/echo", "--wait-limit", "5"), ("--wait-limit", "5"), ("--wait-limit", "5")],
        )

    def test_a_word_that_begins_with_the_option_and_an_equals_sign_is_the_command_after_the_dashes_and_after_its_first_word(
        self,
    ) -> None:
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.main("run", "/bin/echo", "--wait-limit=5"), 0)
            self.assertEqual(self.main("run", "--", "--wait-limit=5"), 0)
            self.assertEqual(self.main("run", "--wait-limit", "9", "--", "--wait-limit=5"), 0)
            self.assertEqual(self.main("drive", "start", "--", "--wait-limit=5"), 0)
        self.assertEqual(
            [command for command, _ in spy.runs],
            [("/bin/echo", "--wait-limit=5"), ("--wait-limit=5",), ("--wait-limit=5",), ("--wait-limit=5",)],
        )
