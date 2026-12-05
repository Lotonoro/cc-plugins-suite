"""The places: what a call that gave up leaves behind, for the ticket of the call that is run again to take.

A ticket arrives when it is made, and a call that its caller runs again at each of its wait limits makes a new ticket
each time. Such a run would never be old enough to age, and would lose the turn its first ticket had won. So a call
that gives up keeps a place: the session, the project, the class and the kind of its ticket, the ticket's `arrived`,
and the second the place is kept to. A ticket made while a live place has its session, project, class and kind takes
the `arrived` of the place, and the place is gone: the order and the history read that arrival as they read any
ticket's. `PROTOCOL.md`'s "A kept place" states the rules; this module is the file they are kept in.

The places are one JSON object in the state directory. Whoever keeps a place or takes one reads the file and writes it
whole, under the gate, and every ticket that is made reads it there. A place is live before its `until` and not at it
or after it. A write leaves out the places that are not live, and a place that is not live is taken by no ticket
whether or not it has been left out, so no sweep has anything to clear.

The places only advise: a run starts without them. A file that is not JSON, or not of this form, is read as no places,
so it stops no run; the next write replaces it whole. A file that cannot be opened or written is a `StateError`, which
the leaf and the waiter say in a line and go on from, so that no call is stopped by it.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

from broker import protocol
from broker.errors import StateError
from broker.files import write_whole
from broker.forms import is_whole

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Place:
    """A kept place: the four that a ticket must have to take it, the arrival it gives and the second it is kept to."""

    session: str
    project: str
    klass: str
    kind: str
    arrived: int
    until: int

    def live(self, now: int) -> bool:
        """Whether the place can be taken at `now`: before its `until`, and not at it or after it."""
        return now < self.until

    def is_of(self, session: str, project: str, klass: str, kind: str) -> bool:
        """Whether the place has the session, the project, the class and the kind."""
        return (self.session, self.project, self.klass, self.kind) == (session, project, klass, kind)


class PlaceStore:
    """The places of a state directory. The caller holds the family's gate around every call."""

    def __init__(self, state_dir: str) -> None:
        self.state_dir = state_dir

    @property
    def path(self) -> str:
        return os.path.join(self.state_dir, protocol.PLACES_FILE)

    def read(self) -> Tuple[Place, ...]:
        """The places the file holds, in the order they were kept: none when there is no file, and none when the file
        is not one of places."""
        try:
            with open(self.path, "rb") as handle:
                raw = handle.read()
        except FileNotFoundError:
            return ()
        except OSError as err:
            raise StateError(f"cannot read {self.path}: {err.strerror or err}") from err
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError:  # UnicodeDecodeError and json.JSONDecodeError are both ValueErrors
            logger.debug("[PLACES] %s is not JSON: read as no places", self.path)
            return ()
        places = self._places(data)
        if places is None:
            logger.debug("[PLACES] %s is not a record of places: read as no places", self.path)
            return ()
        return places

    def _places(self, data: object) -> Optional[Tuple[Place, ...]]:
        """The places `data` is, or None when it is not a record of places."""
        if not isinstance(data, dict) or set(data) != {protocol.PLACES}:
            return None
        items = data[protocol.PLACES]
        if not isinstance(items, list):
            return None
        places: List[Place] = []
        for item in items:
            well_formed = (
                isinstance(item, dict)
                and set(item) == set(protocol.PLACE_KEYS)
                and isinstance(item[protocol.PLACE_SESSION], str)
                and isinstance(item[protocol.PLACE_PROJECT], str)
                and item[protocol.PLACE_CLASS] in protocol.CLASSES
                and isinstance(item[protocol.PLACE_KIND], str)
                and is_whole(item[protocol.PLACE_ARRIVED])
                and is_whole(item[protocol.PLACE_UNTIL])
            )
            if not well_formed:
                return None
            places.append(
                Place(
                    session=item[protocol.PLACE_SESSION],
                    project=item[protocol.PLACE_PROJECT],
                    klass=item[protocol.PLACE_CLASS],
                    kind=item[protocol.PLACE_KIND],
                    arrived=item[protocol.PLACE_ARRIVED],
                    until=item[protocol.PLACE_UNTIL],
                )
            )
        return tuple(places)

    def take(self, session: str, project: str, klass: str, kind: str, now: int) -> Optional[int]:
        """The arrival of the live place that has the session, the project, the class and the kind, or None.

        Of several that have them, the place with the earliest arrival is taken, and of two with the same, the one kept
        first. The place is taken out of the file, and a write leaves out the places that are not live; a call that
        finds no place writes nothing.
        """
        places = self.read()
        taken: Optional[Place] = None
        for place in places:
            if place.live(now) and place.is_of(session, project, klass, kind):
                if taken is None or place.arrived < taken.arrived:
                    taken = place
        if taken is None:
            return None
        self._write([place for place in places if place is not taken and place.live(now)])
        return taken.arrived

    def keep(self, place: Place, now: int) -> None:
        """Keeps `place` after the places already kept, and leaves out those that are not live at `now`."""
        self._write([*(kept for kept in self.read() if kept.live(now)), place])

    def _write(self, places: Sequence[Place]) -> None:
        text = (
            json.dumps(
                {
                    protocol.PLACES: [
                        {
                            protocol.PLACE_SESSION: place.session,
                            protocol.PLACE_PROJECT: place.project,
                            protocol.PLACE_CLASS: place.klass,
                            protocol.PLACE_KIND: place.kind,
                            protocol.PLACE_ARRIVED: place.arrived,
                            protocol.PLACE_UNTIL: place.until,
                        }
                        for place in places
                    ]
                }
            )
            + "\n"
        )
        try:
            write_whole(self.path, text)
        except OSError as err:
            raise StateError(f"cannot write {self.path}: {err.strerror or err}") from err
