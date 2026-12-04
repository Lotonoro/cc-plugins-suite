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
import re
import sys
from dataclasses import dataclass
from functools import partial
from typing import Callable, List, Mapping, NoReturn, Optional, Sequence, TextIO, Tuple

from broker import protocol
from broker.attach import Attach, Client
from broker.clock import Clock, SystemClock
from broker.configure import Settings, configure
from broker.devicetools import DeviceTool
from broker.drive import Drive
from broker.emulators import Emulators
from broker.errors import AttachRefused, BrokerError, LeaseCapNotNamed, LeaseNotLive, UsageError
from broker.machine import Machine, MachineAdapter
from broker.project import project_of
from broker.runner import Handoff, RunLimits, metered_run, wait_in_the_queue
from broker.scratch import Scratch
from broker.simctl import Simctl
from broker.starter import DetachedSweep, NoSweep, SweepStarter
from broker.stateroot import Root, open_root
from broker.status import status
from broker.sweep import Sweep
from broker.tickets import Applicant, Ticket
from broker.waiter import Waiter

USAGE = f"""\
usage: broker run [{protocol.WAIT_LIMIT_OPTION} SECONDS] [--] COMMAND [ARGUMENT...]
       broker drive start [{protocol.WAIT_LIMIT_OPTION} SECONDS] [--] COMMAND [ARGUMENT...]
       broker drive attach [{protocol.WAIT_LIMIT_OPTION} SECONDS] DEVICE
       broker drive renew LEASE
       broker drive end LEASE
       broker configure [--family PATH] [--shared] [--max-runs N] [--slots N]
                        [--settle-seconds N] [--min-idle-percent N] [--lease-cap-seconds N]
       broker status [--json]
       broker sweep [--no-wait]
       broker help

  run        wait for a simulator run slot, run COMMAND under it, and exit with its status
  drive      start: wait for a slot as an interactive run, run COMMAND under it and, when it exits 0,
             make the lease of the device it made, and print the device, its scratch directory, the
             lease and its deadline; attach: lease DEVICE, a simulator that exists already, by its
             identifier or its name, once nobody holds it, booting it first under a slot when it is not
             booted, and print the device, its name, the lease and its deadline; renew: move the lease's
             deadline to the lease cap from now and print it; end: make the lease due and sweep, which
             deletes the device of a start's lease and releases an attach's, whose device stays booted
             for {protocol.RELEASE_SECONDS // 60} minutes, waiting up to {protocol.SWEEP_WAIT_SECONDS}s for a sweep
             that is running. LEASE is the name drive start printed, or the identifier drive attach printed.
             renew and end exit {protocol.EXIT_RECLAIMED} when the lease is not live, and end exits
             {protocol.EXIT_NOT_ENDED} when its lease stays. start and attach run nothing and exit
             {protocol.EXIT_CONFIG} on a state root whose configuration does not name
             {protocol.KEY_LEASE_CAP}: run configure first. attach exits {protocol.EXIT_ATTACH_REFUSED} for a
             simulator it refuses (one the broker made, a name that two simulators bear, or none), and
             {protocol.EXIT_ATTACH_HELD} when it gives up waiting for a device that is still held
  configure  write the state root's whole configuration from these options and the defaults,
             then read it back and try its lock files
  status     print the state root's slots, the queue of waiting runs, the load and the last
             admission decision; with --json, one JSON object that says the same
  sweep      delete the devices of runs that are over, and retire their tickets, waiting up to
             {protocol.SWEEP_WAIT_SECONDS}s for a sweep that is running; with --no-wait, skip at once instead. Exits 0
             when every step finished, {protocol.EXIT_SWEEP} plus 1 (a listing failed), 2 (a deletion did not
             happen) and 4 (a record or directory stayed) for those that did not, and
             {protocol.EXIT_SWEEP_NOT_RUN} when another sweep held the lock and none ran

  {protocol.WAIT_LIMIT_OPTION} SECONDS
             the most seconds that run, drive start or drive attach waits for its grant: a whole number from
             {protocol.MIN_WAIT_LIMIT_SECONDS} to {protocol.MAX_WAIT_LIMIT_SECONDS}, which is also the limit without it.
             A wait that runs out ends as the one of {protocol.TIMEOUT_SECONDS} does, exiting {protocol.EXIT_TIMEOUT}
             ({protocol.EXIT_ATTACH_HELD} for an attach whose device is held), with no ticket held and nothing run.
             It bounds the wait and nothing after it: a command that is granted its slot runs to its own limit. It
             comes first, before --, the command or the device, and its number is the next word, as in
             {protocol.WAIT_LIMIT_OPTION} 30 and not {protocol.WAIT_LIMIT_OPTION}=30.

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
    klass: str = protocol.CLASS_BATCH  # the run a command is made into: the run verb's is a batch one of kind test
    kind: str = protocol.KIND_TEST
    action: str = ""  # the drive verb: start, attach, renew or end
    lease: str = ""  # the drive verb's renew and end: the lease's name
    device: str = ""  # the drive verb's attach: the identifier or the name of the simulator
    wait_limit: Optional[int] = None  # the seconds a run, start or attach waits at most, when the line gave a limit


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
    the tools whose devices a sweep lists and deletes, and how a client starts its sweep. A kit given
    only a scratch directory sweeps nothing and starts no sweep. The leases are the state root's own."""

    scratch: Scratch
    tools: Sequence[DeviceTool] = ()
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
        return _refused(err, error)


