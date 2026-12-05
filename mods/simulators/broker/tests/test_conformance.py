"""The conformance suite: the two protocol files against the code, and a case for each item the broker
carries over from `sim-lock.sh`.

- `ParityTest` reads `LOCK-PROTOCOL.md` and `PROTOCOL.md` and fails when an exit code, a reason or
  message text, a record field, a default or a file name in either differs from the code.
- `NegativeControlTest` changes one thing at a time in a copy of each file and shows that the
  comparison finds it, and that the comparison cannot pass on a file with nothing in it.
- One case for each item of the plan's "What carries over from sim-lock.sh":
  `AdmissionCase`, `UnmeasurableIdleFallbackCase`, `WaitingCase`, `RunningCase`, `DefaultsCase`,
  `FileFamilyAndRecordsCase`, `SharedLockProtocolCase` and `SharedSlotRuleCase`. A case expects the
  texts and numbers that the protocol files give, read out of them, and drives the broker's own
  classes on a scratch family with fakes for the clock and the machine, so a code that drifts from
  its file fails the case that drives it. `RunningCase` runs the real wrapper; a test that reaches its
  kqueue is run on macOS only.
- The queue adds three: `OrderAmongWaitersCase` drives each constraint of `LOCK-PROTOCOL.md`
  section 5.6 and the order, the aging and the estimates `PROTOCOL.md` describes, `RecordsCase`
  checks the ticket and the history the code writes against the fields the file lists, and
  `StatusObjectCase` does the same for the object `status --json` prints.
- The devices add `ScratchDirectoryCase`, for what needs no process, and `DevicesCase`, which runs
  the real client and wrapper and reads what the command was handed; a test that reaches the
  wrapper's kqueue is run on macOS only.
- The sweep's cases are in `test_conformance_sweep`, which reads the same two files through `Docs`.
  The leases' cases are in `test_conformance_leases` and the drive verbs' in `test_conformance_drive`.
  The lease of a shutdown, its release record and the move to version 3 have `test_conformance_attach` and
  `test_conformance_shutdown`, and `drive attach` has `test_conformance_attach_verb`. The wait limit of
  `run`, `drive start` and `drive attach` has `test_conformance_wait_limit`.

The unmeasurable-idle fallback is decided and final (pango PR #546, 68e6e8af). Its case carries no
provisional marker, and the file's own text is checked for none.
"""

from __future__ import annotations

import contextlib
import dataclasses
import io
import json
import os
import re
import signal
import stat
import subprocess
import sys
import threading
import unittest
from io import StringIO
from typing import Any, Callable, ContextManager, Dict, List, Optional, Tuple
from unittest import mock

from broker import protocol
from broker.clock import local_stamp
from broker.decisions import DecisionStore
from broker.dispatcher import DeviceKit, main
from broker.errors import ConfigError, StateError
from broker.family import Family
from broker.history import HistoryStore
from broker.leaf import Admitted, TakeTimeLeaf, Waiting
from broker.leases import Lease
from broker.policy import Grant, Measured, Sample, TimedOut, Unmeasurable
from broker.runner import RunLimits, metered_run
from broker.scratch import Scratch
from broker.settings import Config, load_config
from broker.stateroot import open_root
from broker.status import status
from broker.sweep import Sweep
from broker.tests import programs
from broker.tests.conformance import (
    CLIENT_CHECKS,
    CLIENT_PROTOCOL,
    LOCK_CHECKS,
    LOCK_PROTOCOL,
    ORDER_CONSTRAINTS,
    REASON_VALUES,
    Missing,
    client_protocol_differences,
    default_lock,
    default_lock_count,
    family_files,
    fill,
    first_table,
    flat,
    lock_protocol_differences,
    named,
    order_constraints,
    read,
    says_default_locks_family_must_be_shared,
    section,
    span_of,
    spans,
    tables,
    whole_number,
)
from broker.tests.process_case import (
    ONLY_ON_MACOS,
    ClientCase,
    children_of,
    pid_is_alive,
    wait_until,
)
from broker.tests.support import (
    EPOCH,
    ON_THE_DATA_VOLUME,
    STATES,
    FakeClock,
    FakeMachine,
    SpyFamily,
    be_there,
    gate_is_held,
    hold_in_another_process,
    in_other_letters,
    inside,
    scratch_dir,
    set_state,
    through_the_data_volume,
)
from broker.tickets import Applicant, Ticket, TicketStore
from broker.waiter import GaveUp, Timing, Waiter

LOCK_TEXT = read(LOCK_PROTOCOL)
CLIENT_TEXT = read(CLIENT_PROTOCOL)

APPLICANT = Applicant(
    pid=4242,
    cwd="/tmp/work",
    command=("xcodebuild", "test"),
    session="session-1",
    project="/tmp/repo/.git",
    klass=protocol.CLASS_BATCH,
    kind=protocol.KIND_TEST,
)


class Docs:
    """What the two protocol files say, read out of them for a case to expect."""

    @staticmethod
    def client_reason(phrase: str) -> str:
        """The text of the row of `PROTOCOL.md`'s reasons whose "When" cell holds `phrase`."""
        for row in first_table(section(CLIENT_TEXT, "Reasons"), 5):
            if phrase in row[0]:
                return span_of(row[1])
        raise AssertionError(f"the client protocol's reasons have no row with {phrase!r}")

    @staticmethod
    def added_reason() -> str:
        """The text `PROTOCOL.md` gives the reason for a CPU sample that timed out, `{seconds}` left in."""
        return Docs.client_reason("outlasted")

    @staticmethod
    def ahead() -> str:
        """The reason of a ticket that is not first, `{ahead}` left in."""
        return Docs.client_reason("is not a wait or there is none")

    @staticmethod
    def ahead_and_the_first_waits() -> str:
        """The same, when the last decision is a wait: `{ahead}` and `{reason}` left in."""
        return Docs.client_reason("is a wait")

    @staticmethod
    def next_poll() -> str:
        """The reason the status gives the first ticket when its checks would let it start."""
        return Docs.client_reason("the status shows the first ticket")

    @staticmethod
    def passed_over() -> str:
        """The reason the status gives a ticket that is passed over, `{seconds}` left in."""
        return Docs.client_reason("is passed over")

    @staticmethod
    def client_line(phrase: str) -> str:
        """The text of the row of `PROTOCOL.md`'s lines on stderr whose "When" cell holds `phrase`."""
        for row in first_table(section(CLIENT_TEXT, "Lines on stderr"), 6):
            if phrase in row[0]:
                return span_of(row[1])
        raise AssertionError(f"the client protocol's lines have no row with {phrase!r}")

    @staticmethod
    def ticket_line() -> str:
        """The line a run prints after the holders, with `{id}`, `{place}` and `{estimate}` left in."""
        return Docs.client_line("the first failed attempt")

    @staticmethod
    def not_recorded_line() -> str:
        """The line a run prints when its length could not be recorded, `{reason}` left in."""
        return Docs.client_line("could not be put in the history")

    @staticmethod
    def place_not_kept_line() -> str:
        """The line a call prints when the place of its ticket could not be kept, `{reason}` left in."""
        return Docs.client_line("could not keep the place")

    @staticmethod
    def place_not_taken_line() -> str:
        """The line a call prints when its ticket could not take a place, `{reason}` left in."""
        return Docs.client_line("could not take a place")

    @staticmethod
    def estimates() -> Tuple[str, str, str, str]:
        """The four forms of `{estimate}`: none yet, a slot free, a late holder, and a time with `{duration}` left in."""
        found = re.search(
            r"`\{estimate\}` is `([^`]+)`, `([^`]+)`, `([^`]+)` or `([^`]+)`",
            flat(section(CLIENT_TEXT, "Lines on stderr")),
        )
        assert found is not None, "the lines do not say what {estimate} is"
        return (found.group(1), found.group(2), found.group(3), found.group(4))

    @staticmethod
    def queue_number(pattern: str) -> int:
        """The number that `pattern`'s one group matches in the queue's section of `PROTOCOL.md`."""
        found = re.search(pattern, flat(section(CLIENT_TEXT, "The queue")))
        assert found is not None, f"the queue's section has nothing like {pattern!r}"
        return int(found.group(1))

    @staticmethod
    def poll_seconds() -> int:
        """The sleep after a waiter's failed attempt, in seconds, as the file gives it."""
        return Docs.queue_number(r"start (\d+) seconds plus the attempt's own time apart")

    @staticmethod
    def passed_over_polls() -> int:
        """How many poll periods old a ticket's latest poll may be before the ticket is passed over."""
        return Docs.queue_number(r"more than (\d+) poll periods")

    @staticmethod
    def passed_over_seconds() -> int:
        """The same, in seconds."""
        return Docs.queue_number(r"poll periods \((\d+) seconds\)")

    @staticmethod
    def aging_seconds() -> int:
        """How long a batch ticket waits before it has aged."""
        return Docs.queue_number(r"has waited (\d+) seconds")

    @staticmethod
    def runs_needed() -> int:
        """How many runs of a kind the history needs before it gives an estimate."""
        return Docs.queue_number(r"at least (\d+) runs of its kind")

    @staticmethod
    def grants_kept() -> int:
        return Docs.history_kept(protocol.HISTORY_GRANTS, r"latest (\d+) grants")

    @staticmethod
    def runs_kept() -> int:
        return Docs.history_kept(protocol.HISTORY_RUNS, r"latest (\d+) runs")

    @staticmethod
    def history_kept(field: str, pattern: str) -> int:
        for row in first_table(section(CLIENT_TEXT, "The history"), 2):
            if span_of(row[0]) == field:
                found = re.search(pattern, row[1])
                assert found is not None, f"the history's {field} say nothing like {pattern!r}"
                return int(found.group(1))
        raise AssertionError(f"the history has no field {field}")

    @staticmethod
    def identifier_digits() -> int:
        """How many hexadecimal digits a ticket's identifier has."""
        found = re.search(r"(\d+) lowercase hexadecimal digits", flat(section(CLIENT_TEXT, "A ticket")))
        assert found is not None, "the ticket's identifier is not described"
        return int(found.group(1))

    @staticmethod
    def place_text() -> str:
        """The prose of the kept place's section, on one line."""
        return flat(section(CLIENT_TEXT, "A kept place"))

    @staticmethod
    def place_grace_seconds() -> int:
        """How long a place is kept from the second it is kept, as the file gives it."""
        found = re.search(r"(\d+) seconds after the second the place is kept", Docs.place_text())
        assert found is not None, "the kept place's section gives no seconds"
        return int(found.group(1))

    @staticmethod
    def place_age_cap_seconds() -> int:
        """How long before the second a ticket is made the arrival it takes can be, as the file gives it."""
        found = re.search(r"the second (\d+) seconds before it is made", Docs.place_text())
        assert found is not None, "the kept place's section gives no age"
        return int(found.group(1))

    @staticmethod
    def place_fields() -> List[str]:
        """The fields of a place, in the order the places' section lists them."""
        return Docs.values("The places", protocol.PLACES)

    DEVICES = "The name and the scratch directory"

    @staticmethod
    def device_text() -> str:
        """The prose of the devices' section, on one line."""
        return flat(section(CLIENT_TEXT, Docs.DEVICES))

    @staticmethod
    def device_prefix() -> str:
        """The prefix a device's name starts with, as the file gives it."""
        found = re.search(r"is the prefix `([^`]+)` and the identifier", Docs.device_text())
        assert found is not None, "the devices' section gives no prefix"
        return found.group(1)

    @staticmethod
    def scratch_parent() -> str:
        """The directory a ticket's scratch directory is made in."""
        found = re.search(r"scratch directory is the device's name in `([^`]+)`", Docs.device_text())
        assert found is not None, "the devices' section does not say where the scratch directory is"
        return found.group(1)

    @staticmethod
    def scratch_numbers() -> Tuple[int, int, int]:
        """The scratch path's longest length, the bytes it leaves of a socket path, and a socket path's."""
        found = re.search(r"at most (\d+) bytes, so that at least (\d+) of the (\d+) bytes", Docs.device_text())
        assert found is not None, "the devices' section does not limit the scratch path"
        return int(found.group(1)), int(found.group(2)), int(found.group(3))

    @staticmethod
    def handed_variables() -> List[str]:
        """The variables the command of a run is handed, in the order the file lists them."""
        return Docs.fields(Docs.DEVICES)

    SWEEP = "The sweep"

    @staticmethod
    def sweep_text() -> str:
        """The prose of the sweep's section, on one line."""
        return flat(section(CLIENT_TEXT, Docs.SWEEP))

    @staticmethod
    def sweep_match(pattern: str) -> "re.Match[str]":
        found = re.search(pattern, Docs.sweep_text())
        assert found is not None, f"the sweep's section has nothing like {pattern!r}"
        return found

    @staticmethod
    def sweep_wait() -> int:
        """The seconds the `sweep` verb waits for the lock of a sweep that is running."""
        return int(Docs.sweep_match(r"waits for the lock for up to (\d+) seconds").group(1))

    @staticmethod
    def sweep_lock() -> str:
        """The lock a sweep holds, as a path in the state root."""
        return Docs.sweep_match(r"holds the flock on `([^`]+)`").group(1)

    @staticmethod
    def listing_seconds() -> int:
        """The seconds a listing is given."""
        return int(Docs.sweep_match(r"a listing after (\d+) seconds").group(1))

    @staticmethod
    def deletion_seconds() -> int:
        """The seconds a deletion is given."""
        return int(Docs.sweep_match(r"deletion after (\d+) seconds").group(1))

    @staticmethod
    def shutdown_seconds() -> int:
        """The seconds a shutdown is given."""
        return int(Docs.sweep_match(r"a shutdown after (\d+) seconds").group(1))

    @staticmethod
    def shutdown_command() -> List[str]:
        """The words of the command that shuts down a simulator."""
        return Docs.sweep_match(r"shut down by `([^`]+)` with the identifier").group(1).split()

    @staticmethod
    def sweep_commands() -> Tuple[List[str], List[str], List[str]]:
        """The words of the commands that list the simulators, list the processes and delete a simulator."""
        listing = Docs.sweep_match(r"`(xcrun simctl [^`]+)` lists the simulators, and `(ps [^`]+)` lists the processes")
        deleting = Docs.sweep_match(r"deleted by `([^`]+)` with the identifier")
        return listing.group(1).split(), listing.group(2).split(), deleting.group(1).split()

    @staticmethod
    def emulator_command() -> Tuple[str, str, str]:
        """The launcher's name, what a machine's name starts with, and the option that is followed by the device's name."""
        found = Docs.sweep_match(
            r"starts with a program named `([^`]+)`, or with a program whose name starts with `([^`]+)`, "
            r"by any path that has no space in it, and has `([^`]+)` and then the device's name"
        )
        return found.group(1), found.group(2), found.group(3)

    @staticmethod
    def sweep_option() -> str:
        """The option the `sweep` verb takes, which makes it skip a sweep that is running instead of waiting."""
        for row in first_table(section(CLIENT_TEXT, "Verbs")):
            if span_of(row[0]).split()[0] == protocol.VERB_SWEEP:
                found = re.search(r"\[(--[a-z-]+)\]", span_of(row[0]))
                assert found is not None, "the sweep verb takes no option"
                return found.group(1)
        raise AssertionError("the verbs have no sweep")

    LEASES = "Leases"
    LEASE = "A lease"

    @staticmethod
    def lease_text() -> str:
        """The prose of the leases' section, on one line."""
        return flat(section(CLIENT_TEXT, Docs.LEASES))

    @staticmethod
    def lease_match(pattern: str) -> "re.Match[str]":
        found = re.search(pattern, Docs.lease_text())
        assert found is not None, f"the leases' section has nothing like {pattern!r}"
        return found

    @staticmethod
    def lease_lock() -> str:
        """The lock a lease's record is changed under, as a path in the state root."""
        return Docs.lease_match(r"with the flock on `([^`]+)` held").group(1)

    @staticmethod
    def lease_lock_wait() -> int:
        """The seconds a change waits for the lease lock."""
        return int(Docs.lease_match(r"waits for the lock for up to (\d+) seconds").group(1))

    @staticmethod
    def lease_live_at_its_deadline() -> bool:
        """Whether the file says a lease is live at its deadline."""
        found = Docs.lease_match(r"is live while the time is before its deadline, and is (not )?live at its deadline")
        return found.group(1) is None

    @staticmethod
    def lease_file_form() -> str:
        """The name of a lease's file, with `<device>` where the device's name goes, as the state root's table gives it."""
        for row in first_table(section(CLIENT_TEXT, "The state root")):
            if "directory of the leases" in row[1]:
                return spans(row[1])[0]
        raise AssertionError("the state root's paths have none for the leases")

    @staticmethod
    def lease_examples() -> List[Dict[str, Any]]:
        """The records the file gives as examples of a lease, one to a line: a drive's, an attach's and the release
        record that the attach's becomes."""
        found = re.search(r"```json\n(.*?)\n```", section(CLIENT_TEXT, Docs.LEASE), re.DOTALL)
        assert found is not None, "the lease has no example"
        return [json.loads(line) for line in found.group(1).splitlines()]

    @staticmethod
    def lease_example() -> Dict[str, Any]:
        """The record the file gives as an example of a lease of a drive, the first of its examples."""
        return Docs.lease_examples()[0]

    @staticmethod
    def lease_fields(disposition: str) -> List[str]:
        """The fields the lease's table gives a lease of `disposition`, in its order: every field the table lists, but
        those that it says are only for a lease of another disposition."""
        found: List[str] = []
        for row in tables(section(CLIENT_TEXT, Docs.LEASE))[0]:
            only = re.match(r"only for a lease whose `disposition` is `(\w+)`", flat(row[1]))
            if only is None or only.group(1) == disposition:
                found.extend(spans(row[0]))
        return found

    @staticmethod
    def added_lease_field() -> str:
        """The field that the version section says a lease of the added disposition has, and version 2's has not."""
        found = re.search(
            r"has one field more than a lease of version 2 has, `(\w+)`", flat(section(CLIENT_TEXT, "Version"))
        )
        assert found is not None, "the version's section does not name the field a lease of version 3 has more"
        return found.group(1)

    @staticmethod
    def version_event() -> str:
        """The event of the sweep log that the version section says version 3 added."""
        found = re.search(r"The sweep log also gets the event `([^`]+)`", flat(section(CLIENT_TEXT, "Version")))
        assert found is not None, "the version's section does not name the event of the sweep log that version 3 added"
        return found.group(1)

    @staticmethod
    def boot_time_keys() -> Tuple[str, str]:
        """The fields of a simulator's listing entry that the sweep's section says its boot time is the text of: the
        first, and the one that it is when the entry has no such text."""
        found = Docs.sweep_match(
            r"The boot time of a simulator is the text of `(\w+)` in its entry of the listing or, when the entry has "
            r"no such text, of `(\w+)`, as the listing wrote it"
        )
        return found.group(1), found.group(2)

    ATTACH = "Attaching a device"

    @staticmethod
    def attach_text() -> str:
        """The prose of the attach's section, on one line."""
        return flat(section(CLIENT_TEXT, Docs.ATTACH))

    @staticmethod
    def attach_match(pattern: str) -> "re.Match[str]":
        """The match of `pattern` in the attach's section, on one line."""
        found = re.search(pattern, Docs.attach_text())
        assert found is not None, f"the attach's section has nothing like {pattern!r}"
        return found

    @staticmethod
    def attach_refusal(phrase: str) -> str:
        """The text of the row of the attach's refusals whose "When" cell holds `phrase`, with its `{name}`s left in."""
        for row in first_table(section(CLIENT_TEXT, Docs.ATTACH), 5):
            if phrase in row[0]:
                return span_of(row[1])
        raise AssertionError(f"the attach's refusals have none for {phrase!r}")

    @staticmethod
    def attach_run() -> Tuple[str, str]:
        """The class and the kind of the run that an attach is, as the attach's section gives them."""
        found = Docs.attach_match(r"An attach waits as an? (\w+) run of kind `(\w+)`")
        return found.group(1), found.group(2)

    @staticmethod
    def attach_boot_command() -> str:
        """The command of an attach's ticket, with `{identifier}` where the simulator's identifier goes."""
        return Docs.attach_match(r"whose command is `([^`]+)`").group(1)

    @staticmethod
    def attach_boot_seconds() -> int:
        """The seconds a boot may run under the wrapper."""
        return int(Docs.attach_match(r"for no longer than (\d+) seconds").group(1))

    @staticmethod
    def attach_bound_seconds() -> int:
        """The seconds after the deadline of the lease that holds the simulator that an attach waits."""
        return int(Docs.attach_match(r"The bound is one sweep, (\d+) seconds, after").group(1))

    @staticmethod
    def attach_timeout_seconds() -> int:
        """The seconds an attach waits for a simulator that a ticket is booting."""
        return int(Docs.attach_match(r"until the timeout of (\d+) seconds").group(1))

    @staticmethod
    def attach_disposition() -> str:
        """The disposition the attach's section says the lease of an attach has."""
        return Docs.attach_match(r"its `disposition` is `(\w+)`, and its deadline").group(1)

    @staticmethod
    def attach_slot_rule() -> Tuple[str, bool, bool]:
        """The state of a simulator that needs no slot, and what the ticket's `needs_slot` is for it and for any other."""
        found = Docs.attach_match(
            r"`needs_slot` is `(\w+)` when the listing shows the simulator `(\w+)`, and `(\w+)` when it shows it in "
            r"any other state"
        )
        truth = {"true": True, "false": False}
        return found.group(2), truth[found.group(1)], truth[found.group(3)]

    @staticmethod
    def release_seconds() -> int:
        """The seconds a release record runs from the time the lease lock is held, as the leases' section gives them."""
        return int(Docs.lease_match(r"its deadline is (\d+) seconds from the time the lock is held").group(1))

    @staticmethod
    def verb_row(verb: str) -> List[str]:
        """The row of "Verbs" for `verb`, `drive start` for one: its usage cell, and what the verb does."""
        for row in first_table(section(CLIENT_TEXT, "Verbs")):
            words = span_of(row[0]).split()
            if (" ".join(words[:2]) if words[0] == protocol.VERB_DRIVE else words[0]) == verb:
                return row
        raise AssertionError(f"the verbs have no {verb}")

    @staticmethod
    def verb_run(verb: str) -> Tuple[str, str]:
        """The class and the kind of the run that `verb` makes of its command, as its row gives them."""
        found = re.search(r"as an? (\w+) run of kind `(\w+)`", Docs.verb_row(verb)[1])
        assert found is not None, f"the row of {verb} does not say what run it makes"
        return found.group(1), found.group(2)

    @staticmethod
    def drive_wait() -> int:
        """The seconds `drive end` waits for a sweep that is running, as its row gives them."""
        found = re.search(r"waiting up to (\d+) seconds", Docs.verb_row("drive end")[1])
        assert found is not None, "the row of drive end does not say how long it waits"
        return int(found.group(1))

    @staticmethod
    def wait_limit_match(pattern: str) -> "re.Match[str]":
        """The match of `pattern` in the verbs' section, on one line, where the wait limit is described."""
        found = re.search(pattern, flat(section(CLIENT_TEXT, "Verbs")))
        assert found is not None, f"the verbs' section has nothing like {pattern!r}"
        return found

    @staticmethod
    def wait_limit_option() -> str:
        """The option that gives a call its wait limit, as the verbs' section names it."""
        return Docs.wait_limit_match(r"take one option, `(--[a-z-]+) SECONDS`").group(1)

    @staticmethod
    def wait_limit_range() -> Tuple[int, int]:
        """The least and the most seconds a wait limit may be."""
        found = Docs.wait_limit_match(r"`SECONDS` is a whole number from (\d+) to (\d+)")
        return int(found.group(1)), int(found.group(2))

    @staticmethod
    def wait_limit_default() -> int:
        """The seconds a call waits at most when it gives no wait limit."""
        return int(Docs.wait_limit_match(r"Without the option the limit is the timeout, (\d+) seconds").group(1))

    @staticmethod
    def wait_limit_usage_code() -> int:
        """The exit code of a wait limit that is refused."""
        return int(Docs.wait_limit_match(r"is a usage error, which exits (\d+)").group(1))

    @staticmethod
    def gave_up_line() -> str:
        """The line of giving up as the verbs' section gives it for a wait limit, `{waited}` and `{reason}` left in."""
        return Docs.wait_limit_match(r"the line of giving up, `([^`]+)`").group(1)

    @staticmethod
    def repeat_line() -> str:
        """The line of a repeat as the verbs' section gives it for a wait limit, `{waited}` and `{reason}` left in."""
        return Docs.wait_limit_match(r"The line of a repeat, `([^`]+)`").group(1)

    @staticmethod
    def wait_limit_equals_prefix() -> str:
        """What a first word that is neither the option nor the command begins with, the option and its equals sign."""
        return Docs.wait_limit_match(r"A first word that begins with `(--[a-z-]+=)`").group(1)

    @staticmethod
    def wait_limit_form() -> str:
        """The form of the option that the usage error for a first word with an equals sign names."""
        return Docs.wait_limit_match(r"names the form to write, `([^`]+)`").group(1)

    @staticmethod
    def drive_disposition() -> str:
        """The disposition the leases' section says a `drive start` gives its lease."""
        return Docs.lease_match(r"its `disposition` is `(\w+)`").group(1)

    @staticmethod
    def stdout_lines(verb: str) -> List[str]:
        """The forms of the lines `verb` prints on stdout, in the order the file gives them, `{name}`s left in."""
        for row in first_table(section(CLIENT_TEXT, "Lines on stdout")):
            if f"`{verb}`" in row[0]:
                return spans(row[1])
        raise AssertionError(f"the lines on stdout have none for {verb}")

    @staticmethod
    def not_ended_reasons() -> Tuple[str, str]:
        """The forms of `{reason}` in the line of a `drive end` that left its lease: no sweep took the lock, a sweep ran."""
        found = re.search(
            r"`\{reason\}` of the last line is `([^`]+)` when no sweep took the lock, where `\{seconds\}` is .*? "
            r"and `([^`]+)` when a sweep ran",
            flat(section(CLIENT_TEXT, "Lines on stderr")),
        )
        assert found is not None, "the lines do not say what {reason} of the last line is"
        return found.group(1), found.group(2)

    @staticmethod
    def root_path(phrase: str) -> str:
        """The path in the state root whose "What it is" cell holds `phrase`."""
        for row in first_table(section(CLIENT_TEXT, "The state root")):
            if phrase in row[1]:
                return span_of(row[0])
        raise AssertionError(f"the state root's paths have none with {phrase!r}")

    @staticmethod
    def sweep_steps() -> Tuple[int, int, int, int]:
        """The base of the `sweep` verb's codes, and what a listing, a deletion and a record that did not finish add."""
        for row in first_table(section(CLIENT_TEXT, "Exit codes")):
            if re.fullmatch(r"\d+ to \d+", row[0]):
                found = [
                    re.search(pattern, row[1])
                    for pattern in (
                        r"did not finish: (\d+) plus",
                        r"plus (\d+) when a listing",
                        r"plus (\d+) when a deletion",
                        r"plus (\d+) when a record",
                    )
                ]
                numbers = [int(match.group(1)) for match in found if match is not None]
                assert len(numbers) == 4, "the sweep's row of exit codes does not give its steps"
                return numbers[0], numbers[1], numbers[2], numbers[3]
        raise AssertionError("the exit codes have no row of a range")

    @staticmethod
    def event(phrase: str) -> str:
        """The event of the sweep log whose "When" cell holds `phrase`."""
        for row in tables(section(CLIENT_TEXT, "The sweep log"))[1]:
            if phrase in row[1]:
                return span_of(row[0])
        raise AssertionError(f"the sweep log's events have no row with {phrase!r}")

    @staticmethod
    def log_kept(title: str) -> int:
        """How many lines the log of the section `title` keeps."""
        found = re.search(r"latest (\d+) lines", flat(section(CLIENT_TEXT, title)))
        assert found is not None, f"{title!r} does not say how many lines it keeps"
        return int(found.group(1))

    @staticmethod
    def pid_form() -> str:
        """What the detail of a start begins with, before the process id."""
        for row in tables(section(CLIENT_TEXT, "The sweep log"))[0]:
            if span_of(row[0]) == protocol.LOG_DETAIL:
                return spans(row[1])[1]
        raise AssertionError("the sweep log lists no detail")

    @staticmethod
    def client_exit_code(phrase: str) -> int:
        """The exit code of the row of `PROTOCOL.md`'s exit codes whose "When" cell holds `phrase`."""
        for row in first_table(section(CLIENT_TEXT, "Exit codes")):
            if phrase in row[1]:
                return whole_number(row[0])
        raise AssertionError(f"the client protocol's exit codes have no row with {phrase!r}")

    @staticmethod
    def setting_default(setting: str) -> str:
        """The "Default" cell of the row of the configuration's table for `setting`, without its code span marks."""
        for row in first_table(section(CLIENT_TEXT, "The configuration"), len(protocol.CONFIG_KEYS)):
            if span_of(row[0]) == setting:
                return row[2].strip("`")
        raise AssertionError(f"the configuration lists no setting {setting}")

    @staticmethod
    def fields(title: str, table: int = 0) -> List[str]:
        """The names a section's `table`th table lists in its first column, in its order."""
        parts = tables(section(CLIENT_TEXT, title))
        return [name for row in parts[table] for name in spans(row[0])]

    @staticmethod
    def values(title: str, field: str, table: int = 0) -> List[str]:
        """The code spans in the "Value" cell of the row for `field` in a section's `table`th table."""
        for row in tables(section(CLIENT_TEXT, title))[table]:
            if field in spans(row[0]):
                return spans(row[1])
        raise AssertionError(f"{title!r} lists no field {field}")

    @staticmethod
    def order_constraints() -> List[str]:
        """The constraints on the broker that section 5.6 lists, one clause each."""
        return order_constraints(LOCK_TEXT)

    @staticmethod
    def reason(check: int) -> str:
        """The text of check `check` of section 3, its values written as `{slots}` and the like."""
        for row in first_table(section(LOCK_TEXT, "3. Admission")):
            if row[0] == str(check):
                return named(span_of(row[2]), REASON_VALUES)
        raise AssertionError(f"section 3 has no check {check}")

    @staticmethod
    def waiting_lines() -> Tuple[str, str, str]:
        """The first-wait, repeat and give-up lines of section 5.1, with `{reason}` and `{waited}`."""
        rows = first_table(section(LOCK_TEXT, "5.1 Waiting"), 3)
        return (
            fill(span_of(rows[0][1]), ("reason",)),
            fill(span_of(rows[1][1]), ("waited", "reason")),
            fill(span_of(rows[2][1]), ("waited", "reason")),
        )

    @staticmethod
    def exit_code(phrase: str) -> int:
        """The exit code of the row of section 5.5 whose "When" cell holds `phrase`."""
        for row in first_table(section(LOCK_TEXT, "5.5 Exit codes")):
            if phrase in row[1]:
                return whole_number(row[0])
        raise AssertionError(f"section 5.5 has no row with {phrase!r}")

    @staticmethod
    def signal_base() -> int:
        """The N of "N+signal" in section 5.5: what a command killed by a signal exits with."""
        for row in first_table(section(LOCK_TEXT, "5.5 Exit codes")):
            if "+N" in row[0]:
                return whole_number(row[0].split("+")[0])
        raise AssertionError("section 5.5 has no row for a signal")

    @staticmethod
    def default(setting: str) -> int:
        """The default of a setting in section 1, by the first word of its name."""
        for row in first_table(section(LOCK_TEXT, "1. Settings")):
            if row[0].split(",")[0].strip() == setting:
                return whole_number(row[2])
        raise AssertionError(f"section 1 has no setting {setting}")

    @staticmethod
    def default_lock() -> str:
        """The path section 2 gives as the script's default lock."""
        return default_lock(LOCK_TEXT)

    @staticmethod
    def default_lock_count() -> int:
        """The one MAX_RUNS section 4 says the script keeps on the default lock's family."""
        return default_lock_count(LOCK_TEXT)

    @staticmethod
    def family_files(lock: str) -> List[str]:
        """Each file of a family at `lock` that section 2's table names."""
        return family_files(LOCK_TEXT, lock)

    @staticmethod
    def default_locks_family_must_be_shared() -> bool:
        """Whether section 4 says that a family in the default lock's family must be shared."""
        return says_default_locks_family_must_be_shared(LOCK_TEXT)

    @staticmethod
    def owner_record(pid: int, slot: int, cwd: str, started: str, command: str) -> str:
        form = re.search(r"one line, `([^`]+)`", section(LOCK_TEXT, "2.3 The records"))
        assert form is not None
        text = fill(form.group(1), ("pid", "slot", "cwd", "started", "command"))
        return text.format(pid=pid, slot=slot, cwd=cwd, started=started, command=command)


