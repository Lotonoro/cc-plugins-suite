"""The failures a client command reports and exits on, each with its published exit code.

A module that cannot proceed raises one of these; the dispatcher alone turns it into a line on
stderr and an exit status, so no module decides how the process ends.
"""

from __future__ import annotations

from broker import protocol


class BrokerError(Exception):
    """A refusal before or instead of a run. `exit_code` is the status the client exits with."""

    exit_code = protocol.EXIT_CONFIG


class UsageError(BrokerError):
    """The command line is not one the client takes."""

    exit_code = protocol.EXIT_USAGE


class ConfigError(BrokerError, ValueError):
    """A configuration the loader refuses, or one that cannot be read."""


class FamilyError(BrokerError):
    """A lock file of the family cannot be opened or locked."""


class StateError(BrokerError):
    """A record in the state directory cannot be read or written."""


class ScratchError(StateError):
    """A ticket's scratch directory cannot be made."""


class WrapperError(BrokerError):
    """The wrapper that runs the command could not be started: the run fails as an unrunnable one."""

    exit_code = protocol.EXIT_CANNOT_EXECUTE


class LeaseNotLive(BrokerError):
    """`drive renew` or `drive end` found no live lease of the name it was given: its deadline has
    passed, whether or not a sweep has carried out its end, or none was made."""

    exit_code = protocol.EXIT_RECLAIMED

    def __init__(self, lease: str) -> None:
        super().__init__(protocol.TEXT_NOT_LIVE.format(lease=lease))


class NotEnded(BrokerError):
    """`drive end` made its lease due and the lease is still there: the next sweep carries out its end."""

    exit_code = protocol.EXIT_NOT_ENDED

    def __init__(self, lease: str, reason: str) -> None:
        super().__init__(protocol.TEXT_NOT_ENDED.format(lease=lease, reason=reason))


class LeaseCapNotNamed(BrokerError):
    """`drive start` or `drive attach` found a state root whose configuration is missing or does not name the
    lease cap, which a client of version 1 may still use and whose sweep reads no lease: no lease is made there."""

    def __init__(self, config: str) -> None:
        super().__init__(protocol.TEXT_LEASE_CAP_NOT_NAMED.format(config=config))


class AttachRefused(BrokerError):
    """`drive attach` refused the device it was given, before it made a ticket: no simulator has that identifier
    or name, or two have the name, or the simulator is one the broker made, or the simulators cannot be listed."""

    exit_code = protocol.EXIT_ATTACH_REFUSED


class FamilyDisagreement(BrokerError):
    """The family the client was given is not the family its state root names."""

    exit_code = protocol.EXIT_FAMILY_DISAGREES

    def __init__(self, configured: str, given: str, source: str) -> None:
        super().__init__(
            f"the family {given} that {protocol.FAMILY_VARIABLE} names is not the family "
            f"{configured} that {source} names; nothing was run"
        )
        self.configured = configured
        self.given = given
