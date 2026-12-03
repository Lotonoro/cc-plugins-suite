"""Tests for a ticket's scratch directory: made for a run, removed by the sweep.

Each test makes and removes real directories, in a parent of its own under a scratch directory, so
the directory a real client makes under /tmp is never the one a test touches.
"""

from __future__ import annotations

import os
import stat
import unittest

from broker import devices, protocol
from broker.errors import ScratchError, StateError
from broker.scratch import Scratch
from broker.tests.support import scratch_dir

TICKET = "0123456789ab"


class ScratchTest(unittest.TestCase):
    def setUp(self) -> None:
        self.parent = os.path.join(scratch_dir(self), "parent")
        self.scratch = Scratch(self.parent)

    def test_a_directory_is_made_for_the_ticket_in_the_parent_which_is_made_too(self) -> None:
        path = self.scratch.make(TICKET)
        self.assertEqual(path, devices.scratch_path(TICKET, self.parent))
        self.assertTrue(os.path.isdir(path))

    def test_the_path_of_a_ticket_is_the_one_made(self) -> None:
        self.assertEqual(self.scratch.path(TICKET), self.scratch.make(TICKET))

    def test_the_directory_is_the_users_alone(self) -> None:
        path = self.scratch.make(TICKET)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o700)

    def test_making_it_again_leaves_what_is_in_it(self) -> None:
        path = self.scratch.make(TICKET)
        mark = os.path.join(path, "mark")
        with open(mark, "w", encoding="utf-8") as handle:
            handle.write("kept")
        self.assertEqual(self.scratch.make(TICKET), path)
        self.assertTrue(os.path.exists(mark))

    def test_a_directory_that_cannot_be_made_is_a_scratch_error_naming_it(self) -> None:
        os.makedirs(self.parent)
        os.chmod(self.parent, 0o500)
        self.addCleanup(os.chmod, self.parent, 0o700)
        with self.assertRaises(ScratchError) as caught:
            self.scratch.make(TICKET)
        self.assertIn(devices.scratch_path(TICKET, self.parent), str(caught.exception))

    def test_a_scratch_error_is_a_state_error_so_the_client_exits_as_it_does_for_one(self) -> None:
        self.assertTrue(issubclass(ScratchError, StateError))

    def test_removing_a_directory_removes_it_and_all_that_is_in_it(self) -> None:
        path = self.scratch.make(TICKET)
        os.makedirs(os.path.join(path, "avd", "x.avd"))
        with open(os.path.join(path, "avd", "x.avd", "file"), "w", encoding="utf-8") as handle:
            handle.write("x")
        self.scratch.remove(path)
        self.assertFalse(os.path.lexists(path))
        self.assertTrue(os.path.isdir(self.parent))

    def test_removing_a_directory_that_is_not_there_is_not_an_error(self) -> None:
        self.scratch.remove(devices.scratch_path(TICKET, self.parent))

    def test_a_link_in_its_place_is_left_alone_and_what_it_leads_to_is_kept(self) -> None:
        elsewhere = os.path.join(os.path.dirname(self.parent), "elsewhere")
        os.makedirs(elsewhere)
        with open(os.path.join(elsewhere, "mine"), "w", encoding="utf-8") as handle:
            handle.write("mine")
        os.makedirs(self.parent)
        path = devices.scratch_path(TICKET, self.parent)
        os.symlink(elsewhere, path)
        with self.assertRaises(ScratchError):
            self.scratch.remove(path)
        self.assertTrue(os.path.islink(path))
        self.assertTrue(os.path.exists(os.path.join(elsewhere, "mine")))

    def test_a_directory_that_cannot_be_removed_is_a_scratch_error_naming_it(self) -> None:
        path = self.scratch.make(TICKET)
        inner = os.path.join(path, "inner")
        os.makedirs(inner)
        with open(os.path.join(inner, "file"), "w", encoding="utf-8") as handle:
            handle.write("x")
        os.chmod(inner, 0o500)
        self.addCleanup(os.chmod, inner, 0o700)
        with self.assertRaises(ScratchError) as caught:
            self.scratch.remove(path)
        self.assertIn(path, str(caught.exception))

    def test_the_default_parent_is_the_published_one(self) -> None:
        self.assertEqual(Scratch().parent, protocol.SCRATCH_PARENT)


if __name__ == "__main__":
    unittest.main()
