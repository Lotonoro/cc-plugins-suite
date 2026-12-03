"""The dispatcher: the client's one entry point, and the one reader of its environment.

Every verb enters here. The dispatcher reads the command line, then the environment, opens the
state root through the open step and hands the verb what it needs, and turns a refusal into a line
on stderr and an exit status. The modules below it read no environment, so a test of any of them
runs with none, and a new rule about an environment variable is an edit to this module alone.

`main` is handed the environment as a mapping, and `entry` is the one place the process's own is
read. A variable set to nothing counts as unset, as the shell's `${name:-default}` counts it.

A run belongs to the session the environment names (`CLAUDE_CODE_SESSION_ID`), and with none it
belongs to the session of its parent process, so the runs one parent starts are one session.

A client that sets `SIM_LOCK_FILE` says which family it believes it is on, and a state root that
names another family runs nothing. Any other `SIM_LOCK_*` variable is a knob of `sim-lock.sh` that
the broker does not read, and a line says so. The configure verb takes the family as an option and
reads no state root, so for it `SIM_LOCK_FILE` is one more knob that is ignored.

A command line that is wrong is refused before the environment is read, and an unexpected failure
is not caught here: it ends the process with its traceback, which is how a bug should look.
"""

from __future__ import annotations

import argparse
import os
import pwd
import sys
from dataclasses import dataclass
from functools import partial
from typing import Callable, Mapping, NoReturn, Optional, Sequence, TextIO, Tuple

from broker import protocol
from broker.clock import Clock, SystemClock
from broker.configure import Settings, configure
from broker.devicetools import DeviceTool
from broker.emulators import Emulators
from broker.errors import BrokerError, UsageError
from broker.machine import Machine, MachineAdapter
from broker.project import project_of
from broker.runner import Handoff, metered_run
from broker.scratch import Scratch
from broker.simctl import Simctl
from broker.starter import DetachedSweep, NoSweep, SweepStarter
from broker.stateroot import Root, open_root
from broker.status import status
from broker.sweep import LeaseSource, NoLeases, Sweep
from broker.tickets import Applicant
from broker.waiter import Waiter

USAGE = f"""\
usage: broker run [--] COMMAND [ARGUMENT...]
       broker configure [--family PATH] [--shared] [--max-runs N] [--slots N]
                        [--settle-seconds N] [--min-idle-percent N] [--lease-cap-seconds N]
       broker status [--json]
       broker sweep [--no-wait]
       broker help

  run        wait for a simulator run slot, run COMMAND under it, and exit with its status
  configure  write the state root's whole configuration from these options and the defaults,
             then read it back and try its lock files
  status     print the state root's slots, the queue of waiting runs, the load and the last
             admission decision; with --json, one JSON object that says the same
  sweep      delete the devices of runs that are over, and retire their tickets, waiting up to
             {protocol.SWEEP_WAIT_SECONDS}s for a sweep that is running; with --no-wait, skip at once instead. Exits 0
             when every step finished, {protocol.EXIT_SWEEP} plus 1 (a listing failed), 2 (a deletion did not
             happen) and 4 (a record or directory stayed) for those that did not, and
             {protocol.EXIT_SWEEP_NOT_RUN} when another sweep held the lock and none ran

The state root is the directory that {protocol.STATE_ROOT_SETTING} names, and by default
~/{os.path.join(*protocol.DEFAULT_ROOT_PARTS)}. A run and a status start a sweep of their own
once they have printed, which neither waits for.
"""


@dataclass(frozen=True)
class Request:
    """A command line, parsed: the verb, and what the verb was given."""

    verb: str
    command: Tuple[str, ...] = ()
    settings: Settings = Settings()
    as_json: bool = False
    wait: bool = True  # the sweep verb: wait for a running sweep, or skip


@dataclass(frozen=True)
class Environment:
    """What the dispatcher read: the state root, the family and the session the client was given,
    and what it ignores."""

    state_root: str
    family: Optional[str]
    session: Optional[str]
    ignored: Tuple[str, ...]


