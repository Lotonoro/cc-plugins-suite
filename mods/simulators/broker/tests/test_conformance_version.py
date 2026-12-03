"""The conformance cases of the move from version 1 to version 2: what `PROTOCOL.md`'s "Version" says of it,
against the broker's code.

`test_conformance` holds the readers of the file and `VERSION_RULES` of `conformance` the sentences of the
section that these cases drive; `NegativeControlTest` shows that a change to any of them is found. No
client of version 1 is in this tree, so what a sentence says of one is driven with the broker's own loader,
writer and sweep given what version 1 had: it listed every setting but the one that version 2 added and
refused any other, as `Config.from_mapping` does of a setting it does not list, its `configure` wrote those
settings and no more, and its sweep read no lease, as a sweep does that is given a store with none. A client
of version 2 is the broker itself.

- `ReadingCase`: what a client of version 2 does with a file of version 1, and what its `configure` writes.
- `ClosedRootCase`: what a client of version 1 does with a root that `configure` of version 2 wrote, with no
  configuration and with a file of its own, and what `configure` does to a root whatever it holds.
- `LeaseCase`: why a root that a client of version 1 may use gets no lease: the sweep that reads no lease,
  and the `drive start` that waits until `configure` has written the setting.
"""

from __future__ import annotations

import contextlib
import json
import os
import sys
from typing import Any, Dict, Iterator
from unittest import mock

from broker import protocol
from broker.leases import LeaseStore
from broker.settings import Config
from broker.stateroot import open_root
from broker.sweep import Sweep
from broker.tests.test_conformance import Docs
from broker.tests.test_dispatcher import ON_MACOS
from broker.tests.test_dispatcher_drive import DriveVerbCase

CORES = 12
VERSION_1_SETTINGS = tuple(key for key in protocol.CONFIG_KEYS if key != protocol.CHANGED_VERSION_2)
TO_JSON = Config.to_json


def written_by_version_1(config: Config) -> str:
    """The file `configure` of version 1 wrote: the text of version 2 with the settings of version 1 only."""
    data: Dict[str, Any] = json.loads(TO_JSON(config))
    return json.dumps({key: value for key, value in data.items() if key in VERSION_1_SETTINGS}, indent=2) + "\n"


@contextlib.contextmanager
def a_client_of_version_1() -> Iterator[None]:
    """The broker as a client of version 1 is: it lists the settings that version 1 had, which is what it reads,
    and its `configure` writes those and no more."""
    with mock.patch.object(protocol, "CONFIG_KEYS", VERSION_1_SETTINGS), mock.patch.object(Config, "to_json", written_by_version_1):
        yield


class VersionCase(DriveVerbCase):
    def config_path(self) -> str:
        return os.path.join(self.root, protocol.CONFIG_FILE)

    def written(self) -> Dict[str, Any]:
        with open(self.config_path(), encoding="utf-8") as handle:
            data: Dict[str, Any] = json.load(handle)
        return data

    def code(self) -> int:
        """The code the file gives for a configuration that cannot be used, which a client of version 1 exits with."""
        return Docs.client_exit_code("cannot be read, written or used")

    def refusal(self) -> str:
        """The line a client of version 1 prints for a file that names the setting version 2 added."""
        return f"sim-lock: {self.config_path()}: unknown setting {protocol.CHANGED_VERSION_2}"

    def status(self) -> Dict[str, Any]:
        self.forget_output()
        self.assertEqual(self.main("status", "--json"), 0)
        data: Dict[str, Any] = json.loads(self.out.getvalue())
        return data


class ReadingCase(VersionCase):
    def test_a_client_of_version_2_reads_a_file_of_version_1_as_the_default_of_the_setting_it_leaves_out(self) -> None:
        file = self.version_1_configuration()
        self.assertNotIn(protocol.CHANGED_VERSION_2, file)
        config = Config.from_mapping(file, self.root, CORES)
        self.assertEqual(config.lease_cap_seconds, int(Docs.setting_default(protocol.CHANGED_VERSION_2)))
        self.write_configuration(file)
        self.assertEqual(self.main("status"), 0)
        self.assertEqual(self.err.getvalue(), "")

    def test_configure_of_version_2_writes_the_setting(self) -> None:
        self.assertEqual(self.main("configure"), 0)
        self.assertEqual(self.written()[protocol.CHANGED_VERSION_2], int(Docs.setting_default(protocol.CHANGED_VERSION_2)))
        self.assertTrue(open_root(self.root, CORES).lease_cap_named)

    def test_a_client_of_version_1_refuses_a_file_that_names_the_setting_and_exits_with_the_code_the_file_gives_naming_it(
        self,
    ) -> None:
        self.write_configuration({protocol.CHANGED_VERSION_2: 600})
        with a_client_of_version_1():
            self.assertEqual(self.main("status"), self.code())
        self.assertEqual(self.err_lines(), [self.refusal()])
        self.forget_output()
        self.assertEqual(self.main("status"), 0)  # the broker of version 2 lists the setting