class ParityTest(unittest.TestCase):
    def test_lock_protocol_says_what_the_code_does(self) -> None:
        self.assertEqual(lock_protocol_differences(LOCK_TEXT), [])

    def test_the_client_protocol_says_what_the_code_does(self) -> None:
        self.assertEqual(client_protocol_differences(CLIENT_TEXT), [])


# (what changes, the text it starts from, what it becomes, a word the difference found must hold)
LOCK_CHANGES = (
    ("an exit code", "| 75 | the wait reached", "| 76 | the wait reached", "EXIT_TIMEOUT"),
    ("an exit code", "| 124 | the command ran over", "| 125 | the command ran over", "EXIT_RUN_LIMIT"),
    ("an exit code", "| 127 | starting", "| 128 | starting", "EXIT_NOT_FOUND"),
    ("an exit code", "| 126 | starting", "| 125 | starting", "EXIT_CANNOT_EXECUTE"),
    ("a reason", "`all ${MAX_RUNS} run slots are held`", "`all ${MAX_RUNS} slots are held`", "check 1"),
    ("a reason", "less than ${SETTLE_SECONDS}s ago`", "less than ${SETTLE_SECONDS} seconds ago`", "check 2"),
    ("a reason", "needs ${MIN_IDLE_PERCENT}%`", "needs ${MIN_IDLE_PERCENT} percent`", "check 3"),
    ("a reason", "idle percentage cannot be measured`", "idle percentage cannot be read`", "check 4"),
    ("a lost row", "| 4 | section 3.2:", "| 6 | section 3.2:", "check 4"),
    ("the waiting line", "run slot: %s; running now:`", "slot: %s; running now:`", "waiting"),
    ("the repeat line", "`sim-lock: still waiting after %ss: %s`", "`sim-lock: still waiting after %s: %s`", "still waiting"),
    ("the give-up line", "`sim-lock: gave up after %ss: %s`", "`sim-lock: gave up after %ss, %s`", "gave up"),
    ("the prefix", "`sim-lock: gave up after %ss: %s`", "`gave up after %ss: %s`", "gave up"),
    ("the owner record", "cwd=%s started=%s", "dir=%s started=%s", "owner record"),
    ("the time format", "date '+%Y-%m-%dT%H:%M:%S'", "date '+%Y-%m-%d %H:%M:%S'", "owner record"),
    ("a default", "| `SIM_LOCK_MAX_RUNS` | 3 |", "| `SIM_LOCK_MAX_RUNS` | 4 |", "MAX_RUNS"),
    ("a default", "| `SIM_LOCK_SETTLE` | 90 |", "| `SIM_LOCK_SETTLE` | 60 |", "SETTLE_SECONDS"),
    ("a default", "| `SIM_LOCK_STATUS` | 300 |", "| `SIM_LOCK_STATUS` | 600 |", "STATUS_SECONDS"),
    ("a default", "| none | 10 |", "| none | 15 |", "KILL_GRACE_SECONDS"),
    ("the default lock's path", "`/tmp/pango-sim-test.flock` when that is unset", "`/tmp/pango-sim.flock` when that is unset", "the default lock's path"),
    ("the default lock's count", "refuses a `SIM_LOCK_MAX_RUNS` other than 3", "refuses a `SIM_LOCK_MAX_RUNS` other than 4", "the default lock's count"),
    ("the default lock's sharing", "a family in it must be shared", "a family in it may be shared", "must be shared"),
    ("a file's name", "| `<lock>.last-start` |", "| `<lock>.laststart` |", "section 2"),
    ("the gate's name", "| `<lock>.gate` |", "| `<lock>.lock` |", "section 2"),
    ("the owner file's name", "`<lock>.owner`, `<lock>.1.owner`", "`<lock>.own`, `<lock>.1.own`", "section 2"),
    ("the sample's command", "`iostat -c 2 -w 1 -n 0`", "`iostat -c 2 -w 2 -n 0`", "the CPU sample"),
    ("a provisional marker", "This rule is decided:", "This rule is provisional:", "provisional"),
    ("a section's title", "## 3. Admission", "## 3. Admittance", "no section titled"),
    ("the title of the order's section", "### 5.6 Order among waiters", "### 5.6 Ordering waiters", "no section titled"),
    ("where the order is applied", "applies its order under the gate", "applies its order before a waiter enters the gate", "section 5.6"),
    ("what a waiter behind the first writes", "writes its ticket's poll time", "writes nothing", "section 5.6"),
    ("what a waiter behind the first does", "reads the records, probes each slot and ticket, and leaves", "reads the records, probes each slot and ticket, and waits at the gate", "section 5.6"),
    ("what a waiter behind the first probes", "probes each slot and ticket", "probes each slot", "section 5.6"),
    ("the sample of a waiter behind the first", "taking no sample", "taking its own sample", "section 5.6"),
    ("what the broker never holds", "never holds a slot, and holds the gate", "may hold a slot, and holds the gate", "section 5.6"),
    ("how long the broker holds the gate", "holds the gate only for one try", "holds the gate for a waiter's wait", "section 5.6"),
    ("what a script waiter can take", "so a script waiter can take any free slot", "so a script waiter must wait for a slot", "section 5.6"),
)