@dataclass(frozen=True)
class DeviceKit:
    """What the dispatcher is handed for the devices of a run: where its scratch directories are made,
    the tools whose devices a sweep lists and deletes, where it reads the leases, and how a client
    starts its sweep. A kit given only a scratch directory sweeps nothing and starts no sweep."""

    scratch: Scratch
    tools: Sequence[DeviceTool] = ()
    leases: LeaseSource = NoLeases()
    starter: SweepStarter = NoSweep()


class _OptionParser(argparse.ArgumentParser):
    """An argument parser whose refusals are usage errors, so it never exits the process itself."""

    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def main(
    argv: Sequence[str],
    environ: Mapping[str, str],
    out: TextIO,
    err: TextIO,
    machine: MachineAdapter,
    clock: Clock,
    kit: DeviceKit,
) -> int:
    """Runs one verb and returns the process's exit status."""
    try:
        request = _parse(argv)
        if request.verb == protocol.VERB_HELP:
            out.write(USAGE)
            return 0
        return _dispatch(request, environ, out, err, machine, clock, kit)
    except UsageError as error:
        err.write(protocol.MESSAGE_PREFIX + str(error) + "\n" + USAGE)
        return error.exit_code
    except BrokerError as error:
        err.write(protocol.MESSAGE_PREFIX + str(error) + "\n")
        return error.exit_code


def entry() -> int:
    """The process's entry: its own environment and streams, the real machine, clock and devices."""
    kit = DeviceKit(Scratch(), (Emulators(), Simctl()), NoLeases(), DetachedSweep())
    return main(sys.argv[1:], os.environ, sys.stdout, sys.stderr, Machine(), SystemClock(), kit)


def _parse(argv: Sequence[str]) -> Request:
    if not argv:
        raise UsageError("no verb given")
    verb, arguments = argv[0], list(argv[1:])
    if verb == protocol.VERB_HELP or verb in protocol.HELP_FLAGS:
        return Request(protocol.VERB_HELP)
    if verb == protocol.VERB_RUN:
        if arguments[:1] == ["--"]:
            arguments = arguments[1:]
        if not arguments:
            raise UsageError("run needs a command")
        return Request(verb, command=tuple(arguments))
    if verb == protocol.VERB_STATUS:
        if arguments not in ([], [protocol.STATUS_JSON_OPTION]):
            raise UsageError(f"status takes no argument but {protocol.STATUS_JSON_OPTION}")
        return Request(verb, as_json=bool(arguments))
    if verb == protocol.VERB_SWEEP:
        if arguments not in ([], [protocol.SWEEP_NO_WAIT_OPTION]):
            raise UsageError(f"sweep takes no argument but {protocol.SWEEP_NO_WAIT_OPTION}")
        return Request(verb, wait=not arguments)
    if verb == protocol.VERB_CONFIGURE:
        return Request(verb, settings=_settings(arguments))
    raise UsageError(f"unknown verb {verb!r}")


def _settings(arguments: Sequence[str]) -> Settings:
    """The configure verb's options, one per setting, named as the configuration names them."""
    parser = _OptionParser(add_help=False, allow_abbrev=False)
    for key in protocol.CONFIG_KEYS:
        flag = "--" + key.replace("_", "-")
        if key == protocol.KEY_SHARED:
            parser.add_argument(flag, dest=key, action="store_true", default=None)
        elif key == protocol.KEY_FAMILY:
            parser.add_argument(flag, dest=key)
        else:
            parser.add_argument(flag, dest=key, type=int)
    return Settings(**vars(parser.parse_args(arguments)))