class ClosedRootCase(VersionCase):
    def test_a_root_that_configure_of_version_2_wrote_is_closed_to_every_verb_of_a_client_of_version_1_but_configure(self) -> None:
        self.assertEqual(self.main("configure"), 0)
        with a_client_of_version_1():
            for argv in (("status",), ("status", "--json"), ("sweep",), ("run", "--", sys.executable, "-c", "pass")):
                with self.subTest(argv=argv):
                    self.forget_output()
                    self.assertEqual(self.main(*argv), self.code())
                    self.assertEqual((self.err_lines(), self.out.getvalue()), ([self.refusal()], ""))
        self.assertFalse(os.path.exists(self.tickets_directory()), "a run made its ticket")

    def test_configure_reads_no_file_and_writes_the_configuration_over(self) -> None:
        self.write_configuration({protocol.CHANGED_VERSION_2: 600, "no such setting": 1})
        self.assertEqual(self.main("status"), self.code())  # a file the loader refuses
        self.forget_output()
        self.assertEqual(self.main("configure"), 0)
        self.assertEqual(sorted(self.written()), sorted(protocol.CONFIG_KEYS))
        self.assertEqual(self.main("status"), 0)

    def test_the_configure_of_a_client_of_version_1_writes_a_root_that_version_2_configured_over_without_the_setting(self) -> None:
        self.assertEqual(self.main("configure"), 0)
        with a_client_of_version_1():
            self.assertEqual(self.main("status"), self.code())  # the root is closed to it
            self.forget_output()
            self.assertEqual(self.main("configure"), 0)  # which reads no file, so is not closed to it
            self.assertEqual(sorted(self.written()), sorted(VERSION_1_SETTINGS))
            self.forget_output()
            self.assertEqual(self.main("status"), 0)  # and the root is open to it again
        self.forget_output()
        self.assertEqual(self.start(), self.code())  # while a client of version 2 makes no lease there
        self.assertEqual(self.held(), ())

    def test_a_root_with_no_configuration_is_not_closed_and_a_client_of_version_1_runs_on_it_with_the_brokers_own_defaults(self) -> None:
        self.assertFalse(os.path.exists(self.config_path()))
        with a_client_of_version_1():
            status = self.status()
        defaults = Config.defaults(self.root, CORES)
        self.assertEqual(status[protocol.STATUS_FAMILY], defaults.family)
        self.assertEqual(len(status[protocol.STATUS_SLOTS]), defaults.slots)
        self.assertFalse(os.path.exists(self.config_path()), "a client wrote a configuration")

    def test_a_root_whose_file_is_of_version_1_is_not_closed_and_a_client_of_version_1_reads_it_as_it_always_did(self) -> None:
        self.write_configuration({**self.version_1_configuration(), protocol.KEY_SLOTS: 2})
        with a_client_of_version_1():
            status = self.status()
        self.assertEqual(len(status[protocol.STATUS_SLOTS]), 2)


class LeaseCase(VersionCase):
    def test_a_sweep_that_reads_no_lease_deletes_the_device_of_a_dead_ticket_whatever_lease_names_it(self) -> None:
        device = self.leased_run()
        self.assertEqual(self.main("sweep"), 0)  # a sweep that reads the lease leaves the device
        self.assertEqual((self.sims.deleted(), len(self.held())), ([], 1))
        no_lease = LeaseStore(os.path.join(self.dir, "elsewhere"), self.clock)  # a store with no lease in it
        sweep = Sweep(open_root(self.root, CORES), self.clock, (self.sims,), no_lease, self.scratch_parent)
        self.assertEqual(sweep.run(0).code, 0)
        self.assertEqual(self.sims.deleted(), [device.name])
        self.assertEqual({line["reason"] for line in self.deletion_log()}, {"dead ticket"})

    @ON_MACOS
    def test_a_lease_is_made_only_on_a_root_whose_configuration_names_the_setting_which_configure_of_version_2_writes(self) -> None:
        self.write_configuration(self.version_1_configuration())
        self.assertEqual(self.start(), self.code())
        self.assertEqual(self.held(), ())
        self.forget_output()
        self.assertEqual(self.main("configure"), 0)
        self.assertIn(protocol.CHANGED_VERSION_2, self.written())
        self.forget_output()
        self.assertEqual(self.start(), 0)
        self.assertEqual(len(self.held()), 1)