CLIENT_CHANGES = (
    ("the version", "The protocol's version is 3.", "The protocol's version is 4.", "the version"),
    ("the setting version 2 added", "the configuration has the setting `lease_cap_seconds`", "the configuration has the setting `lease_cap`", "changed in version 2"),
    ("the value version 3 added", "a lease's `disposition` may be `shutdown`, which version 2's may not,", "a lease's `disposition` may be `erase`, which version 2's may not,", "changed in version 3"),
    ("whether a value added to a field of a lease is a breaking change", "So is a value added to a field of a lease", "So is no value added to a field of a lease", "a value added to a field of a lease is a breaking change"),
    ("what a lease of the added disposition that no session holds is kept as", "is kept as a release record (see", "is kept as a lease record (see", "kept as a release record"),
    ("why the change of version 3 is a breaking one", "breaking change, since a client of version 2 reads such a lease as a record that cannot be read as a", "addition, since a client of version 2 reads such a lease as a record that cannot be read as a", "that is a breaking change, since a client of version 2 reads such a lease"),
    ("whether version 3 needs a migration", "a record of version 2 is a record of version 3", "a record of version 2 is no record of version 3", "so there is no migration"),
    ("what the drain of version 3 is", "a client of version 2 lists the record among the unreadable records", "a client of version 2 lists the record among the leases", "lists the record among the unreadable records"),
    ("a path that joined version 1", "`state/tickets` and `state/history.json`, which the queue keeps", "`state/tickets` and `state/runs.json`, which the queue keeps", "joined in version 1"),
    ("a path lost from those that joined version 1", "`state/tickets` and `state/history.json`, which", "`state/tickets`, which", "joined in version 1"),
    ("an exit code", "| 64 |", "| 65 |", "EXIT_USAGE"),
    ("an exit code", "| 75 |", "| 76 |", "EXIT_TIMEOUT"),
    ("an exit code", "| 78 |", "| 77 |", "EXIT_CONFIG"),
    ("an exit code", "| 79 |", "| 80 |", "EXIT_FAMILY_DISAGREES"),
    ("an exit code", "| 124 |", "| 125 |", "EXIT_RUN_LIMIT"),
    ("an exit code", "| 126 |", "| 125 |", "EXIT_CANNOT_EXECUTE"),
    ("an exit code", "| 127 |", "| 128 |", "EXIT_NOT_FOUND"),
    ("a verb", "| `status [--json]` |", "| `state [--json]` |", "verb"),
    ("the status verb's option", "`status [--json]`", "`status [--format]`", "status option"),
    ("an option", "[--slots N]", "[--slot N]", "configure option"),
    ("the lease cap's option", "[--lease-cap-seconds N]", "[--lease-cap N]", "configure option"),
    ("the help flags", "`-h` and `--help`", "`-h` and `--usage`", "help flags"),
    ("the state root's setting", "| `CLAUDE_SIMULATORS_STATE_ROOT` |", "| `CLAUDE_SIM_ROOT` |", "variable"),
    ("the working directory's variable", "| `PWD` |", "| `CWD` |", "variable"),
    ("the session's variable", "| `CLAUDE_CODE_SESSION_ID` |", "| `CLAUDE_SESSION` |", "variable"),
    ("the session's stand-in", "the session is the client's parent process", "the session is the client's shell", "parent process"),
    ("the default root", "`Library/Application Support/claude-simulators`", "`Library/Application Support/claude-sims`", "default state root"),
    ("the family variable's code", "the client exits 79", "the client exits 80", "family variable"),
    ("a path in the root", "| `state/last-decision.json` |", "| `state/last.json` |", "root path"),
    ("the tickets' directory", "| `state/tickets` |", "| `state/queue` |", "root path"),
    ("the history's file", "| `state/history.json` |", "| `state/runs.json` |", "root path"),
    ("how far apart a waiter's polls start", "which start 10 seconds plus the attempt's own time apart", "which start 15 seconds plus the attempt's own time apart", "the queue's number"),
    ("how old a poll may be, in periods", "more than 6 poll periods", "more than 7 poll periods", "the queue's number"),
    ("how old a poll may be, in seconds", "poll periods (60 seconds)", "poll periods (70 seconds)", "the queue's number"),
    ("when a batch ticket has aged", "has waited 600 seconds", "has waited 300 seconds", "the queue's number"),
    ("the runs a median needs", "at least 3 runs of its kind", "at least 5 runs of its kind", "the queue's number"),
    ("the classes", "`interactive` or `batch`, and of a kind", "`urgent` or `batch`, and of a kind", "class names"),
    ("the session's variable in its section", "the value of `CLAUDE_CODE_SESSION_ID`", "the value of `SESSION_ID`", "the session's section"),
    ("a setting", "| `min_idle_percent` |", "| `min_idle` |", "setting"),
    ("a default", "| 90 | a whole number of at most 7 digits |", "| 60 | a whole number of at most 7 digits |", "default"),
    ("a range", "at most 7 digits", "at most 6 digits", "largest"),
    ("the lease cap's default", "| 3600 | a whole number from 60 to 86400 |", "| 7200 | a whole number from 60 to 86400 |", "default"),
    ("the lease cap's least", "a whole number from 60 to 86400", "a whole number from 30 to 86400", "lease cap range"),
    ("the lease cap's most", "a whole number from 60 to 86400", "a whole number from 60 to 90000", "lease cap range"),
    ("the slots' default", "`max(3, cores / 4)`", "`max(3, cores / 3)`", "default slots"),
    ("a record field", "| `at` |", "| `time` |", "fields are listed"),
    ("a decision value", "`admit` or `wait`", "`admitted` or `wait`", "the field 'decision'"),
    ("the admitted reason", "`the checks passed`", "`ok`", "the field 'reason'"),
    ("a ticket field", "| `needs_slot` |", "| `needs-slot` |", "ticket fields"),
    ("the ticket's poll field", "| `polled` |", "| `last_poll` |", "ticket fields"),
    ("a ticket's class", "| `class` | `interactive` or `batch` |", "| `class` | `interactive` or `bulk` |", "the ticket field 'class'"),
    ("the identifier's length", "identifier: 12 lowercase hexadecimal digits", "identifier: 16 lowercase hexadecimal digits", "ticket identifier"),
    ("when a ticket's grant is null", "| `granted` | the epoch second of the grant, or `null` while it waits |", "| `granted` | the epoch second of the grant |", "does not say when it is null"),
    ("a history field", "| `runs` |", "| `lengths` |", "history fields"),
    ("the grants kept", "the latest 200 grants", "the latest 100 grants", "history kept"),
    ("the runs kept", "its latest 20 runs", "its latest 10 runs", "history kept"),
    ("a grant's field", "`session` and `arrived` (the arrival of its ticket)", "`session` and `came` (the arrival of its ticket)", "a grant is listed"),
    ("a field of the status object", "| `last_decision` |", "| `decision` |", "status object"),
    ("a field of a slot", "| `holder` |", "| `owner_kind` |", "status slot"),
    ("a holder", "or `sim-lock.sh` for any other slot that is held", "or `script` for any other slot that is held", "status holder"),
    ("a field of a queued ticket", "| `place` |", "| `rank` |", "status queued ticket"),
    ("the field that marks a late holder", "| `overdue` |", "| `late` |", "status queued ticket"),
    ("the place of a ticket in no place", "or `null` for a ticket that is in no place of it:", "or `0` for a ticket that is in no place of it:", "status queued place"),
    ("the estimate of a ticket in no place", "or `null` for no estimate, as for a ticket that is in no place |", "or `0` for no estimate, as for a ticket that is in no place |", "status queued estimate"),
    ("a field of an unreadable record", "| `alive` |", "| `held` |", "status unreadable record"),
    ("what the history is called among the unreadable", "or `state/history.json` for the history", "or `history.json` for the history", "status unreadable id"),
    ("the fields of the load", "an object of `cpu_idle_percent` and `memory_free_percent`", "an object of `cpu_idle` and `memory_free_percent`", "status load"),
    ("a key of the example", "\"ticket\": \"3f9a0c5d7e21\",", "\"holder_ticket\": \"3f9a0c5d7e21\",", "status example"),
    ("a key of a queued ticket in the example", "\"overdue\": false", "\"late\": false", "status example"),
    ("what the status verb prints", "estimate, the leases, and the last admission decision", "estimate, and the last admission decision", "does not say that it prints the leases"),
    ("the field of the status object that lists the leases", "| `leases` |", "| `lease_list` |", "status object"),
    ("a field of a lease in the status object", "| `device`, `ticket`, `session`, `cwd`, `command`, `deadline`, `disposition` |", "| `device`, `ticket`, `session`, `cwd`, `command`, `deadline` |", "status lease"),
    ("what a lease's record is called among the unreadable", "or `state/leases/{name}.json` for a record", "or `leases/{name}.json` for a record", "status unreadable id"),
    ("a key of a lease in the status example", "      \"disposition\": \"delete\"", "      \"mode\": \"delete\"", "status example lease"),
    ("the device of a lease in the status example", "      \"device\": \"claude-sim-9d41c7a2e0b5\",", "      \"device\": \"claude-sim-0000000000aa\",", "its device is not the prefix"),
    ("the disposition of a lease in the status example", "      \"disposition\": \"delete\"", "      \"disposition\": \"shutdown\"", "its disposition"),
    ("the name of a lease's record in the status example", "      \"id\": \"state/leases/claude-sim-0a1b2c3d4e5f.json\",", "      \"id\": \"leases/claude-sim-0a1b2c3d4e5f.json\",", "no unreadable record is a lease's"),
    ("when the status reads the leases", "The leases are read after the gate is let go, and take no lock", "The leases are read with the gate held, and take the lock", "read after the gate is let go"),
    ("what the status verb changes", "so it changes no ticket's place and no lease", "so it changes no ticket's place", "the verb changes no lease"),
    ("what the times of the leases are read against", "the times of the tickets, the slots and the leases are read against", "the times of the tickets and the slots are read against", "the times of the leases"),
    ("the order of the leases", "in the order of the devices' names", "in the order of the files' names", "devices' names"),
    ("the order of the unreadable records", "and every record in the leases directory that cannot be read as a lease, in that order", "and every record in the leases directory that cannot be read as a lease", "in that order"),
    ("the records that are never alive", "and for the history and for a lease's record", "and for the history", "not alive for the history"),
    ("the added reason", "after {seconds}s`", "after {seconds} s`", "sample timeout"),
    ("the reason behind the first", "`{ahead} ahead in the queue`", "`{ahead} before it in the queue`", "reason behind"),
    ("the reason when the first waits", "and the first waits: {reason}`", "and the first waits {reason}`", "reason behind the first"),
    ("the reason of the first ticket", "`its next poll decides`", "`its next poll will decide`", "reason next poll"),
    ("the reason of a ticket that is passed over", "so it is passed over`", "so it is skipped`", "reason passed over"),
    ("the reason of a ticket for a device a lease keeps", "`the device is held by session {session} until {deadline}`", "`the device is kept by session {session} until {deadline}`", "reason device held"),
    ("the reason of a ticket for a device that is being started", "`the device is held by session {session}, which is booting it`", "`the device is held by session {session}, which starts it`", "reason device booting"),
    ("the reason of a ticket for a device whose lease has ended", "`the lease on the device has ended, and a sweep has not carried out its end`", "`the lease on the device has ended`", "reason device ended"),
    ("the line of a ticket in no place", "`sim-lock: waiting: {reason}`", "`sim-lock: waits: {reason}`", "line unplaced waiting"),
    ("the line of the ticket in no place", "`sim-lock: ticket {id}: no place in the queue while the device is held`", "`sim-lock: ticket {id}: no place in the queue`", "line unplaced ticket"),
    ("a ticket waits for the device it names", "waits for the device as well as for its place", "waits for the device but not for its place", "a ticket waits for the device it names"),
    ("a ticket that needs no slot waits for none", "`needs_slot` is `false` waits for no slot", "`needs_slot` is `false` waits for a slot", "a ticket that needs no slot waits for none"),
    ("what a lease holds its device until", "and until a sweep has carried out the end of the lease", "and no longer", "a lease holds its device until a sweep has carried out its end"),
    ("what a ticket that starts a device holds", "while a ticket that has its slot and names the", "while a ticket that names the", "a ticket with its slot that names a device is starting it"),
    ("when a release record holds its device", "and from its deadline, until a sweep has shut the device down, by a release record", "and by a release record until a sweep has shut the device down", "a release record holds its device from its deadline"),
    ("what a release record that is live holds", "holds nothing, since the next attach takes it", "holds the device, since the next attach takes it", "a release record whose deadline has not come holds nothing"),
    ("where a ticket for a held device is", "is in no place of the order, as one that is passed over", "is first in the order, as one that is passed over is not", "a ticket for a held device is in no place of the order"),
    ("what a ticket for a held device waits for", "it waits for the holder alone, so no check of a slot, of the settle time or of the CPU is made for it,", "it waits for the holder and for a slot, so every check is made for it,", "it waits for the holder alone"),
    ("how the other tickets are placed", "every other ticket is placed, estimated and admitted as if it were not there", "every other ticket is placed, estimated and admitted behind it", "every other ticket is placed as if it were not there"),
    ("what a ticket for a held device keeps", "It keeps what its arrival gives it, so it is in the order again", "It loses what its arrival gives it, so it is in the order again", "it keeps what its arrival gives it"),
    ("when a ticket that needs no slot is cleared", "and is cleared at its first poll with its device free, whatever the slots, the settle time and the", "and is cleared at its first poll with its device free and a slot free, the settle time and the", "a ticket that needs no slot is cleared"),
    ("what a cleared ticket takes", "it takes no slot, and no grant, history, last start or owner record is written for it", "it takes no slot, and a grant is written for it", "a cleared ticket takes and writes nothing of a grant"),
    ("where the tickets in no place are listed", "lists the tickets that are in no place after those that are, the oldest first", "lists the tickets that are in no place before those that are, the oldest first", "the status lists the tickets in no place after the others"),
    ("the ignored line", "`sim-lock: ignoring {names}:", "`sim-lock: ignoring {names} :", "line ignored"),
    ("the notice", "the broker's own defaults apply", "the broker's defaults apply", "line unconfigured"),
    ("the ticket line", "`sim-lock: ticket {id}: place {place}, {estimate}`", "`sim-lock: ticket {id}: at {place}, {estimate}`", "line ticket"),
    ("the cannot-start line", "`sim-lock: {command}: {reason}`", "`sim-lock: {command} - {reason}`", "line cannot start"),
    ("the run-limit line", "of {limit}s and was killed", "of {limit} seconds and was killed", "line run limit"),
    ("the line for a length not recorded", "`sim-lock: the length of the run was not recorded: {reason}`", "`sim-lock: the run's length was not recorded: {reason}`", "line not recorded"),
    ("the line for a place not taken", "`sim-lock: no place was taken, and the ticket arrives now: {reason}`", "`sim-lock: no place was taken: {reason}`", "line place not taken"),
    ("the line for a place not kept", "`sim-lock: the place of the ticket was not kept: {reason}`", "`sim-lock: the place was not kept: {reason}`", "line place not kept"),
    ("what the reason of the lines about the places names", "`{reason}` of the two lines about the places names the file", "`{reason}` of the two lines about the places names the call", "the lines do not say what the reason of the lines about the places is"),
    ("what the reason of the lines about the places says", "and says what the system said of", "and says what the call said of", "the lines do not say what the reason of the lines about the places is"),
    ("the forms of an estimate", "`no estimate yet`, `a slot is free`", "`no estimate`, `a slot is free`", "estimate forms"),
    ("the form of an estimate for a late holder", "`any moment now` or", "`very soon` or", "estimate forms"),
    ("the written form of a duration", "`2m05s` for 125 seconds", "`2m5s` for 125 seconds", "duration"),
    ("the prefix of a device's name", "is the prefix `claude-sim-` and the identifier", "is the prefix `claude-simulator-` and the identifier", "device name"),
    ("the digits of a device's name", "which is 12 lowercase hexadecimal digits chosen at random. The name", "which is 16 lowercase hexadecimal digits chosen at random. The name", "device name"),
    ("the directory the scratch directory is in", "the device's name in `/tmp`", "the device's name in `/var/tmp`", "scratch parent"),
    ("the longest scratch path", "at most 63 bytes", "at most 64 bytes", "scratch path"),
    ("the room a socket path keeps", "at least 40 of the", "at least 41 of the", "scratch path"),
    ("the length of a socket path", "of the 103 bytes", "of the 104 bytes", "scratch path"),
    ("a variable the command is handed", "| `CLAUDE_SIMULATORS_SCRATCH` |", "| `CLAUDE_SIMULATORS_SCRATCH_DIR` |", "handed variables"),
    ("the prefix in its variable's row", "the prefix, `claude-sim-` |", "the prefix, `claude-sims-` |", "device prefix"),
    ("what makes a run exit 78", "or a ticket's scratch directory cannot be made", "or a ticket's directory cannot be made", "exit 78"),
    ("a path of the sweep that joined version 1", "`state/sweep.lock`, `state/deletions.log` and `state/sweep.log`, which the sweep keeps", "`state/sweep.lock` and `state/sweep.log`, which the sweep keeps", "joined in version 1"),
    ("the sweep verb", "| `sweep [--no-wait]` |", "| `sweeper [--no-wait]` |", "verb"),
    ("the sweep verb's option", "`sweep [--no-wait]`", "`sweep [--nowait]`", "sweep option"),
    ("how long the sweep verb waits, in its row", "waits up to 60 seconds for a sweep that is running", "waits up to 30 seconds for a sweep that is running", "sweep wait"),
    ("the sweep lock's path in the root", "| `state/sweep.lock` |", "| `state/sweeping.lock` |", "root path"),
    ("the deletion log's path in the root", "| `state/deletions.log` |", "| `state/deleted.log` |", "root path"),
    ("the sweep log's path in the root", "| `state/sweep.log` |", "| `state/sweeps.log` |", "root path"),
    ("the codes of a sweep that left steps undone", "| 81 to 87 |", "| 81 to 86 |", "sweep exit codes"),
    ("the code of a sweep that did not run", "| 88 |", "| 89 |", "EXIT_SWEEP_NOT_RUN"),
    ("the base of a sweep's codes", "did not finish: 80 plus 1", "did not finish: 70 plus 1", "sweep step"),
    ("the bit of a listing that failed", "plus 1 when a listing failed", "plus 8 when a listing failed", "sweep step"),
    ("the bit of a deletion that did not happen", "plus 2 when a deletion", "plus 3 when a deletion", "sweep step"),
    ("the bit of a record that stayed", "plus 4 when a record", "plus 5 when a record", "sweep step"),
    ("the code of a sweep that finished no step", "finished none of them and exits 87", "finished none of them and exits 86", "sweep step"),
    ("the lock a sweep holds", "holds the flock on `state/sweep.lock`", "holds the flock on `state/sweep.flock`", "sweep lock"),
    ("how long the sweep verb waits for the lock", "waits for the lock for up to 60 seconds", "waits for the lock for up to 30 seconds", "sweep wait"),
    ("the time a listing is given", "a listing after 10 seconds", "a listing after 20 seconds", "sweep listing timeout"),
    ("the time a deletion is given", "deletion after 60 seconds", "deletion after 90 seconds", "sweep deletion timeout"),
    ("the command that lists simulators", "`xcrun simctl list devices --json`", "`xcrun simctl list --json`", "sweep listing"),
    ("the command that lists processes", "`ps -axww -o pid=,lstart=,command=`", "`ps -axww -o pid=,command=`", "sweep listing"),
    ("the command that deletes a simulator", "deleted by `xcrun simctl delete`", "deleted by `xcrun simctl erase`", "sweep deletion"),
    ("the launcher's name", "starts with a program named `emulator`,", "starts with a program named `emulate`,", "emulator command"),
    ("what a machine's name starts with", "whose name starts with `qemu-system-`,", "whose name starts with `qemu-system`,", "emulator command"),
    ("the limit on the path of the program", "that has no space in it, and has", "that has no limit, and has", "the command of an emulator"),
    ("the option that names an emulator's device", "and has `-avd` and then the device's name", "and has `-name` and then the device's name", "emulator command"),
    ("the lines the deletion log keeps", "the latest 1000 lines", "the latest 500 lines", "deletion log kept"),
    ("a field of the deletion log", "| `action` |", "| `kind` |", "deletion log fields"),
    ("a result of a deletion", "`deleted`, `failed`, `timed out` or `shut down`", "`deleted`, `failed`, `timeout` or `shut down`", "deletion log field 'result'"),
    ("the result of a shutdown", "`deleted`, `failed`, `timed out` or `shut down`", "`deleted`, `failed`, `timed out` or `shutdown`", "deletion log field 'result'"),
    ("the actions of the deletion log", "| `action` | `delete` or `shutdown` |", "| `action` | `delete` |", "deletion log field 'action'"),
    ("a tool of a deletion", "`simctl` for a simulator, `emulator` for an emulator", "`simctl` for a simulator, `avd` for an emulator", "deletion log field 'tool'"),
    ("when a deletion's detail is null", "and `null` for one that did", "and empty for one that did", "detail does not say"),
    ("the results of a line of the action delete", "has the result `deleted`, `failed` or `timed out`.", "has the result `deleted` or `failed`.", "a line of the action delete has the result deleted, failed or timed out"),
    ("the results of a line of the action shutdown", "has the result `shut down`, `failed` or `timed out`, and the tool `simctl`.", "has the result `shut down` or `failed`, and the tool `simctl`.", "a line of the action shutdown has the result shut down, failed or timed out"),
    ("the tool of a line of the action shutdown", "and the tool `simctl`.", "and the tool `emulator`.", "and the tool simctl"),
    ("a reason of a deletion", "| `dead ticket` |", "| `dead run` |", "deletion reasons"),
    ("the reason of a shutdown", "| `release past its deadline` |", "| `release expired` |", "deletion reasons"),
    ("when a shutdown is given the reason of a release record", "the device was listed `Booted`, and the release record that kept it", "the device was listed `Shutdown`, and the release record that kept it", "is not given when"),
    ("the reason of a retry", "| `retry` |", "| `again` |", "deletion reasons"),
    ("when a deletion or a shutdown is a retry", "the latest line of the log of the same action for the device", "the latest line of the log for the device", "is not given when"),
    ("which reasons are those of a deletion", "`delete`, and `release past its deadline` is that of a line of the action `shutdown`.", "`delete`, and `release past its deadline` is that of a line of the action `delete`.", "the reasons of a line of each action"),
    ("the reason of a retry, whatever the action", "`retry` is the", "`retry` is no", "the reasons of a line of each action"),
    ("a line of the deletion log's example", "\"reason\": \"retry\"", "\"reason\": \"retried\"", "deletion log example"),
    ("the result of a shutdown in the deletion log's example", "\"result\": \"shut down\", \"tool\": \"simctl\", \"device\": \"my-device\"", "\"result\": \"deleted\", \"tool\": \"simctl\", \"device\": \"my-device\"", "is not one of the action 'shutdown'"),
    ("the tool of a shutdown in the deletion log's example", "\"result\": \"timed out\", \"tool\": \"simctl\", \"device\": \"my-other-device\"", "\"result\": \"timed out\", \"tool\": \"emulator\", \"device\": \"my-other-device\"", "a shutdown is of a simulator"),
    ("the detail of a shutdown that ended well in the deletion log's example", "\"device\": \"my-other-device\", \"reason\": \"retry\", \"detail\": null", "\"device\": \"my-other-device\", \"reason\": \"retry\", \"detail\": \"\"", "its detail is null only for a deletion or a shutdown that ended well"),
    ("the reason of a shutdown in the deletion log's example", "\"device\": \"my-device\", \"reason\": \"release past its deadline\"", "\"device\": \"my-device\", \"reason\": \"dead ticket\"", "is not one of the action 'shutdown'"),
    ("the lines the sweep log keeps", "the latest 200 lines", "the latest 100 lines", "sweep log kept"),
    ("a field of the sweep log", "| `event` |", "| `kind` |", "sweep log fields"),
    ("an event of the sweep log", "| `sweep started` |", "| `sweep begun` |", "sweep events"),
    ("another event of the sweep log", "| `record unreadable` |", "| `record bad` |", "sweep events"),
    ("the form of the detail of a start", "for `sweep started`, `pid=` and the process id", "for `sweep started`, `process=` and the process id", "sweep log's detail"),
    ("a line of the sweep log's example", "\"detail\": \"pid=41377\"", "\"detail\": \"41377\"", "sweep log example"),
    ("a path that joined version 2", "`state/leases` and `state/lease.lock`, which the leases keep", "`state/leases` and `state/lease.json`, which the leases keep", "joined in version 2"),
    ("a path lost from those that joined version 2", "`state/leases` and `state/lease.lock`, which", "`state/leases`, which", "joined in version 2"),
    ("the leases' directory in the root", "| `state/leases` |", "| `state/lease` |", "root path"),
    ("the lease lock's path in the root", "| `state/lease.lock` |", "| `state/leases.lock` |", "root path"),
    ("the lock a lease is changed under", "with the flock on `state/lease.lock` held", "with the flock on `state/leases.lock` held", "leases lock"),
    ("how long a change waits for the lease lock", "A change waits for the lock for up to 10 seconds", "A change waits for the lock for up to 20 seconds", "leases wait"),
    ("when a lease is live", "and is not live at its deadline or after it", "and is live at its deadline", "a lease is live before its deadline and not at it"),
    ("a lease that is not live", "is never made live again", "may be made live again", "a lease that is not live is never made live again"),
    ("when the time of a change is read", "is read once the lock is held", "is read before the lock is held", "the time of a change is read once the lock is held"),
    ("how a record is replaced", "A record is replaced whole", "A record is replaced in place", "a record is replaced whole"),
    ("how many leases a device is given", "A device is given one lease", "A device is given two leases", "a device has one lease"),
    ("a record that cannot be read as a lease", "and no change touches a record", "and a change may touch a record", "a record that cannot be read is changed by no client"),
    ("a field of a lease", "| `deadline` |", "| `expires` |", "lease fields"),
    ("the dispositions of a lease", "once the lease is not live: `delete` or `shutdown` |", "once the lease is not live: `delete` |", "the lease field 'disposition'"),
    ("the second disposition of a lease", "is not live: `delete` or `shutdown` |", "is not live: `delete` or `erase` |", "the lease field 'disposition'"),
    ("what names the device of a lease of the shutdown disposition", "and the identifier the simulator tool lists the device by for one whose disposition is `shutdown`", "and its name for one whose disposition is `shutdown`", "does not say what names a device"),
    ("what names the device of a lease of the delete disposition", "the device's name for a lease whose disposition is `delete`", "the device's identifier for a lease whose disposition is `delete`", "does not say what names a device"),
    ("a release record in the example", "\"ticket\": \"\", \"session\": \"\", \"cwd\": \"\", \"command\": []", "\"ticket\": \"b81c4e6a09d3\", \"session\": \"6f1d2c9e-0b7a-4c58-9e35-1a2b3c4d5e6f\", \"cwd\": \"/work/app\", \"command\": [\"x\"]", "shows no release record"),
    ("a release record that no session holds in the example", "\"ticket\": \"\", \"session\": \"\"", "\"ticket\": \"b81c4e6a09d3\", \"session\": \"\"", "not all empty or all given"),
    ("the device of the lease of a shutdown in the example", "{\"device\": \"3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64\", \"ticket\": \"b81c4e6a09d3\"", "{\"device\": \"claude-sim-b81c4e6a09d3\", \"ticket\": \"b81c4e6a09d3\"", "its device bears the prefix"),
    ("how long a release record runs", "and its deadline is 1800 seconds from the time the lock", "and its deadline is 3600 seconds from the time the lock", "release"),
    ("what a lease of the shutdown disposition keeps", "keeps a device that is not the broker's to delete", "keeps a device that is the broker's to delete", "keeps a device that is not the broker's to delete"),
    ("what a lease of the shutdown disposition is when it is not live", "it is not cleared but released", "it is cleared but not released", "is released, not cleared"),
    ("when a lease is released", "it is still the record that was read, into a release record.", "it is still the record that was read, into a lease record.", "is released, not cleared"),
    ("what a release record is", "A release record is a lease of the same", "A release record is a lease of another", "a release record is a lease of the same device that no session holds"),
    ("the fields of a release record", "its `ticket`, `session` and `cwd` are empty strings", "its `ticket` and `session` are empty strings", "empty fields"),
    ("the command of a release record", "its `command` is an", "its `command` is a", "an empty command"),
    ("what a client does with a live release record", "takes the record over, with the lock held, replacing it whole", "takes the record over, replacing it in place", "takes it over whole"),
    ("whether the device of a release record needs a start", "the device needs no", "the device needs a", "the device needs no start"),
    ("whether a release record that is not live is taken over", "A release record that is not live is not taken over", "A release record that is not live is taken over", "a release record that is not live is not taken over"),
    ("why a release record that is not live is not taken over", "so that a take-over and a shutdown never meet", "so that a take-over and a shutdown may meet", "a take-over and a shutdown never meet"),
    ("whether a lease that a session holds is taken over", "A lease that a session holds is not taken over either, live or not", "A lease that a session holds is taken over, live or not", "a lease that a session holds is not taken over"),
    ("whether a release record is a lease to renew", "A release record is no lease to renew or to end", "A release record is a lease to renew or to end", "a release record is no lease to renew or to end"),
    ("a key of the example of a lease", "\"cwd\": \"/work/app\", \"command\"", "\"dir\": \"/work/app\", \"command\"", "lease example"),
    ("the device of the example of a lease", "{\"device\": \"claude-sim-9d41c7a2e0b5\", \"ticket\": \"9d41c7a2e0b5\"", "{\"device\": \"claude-sim-9d41c7a2e0b5\", \"ticket\": \"b81c4e6a09d3\"", "lease example, line 1: its device"),
    ("what keeps a device from a sweep", ", and no lease that is live names it", "", "a lease that is live keeps a device"),
    ("what a sweep leaves of a lease that is live", "device of a lease that is live;", "device of a lease that is held;", "the device of a lease that is live is left"),
    ("what a sweep does with a lease it cannot read", "is left and logged in the same way", "is deleted and logged in the same way", "a device whose lease cannot be read is left and logged"),
    ("when the leases are read", "and then the leases, before it lists the devices", "and then the leases, after it lists the devices", "the leases are read after the records and before the listing"),
    ("what a lease that is not live does", "is deleted once its ticket is dead", "is deleted at once", "the device of a lease that is not live is deleted once its ticket is dead"),
    ("when the time is read", "reads the time after it has read the leases", "reads the time before it has read the leases", "the time is read after the leases"),
    ("when a lease is read again", "with the lease lock held:", "with no lock held:", "a lease is read again before its device is deleted"),
    ("what a lease that changed keeps", "it leaves the device and the lease", "it deletes the device and the lease", "a lease that changed keeps its device and its record"),
    ("what a lease that changed counts as", "counts the deletion among those that did not happen", "counts the deletion among those that happened", "a lease that changed is a deletion that did not happen"),
    ("when a lease is cleared", "A lease that is not live and whose device is not in", "A lease that is live and whose device is not in", "a lease that is not live is cleared once its device is gone"),
    ("what a lease is cleared by", "its record is removed with the lease lock held, if it is still", "its record is removed with the lease lock held, whether or not it is still", "a lease is cleared only when it is the record that was read"),
    ("what keeps a ticket from retirement", ", unless a lease that is live or one that cannot be read names it", "", "a ticket that a lease names is not retired"),
    ("which records are never cleared", "is never retired or cleared", "is never retired", "a record that cannot be read is never cleared"),
    ("whether a lease of the shutdown disposition whose device is gone is cleared", "whose device is gone is cleared, as any lease", "whose device is gone is kept, as any lease", "whose device is gone is cleared, as any lease that is not live is"),
    ("what a sweep does with the leases of attached devices", "and it deletes no such device.", "and it may delete such a device.", "deletes no such device"),
    ("whether a sweep deletes the device of a lease of the shutdown disposition", "`shutdown` names, whatever it is called.", "`shutdown` names, if it is not called so.", "whatever it is called"),
    ("what a listing that fails keeps the sweep from", "it deletes, shuts down or releases anything", "it deletes anything", "before it deletes, shuts down or releases anything"),
    ("whether the end of a lease of the shutdown disposition is a deletion", "is no deletion.", "is a deletion.", "the end of a lease of the disposition shutdown is no deletion"),
    ("what a lease of the shutdown disposition that is not live is released for", "its device is in the listing, whatever state the device is in", "its device is in the listing and is booted", "is released whatever state the device is in"),
    ("what a release replaces a lease by", "replaces it by a release record, which keeps the device as it is", "clears it, which keeps the device as it is", "replaces it by a release record that keeps the device as it is"),
    ("what a release that finds the lease changed counts as", "and counts the release among the records it did", "and counts the release among the deletions it did", "counted among the records not removed"),
    ("when a release record has its device shut down", "has its device shut down when the listing shows the device", "has its device shut down whatever the listing shows of the device", "has its device shut down when the listing shows it booted"),
    ("when the record of a shutdown is read again", "it reads the record again, with the lease lock held,", "it reads the record again, with no lock held,", "the record is read again, with the lock held, before the device is shut down"),
    ("what a shutdown that finds the record changed counts as", "and counts the shutdown among the deletions that did not happen", "and counts the shutdown among the deletions that happened", "counts a shutdown that did not happen"),
    ("what a shutdown that fails leaves", "leaves the device booted and the record in place, and the next sweep tries it again", "leaves the device booted and removes the record, and the next sweep ends it", "the next sweep tries it again"),
    ("what a device in another state keeps", "is, is left with its record for the next sweep", "is, is cleared with its record", "keeps its record for the next sweep"),
    ("which device a sweep shuts down", "A sweep shuts down no device but one that a release", "A sweep shuts down any device but one that a release", "shuts down no device but the one of a release record that is not live"),
    ("which states of a simulator the sweep reads", "`Booted` and `Shutdown` only.", "`Booted` only.", "the sweep reads the states booted and shutdown only"),
    ("the command that shuts down a simulator", "`xcrun simctl shutdown` with the identifier", "`xcrun simctl shut` with the identifier", "sweep shutdown"),
    ("the target of a shutdown", "and no other target, though the tool", "and any other target, though the tool", "the shutdown names the device's identifier and no other target"),
    ("whether an emulator is shut down", "an emulator is never shut down.", "an emulator is shut down by TERM.", "an emulator is never shut down"),
    ("the time a shutdown is given", "and a shutdown after 60 seconds", "and a shutdown after 90 seconds", "sweep shutdown timeout"),
    ("when a sweep lists again", "When a sweep has deleted a device or shut one down it lists again.", "When a sweep has deleted a device it lists again.", "a sweep that has deleted a device or shut one down lists again"),
    ("when a release record is cleared", "is cleared in the same way when the latest listing shows its device", "is cleared in the same way when the latest listing shows no device", "is cleared when the latest listing shows its device shut down"),
    ("what is logged in the deletion log", "or cleared. Each deletion and each", "or cleared. Each deletion and no", "each deletion and each shutdown is logged in the deletion log"),
    ("what a deletion or a shutdown that did not happen is in the codes of a sweep", "when a deletion or a shutdown it meant to make", "when a deletion it meant to make", "a deletion or a shutdown that did not happen is the deletion step"),
    ("what a lease that is not released is in the codes of a sweep", "or a lease it meant to release, is still there", "is still there", "a lease that is not released is a record that is still there"),
    ("what a client of version 2 does with the device of a release record", "and never clears it.", "and clears it.", "leaves the device of such a record alone and never clears the record"),
    ("what a client of version 2 does with the lines of the action shutdown", "reads the lines of the action it writes", "reads every line", "are an addition, which a client of version 2 passes over"),
    ("the reason of a lease", "| `lease past its deadline` |", "| `lease expired` |", "deletion reasons"),
    ("the reason of the end of a drive", "| `drive end` |", "| `drive ended` |", "deletion reasons"),
    ("the event of a lease that changed", "| `lease changed` |", "| `lease moved` |", "sweep events"),
    ("a lease's line of the deletion log's example", "\"reason\": \"lease past its deadline\"", "\"reason\": \"lease expired\"", "deletion log example"),
    ("a lease's line of the sweep log's example", "\"event\": \"lease changed\"", "\"event\": \"lease moved\"", "sweep log example"),
    ("a drive verb", "| `drive renew LEASE` |", "| `drive prolong LEASE` |", "verb"),
    ("the verb that starts a drive", "| `drive start [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]` |", "| `drive begin [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]` |", "verb"),
    ("the class of the run a drive start makes", "as an interactive run of kind `startup`", "as a batch run of kind `startup`", "the run of drive start"),
    ("the kind of the run a drive start makes", "interactive run of kind `startup`", "interactive run of kind `boot`", "the run of drive start"),
    ("the kind of the run the run verb makes", "as a batch run of kind `test`, runs the command", "as a batch run of kind `check`, runs the command", "the run of run"),
    ("how long a drive end waits for a sweep that is running", "waiting up to 60 seconds for a sweep that is running", "waiting up to 30 seconds for a sweep that is running", "drive end wait"),
    ("the code of a lease that is not live", "| 89 |", "| 95 |", "EXIT_RECLAIMED"),
    ("the code of a lease that a drive end left", "| 90 |", "| 95 |", "EXIT_NOT_ENDED"),
    ("how long a drive end waited for the sweep lock, in its code", "no sweep took the sweep lock in 60 seconds", "no sweep took the sweep lock in 30 seconds", "drive end wait in its code"),
    ("a line of a drive start", "`device: {device}`, `scratch: {scratch}`", "`device: {device}`, `directory: {scratch}`", "stdout lines"),
    ("the order of the lines of a drive start", "`device: {device}`, `scratch: {scratch}`, `lease: {lease}`", "`scratch: {scratch}`, `device: {device}`, `lease: {lease}`", "stdout lines"),
    ("the line of a drive renew", "| `deadline: {deadline}` |", "| `expires: {deadline}` |", "stdout lines"),
    ("where a drive start's own output is", "and what it wrote comes before them", "and what it wrote comes after them", "what a drive start's command wrote comes before the lines"),
    ("what the device line is", "`{device}` is the name of the run's device", "`{device}` is the name of the run's ticket", "the device line is the name of the run's device"),
    ("what the scratch line is", "`{scratch}` is the ticket's scratch directory", "`{scratch}` is the device's scratch directory", "the scratch line is the ticket's scratch directory"),
    ("what the lease line is", "which is the device's, and `{deadline}`", "which is the ticket's, and `{deadline}`", "the lease line is the name the other verbs take"),
    ("what the deadline line is", "second the lease runs to, as the lease's record gives it.", "second the lease runs to, as the cap gives it.", "the deadline line is the epoch second the lease runs to"),
    ("when a drive start prints no line", "another status prints no line, nor does", "another status prints its lines, nor does", "a drive start whose command failed prints no line"),
    ("when a drive renew prints no line", "nor does a `drive renew` that is refused", "nor does a `drive renew` that is renewed", "a drive renew that is refused prints no line"),
    ("what a drive end prints on stdout", "and a `drive end` prints none", "and a `drive end` prints its deadline", "a drive end prints none on stdout"),
    ("the line of a lease that is not live", "`sim-lock: the lease {lease} is not live: its deadline has passed, or none was made`", "`sim-lock: the lease {lease} is not live: its deadline passed, or none was made`", "line not live"),
    ("the line of a lease that a drive end left", "until the next sweep: {reason}`", "until the next sweep, {reason}`", "line not ended"),
    ("the reason when no sweep took the lock", "`another sweep held the sweep lock for {seconds}s`", "`another sweep held the lock for {seconds}s`", "reason a drive end left its lease"),
    ("the reason when a sweep ran", "and `the sweep did not end it` when a", "and `the sweep failed` when a", "reason a drive end left its lease"),
    ("when a drive start makes its lease", "Once its command has exited 0,", "Once its command has started,", "makes its lease once its command has exited 0"),
    ("when a drive start makes its lease, against the ticket", "before the client lets the run's", "after the client lets the run's", "before the client lets the ticket go"),
    ("whose the lease's fields are", "`command` are the ticket's,", "`command` are the run's,", "session, cwd and command are the ticket's"),
    ("the disposition a drive start gives its lease", "its `disposition` is `delete`,", "its `disposition` is `keep`,", "disposition is the one that deletes"),
    ("the time the deadline of a new lease counts from", "from the time the client makes it.", "from the time the client reads it.", "deadline is the cap from the time the client makes it"),
    ("what owns the device until the lease does", "and the lease after.", "and no one after.", "the ticket owns the device until the lease does"),
    ("what a command that failed leaves", "status leaves no lease, and its device", "status leaves a lease, and its device", "leaves no lease"),
    ("what a lease holds", "run's slot is free again once its command has ended.", "run's slot is free again once its client has ended.", "a lease holds no slot"),
    ("what a renewal moves the deadline to", "to the lease cap from now. `drive end`", "to the lease cap from the start. `drive end`", "a renewal moves the deadline to the cap from now"),
    ("what a drive end makes of its lease", "lease due, by setting its deadline to now, and runs a sweep,", "lease due, by setting its deadline to its cap, and runs a sweep,", "an end makes a live lease due and runs a sweep"),
    ("what the sweep of a drive end does with the lease", "clears the lease; it exits 0", "keeps the lease; it exits 0", "deletes the device and clears the lease"),
    ("when a drive end is made", "whichever sweep removed it.", "whichever sweep it ran.", "an end is made when the lease's record is gone"),
    ("what a lease that a drive end left is", "so no renewal revives it and the next sweep carries out its end.", "so a renewal revives it and the next sweep carries out its end.", "is due and is renewed by no one"),
    ("whether a drive verb waits for a slot", "Neither verb waits for a slot.", "Each verb waits for a slot.", "neither verb waits for a slot"),
    ("what a drive verb refuses", "refuses a lease that is not live, whether or not a sweep has cleared its record, and a name that no", "refuses a lease that is not live, and a name that no", "is refused in the same way"),
    ("which verbs start a sweep after their first attempt", "A `run` or a `drive start` starts one after its first attempt to take a slot has ended and what", "A `run` starts one after its first attempt to take a slot has ended and what", "a run and a drive start start a sweep after their first attempt"),
    ("which verbs start a sweep after their output", "and `status` and `drive renew` start one after their output", "and `status` starts one after its output", "status and a drive renew start one after their output"),
    ("when a drive verb that finds no live lease starts a sweep", "that finds no live lease starts one after its line on stderr.", "that finds no live lease starts none.", "that finds no live lease starts one after its line"),
    ("whether a drive end starts a sweep after its own", "which starts none after it.", "which starts one after it.", "a drive end runs a sweep and starts none after it"),
    ("how the sweep of a drive end waits", "runs waits in the same way.", "runs does not wait.", "the sweep of a drive end waits for the lock as the sweep verb does"),
    ("the line of a drive start that finds the lease cap not named", "run configure first`", "run configurations first`", "line cap not named"),
    ("the code of a drive start that finds the lease cap not named", "or a `drive start` or a `drive attach` found a state root whose configuration does not name the lease cap", "or a `drive start` or a `drive attach` found a state root whose configuration is odd", "a drive start or a drive attach that finds the lease cap not named"),
    ("what the row of a drive start says of a root whose cap is not named", "it is refused first (see", "it is waited for (see", "is refused first when the cap is not named"),
    ("whether a drive start makes its lease on a root whose cap is not named", "and makes no lease there", "and makes its lease there", "a drive start is refused on a root whose configuration is missing or does not name the lease cap"),
    ("whether a drive renew and a drive end are refused for a cap that is not named", "Neither is refused for a configuration that does not name the lease cap", "Each is refused for a configuration that does not name the lease cap", "neither a drive renew nor a drive end is refused"),
    ("whether the setting version 2 added is a breaking change", "and that is a breaking change", "and that is an addition", "its addition is a breaking change"),
    ("how a client of version 2 reads a file of version 1", "as the setting's default", "as an error", "reads a file of version 1 as the setting's default"),
    ("what configure of version 2 writes", "and `configure` of version 2", "and `configure` of version 1", "configure of version 2 writes it"),
    ("what a client of version 1 exits with", "and exits 78 naming it", "and exits 79 naming it", "a client of version 1 refuses a file that names the setting"),
    ("which verbs of a client of version 1 a configured root is closed to", "is closed to every verb", "is closed to every client", "closed to every verb of a client of version 1 but configure"),
    ("what the configure of a client of version 1 does to a root", "which reads no file and writes the configuration over", "which reads the file and keeps its settings", "the configure of a client of version 1 reads no file"),
    ("whether a root with no configuration is closed", "A root with no configuration is not closed", "A root with no configuration is closed", "a root with no configuration is not closed"),
    ("what a client of version 1 does on a root with no configuration", "a client of version 1 runs on it", "a client of version 1 refuses it", "a root with no configuration is not closed"),
    ("whether a root whose file is of version 1 is closed", "Nor is a root whose file is of version 1", "Nor is a root whose file is of version 2", "a root whose file is of version 1 is not closed either"),
    ("what the sweep of a client of version 1 reads", "sweep reads no lease", "sweep reads every lease", "the sweep of a client of version 1 reads no lease"),
    ("what the sweep of a client of version 1 does with a leased device", "so it deletes the device of a dead ticket", "so it keeps the device of a dead ticket", "the sweep of a client of version 1 reads no lease"),
    ("where a client of version 2 makes a lease", "makes a lease only on a root whose", "makes a lease on any root whose", "makes a lease only on a root whose configuration names the setting"),
    ("what writes the setting a lease needs", "names the setting, which `configure` of version 2 writes", "names the setting, which `configure` of version 2 reads", "makes a lease only on a root whose configuration names the setting"),
    ("when a drive start on any other root is refused", "is refused, before it waits for a slot, runs its command or starts a sweep", "is refused, once it has waited for a slot", "refused before it waits for a slot, runs its command or starts a sweep"),
    ("the code of a drive start on any other root", "and exits 78 with", "and exits 79 with", "that refusal exits with the code of a configuration it cannot use"),
    ("what the line of a drive start on any other root says", "that says to run `configure` first", "that says to run `configure` later", "that refusal exits with the code of a configuration it cannot use"),
    ("which sweep gives the reason for the end of a drive", "made due when the sweep that the end runs", "made due when a sweep runs", "when the end's own sweep deletes it"),
    ("which sweep gives the reason of the deadline for a lease the end made due", "A sweep that gets to the device first", "A sweep that gets to the device second", "a sweep that gets to the device before the end's own gives the reason of the deadline"),
    ("when that sweep gets to the device", "once the end has made the lease due", "once the end has made the lease live", "a sweep that gets to the device before the end's own gives the reason of the deadline"),
    ("what that sweep gives", "all the same. The sweep reads", "never. The sweep reads", "a sweep that gets to the device before the end's own gives the reason of the deadline"),
    ("when the reason for the end of a drive is given", "and the sweep is the one that the end ran", "and the sweep is any sweep", "the deletion log's reason"),
    ("the verb that attaches", "| `drive attach [--wait-limit SECONDS] DEVICE` |", "| `drive adopt [--wait-limit SECONDS] DEVICE` |", "verb"),
    ("the run a drive attach makes", "as an interactive run of kind `startup`, takes a slot", "as a batch run of kind `startup`, takes a slot", "the run of drive attach"),
    ("what the row of a drive attach says of a root whose cap is not named", "it is refused first (see \"Version\") |", "it is waited for (see \"Version\") |", "is refused first when the cap is not named"),
    ("whether a drive attach is refused on a root whose cap is not named", "A `drive attach` is refused there in", "A `drive attach` is made there in", "a drive attach is refused on such a root in the same way"),
    ("the code of an attach that was refused", "| 91 |", "| 95 |", "EXIT_ATTACH_REFUSED"),
    ("the code of an attach that gave up", "| 92 |", "| 95 |", "EXIT_ATTACH_HELD"),
    ("how long after a deadline the code of an attach that gave up says it waited", "one sweep (60 seconds) after the deadline", "one sweep (30 seconds) after the deadline", "attach wait in its code"),
    ("whether a release record is a lease that a drive end left", "unless the record has become a release record", "even when the record has become a release record", "a release record is no lease that is left"),
    ("what the row of the configuration code says of an attach", "or a `drive start` or a `drive attach` found a state root", "or a `drive start` found a state root", "a drive start or a drive attach that finds the lease cap not named"),
    ("the line of the boot of an attach that ran over its limit", "the simulator is not leased, and is left as it is`", "the simulator is not leased, and is deleted`", "line boot limit"),
    ("the lines of a drive attach", "`device: {device}`, `name: {name}`, `lease: {lease}` and `deadline: {deadline}`, in this order", "`device: {device}`, `lease: {lease}`, `name: {name}` and `deadline: {deadline}`, in this order", "stdout lines"),
    ("what the device line of a drive attach is", "For a `drive attach`, `{device}` is the simulator's identifier, as", "For a `drive attach`, `{device}` is the simulator's name, as", "the device line is the simulator's identifier as the listing gives it"),
    ("what the name line of a drive attach is", "simulator's name, and `{lease}` is its identifier too", "simulator's address, and `{lease}` is its identifier too", "the name line is the simulator's name"),
    ("what the lease line of a drive attach is", "`{lease}` is its identifier too, which is the name that `drive renew` and", "`{lease}` is its name too, which is the name that `drive renew` and", "the lease line is its identifier too"),
    ("where the output of a boot is", "What the boot command wrote comes before the lines.", "What the boot command wrote comes after the lines.", "what the boot command wrote comes before the lines"),
    ("when a drive attach prints no line", "that gives up, or whose boot exits with another status prints no line.", "that gives up, or whose boot exits with another status prints its lines.", "a drive attach that is refused, gives up or whose boot failed prints no line"),
    ("when a drive attach starts a sweep", "another after each later attempt that finds the lease it waits for past its deadline (see", "none after each later attempt that finds the lease it waits for past its deadline (see", "a drive attach starts one after its first attempt and after each later one"),
    ("the disposition of the lease of an attach", "Its lease is one whose disposition is `shutdown` (see \"Leases\"), so", "Its lease is one whose disposition is `delete` (see \"Leases\"), so", "the lease of an attach is one of the shutdown disposition"),
    ("whether the broker deletes an attached simulator", "the broker shuts the simulator down some time after the lease has ended, and never deletes it.", "the broker shuts the simulator down some time after the lease has ended, and then deletes it.", "the simulator is never deleted"),
    ("what the device of an attach is", "`DEVICE` is the identifier of a simulator, in any letter case, or its name.", "`DEVICE` is the identifier of a simulator, in capitals, or its name.", "the device is an identifier in any letter case or a name"),
    ("which simulator is taken first", "takes the simulator that has the identifier, or else", "takes the simulator that bears the name, or else", "the identifier is taken first"),
    ("whether a simulator with the prefix is refused", "It refuses a simulator whose name has the prefix", "It takes a simulator whose name has the prefix", "a simulator with the prefix, a name two bear"),
    ("what is done with a name that two simulators bear", "a name that two simulators bear, which it asks to be given as", "a name that two simulators bear, which it takes the first of as", "a simulator with the prefix, a name two bear"),
    ("what is done with a device no simulator has", "a `DEVICE` that is neither the identifier nor the name of a simulator", "a `DEVICE` that is not the identifier of a simulator", "a simulator with the prefix, a name two bear"),
    ("what a refusal does", "that does not come. A refusal leases nothing, exits with the code of \"Exit codes\" for an attach that is", "that does not come. A refusal leases a simulator, exits with the code of \"Exit codes\" for an attach that is", "a refusal leases nothing, exits with its code"),
    ("when an attach looks the simulator up first", "The first look at the", "The second look at the", "the first look is made before a ticket or a sweep"),
    ("how the identifiers of a refusal are joined", "name, in the order of the listing and joined by `, `, `{count}` is their number,", "name, in the order of the listing and joined by `; `, `{count}` is their number,", "the texts name a simulator as the listing gives it"),
    ("what the argument of a refusal is", "`DEVICE` as it was given, and `{reason}` is what", "`DEVICE` as it was resolved, and `{reason}` is what", "the texts name a simulator as the listing gives it"),
    ("what names the device of an attach's ticket", "in a ticket whose `device` is the simulator's", "in a ticket whose `device` is the simulator's name, not its", "the ticket names the device by its identifier"),
    ("the command of an attach's ticket", "`xcrun simctl bootstatus {identifier} -b`", "`xcrun simctl boot {identifier}`", "attach command"),
    ("the run of an attach", "An attach waits as an interactive run of kind `startup`,", "An attach waits as a batch run of kind `startup`,", "the run of an attach"),
    ("when an attach's ticket needs a slot", "`false` when the listing shows the simulator `Booted`, and `true` when it shows it in any other state.", "`true` when the listing shows the simulator `Booted`, and `false` when it shows it in any other state.", "the ticket needs a slot unless the simulator is booted"),
    ("what a simulator that is booted waits for", "its holder alone, taking no slot and no CPU sample.", "its holder and for a slot, taking no CPU sample.", "waits for its holder alone"),
    ("what is done once the holder of a simulator that is booted is gone", "Once nobody holds it the attach lists the", "Once nobody holds it the attach leases the", "no longer booted once its holder is gone"),
    ("what a simulator that is not booted waits for", "A simulator that is not booted is waited for as any interactive run is, for its holder and then for a", "A simulator that is not booted is waited for as a batch run is, for its holder and then for a", "a simulator that is not booted waits for its holder and then for a slot"),
    ("where the boot runs", "Once the ticket is admitted its command runs under the slot and the wrapper, as a `drive", "Once the ticket is admitted its command runs outside the slot and the wrapper, as a `drive", "the boot runs under the slot and the wrapper"),
    ("how long a boot may run", "for no longer than 120 seconds", "for no longer than 60 seconds", "attach boot limit"),
    ("when an attach makes its lease", "When the command exits 0 the attach makes its lease with", "When the command exits 0 the attach makes its lease after", "the lease is made when the boot has exited 0"),
    ("what a boot that failed leaves", "A boot that exits with another status leaves no lease, and its status is", "A boot that exits with another status leaves a lease, and its status is", "a boot that exits with another status leaves no lease"),
    ("what the line for the boot of an attach says", "which does not tell its reader to delete the simulator", "which tells its reader to delete the simulator", "a boot over its limit is killed"),
    ("what a client that is killed leaves", "killed while the boot runs leaves the slot and the ticket held until the boot has ended", "killed while the boot runs frees the slot and the ticket held until the boot has ended", "a client that is killed while the boot runs leaves the slot and the ticket held"),
    ("how an attach makes its lease", "over, with the lease lock held.", "over, with no lock held.", "the lease is made by taking the simulator over"),
    ("the disposition of a lease of an attach", "`session`, `cwd` and `command` are the ticket's, its `disposition` is `shutdown`, and its deadline is", "`session`, `cwd` and `command` are the ticket's, its `disposition` is `delete`, and its deadline is", "the lease is made by taking the simulator over"),
    ("the deadline of a lease of an attach", "the lease cap from the time the attach makes it.", "the lease cap from the time the attach queued.", "the lease is made by taking the simulator over"),
    ("what is done with a release record that is live", "A release record that is live is replaced whole, and", "A release record that is live is left whole, and", "a release record that is live is replaced whole"),
    ("whether a take-over needs a boot", "the simulator needs no boot for it.", "the simulator needs a boot for it.", "the simulator needs no boot"),
    ("what stands in the way of an attach", "A lease that a session holds, and a release record that has", "A lease that a session holds, and a release record that has not", "a record in the way sends the attach back to wait"),
    ("whether the wait for a lease is bounded", "The wait for a lease is bounded, so that a holder that renews for ever cannot hold an attach for", "The wait for a lease is not bounded, so that a holder that renews for ever cannot hold an attach for", "the wait for a lease is bounded"),
    ("how long the bound is", "The bound is one sweep, 60 seconds, after", "The bound is one sweep, 30 seconds, after", "attach sweep"),
    ("what the bound counts from", "past its deadline, and the renewals", "past its deadline, and no renewals", "the bound is one sweep after the first deadline"),
    ("whether a simulator that a ticket is booting has a deadline", "has no deadline: its attach", "has a deadline: its attach", "has no deadline and is waited for to the timeout"),
    ("how long a simulator that a ticket is booting is waited for", "until the timeout of 3600 seconds", "until the timeout of 1800 seconds", "attach timeout"),
    ("when an attach starts a sweep of its own", "starts a sweep at each of its attempts after the first", "starts a sweep at its first attempt after the first", "starts a sweep at each attempt after the first"),
    ("what an attach that reaches its bound does", "held the attach leases nothing, and exits with the code of \"Exit codes\" for an attach that gave up,", "held the attach leases the simulator, and exits with the code of \"Exit codes\" for an attach that gave up,", "a bound that is reached leaves nothing leased"),
    ("what the reason of an attach that gave up names", "for a lease that is live it names the session that holds the simulator and the", "for a lease that is live it names the session that holds the simulator and not the", "a bound that is reached leaves nothing leased"),
    ("what a wait for a slot that reaches the timeout exits with", "A wait that reaches the timeout for a slot, with the simulator free,", "A wait that reaches the timeout for a slot, with the simulator held,", "a wait that reaches the timeout for a slot with the simulator free"),
    ("what an attach does once its lease is made", "When the lease is made the attach prints the lines of \"Lines on stdout\" and exits 0.", "When the lease is made the attach prints the lines of \"Lines on stdout\" and exits 1.", "a lease that is made prints the lines and exits 0"),
    ("what a renewal moves", "moves the deadline of its lease as it moves any lease's.", "moves the deadline of its lease to the cap from the start.", "a renewal moves the deadline of the lease as it moves any lease's"),
    ("what the sweep of a drive end does with the lease of an attach", "that it runs releases the lease into a release record (see \"The sweep\"): the simulator stays booted and", "that it runs deletes the simulator (see \"The sweep\"): the simulator stays booted and", "an end makes the lease due and the sweep releases it"),
    ("what an attach of a released simulator does", "listed for as long as the record is live, and an attach of it in that time takes the record over with", "listed for as long as the record is live, and an attach of it in that time boots it again with", "an end makes the lease due and the sweep releases it"),
    ("what the next sweep does once the record is not live", "Once the record is not live the next sweep shuts the simulator down, clears the record and", "Once the record is not live the next sweep leaves the simulator booted, clears the record and", "once the record is not live the next sweep shuts the simulator down"),
    ("what is released whichever carries out its end", "A lease that is not live is released in the same way", "A lease that is not live is cleared in the same way", "a lease that is not live is released whichever of an end and a sweep"),
    ("what is left as it was found", "A simulator that no one has attached is left as it was found: no sweep shuts", "A simulator that no one has attached is shut down as it was found: no sweep shuts", "a simulator that no one has attached is left as it was found"),
    ("what a lease of the added disposition has more than version 2's", "has one field more than a lease of", "has the same fields as a lease of", "has one field more than version 2's"),
    ("the name of the field a lease of the added disposition has more", "version 2 has, `booted_at`, as a part of the form", "version 2 has, `kept_at`, as a part of the form", "has one field more than version 2's"),
    ("what the field adds to what version 3 breaks", "it adds nothing to what", "it adds to what", "has one field more than version 2's"),
    ("what a lease of the disposition that version 2 had is", "and a lease whose disposition is `delete` has no such field", "and a lease whose disposition is `delete` has such a field", "a lease of the disposition delete is the record version 2 made"),
    ("whether the event version 3 added to the sweep log is an addition", "which is an addition too: no client reads a", "which is a breaking change too: no client reads a", "the event of the sweep log that version 3 added is an addition"),
    ("what the event version 3 added to the sweep log is called", "also gets the event `device left booted`", "also gets the event `device left alone`", "the event of the sweep log that version 3 added is an addition"),
    ("what a lease of the added disposition has that the other has not", "has a field that a lease of the other has not, `booted_at`", "has a field that a lease of the other has, `booted_at`", "has a field that the other has not"),
    ("what the boot time of a lease is while a session holds it", "an empty string while a session holds the lease, and in a release record it is the time the listing", "an empty string while a session holds the lease, and in a release record it is the time the sweep", "which is empty while a session holds the lease"),
    ("when a sweep shuts down the device of a release record", "passed, unless the device has been booted again since, and it deletes no such device.", "passed, whether or not the device has been booted again since, and it deletes no such device.", "unless it was booted again"),
    ("what a release record keeps besides the device", "which keeps the device as it is, and the device's boot time (see", "which keeps the device as it is, and the device's name (see", "and its boot time"),
    ("which device of a release record is shut down", "and gives the boot time that the record kept.", "and gives a boot time.", "shows it booted with the boot time the record kept"),
    ("which field of a listing a boot time is the text of first", "The boot time of a simulator is the text of `lastBootedAt` in", "The boot time of a simulator is the text of `lastUsedAt` in", "the text of its entry's lastBootedAt or else its lastUsedAt"),
    ("which field of a listing a boot time is the text of otherwise", "entry has no such text, of `lastUsedAt`, as the listing wrote it.", "entry has no such text, of `lastSeenAt`, as the listing wrote it.", "the text of its entry's lastBootedAt or else its lastUsedAt"),
    ("when two boot times are the same", "their texts are the same, and a sweep reads none as a time.", "their instants are the same, and a sweep reads each as a time.", "two boot times are the same when their texts are"),
    ("whether a missing boot time is the same as another", "no boot time is the same as another, a missing one included.", "a missing boot time is the same as another.", "which is the same as no other, a missing one included"),
    ("what a device whose boot time is not the record's is", "is left booted when its", "is shut down when its", "left booted when its boot time is not the one the record kept"),
    ("what a device with no boot time or a record with none is", "and when it has none or the record kept none", "and when it has none or the record kept one", "or either has none"),
    ("what the sweep says and does when a device is left booted", "The sweep says so in the sweep log and clears the record, with the lease lock held", "The sweep says nothing in the sweep log and clears the record, with the lease lock held", "the sweep log says so"),
    ("whether the boot time has limits", "and has limits.", "and has none.", "the boot time guards against shutting down a device that someone booted again"),
    ("what a boot before the sweep that releases a lease is", "is the boot that the release record keeps: the device is shut down once the record is not live.", "is the boot that the release record keeps: the device is left booted once the record is not live.", "a boot after the deadline of an attach's lease and before the sweep that releases it"),
    ("whether a boot between a listing and a shutdown is seen", "its call of the shutdown is not seen", "its call of the shutdown is seen", "a boot in the seconds between a sweep's listing and its call of the shutdown"),
    ("what a boot time that moves by use is", "that the guard errs toward leaving a device booted.", "that the guard errs toward shutting a device down.", "a boot time that changes while the device stays booted"),
    ("what the next sweep does when the simulator was booted again", "unless the simulator was booted again since (see \"The sweep\")", "whether or not the simulator was booted again since (see \"The sweep\")", "unless the simulator was booted again since"),
    ("what a client killed in the boot makes", "run, and makes no lease: the simulator that the boot leaves booted has none, stays booted, and is", "run, and makes a lease: the simulator that the boot leaves booted has none, stays booted, and is", "makes no lease, and the simulator it booted stays booted"),
    ("what shuts down a simulator that a client killed in the boot left booted", "shut down by no sweep, since a sweep shuts down only the device of a release record.", "shut down by a sweep, since a sweep shuts down only the device of a release record.", "makes no lease, and the simulator it booted stays booted"),
    ("the boot time among the fields of a lease", "| `booted_at` |", "| `booted` |", "lease fields"),
    ("what the boot time of a lease is for", "only for a lease whose `disposition` is `shutdown`: an empty string", "for every lease: an empty string", "'booted_at' does not say that it is"),
    ("the boot time in the example of a lease that a session holds", "\"disposition\": \"shutdown\", \"booted_at\": \"\"}", "\"disposition\": \"shutdown\", \"booted_at\": \"2026-11-26T17:41:07Z\"}", "its 'booted_at' is not empty"),
    ("the boot time in the example of a release record", "\"disposition\": \"shutdown\", \"booted_at\": \"2026-11-26T17:41:07Z\"}", "\"disposition\": \"shutdown\"}", "lease example, line 3: its keys are"),
    ("the kind of boot time in the example of a release record", "\"booted_at\": \"2026-11-26T17:41:07Z\"", "\"booted_at\": 1795719600", "its 'booted_at' is not a string"),
    ("the boot time in the example of a lease of a delete", "\"deadline\": 1795719600, \"disposition\": \"delete\"}", "\"deadline\": 1795719600, \"disposition\": \"delete\", \"booted_at\": \"\"}", "lease example, line 1: its keys are"),
    ("the event of a simulator left booted", "| `device left booted` |", "| `device left on` |", "sweep events"),
    ("the event of a simulator left booted in the sweep log's example", "\"event\": \"device left booted\"", "\"event\": \"device left on\"", "sweep log example"),
    ("whether the wait limit keeps the version", "option of \"Verbs\" keeps the version, and is neither", "option of \"Verbs\" raises the version, and is neither", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("whether the wait limit is an addition", "is neither an addition nor a breaking", "is an addition, not a breaking", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("whether the wait limit is a breaking change", "nor a breaking", "but a breaking", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("whether a record carries the wait limit", "that no record carries, and it adds no record, file or", "that a record carries, and it adds a record, file or", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("whether the wait limit changes the state root", "directory to the state root and changes none", "directory to the state root and changes some", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("whether a client with the wait limit and one without it share a root", "so a client that has it and one that has not share a", "so a client that has it and one that has not share no", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("the option that the version's section names", "The `--wait-limit` option of \"Verbs\" keeps", "The `--wait` option of \"Verbs\" keeps", "the wait limit keeps the version and is neither an addition nor a breaking change"),
    ("the wait limit of the run verb", "| `run [--wait-limit SECONDS] [--] COMMAND [ARGUMENT...]` |", "| `run [--] COMMAND [ARGUMENT...]` |", "wait limit option of a verb"),
    ("the wait limit of the verb that starts a drive", "| `drive start [--wait-limit SECONDS] [--] COMMAND", "| `drive start [--] COMMAND", "wait limit option of a verb"),
    ("the wait limit of the verb that attaches", "| `drive attach [--wait-limit SECONDS] DEVICE` |", "| `drive attach DEVICE` |", "wait limit option of a verb"),
    ("a wait limit of the verb that renews", "| `drive renew LEASE` |", "| `drive renew [--wait-limit SECONDS] LEASE` |", "wait limit option of a verb"),
    ("a wait limit of the verb that ends", "| `drive end LEASE` |", "| `drive end [--wait-limit SECONDS] LEASE` |", "wait limit option of a verb"),
    ("the name of the wait limit in the row of the run verb", "| `run [--wait-limit SECONDS]", "| `run [--wait SECONDS]", "wait limit option of a verb"),
    ("the verbs that take the wait limit", "`run`, `drive start` and `drive attach` take one option,", "`run` and `drive start` take one option,", "the three verbs that wait for a grant take the option"),
    ("what the wait limit counts", "which is the most seconds", "which is the most minutes", "the three verbs that wait for a grant take the option"),
    ("the name of the wait limit", "take one option, `--wait-limit SECONDS`,", "take one option, `--wait SECONDS`,", "wait limit option"),
    ("where the wait limit goes", "It is the first word after the verb, after `start` or `attach` for `drive`:", "It is the last word of the line:", "the option is the first word after the verb"),
    ("what a wait limit after the dashes is", "or after the first word of a command, is a word of the command,", "or after the first word of a command, is a limit as well,", "the option after a `--`"),
    ("what a wait limit after the device is", "after the device of an attach is refused.", "after the device of an attach is taken.", "the option after the device of an attach is refused"),
    ("how the wait limit is written", "digits 0 to 9 and nothing else, and", "digits 0 to 9 and anything else, and", "the value is written with the digits 0 to 9"),
    ("what a wait limit of another text is", "with any other text, or with a number", "with any other text, but with a number", "an option with no value"),
    ("the code of a wait limit that is refused", "which exits 64 before the environment is read.", "which exits 65 before the environment is read.", "wait limit usage code"),
    ("when a wait limit is refused", "before the environment is read. Without the option the", "after the environment is read. Without the option the", "the usage error is made before the environment is read"),
    ("the least wait limit", "`SECONDS` is a whole number from 1 to 3600, written with the", "`SECONDS` is a whole number from 2 to 3600, written with the", "wait limit least"),
    ("the most wait limit", "`SECONDS` is a whole number from 1 to 3600, written with the", "`SECONDS` is a whole number from 1 to 7200, written with the", "wait limit most"),
    ("the limit of a call that gives none", "limit is the timeout, 3600 seconds, which is the most", "limit is the timeout, 1800 seconds, which is the most", "wait limit default"),
    ("what the timeout is to the wait limit", "which is the most the option allows.", "which is the least the option allows.", "which is the most the option allows"),
    ("what gives the wait limit", "no environment variable and no setting of the configuration gives it.", "an environment variable or a setting of the configuration gives it.", "the option is of the command line alone"),
    ("what the wait limit takes the place of", "The wait limit takes the timeout's place.", "The wait limit takes the run limit's place.", "the wait limit takes the timeout's place"),
    ("where the seconds of the wait limit count from", "The seconds count from the first attempt of the call, and are", "The seconds count from the first attempt of each wait, and are", "the seconds count from the first attempt of the call"),
    ("what a call that waits again waits for", "waits for what is left of its limit.", "waits for the whole of its limit again.", "a call that waits again waits for what is left of its limit"),
    ("when a wait gives up at its limit", "have reached the limit, so a limit that is not a", "have passed the limit, so a limit that is not a", "the wait gives up after the first failed attempt"),
    ("where a limit that is not a multiple of the poll period ends the wait", "ends the wait at the next poll after it.", "ends the wait at the poll before it.", "a limit that is not a multiple of the poll period"),
    ("the line of giving up of the wait limit", "`sim-lock: gave up after {waited}s: {reason}`", "`sim-lock: gave up after {waited}s, {reason}`", "wait limit line"),
    ("what the seconds of the line of giving up count", "where `{waited}` is the seconds counted at that", "where `{waited}` is the limit of that", "a call that gives up prints the line of giving up"),
    ("what a call that gives up does with its ticket", "Its ticket is let go and so is dead", "Its ticket is kept and so is live", "the ticket of a call that gives up is let go"),
    ("what a call that gives up runs", "it runs nothing,", "it runs its command,", "a call that gives up runs nothing"),
    ("the code of a call that gives up", "for a wait that reached the timeout, or for an attach", "for a wait that reached the run limit, or for an attach", "a call that gives up exits with the code"),
    ("what an attempt that is granted at the limit is", "is a grant whatever the seconds", "is a giving up whatever the seconds", "an attempt that takes a slot or clears a ticket that needs none is a grant"),
    ("what the wait limit bounds", "The wait limit bounds the wait and nothing after it:", "The wait limit bounds the wait and the command after it:", "the wait limit bounds the wait and nothing after it"),
    ("what limit a command that is granted its slot runs to", "been granted its slot runs to the run limit,", "been granted its slot runs to the wait limit,", "a command that has been granted its slot runs to the run limit"),
    ("what limit the boot of an attach runs to", "and the boot of an attach to its own limit.", "and the boot of an attach to the wait limit.", "the boot of an attach runs to its own limit"),
    ("where an attach counts its wait limit from", "counts it from its first attempt over all its waits, and", "counts it from the first attempt of each wait, and", "an attach counts its wait limit from its first attempt"),
    ("what ends the wait of an attach that has a wait limit", "its wait ends at the first of the limit and the bound, when it has one.", "its wait ends at the bound, when it has one.", "its wait ends at the first of the limit and the bound"),
    ("what an attach that gives up at its limit leases", "attach leases nothing and prints the line of giving up,", "attach leases the simulator and prints the line of giving up,", "when the limit ends the wait the attach leases nothing"),
    ("when an attach that gives up at its limit exits with the code of a held simulator", "attach that gave up when the simulator was held at its last attempt,", "attach that gave up when the simulator was held at its first attempt,", "the attach exits with the code of an attach that gave up when the simulator was held at its last attempt"),
    ("what limit the boot of a simulator that is not booted runs under", "runs under its own limit, whatever the wait", "runs under the wait limit, whatever the wait", "the boot of a simulator that is not booted runs under its own limit"),
    ("what ends a wait with the code of the timeout", "the wait reached the timeout, or the wait limit of the call, and the command did not run", "the wait reached the timeout, and the command did not run", "the wait limit ends a wait with the code of the timeout"),
    ("what ends the wait of an attach with the code of a held simulator", ", or at the wait limit of the call when that came first, and leased nothing", ", and leased nothing", "the wait limit ends an attach's wait for a held simulator"),
    ("where a call takes its own limit on its wait from", "in place of the timeout, from its command", "in place of the timeout, from its environment", "a call may give its own wait limit"),
    ("what a first word that begins with the option and an equals sign is", "`--wait-limit=5` does, is never the command: it is a usage error", "`--wait-limit=5` does, is the command: it is a usage error", "a first word that begins with the option and an equals sign is never the command"),
    ("what a first word that begins with the option and an equals sign is refused with", "it is a usage error that names the form to write,", "it is a usage error that names no form to write,", "a first word that begins with the option and an equals sign is never the command"),
    ("the form that a first word that begins with the option and an equals sign is refused with", "`--wait-limit SECONDS`, with the number as a word of its own.", "`--wait-limit=SECONDS`, with the number as a word of its own.", "a first word that begins with the option and an equals sign is never the command"),
    ("what a first word that is never the command begins with", "A first word that begins with `--wait-limit=`, as", "A first word that begins with `--wait=`, as", "a first word that begins with the option and an equals sign is never the command"),
    ("what the limit counts the time of", "The limit counts the call's", "The limit counts each wait's", "the limit counts the call's time from its first attempt, including any time spent between waits"),
    ("whether the time between two waits counts", "including any time spent between waits,", "excluding any time spent between waits,", "the limit counts the call's time from its first attempt, including any time spent between waits"),
    ("what a wait that begins with the limit used up does", "gives up at its first failed", "gives up at its last failed", "the limit counts the call's time from its first attempt, including any time spent between waits"),
    ("the line of a repeat of the wait limit", "`sim-lock: still waiting after {waited}s: {reason}`", "`sim-lock: still waiting after {waited}s, {reason}`", "the line of a repeat says the seconds counted at its attempt"),
    ("where the seconds of the line of a repeat count from", "counted at its attempt, from the first attempt of the call, in a second wait as in the first;", "counted at its attempt, from the first attempt of its wait, in a second wait as in the first;", "the line of a repeat says the seconds counted at its attempt"),
    ("where the marks of the repeats are taken from", "taken from the first attempt of each wait.", "taken from the first attempt of the call.", "the marks of the repeats are those of the lock protocol, taken from the first attempt of each wait"),
    ("whose marks the repeats have", "are those of `LOCK-PROTOCOL.md` section 5.1,", "are those of `PROTOCOL.md` section 5.1,", "the marks of the repeats are those of the lock protocol, taken from the first attempt of each wait"),
    ("what the stderr lines say of the waiting lines of a call that has a wait limit", "seconds of the last two counted as \"Verbs\" says for a call that has a wait limit.", "seconds of the last two counted as \"Verbs\" says for a call that has no wait limit.", "how a wait limit counts the seconds of the waiting lines"),
    ("a path that joined version 3", "`state/places.json`, which the kept places keep", "`state/place.json`, which the kept places keep", "joined in version 3"),
    ("a path lost from those that joined version 3", "`state/places.json`, which the kept places keep.", "which the kept places keep.", "joined in version 3"),
    ("whether the kept place keeps the version", "keeps the version and is an addition.", "raises the version and is an addition.", "the kept place keeps the version and is an addition"),
    ("whether the kept place is an addition", "keeps the version and is an addition.", "keeps the version and is a breaking change.", "the kept place keeps the version and is an addition"),
    ("whether the file of the kept place is one that no earlier client reads or writes", "is a file that no earlier client reads or writes,", "is a file that an earlier client reads or writes,", "its file is one that no earlier client reads or writes"),
    ("what the kept place leaves of the records of an earlier client", "and it leaves every record an earlier client does read", "and it changes every record an earlier client does read", "it leaves every record an earlier client reads or writes as it was"),
    ("what a ticket that takes a place has", "has the fields of any ticket and", "has a field more than any ticket and", "a ticket that takes a place has the fields of any ticket"),
    ("how an earlier client reads the arrival of a ticket that took a place", "which an earlier client reads as the arrival of any other ticket.", "which an earlier client cannot read.", "which an earlier client reads as the arrival of any other ticket"),
    ("whether the kept place needs a migration or a drain", "So it needs no migration or drain.", "So it needs a migration or a drain.", "it needs no migration or drain"),
    ("what a client that predates the kept place does with the file", "A client that predates it keeps no place, takes none and leaves the", "A client that predates it keeps no place, takes none and removes the", "a client that predates it keeps no place"),
    ("what a client that has the kept place reads a root with no file as", "and a client that has it reads a root with no such file as a root with no places.", "and a client that has it refuses a root with no such file.", "a client that has it reads a root with no such file as a root with no places"),
    ("the path of the places in the root", "| `state/places.json` |", "| `state/place.json` |", "root path"),
    ("what the verbs' section says a call that gives up keeps", "A call that gives up keeps the place of its ticket for a call that is run again to take", "A call that gives up keeps the place of its ticket for ever", "a call that gives up keeps the place of its ticket"),
    ("what a call that gives up keeps", "therefore keeps the place of its ticket,", "therefore keeps nothing of its ticket,", "a call that gives up keeps the place of its ticket, and the ticket of a call that is run again takes it"),
    ("which ends of a wait keep a place", "the timeout or the bound of an attach ended the wait,", "the timeout ended the wait,", "a call keeps the place of its ticket when it prints the line of giving up"),
    ("whether a call keeps a place in any other case", "and in no other case:", "and in every other case:", "a call keeps the place of its ticket when it prints the line of giving up"),
    ("whether a granted ticket keeps a place", "granted a slot or cleared keeps none,", "granted a slot or cleared keeps one,", "a ticket that is granted a slot or cleared keeps no place"),
    ("whether a ticket that is ended by a signal keeps a place", "or cleared keeps none, and neither does one whose client", "or cleared keeps none, and so does one whose client", "a ticket that is granted a slot or cleared keeps no place"),
    ("what a place has of its ticket", "A place has the session, the project, the class and the kind of the ticket,", "A place has the session, the class and the kind of the ticket,", "a place has the session, the project, the class, the kind and the arrival of the ticket"),
    ("how long a place is kept", "120 seconds after the second the place is kept", "180 seconds after the second the place is kept", "a place has the session, the project, the class, the kind and the arrival of the ticket"),
    ("what the end of a place is counted from", "after the second the place is kept,", "after the second the call gave up,", "an end that comes the grace seconds after the second it is kept"),
    ("when the call reads the second a place is kept", "which the call reads once it holds", "which the call reads before it holds", "once it holds the gate"),
    ("when a place is not live", "is not live at it or after it.", "is live at it or after it.", "a place is live before its end and is not live at it or after it"),
    ("what a ticket takes of a place", "takes the `arrived` of", "takes the `polled` of", "a ticket that is made while a live place has its session, project, class and kind takes the arrival of the place as its own"),
    ("whether a place is gone once it is taken", "and the place is gone, so a place serves one ticket.", "and the place stays, so a place serves every ticket.", "a ticket that is made while a live place has its session, project, class and kind takes the arrival of the place as its own"),
    ("whether a place of another project is taken", "the four is not taken, and the project is one of them,", "the four is taken, and the project is one of them,", "a place that differs in the session, the project, the class or the kind is not taken"),
    ("which place a ticket takes of several", "takes the one with the earliest", "takes the one with the latest", "of several live places that have the four, the ticket takes the earliest arrival"),
    ("which place a ticket takes of two that arrived in the same second", "and the one kept first when two have the same.", "and the one kept last when two have the same.", "of several live places that have the four, the ticket takes the earliest arrival"),
    ("what the polled field of a ticket that took a place is", "The ticket's `polled` is the second it was made,", "The ticket's `polled` is the `arrived` of the place,", "the polled field of a ticket that took a place is the second it was made"),
    ("what reads the arrival a ticket took", "is the one that the order and the history read,", "is the one that the history reads,", "the arrival that a ticket took is the one that the order and the history read"),
    ("what a call that gives up again keeps", "the one that the place of a call that gives up again keeps,", "not the one that the place of a call that gives up again keeps,", "the arrival that a ticket took is the one that the order and the history read"),
    ("how a run that is run again ages and ranks", "and ranks as its first ticket would have.", "and ranks as a new ticket would.", "the arrival that a ticket took is the one that the order and the history read"),
    ("whether a ticket takes an arrival older than a wait can be", "takes no `arrived` that is older than a wait can be", "takes any `arrived` that is older than a wait can be", "a ticket takes no arrival older than a wait can be"),
    ("which of two seconds a ticket takes as its arrival", "it takes the later of the `arrived` of the place", "it takes the earlier of the `arrived` of the place", "the later of the arrival of the place"),
    ("how long before the ticket is made the second is", "and the second 3600 seconds before it is made", "and the second 3000 seconds before it is made", "the second the timeout before it is made"),
    ("what the age of an arrival is bounded by", "seconds being the timeout, so a run", "seconds being the run limit, so a run", "a ticket takes no arrival older than a wait can be"),
    ("how long a run that is run again at once carries its first arrival", "carries its first `arrived` for", "carries its first `arrived` beyond", "a ticket takes no arrival older than a wait can be"),
    ("whether the place a ticket takes is out of the file before the ticket is made", "A place that a ticket takes is out of the file before the ticket is made,", "A place that a ticket takes is out of the file after the ticket is made,", "a place that a ticket takes is out of the file before the ticket is made"),
    ("what a ticket that cannot be made takes with it", "takes the place with it:", "leaves the place where it was:", "so a ticket that cannot then be made takes the place with it"),
    ("what a call whose ticket cannot be made exits with", "the call exits 78,", "the call exits 75,", "so a ticket that cannot then be made takes the place with it"),
    ("when a call whose ticket could not be made arrives", "and the call that is run again arrives when its own ticket is made.", "and the call that is run again arrives when the ticket that could not be made did.", "so a ticket that cannot then be made takes the place with it"),
    ("whether the places only advise", "The places only advise, and a file of them that cannot be used stops no call.", "The places only advise, and a file of them that cannot be used stops every call.", "the places only advise, and a file of them that cannot be used stops no call"),
    ("what a call that cannot keep a place prints", "prints one line (see \"Lines on stderr\")", "prints no line (see \"Lines on stderr\")", "a call that cannot keep the place of its ticket prints one line after the line of giving up"),
    ("where the line of a place that cannot be kept comes", "after the line of giving up, and exits as it would have", "before the line of giving up, and exits as it would have", "a call that cannot keep the place of its ticket prints one line after the line of giving up"),
    ("what a call that cannot keep a place exits with", "if it had kept it: 75, or 92 for an attach.", "if it had kept it: 78.", "a call that cannot keep the place of its ticket prints one line after the line of giving up"),
    ("what a ticket that cannot take a place prints", "ticket that cannot take a place, for the same reason, prints one line when it is made", "ticket that cannot take a place, for the same reason, prints no line when it is made", "a ticket that cannot take a place prints one line when it is made"),
    ("when a ticket that cannot take a place arrives", "is made, as it would with no place.", "is made, as it would with a place.", "a ticket that cannot take a place prints one line when it is made"),
    ("what the places are read and written under", "The places are read and written under the gate,", "The places are read and written with no lock,", "the places are read and written under the gate"),
    ("where a ticket takes its place", "takes its place in the same hold of the gate", "takes its place in a hold of the gate before", "the places are read and written under the gate"),
    ("what a write of the places leaves out", "A write leaves out the places that are not live,", "A write keeps the places that are not live,", "a write leaves out the places that are not live"),
    ("whether a place that is not live is taken", "no ticket whether or not it has been left out.", "no ticket until it has been left out.", "a place that is not live is taken by no ticket whether or not it was left out"),
    ("what a sweep does with a place", "No sweep reads or removes a place,", "A sweep removes a place,", "no sweep reads or removes a place"),
    ("the variable of the session of a place", "When `CLAUDE_CODE_SESSION_ID` is unset the session is the client's parent process", "When `SESSION_ID` is unset the session is the client's parent process", "when the session variable is unset"),
    ("what a place is taken by when the session is the parent process", "of one that gave up only when both calls have the", "of one that gave up whatever the", "when the session variable is unset"),
    ("how the places are written", "One JSON object, written whole under the gate by the client that keeps a place", "One JSON object, written in place under the gate by the client that keeps a place", "the places are one JSON object"),
    ("how the places are read", "and read under the gate by every client that makes a ticket", "and read with no lock by every client that makes a ticket", "the places are one JSON object"),
    ("what a file that is not a record of places is read as", "is read as no places, and the next write replaces it whole.", "is read as an error, and the next write replaces it whole.", "a file that is not JSON, or not of this form, is read as no places"),
    ("whether a file of places that cannot be used stops a client", "stops no client: the client that meets", "stops every client: the client that meets", "a file that cannot be read or written at all stops no client"),
    ("what the client that meets a file of places that cannot be used does", "says so in a line that names the file", "says so in a line that names no file", "names the file and goes on"),
    ("the field of the places", "| `places` |", "| `kept` |", "the places are listed"),
    ("the fields of a place", "`kind`, `arrived` (the arrival of the ticket whose call gave up) and `until`", "`kind`, `arrived` (the arrival of the ticket whose call gave up) and `ends`", "a place is listed"),
    ("what the arrival of a ticket is", "or the `arrived` of the place it took", "or the `arrived` of the ticket it followed", "may be that of a place it took"),
    ("what the arrival of a grant is", "`arrived` (the arrival of its ticket)", "`arrived` (the second its ticket was made)", "a grant's arrival is that of its ticket"),
)  # fmt: skip


class NegativeControlTest(unittest.TestCase):
    """A change to one thing in a file is found, and a check cannot pass by finding nothing."""

    def changes_are_found(
        self,
        text: str,
        changes: Tuple[Tuple[str, str, str, str], ...],
        find: Callable[[str], List[str]],
    ) -> None:
        for what, old, new, word in changes:
            with self.subTest(what=what, old=old):
                self.assertIn(old, text, "the text this change starts from is not in the file")
                found = find(text.replace(old, new, 1))
                self.assertTrue(any(word in line for line in found), f"{word!r} not in {found}")

    def test_each_change_to_lock_protocol_is_found(self) -> None:
        self.changes_are_found(LOCK_TEXT, LOCK_CHANGES, lock_protocol_differences)

    def test_each_change_to_the_client_protocol_is_found(self) -> None:
        self.changes_are_found(CLIENT_TEXT, CLIENT_CHANGES, client_protocol_differences)

    def test_a_file_with_nothing_in_it_differs_in_every_check(self) -> None:
        for what, checks in (("LOCK-PROTOCOL.md", LOCK_CHECKS), ("PROTOCOL.md", CLIENT_CHECKS)):
            for check in checks:
                with self.subTest(file=what, check=check.__name__):
                    try:
                        found = check("")
                    except Missing:
                        continue  # the check names what it could not find
                    self.assertTrue(found, "the check passed on a file with nothing in it")

    def test_a_change_to_one_thing_is_found_in_that_check_alone(self) -> None:
        found = lock_protocol_differences(LOCK_TEXT.replace("| 75 | the wait reached", "| 76 | the wait reached", 1))
        self.assertEqual(len(found), 1, found)
        found = client_protocol_differences(CLIENT_TEXT.replace("has waited 600 seconds", "has waited 300 seconds", 1))
        self.assertEqual(len(found), 1, found)


class ConformanceCase(unittest.TestCase):
    """A scratch family, a fake clock and machine, and a leaf over them."""

    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.lock = os.path.join(self.dir, "lock")
        self.state = os.path.join(self.dir, "state")
        self.clock = FakeClock()
        self.machine = FakeMachine(clock=self.clock)
        self.decisions = DecisionStore(self.state)
        self.tickets = TicketStore(self.state)
        self.history = HistoryStore(self.state)
        self.family: Optional[SpyFamily] = None

    def leaf(
        self,
        slots: int = 3,
        window: Optional[int] = None,
        settle: int = 90,
        min_idle: int = 50,
        refuse_takes: int = 0,
        cpu: Optional[List[Sample]] = None,
    ) -> TakeTimeLeaf:
        window = window or slots
        if cpu is not None:
            self.machine.cpu = tuple(cpu)
        self.family = SpyFamily(self.lock, slots=slots, window=window, refuse_takes=refuse_takes)
        return TakeTimeLeaf(
            self.family, settle, min_idle, self.machine, self.clock, self.decisions, self.tickets, self.history
        )

    def enter(self, leaf: TakeTimeLeaf, applicant: Applicant = APPLICANT) -> Ticket:
        """A run's ticket, made as the waiter makes it and held until the test ends."""
        ticket = leaf.enter(applicant)
        self.addCleanup(self.close_quietly, ticket.fd)
        return ticket

    def attempt(self, leaf: TakeTimeLeaf, ticket: Optional[Ticket] = None) -> object:
        """One attempt, by `ticket` or, with none given, by a ticket made for it."""
        got = leaf.attempt(ticket or self.enter(leaf))
        if isinstance(got, Admitted):
            self.addCleanup(self.close_quietly, got.fd)
        return got

    def wait_polling(self, seconds: int, leaf: TakeTimeLeaf, *tickets: Ticket) -> None:
        """Lets `seconds` pass with each of `tickets` polling at every poll period, as a waiter does.

        A CPU sample takes the fake clock's time, so a test that needs the end to the second sets
        the machine's `sample_seconds` to 0 first.
        """
        end = self.clock.now() + seconds
        while self.clock.now() < end:
            self.clock.advance(min(Docs.poll_seconds(), end - self.clock.now()))
            for ticket in tickets:
                self.attempt(leaf, ticket)

    def close_quietly(self, fd: int) -> None:
        try:
            os.close(fd)
        except OSError:
            pass  # the test closed it already

    def slot_of(self, got: object) -> int:
        """The slot an attempt took, which the test asserts it did take one."""
        self.assertIsInstance(got, Admitted)
        assert isinstance(got, Admitted)
        return got.slot

    def assert_waits(self, got: object, reason: str) -> None:
        self.assertIsInstance(got, Waiting)
        assert isinstance(got, Waiting)
        self.assertEqual(got.reason, reason)

    def hold(self, *slots: int) -> None:
        for slot in slots:
            hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}")

    def read(self, suffix: str) -> str:
        with open(self.lock + suffix, encoding="utf-8") as handle:
            return handle.read()

    def write(self, suffix: str, text: str) -> None:
        with open(self.lock + suffix, "w", encoding="utf-8") as handle:
            handle.write(text)

    def written(self, path: str) -> Dict[str, Any]:
        """The JSON object a record file holds, as the file says it."""
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        assert isinstance(data, dict)
        return data


class AdmissionCase(ConformanceCase):
    """Item "Admission": the checks run in the file's order, each with the file's reason."""

    def test_a_lone_run_starts_when_the_cpu_is_idle_enough_after_one_sample(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)
        self.assertEqual(self.machine.cpu_calls, 1)

    def test_a_run_at_exactly_the_minimum_idle_starts(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(cpu=[Measured(50)])), Admitted)

    def test_the_cpu_check_applies_to_a_lone_run_and_gives_the_files_reason(self) -> None:
        got = self.attempt(self.leaf(cpu=[Measured(49)]))
        self.assert_waits(got, Docs.reason(3).format(idle=49, min_idle=50))

    def test_the_cpu_check_applies_beside_another_run_too(self) -> None:
        self.hold(0)  # no .last-start, so the settle time has passed
        got = self.attempt(self.leaf(cpu=[Measured(10)]))
        self.assert_waits(got, Docs.reason(3).format(idle=10, min_idle=50))

    def test_beside_another_run_a_start_waits_for_the_settle_time_and_samples_nothing(self) -> None:
        self.hold(0)
        self.write(".last-start", f"{EPOCH - 89}\n")
        got = self.attempt(self.leaf())
        self.assert_waits(got, Docs.reason(2).format(settle=90))
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_beside_another_run_a_start_90_seconds_after_the_last_goes_ahead(self) -> None:
        self.hold(0)
        self.write(".last-start", f"{EPOCH - 90}\n")
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)

    def test_a_lone_run_skips_the_settle_time(self) -> None:
        self.write(".last-start", f"{EPOCH - 1}\n")
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)

    def test_with_every_slot_held_only_that_reason_shows_and_nothing_is_sampled(self) -> None:
        self.hold(0, 1, 2)
        self.write(".last-start", f"{EPOCH - 5}\n")  # unsettled, and the CPU busy, and neither shows
        got = self.attempt(self.leaf(cpu=[Measured(0)]))
        self.assert_waits(got, Docs.reason(1).format(slots=3))
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_a_minimum_idle_of_0_skips_the_measurement(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(min_idle=0, cpu=[Measured(0)])), Admitted)
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_a_take_that_finds_every_slot_taken_gives_the_all_held_reason(self) -> None:
        got = self.attempt(self.leaf(refuse_takes=1))
        self.assert_waits(got, Docs.reason(5).format(slots=3))

    def test_at_most_three_run_at_once(self) -> None:
        leaf = self.leaf()
        for _ in range(3):
            self.assertIsInstance(self.attempt(leaf), Admitted)
            self.clock.advance(100)
        self.assert_waits(self.attempt(leaf), Docs.reason(1).format(slots=3))


class UnmeasurableIdleFallbackCase(ConformanceCase):
    """Item "The unmeasurable-idle fallback", final: decided in pango PR #546 (68e6e8af).

    A CPU sample that times out is not this case: the script has no timeout and would still be
    waiting on `iostat`, which overruns only on a badly loaded Mac, so such a sample waits a lone
    run too, with the reason `PROTOCOL.md` adds.
    """

    def test_a_lone_run_starts_when_the_idle_percentage_cannot_be_measured(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(cpu=[Unmeasurable()])), Admitted)
        self.assertEqual(self.machine.cpu_calls, 1)

    def test_a_run_beside_another_waits_with_the_files_reason(self) -> None:
        self.hold(0)
        got = self.attempt(self.leaf(cpu=[Unmeasurable()]))
        self.assert_waits(got, Docs.reason(4))

    def test_the_reason_never_shows_on_a_lone_run_whatever_the_cpu_does(self) -> None:
        for reading in (Unmeasurable(), Measured(80)):
            with self.subTest(reading=reading):
                leaf = self.leaf(cpu=[reading])
                ticket = leaf.enter(APPLICANT)
                got = leaf.attempt(ticket)
                self.assertIsInstance(got, Admitted)
                assert isinstance(got, Admitted)
                os.close(got.fd)  # the next run is a lone one again
                os.close(ticket.fd)
                self.clock.advance(100)

    def test_a_minimum_idle_of_0_needs_no_reading_beside_another_run_either(self) -> None:
        self.hold(0)
        self.assertIsInstance(self.attempt(self.leaf(min_idle=0, cpu=[Unmeasurable()])), Admitted)
        self.assertEqual(self.machine.cpu_calls, 0)

    def test_a_lone_run_waits_with_the_client_protocols_reason_when_the_cpu_sample_timed_out(self) -> None:
        got = self.attempt(self.leaf(cpu=[TimedOut(10)]))
        self.assert_waits(got, Docs.added_reason().format(seconds=10))
        self.assertEqual(self.machine.cpu_calls, 1)

    def test_a_run_beside_another_waits_with_the_client_protocols_reason_when_the_sample_timed_out(self) -> None:
        self.hold(0)
        got = self.attempt(self.leaf(cpu=[TimedOut(10)]))
        self.assert_waits(got, Docs.added_reason().format(seconds=10))

    def test_the_client_protocol_says_that_reason_shows_whether_or_not_the_run_is_alone(self) -> None:
        prose = " ".join(section(CLIENT_TEXT, "Reasons").split())
        self.assertIn("whether or not it is alone", prose)

    def test_the_file_states_the_rule_as_decided_and_nothing_in_it_is_provisional(self) -> None:
        self.assertIn("#546", section(LOCK_TEXT, "3.2 The unmeasurable-idle fallback"))
        self.assertNotIn("provisional", LOCK_TEXT.lower())
        self.assertNotIn("provisional", CLIENT_TEXT.lower())