def _dispatch(
    request: Request,
    environ: Mapping[str, str],
    out: TextIO,
    err: TextIO,
    machine: MachineAdapter,
    clock: Clock,
    kit: DeviceKit,
) -> int:
    configuring = request.verb == protocol.VERB_CONFIGURE
    environment = _read(environ, takes_family=not configuring)
    if environment.ignored:
        names = ", ".join(environment.ignored)
        err.write(protocol.LINE_IGNORED.format(names=names) + "\n")
    cores = machine.cores()
    if configuring:
        configure(environment.state_root, request.settings, cores, out)
        return 0
    root = open_root(environment.state_root, cores, environment.family)
    if request.verb == protocol.VERB_SWEEP:
        return _sweep(root, request.wait, err, clock, kit)
    if request.verb == protocol.VERB_STATUS:
        status(root, out, machine, clock, request.as_json)
        kit.starter.start(root, environ)
        return 0
    session = environment.session or str(os.getppid())
    handoff = Handoff(environ, kit.scratch)
    sweep_started = partial(kit.starter.start, root, environ)
    return _run(root, request.command, _working_directory(environ), session, err, machine, clock, handoff, sweep_started)


def _read(environ: Mapping[str, str], takes_family: bool) -> Environment:
    """The environment's part in a verb: the root, the family the verb takes, the session the run
    belongs to, and the knobs it ignores."""
    setting = _value(environ, protocol.STATE_ROOT_SETTING)
    state_root = os.path.abspath(setting or _default_root(environ))
    family = _value(environ, protocol.FAMILY_VARIABLE) if takes_family else None
    ignored = sorted(
        name
        for name, value in environ.items()
        if value
        and name.startswith(protocol.IGNORED_VARIABLE_PREFIX)
        and not (takes_family and name == protocol.FAMILY_VARIABLE)
    )
    return Environment(state_root, family, _value(environ, protocol.SESSION_VARIABLE), tuple(ignored))


def _value(environ: Mapping[str, str], name: str) -> Optional[str]:
    return environ.get(name) or None


def _default_root(environ: Mapping[str, str]) -> str:
    home = _value(environ, protocol.HOME_VARIABLE) or pwd.getpwuid(os.getuid()).pw_dir
    return os.path.join(home, *protocol.DEFAULT_ROOT_PARTS)


def _working_directory(environ: Mapping[str, str]) -> str:
    """The directory a run records as its own: `$PWD` when it names the current directory.

    `sim-lock.sh` records its shell's `$PWD`, which keeps the symlinks the caller went through,
    where `os.getcwd()` resolves them. A shell trusts `$PWD` only when it is an absolute path to
    the directory it is in, and so does this; any other `$PWD` is stale, and the current directory
    stands in.
    """
    current = os.getcwd()
    named = _value(environ, protocol.PWD_VARIABLE)
    if named is not None and os.path.isabs(named):
        try:
            if os.path.samefile(named, current):
                return named
        except OSError:
            pass  # the path is not there or cannot be read: it names no directory
    return current


def _sweep(root: Root, wait: bool, err: TextIO, clock: Clock, kit: DeviceKit) -> int:
    """Sweeps the root once, waiting for a sweep that runs or not, and says on stderr what it left."""
    outcome = Sweep(root, clock, kit.tools, kit.leases, kit.scratch.parent).run(protocol.SWEEP_WAIT_SECONDS if wait else 0)
    for note in outcome.notes:
        err.write(f"{protocol.MESSAGE_PREFIX}sweep: {note}\n")
    return outcome.code


def _run(
    root: Root,
    command: Sequence[str],
    directory: str,
    session: str,
    err: TextIO,
    machine: MachineAdapter,
    clock: Clock,
    handoff: Handoff,
    sweep_started: Callable[[], None],
) -> int:
    """Waits for a slot as a batch run of kind `test`, which is what the `run` verb makes of a command.

    `sweep_started` starts the run's sweep once its first attempt is over and what it prints is out.
    """
    waiter = Waiter(root.leaf(machine, clock), clock, err, notice=root.notice(), after_first_attempt=sweep_started)
    applicant = Applicant(
        pid=os.getpid(),
        cwd=directory,
        command=command,
        session=session,
        project=project_of(directory),
        klass=protocol.CLASS_BATCH,
        kind=protocol.KIND_TEST,
    )
    return metered_run(waiter, applicant, handoff=handoff)


if __name__ == "__main__":
    sys.exit(entry())
