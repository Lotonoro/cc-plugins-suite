"""The conformance cases of the kept place: what `PROTOCOL.md`'s "A kept place", "The places", "Verbs", "Version" and the
tables of a ticket and of the history say of it, against the broker's code.

`test_conformance` holds the readers of the file and `conformance` the sentences of it that these cases drive
(`PLACE_RULES`, `PLACE_VERBS_WORDS`, `PLACE_RECORD_RULES` and the rules of the "Version" section that name the kept
place); `NegativeControlTest` shows that a change to any of them is found. A case expects the seconds, the fields, the
codes and the arrivals the file gives, read out of it, and drives the dispatcher on a scratch root with a fake clock,
or the leaf of a root where the dispatcher gives no way to make the places the case needs, so a code that drifts from
its file fails the case that drives it. A wait that is given up takes no real time, and a run that is granted is not
started: the wrapper is a spy, as in `test_dispatcher_wait_limit`.

- `KeepingCase`: when a call keeps the place of its ticket, what the place is, and what keeps none.
- `RunAgainCase`: that the ticket of the call that is run again takes the arrival, as the verbs' section says, and
  that a ticket that cannot be made takes its place with it.
- `TakingCase`: what a ticket that is made takes of the places, which one, how old an arrival it can take, when a place
  is live, and under which hold of the gate.
- `OrderCase`: what the order and the history read of the arrival that a ticket took.
- `FileCase`: how the places are written and read, what a file that cannot be used costs a call, which is a line and
  nothing else, and what no sweep or status does with it.
- `SessionCase`: the session of a call that is given none.
- `VersionCase`: that the kept place is an addition, and what a client that predates it does.
"""

from __future__ import annotations

import contextlib
import dataclasses
import errno
import json
import os
import re
import unittest
from typing import Any, Callable, Dict, Iterator, List, Set, Tuple
from unittest import mock

from broker import protocol, runner
from broker.errors import StateError
from broker.files import write_whole
from broker.leaf import Admitted, TakeTimeLeaf, Waiting
from broker.places import PlaceStore
from broker.stateroot import Root, open_root
from broker.tests.support import EPOCH, gate_is_held
from broker.tests.test_conformance import APPLICANT, ConformanceCase, Docs
from broker.tests.test_conformance_wait_limit import ConformanceWaitLimitCase
from broker.tests.test_dispatcher_wait_limit import WrapperSpy
from broker.tests.test_keep_place import PlaceQueueCase
from broker.tickets import Applicant, TicketRecord, TicketStore

CORES = 12
SESSION = "a-session"
LIMIT = "25"  # a wait limit, in seconds, which ends a wait at 30 seconds, the next poll after it
ENDS_AT = 30
RETRY_AFTER = 15  # the seconds a caller takes to run a call again


class PlaceCase(ConformanceWaitLimitCase):
    """A configured root whose slots the test holds from itself, and whose calls name a session."""

    def setUp(self) -> None:
        super().setUp()
        self.env[protocol.SESSION_VARIABLE] = SESSION

    def places_path(self) -> str:
        return os.path.join(self.root, protocol.STATE_DIRECTORY, protocol.PLACES_FILE)

    def kept(self) -> List[Dict[str, Any]]:
        """The places the file holds, each as the file says it, and the file's one key."""
        with open(self.places_path(), encoding="utf-8") as handle:
            data = json.load(handle)
        self.assertEqual(list(data), [protocol.PLACES])
        places: List[Dict[str, Any]] = data[protocol.PLACES]
        return places

    def made(self) -> List[TicketRecord]:
        """The records of the tickets that the calls made, dead ones too, by the second of their latest poll."""
        records = [seen.record for seen in open_root(self.root, CORES).tickets().scan()]
        return sorted((record for record in records if isinstance(record, TicketRecord)), key=lambda r: r.polled)

    def limited(self, *words: str) -> int:
        """A call of the verb `words` with a wait limit of `LIMIT` seconds."""
        return self.call(words, self.option(), LIMIT)

    def said(self, template: str) -> List[str]:
        """The lines that the last call printed in the form of the file's `template`, whatever its `{reason}` was."""
        prefix = template.split("{reason}")[0]
        return [line for line in self.err_lines() if line.startswith(prefix)]

    def assert_said_naming_the_file(self, line: str, error: int) -> None:
        """That `line`, a line of the places that could not be used, names the file and says the error `error`."""
        self.assertIn(self.places_path(), line)
        self.assertIn(os.strerror(error), line)

    def assert_said_right_after_the_line_of_giving_up(self, line: str) -> None:
        lines = self.err_lines()
        (gave_up,) = [at for at, found in enumerate(lines) if found.startswith(Docs.gave_up_line().split("{waited}")[0])]
        self.assertEqual(lines[gave_up + 1 :], [line])

    def run_gives_up(self) -> None:
        """A `run` that gives up at its wait limit, every slot being held, and the line of giving up it prints."""
        self.assertEqual(self.limited("run"), self.timeout_code())
        self.assertEqual(self.err_lines()[-1], self.gave_up(ENDS_AT))


