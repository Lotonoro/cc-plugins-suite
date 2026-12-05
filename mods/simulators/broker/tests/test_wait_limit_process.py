"""Process tests of the wait limit: a real client, `python -m broker.dispatcher`, on a scratch state root.

As in `test_sweep_process`, each test starts the real client in an environment whose path has the stand-ins for
`xcrun` and `ps` first, and the sweep that the client starts is waited for before the test ends. A client that has
not ended in `BOUND` seconds is killed and the test fails with a message that says so, whatever the option did: a
wait limit that is ignored makes a client wait an hour, and must not make a test do so.

A real client sleeps ten seconds between two attempts, and the limit cannot be less than a second, so a wait that the
client gave up at its second attempt would take ten. The wait given up here is one whose first attempt is the one that
passes the limit: a root whose configuration asks for more idle CPU than there is, so that the run's first attempt takes
the CPU sample, which the real `iostat` takes a second over, and the reading after it is past a limit of one second.
How the limit ends a wait at each of the readings, and in each verb, is in `test_dispatcher_wait_limit`.

A run that gives up keeps the place of its ticket, and the run that follows it takes the place: one test shows that on
real clients, on the real clock. What a place is, and when a ticket takes one, is in `test_keep_place` and in
`test_conformance_places`.
"""

from __future__ import annotations

import os
import re
import subprocess
from typing import Dict, Optional

from broker import protocol
from broker.stateroot import open_root
from broker.tests.support import sweeps_started_in, wait_for_the_sweeps_of
from broker.tests.test_sweep_process import ON_MACOS, SweepProcessCase

# A command that leaves a mark, by which a test sees that it ran. `$MARKS` is the test's directory.
LEAVES_A_MARK = ': > "$MARKS/ran"'
# The seconds a client has to end in. It ends in about two, or in about twelve when the CPU sample is too quick to pass
# the limit and the client sleeps once; the rest is the room that a loaded machine needs.
BOUND = 60


class WaitLimitProcessTest(SweepProcessCase):
    def make_the_cpu_too_busy_for_any_run(self) -> None:
        """Configures the root so that a run needs 999 percent of idle CPU, which no machine has."""
        done = self.client("configure", "--slots", "3", "--min-idle-percent", "999", "--settle-seconds", "0")
        self.assertEqual((done.returncode, done.stderr), (0, ""))

    def client_that_ends(self, *argv: str, env: Optional[Dict[str, str]] = None) -> "subprocess.CompletedProcess[str]":
        """The client's end, or a failure of the test when it has not ended in `BOUND` seconds."""
        try:
            return self.client(*argv, env=env, timeout=BOUND)
        except subprocess.TimeoutExpired:
            self.fail(f"the client was still waiting after {BOUND} seconds: its wait limit did not end its wait")

    # The run's CPU sample is the real macOS iostat's. Elsewhere the run is not refused, so it starts and reaches the
    # wrapper's kqueue, which only macOS has.
    @ON_MACOS
    def test_a_run_gives_up_at_its_wait_limit_with_75_and_the_line_and_runs_nothing_and_leaves_no_live_ticket(
        self,
    ) -> None:
        self.make_the_cpu_too_busy_for_any_run()
        done = self.client_that_ends("run", "--wait-limit", "1", "--", "/bin/sh", "-c", LEAVES_A_MARK, self.dir)
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual(done.returncode, 75, done.stderr)
        given_up = re.fullmatch(
            r"sim-lock: gave up after ([0-9]+)s: the CPU is [0-9]+% idle and a run needs 999%",
            done.stderr.splitlines()[-1],
        )
        self.assertIsNotNone(given_up, done.stderr)
        assert given_up is not None
        self.assertGreaterEqual(int(given_up.group(1)), 1)
        self.assertEqual(done.stdout, "")
        self.assertFalse(os.path.exists(self.path("ran")), "the command ran")
        self.assertEqual([seen for seen in open_root(self.root, 12).tickets().scan() if seen.alive], [])
        self.assertEqual([self.slot_is_held(slot) for slot in range(3)], [False, False, False])

    def a_run_that_gives_up(self) -> int:
        """A run of the session `a-session` that gives up at a wait limit of a second: the seconds it says it waited."""
        done = self.client_that_ends(
            "run", "--wait-limit", "1", "--", "/bin/sh", "-c", LEAVES_A_MARK, self.dir, env={protocol.SESSION_VARIABLE: "a-session"}
        )
        wait_for_the_sweeps_of(self, self.root, within=30.0)
        self.assertEqual(done.returncode, 75, done.stderr)
        waited = re.fullmatch(r"sim-lock: gave up after ([0-9]+)s: .*", done.stderr.splitlines()[-1])
        assert waited is not None, done.stderr
        return int(waited.group(1))

    @ON_MACOS
    def test_a_run_that_gave_up_keeps_a_place_that_the_run_that_follows_it_takes_with_its_arrival(self) -> None:
        self.make_the_cpu_too_busy_for_any_run()
        waited = self.a_run_that_gives_up()
        (kept,) = open_root(self.root, 12).places().read()
        self.assertEqual((kept.session, kept.klass, kept.kind), ("a-session", "batch", "test"))
        # It is kept for 120 seconds from the second the call gave up: the seconds it waited after its ticket was made,
        # give or take the second that the ticket was made in.
        self.assertIn(kept.until - kept.arrived, (waited + 120, waited + 121))
        self.a_run_that_gives_up()
        (again,) = open_root(self.root, 12).places().read()
        self.assertEqual(again.arrived, kept.arrived, "the ticket of the second call did not take the arrival of the place")
        self.assertGreater(again.until, kept.until)
        self.assertFalse(os.path.exists(self.path("ran")), "the command ran")

    def test_a_limit_out_of_range_is_refused_with_64_before_a_ticket_or_a_sweep_is_made(self) -> None:
        for value in ("0", "3601"):
            with self.subTest(value=value):
                done = self.client_that_ends("run", "--wait-limit", value, "--", "/bin/sh", "-c", LEAVES_A_MARK, self.dir)
                self.assertEqual(done.returncode, 64, done.stderr)
                self.assertEqual(
                    done.stderr.splitlines()[0],
                    f"sim-lock: --wait-limit takes a whole number of seconds from 1 to 3600, not '{value}'",
                )
                self.assertEqual((done.stdout, self.records(), sweeps_started_in(self.root)), ("", [], []))
                self.assertFalse(os.path.exists(self.path("ran")), "the command ran")