def _refused(err: TextIO, error: BrokerError) -> int:
    """Says on stderr what a verb refused with, and returns the exit status the refusal has."""
    err.write(protocol.MESSAGE_PREFIX + str(error) + "\n")
    return error.exit_code


def entry() -> int:
    """The process's entry: its own environment and streams, the real machine, clock and devices."""
    kit = DeviceKit(Scratch(), (Emulators(), Simctl()), DetachedSweep())
    return main(sys.argv[1:], os.environ, sys.stdout, sys.stderr, Machine(), SystemClock(), kit)


def _parse(argv: Sequence[str]) -> Request:
    if not argv:
        raise UsageError("no verb given")
    verb, arguments = argv[0], list(argv[1:])
    if verb == protocol.VERB_HELP or verb in protocol.HELP_FLAGS:
        return Request(protocol.VERB_HELP)
    if verb == protocol.VERB_RUN:
        wait_limit, arguments = _wait_limit(arguments)
        if arguments[:1] == ["--"]:
            arguments = arguments[1:]
        if not arguments:
            raise UsageError("run needs a command")
        return Request(verb, command=tuple(arguments), wait_limit=wait_limit)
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
    if verb == protocol.VERB_DRIVE:
        return _drive_request(arguments)
    raise UsageError(f"unknown verb {verb!r}")


def _drive_request(arguments: Sequence[str]) -> Request:
    """The drive verb's command line: start and its command, attach and one simulator, or renew or end
    and one lease's name."""
    if not arguments:
        raise UsageError("drive needs " + ", ".join(protocol.DRIVE_ACTIONS[:-1]) + " or " + protocol.DRIVE_ACTIONS[-1])
    action, rest = arguments[0], list(arguments[1:])
    if action == protocol.DRIVE_START:
        wait_limit, rest = _wait_limit(rest)
        if rest[:1] == ["--"]:
            rest = rest[1:]
        if not rest:
            raise UsageError("drive start needs a command")
        return Request(
            protocol.VERB_DRIVE,
            command=tuple(rest),
            klass=protocol.CLASS_INTERACTIVE,
            kind=protocol.KIND_STARTUP,
            action=action,
            wait_limit=wait_limit,
        )
    if action == protocol.DRIVE_ATTACH:
        wait_limit, rest = _wait_limit(rest)
        if len(rest) != 1 or rest[0].startswith("-"):
            raise UsageError(f"drive {action} takes the identifier or the name of one simulator")
        return Request(
            protocol.VERB_DRIVE,
            klass=protocol.CLASS_INTERACTIVE,
            kind=protocol.KIND_STARTUP,
            action=action,
            device=rest[0],
            wait_limit=wait_limit,
        )
    if action in (protocol.DRIVE_RENEW, protocol.DRIVE_END):
        if len(rest) != 1 or rest[0].startswith("-"):
            raise UsageError(f"drive {action} takes the name of one lease")
        return Request(protocol.VERB_DRIVE, action=action, lease=rest[0])
    raise UsageError(f"unknown drive action {action!r}")


