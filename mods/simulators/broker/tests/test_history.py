"""Tests for the history: the latest grants and the latest run lengths, one record in the state directory."""

from __future__ import annotations

import json
import os
import unittest
from typing import Dict

from broker import protocol
from broker.errors import StateError
from broker.history import History, HistoryStore
from broker.policy import Grant
from broker.tests.support import scratch_dir


def grant(n: int, klass: str = "batch") -> Grant:
    return Grant(at=1000 + n, klass=klass, project=f"project-{n}", session=f"session-{n}", arrived=900 + n)


class HistoryCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)
        self.state = os.path.join(self.dir, "state")
        self.store = HistoryStore(self.state)

    def write(self, text: str) -> None:
        os.makedirs(self.state, exist_ok=True)
        with open(self.store.path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def text(self) -> str:
        with open(self.store.path, encoding="utf-8") as handle:
            return handle.read()


class ReadTest(HistoryCase):
    def test_the_file_is_in_the_state_directory(self) -> None:
        self.assertEqual(self.store.path, os.path.join(self.state, "history.json"))

    def test_no_file_is_no_history(self) -> None:
        self.assertEqual(self.store.read(), History(grants=(), runs={}))

    def test_a_record_reads_back_whole(self) -> None:
        self.write(
            json.dumps(
                {
                    "grants": [
                        {"at": 5, "class": "interactive", "project": "p", "session": "s", "arrived": 3},
                    ],
                    "runs": {"test": [10, 20, 30], "drive-start": [4]},
                }
            )
        )
        self.assertEqual(
            self.store.read(),
            History(
                grants=(Grant(at=5, klass="interactive", project="p", session="s", arrived=3),),
                runs={"test": (10, 20, 30), "drive-start": (4,)},
            ),
        )

    def test_a_readable_history_says_nothing_is_unreadable(self) -> None:
        self.write('{"grants": [], "runs": {}}')
        self.assertIsNone(self.store.read().unreadable)
        os.unlink(self.store.path)
        self.assertIsNone(self.store.read().unreadable)

    def test_what_is_not_json_is_read_as_an_empty_history_that_says_why(self) -> None:
        for what, content in (("text", "not json"), ("empty", "")):
            with self.subTest(what=what):
                self.write(content)
                self.assertEqual(self.store.read(), History(grants=(), runs={}, unreadable="is not JSON"))

    def test_bytes_that_are_not_text_are_read_as_an_empty_history_that_says_why(self) -> None:
        os.makedirs(self.state, exist_ok=True)
        with open(self.store.path, "wb") as handle:
            handle.write(b"\xff\xfe\x00")
        self.assertEqual(self.store.read(), History(grants=(), runs={}, unreadable="is not JSON"))

    def test_reading_a_history_that_is_not_one_writes_nothing(self) -> None:
        self.write("[]")
        self.store.read()
        self.assertEqual(self.text(), "[]")

    def test_json_that_is_not_a_history_is_read_as_an_empty_history_that_says_why(self) -> None:
        good_grant = {"at": 5, "class": "batch", "project": "p", "session": "s", "arrived": 3}
        wrong: Dict[str, object] = {
            "an array": [],
            "a missing key": {"grants": []},
            "an extra key": {"grants": [], "runs": {}, "more": 1},
            "grants that are no list": {"grants": {}, "runs": {}},
            "a grant that is no object": {"grants": [3], "runs": {}},
            "a grant with a key missing": {"grants": [{"at": 5}], "runs": {}},
            "a grant with a key too many": {"grants": [{**good_grant, "x": 1}], "runs": {}},
            "a grant of a class that is not one": {"grants": [{**good_grant, "class": "x"}], "runs": {}},
            "a grant whose time is text": {"grants": [{**good_grant, "at": "5"}], "runs": {}},
            "a grant whose arrival is a boolean": {"grants": [{**good_grant, "arrived": True}], "runs": {}},
            "a grant whose project is no text": {"grants": [{**good_grant, "project": 1}], "runs": {}},
            "runs that are no object": {"grants": [], "runs": []},
            "the runs of a kind that are no list": {"grants": [], "runs": {"test": 3}},
            "a run length that is text": {"grants": [], "runs": {"test": ["3"]}},
            "a run length that is negative": {"grants": [], "runs": {"test": [-1]}},
            "a run length that is a boolean": {"grants": [], "runs": {"test": [True]}},
        }
        for what, data in wrong.items():
            with self.subTest(what=what):
                self.write(json.dumps(data))
                self.assertEqual(
                    self.store.read(), History(grants=(), runs={}, unreadable="is not a history record")
                )

    def test_a_file_that_cannot_be_read_is_a_state_error_naming_it(self) -> None:
        os.makedirs(self.store.path)  # a directory where the record goes
        with self.assertRaises(StateError) as caught:
            self.store.read()
        self.assertIn(self.store.path, str(caught.exception))


class AddGrantTest(HistoryCase):
    def test_a_grant_is_added_and_read_back(self) -> None:
        self.store.add_grant(grant(1, "interactive"))
        self.assertEqual(self.store.read(), History(grants=(grant(1, "interactive"),), runs={}))

    def test_grants_come_oldest_first(self) -> None:
        for n in (1, 2, 3):
            self.store.add_grant(grant(n))
        self.assertEqual(self.store.read().grants, (grant(1), grant(2), grant(3)))

    def test_only_the_latest_200_grants_are_kept(self) -> None:
        for n in range(205):
            self.store.add_grant(grant(n))
        kept = self.store.read().grants
        self.assertEqual(len(kept), protocol.HISTORY_GRANTS_KEPT)
        self.assertEqual((kept[0], kept[-1]), (grant(5), grant(204)))

    def test_the_state_directory_is_made_when_it_is_missing(self) -> None:
        self.assertFalse(os.path.exists(self.state))
        self.store.add_grant(grant(1))
        self.assertTrue(os.path.isfile(self.store.path))

    def test_the_runs_already_there_are_kept(self) -> None:
        self.store.add_run("test", 30)
        self.store.add_grant(grant(1))
        self.assertEqual(self.store.read().runs, {"test": (30,)})

    def test_a_file_that_is_not_ours_is_replaced_whole_by_a_history_of_the_grant(self) -> None:
        self.write("[]")
        self.store.add_grant(grant(1))
        self.assertEqual(self.store.read(), History(grants=(grant(1),), runs={}))
        self.assertEqual(json.loads(self.text())["grants"][0]["project"], "project-1")

    def test_a_file_that_is_no_json_is_replaced_whole_by_a_history_of_the_grant(self) -> None:
        self.write("{")
        self.store.add_grant(grant(1))
        self.assertEqual(self.store.read(), History(grants=(grant(1),), runs={}))

    def test_a_record_that_cannot_be_written_is_a_state_error_naming_it(self) -> None:
        os.makedirs(self.store.path)
        with self.assertRaises(StateError) as caught:
            self.store.add_grant(grant(1))
        self.assertIn(self.store.path, str(caught.exception))


class AddRunTest(HistoryCase):
    def test_a_run_is_added_under_its_kind(self) -> None:
        self.store.add_run("test", 40)
        self.store.add_run("drive-start", 7)
        self.store.add_run("test", 50)
        self.assertEqual(self.store.read().runs, {"test": (40, 50), "drive-start": (7,)})

    def test_only_the_latest_20_runs_of_each_kind_are_kept(self) -> None:
        for n in range(25):
            self.store.add_run("test", n)
        for n in range(3):
            self.store.add_run("drive-start", n)
        runs = self.store.read().runs
        self.assertEqual(runs["test"], tuple(range(5, 25)))
        self.assertEqual(len(runs["test"]), protocol.HISTORY_RUNS_KEPT)
        self.assertEqual(runs["drive-start"], (0, 1, 2))

    def test_a_length_below_zero_is_kept_as_zero(self) -> None:
        # The clock can go backwards across a run; the record must stay one this module reads.
        self.store.add_run("test", -5)
        self.assertEqual(self.store.read().runs, {"test": (0,)})

    def test_the_grants_already_there_are_kept(self) -> None:
        self.store.add_grant(grant(1))
        self.store.add_run("test", 30)
        self.assertEqual(self.store.read().grants, (grant(1),))

    def test_a_file_that_is_not_ours_is_replaced_whole_by_a_history_of_the_run(self) -> None:
        self.write('{"grants": 3, "runs": {}}')
        self.store.add_run("test", 1)
        self.assertEqual(self.store.read(), History(grants=(), runs={"test": (1,)}))

    def test_a_file_that_cannot_be_read_stops_the_write_and_is_left_as_it_was(self) -> None:
        os.makedirs(self.store.path)
        with self.assertRaises(StateError) as caught:
            self.store.add_run("test", 1)
        self.assertIn(self.store.path, str(caught.exception))
        self.assertTrue(os.path.isdir(self.store.path))


class RecordFormTest(HistoryCase):
    def test_the_file_is_one_json_object_with_the_published_keys(self) -> None:
        self.store.add_grant(grant(1, "interactive"))
        self.store.add_run("test", 12)
        with open(self.store.path, encoding="utf-8") as handle:
            data = json.load(handle)
        self.assertEqual(
            data,
            {
                "grants": [
                    {"at": 1001, "class": "interactive", "project": "project-1", "session": "session-1", "arrived": 901}
                ],
                "runs": {"test": [12]},
            },
        )
        self.assertEqual(set(data), {protocol.HISTORY_GRANTS, protocol.HISTORY_RUNS})
        self.assertEqual(set(data["grants"][0]), set(protocol.GRANT_KEYS))


if __name__ == "__main__":
    unittest.main()
