"""Tests for the test of a whole number that every reader of a record shares."""

from __future__ import annotations

import unittest

from broker.forms import is_whole


class IsWholeTest(unittest.TestCase):
    def test_an_int_is_whole_whatever_its_sign_or_size(self) -> None:
        for value in (0, 1, -1, 1_764_079_200, 10**30):
            with self.subTest(value=value):
                self.assertTrue(is_whole(value))

    def test_a_boolean_is_not_whole_though_python_counts_it_an_int(self) -> None:
        for value in (True, False):
            with self.subTest(value=value):
                self.assertFalse(is_whole(value))

    def test_a_number_with_a_fraction_or_an_exponent_is_not_whole_though_it_has_a_whole_value(self) -> None:
        for value in (1.0, 0.0, 1.5, 1e3, float("nan"), float("inf")):
            with self.subTest(value=value):
                self.assertFalse(is_whole(value))

    def test_no_other_value_is_whole(self) -> None:
        for value in ("1", "", None, [1], (1,), {"a": 1}, b"1", object()):
            with self.subTest(value=value):
                self.assertFalse(is_whole(value))


if __name__ == "__main__":
    unittest.main()
