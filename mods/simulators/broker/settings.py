"""The configuration: its defaults, its validation, and the file a state root loads it from.

`config.json` in a state root is a JSON object holding any of the settings in
`protocol.CONFIG_KEYS`. A setting the file leaves out takes its default, so an empty object is a
root with no configuration at all. The file is validated here, where it is loaded, and nowhere
else; the `configure` verb writes a complete one.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass
from typing import Optional

from broker import protocol
from broker.errors import ConfigError
from broker.family import collides_with
from broker.forms import is_whole


def default_family(root: str) -> str:
    """The broker's own family, which a root with no family configured uses."""
    return os.path.join(root, protocol.FAMILY_DIRECTORY, protocol.FAMILY_FILE)


def default_slots(cores: int, shared: bool, max_runs: int) -> int:
    """The slot count when none is set: max(3, cores / 4), capped at MAX_RUNS on a shared family."""
    wanted = max(protocol.SLOT_FLOOR, cores // protocol.CORES_PER_SLOT)
    return min(max_runs, wanted) if shared else wanted


def _whole(key: str, value: object, minimum: int, maximum: Optional[int], what: str) -> int:
    if not is_whole(value) or value < minimum or (maximum is not None and value > maximum):
        raise ConfigError(f"{key} must be {what}, not {value!r}")
    return value


def _flag(key: str, value: object) -> bool:
    if type(value) is not bool:
        raise ConfigError(f"{key} must be true or false, not {value!r}")
    return value


def _positive(key: str, value: object) -> int:
    return _whole(key, value, 1, None, "a positive whole number")


@dataclass(frozen=True)
class Config:
    """A state root's settings.

    `slots` is the broker's own count, c. On a family `shared` with `sim-lock.sh`, `max_runs` is
    the MAX_RUNS that the script's callers use, N, which c may not pass; on any other family it
    is not read. The script's callers use the files of its default lock's family, the lock at the
    one N that the script holds (LOCK-PROTOCOL.md section 4). So `validate` refuses a family that
    `collides_with` the default lock unless it is shared, and a shared one at any other `max_runs`.
    Every default is written in `defaults`, the one path to them, so a field has none of its own.
    """

    family: str
    slots: int
    shared: bool
    max_runs: int
    settle_seconds: int
    min_idle_percent: int
    lease_cap_seconds: int

    @classmethod
    def defaults(
        cls,
        root: str,
        cores: int,
        shared: bool = False,
        max_runs: int = protocol.DEFAULT_MAX_RUNS,
    ) -> "Config":
        """The settings of a root that sets none, or only `shared` and `max_runs`.

        The default slot count depends on those two, so a configuration that sets either asks here
        for the defaults they imply.
        """
        return cls(
            family=default_family(root),
            slots=default_slots(cores, shared, max_runs),
            shared=shared,
            max_runs=max_runs,
            settle_seconds=protocol.DEFAULT_SETTLE_SECONDS,
            min_idle_percent=protocol.DEFAULT_MIN_IDLE_PERCENT,
            lease_cap_seconds=protocol.DEFAULT_LEASE_CAP_SECONDS,
        )

    @classmethod
    def from_mapping(cls, data: object, root: str, cores: int) -> "Config":
        """The configuration `data` describes over the defaults for `root` and a machine of `cores`.

        Raises ConfigError for anything that is not a complete, valid description.
        """
        if not isinstance(data, dict):
            raise ConfigError("the configuration must be a JSON object")
        unknown = sorted(str(key) for key in data if key not in protocol.CONFIG_KEYS)
        if unknown:
            raise ConfigError("unknown setting " + ", ".join(unknown))
        plain = cls.defaults(root, cores)
        shared = _flag(protocol.KEY_SHARED, data.get(protocol.KEY_SHARED, plain.shared))
        max_runs = _positive(protocol.KEY_MAX_RUNS, data.get(protocol.KEY_MAX_RUNS, plain.max_runs))
        base = cls.defaults(root, cores, shared, max_runs)
        config = cls(
            family=data.get(protocol.KEY_FAMILY, base.family),
            slots=data.get(protocol.KEY_SLOTS, base.slots),
            shared=shared,
            max_runs=max_runs,
            settle_seconds=data.get(protocol.KEY_SETTLE, base.settle_seconds),
            min_idle_percent=data.get(protocol.KEY_MIN_IDLE, base.min_idle_percent),
            lease_cap_seconds=data.get(protocol.KEY_LEASE_CAP, base.lease_cap_seconds),
        )
        config.validate()
        return config

    def validate(self) -> None:
        """Raises ConfigError unless the settings `from_mapping` has not checked are in range and all agree.

        `shared` and `max_runs` are checked where `from_mapping` reads them, since the default slot
        count needs them.
        """
        if type(self.family) is not str or not os.path.isabs(self.family):
            raise ConfigError(f"family must be an absolute path, not {self.family!r}")
        if "\0" in self.family:
            raise ConfigError(f"family must not hold a NUL byte: {self.family!r}")
        # The bytes a call gets must read back as characters of the file system's encoding: `fsencode`
        # raises for a surrogate it has no byte for, and the bytes it gives U+DC80 to U+DCFF are no
        # valid UTF-8 alone, which this Mac's volume refuses in a name (EILSEQ).
        encoding = sys.getfilesystemencoding()
        try:
            os.fsencode(self.family).decode(encoding)
        except UnicodeError as err:
            raise ConfigError(
                f"family must be a path the file system can encode, not {self.family!r}: "
                f"it holds a character that has no valid bytes in {encoding}"
            ) from err
        # Two spellings name another place once the broker has made what the family names, which it
        # does after `configure` has accepted the family: `a/..` is the directory before `a` only once
        # `a` exists, and a link that dangles leads to no file until opening the family makes its
        # target. The checks below read the file system, so a family so spelled could pass them now
        # and fail them at every open after.
        if ".." in self.family.split("/"):
            raise ConfigError(
                f"family must not hold a .. component: spell the family without .., not {self.family!r}"
            )
        if os.path.islink(self.family):
            raise ConfigError(
                f"family must not be a symbolic link, but {self.family!r} is one: "
                "name the lock file itself, not a link to it"
            )
        if collides_with(self.family, protocol.DEFAULT_LOCK_FILE):
            if not self.shared:
                raise ConfigError(
                    f"shared is false, but {self.family} is in the family of sim-lock.sh's default "
                    "lock, whose files the script's callers use: set shared to true, or family to "
                    "another lock file"
                )
            if self.max_runs != protocol.DEFAULT_MAX_RUNS:
                raise ConfigError(
                    f"max_runs is {self.max_runs}, but {self.family} is in the family of sim-lock.sh's "
                    f"default lock, whose callers all use {protocol.DEFAULT_MAX_RUNS}: set max_runs to "
                    f"{protocol.DEFAULT_MAX_RUNS}, or family to another lock file"
                )
        _positive(protocol.KEY_SLOTS, self.slots)
        if self.shared and self.slots > self.max_runs:
            raise ConfigError(
                f"slots is {self.slots}, more than the MAX_RUNS {self.max_runs} that "
                "sim-lock.sh's callers use on this shared family"
            )
        _whole(
            protocol.KEY_SETTLE,
            self.settle_seconds,
            0,
            protocol.MAX_SETTLE_SECONDS,
            "a whole number of at most 7 digits",
        )
        _whole(
            protocol.KEY_MIN_IDLE,
            self.min_idle_percent,
            0,
            protocol.MAX_MIN_IDLE_PERCENT,
            "a whole number of at most 3 digits",
        )
        _whole(
            protocol.KEY_LEASE_CAP,
            self.lease_cap_seconds,
            protocol.MIN_LEASE_CAP_SECONDS,
            protocol.MAX_LEASE_CAP_SECONDS,
            f"a whole number of {protocol.MIN_LEASE_CAP_SECONDS} to {protocol.MAX_LEASE_CAP_SECONDS}",
        )

    @property
    def window(self) -> int:
        """How many slots the alone check and the holder listing look at: N on a shared family."""
        return self.max_runs if self.shared else self.slots

    def to_json(self) -> str:
        """The file's text: every setting, in `protocol.CONFIG_KEYS` order, ending in a newline."""
        return (
            json.dumps(
                {
                    protocol.KEY_FAMILY: self.family,
                    protocol.KEY_SHARED: self.shared,
                    protocol.KEY_MAX_RUNS: self.max_runs,
                    protocol.KEY_SLOTS: self.slots,
                    protocol.KEY_SETTLE: self.settle_seconds,
                    protocol.KEY_MIN_IDLE: self.min_idle_percent,
                    protocol.KEY_LEASE_CAP: self.lease_cap_seconds,
                },
                indent=2,
            )
            + "\n"
        )


@dataclass(frozen=True)
class LoadedConfig:
    config: Config
    configured: bool  # False when the root holds no config.json and the defaults stand
    lease_cap_named: bool  # whether the file names the lease cap, which a client of version 1 refuses


def load_config(root: str, cores: int) -> LoadedConfig:
    """The configuration of the state root `root`, validated; defaults when it holds none."""
    path = os.path.join(root, protocol.CONFIG_FILE)
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        return LoadedConfig(Config.defaults(root, cores), configured=False, lease_cap_named=False)
    except OSError as err:
        raise ConfigError(f"cannot read {path}: {err.strerror or err}") from err
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError as err:  # UnicodeDecodeError and json.JSONDecodeError are both ValueErrors
        raise ConfigError(f"{path} is not JSON: {err}") from err
    try:
        config = Config.from_mapping(data, root, cores)
    except ConfigError as err:
        raise ConfigError(f"{path}: {err}") from err
    return LoadedConfig(config, configured=True, lease_cap_named=protocol.KEY_LEASE_CAP in data)
