"""Starting a sweep in a child of its own, which the client does not wait for.

A client starts its sweep after its first output, and goes on at once: the sweep may be slow, since
its tools may hang for their timeouts, and it must never delay a ticket's line, a slot or a command.
So the sweep is the `sweep` verb run in a new process, with a non-blocking try of the sweep lock, in a
session and a process group of its own so that a signal to the client's group does not reach it, and
with no stream and no descriptor of the client's, so that a caller who waits for the client's output
to end is not kept waiting for the sweep, and no slot or ticket flock is held by it.

The child runs as `python -I -c BOOT`, as the wrapper does: isolated, with the package's directory put
on the path by hand. A child that cannot be started is no failure of the client's: it is the sweep
that does not run, and the next client call starts another.

A run's client lives as long as its command does, so a child that has ended would stay in the process
table, defunct, for that long. A thread of the client that does nothing but wait for the child reaps
it at once. The thread is a daemon, so a client that ends before its sweep does is not kept by it, and
the sweep, in a session of its own, goes on.

A start is noted in the sweep log with the process id of the child, once the child is running. The
note is for a person who wonders what sweeps ran, and for a test, which has no other way to find a
sweep that outlives the client that started it.
"""

from __future__ import annotations

import logging
import subprocess
import sys
import threading
from typing import List, Mapping, Protocol

from broker import protocol, wrapper
from broker.clock import Clock, SystemClock
from broker.logs import SweepLog
from broker.stateroot import Root

logger = logging.getLogger(__name__)

# What `python -I -c` runs: the package's directory, which the client puts first in the arguments,
# goes on the path, no bytecode is written beside the sources, and the dispatcher's entry reads the
# verb and its option from what follows.
BOOT = (
    "import sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv.pop(1)); "
    "from broker.dispatcher import entry; sys.exit(entry())"
)


class SweepStarter(Protocol):
    """What the dispatcher is given to start a client's sweep with."""

    def start(self, root: Root, environ: Mapping[str, str]) -> None:
        """Starts a sweep of the state root, in the environment the client has; never raises."""
        ...


class NoSweep:
    """A starter that starts nothing, for a client that is not to sweep."""

    def start(self, root: Root, environ: Mapping[str, str]) -> None:
        return None


class DetachedSweep:
    """The real starter. `children` holds the processes it started that may still run; each is reaped
    by a thread of its own when it ends, and the client never waits for one."""

    def __init__(self, python: str = sys.executable, clock: Clock = SystemClock()) -> None:
        self.python = python
        self.children: List["subprocess.Popen[bytes]"] = []
        self._clock = clock

    def start(self, root: Root, environ: Mapping[str, str]) -> None:
        self.children = [child for child in self.children if child.poll() is None]
        environment = dict(environ)
        environment[protocol.STATE_ROOT_SETTING] = root.path
        argv = [
            self.python,
            "-I",
            "-c",
            BOOT,
            wrapper.PACKAGE_PARENT,
            protocol.VERB_SWEEP,
            protocol.SWEEP_NO_WAIT_OPTION,
        ]
        try:
            child = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=environment,
                close_fds=True,
                start_new_session=True,
            )
        except OSError as err:
            logger.debug("[STARTER] cannot start the sweep: %s", err.strerror or err)
            return
        self.children.append(child)
        try:
            threading.Thread(target=child.wait, name="sweep-reaper", daemon=True).start()
        except RuntimeError as err:  # no thread to be had: the child is reaped when the client ends, or at its next start
            logger.debug("[STARTER] cannot reap the sweep as it ends: %s", err)
        SweepLog(root.state_dir).note(self._clock.now(), protocol.EVENT_STARTED, f"{protocol.DETAIL_PID}{child.pid}")
