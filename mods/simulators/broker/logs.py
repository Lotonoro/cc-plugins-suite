"""The sweep's two logs: what each deletion came to, and why a sweep stopped or left something.

Each is a file of JSON objects, one to a line, in the state directory, and keeps its latest lines
only. A sweep writes them while it holds the sweep lock, so no two writers meet. A line is added by
replacing the whole file, so a reader sees the log before a line or after it and never half of one.
A log that cannot be written or read is passed over and never raised: the sweep's work is the
deletion, and a log that fails must not stop it or fail a command.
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
        try:
            lines = self.read()[-(self._kept - 1) :] if self._kept > 1 else []
            files.write_whole(self.path, "".join(f"{line}\n" for line in [*lines, json.dumps(entry)]))
        except OSError as err:
            logger.debug("[LOGS] cannot write %s: %s", self.path, err)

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
    """Every deletion the broker started: when, which device of which tool, why and how it ended."""

    def __init__(self, state_dir: str, kept: int = protocol.DELETION_LOG_KEPT) -> None:
        self._lines = _Lines(state_dir, protocol.DELETION_LOG_FILE, kept)

    @property
    def path(self) -> str:
        return self._lines.path

    def record(self, at: int, tool: str, device: str, reason: str, result: str, detail: Optional[str]) -> None:
        """Logs one deletion, with what the tool said when it did not end well, and None otherwise."""
        self._lines.add(
            {
                protocol.LOG_AT: at,
                protocol.LOG_ACTION: protocol.ACTION_DELETE,
                protocol.LOG_RESULT: result,
                protocol.LOG_TOOL: tool,
                protocol.LOG_DEVICE: device,
                protocol.LOG_REASON: reason,
                protocol.LOG_DETAIL: detail,
            }
        )

    def last_result(self, device: str) -> Optional[str]:
        """How the latest logged deletion of the device ended, or None when none is logged or readable."""
        try:
            lines = self._lines.read()
        except OSError as err:
            logger.debug("[LOGS] cannot read %s: %s", self.path, err)
            return None
        for line in reversed(lines):
            entry = _object(line)
            if (
                entry is not None
                and entry.get(protocol.LOG_ACTION) == protocol.ACTION_DELETE
                and entry.get(protocol.LOG_DEVICE) == device
                and isinstance(entry.get(protocol.LOG_RESULT), str)
            ):
                return str(entry[protocol.LOG_RESULT])
        return None


class SweepLog:
    """What stopped a sweep or left something it meant to end, in a sentence for a reader."""

    def __init__(self, state_dir: str, kept: int = protocol.SWEEP_LOG_KEPT) -> None:
        self._lines = _Lines(state_dir, protocol.SWEEP_LOG_FILE, kept)

    @property
    def path(self) -> str:
        return self._lines.path

    def note(self, at: int, event: str, detail: str) -> None:
        self._lines.add({protocol.LOG_AT: at, protocol.LOG_EVENT: event, protocol.LOG_DETAIL: detail})