class KeepingCase(PlaceCase):
    def test_a_call_that_gives_up_at_its_wait_limit_keeps_a_place_with_the_fields_of_the_file_and_an_end_the_files_seconds_on(
        self,
    ) -> None:
        self.hold_every_slot_here()
        for verb in ("run", "drive start"):
            with self.subTest(verb=verb):
                klass, kind = Docs.verb_run(verb)
                self.assertEqual(self.limited(*verb.split()), self.timeout_code())
                (ticket,) = [record for record in self.made() if (record.klass, record.kind) == (klass, kind)]
                (place,) = [found for found in self.kept() if (found["class"], found["kind"]) == (klass, kind)]
                self.assertEqual(list(place), Docs.place_fields())
                self.assertEqual(
                    place,
                    {
                        "session": SESSION,
                        "project": ticket.project,
                        "class": klass,
                        "kind": kind,
                        "arrived": ticket.arrived,
                        "until": self.clock.now() + Docs.place_grace_seconds(),
                    },
                )

    def test_a_call_that_reaches_the_timeout_keeps_the_place_of_its_ticket_too(self) -> None:
        self.hold_every_slot_here()
        self.assertEqual(self.call(("run",)), self.timeout_code())  # no wait limit: the timeout is the limit
        (place,) = self.kept()
        self.assertEqual(place["until"], EPOCH + Docs.wait_limit_default() + Docs.place_grace_seconds())

    def test_an_attach_that_gives_up_at_its_bound_keeps_the_place_of_its_ticket_too(self) -> None:
        bound, deadline = Docs.attach_bound_seconds(), 100
        klass, kind = Docs.attach_run()
        self.hold_the_device(seconds=deadline)
        self.assertEqual(self.attach_within(deadline + bound + 500), self.held_code())  # the limit is past the bound
        self.assertEqual(self.clock.now() - EPOCH, deadline + bound)
        (place,) = self.kept()
        self.assertEqual(
            (place["session"], place["class"], place["kind"], place["until"]),
            (SESSION, klass, kind, self.clock.now() + Docs.place_grace_seconds()),
        )

    def test_a_call_that_gives_up_again_keeps_the_arrival_of_the_ticket_of_its_first_call(self) -> None:
        self.hold_every_slot_here()
        for _ in range(3):
            self.run_gives_up()
            self.clock.advance(RETRY_AFTER)
        (place,) = self.kept()
        self.assertEqual(place["arrived"], EPOCH)
        self.assertEqual(place["until"], self.clock.now() - RETRY_AFTER + Docs.place_grace_seconds())

    def test_a_call_that_is_granted_keeps_no_place(self) -> None:
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.limited("run"), 0)
        self.assertEqual(len(spy.runs), 1)
        self.assertFalse(os.path.exists(self.places_path()))

    def test_a_call_that_is_granted_after_it_waited_keeps_no_place(self) -> None:
        self.hold_every_slot_here()
        self.clock.on_sleep = lambda sleeps: self.free_a_slot_here(0) if sleeps == 2 else None
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.limited("run"), 0)
        self.assertEqual(len(spy.runs), 1)
        self.assertFalse(os.path.exists(self.places_path()))

    def test_a_ticket_that_is_cleared_keeps_no_place(self) -> None:
        self.assertEqual(self.attach_within(int(LIMIT)), 0)  # the simulator is booted and free: its ticket needs no slot
        self.assertEqual([lease.session for lease in self.held()], [SESSION])
        self.assertFalse(os.path.exists(self.places_path()))

    def test_a_call_that_a_signal_ends_keeps_no_place(self) -> None:
        self.hold_every_slot_here()

        def interrupt(sleeps: int) -> None:
            raise KeyboardInterrupt()

        self.clock.on_sleep = interrupt
        with self.assertRaises(KeyboardInterrupt):
            self.limited("run")
        self.assertEqual((os.path.exists(self.places_path()), self.live()), (False, [False]))

    def test_a_call_that_an_error_ends_keeps_no_place(self) -> None:
        self.hold_every_slot_here()

        def fail(sleeps: int) -> None:
            raise StateError("a record cannot be written")

        self.clock.on_sleep = fail
        self.assertEqual(self.limited("run"), Docs.client_exit_code("cannot be read, written or used"))
        self.assertEqual((os.path.exists(self.places_path()), self.live()), (False, [False]))


