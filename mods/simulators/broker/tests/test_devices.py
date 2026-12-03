"""Tests for the names a run's device and scratch directory bear.

All of it is pure: the prefix and the ticket's identifier make the device's name, and the name alone
gives the ticket back, which is the whole of a device's registration. The directory a ticket's
scratch is made in is `test_scratch`'s.
"""

from __future__ import annotations

import os
import re
import unittest

from broker import devices, protocol

TICKET = "0123456789ab"
# The characters an Android virtual device's name may hold.
AVD_NAME = re.compile(r"[A-Za-z0-9._-]+")


class NameTest(unittest.TestCase):
    def test_the_name_is_the_prefix_and_the_tickets_identifier(self) -> None:
        self.assertEqual(devices.device_name(TICKET), protocol.DEVICE_PREFIX + TICKET)

    def test_the_name_gives_the_ticket_back(self) -> None:
        self.assertEqual(devices.ticket_of(devices.device_name(TICKET)), TICKET)

    def test_a_name_that_is_not_the_prefix_and_an_identifier_gives_no_ticket(self) -> None:
        prefix = protocol.DEVICE_PREFIX
        for name in (
            "",
            "iPhone 17",
            prefix,
            prefix + "0123456789a",  # one digit short
            prefix + "0123456789abc",  # one digit over
            prefix + "0123456789AB",  # not lowercase
            prefix + "0123456789ag",  # not hexadecimal
            prefix + TICKET + "\n",  # a name that ends in a line end
            prefix + TICKET + "-2",
            "x" + prefix + TICKET,
            prefix.upper() + TICKET,
            " " + prefix + TICKET,
        ):
            with self.subTest(name=name):
                self.assertIsNone(devices.ticket_of(name))

    def test_a_name_with_the_prefix_is_told_from_one_without(self) -> None:
        self.assertTrue(devices.has_prefix(protocol.DEVICE_PREFIX))
        self.assertTrue(devices.has_prefix(protocol.DEVICE_PREFIX + "anything at all"))
        for name in ("", "iPhone 17", " " + protocol.DEVICE_PREFIX, protocol.DEVICE_PREFIX.upper()):
            with self.subTest(name=name):
                self.assertFalse(devices.has_prefix(name))

    def test_the_name_is_one_an_android_virtual_device_may_bear(self) -> None:
        self.assertRegex(devices.device_name(TICKET), AVD_NAME)

    def test_the_prefix_is_spelled_with_no_character_that_would_break_a_path_or_a_shell(self) -> None:
        self.assertRegex(protocol.DEVICE_PREFIX, AVD_NAME)


class ScratchPathTest(unittest.TestCase):
    def test_the_directory_is_the_name_in_the_parent(self) -> None:
        self.assertEqual(devices.scratch_path(TICKET, "/parent"), "/parent/" + protocol.DEVICE_PREFIX + TICKET)

    def test_the_directory_handed_is_under_tmp(self) -> None:
        self.assertEqual(protocol.SCRATCH_PARENT, "/tmp")
        self.assertTrue(devices.scratch_path(TICKET, protocol.SCRATCH_PARENT).startswith("/tmp/"))

    def test_the_longest_path_handed_is_at_most_63_bytes(self) -> None:
        self.assertEqual(protocol.SCRATCH_PATH_LIMIT, 63)
        longest = devices.scratch_path("f" * protocol.TICKET_ID_DIGITS, protocol.SCRATCH_PARENT)
        self.assertLessEqual(len(os.fsencode(longest)), protocol.SCRATCH_PATH_LIMIT)

    def test_at_least_40_of_the_103_bytes_of_a_socket_path_are_left_for_file_names(self) -> None:
        longest = devices.scratch_path("f" * protocol.TICKET_ID_DIGITS, protocol.SCRATCH_PARENT)
        self.assertEqual(protocol.SOCKET_PATH_LIMIT, 103)
        self.assertGreaterEqual(protocol.SOCKET_PATH_LIMIT - len(os.fsencode(longest)), 40)


