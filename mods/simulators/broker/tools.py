"""The tool boundary: runs an external command with a timeout and leaves no child behind.

The one place the broker runs a tool and keeps its answer. A call ends in one of three ways: the
tool finishes (`Finished`, with its status and what it printed), it outlasts the timeout
(`Outlasted`), or it cannot be run at all (`Unrunnable`, with the operating system's reason). A
tool that outlasts the timeout is killed with its whole process group and reaped, so a call never
leaves a child or a grandchild behind, and each call starts in a session of its own with no stdin.
"""

from __future__ import annotations

import logging
import os
import signal
import subprocess
from dataclasses import dataclass
from typing import Sequence, Union

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Finished:
    """The tool ended: its status, which is negative when a signal killed it, and what it printed."""

    status: int
    out: str
    err: str


@dataclass(frozen=True)
class Outlasted:
    """The tool did not finish within `seconds`, and was killed and reaped."""

    seconds: int


@dataclass(frozen=True)
class Unrunnable:
    """The tool could not be started: the operating system's reason, as `strerror` words it."""

    reason: str


Result = Union[Finished, Outlasted, Unrunnable]


def _kill_group(child: "subprocess.Popen[bytes]") -> None:
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        # The group is gone, or on macOS holds only the unreaped leader, which refuses with EPERM.
        pass


def stop(child: "subprocess.Popen[bytes]") -> None:
    """Kills the child's group if it still runs, reaps the child and closes its pipes."""
    if child.poll() is None:
        _kill_group(child)
        child.wait()
    for pipe in (child.stdout, child.stderr):
        if pipe is not None:
            pipe.close()


def run(argv: Sequence[str], timeout_seconds: int) -> Result:
    """Runs `argv` and returns how the call ended, within `timeout_seconds` or by being killed."""
    try:
        child = subprocess.Popen(
            list(argv),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as err:
        logger.debug("[TOOLS] cannot run %s: %s", argv[0], err.strerror or err)
        return Unrunnable(err.strerror or str(err))
    try:
        out, err = child.communicate(timeout=timeout_seconds)
    except subprocess.TimeoutExpired:
        logger.debug("[TOOLS] %s outlasted %ss and was killed", argv[0], timeout_seconds)
        # The child is not reaped yet, so its group id is still its own, whether it runs or has
        # ended and left a grandchild holding its streams open.
        _kill_group(child)
        return Outlasted(timeout_seconds)
    finally:
        stop(child)
    return Finished(child.returncode, out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace"))
