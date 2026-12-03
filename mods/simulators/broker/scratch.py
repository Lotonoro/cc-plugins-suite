"""A ticket's scratch directory: made by the client for a run, removed by the sweep.

The directory is where a skill keeps what its device needs beside it, such as an emulator's virtual
device and console socket, and it is the ticket's own, so the sweep that finds a dead ticket's
device finds this too. Where it is, and whether a path is one the sweep may remove, is `broker.devices`'
answer; this module only makes the directory, and `broker.sweep` is the one place that removes it.
"""

from __future__ import annotations

import os

from broker import devices, protocol
from broker.errors import ScratchError

_MODE = 0o700  # the user's alone: it holds a device's data


class Scratch:
    """The scratch directories of the tickets, which are all in one parent directory."""

    def __init__(self, parent: str = protocol.SCRATCH_PARENT) -> None:
        self.parent = parent

    def path(self, ticket_id: str) -> str:
        return devices.scratch_path(ticket_id, self.parent)

    def make(self, ticket_id: str) -> str:
        """Makes the ticket's directory, and the parent when it is missing, and returns its path.

        A directory that is already there is kept as it is, with what it holds.
        """
        path = self.path(ticket_id)
        try:
            os.makedirs(self.parent, exist_ok=True)
            os.makedirs(path, mode=_MODE, exist_ok=True)
        except OSError as err:
            raise ScratchError(f"cannot make the scratch directory {path}: {err.strerror or err}") from err
        return path
