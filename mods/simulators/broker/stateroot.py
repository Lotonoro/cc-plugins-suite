"""The open step: a state root's configuration, checked against the family a client was given.

The root is a directory holding `config.json` and one state directory, which holds the last
decision, the tickets, the leases, the history and the places. Opening it loads and validates the
configuration, and when the dispatcher hands it a family, compares that with the configuration's: a
client whose environment names another family than its root's would run one queue against two
families, so it reports both and runs nothing.

It reads no environment and no clock: the dispatcher alone reads the client's environment and
hands this module the values, so every test of it runs with none.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Optional

from broker import protocol
from broker.clock import Clock
from broker.decisions import DecisionStore
from broker.errors import FamilyDisagreement
from broker.family import Family
from broker.history import HistoryStore
from broker.leaf import TakeTimeLeaf
from broker.leases import LeaseStore
from broker.machine import MachineAdapter
from broker.places import PlaceStore
from broker.policy import Rules
from broker.settings import Config, LoadedConfig, load_config
from broker.tickets import TicketStore


@dataclass(frozen=True)
class Root:
    """An opened state root: where it is, and the configuration it runs on."""

    path: str
    loaded: LoadedConfig

    @property
    def config(self) -> Config:
        return self.loaded.config

    @property
    def configured(self) -> bool:
        return self.loaded.configured

    @property
    def lease_cap_named(self) -> bool:
        return self.loaded.lease_cap_named

    @property
    def config_path(self) -> str:
        return os.path.join(self.path, protocol.CONFIG_FILE)

    @property
    def state_dir(self) -> str:
        return os.path.join(self.path, protocol.STATE_DIRECTORY)

    def family(self) -> Family:
        """The lock family, whose directory the broker makes unless the family is shared."""
        return Family(
            self.config.family,
            slots=self.config.slots,
            window=self.config.window,
            creates_directory=not self.config.shared,
        )

    def decisions(self) -> DecisionStore:
        return DecisionStore(self.state_dir)

    def tickets(self) -> TicketStore:
        return TicketStore(self.state_dir)

    def history(self) -> HistoryStore:
        return HistoryStore(self.state_dir)

    def places(self) -> PlaceStore:
        """The places that the calls of this root which gave up kept, which the tickets of their reruns take."""
        return PlaceStore(self.state_dir)

    def leases(self, clock: Clock) -> LeaseStore:
        """The leases of this root, which read the time from `clock` where a change needs it."""
        return LeaseStore(self.state_dir, clock)

    def rules(self) -> Rules:
        """The rules a run is admitted by here, which a reading of the queue applies as a run would."""
        family = self.family()
        return Rules(
            slots=family.slots,
            window=family.window,
            settle_seconds=self.config.settle_seconds,
            min_idle_percent=self.config.min_idle_percent,
        )

    def leaf(self, machine: MachineAdapter, clock: Clock) -> TakeTimeLeaf:
        """The take-time leaf over this root's family, state and settings, which a ticket that names a
        device waits for the leases of this root to let go of, and which keeps and takes the places of this root."""
        return TakeTimeLeaf(
            self.family(),
            self.config.settle_seconds,
            self.config.min_idle_percent,
            machine,
            clock,
            self.decisions(),
            self.tickets(),
            self.history(),
            self.leases(clock),
            self.places(),
        )

    def notice(self) -> Optional[str]:
        """The line a waiter prints once when the root has no configuration, and None otherwise."""
        if self.configured:
            return None
        return protocol.NOTICE_UNCONFIGURED.format(
            config=self.config_path, family=self.config.family
        )


def open_root(path: str, cores: int, given_family: Optional[str] = None) -> Root:
    """Opens the state root at `path`.

    `cores` sets the default slot count of a root with no configuration. `given_family` is the
    family the client was given, if any; one that is not the configuration's, once both are
    resolved, is a FamilyDisagreement.
    """
    loaded = load_config(path, cores)
    root = Root(path, loaded)
    if given_family is not None and os.path.realpath(given_family) != os.path.realpath(
        loaded.config.family
    ):
        source = root.config_path if loaded.configured else f"the state root {path}"
        raise FamilyDisagreement(loaded.config.family, given_family, source)
    return root
