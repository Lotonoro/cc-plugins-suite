"""Tests for the two functions that put a number into the words the protocol publishes.

`PROTOCOL.md` states the forms and the conformance test reads them from it; what is tested here is the
functions that make them.
"""

from __future__ import annotations

import unittest

from broker import protocol
from broker.protocol import duration_text, estimate_text


class DurationTextTest(unittest.TestCase):
    """How long a wait is said to be: whole seconds below a minute, then minutes, then hours."""

    def test_a_duration_below_a_minute_is_in_seconds(self) -> None:
        for seconds, text in ((0, "0s"), (1, "1s"), (45, "45s"), (59, "59s")):
            with self.subTest(seconds=seconds):
                self.assertEqual(duration_text(seconds), text)

    def test_a_duration_below_an_hour_is_minutes_and_two_digits_of_seconds(self) -> None:
        for seconds, text in ((60, "1m00s"), (125, "2m05s"), (600, "10m00s"), (3599, "59m59s")):
            with self.subTest(seconds=seconds):
                self.assertEqual(duration_text(seconds), text)

    def test_a_duration_of_an_hour_or_more_is_hours_and_two_digits_of_minutes(self) -> None:
        for seconds, text in ((3600, "1h00m"), (3725, "1h02m"), (86399, "23h59m"), (90000, "25h00m")):
            with self.subTest(seconds=seconds):
                self.assertEqual(duration_text(seconds), text)


class EstimateTextTest(unittest.TestCase):
    """What a ticket says of its wait: nothing yet, a free slot, a late holder, or a length of time."""

    def test_no_estimate_says_there_is_none_yet(self) -> None:
        self.assertEqual(estimate_text(None, False), "no estimate yet")

    def test_nothing_to_wait_for_with_a_slot_free_says_a_slot_is_free(self) -> None:
        self.assertEqual(estimate_text(0, False), "a slot is free")

    def test_nothing_to_wait_for_with_every_slot_held_says_any_moment_now(self) -> None:
        self.assertEqual(estimate_text(0, True), "any moment now")

    def test_a_wait_is_said_in_a_duration(self) -> None:
        for seconds, text in ((1, "about 1s to wait"), (125, "about 2m05s to wait"), (3720, "about 1h02m to wait")):
            with self.subTest(seconds=seconds):
                self.assertEqual(estimate_text(seconds, False), text)

    def test_only_an_estimate_of_nothing_can_be_a_late_holders(self) -> None:
        self.assertEqual(estimate_text(125, True), "about 2m05s to wait")
        self.assertEqual(estimate_text(None, True), "no estimate yet")

    def test_the_two_texts_for_nothing_to_wait_for_differ(self) -> None:
        self.assertNotEqual(estimate_text(0, False), estimate_text(0, True))
        self.assertEqual(
            (estimate_text(0, False), estimate_text(0, True)),
            (protocol.ESTIMATE_NOW, protocol.ESTIMATE_OVERDUE),
        )


class PassedOverTest(unittest.TestCase):
    """A ticket is passed over when its last poll is older than this many of the waiter's poll periods."""

    def test_the_limit_is_three_poll_periods(self) -> None:
        self.assertEqual(protocol.PASSED_OVER_POLLS, 3)
        self.assertEqual(protocol.PASSED_OVER_SECONDS, 3 * protocol.POLL_SECONDS)
        self.assertEqual(protocol.PASSED_OVER_SECONDS, 30)


if __name__ == "__main__":
    unittest.main()