class RunAgainCase(PlaceCase):
    def test_the_ticket_of_a_call_that_is_run_again_takes_the_arrival_of_the_ticket_of_the_call_that_gave_up(self) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        self.clock.advance(RETRY_AFTER)
        self.run_gives_up()
        first, second = self.made()
        self.assertEqual((first.arrived, second.arrived), (EPOCH, EPOCH))
        self.assertEqual((first.polled, second.polled), (EPOCH + ENDS_AT, EPOCH + ENDS_AT + RETRY_AFTER + ENDS_AT))

    def test_a_call_that_is_run_again_after_the_places_end_takes_none(self) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        self.clock.advance(Docs.place_grace_seconds())
        self.run_gives_up()
        first, second = self.made()
        self.assertEqual((first.arrived, second.arrived), (EPOCH, EPOCH + ENDS_AT + Docs.place_grace_seconds()))

    def test_a_drive_start_that_is_run_again_takes_the_arrival_of_its_first_ticket_too(self) -> None:
        self.hold_every_slot_here()
        for _ in range(2):
            self.assertEqual(self.limited("drive", "start"), self.timeout_code())
            self.clock.advance(RETRY_AFTER)
        first, second = self.made()
        self.assertEqual((first.arrived, second.arrived), (EPOCH, EPOCH))

    def test_a_call_of_another_verb_takes_no_place_of_the_run(self) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        self.clock.advance(RETRY_AFTER)
        self.assertEqual(self.limited("drive", "start"), self.timeout_code())
        first, second = self.made()
        self.assertEqual(second.arrived, first.arrived + ENDS_AT + RETRY_AFTER)
        self.assertEqual([found["kind"] for found in self.kept()], [protocol.KIND_TEST, protocol.KIND_STARTUP])

    def test_a_place_that_a_ticket_took_is_gone_when_the_ticket_cannot_be_made_and_the_next_call_arrives_when_it_is_made(
        self,
    ) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        self.clock.advance(RETRY_AFTER)
        with mock.patch.object(TicketStore, "create", side_effect=StateError("a ticket cannot be written")):
            self.assertEqual(self.limited("run"), Docs.client_exit_code("cannot be read, written or used"))
        self.assertEqual(self.kept(), [])
        self.clock.advance(RETRY_AFTER)
        self.run_gives_up()
        first, second = self.made()
        self.assertEqual((first.arrived, second.arrived), (EPOCH, EPOCH + ENDS_AT + 2 * RETRY_AFTER))


class LeafCase(ConformanceCase):
    """A state root on a scratch directory, whose leaf is the one a client makes: it keeps places and takes them."""

    def setUp(self) -> None:
        super().setUp()
        self.root = open_root(os.path.join(self.dir, "root"), CORES)
        os.makedirs(os.path.dirname(self.root.config.family), exist_ok=True)

    def root_leaf(self) -> TakeTimeLeaf:
        return self.root.leaf(self.machine, self.clock)

    def kept(self) -> List[Dict[str, Any]]:
        places: List[Dict[str, Any]] = self.written(self.root.places().path)[protocol.PLACES]
        return places

    def gave_up(self, leaf: TakeTimeLeaf, applicant: Applicant = APPLICANT, after: int = 0) -> int:
        """The ticket of `applicant` made, and its call giving up `after` seconds on: the arrival of the ticket."""
        ticket = self.enter(leaf, applicant)
        self.clock.advance(after)
        leaf.keep_place(ticket)
        return ticket.record.arrived