class WaitingCase(ConformanceCase):
    """Item "Waiting": the lines and the timing of section 5.1, and exit 75 on the timeout."""

    def waiter(self, leaf: TakeTimeLeaf, timing: Timing = Timing()) -> Tuple[Waiter, StringIO]:
        err = StringIO()
        return Waiter(leaf, self.clock, err, timing), err

    def write_owners(self) -> List[str]:
        records = [
            Docs.owner_record(41231 + slot, slot, "/tmp/work", f"2026-11-25T14:0{slot}:11", "xcodebuild test")
            for slot in range(3)
        ]
        for slot, record in enumerate(records):
            self.write(".owner" if slot == 0 else f".{slot}.owner", record + "\n")
        return records

    def ticket_line(self, place: int, estimate: str) -> str:
        """The client protocol's ticket line for the one ticket the run made."""
        (name,) = os.listdir(self.tickets.directory)
        identifier = name[: -len(protocol.TICKET_SUFFIX)]
        return Docs.ticket_line().format(id=identifier, place=place, estimate=estimate)

    def test_the_first_failed_attempt_prints_the_waiting_line_and_lists_the_holders_once(self) -> None:
        records = self.write_owners()
        self.hold(0, 1, 2)
        waiter, err = self.waiter(self.leaf(), Timing(10, 30, 300))
        waiter.wait(APPLICANT)
        first, _, gave_up = Docs.waiting_lines()
        reason = Docs.reason(1).format(slots=3)
        unknown, _, _, _ = Docs.estimates()  # a slot the script holds frees at a time the broker cannot know
        self.assertEqual(
            err.getvalue().splitlines(),
            [
                first.format(reason=reason),
                *["  " + r for r in records],
                self.ticket_line(1, unknown),
                gave_up.format(waited=30, reason=reason),
            ],
        )

    def test_it_repeats_every_300_seconds_and_gives_up_at_3600_counting_each_attempts_own_time(self) -> None:
        # Alone and busy: each attempt takes a second of sample, then the waiter sleeps the 10 s poll,
        # so `waited` reads 1, 12, 23 and so on, 11k - 10 after attempt k. The first repeat mark is
        # 300, and each repeat moves the mark to the reading plus 300: readings 309, 617, 925 and so
        # on. The timeout is the first reading at or past 3600, which is 3609.
        waiter, err = self.waiter(self.leaf(cpu=[Measured(10)]))
        outcome = waiter.wait(APPLICANT)
        first, repeat, gave_up = Docs.waiting_lines()
        reason = Docs.reason(3).format(idle=10, min_idle=50)
        _, free, _, _ = Docs.estimates()  # a slot is free, and the CPU is what the run waits for
        marks = [309, 617, 925, 1233, 1541, 1849, 2157, 2465, 2773, 3081, 3389]
        self.assertEqual(
            err.getvalue().splitlines(),
            [
                first.format(reason=reason),
                self.ticket_line(1, free),
                *[repeat.format(waited=waited, reason=reason) for waited in marks],
                gave_up.format(waited=3609, reason=reason),
            ],
        )
        self.assertEqual(outcome, GaveUp(3609, reason))

    def test_with_a_status_of_0_there_are_no_repeats(self) -> None:
        # The readings are 11k - 10 as above, and the first at or past 1000 is 1002.
        waiter, err = self.waiter(self.leaf(cpu=[Measured(10)]), Timing(10, 1000, 0))
        waiter.wait(APPLICANT)
        first, _, gave_up = Docs.waiting_lines()
        reason = Docs.reason(3).format(idle=10, min_idle=50)
        _, free, _, _ = Docs.estimates()
        self.assertEqual(
            err.getvalue().splitlines(),
            [first.format(reason=reason), self.ticket_line(1, free), gave_up.format(waited=1002, reason=reason)],
        )

    def test_a_run_admitted_at_its_first_attempt_prints_nothing(self) -> None:
        waiter, err = self.waiter(self.leaf())
        outcome = waiter.wait(APPLICANT)
        self.assertIsInstance(outcome, Admitted)
        assert isinstance(outcome, Admitted)
        self.addCleanup(self.close_quietly, outcome.fd)
        self.addCleanup(self.close_quietly, outcome.ticket.fd)
        self.assertEqual(err.getvalue(), "")

    def test_a_run_behind_another_says_its_place_and_the_estimate_in_the_files_forms(self) -> None:
        self.hold(0, 1, 2)
        leaf = self.leaf()
        self.enter(leaf)  # a run that came first and waits
        self.clock.advance(1)  # two tickets of one second are told apart by their identifiers, at random
        waiter, err = self.waiter(leaf, Timing(10, 5, 0))
        waiter.wait(APPLICANT)
        unknown, _, _, _ = Docs.estimates()
        lines = err.getvalue().splitlines()
        (ticket,) = [line for line in lines if line.startswith(Docs.ticket_line().split("{")[0])]
        identifier = re.search(r"ticket ([0-9a-f]+):", ticket)
        assert identifier is not None
        self.assertEqual(ticket, Docs.ticket_line().format(id=identifier.group(1), place=2, estimate=unknown))
        self.assertEqual(len(identifier.group(1)), Docs.identifier_digits())

    def test_a_run_waiting_for_a_late_holder_says_the_files_late_form_and_not_that_a_slot_is_free(self) -> None:
        leaf = self.leaf()
        for _ in range(3):  # every slot is held by a run of the broker's
            self.attempt(leaf)
            self.clock.advance(100)
        for _ in range(Docs.runs_needed()):  # runs of 50 s, which each of the holders has outlasted
            self.history.add_run(protocol.KIND_TEST, 50)
        waiter, err = self.waiter(leaf, Timing(10, 5, 0))
        waiter.wait(APPLICANT)
        _, free, late, _ = Docs.estimates()
        (ticket,) = [line for line in err.getvalue().splitlines() if line.startswith(Docs.ticket_line().split("{")[0])]
        identifier = re.search(r"ticket ([0-9a-f]+):", ticket)
        assert identifier is not None
        self.assertNotEqual(late, free)
        self.assertEqual(ticket, Docs.ticket_line().format(id=identifier.group(1), place=1, estimate=late))

    def test_a_run_whose_length_cannot_be_recorded_says_so_in_the_files_line_and_keeps_its_status(self) -> None:
        waiter, err = self.waiter(self.leaf())
        outcome = waiter.wait(APPLICANT)
        assert isinstance(outcome, Admitted)
        self.addCleanup(self.close_quietly, outcome.fd)
        self.addCleanup(self.close_quietly, outcome.ticket.fd)
        failure = StateError("cannot write history.json: no space left on device")
        with mock.patch.object(self.history, "add_run", side_effect=failure):
            waiter.finish(outcome)
        self.assertEqual(err.getvalue(), Docs.not_recorded_line().format(reason=failure) + "\n")

    def test_a_wait_that_reaches_the_timeout_exits_with_the_files_code_and_the_command_does_not_run(self) -> None:
        self.hold(0, 1, 2)
        waiter, _ = self.waiter(self.leaf(), Timing(10, 20, 0))
        mark = os.path.join(self.dir, "mark")
        script = os.path.join(self.dir, "program.py")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(programs.LEAVE_A_MARK)
        applicant = dataclasses.replace(APPLICANT, pid=1, cwd=self.dir, command=(sys.executable, script, "ran", mark))
        status = metered_run(waiter, applicant, RunLimits(0, 1))
        self.assertEqual(status, Docs.exit_code("the wait reached"))
        self.assertFalse(os.path.exists(mark))


