"""The history: the latest grants and the latest run lengths, one record in the state directory.

The order reads the grants, to give each project and session its turn, and the estimates read the
lengths of the runs of each kind. The leaf writes both under the gate, the grant when a ticket is
granted and the length when its run ends, and every reader reads under the gate too, so none sees a
half-written record. It is written whole, under a temporary name that is then renamed into place.

The history only advises: a run starts without it. A file that is not JSON, or not a history, is read
as an empty one that says why, so it stops no run and no status; the next grant or run length that
is written replaces it whole. A file that cannot be opened is a `StateError`, as every record's is.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Dict, Mapping, Optional, Tuple

from broker import protocol
from broker.errors import StateError
from broker.files import write_whole
from broker.forms import is_whole
from broker.policy import Grant

logger = logging.getLogger(__name__)

NOT_JSON = "is not JSON"
NOT_A_HISTORY = "is not a history record"


@dataclass(frozen=True)
class History:
    """The grants, oldest first, and the lengths of the runs of each kind, oldest first.

    `unreadable` is why the file could not be read, when it could not and this is the empty history
    read in its place; the clause that follows the name of the file.
    """

    grants: Tuple[Grant, ...]
    runs: Mapping[str, Tuple[int, ...]]
    unreadable: Optional[str] = None


def _unreadable(path: str, reason: str) -> History:
    logger.debug("[HISTORY] %s %s: read as empty", path, reason)
    return History(grants=(), runs={}, unreadable=reason)


class HistoryStore:
    def __init__(self, state_dir: str) -> None:
        self.state_dir = state_dir

    @property
    def path(self) -> str:
        return os.path.join(self.state_dir, protocol.HISTORY_FILE)

    def read(self) -> History:
        """The history, empty when none was written yet or when the file is not one. The caller
        holds the gate."""
        try:
            with open(self.path, "rb") as handle:
                raw = handle.read()
        except FileNotFoundError:
            return History(grants=(), runs={})
        except OSError as err:
            raise StateError(f"cannot read {self.path}: {err.strerror or err}") from err
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError:  # UnicodeDecodeError and json.JSONDecodeError are both ValueErrors
            return _unreadable(self.path, NOT_JSON)
        history = self._history(data)
        return history if history is not None else _unreadable(self.path, NOT_A_HISTORY)

    def _history(self, data: object) -> Optional[History]:
        """The history `data` is, or None when it is not one."""
        if not isinstance(data, dict) or set(data) != {protocol.HISTORY_GRANTS, protocol.HISTORY_RUNS}:
            return None
        grants_data = data[protocol.HISTORY_GRANTS]
        runs_data = data[protocol.HISTORY_RUNS]
        if not isinstance(grants_data, list) or not isinstance(runs_data, dict):
            return None
        grants = []
        for item in grants_data:
            well_formed = (
                isinstance(item, dict)
                and set(item) == set(protocol.GRANT_KEYS)
                and item[protocol.GRANT_CLASS] in protocol.CLASSES
                and isinstance(item[protocol.GRANT_PROJECT], str)
                and isinstance(item[protocol.GRANT_SESSION], str)
                and is_whole(item[protocol.GRANT_AT])
                and is_whole(item[protocol.GRANT_ARRIVED])
            )
            if not well_formed:
                return None
            grants.append(
                Grant(
                    at=item[protocol.GRANT_AT],
                    klass=item[protocol.GRANT_CLASS],
                    project=item[protocol.GRANT_PROJECT],
                    session=item[protocol.GRANT_SESSION],
                    arrived=item[protocol.GRANT_ARRIVED],
                )
            )
        runs: Dict[str, Tuple[int, ...]] = {}
        for kind, lengths in runs_data.items():
            if not isinstance(lengths, list) or not all(is_whole(n) and n >= 0 for n in lengths):
                return None
            runs[kind] = tuple(lengths)
        return History(grants=tuple(grants), runs=runs)

    def add_grant(self, grant: Grant) -> None:
        """Adds a grant, and keeps the latest `HISTORY_GRANTS_KEPT`. The caller holds the gate."""
        history = self.read()
        self._write(History((*history.grants, grant)[-protocol.HISTORY_GRANTS_KEPT :], history.runs))

    def add_run(self, kind: str, seconds: int) -> None:
        """Adds the length of a run of `kind`, and keeps the latest `HISTORY_RUNS_KEPT` of the kind.

        A length below zero, which a clock set back gives, is kept as 0. The caller holds the gate.
        """
        history = self.read()
        runs = dict(history.runs)
        runs[kind] = (*runs.get(kind, ()), max(0, seconds))[-protocol.HISTORY_RUNS_KEPT :]
        self._write(History(history.grants, runs))

    def _write(self, history: History) -> None:
        text = (
            json.dumps(
                {
                    protocol.HISTORY_GRANTS: [
                        {
                            protocol.GRANT_AT: grant.at,
                            protocol.GRANT_CLASS: grant.klass,
                            protocol.GRANT_PROJECT: grant.project,
                            protocol.GRANT_SESSION: grant.session,
                            protocol.GRANT_ARRIVED: grant.arrived,
                        }
                        for grant in history.grants
                    ],
                    protocol.HISTORY_RUNS: {kind: list(lengths) for kind, lengths in history.runs.items()},
                }
            )
            + "\n"
        )
        try:
            write_whole(self.path, text)
        except OSError as err:
            raise StateError(f"cannot write {self.path}: {err.strerror or err}") from err