class TakingCase(LeafCase):
    def test_a_ticket_that_is_made_while_a_live_place_has_its_four_takes_the_arrival_of_the_place_and_the_place_is_gone(
        self,
    ) -> None:
        leaf = self.root_leaf()
        arrived = self.gave_up(leaf, after=180)
        self.clock.advance(RETRY_AFTER)
        second, third = self.enter(leaf), self.enter(leaf)
        self.assertEqual((second.record.arrived, third.record.arrived), (arrived, self.clock.now()))
        self.assertEqual(self.kept(), [])

    def test_the_polled_field_of_a_ticket_that_took_a_place_is_the_second_it_was_made(self) -> None:
        leaf = self.root_leaf()
        arrived = self.gave_up(leaf, after=180)
        self.clock.advance(RETRY_AFTER)
        second = self.enter(leaf)
        self.assertEqual((second.record.arrived, second.record.polled), (arrived, self.clock.now()))
        (written,) = [seen.record for seen in self.root.tickets().scan() if seen.id == second.record.id]
        self.assertEqual(written, second.record)

    def test_a_place_that_differs_in_the_session_the_project_the_class_or_the_kind_is_not_taken(self) -> None:
        leaf = self.root_leaf()
        for what, changes in (
            ("session", {"session": "another"}),
            ("project", {"project": "/tmp/another/.git"}),
            ("class", {"klass": protocol.CLASS_INTERACTIVE}),
            ("kind", {"kind": protocol.KIND_STARTUP}),
        ):
            with self.subTest(differs_in=what):
                arrived = self.gave_up(leaf, after=60)
                kept = self.kept()
                other = self.enter(leaf, dataclasses.replace(APPLICANT, **changes))
                self.assertEqual(other.record.arrived, self.clock.now())
                self.assertEqual(self.kept(), kept)
                self.assertEqual(self.enter(leaf).record.arrived, arrived)  # the place is there for its own ticket

    def test_a_session_whose_runs_in_two_projects_gave_up_has_a_place_for_each_and_each_rerun_takes_its_own(self) -> None:
        leaf = self.root_leaf()
        here = dataclasses.replace(APPLICANT, project="/tmp/here/.git")
        there = dataclasses.replace(APPLICANT, project="/tmp/there/.git")
        arrived_here = self.gave_up(leaf, here, after=10)
        arrived_there = self.gave_up(leaf, there, after=10)
        self.assertNotEqual(arrived_here, arrived_there)
        self.assertEqual(
            [self.enter(leaf, there).record.arrived, self.enter(leaf, here).record.arrived], [arrived_there, arrived_here]
        )

    def test_a_place_is_live_before_its_end_the_files_seconds_after_it_is_kept_and_not_at_it_or_after(self) -> None:
        grace = Docs.place_grace_seconds()
        leaf = self.root_leaf()
        for delay, taken in ((grace - 1, True), (grace, False), (grace + 1, False)):
            with self.subTest(delay=delay):
                applicant = dataclasses.replace(APPLICANT, session=f"session-{delay}")
                arrived = self.gave_up(leaf, applicant)
                self.clock.advance(delay)
                self.assertEqual(self.enter(leaf, applicant).record.arrived, arrived if taken else self.clock.now())

    def test_the_end_of_a_place_is_the_files_seconds_after_the_second_it_is_kept_which_the_call_reads_once_it_holds_the_gate(
        self,
    ) -> None:
        leaf = self.root_leaf()
        ticket = self.enter(leaf)
        real_gate = leaf.family.gate

        @contextlib.contextmanager
        def gate_after_a_wait() -> Iterator[None]:
            self.clock.advance(7)  # the call waits for the gate, and holds it 7 seconds on
            with real_gate():
                yield

        with mock.patch.object(leaf.family, "gate", gate_after_a_wait):
            leaf.keep_place(ticket)
        (kept,) = self.kept()
        self.assertEqual(kept["until"], EPOCH + 7 + Docs.place_grace_seconds())

    def test_calls_that_give_up_at_once_and_are_run_again_carry_their_first_arrival_for_the_files_seconds_and_no_longer(
        self,
    ) -> None:
        cap, stride = Docs.place_age_cap_seconds(), 100
        self.assertLess(stride, Docs.place_grace_seconds())  # each call is run again while the place of the one before is live
        leaf = self.root_leaf()
        made: List[Tuple[int, int]] = []  # the second each ticket was made, and the arrival it took, from the first second
        for _ in range(cap // stride + 4):
            ticket = self.enter(leaf)
            made.append((self.clock.now() - EPOCH, ticket.record.arrived - EPOCH))
            self.clock.advance(1)  # the wait of the call, which gives up at once
            leaf.keep_place(ticket)
            self.clock.advance(stride - 1)
        carried = [arrived for at, arrived in made if at <= cap]
        capped = [(at, arrived) for at, arrived in made if at > cap]
        self.assertEqual(carried, [0] * len(carried))
        self.assertGreater(len(carried), 1)
        self.assertEqual([arrived for _, arrived in capped], [at - cap for at, _ in capped])  # the later of the two seconds
        self.assertGreater(len(capped), 1)

    def test_of_several_live_places_that_have_the_four_the_earliest_arrival_is_taken_first(self) -> None:
        leaf = self.root_leaf()
        first = self.enter(leaf)
        self.clock.advance(10)
        second = self.enter(leaf)
        self.clock.advance(10)
        third = self.enter(leaf)
        self.clock.advance(100)
        for ticket in (second, third, first):  # kept in an order that is not the order of their arrivals
            leaf.keep_place(ticket)
        self.assertEqual([found["arrived"] for found in self.kept()], [EPOCH + 10, EPOCH + 20, EPOCH])
        self.clock.advance(10)
        taken = [self.enter(leaf).record.arrived for _ in range(4)]
        self.assertEqual(taken, [EPOCH, EPOCH + 10, EPOCH + 20, self.clock.now()])
        self.assertEqual(self.kept(), [])

    def test_of_two_live_places_that_have_the_same_arrival_the_one_kept_first_is_taken(self) -> None:
        leaf = self.root_leaf()
        first, second = self.enter(leaf), self.enter(leaf)  # both arrive in one second
        self.clock.advance(10)
        leaf.keep_place(first)
        self.clock.advance(10)
        leaf.keep_place(second)
        self.assertEqual(self.enter(leaf).record.arrived, EPOCH)
        (left,) = self.kept()
        self.assertEqual(left["until"], EPOCH + 20 + Docs.place_grace_seconds())  # the one that was kept second

    def test_the_places_are_read_and_written_under_the_gate_and_a_ticket_takes_its_place_in_the_hold_that_makes_it(
        self,
    ) -> None:
        leaf = self.root_leaf()
        ticket = self.enter(leaf)
        events: List[str] = []
        family = leaf.family
        real_gate = family.gate

        @contextlib.contextmanager
        def noting_gate() -> Iterator[None]:
            events.append("the gate is taken")
            with real_gate():
                yield
            events.append("the gate is let go")

        def noting(name: str, real: Callable[..., Any]) -> Callable[..., Any]:
            def call(*args: Any, **kwargs: Any) -> Any:
                events.append(f"{name}, with the gate {'held' if gate_is_held(family) else 'not held'}")
                return real(*args, **kwargs)

            return call

        family.gate = noting_gate  # type: ignore[method-assign]
        with mock.patch.object(PlaceStore, "keep", noting("keep", PlaceStore.keep)):
            with mock.patch.object(PlaceStore, "take", noting("take", PlaceStore.take)):
                with mock.patch.object(TicketStore, "create", noting("create", TicketStore.create)):
                    self.clock.advance(30)
                    leaf.keep_place(ticket)
                    self.enter(leaf)
        self.assertEqual(
            events,
            [
                "the gate is taken",
                "keep, with the gate held",
                "the gate is let go",
                "the gate is taken",
                "take, with the gate held",
                "create, with the gate held",
                "the gate is let go",
            ],
        )

    def test_a_write_leaves_out_the_places_that_are_not_live_and_no_ticket_takes_one_whether_or_not_it_was_left_out(
        self,
    ) -> None:
        leaf = self.root_leaf()
        old = dataclasses.replace(APPLICANT, session="old")
        self.gave_up(leaf, old)
        self.clock.advance(Docs.place_grace_seconds())  # the place is not live now, and the file still holds it
        self.assertEqual([found["session"] for found in self.kept()], ["old"])
        self.assertEqual(self.enter(leaf, old).record.arrived, self.clock.now())  # no ticket takes it
        self.assertEqual([found["session"] for found in self.kept()], ["old"])  # and a read leaves the file as it was
        self.gave_up(leaf, dataclasses.replace(APPLICANT, session="young"))  # a write leaves it out
        self.assertEqual([found["session"] for found in self.kept()], ["young"])


class OrderCase(PlaceQueueCase):
    def test_a_run_that_is_run_again_is_aged_the_files_seconds_after_the_arrival_of_its_first_ticket(self) -> None:
        rerun, test_told, drive_told = self.behind_a_drive(age=Docs.aging_seconds())
        self.assertEqual(rerun.record.arrived, EPOCH)
        self.assertIsInstance(test_told, Admitted)
        self.assertIsInstance(drive_told, Waiting)

    def test_a_run_that_is_run_again_is_not_aged_a_second_before(self) -> None:
        rerun, test_told, drive_told = self.behind_a_drive(age=Docs.aging_seconds() - 1)
        self.assertEqual(rerun.record.arrived, EPOCH)
        self.assertIsInstance(test_told, Waiting)
        self.assertIsInstance(drive_told, Admitted)

    def test_the_history_records_the_arrival_that_the_ticket_took_and_not_the_second_it_was_made(self) -> None:
        self.behind_a_drive(age=Docs.aging_seconds())
        self.assertEqual([grant.arrived for grant in self.history.read().grants if grant.klass == protocol.CLASS_BATCH], [EPOCH])

    def test_a_run_that_is_run_again_goes_ahead_of_a_batch_run_that_arrived_while_it_was_away(self) -> None:
        self.assertEqual(self.rule_five(keeps_places=True), "again")

    def test_a_run_whose_place_was_not_kept_goes_behind_that_run(self) -> None:
        self.assertEqual(self.rule_five(keeps_places=False), "other")


class FileCase(PlaceCase):
    def put(self, text: str) -> None:
        os.makedirs(os.path.dirname(self.places_path()), exist_ok=True)
        with open(self.places_path(), "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_the_places_are_one_json_object_written_whole_by_the_client_that_keeps_a_place_and_by_the_one_that_takes_it(
        self,
    ) -> None:
        self.hold_every_slot_here()
        written: List[Tuple[str, str]] = []

        def noting(path: str, text: str) -> None:
            written.append((path, text))
            write_whole(path, text)

        with mock.patch("broker.places.write_whole", noting):
            self.run_gives_up()  # keeps a place
            self.clock.advance(RETRY_AFTER)
            self.run_gives_up()  # takes it, and keeps its own
        self.assertEqual([path for path, _ in written], [self.places_path()] * 3)  # a keep, a take and a keep
        for _, text in written:
            self.assertEqual(list(json.loads(text)), [protocol.PLACES])
        self.assertEqual(json.loads(written[1][1]), {protocol.PLACES: []})
        self.assertEqual(json.loads(written[-1][1]), {protocol.PLACES: self.kept()})

    def test_a_file_that_is_not_json_or_not_of_the_form_is_read_as_no_places_and_the_next_write_replaces_it_whole(
        self,
    ) -> None:
        self.hold_every_slot_here()
        for what, text in (("text", "not json"), ("an array", "[]"), ("a key more", '{"places": [], "more": 1}')):
            with self.subTest(file=what):
                self.put(text)
                self.run_gives_up()  # its ticket reads the file, and takes no place from it
                self.assertEqual([found["session"] for found in self.kept()], [SESSION])
                self.clock.advance(Docs.place_grace_seconds())

    def test_a_file_with_a_place_that_is_not_of_the_form_is_read_as_no_places_and_none_of_it_is_taken(self) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        (kept,) = self.kept()
        # A place that the next call takes, if it is read as one: of the same session, project, class and kind, live, and of an
        # arrival that the call's own ticket cannot have.
        taken = {**kept, "arrived": EPOCH - 500, "until": self.clock.now() + 10_000}
        for what, place in (
            ("a field less", {key: value for key, value in taken.items() if key != "until"}),
            ("a field more", {**taken, "more": 1}),
            ("a class that is neither", {**taken, "class": "later"}),
            ("an arrival that is a text", {**taken, "arrived": str(EPOCH - 500)}),
            ("an end that is not whole", {**taken, "until": self.clock.now() + 10_000.5}),
        ):
            with self.subTest(place=what):
                self.put(json.dumps({protocol.PLACES: [place]}))
                begun = self.clock.now()
                self.run_gives_up()
                self.assertEqual([found["arrived"] for found in self.kept()], [begun])  # the file was replaced whole

    def test_a_file_that_cannot_be_read_or_written_at_all_stops_no_call_and_costs_a_call_that_is_granted_one_line_naming_it(
        self,
    ) -> None:
        os.makedirs(self.places_path())  # a directory in the place of the file
        for verb in ("run", "drive start"):
            with self.subTest(verb=verb):
                spy = WrapperSpy()
                before, begun = len(self.made()), self.clock.now()
                with mock.patch.object(runner, "run_in_wrapper", spy):
                    self.assertEqual(self.limited(*verb.split()), 0)
                self.assertEqual(len(spy.runs), 1)  # the command ran
                (taken,) = self.said(Docs.place_not_taken_line())
                self.assert_said_naming_the_file(taken, errno.EISDIR)
                self.assertEqual(self.err_lines(), [taken])  # and the call printed nothing else
                self.assertEqual(self.said(Docs.place_not_kept_line()), [])
                self.assertEqual(len(self.made()) - before, 1)  # its ticket was made
                self.assertEqual(self.made()[-1].arrived, begun)  # with its own arrival

    def test_a_file_that_cannot_be_read_or_written_at_all_stops_no_call_and_costs_a_call_that_gives_up_a_line_at_each_end(
        self,
    ) -> None:
        os.makedirs(self.places_path())
        self.hold_every_slot_here()
        self.assertEqual(self.limited("run"), self.timeout_code())  # the code it would have had
        (taken,) = self.said(Docs.place_not_taken_line())
        (kept,) = self.said(Docs.place_not_kept_line())
        self.assert_said_naming_the_file(taken, errno.EISDIR)
        self.assert_said_naming_the_file(kept, errno.EISDIR)
        self.assertEqual(self.err_lines()[0], taken)  # when the ticket is made
        self.assert_said_right_after_the_line_of_giving_up(kept)
        self.assertEqual(self.live(), [False])  # the ticket is let go all the same

    def test_a_place_that_cannot_be_written_when_a_run_gives_up_is_said_after_the_line_of_giving_up_and_the_run_exits_as_it_would_have(
        self,
    ) -> None:
        self.hold_every_slot_here()
        with mock.patch("broker.places.write_whole", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
            self.assertEqual(self.limited("run"), self.timeout_code())
        (kept,) = self.said(Docs.place_not_kept_line())
        self.assert_said_naming_the_file(kept, errno.ENOSPC)
        self.assertEqual(self.said(Docs.place_not_taken_line()), [])  # there was no place to take
        self.assert_said_right_after_the_line_of_giving_up(kept)
        self.assertEqual(self.live(), [False])  # the ticket is let go all the same
        self.assertFalse(os.path.exists(self.places_path()))

    def test_a_place_that_cannot_be_written_when_an_attach_gives_up_is_said_and_the_attach_exits_as_it_would_have(
        self,
    ) -> None:
        bound, deadline = Docs.attach_bound_seconds(), 100
        self.hold_the_device(seconds=deadline)
        with mock.patch("broker.places.write_whole", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
            self.assertEqual(self.attach_within(deadline + bound + 500), self.held_code())
        (kept,) = self.said(Docs.place_not_kept_line())
        self.assert_said_naming_the_file(kept, errno.ENOSPC)
        self.assert_said_right_after_the_line_of_giving_up(kept)
        self.assertEqual(self.live(), [False])
        self.assertFalse(os.path.exists(self.places_path()))

    def test_a_place_that_cannot_be_taken_out_of_the_file_is_said_when_the_ticket_is_made_and_the_ticket_arrives_when_it_is_made(
        self,
    ) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()
        self.clock.advance(RETRY_AFTER)
        with mock.patch("broker.places.write_whole", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
            self.assertEqual(self.limited("run"), self.timeout_code())  # takes no place, and keeps none
        (taken,) = self.said(Docs.place_not_taken_line())
        self.assert_said_naming_the_file(taken, errno.ENOSPC)
        first, second = self.made()
        self.assertEqual((first.arrived, second.arrived), (EPOCH, EPOCH + ENDS_AT + RETRY_AFTER))

    def test_no_sweep_reads_or_removes_a_place_and_the_status_lists_none(self) -> None:
        live = {"session": "kept-session", "project": "/p/.git", "class": "batch", "kind": "test", "arrived": EPOCH, "until": EPOCH + 100}
        old = dict(live, session="old-session", until=EPOCH - 1)
        self.assertEqual(list(live), Docs.place_fields())
        text = json.dumps({protocol.PLACES: [old, live]})
        self.put(text)
        outputs: List[str] = []
        for words in (("sweep",), ("status",), ("status", "--json")):
            with self.subTest(verb=words):
                self.forget_output()
                self.assertEqual(self.main(*words), 0)
                outputs.append(self.out.getvalue() + self.err.getvalue())
        with open(self.places_path(), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), text)  # none of them wrote or removed it
        self.assertFalse([output for output in outputs if "kept-session" in output or "old-session" in output])
        os.unlink(self.places_path())
        os.makedirs(self.places_path())  # and none of them read it: a directory in its place stops no verb of theirs
        for words in (("sweep",), ("status",), ("status", "--json")):
            with self.subTest(verb=words, file="a directory"):
                self.forget_output()
                self.assertEqual(self.main(*words), 0)


class SessionCase(PlaceCase):
    def test_with_no_session_variable_a_call_takes_the_place_of_one_that_gave_up_only_when_both_have_the_same_parent_process(
        self,
    ) -> None:
        env = {key: value for key, value in self.env.items() if key != protocol.SESSION_VARIABLE}
        self.hold_every_slot_here()

        def gives_up_under(parent: int) -> None:
            with mock.patch("os.getppid", return_value=parent):
                self.assertEqual(
                    self.main("run", self.option(), LIMIT, "--", "/bin/echo", "hi", env=env), self.timeout_code()
                )

        gives_up_under(4001)
        self.clock.advance(RETRY_AFTER)
        gives_up_under(4001)
        self.clock.advance(RETRY_AFTER)
        gives_up_under(4002)
        first, second, third = self.made()
        self.assertEqual([record.session for record in (first, second, third)], ["4001", "4001", "4002"])
        self.assertEqual((second.arrived, third.arrived), (first.arrived, EPOCH + 2 * (ENDS_AT + RETRY_AFTER)))
        self.assertEqual([found["session"] for found in self.kept()], ["4001", "4002"])


class VersionCase(PlaceCase):
    PLACES = f"{protocol.STATE_DIRECTORY}/{protocol.PLACES_FILE}"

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

    @contextlib.contextmanager
    def a_client_that_predates_the_kept_place(self) -> Iterator[None]:
        """The broker as a client that has no places is: its root hands its leaf none, so it keeps and takes none."""
        with mock.patch.object(Root, "places", return_value=None):
            yield

    def test_a_client_that_predates_the_kept_place_keeps_no_place_takes_none_and_leaves_the_file_as_it_finds_it(
        self,
    ) -> None:
        self.hold_every_slot_here()
        self.run_gives_up()  # a client that has the kept place keeps one
        with open(self.places_path(), encoding="utf-8") as handle:
            text = handle.read()
        self.clock.advance(RETRY_AFTER)
        with self.a_client_that_predates_the_kept_place():
            self.run_gives_up()
            self.run_gives_up()
        with open(self.places_path(), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), text)
        first, *others = self.made()
        self.assertEqual([record.arrived == first.arrived for record in others], [False, False])

    def test_a_client_that_has_it_reads_a_root_with_no_such_file_as_a_root_with_no_places(self) -> None:
        self.assertFalse(os.path.exists(self.places_path()))
        spy = WrapperSpy()
        with mock.patch.object(runner, "run_in_wrapper", spy):
            self.assertEqual(self.limited("run"), 0)
        self.assertEqual(len(spy.runs), 1)
        (record,) = self.made()
        self.assertEqual(record.arrived, EPOCH)
        self.assertFalse(os.path.exists(self.places_path()), "a call that took no place made the file")

    def test_the_kept_place_adds_the_file_and_changes_no_record_that_an_earlier_client_reads_or_writes(self) -> None:
        self.hold_every_slot_here()
        with self.a_client_that_predates_the_kept_place():
            self.run_gives_up()
            self.clock.advance(RETRY_AFTER)
            self.run_gives_up()
        before = self.shapes()
        self.assertNotIn(self.PLACES, before)
        self.clock.advance(RETRY_AFTER)
        self.run_gives_up()
        self.clock.advance(RETRY_AFTER)
        self.run_gives_up()
        self.assertEqual(self.shapes(), {**before, self.PLACES: {(protocol.PLACES,)}})
        self.assertEqual(list(protocol.JOINED_VERSION_3), [self.PLACES])

    def test_a_ticket_that_takes_a_place_has_the_fields_of_any_ticket_and_an_arrived_that_is_an_epoch_second(self) -> None:
        self.hold_every_slot_here()
        for _ in range(2):
            self.run_gives_up()
            self.clock.advance(RETRY_AFTER)
        directory = os.path.join(self.root, protocol.STATE_DIRECTORY, protocol.TICKETS_DIRECTORY)
        names = sorted(os.listdir(directory))
        self.assertEqual(len(names), 2)
        for name in names:
            with open(os.path.join(directory, name), encoding="utf-8") as handle:
                data = json.load(handle)
            self.assertEqual(list(data), Docs.fields("A ticket"))
            self.assertIs(type(data[protocol.TICKET_ARRIVED]), int)
        first, second = self.made()
        self.assertEqual(second.arrived, first.arrived)  # which an earlier client reads as the arrival of any ticket


if __name__ == "__main__":
    unittest.main()
