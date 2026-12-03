"""A ticket's scratch directory: made by the client for a run, removed by the sweep.

The directory is where a skill keeps what its device needs beside it, such as an emulator's virtual
device and console socket, and it is the ticket's own, so the sweep that finds a dead ticket's
device finds this too. Where it is, and whether a path is one the sweep may remove, is `broker.devices`'
answer; this module only makes and removes the directory.
"""

from __future__ import annotations

import logging
import os
import shutil

from broker import devices, protocol
from broker.errors import ScratchError

logger = logging.getLogger(__name__)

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

    def remove(self, path: str) -> None:
        """Removes the directory at `path` and all that is in it; one that is not there is no error.

        A link in its place is refused and left, with what it leads to: only a real directory is
        the ticket's.
        """
        if os.path.islink(path):
            raise ScratchError(f"{path} is a link, not the scratch directory it should be, and is left")
        try:
            shutil.rmtree(path)
        except FileNotFoundError:
            logger.debug("[SCRATCH] %s is already gone", path)
        except OSError as err:
            raise ScratchError(f"cannot remove the scratch directory {path}: {err.strerror or err}") from err