class RunningCase(ClientCase):
    """Item "Running": the real wrapper on a scratch family, through the stand-in client."""

    def run_client(self, *command: str) -> Tuple[int, str, str]:
        return self.finish(self.start(*command))

    def running_command(self) -> "Tuple[subprocess.Popen[str], int]":
        child = self.start(*self.python(programs.WAIT_FOR_RELEASE, self.path("command-pid"), self.path("release")))
        return child, self.read_pid("command-pid")

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_the_exit_status_is_the_commands_own(self) -> None:
        code, out, err = self.run_client(*self.python(programs.EXIT_WITH, "3"))
        self.assertEqual((code, out, err), (3, "", ""))

    def test_a_command_not_found_and_one_that_cannot_be_executed_exit_with_the_files_codes(self) -> None:
        code, _, err = self.run_client(self.path("missing"))
        self.assertEqual(code, Docs.exit_code("ENOENT"))
        self.assertIn("sim-lock: ", err)
        plain = self.path("not-executable")
        with open(plain, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\nexit 0\n")
        os.chmod(plain, 0o644)
        code, _, _ = self.run_client(plain)
        self.assertEqual(code, Docs.exit_code("any other operating-system error"))

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_a_command_killed_by_a_signal_exits_with_the_files_base_plus_the_signal(self) -> None:
        code, _, _ = self.run_client("/bin/sh", "-c", "kill -TERM $$")
        self.assertEqual(code, Docs.signal_base() + int(signal.SIGTERM))

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_the_command_leads_its_own_group_and_session_and_keeps_the_clients_stdin(self) -> None:
        source = (
            "import os, sys\n"
            "print(os.getpid() == os.getpgrp() == os.getsid(0), sys.stdin.read().strip())\n"
        )
        child = self.start(*self.python(source), pipe_stdin=True)
        code, out, _ = self.finish(child, stdin="from the caller\n")
        self.assertEqual((code, out), (0, "True from the caller\n"))

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_a_daemon_the_command_leaves_running_holds_no_slot(self) -> None:
        child = self.start(*self.python(programs.LEAVE_A_DAEMON, self.path("daemon-pid")))
        daemon = self.read_pid("daemon-pid")
        self.assertEqual(self.finish(child)[0], 0)
        self.assertTrue(pid_is_alive(daemon))
        self.assertFalse(self.slot_is_held(0))

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_killing_the_client_leaves_the_slot_held_until_the_command_ends(self) -> None:
        child, command = self.running_command()
        (wrapper,) = children_of(child.pid)
        self.kill_at_the_end(wrapper)
        os.kill(child.pid, signal.SIGKILL)
        child.wait()
        self.assertTrue(pid_is_alive(command))
        self.assertTrue(self.slot_is_held(0), "the slot was freed with the client")
        self.release()
        self.assertTrue(wait_until(lambda: not pid_is_alive(command)))
        self.assertTrue(wait_until(lambda: not self.slot_is_held(0)), "the slot outlived its command")

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_term_hup_and_int_reach_the_command(self) -> None:
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            with self.subTest(signal=sig.name):
                pid_name, mark_name = f"pid-{sig.name}", f"mark-{sig.name}"
                child = self.start(*self.python(programs.RECORD_A_SIGNAL, self.path(pid_name), self.path(mark_name)))
                self.read_pid(pid_name)
                os.kill(child.pid, sig)
                self.assertEqual(self.finish(child)[0], 3)
                with open(self.path(mark_name), encoding="utf-8") as handle:
                    self.assertEqual(int(handle.read()), int(sig))

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_a_command_past_the_run_limit_gets_term_then_kill_and_the_run_exits_with_the_files_code(self) -> None:
        child = self.start(
            *self.python(
                programs.TRAP_TERM_WITH_A_STUBBORN_GRANDCHILD,
                self.path("leader"),
                self.path("term-mark"),
                self.path("grandchild"),
            ),
            run_limit=2,
            grace=5,
        )
        leader, grandchild = self.read_pid("leader"), self.read_pid("grandchild")
        code, _, err = self.finish(child)
        self.assertEqual(code, Docs.exit_code("ran over RUN_LIMIT_SECONDS"))
        with open(self.path("term-mark"), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "term")
        self.assertTrue(wait_until(lambda: not pid_is_alive(leader)))
        self.assertTrue(wait_until(lambda: not pid_is_alive(grandchild)), "a process of the group is left")
        self.assertTrue(err.startswith("sim-lock: "), err)


class DefaultsCase(ConformanceCase):
    """Item "The defaults": the file's, in what the broker actually uses."""

    def test_the_configuration_of_a_root_with_none_uses_them(self) -> None:
        config = Config.defaults(self.dir, 12)
        self.assertEqual(config.max_runs, Docs.default("MAX_RUNS"))
        self.assertEqual(config.min_idle_percent, Docs.default("MIN_IDLE_PERCENT"))
        self.assertEqual(config.settle_seconds, Docs.default("SETTLE_SECONDS"))

    def test_the_loader_gives_the_same_to_a_root_with_no_file(self) -> None:
        loaded = load_config(self.dir, 12)
        self.assertFalse(loaded.configured)
        self.assertEqual(loaded.config, Config.defaults(self.dir, 12))

    def test_the_waiter_and_the_runner_use_the_files_poll_timeout_status_run_limit_and_grace(self) -> None:
        timing, limits = Timing(), RunLimits()
        self.assertEqual(timing.poll_seconds, Docs.default("POLL_SECONDS"))
        self.assertEqual(timing.timeout_seconds, Docs.default("TIMEOUT_SECONDS"))
        self.assertEqual(timing.status_seconds, Docs.default("STATUS_SECONDS"))
        self.assertEqual(limits.run_limit_seconds, Docs.default("RUN_LIMIT_SECONDS"))
        self.assertEqual(limits.kill_grace_seconds, Docs.default("KILL_GRACE_SECONDS"))


class FileFamilyAndRecordsCase(ConformanceCase):
    """Item "The file family and its records"."""

    def test_slot_0_is_the_lock_file_and_slot_k_has_dot_k_appended_and_nothing_is_written_to_them(self) -> None:
        leaf = self.leaf()
        for _ in range(2):
            self.attempt(leaf)
            self.clock.advance(100)
        assert self.family is not None
        with self.family.gate():
            self.assertEqual(self.family.probe_all(), (True, True, False))
        for suffix in ("", ".1", ".gate"):
            self.assertEqual(os.path.getsize(self.lock + suffix), 0, suffix)

    def test_the_lowest_free_slot_is_taken_first(self) -> None:
        self.hold(1)
        self.assertEqual(self.slot_of(self.attempt(self.leaf())), 0)
        self.clock.advance(100)
        self.assertEqual(self.slot_of(self.attempt(self.leaf())), 2)

    def test_every_admission_writes_the_last_start_as_epoch_seconds_a_lone_runs_included(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)
        self.assertEqual(self.read(".last-start"), f"{EPOCH + 1}\n")  # after the second's sample

    def test_the_owner_record_is_in_the_slots_owner_file_in_the_files_form(self) -> None:
        leaf = self.leaf()
        self.attempt(leaf)
        self.clock.advance(100)
        self.attempt(leaf)
        started = local_stamp(EPOCH + 1)
        self.assertEqual(self.read(".owner"), Docs.owner_record(4242, 0, "/tmp/work", started, "xcodebuild test") + "\n")
        self.assertEqual(
            self.read(".1.owner"),
            Docs.owner_record(4242, 1, "/tmp/work", local_stamp(EPOCH + 102), "xcodebuild test") + "\n",
        )

    def test_a_missing_or_non_numeric_last_start_counts_as_settled(self) -> None:
        self.hold(0)  # a run beside which the settle time would apply
        self.assertFalse(os.path.exists(self.lock + ".last-start"))
        self.assertEqual(self.slot_of(self.attempt(self.leaf())), 1)  # no file at all
        self.write(".last-start", "recently\n")
        self.assertEqual(self.slot_of(self.attempt(self.leaf())), 2)

    def test_a_record_is_listed_only_while_its_slots_flock_is_held(self) -> None:
        record = Docs.owner_record(41231, 0, "/tmp/work", "2026-11-25T14:03:11", "xcodebuild test")
        family = Family(self.lock, slots=3, window=3)
        self.write("", "")
        self.write(".owner", record + "\n")
        self.assertEqual(family.list_holders(), [])
        self.hold(0)
        self.assertEqual(family.list_holders(), ["  " + record])


class SharedLockProtocolCase(ConformanceCase):
    """Item "The shared-lock protocol": the gate around the decision, the records and the listing."""

    def test_the_decision_the_take_and_both_records_happen_under_the_gate(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf()), Admitted)
        assert self.family is not None
        self.assertEqual(
            sorted(set(self.family.calls)),
            sorted((name, True) for name in SpyFamily.UNDER_THE_GATE),
        )

    def test_the_cpu_sample_is_taken_inside_the_gate_so_one_waiter_samples_at_a_time(self) -> None:
        seen: List[bool] = []
        leaf = self.leaf()
        assert self.family is not None
        family = self.family
        self.machine.inside_sample = lambda: seen.append(gate_is_held(family))
        self.attempt(leaf)
        self.assertEqual(seen, [True])

    def test_the_listing_of_holders_waits_for_the_gate(self) -> None:
        family = Family(self.lock, slots=3, window=3)
        done = threading.Event()
        started = threading.Event()

        def list_them() -> None:
            started.set()
            family.list_holders()
            done.set()

        with family.gate():
            thread = threading.Thread(target=list_them, daemon=True)
            thread.start()
            self.assertTrue(started.wait(5))
            self.assertFalse(done.wait(0.3), "the listing did not wait for the gate")
        self.assertTrue(done.wait(5))
        thread.join(5)

    def test_a_holder_that_dies_leaves_no_stale_state(self) -> None:
        record = Docs.owner_record(41231, 0, "/tmp/work", "2026-11-25T14:03:11", "xcodebuild test")
        self.write("", "")
        self.write(".owner", record + "\n")
        holder = hold_in_another_process(self, self.lock)
        family = Family(self.lock, slots=3, window=3)
        self.assertEqual(family.list_holders(), ["  " + record])
        holder.kill()
        holder.wait()
        self.assertEqual(family.list_holders(), [])
        self.assertEqual(self.slot_of(self.attempt(self.leaf())), 0)