def _wait_limit(arguments: List[str]) -> Tuple[Optional[int], List[str]]:
    """The wait limit that opens a command line, and the rest of the line; None for a line that does not open with one.

    The option is the line's first word, which is the one place it can be told from the command it comes before: a
    word after `--`, or after the first word of the command, is the command's. Its number is a word of its own, so a
    first word that gives it after an equals sign is neither the option nor the command, and is refused with the form
    to write. The number is a whole number of seconds written with the digits 0 to 9, from `MIN_WAIT_LIMIT_SECONDS` to
    `MAX_WAIT_LIMIT_SECONDS`: a sign, a space, a separator, an exponent or digits of another script make a different
    number of it or none, and are refused.
    """
    option = protocol.WAIT_LIMIT_OPTION
    first = arguments[0] if arguments else ""
    if first.startswith(option + "="):
        raise UsageError(
            f"{first!r} is not the form of the option: write {option} SECONDS, with the number as a word of its own"
        )
    if first != option:
        return None, arguments
    if len(arguments) == 1:
        raise UsageError(f"{option} needs a number of seconds")
    value = arguments[1]
    low, high = protocol.MIN_WAIT_LIMIT_SECONDS, protocol.MAX_WAIT_LIMIT_SECONDS
    # The digits are counted before they are read: `int` refuses more than 4300 of them with a ValueError, which is no
    # usage error, and a number of more digits than the most has is out of range whatever they are.
    digits = value.lstrip("0")
    seconds = int(digits or "0") if re.fullmatch("[0-9]+", value) and len(digits) <= len(str(high)) else None
    if seconds is None or not low <= seconds <= high:
        raise UsageError(f"{option} takes a whole number of seconds from {low} to {high}, not {value!r}")
    return seconds, arguments[2:]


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
    drive = Drive(root.leases(clock), clock, root.config.lease_cap_seconds, kit.scratch, out)
    if request.action in (protocol.DRIVE_RENEW, protocol.DRIVE_END):
        return _change_lease(request, drive, root, environ, err, clock, kit)
    if request.action in (protocol.DRIVE_START, protocol.DRIVE_ATTACH) and not root.lease_cap_named:
        raise LeaseCapNotNamed(root.config_path)  # before any ticket: a client of version 1 may use this root
    session = environment.session or str(os.getppid())
    directory = _working_directory(environ)
    sweep_started = partial(kit.starter.start, root, environ)
    if request.action == protocol.DRIVE_ATTACH:
        client = Client(os.getpid(), directory, session, project_of(directory))
        return _attach(request, root, client, out, err, machine, clock, kit, sweep_started)
    handoff = Handoff(environ, kit.scratch)
    lease_made = drive.started if request.action == protocol.DRIVE_START else None
    return _run(request, root, directory, session, err, machine, clock, handoff, sweep_started, lease_made)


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


def _sweep(root: Root, wait: bool, err: TextIO, clock: Clock, kit: DeviceKit, ended: Optional[str] = None) -> int:
    """Sweeps the root once, waiting for a sweep that runs or not, and says on stderr what it left.

    `ended` is the device whose lease `drive end` has just made due, which the sweep gives its own reason.
    """
    outcome = Sweep(root, clock, kit.tools, root.leases(clock), kit.scratch.parent).run(
        protocol.SWEEP_WAIT_SECONDS if wait else 0, ended
    )
    for note in outcome.notes:
        err.write(f"{protocol.MESSAGE_PREFIX}sweep: {note}\n")
    return outcome.code


