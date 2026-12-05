"""Tests for the places: the record a call that gave up leaves, which the ticket made for its rerun takes.

The store is real, in a scratch directory. The caller holds the family's gate around every call, as the leaf does,
and nothing here needs one: the properties that matter hold of the file alone. What the leaf and the waiter do with
the store is in `test_keep_place`.
"""

from __future__ import annotations

import json
import os
import unittest
from typing import Dict, Optional
from unittest import mock

from broker import protocol
from broker.errors import StateError
from broker.places import Place, PlaceStore
from broker.tests.support import scratch_dir

NOW = 1000


def a_place(
    arrived: int = 900,
    until: int = 1120,
    session: str = "s",
    project: str = "p",
    klass: str = "batch",
    kind: str = "test",
) -> Place:
    return Place(session=session, project=project, klass=klass, kind=kind, arrived=arrived, until=until)


def written(*places: Place) -> str:
    """The text of a file that holds `places`, as a client of this code would have written it."""
    return json.dumps(
        {
            "places": [
                {
                    "session": found.session,
                    "project": found.project,
                    "class": found.klass,
                    "kind": found.kind,
                    "arrived": found.arrived,
                    "until": found.until,
                }
                for found in places
            ]
        }
    )


class PlacesCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.state = os.path.join(self.dir, "state")
        self.store = PlaceStore(self.state)

    def write(self, text: str) -> None:
        os.makedirs(self.state, exist_ok=True)
        with open(self.store.path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def text(self) -> str:
        with open(self.store.path, encoding="utf-8") as handle:
            return handle.read()

    def take(self, now: int = NOW, session: str = "s", project: str = "p", klass: str = "batch", kind: str = "test") -> Optional[int]:
        return self.store.take(session, project, klass, kind, now)


class ReadTest(PlacesCase):
    def test_the_file_is_in_the_state_directory(self) -> None:
        self.assertEqual(self.store.path, os.path.join(self.state, "places.json"))

    def test_no_file_is_no_place(self) -> None:
        self.assertEqual(self.store.read(), ())

    def test_a_file_reads_back_whole_in_the_order_it_gives(self) -> None:
        self.write(
            json.dumps(
                {
                    "places": [
                        {"session": "b", "project": "q", "class": "interactive", "kind": "startup", "arrived": 5, "until": 125},
                        {"session": "a", "project": "p", "class": "batch", "kind": "test", "arrived": 3, "until": 130},
                    ]
                }
            )
        )
        self.assertEqual(
            self.store.read(),
            (
                Place("b", "q", "interactive", "startup", 5, 125),
                Place("a", "p", "batch", "test", 3, 130),
            ),
        )

    def test_a_file_with_no_place_in_it_is_no_place(self) -> None:
        self.write('{"places": []}')
        self.assertEqual(self.store.read(), ())

    def test_what_is_not_json_is_read_as_no_place(self) -> None:
        for what, content in (("text", "not json"), ("empty", ""), ("cut short", '{"places": [')):
            with self.subTest(what=what):
                self.write(content)
                self.assertEqual(self.store.read(), ())

    def test_bytes_that_are_not_text_are_read_as_no_place(self) -> None:
        os.makedirs(self.state, exist_ok=True)
        with open(self.store.path, "wb") as handle:
            handle.write(b"\xff\xfe\x00")
        self.assertEqual(self.store.read(), ())

    def test_reading_a_file_that_is_not_one_writes_nothing(self) -> None:
        self.write("[]")
        self.store.read()
        self.assertEqual(self.text(), "[]")

    def test_json_that_is_not_places_is_read_as_no_place(self) -> None:
        good: Dict[str, object] = {
            "session": "s", "project": "p", "class": "batch", "kind": "test", "arrived": 5, "until": 125,
        }  # fmt: skip
        wrong: Dict[str, object] = {
            "an array": [],
            "an object with no places": {},
            "an object with a key more": {"places": [], "more": 1},
            "places that are no list": {"places": {}},
            "a place that is no object": {"places": [3]},
            "a place with a key missing": {"places": [{key: value for key, value in good.items() if key != "kind"}]},
            "a place with a key more": {"places": [{**good, "x": 1}]},
            "a place of a class that is not one": {"places": [{**good, "class": "urgent"}]},
            "a place whose session is no text": {"places": [{**good, "session": 1}]},
            "a place whose project is no text": {"places": [{**good, "project": None}]},
            "a place whose kind is no text": {"places": [{**good, "kind": ["test"]}]},
            "a place whose arrival is text": {"places": [{**good, "arrived": "5"}]},
            "a place whose arrival is a boolean": {"places": [{**good, "arrived": True}]},
            "a place whose arrival is not whole": {"places": [{**good, "arrived": 5.5}]},
            "a place whose end is text": {"places": [{**good, "until": "125"}]},
            "a place whose end is a boolean": {"places": [{**good, "until": True}]},
            "a place whose end is not whole": {"places": [{**good, "until": 125.0}]},
            "a good place after a bad one": {"places": [{**good, "until": "x"}, good]},
        }
        for what, data in wrong.items():
            with self.subTest(what=what):
                self.write(json.dumps(data))
                self.assertEqual(self.store.read(), ())

    def test_a_file_that_cannot_be_read_is_a_state_error_naming_it(self) -> None:
        os.makedirs(self.store.path)  # a directory where the file goes
        with self.assertRaises(StateError) as caught:
            self.store.read()
        self.assertIn(self.store.path, str(caught.exception))


class LiveTest(unittest.TestCase):
    def test_a_place_is_live_while_the_time_is_before_its_end_and_is_not_live_at_it_or_after(self) -> None:
        place = a_place(until=1120)
        self.assertEqual([place.live(now) for now in (0, 1000, 1119, 1120, 1121, 5000)], [True, True, True, False, False, False])


class TakeTest(PlacesCase):
    def test_a_place_that_has_the_four_is_taken_and_gives_its_arrival(self) -> None:
        self.write(written(a_place(arrived=900)))
        self.assertEqual(self.take(), 900)

    def test_the_place_that_is_taken_is_in_the_file_no_more(self) -> None:
        self.write(written(a_place(arrived=900)))
        self.take()
        self.assertEqual(self.store.read(), ())
        self.assertEqual(json.loads(self.text()), {"places": []})

    def test_a_place_is_the_place_of_one_ticket(self) -> None:
        self.write(written(a_place(arrived=900)))
        self.assertEqual([self.take(), self.take()], [900, None])

    def test_there_is_no_place_to_take_with_no_file_and_the_ask_makes_none(self) -> None:
        self.assertIsNone(self.take())
        self.assertFalse(os.path.exists(self.state), "the state directory was made for an ask that found nothing")

    def test_a_place_that_differs_in_the_session_the_project_the_class_or_the_kind_is_not_taken_and_stays(self) -> None:
        for what, other in (
            ("the session", a_place(session="t")),
            ("the project", a_place(project="q")),
            ("the class", a_place(klass="interactive")),
            ("the kind", a_place(kind="startup")),
        ):
            with self.subTest(differs_in=what):
                self.write(written(other))
                self.assertIsNone(self.take())
                self.assertEqual(self.store.read(), (other,))

    def test_a_place_that_is_live_for_one_more_second_is_taken_and_one_that_is_not_live_is_not(self) -> None:
        for until, wanted in ((NOW + 1, 900), (NOW, None), (NOW - 1, None)):
            with self.subTest(until=until):
                self.write(written(a_place(arrived=900, until=until)))
                self.assertEqual(self.take(), wanted)

    def test_of_several_that_have_the_four_the_earliest_arrival_is_taken_first(self) -> None:
        self.write(written(a_place(arrived=950), a_place(arrived=900), a_place(arrived=920)))
        self.assertEqual([self.take(), self.take(), self.take(), self.take()], [900, 920, 950, None])

    def test_of_several_with_the_same_arrival_the_one_kept_first_is_taken_first(self) -> None:
        self.write(written(a_place(arrived=900, until=1100), a_place(arrived=900, until=1200)))
        self.assertEqual(self.take(), 900)
        self.assertEqual([found.until for found in self.store.read()], [1200])

    def test_a_place_is_taken_from_among_the_places_of_other_tickets_and_those_stay(self) -> None:
        others = (a_place(arrived=800, session="t"), a_place(arrived=850, kind="startup"))
        self.write(written(others[0], a_place(arrived=900), others[1]))
        self.assertEqual(self.take(), 900)
        self.assertEqual(self.store.read(), others)

    def test_a_place_that_is_not_live_is_left_out_of_the_file_when_another_is_taken(self) -> None:
        self.write(written(a_place(arrived=800, until=NOW - 5, session="t"), a_place(arrived=900), a_place(arrived=850, session="u")))
        self.assertEqual(self.take(), 900)
        self.assertEqual(self.store.read(), (a_place(arrived=850, session="u"),))

    def test_an_ask_that_finds_nothing_writes_nothing(self) -> None:
        text = written(a_place(arrived=800, until=NOW - 5), a_place(arrived=850, session="t"))
        self.write(text)
        self.assertIsNone(self.take())
        self.assertEqual(self.text(), text)

    def test_a_file_that_is_not_places_gives_no_place_and_is_left_as_it_is(self) -> None:
        self.write("[]")
        self.assertIsNone(self.take())
        self.assertEqual(self.text(), "[]")

    def test_a_file_that_cannot_be_read_is_a_state_error_naming_it_and_is_left_as_it_was(self) -> None:
        os.makedirs(self.store.path)
        with self.assertRaises(StateError) as caught:
            self.take()
        self.assertIn(self.store.path, str(caught.exception))
        self.assertTrue(os.path.isdir(self.store.path))

    def test_a_file_that_cannot_be_written_is_a_state_error_naming_it(self) -> None:
        self.write(written(a_place()))
        with mock.patch("broker.places.write_whole", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(StateError) as caught:
                self.take()
        self.assertIn(self.store.path, str(caught.exception))
        self.assertIn("No space left on device", str(caught.exception))


class KeepTest(PlacesCase):
    def test_a_place_that_is_kept_is_read_back(self) -> None:
        self.store.keep(a_place(), NOW)
        self.assertEqual(self.store.read(), (a_place(),))

    def test_places_are_kept_in_the_order_they_are_kept(self) -> None:
        for arrived in (950, 900, 920):
            self.store.keep(a_place(arrived=arrived), NOW)
        self.assertEqual([found.arrived for found in self.store.read()], [950, 900, 920])

    def test_a_place_that_is_kept_can_be_taken(self) -> None:
        self.store.keep(a_place(arrived=900), NOW)
        self.assertEqual(self.take(), 900)

    def test_a_place_that_is_not_live_is_left_out_of_the_file_when_one_is_kept(self) -> None:
        self.write(written(a_place(arrived=800, until=NOW), a_place(arrived=850, until=NOW + 1)))
        self.store.keep(a_place(arrived=900), NOW)
        self.assertEqual([found.arrived for found in self.store.read()], [850, 900])

    def test_a_file_that_is_not_places_is_replaced_whole_by_the_place_that_is_kept(self) -> None:
        for what, content in (("an array", "[]"), ("text", "{")):
            with self.subTest(what=what):
                self.write(content)
                self.store.keep(a_place(), NOW)
                self.assertEqual(self.store.read(), (a_place(),))

    def test_the_state_directory_is_made_when_it_is_missing(self) -> None:
        self.assertFalse(os.path.exists(self.state))
        self.store.keep(a_place(), NOW)
        self.assertTrue(os.path.isfile(self.store.path))

    def test_a_file_that_cannot_be_read_stops_the_keeping_and_is_left_as_it_was(self) -> None:
        os.makedirs(self.store.path)
        with self.assertRaises(StateError) as caught:
            self.store.keep(a_place(), NOW)
        self.assertIn(self.store.path, str(caught.exception))
        self.assertTrue(os.path.isdir(self.store.path))

    def test_a_file_that_cannot_be_written_is_a_state_error_naming_it(self) -> None:
        with mock.patch("broker.places.write_whole", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(StateError) as caught:
                self.store.keep(a_place(), NOW)
        self.assertIn(self.store.path, str(caught.exception))
        self.assertFalse(os.path.exists(self.store.path))


class RecordFormTest(PlacesCase):
    def test_the_file_is_one_json_object_with_the_published_keys_and_a_line_end(self) -> None:
        self.store.keep(a_place(arrived=900, until=1120, session="s", project="p", klass="interactive", kind="startup"), NOW)
        text = self.text()
        self.assertTrue(text.endswith("\n"))
        data = json.loads(text)
        self.assertEqual(
            data,
            {
                "places": [
                    {
                        "session": "s",
                        "project": "p",
                        "class": "interactive",
                        "kind": "startup",
                        "arrived": 900,
                        "until": 1120,
                    }
                ]
            },
        )
        self.assertEqual(set(data), {protocol.PLACES})
        self.assertEqual(list(data["places"][0]), list(protocol.PLACE_KEYS), "the keys are written in the published order")


if __name__ == "__main__":
    unittest.main()