class SharedSlotRuleCase(ConformanceCase):
    """Item "The shared-slot rule": the broker's count c is at most the script's N, its window N.

    The default lock's family keeps one N, which the script holds and the broker holds too, and a
    family of the broker in it must be shared, since the script's callers use its files. The default
    lock stands in as a file of the scratch directory, named as the file names it.
    """

    def shared(self, **settings: object) -> Config:
        return Config.from_mapping({"shared": True, "max_runs": 3, **settings}, self.dir, 12)

    def stand_in_for_the_default_lock(self) -> str:
        default = os.path.join(self.dir, os.path.basename(Docs.default_lock()))
        patch = mock.patch.object(protocol, "DEFAULT_LOCK_FILE", default)
        patch.start()
        self.addCleanup(patch.stop)
        return default

    def test_the_default_locks_family_takes_the_files_one_count_and_no_other(self) -> None:
        default = self.stand_in_for_the_default_lock()
        count = Docs.default_lock_count()
        for path in Docs.family_files(default):
            for other in (count - 1, count + 1, count + 2):
                with self.subTest(path=path, max_runs=other), self.assertRaises(ConfigError):
                    self.shared(family=path, max_runs=other, slots=1)
            self.assertEqual(self.shared(family=path, max_runs=count).max_runs, count)

    def test_the_default_locks_family_is_matched_under_another_spelling_of_its_directory(self) -> None:
        default = self.stand_in_for_the_default_lock()
        count = Docs.default_lock_count()
        name = os.path.basename(default)
        os.symlink(self.dir, os.path.join(self.dir, "linked"))
        for spelling in (f"{self.dir}//{name}", f"{self.dir}/./{name}.1", os.path.join(self.dir, "linked", name)):
            with self.subTest(spelling=spelling), self.assertRaises(ConfigError):
                self.shared(family=spelling, max_runs=count + 1, slots=1)

    def test_the_default_locks_family_is_matched_in_other_letters_whether_the_lock_is_there_or_not(self) -> None:
        default = self.stand_in_for_the_default_lock()
        count = Docs.default_lock_count()
        for there in (False, True):
            be_there(default, there)
            for spelling in in_other_letters(default):
                with self.subTest(lock_is_there=there, spelling=spelling):
                    with self.assertRaises(ConfigError):
                        self.shared(family=spelling, max_runs=count + 1, slots=1)
                    with self.assertRaises(ConfigError):
                        Config.from_mapping({"family": spelling}, self.dir, 12)

    @ON_THE_DATA_VOLUME
    def test_the_default_locks_family_is_matched_through_the_data_volume_whether_the_lock_is_there_or_not(self) -> None:
        default = self.stand_in_for_the_default_lock()
        count = Docs.default_lock_count()
        for there in (False, True):
            be_there(default, there)
            for path in Docs.family_files(default):
                spelling = through_the_data_volume(path)
                with self.subTest(lock_is_there=there, spelling=spelling):
                    with self.assertRaises(ConfigError):
                        self.shared(family=spelling, max_runs=count + 1, slots=1)
                    with self.assertRaises(ConfigError):
                        Config.from_mapping({"family": spelling}, self.dir, 12)

    def test_the_same_file_under_another_name_is_in_the_default_locks_family_while_the_lock_is_there(self) -> None:
        default = self.stand_in_for_the_default_lock()
        be_there(default, True)
        hard = os.path.join(self.dir, "hard.flock")
        os.link(default, hard)
        with self.assertRaises(ConfigError):
            self.shared(family=hard, max_runs=Docs.default_lock_count() + 1, slots=1)
        with self.assertRaises(ConfigError):
            Config.from_mapping({"family": hard}, self.dir, 12)

    def test_a_family_inside_a_file_of_the_default_locks_family_or_a_longer_name_is_in_its_family(self) -> None:
        default = self.stand_in_for_the_default_lock()
        count = Docs.default_lock_count()
        for start in (*Docs.family_files(default), default + ".d", default + "-mine"):
            for family in inside(start):
                for state in STATES:
                    set_state(start, family, state)
                    with self.subTest(family=family, state=state):
                        with self.assertRaises(ConfigError):
                            self.shared(family=family, max_runs=count + 1, slots=1)
                        with self.assertRaises(ConfigError):
                            Config.from_mapping({"family": family}, self.dir, 12)
                        self.assertEqual(self.shared(family=family, max_runs=count).max_runs, count)

    def test_a_family_in_the_default_locks_family_must_be_shared(self) -> None:
        default = self.stand_in_for_the_default_lock()
        name = os.path.basename(default)
        os.symlink(self.dir, os.path.join(self.dir, "linked"))
        self.assertTrue(Docs.default_locks_family_must_be_shared(), "section 4 does not say so")
        starts = (*Docs.family_files(default), default + ".d", default + "-mine")
        spellings = (
            *starts,
            *(family for start in starts for family in inside(start)),
            f"{self.dir}//{name}",
            os.path.join(self.dir, "linked", name),
        )
        for spelling in spellings:
            for data in ({}, {"shared": False}):
                with self.subTest(spelling=spelling, data=data), self.assertRaises(ConfigError):
                    Config.from_mapping({"family": spelling, **data}, self.dir, 12)
            self.assertTrue(self.shared(family=spelling).shared)

    def test_a_family_inside_a_directory_with_the_default_locks_name_elsewhere_is_another_family_and_need_not_be_shared(
        self,
    ) -> None:
        default = self.stand_in_for_the_default_lock()
        for path in inside(os.path.join(self.dir, "elsewhere", os.path.basename(default))):
            for directory_is_there in (False, True):
                if directory_is_there:
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                with self.subTest(path=path, directory_is_there=directory_is_there):
                    self.assertFalse(Config.from_mapping({"family": path}, self.dir, 12).shared)
                    self.assertEqual(self.shared(family=path, max_runs=5, slots=1).max_runs, 5)

    def test_a_lock_file_elsewhere_takes_any_count(self) -> None:
        self.stand_in_for_the_default_lock()
        scratch = os.path.join(self.dir, "scratch.flock")
        for other in (1, 2, Docs.default_lock_count() + 1, 5):
            with self.subTest(max_runs=other):
                self.assertEqual(self.shared(family=scratch, max_runs=other, slots=1).max_runs, other)

    def test_a_lock_file_elsewhere_need_not_be_shared(self) -> None:
        self.stand_in_for_the_default_lock()
        own = Config.from_mapping({"family": os.path.join(self.dir, "scratch.flock")}, self.dir, 12)
        self.assertFalse(own.shared)

    def test_on_a_shared_family_a_slot_count_above_max_runs_is_refused(self) -> None:
        with self.assertRaises(ConfigError):
            self.shared(slots=4)
        self.assertEqual(self.shared(slots=3).slots, 3)
        self.assertEqual(self.shared(slots=2).slots, 2)

    def test_the_window_is_n_on_a_shared_family_and_c_on_the_brokers_own(self) -> None:
        self.assertEqual((self.shared(slots=2).slots, self.shared(slots=2).window), (2, 3))
        own = Config.from_mapping({"slots": 2}, self.dir, 12)
        self.assertEqual((own.slots, own.window), (2, 2))

    def test_a_script_run_on_a_slot_beyond_the_brokers_count_is_a_run_beside_it(self) -> None:
        self.hold(2)  # a script run, on slot 2 of N = 3, when the broker's c is 2
        self.write(".last-start", f"{EPOCH - 10}\n")
        got = self.attempt(self.leaf(slots=2, window=3))
        self.assert_waits(got, Docs.reason(2).format(settle=90))

    def test_the_holder_listing_looks_at_n_slots(self) -> None:
        record = Docs.owner_record(41231, 2, "/tmp/work", "2026-11-25T14:03:11", "xcodebuild test")
        self.write(".2", "")
        self.write(".2.owner", record + "\n")
        self.hold(2)
        self.assertEqual(Family(self.lock, slots=2, window=3).list_holders(), ["  " + record])

    def test_the_all_held_reason_and_the_take_use_the_brokers_count(self) -> None:
        self.hold(0, 1)  # slot 2 is free, and the broker's c is 2
        got = self.attempt(self.leaf(slots=2, window=3))
        self.assert_waits(got, Docs.reason(1).format(slots=2))
        self.assertEqual(self.machine.cpu_calls, 0, "check 1 failed, so nothing was sampled")

    def test_a_waiting_broker_run_holds_neither_a_slot_nor_the_gate(self) -> None:
        self.assertIsInstance(self.attempt(self.leaf(cpu=[Measured(10)])), Waiting)
        assert self.family is not None
        self.assertFalse(gate_is_held(self.family))
        with self.family.gate():
            self.assertEqual(self.family.probe_all(), (False, False, False))