class IsUnderTest(unittest.TestCase):
    def test_a_path_inside_the_parent_is_under_it(self) -> None:
        self.assertTrue(devices.is_under("/tmp", "/tmp/claude-sim-0123456789ab"))
        self.assertTrue(devices.is_under("/tmp", "/tmp/a/b"))

    def test_the_parent_itself_is_not_under_it(self) -> None:
        for path in ("/tmp", "/tmp/", "/tmp/.", "/tmp/a/.."):
            with self.subTest(path=path):
                self.assertFalse(devices.is_under("/tmp", path))

    def test_a_path_that_climbs_out_of_the_parent_is_not_under_it(self) -> None:
        for path in ("/tmp/../etc", "/tmp/a/../../etc", "/etc/passwd", "/"):
            with self.subTest(path=path):
                self.assertFalse(devices.is_under("/tmp", path))

    def test_a_sibling_whose_name_starts_with_the_parents_is_not_under_it(self) -> None:
        self.assertFalse(devices.is_under("/tmp", "/tmpx/claude-sim-0123456789ab"))
        self.assertFalse(devices.is_under("/tmp", "/tmp2"))

    def test_a_path_that_is_not_absolute_is_not_under_it(self) -> None:
        for path in ("tmp/a", "a", "", "./tmp/a"):
            with self.subTest(path=path):
                self.assertFalse(devices.is_under("/tmp", path))

    def test_a_path_that_climbs_and_comes_back_in_is_judged_by_where_it_leads(self) -> None:
        self.assertTrue(devices.is_under("/tmp", "/tmp/a/../b"))


class RemovableScratchTest(unittest.TestCase):
    """The only scratch directory the sweep names is one strictly inside `/tmp`, in its settled form."""

    def test_a_directory_in_the_directory_scratch_directories_are_made_in_is_removable(self) -> None:
        self.assertEqual(
            devices.removable_scratch(TICKET, protocol.SCRATCH_PARENT), "/tmp/" + protocol.DEVICE_PREFIX + TICKET
        )

    def test_one_below_it_is_removable_in_its_settled_form(self) -> None:
        self.assertEqual(
            devices.removable_scratch(TICKET, "/tmp/a/../b"), "/tmp/b/" + protocol.DEVICE_PREFIX + TICKET
        )

    def test_one_that_leads_out_of_it_is_not_removable_whatever_the_parent_is(self) -> None:
        for parent in ("/var/db", "/", "/tmpx", "/tmp/../etc", "relative/tmp", "", "/home/someone"):
            with self.subTest(parent=parent):
                self.assertIsNone(devices.removable_scratch(TICKET, parent))

    def test_the_directory_it_is_judged_against_can_be_given(self) -> None:
        self.assertEqual(
            devices.removable_scratch(TICKET, "/var/db/x", allowed="/var/db"), "/var/db/x/" + protocol.DEVICE_PREFIX + TICKET
        )
        self.assertIsNone(devices.removable_scratch(TICKET, "/tmp", allowed="/var/db"))


class HandoffTest(unittest.TestCase):
    def test_the_command_is_handed_the_name_the_prefix_the_ticket_and_the_directory(self) -> None:
        got = devices.handoff({}, TICKET, "/parent/dir")
        self.assertEqual(
            got,
            {
                protocol.VARIABLE_DEVICE: protocol.DEVICE_PREFIX + TICKET,
                protocol.VARIABLE_DEVICE_PREFIX: protocol.DEVICE_PREFIX,
                protocol.VARIABLE_TICKET: TICKET,
                protocol.VARIABLE_SCRATCH: "/parent/dir",
            },
        )

    def test_the_client_environment_is_kept_and_the_four_variables_replace_any_of_the_same_names(self) -> None:
        environ = {"PATH": "/usr/bin", protocol.VARIABLE_DEVICE: "stale", protocol.VARIABLE_TICKET: "stale"}
        got = devices.handoff(environ, TICKET, "/parent/dir")
        self.assertEqual(got["PATH"], "/usr/bin")
        self.assertEqual(got[protocol.VARIABLE_DEVICE], protocol.DEVICE_PREFIX + TICKET)
        self.assertEqual(got[protocol.VARIABLE_TICKET], TICKET)
        self.assertEqual(set(got) - set(environ), {protocol.VARIABLE_DEVICE_PREFIX, protocol.VARIABLE_SCRATCH})

    def test_the_environment_given_is_not_changed(self) -> None:
        environ = {"PATH": "/usr/bin"}
        devices.handoff(environ, TICKET, "/parent/dir")
        self.assertEqual(environ, {"PATH": "/usr/bin"})

    def test_none_of_the_variables_is_one_the_client_reports_as_an_ignored_knob(self) -> None:
        for name in protocol.HANDED_VARIABLES:
            with self.subTest(name=name):
                self.assertFalse(name.startswith(protocol.IGNORED_VARIABLE_PREFIX))

    def test_the_variables_are_listed_in_the_order_the_file_gives_them(self) -> None:
        self.assertEqual(
            protocol.HANDED_VARIABLES,
            (
                protocol.VARIABLE_DEVICE,
                protocol.VARIABLE_DEVICE_PREFIX,
                protocol.VARIABLE_TICKET,
                protocol.VARIABLE_SCRATCH,
            ),
        )


if __name__ == "__main__":
    unittest.main()
