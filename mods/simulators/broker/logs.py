"""The sweep's two logs: what each deletion came to, and what a sweep or the start of one has to say.

Each is a file of JSON objects, one to a line, in the state directory, and keeps its latest lines
only. A line is added at the end of the file in one write while the log has room, so writers that
meet, a sweep and the clients that start one, lose no line; once the log is full the file is
replaced whole, without its oldest line, which a line added at that moment may not survive: the logs
are for diagnosis, and a lost line there costs nothing a sweep needs. A log that cannot be written
or read is passed over and never raised: the sweep's work is the deletion, and a log that fails must
not stop it or fail a command.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any, Dict, List, Optional

from broker import files, protocol

logger = logging.getLogger(__name__)


class _Lines:
    """A file of JSON objects, one to a line, of which the latest `kept` are kept."""

    def __init__(self, state_dir: str, name: str, kept: int) -> None:
        self.path = os.path.join(state_dir, name)
        self._kept = kept

    def add(self, entry: Dict[str, Any]) -> None:
        """Adds the entry as the last line and drops the oldest lines beyond the number kept."""
        line = json.dumps(entry) + "\n"
        try:
            lines = self.read()
            if len(lines) < self._kept:
                self._append(line)
            else:
                kept = lines[max(len(lines) - (self._kept - 1), 0) :]
                files.write_whole(self.path, "".join(f"{text}\n" for text in kept) + line)
        except OSError as err:
            logger.debug("[LOGS] cannot write %s: %s", self.path, err)

    def _append(self, line: str) -> None:
        """Writes the line at the end of the file, which is made when it is missing, as one write."""
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        fd = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o666)
        try:
            data = line.encode("utf-8")
            while data:
                data = data[os.write(fd, data) :]
        finally:
            os.close(fd)

    def read(self) -> List[str]:
        """The lines in the order written; none when there is no file yet. Raises OSError otherwise."""
        try:
            with open(self.path, encoding="utf-8", errors="replace") as handle:
                text = handle.read()
        except FileNotFoundError:
            return []
        return [line for line in text.split("\n") if line]


def _object(line: str) -> Optional[Dict[str, Any]]:
    try:
        entry = json.loads(line)
    except ValueError:
        return None
    return entry if isinstance(entry, dict) else None


class DeletionLog:
    """Every deletion and every shutdown the broker started: when, which device of which tool, why and how it
    ended. A line says which of the two it is by its action; a line of any other action is passed over in reading."""

    def __init__(self, state_dir: str, kept: int = protocol.DELETION_LOG_KEPT) -> None:
        self._lines = _Lines(state_dir, protocol.DELETION_LOG_FILE, kept)

    @property
    def path(self) -> str:
        return self._lines.path

    def record(
        self,
        at: int,
        tool: str,
        device: str,
        reason: str,
        result: str,
        detail: Optional[str],
        action: str = protocol.ACTION_DELETE,
    ) -> None:
        """Logs one deletion, or one shutdown, with what the tool said when it did not end well, and None otherwise."""
        self._lines.add(
            {
                protocol.LOG_AT: at,
                protocol.LOG_ACTION: action,
                protocol.LOG_RESULT: result,
                protocol.LOG_TOOL: tool,
                protocol.LOG_DEVICE: device,
                protocol.LOG_REASON: reason,
                protocol.LOG_DETAIL: detail,
            }
        )

    def last_result(self, device: str, action: str = protocol.ACTION_DELETE) -> Optional[str]:
        """How the latest logged deletion, or shutdown, of the device ended, or None when none is logged or readable."""
        try:
            lines = self._lines.read()
        except OSError as err:
            logger.debug("[LOGS] cannot read %s: %s", self.path, err)
            return None
        for line in reversed(lines):
            entry = _object(line)
            if (
                entry is not None
                and entry.get(protocol.LOG_ACTION) == action
                and entry.get(protocol.LOG_DEVICE) == device
                and isinstance(entry.get(protocol.LOG_RESULT), str)
            ):
                return str(entry[protocol.LOG_RESULT])
        return None


class SweepLog:
    """The start of a sweep, with its process id, and what stopped a sweep or left something it meant to
    end, in a sentence for a reader."""

    def __init__(self, state_dir: str, kept: int = protocol.SWEEP_LOG_KEPT) -> None:
        self._lines = _Lines(state_dir, protocol.SWEEP_LOG_FILE, kept)

    @property
    def path(self) -> str:
        return self._lines.path

    def note(self, at: int, event: str, detail: str) -> None:
        self._lines.add({protocol.LOG_AT: at, protocol.LOG_EVENT: event, protocol.LOG_DETAIL: detail})