def _change_lease(
    request: Request, drive: Drive, root: Root, environ: Mapping[str, str], err: TextIO, clock: Clock, kit: DeviceKit
) -> int:
    """`drive renew` and `drive end`, which wait for no slot: a lease holds none.

    A renewal, and a call that is refused because the lease is not live, start a sweep once what they
    printed is out, as every client call does. An end runs a sweep of its own, which waits for the
    sweep lock and gives its lease's device its own reason; it starts none after it.
    """
    try:
        if request.action == protocol.DRIVE_END:
            drive.end(request.lease, partial(_sweep, root, True, err, clock, kit))
            return 0
        drive.renew(request.lease)
        code = 0
    except LeaseNotLive as refusal:
        code = _refused(err, refusal)
    kit.starter.start(root, environ)
    return code


def _run(
    request: Request,
    root: Root,
    directory: str,
    session: str,
    err: TextIO,
    machine: MachineAdapter,
    clock: Clock,
    handoff: Handoff,
    sweep_started: Callable[[], None],
    after: Optional[Callable[[Ticket, int], None]],
) -> int:
    """Waits for a slot as the run the request makes of its command, and runs the command under it.

    That run is a batch one of kind `test` for the `run` verb, and an interactive one of kind `startup`
    for `drive start`, whose `after` makes the lease. `sweep_started` starts the run's sweep once its
    first attempt is over and what it prints is out.
    """
    waiter = Waiter(
        root.leaf(machine, clock),
        clock,
        err,
        notice=root.notice(),
        after_first_attempt=sweep_started,
        wait_limit=request.wait_limit,
    )
    applicant = Applicant(
        pid=os.getpid(),
        cwd=directory,
        command=request.command,
        session=session,
        project=project_of(directory),
        klass=request.klass,
        kind=request.kind,
    )
    return metered_run(waiter, applicant, handoff=handoff, after=after)


def _attach(
    request: Request,
    root: Root,
    client: Client,
    out: TextIO,
    err: TextIO,
    machine: MachineAdapter,
    clock: Clock,
    kit: DeviceKit,
    sweep_started: Callable[[], None],
) -> int:
    """`drive attach`: leases the simulator the request names, booting it first under a slot when it is not booted.

    The boot is a metered run of the command the tool gives, which runs under the wrapper for no longer than
    `BOOT_TIMEOUT_SECONDS`; the attach's hook makes the lease while that run still holds its slot and its ticket,
    as `drive start` does. A simulator that is booted takes no slot, and waits in the queue alone. Both waits end
    when the attach says so, which is the one thing a plain run's does not.
    """
    simulators = [tool for tool in kit.tools if tool.tool == protocol.TOOL_SIMCTL]
    if not simulators:
        raise AttachRefused(protocol.TEXT_ATTACH_NO_TOOL)
    attach = Attach(simulators[0], root.leases(clock), clock, root.config.lease_cap_seconds, out, sweep_started)
    waiter = Waiter(
        root.leaf(machine, clock),
        clock,
        err,
        notice=root.notice(),
        after_first_attempt=sweep_started,
        keep_waiting=attach.keep_waiting,
        wait_limit=request.wait_limit,
    )
    limits = RunLimits(run_limit_seconds=protocol.BOOT_TIMEOUT_SECONDS, limit_line=protocol.LINE_BOOT_LIMIT)

    def boot_under_a_slot(applicant: Applicant, after: Callable[[Ticket, int], None]) -> int:
        return metered_run(waiter, applicant, limits, after=after)

    return attach.run(request.device, client, boot_under_a_slot, partial(wait_in_the_queue, waiter))


if __name__ == "__main__":
    sys.exit(entry())