class OrderAmongWaitersCase(ConformanceCase):
    """Item "Order among waiters": each constraint section 5.6 puts on the broker's order, and the
    order, the aging and the estimates that `PROTOCOL.md` describes, with their numbers read out of it."""

    def applicant(self, **changes: Any) -> Applicant:
        return dataclasses.replace(APPLICANT, **changes)

    def two_waiters(self, leaf: TakeTimeLeaf) -> Tuple[Ticket, Ticket]:
        """Two tickets of one project and session, the second a second after the first."""
        first = self.enter(leaf)
        self.clock.advance(1)
        return first, self.enter(leaf)

    def noting_the_gate(self, owner: object, name: str, seen: List[Tuple[str, bool]]) -> ContextManager[Any]:
        """A patch of `owner.name` that notes, at each call, whether the gate is held, and calls on."""
        real = getattr(owner, name)
        family = self.family
        assert family is not None

        def noted(*args: Any, **kwargs: Any) -> Any:
            seen.append((f"{type(owner).__name__}.{name}", gate_is_held(family)))
            return real(*args, **kwargs)

        return mock.patch.object(owner, name, noted)

    def test_the_order_is_applied_under_the_gate_in_the_same_hold_as_the_admission_checks(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        assert self.family is not None
        for ticket in self.two_waiters(leaf):
            with self.subTest(ticket=ticket.record.id), contextlib.ExitStack() as patches:
                seen: List[Tuple[str, bool]] = []
                for owner, name in ((self.tickets, "scan"), (self.history, "read"), (self.decisions, "read")):
                    patches.enter_context(self.noting_the_gate(owner, name, seen))
                gate = patches.enter_context(mock.patch.object(self.family, "gate", wraps=self.family.gate))
                leaf.attempt(ticket)
            self.assertEqual(gate.call_count, 1, "the attempt took the gate more than once")
            self.assertEqual(
                sorted(seen),
                [("DecisionStore.read", True), ("HistoryStore.read", True), ("TicketStore.scan", True)],
            )

    def test_a_waiter_that_is_not_first_writes_its_tickets_poll_time_reads_the_records_and_leaves_taking_no_sample(
        self,
    ) -> None:
        leaf = self.leaf(cpu=[Measured(80)])  # the first ticket would be admitted
        first, second = self.two_waiters(leaf)
        self.clock.advance(7)
        self.assert_waits(self.attempt(leaf, second), Docs.ahead().format(ahead=1))
        self.assertEqual(self.machine.cpu_calls, 0)
        assert self.family is not None
        self.assertEqual(self.family.names(), ["probe_all"], "the waiter took a slot or wrote a family record")
        self.assertFalse(gate_is_held(self.family))
        self.assertEqual(self.written(second.path)[protocol.TICKET_POLLED], second.record.arrived + 7)
        self.assertEqual(self.written(first.path)[protocol.TICKET_POLLED], first.record.arrived, "the first one's")
        self.assertIsNone(self.decisions.read(), "the waiter wrote the last decision")

    def test_only_the_first_ticket_writes_the_last_decision_and_the_others_quote_it(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        first, second = self.two_waiters(leaf)
        busy = Docs.reason(3).format(idle=10, min_idle=50)
        self.assert_waits(self.attempt(leaf, first), busy)
        written = self.decisions.read()
        assert written is not None
        self.assertEqual((written.decision, written.reason), (protocol.DECISION_WAIT, busy))
        self.clock.advance(5)
        self.assert_waits(
            self.attempt(leaf, second), Docs.ahead_and_the_first_waits().format(ahead=1, reason=busy)
        )
        self.assertEqual(self.decisions.read(), written)
        self.assertEqual(self.machine.cpu_calls, 1, "a waiter behind the first took a sample")

    def test_checks_1_and_2_come_before_the_order_and_the_cpu_check_is_the_first_tickets_alone(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        first, second = self.two_waiters(leaf)
        with self.subTest(check=3):
            busy = Docs.reason(3).format(idle=10, min_idle=50)
            self.assert_waits(self.attempt(leaf, first), busy)
            self.assert_waits(
                self.attempt(leaf, second), Docs.ahead_and_the_first_waits().format(ahead=1, reason=busy)
            )
        self.hold(0)
        self.write(".last-start", f"{self.clock.now() - 5}\n")
        with self.subTest(check=2):
            for ticket in (first, second):
                self.assert_waits(self.attempt(leaf, ticket), Docs.reason(2).format(settle=90))
        self.hold(1, 2)
        with self.subTest(check=1):
            for ticket in (first, second):
                self.assert_waits(self.attempt(leaf, ticket), Docs.reason(1).format(slots=3))

    def test_a_take_that_finds_no_slot_leaves_the_ticket_first_and_its_next_attempt_takes_it(self) -> None:
        leaf = self.leaf(refuse_takes=1)
        first, second = self.two_waiters(leaf)
        failed = Docs.reason(5).format(slots=3)
        self.assert_waits(self.attempt(leaf, first), failed)
        self.assert_waits(
            self.attempt(leaf, second), Docs.ahead_and_the_first_waits().format(ahead=1, reason=failed)
        )
        self.assertEqual(self.slot_of(self.attempt(leaf, first)), 0)

    def test_waiting_broker_runs_hold_neither_a_slot_nor_the_gate_so_a_script_waiter_takes_any_free_slot(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        for ticket in self.two_waiters(leaf):
            self.assertIsInstance(self.attempt(leaf, ticket), Waiting)
        assert self.family is not None
        self.assertFalse(gate_is_held(self.family))
        script = Family(self.lock, slots=3, window=3)
        taken: List[int] = []
        for _ in range(3):
            with script.gate():
                got = script.take_lowest_free()
            assert got is not None, "a slot a waiting broker run holds"
            self.addCleanup(self.close_quietly, got[1])
            taken.append(got[0])
        self.assertEqual(taken, [0, 1, 2])

    def test_an_interactive_ticket_goes_before_a_batch_ticket_that_came_first(self) -> None:
        leaf = self.leaf(cpu=[Measured(80)])
        batch = self.enter(leaf)
        self.clock.advance(1)
        interactive = self.enter(leaf, self.applicant(klass=protocol.CLASS_INTERACTIVE, kind="drive"))
        self.assert_waits(self.attempt(leaf, batch), Docs.ahead().format(ahead=1))
        self.assertIsInstance(self.attempt(leaf, interactive), Admitted)

    def test_a_project_granted_a_slot_less_recently_goes_before_one_granted_more_recently(self) -> None:
        leaf = self.leaf(cpu=[Measured(80)])
        owner = self.applicant(project="/p/owner", session="owner")
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, owner)), Admitted)  # the owner's turn
        self.clock.advance(100)
        again = self.enter(leaf, owner)  # the owner's next ticket, which came first
        self.clock.advance(1)
        other = self.enter(leaf, self.applicant(project="/p/other", session="other"))
        self.assert_waits(self.attempt(leaf, again), Docs.ahead().format(ahead=1))
        self.assertIsInstance(self.attempt(leaf, other), Admitted)

    def test_a_batch_ticket_that_has_waited_the_files_seconds_behind_a_later_interactive_grant_goes_first(self) -> None:
        aging = Docs.aging_seconds()
        leaf = self.leaf(cpu=[Measured(80)])
        batch = self.enter(leaf, self.applicant(project="/p/batch", session="batch"))
        self.clock.advance(1)
        interactive = self.applicant(klass=protocol.CLASS_INTERACTIVE, kind="drive", project="/p/i", session="i")
        self.assertIsInstance(self.attempt(leaf, self.enter(leaf, interactive)), Admitted)  # arrived after the batch one
        queued = self.enter(leaf, interactive)
        self.machine.cpu = (Measured(10),)  # from here on nobody is admitted, and the order shows
        self.machine.sample_seconds = 0  # so that the clock reads the second the test sets
        busy = Docs.reason(3).format(idle=10, min_idle=50)
        behind_the_queued = Docs.ahead_and_the_first_waits().format(ahead=1, reason=busy)
        self.wait_polling(batch.record.arrived + aging - 1 - self.clock.now(), leaf, queued)  # the first, which waits
        self.assert_waits(self.attempt(leaf, batch), behind_the_queued)  # a second short of aging
        self.clock.advance(1)
        self.assert_waits(self.attempt(leaf, batch), busy)  # the first, which samples
        self.assert_waits(self.attempt(leaf, queued), behind_the_queued)

    def test_a_ticket_whose_latest_poll_is_more_than_the_files_periods_old_is_passed_over_until_it_polls(self) -> None:
        polls, seconds = Docs.passed_over_polls(), Docs.passed_over_seconds()
        self.assertEqual(polls * Docs.poll_seconds(), seconds)
        busy = Docs.reason(3).format(idle=10, min_idle=50)
        leaf = self.leaf(cpu=[Measured(10)])
        first, second = self.two_waiters(leaf)  # the first one's client polls no more
        self.clock.advance(seconds - 1)  # its latest poll is `seconds` old, which is not more than that
        self.assert_waits(self.attempt(leaf, second), Docs.ahead().format(ahead=1))
        self.clock.advance(1)
        self.assert_waits(self.attempt(leaf, second), busy)  # more than that: the second is first, and samples
        self.assertTrue(os.path.exists(first.path), "the passed-over ticket lost its record")
        self.assertEqual([seen.alive for seen in self.tickets.scan() if seen.id == first.record.id], [True])
        self.assert_waits(self.attempt(leaf, first), busy)  # its own poll puts it first again
        self.assert_waits(
            self.attempt(leaf, second), Docs.ahead_and_the_first_waits().format(ahead=1, reason=busy)
        )

    def test_a_ticket_whose_latest_poll_is_after_the_reading_is_not_before_it_and_is_not_passed_over(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        first, second = self.two_waiters(leaf)
        self.clock.advance(-(Docs.passed_over_seconds() + 100))  # the clock jumps back: the first's poll is ahead
        self.assert_waits(self.attempt(leaf, second), Docs.ahead().format(ahead=1))
        self.assertEqual([seen.alive for seen in self.tickets.scan() if seen.id == first.record.id], [True])

    def test_a_passed_over_ticket_goes_ahead_of_no_ticket_and_no_estimate_counts_it(self) -> None:
        length = 1000
        leaf = self.leaf()
        granted: List[int] = []
        for _ in range(3):  # every slot is held by a run of the broker's
            got = self.attempt(leaf)
            assert isinstance(got, Admitted) and got.ticket.record.granted is not None
            granted.append(got.ticket.record.granted)
            self.clock.advance(100)
        for _ in range(Docs.runs_needed()):
            self.history.add_run(protocol.KIND_TEST, length)
        self.enter(leaf)  # a ticket ahead of the next one, whose client polls no more
        self.clock.advance(1)
        waiting = self.enter(leaf)
        now = self.clock.now()
        got = self.attempt(leaf, waiting)
        assert isinstance(got, Waiting)
        self.assertEqual(got.estimate, length - (now - granted[1]), "behind the first, it takes the next slot")
        self.wait_polling(Docs.passed_over_seconds() + 1, leaf, waiting)
        now = self.clock.now()
        got = self.attempt(leaf, waiting)
        assert isinstance(got, Waiting)
        self.assertEqual(got.estimate, length - (now - granted[0]), "the passed-over ticket takes no slot")
        self.assertEqual(got.place, 1)

    def test_a_ticket_has_an_estimate_once_the_history_holds_the_files_number_of_runs_of_its_kind(self) -> None:
        needed = Docs.runs_needed()
        length = 1000
        leaf = self.leaf()
        granted: List[int] = []
        for _ in range(3):  # every slot is held by a run of the broker's
            got = self.attempt(leaf)
            assert isinstance(got, Admitted) and got.ticket.record.granted is not None
            granted.append(got.ticket.record.granted)
            self.clock.advance(100)
        waiting = self.enter(leaf)
        for _ in range(needed - 1):
            leaf.finish(waiting, length)
        got = leaf.attempt(waiting)
        assert isinstance(got, Waiting)
        self.assertIsNone(got.estimate, f"an estimate from {needed - 1} runs")
        leaf.finish(waiting, length)
        now = self.clock.now()
        got = leaf.attempt(waiting)
        assert isinstance(got, Waiting)
        self.assertEqual(got.estimate, min(max(0, length - (now - at)) for at in granted))


class RecordsCase(ConformanceCase):
    """Item "Records": the ticket and the history the code writes have the fields `PROTOCOL.md` lists."""

    def test_a_ticket_record_has_the_files_fields_and_is_named_by_its_identifier(self) -> None:
        ticket = self.enter(self.leaf())
        data = self.written(ticket.path)
        self.assertEqual(list(data), Docs.fields("A ticket"))
        self.assertEqual(os.path.basename(ticket.path), data[protocol.TICKET_ID] + ".json")
        self.assertRegex(data[protocol.TICKET_ID], "^[0-9a-f]{%d}$" % Docs.identifier_digits())
        self.assertIn(data[protocol.TICKET_CLASS], Docs.values("A ticket", protocol.TICKET_CLASS))
        for field in (protocol.TICKET_DEVICE, protocol.TICKET_SLOT, protocol.TICKET_GRANTED):
            self.assertIsNone(data[field], field)  # the fields the file says are null
        self.assertEqual(data[protocol.TICKET_POLLED], data[protocol.TICKET_ARRIVED])  # the first poll is not yet

    def test_a_poll_is_written_into_the_same_file_whole(self) -> None:
        leaf = self.leaf(cpu=[Measured(10)])
        ticket = self.enter(leaf)
        before = os.stat(ticket.path).st_ino
        self.clock.advance(7)
        self.assertIsInstance(self.attempt(leaf, ticket), Waiting)
        data = self.written(ticket.path)
        self.assertEqual(os.stat(ticket.path).st_ino, before)
        self.assertEqual(list(data), Docs.fields("A ticket"))
        self.assertEqual(data[protocol.TICKET_POLLED], data[protocol.TICKET_ARRIVED] + 7)
        self.assertEqual([seen.alive for seen in self.tickets.scan()], [True])  # the flock stayed

    def test_the_grant_is_written_into_the_same_file_whole(self) -> None:
        leaf = self.leaf()
        ticket = self.enter(leaf)
        before = os.stat(ticket.path).st_ino
        got = self.attempt(leaf, ticket)
        assert isinstance(got, Admitted)
        data = self.written(ticket.path)
        self.assertEqual(os.stat(ticket.path).st_ino, before)
        self.assertEqual(list(data), Docs.fields("A ticket"))
        self.assertEqual((data[protocol.TICKET_SLOT], data[protocol.TICKET_GRANTED]), (got.slot, EPOCH + 1))

    def test_the_record_of_a_dead_ticket_stays_until_a_sweep_retires_it(self) -> None:
        root = open_root(os.path.join(self.dir, "root"), 12)
        ticket = root.leaf(self.machine, self.clock).enter(APPLICANT)
        os.close(ticket.fd)  # the maker ends
        self.assertTrue(os.path.exists(ticket.path))
        (seen,) = root.tickets().scan()
        self.assertFalse(seen.alive)
        parent = os.path.join("/tmp", os.path.basename(self.dir), "scratch")  # where the ticket's directory would be
        self.assertEqual(Sweep(root, self.clock, (), root.leases(self.clock), scratch_parent=parent).run(0).code, 0)
        self.assertFalse(os.path.exists(ticket.path))

    def test_the_history_has_the_files_fields_and_keeps_the_files_numbers(self) -> None:
        os.makedirs(self.state, exist_ok=True)
        grants, runs = Docs.grants_kept(), Docs.runs_kept()
        for number in range(grants + 5):
            self.history.add_grant(Grant(EPOCH + number, protocol.CLASS_BATCH, "/p", "s", EPOCH))
        for number in range(runs + 5):
            self.history.add_run(protocol.KIND_TEST, number)
        data = self.written(self.history.path)
        self.assertEqual(list(data), Docs.fields("The history"))
        self.assertEqual(len(data[protocol.HISTORY_GRANTS]), grants)
        self.assertEqual(list(data[protocol.HISTORY_GRANTS][0]), Docs.values("The history", protocol.HISTORY_GRANTS))
        self.assertEqual(data[protocol.HISTORY_GRANTS][0][protocol.GRANT_AT], EPOCH + 5)  # oldest first
        self.assertEqual(data[protocol.HISTORY_RUNS], {protocol.KIND_TEST: list(range(5, runs + 5))})


class StatusObjectCase(ConformanceCase):
    """Item "The status object": `status --json` prints the fields `PROTOCOL.md` lists, in its order."""

    def test_the_object_its_slots_tickets_and_records_have_the_files_fields(self) -> None:
        root = open_root(os.path.join(self.dir, "root"), 12)
        leaf = root.leaf(self.machine, self.clock)
        running = leaf.enter(APPLICANT)
        self.addCleanup(self.close_quietly, running.fd)
        got = leaf.attempt(running)
        assert isinstance(got, Admitted)
        self.addCleanup(self.close_quietly, got.fd)
        script_slot = f"{root.config.family}.1"
        os.makedirs(os.path.dirname(script_slot), exist_ok=True)
        with open(f"{script_slot}.owner", "w", encoding="utf-8") as handle:
            handle.write("pid=77 slot=1 cwd=/script started=2026-11-26T17:54:50 command=xcodebuild test\n")
        hold_in_another_process(self, script_slot)
        stale = leaf.enter(dataclasses.replace(APPLICANT, session="session-3"))  # whose client polls no more
        self.addCleanup(self.close_quietly, stale.fd)
        self.clock.advance(Docs.passed_over_seconds() + 1)
        waiting = leaf.enter(dataclasses.replace(APPLICANT, session="session-2"))
        self.addCleanup(self.close_quietly, waiting.fd)
        with open(os.path.join(os.path.dirname(waiting.path), "0a1b2c3d4e5f.json"), "w", encoding="utf-8") as handle:
            handle.write("not json")
        with open(os.path.join(root.state_dir, protocol.HISTORY_FILE), "w", encoding="utf-8") as handle:
            handle.write("not json")
        leases = root.leases(self.clock)
        deadline = self.clock.now() + 3600
        leases.write(
            Lease(
                device="claude-sim-9d41c7a2e0b5",
                ticket="9d41c7a2e0b5",
                session="session-1",
                cwd="/work/app",
                command=("xcrun", "simctl", "create"),
                deadline=deadline,
                disposition=protocol.DISPOSITION_DELETE,
            )
        )
        with open(os.path.join(leases.directory, "claude-sim-0a1b2c3d4e5f.json"), "w", encoding="utf-8") as handle:
            handle.write("not json")
        out = io.StringIO()
        status(root, out, self.machine, self.clock, as_json=True)
        data = json.loads(out.getvalue())
        title = "The status object"
        self.assertEqual(list(data), Docs.fields(title))
        self.assertEqual(data[protocol.STATUS_NOW], self.clock.now())
        self.assertEqual(list(data[protocol.STATUS_LOAD]), Docs.values(title, protocol.STATUS_LOAD)[:2])
        holders = {slot[protocol.SLOT_HOLDER] for slot in data[protocol.STATUS_SLOTS]}
        self.assertEqual(holders, set(Docs.values(title, protocol.SLOT_HOLDER, 1)))
        for what, key, table in (
            ("slot", protocol.STATUS_SLOTS, 1),
            ("queued ticket", protocol.STATUS_QUEUE, 2),
            ("lease", protocol.STATUS_LEASES, 3),
            ("unreadable record", protocol.STATUS_UNREADABLE, 4),
        ):
            self.assertTrue(data[key], f"the object lists no {what}")
            for entry in data[key]:
                with self.subTest(what=what):
                    self.assertEqual(list(entry), Docs.fields(title, table))
        self.assertEqual(list(data[protocol.STATUS_DECISION]), Docs.fields("The last decision"))
        self.assertEqual(
            [item[protocol.UNREADABLE_ALIVE] for item in data[protocol.STATUS_UNREADABLE]], [False, False, False]
        )
        forms = Docs.values(title, protocol.TICKET_ID, 4)
        self.assertIn(protocol.UNREADABLE_HISTORY, forms)
        self.assertIn(protocol.UNREADABLE_LEASE, forms)
        self.assertEqual(
            [item[protocol.TICKET_ID] for item in data[protocol.STATUS_UNREADABLE]],
            [
                "0a1b2c3d4e5f",
                protocol.UNREADABLE_HISTORY,
                protocol.UNREADABLE_LEASE.format(name="claude-sim-0a1b2c3d4e5f"),
            ],
        )
        (leased,) = data[protocol.STATUS_LEASES]
        self.assertEqual(leased[protocol.LEASE_DEVICE], "claude-sim-9d41c7a2e0b5")
        self.assertEqual(leased[protocol.LEASE_DEADLINE], deadline)
        waits, passed_over = data[protocol.STATUS_QUEUE]  # the ticket in the order, then the one passed over
        self.assertEqual(waits[protocol.TICKET_ID], waiting.record.id)
        self.assertEqual(passed_over[protocol.TICKET_ID], stale.record.id)
        self.assertIsNone(passed_over[protocol.QUEUE_PLACE])
        self.assertIsNone(passed_over[protocol.QUEUE_ESTIMATE])
        self.assertEqual(
            passed_over[protocol.QUEUE_REASON],
            Docs.passed_over().format(seconds=data[protocol.STATUS_NOW] - stale.record.polled),
        )
        self.assertEqual([waits[protocol.QUEUE_PLACE], waits[protocol.QUEUE_OVERDUE]], [1, False])


IDENTIFIER = "0123456789ab"  # one a ticket might have, for the checks that need no ticket


class ScratchDirectoryCase(unittest.TestCase):
    """Item "Devices", what needs no process: where the directory is, its length, and what its failure does."""

    def test_the_directory_is_the_devices_name_in_the_files_directory(self) -> None:
        self.assertEqual(
            Scratch().path(IDENTIFIER), f"{Docs.scratch_parent()}/{Docs.device_prefix()}{IDENTIFIER}"
        )

    def test_its_path_is_within_the_files_length_and_leaves_the_files_room_in_a_socket_path(self) -> None:
        longest, room, socket = Docs.scratch_numbers()
        length = len(os.fsencode(Scratch().path(IDENTIFIER)))
        self.assertLessEqual(length, longest)
        self.assertGreaterEqual(socket - length, room)

    def test_it_is_made_for_the_user_alone(self) -> None:
        path = Scratch(scratch_dir(self)).make(IDENTIFIER)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o700)

    def test_one_that_cannot_be_made_ends_the_run_with_the_files_code_before_the_command_starts(self) -> None:
        directory = scratch_dir(self)
        blocker = os.path.join(directory, "a-file")
        with open(blocker, "w", encoding="utf-8"):
            pass  # a file where the directory's parent should be
        mark, script = os.path.join(directory, "mark"), os.path.join(directory, "mark.py")
        with open(script, "w", encoding="utf-8") as handle:
            handle.write(programs.LEAVE_A_MARK)
        clock = FakeClock()
        out, err = StringIO(), StringIO()
        status = main(
            ["run", "--", sys.executable, script, "ran", mark],
            {protocol.STATE_ROOT_SETTING: os.path.join(directory, "root")},
            out,
            err,
            FakeMachine(clock=clock),
            clock,
            DeviceKit(Scratch(os.path.join(blocker, "inside"))),
        )
        self.assertEqual(status, Docs.client_exit_code("scratch directory cannot be made"))
        self.assertFalse(os.path.exists(mark), "the command ran")
        self.assertIn(protocol.MESSAGE_PREFIX + "cannot make the scratch directory", err.getvalue())


class DevicesCase(ClientCase):
    """Item "Devices": what the command of a run is handed, through the real client and wrapper."""

    def report(self, env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        """What a command that reports its own environment finds, and whether its directory was there."""
        reported = self.path("report.json")
        command = self.python(programs.WRITE_THE_ENVIRONMENT, reported, protocol.VARIABLE_SCRATCH)
        self.assertEqual(self.finish(self.start(*command, env=env))[0], 0)
        with open(reported, encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_the_name_is_the_files_prefix_and_the_identifier_of_the_runs_ticket(self) -> None:
        got = self.report()["environment"]
        (record,) = os.listdir(os.path.join(self.state, protocol.TICKETS_DIRECTORY))
        identifier = os.path.splitext(record)[0]
        self.assertRegex(identifier, "^[0-9a-f]{%d}$" % Docs.identifier_digits())
        self.assertEqual(got[protocol.VARIABLE_TICKET], identifier)
        self.assertEqual(got[protocol.VARIABLE_DEVICE], Docs.device_prefix() + identifier)
        self.assertEqual(got[protocol.VARIABLE_DEVICE_PREFIX], Docs.device_prefix())

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_nothing_is_written_to_the_tickets_record_for_the_device(self) -> None:
        self.report()
        (record,) = os.listdir(os.path.join(self.state, protocol.TICKETS_DIRECTORY))
        with open(os.path.join(self.state, protocol.TICKETS_DIRECTORY, record), encoding="utf-8") as handle:
            self.assertIsNone(json.load(handle)[protocol.TICKET_DEVICE])

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_the_command_is_handed_the_files_variables_over_any_of_the_same_names_in_the_clients_environment(self) -> None:
        handed = Docs.handed_variables()
        client = {**{name: "stale" for name in handed}, "KEPT": "yes"}
        got = self.report(env=client)["environment"]
        self.assertEqual(got["KEPT"], "yes")
        for name in handed:
            self.assertNotEqual(got[name], "stale", name)
        started_in = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", **client)
        rest = {name: value for name, value in got.items() if name not in handed}
        self.assertEqual(
            {name: value for name, value in rest.items() if name in started_in},
            {name: value for name, value in started_in.items() if name not in handed},
        )
        # The interpreter that runs the command adds a locale and a text encoding of its own on macOS.
        self.assertLessEqual(set(rest) - set(started_in), {"LC_CTYPE", "__CF_USER_TEXT_ENCODING"})

    @unittest.skipUnless(sys.platform == "darwin", ONLY_ON_MACOS)
    def test_the_directory_is_there_when_the_command_starts_and_is_left_when_the_run_ends(self) -> None:
        reported = self.report()
        directory = reported["environment"][protocol.VARIABLE_SCRATCH]
        self.assertTrue(reported["directory"], "the command found no directory")
        self.assertEqual(directory, os.path.join(self.scratch, reported["environment"][protocol.VARIABLE_DEVICE]))
        self.assertEqual(stat.S_IMODE(os.stat(directory).st_mode), 0o700)

    def test_a_run_that_gave_up_waiting_made_no_directory(self) -> None:
        for slot in range(3):
            hold_in_another_process(self, self.lock if slot == 0 else f"{self.lock}.{slot}")
        child = self.start(*self.python(programs.EXIT_WITH, "0"), timeout=1)
        self.assertEqual(self.finish(child)[0], Docs.exit_code("the wait reached"))
        self.assertFalse(os.path.exists(self.scratch))


if __name__ == "__main__":
    unittest.main()
