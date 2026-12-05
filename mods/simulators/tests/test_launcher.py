"""`bin/simulators-broker` runs the mod's own broker, whatever directory it is started from.

A session's working directory is a project's, which may hold a `broker/` package of its own. Started
as `python3 -m broker.dispatcher` from there, the client would be that package; the launcher must
not be. `LauncherTest` plants such a package and shows that the launcher runs the mod's client, and
that the planted package does shadow the module form, so that the test can see a shadowing at all.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest

MOD = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir)
LAUNCHER = os.path.join(MOD, "bin", "simulators-broker")
PLANTED = "the planted broker package ran"


def plant(directory: str) -> None:
    """A `broker` package in `directory` whose `dispatcher.entry` prints PLANTED."""
    package = os.path.join(directory, "broker")
    os.mkdir(package)
    with open(os.path.join(package, "__init__.py"), "w", encoding="utf-8") as handle:
        handle.write("")
    with open(os.path.join(package, "dispatcher.py"), "w", encoding="utf-8") as handle:
        handle.write(f"import sys\n\ndef entry():\n    print({PLANTED!r})\n    return 0\n\nif __name__ == '__main__':\n"
                     "    sys.exit(entry())\n")


class LauncherTest(unittest.TestCase):
    def run_in_planted(self, command: list) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as directory:
            plant(directory)
            env = dict(os.environ, PYTHONPATH=directory, PWD=directory)
            return subprocess.run(command, cwd=directory, env=env, capture_output=True, text=True, timeout=60)

    def test_a_planted_broker_package_does_not_shadow_the_launcher(self) -> None:
        run = self.run_in_planted([LAUNCHER, "help"])
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn(PLANTED, run.stdout + run.stderr)
        self.assertIn("usage: broker", run.stdout)

    def test_the_planted_package_shadows_the_module_form(self) -> None:
        run = self.run_in_planted(["/usr/bin/python3", "-m", "broker.dispatcher", "help"])
        self.assertIn(PLANTED, run.stdout)


if __name__ == "__main__":
    unittest.main()
