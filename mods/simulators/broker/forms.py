"""The test of a whole number that every reader of a record shares.

A record's epoch seconds, slot numbers and counts are whole numbers. JSON has one number type and
Python counts a `bool` as an `int`, so the test is the type itself: `true` is never read as 1, and
`1.0` is never read as 1.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:  # a type checker's help only: nothing here runs, and 3.9's `typing` has no TypeGuard
    from typing_extensions import TypeGuard


def is_whole(value: object) -> TypeGuard[int]:
    """Whether `value` is a whole number: an `int` that is not a `bool`. Its bounds are the caller's."""
    return type(value) is int
