"""Tests for the gate: which steps it runs for which mods, and what fails it.

The gate runs in scratch repositories with a fake `claude` first on PATH, one that records its
arguments and fails on request, so what is tested is the gate's choice of steps and its verdict,
not the CLI's.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Dict, List, Optional, Sequence

from support import GIT_ENV, Result, run, scratch_git

GATE = Path(__file__).resolve().parents[1] / "gate.py"

FAKE_VERSION = "9.9.9 (fake claude)"

# Appends its arguments to $FAKE_CLAUDE_LOG, and the FLEA_PLUGIN_TYPES it was given, `null` when it
# was given none, to $FAKE_CLAUDE_LOG.types; exits 1 when the arguments hold $FAKE_CLAUDE_FAIL, and
# prints a version when asked for one.
FAKE_CLAUDE = f"""\
#!/usr/bin/env python3
import json
import os
import sys

with open(os.environ["FAKE_CLAUDE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
with open(os.environ["FAKE_CLAUDE_LOG"] + ".types", "a", encoding="utf-8") as seen:
    seen.write(json.dumps(os.environ.get("FLEA_PLUGIN_TYPES")) + "\\n")
failing = os.environ.get("FAKE_CLAUDE_FAIL")
if failing and failing in " ".join(sys.argv[1:]):
    print("the fake claude refuses: " + " ".join(sys.argv[1:]))
    sys.exit(1)
if sys.argv[1:] == ["--version"]:
    print({FAKE_VERSION!r})
"""

# What the gate asks the CLI first, and the log lines that show it.
VERSION_CALL = ["--version"]
VERSION_GROUP = ["::group::claude --version", "::endgroup::"]

# The scratch repository pins the CLI as the workflow does and holds plugin types of that version,
# so the gate's look at the types passes until a test says otherwise.
PIN = "2.0.0"
WORKFLOW = ".github/workflows/gate.yml"
PLUGIN_TYPES = ".github/plugin-types"
TYPES_VERSION = f"{PLUGIN_TYPES}/VERSION"
DECLARATIONS = (
    f"{PLUGIN_TYPES}/claude-code/index.d.ts",
    f"{PLUGIN_TYPES}/claude-code-tools/index.d.ts",
)
SHARED_FILES = "VERSION, claude-code/index.d.ts, claude-code-tools/index.d.ts"
REFRESH = ".github/refresh_plugin_types.py"
MARKETPLACE = ".claude-plugin/marketplace.json"

# A check writes `check-ran` into its working directory, which shows where the gate ran it.
PASSING_CHECK = "#!/usr/bin/env python3\nopen('check-ran', 'w').close()\n"
FAILING_CHECK = "#!/usr/bin/env python3\nimport sys\nprint('the mod suite failed')\nsys.exit(1)\n"

# A check that writes what it sees into `saw`: the path of the shared types it was given, and the
# `tsc` it finds on its PATH.
SEES_TYPES_AND_TSC = (
    "#!/usr/bin/env python3\n"
    "import os, shutil\n"
    "with open('saw', 'w') as out:\n"
    "    out.write(os.environ.get('FLEA_PLUGIN_TYPES', '<unset>') + '\\n')\n"
    "    out.write((shutil.which('tsc') or '<none>') + '\\n')\n"
)

# A stand-in for the leak check, which the fake claude and the mods' checks cannot show: it writes
# the `FLEA_PLUGIN_TYPES` it was given, `<unset>` for none, into the file $LEAK_CHECK_SAW names.
RECORDING_LEAK_CHECK = (
    "import os\n"
    "with open(os.environ['LEAK_CHECK_SAW'], 'w') as out:\n"
    "    out.write(os.environ.get('FLEA_PLUGIN_TYPES', '<unset>') + '\\n')\n"
)

LEAK = "/Users/someone/x"

# A name that ends a log line twice, once with a line feed and once with a carriage return, to
# start a workflow command of its own each time, and that holds the text of an escaped line end.
HOSTILE = "evil\n::error::injected\r::warning::more%0A"
ESCAPED = "evil%0A::error::injected%0D::warning::more%250A"

# File names that hold a line end, one with a line feed and one with a carriage return.
LINE_END_NAMES = ("a\n::error::boom\nb.md", "c\r::warning::more\rd.md")


def command_lines(log: str) -> List[str]:
    """The lines of a log that the runner reads as workflow commands; it ends a line at CR too."""
    return [line for line in re.split(r"\r\n|\r|\n", log) if line.startswith("::")]


def removed(name: str, was: str, now: str) -> str:
    """The log's line for a mod whose check, executable in directory `was` on the base, is gone.

    `now` is the directory the marketplace lists the mod at, where the check should be.
    """
    return (
        f"FAILED {now}: check: removed: {name} had an executable {was}/check on the base, "
        f"and {now}/check is not a file now"
    )


class GateTest(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.root = self.scratch / "repo"
        self.root.mkdir()
        self.log = self.scratch / "claude.log"
        bin_dir = self.scratch / "bin"
        bin_dir.mkdir()
        (bin_dir / "claude").write_text(FAKE_CLAUDE, encoding="utf-8")
        (bin_dir / "claude").chmod(0o755)
        self.env: Dict[str, str] = {
            **os.environ,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "FAKE_CLAUDE_LOG": str(self.log),
            **GIT_ENV,
        }
        self.env.pop("FAKE_CLAUDE_FAIL", None)
        # The workflow runs these tests on a pull request, where the runner sets this; a scratch
        # run is a local one until a test says it is a pull request's.
        self.env.pop("GITHUB_BASE_REF", None)
        # What a step sees of this is what the gate gave it, unless a test sets it as the caller.
        self.env.pop("FLEA_PLUGIN_TYPES", None)
        self.git("init", "--quiet")
        self.add("README.md", "# scratch\n")
        self.marketplace([])
        self.add(WORKFLOW, f'env:\n  CLAUDE_CODE_VERSION: "{PIN}"\n')
        self.add(TYPES_VERSION, f"{PIN}\n")
        for declaration in DECLARATIONS:
            self.add(declaration, "// the engine's declarations\n")

    def git(self, *args: str) -> str:
        return scratch_git(self.root, self.env, *args)

    def commit(self, message: str) -> str:
        """Commits what is staged and returns the new commit."""
        self.git("commit", "--quiet", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def commit_base(self, branch: str = "main") -> str:
        """Commits what is staged as the tip of origin/<branch>, the base of a pull request."""
        commit = self.commit("the base")
        self.git("update-ref", f"refs/remotes/origin/{branch}", commit)
        return commit

    def pull_request(self, base: str = "main") -> None:
        """Makes the next gate run a pull request's: the runner names the base branch."""
        self.env["GITHUB_BASE_REF"] = base

    def merge_the_branch(self, branch: str) -> None:
        """Merges the branch into HEAD, the base's tip, as a pull request run's checkout does.

        The runner checks out a merge commit, the base's tip its first parent and the pull
        request's head its second, so the base's own newer changes sit beside the pull request's.
        """
        self.git("merge", "--quiet", "--no-ff", "-m", "merge the pull request", branch)
        parents = self.git("rev-list", "--parents", "-n", "1", "HEAD").split()
        self.assertEqual(len(parents), 3, "HEAD is not a merge commit")

    def add(
        self, relative: str, content: str, *, executable: bool = False, track: bool = True
    ) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        path.chmod(0o755 if executable else 0o644)
        if track:
            self.git("add", relative)

    def marketplace(
        self,
        listed: Sequence[str],
        description: str = "A scratch mod.",
        *,
        sources: Optional[Dict[str, str]] = None,
    ) -> None:
        """Lists the mods, each at `./mods/<name>` unless `sources` gives its source."""
        where = sources or {}
        plugins = [
            {"name": name, "source": where.get(name, f"./mods/{name}"), "description": description}
            for name in listed
        ]
        text = json.dumps({"name": "scratch", "plugins": plugins}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)

    def mod(
        self,
        name: str,
        *,
        hooks: bool = False,
        check: Optional[str] = None,
        executable: bool = True,
        track: bool = True,
    ) -> None:
        self.add(f"mods/{name}/README.md", f"The {name} mod.\n", track=track)
        if hooks:
            self.add(f"mods/{name}/hooks/hooks.json", "{}\n", track=track)
        if check is not None:
            self.add(f"mods/{name}/check", check, executable=executable, track=track)

    def gate(self, *args: str, env: Optional[Dict[str, str]] = None) -> Result:
        return run([sys.executable, str(GATE), *args], cwd=self.root, env=env or self.env)

    def claude_calls(self) -> List[List[str]]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def claude_saw_types(self) -> List[Optional[str]]:
        """The FLEA_PLUGIN_TYPES each call of the fake claude had, None for a call with none."""
        seen = Path(f"{self.log}.types")
        if not seen.exists():
            return []
        return [json.loads(line) for line in seen.read_text(encoding="utf-8").splitlines()]

    def check_ran(self, name: str) -> bool:
        return (self.root / "mods" / name / "check-ran").exists()

    def with_tsc(self) -> Path:
        """Puts a `tsc` first on the PATH of the gate run, as the workflow's install of it does."""
        bin_dir = self.scratch / "tsc-bin"
        bin_dir.mkdir()
        (bin_dir / "tsc").write_text("#!/bin/sh\necho 'a fake tsc'\n", encoding="utf-8")
        (bin_dir / "tsc").chmod(0o755)
        self.env["PATH"] = f"{bin_dir}{os.pathsep}{self.env['PATH']}"
        return bin_dir / "tsc"

    def saw(self, name: str) -> List[str]:
        """What the mod's `SEES_TYPES_AND_TSC` check wrote: the types path, then the `tsc`."""
        return (self.root / "mods" / name / "saw").read_text(encoding="utf-8").splitlines()

    def test_listed_mod_with_hooks_and_a_check_gets_validate_test_and_its_check(self) -> None:
        self.mod("alpha", hooks=True, check=PASSING_CHECK)
        self.marketplace(["alpha"])
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(
            self.claude_calls(),
            [
                VERSION_CALL,
                ["plugin", "validate", "."],
                ["plugin", "validate", "mods/alpha"],
                ["plugin", "test", "mods/alpha"],
            ],
        )
        self.assertTrue(self.check_ran("alpha"))
        self.assertEqual(result.out.splitlines()[-1], "gate: all 6 steps passed")

    def test_the_gate_prints_the_cli_version_once_ahead_of_every_other_step(self) -> None:
        self.mod("alpha", hooks=True, check=PASSING_CHECK)
        self.marketplace(["alpha"])
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(self.claude_calls()[0], VERSION_CALL)
        self.assertEqual(self.claude_calls().count(VERSION_CALL), 1)
        self.assertEqual(result.out.count(FAKE_VERSION), 1)
        lines = result.out.split("\n")
        first = lines.index("::group::claude --version")
        self.assertEqual(
            lines[first : first + 4],
            ["::group::claude --version", "$ claude --version", FAKE_VERSION, "::endgroup::"],
        )
        self.assertEqual(command_lines(result.out)[:2], VERSION_GROUP)

    def test_a_cli_that_cannot_print_its_version_fails_the_gate_and_the_other_steps_still_run(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.env["FAKE_CLAUDE_FAIL"] = "--version"
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED claude --version: exit status 1", result.out)
        self.assertIn(["plugin", "validate", "mods/alpha"], self.claude_calls())
        self.assertTrue(self.check_ran("alpha"))

    def test_listed_mod_with_no_hooks_and_no_check_is_validated_only(self) -> None:
        self.mod("beta")
        self.marketplace(["beta"])
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(
            self.claude_calls(),
            [VERSION_CALL, ["plugin", "validate", "."], ["plugin", "validate", "mods/beta"]],
        )
        self.assertEqual(result.out.splitlines()[-1], "gate: all 4 steps passed")

    def test_unlisted_mod_runs_its_check_and_is_neither_validated_nor_tested(self) -> None:
        self.mod("gamma", hooks=True, check=PASSING_CHECK)
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(self.claude_calls(), [VERSION_CALL, ["plugin", "validate", "."]])
        self.assertTrue(self.check_ran("gamma"))

    def test_check_runs_from_the_mods_directory(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.gate()
        self.assertTrue(self.check_ran("alpha"))
        self.assertFalse((self.root / "check-ran").exists())

    def test_mods_are_taken_in_name_order(self) -> None:
        self.mod("beta")
        self.mod("alpha")
        self.marketplace(["beta", "alpha"])
        self.gate()
        self.assertEqual(
            self.claude_calls(),
            [
                VERSION_CALL,
                ["plugin", "validate", "."],
                ["plugin", "validate", "mods/alpha"],
                ["plugin", "validate", "mods/beta"],
            ],
        )

    def test_failing_check_fails_the_gate_naming_a_listed_mod(self) -> None:
        self.mod("alpha", check=FAILING_CHECK)
        self.marketplace(["alpha"])
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED mods/alpha: check: exit status 1", result.out)
        self.assertIn("the mod suite failed", result.out)
        self.assertIn("gate: 1 of 5 steps failed", result.out)

    def test_failing_check_fails_the_gate_naming_an_unlisted_mod(self) -> None:
        self.mod("gamma", check=FAILING_CHECK)
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED mods/gamma: check: exit status 1", result.out)

    def test_check_that_is_not_executable_fails_the_gate_naming_the_mod(self) -> None:
        self.mod("alpha", check=PASSING_CHECK, executable=False)
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED mods/alpha: check: not executable", result.out)
        self.assertFalse(self.check_ran("alpha"))

    def test_check_that_cannot_be_started_fails_the_gate_naming_the_mod(self) -> None:
        self.mod("alpha", check="#!/nonexistent/interpreter\n")
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED mods/alpha: check: cannot run", result.out)

    def test_a_check_the_pull_request_deletes_fails_the_gate_naming_the_mod(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        base = self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.commit("delete the check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/alpha: check: removed", result.out)
        self.assertIn("remove the mod from the marketplace", result.out)
        self.assertIn(f"{base}, the merge base of HEAD and origin/main", result.out)
        self.assertIn("gate: 1 of 5 steps failed", result.out)
        self.assertFalse(self.check_ran("alpha"))

    def test_a_check_the_pull_request_renames_fails_the_gate_naming_the_mod(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("mv", "mods/alpha/check", "mods/alpha/check.sh")
        self.commit("rename the check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/alpha: check: removed", result.out)

    def test_a_mod_moved_to_another_directory_without_its_check_fails_the_gate_naming_it(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("mv", "mods/alpha", "mods/alpha2")
        self.git("rm", "--quiet", "--force", "mods/alpha2/check")
        self.marketplace(["alpha"], sources={"alpha": "./mods/alpha2"})
        self.commit("move the mod to another directory, and drop its check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("alpha", "mods/alpha", "mods/alpha2"), result.out)
        self.assertIn("remove the mod from the marketplace", result.out)
        self.assertIn("gate: 1 of 5 steps failed", result.out)

    def test_a_mod_moved_to_another_directory_with_its_check_passes_and_runs_there(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("mv", "mods/alpha", "mods/alpha2")
        self.marketplace(["alpha"], sources={"alpha": "./mods/alpha2"})
        self.commit("move the mod to another directory")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertTrue(self.check_ran("alpha2"))
        self.assertIn(["plugin", "validate", "mods/alpha2"], self.claude_calls())

    def test_a_mod_pointed_at_a_directory_with_no_check_fails_the_gate_naming_it(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.mod("beta")
        self.marketplace(["alpha", "beta"])
        self.commit_base()
        self.git("rm", "-r", "--quiet", "mods/alpha")
        self.marketplace(["alpha"], sources={"alpha": "./mods/beta"})
        self.commit("delete the mod, and point its entry at another mod's directory")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("alpha", "mods/alpha", "mods/beta"), result.out)
        self.assertIn("gate: 1 of 5 steps failed", result.out)

    def test_a_mod_pointed_at_a_directory_that_has_a_check_passes_and_runs_it(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.mod("beta", check=PASSING_CHECK)
        self.marketplace(["alpha", "beta"])
        self.commit_base()
        self.git("rm", "-r", "--quiet", "mods/alpha")
        self.marketplace(["alpha"], sources={"alpha": "./mods/beta"})
        self.commit("delete the mod, and point its entry at another mod's directory")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertTrue(self.check_ran("beta"))

    def test_a_directory_listed_under_a_new_name_keeps_the_check_it_had(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.marketplace(["omega"], sources={"omega": "./mods/alpha"})
        self.commit("list the directory under another name, and drop its check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("omega", "mods/alpha", "mods/alpha"), result.out)

    def test_an_entry_whose_name_is_not_a_string_is_held_to_its_directorys_check(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        entries = [{"name": ["alpha"], "source": "./mods/alpha"}, {"source": "./mods/alpha"}]
        text = json.dumps({"name": "scratch", "plugins": entries}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)
        self.commit("list the directory under names that are not strings, and drop its check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("mods/alpha", "mods/alpha", "mods/alpha"), result.out)
        self.assertNotIn("Traceback", result.err)

    def test_a_check_the_pull_request_adds_passes_and_runs(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.commit_base()
        self.add("mods/alpha/check", PASSING_CHECK, executable=True)
        self.commit("add a check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertTrue(self.check_ran("alpha"))

    def test_a_check_the_pull_request_keeps_passes_and_runs(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.add("mods/alpha/notes.md", "notes\n")
        self.commit("change something else")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertTrue(self.check_ran("alpha"))

    def test_a_mod_with_no_check_on_either_side_passes(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.commit_base()
        self.add("mods/alpha/notes.md", "notes\n")
        self.commit("change something else")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(result.out.splitlines()[-1], "gate: all 4 steps passed")

    def test_a_listed_mod_with_no_check_is_not_held_to_the_check_of_another(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.mod("beta")
        self.marketplace(["alpha", "beta"])
        self.commit_base()
        self.add("mods/beta/notes.md", "notes\n")
        self.commit("change something else")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertTrue(self.check_ran("alpha"))

    def test_a_pull_request_that_also_removes_the_mod_from_the_marketplace_may_remove_its_check(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.mod("beta", check=PASSING_CHECK)
        self.marketplace(["alpha", "beta"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.marketplace(["beta"])
        self.commit("remove alpha from the marketplace and its check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertNotIn("FAILED", result.out)
        self.assertTrue(self.check_ran("beta"))

    def test_every_listed_mod_is_compared_not_only_the_first(self) -> None:
        for name in ("alpha", "beta", "gamma"):
            self.mod(name, check=PASSING_CHECK)
        self.marketplace(["alpha", "beta", "gamma"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/beta/check", "mods/gamma/check")
        self.commit("delete two checks")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/beta: check: removed", result.out)
        self.assertIn("FAILED mods/gamma: check: removed", result.out)
        self.assertNotIn("FAILED mods/alpha", result.out)
        self.assertTrue(self.check_ran("alpha"))

    def test_a_check_that_was_not_executable_on_the_base_is_not_a_check_removed(self) -> None:
        self.mod("alpha", check=PASSING_CHECK, executable=False)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.commit("delete the check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)

    def test_a_check_the_base_gained_after_the_branch_was_cut_is_not_a_check_removed(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        fork_point = self.commit_base()
        self.add("mods/alpha/check", PASSING_CHECK, executable=True)
        self.commit("the base gains a check")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "--quiet", fork_point)
        self.add("mods/alpha/notes.md", "notes\n")
        self.commit("the pull request, cut before the base gained the check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertIn(f"{fork_point}, the merge base of HEAD and origin/main", result.out)

    def test_a_check_the_branch_deletes_is_found_from_the_merge_a_pull_request_run_checks_out(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        fork = self.commit_base()
        self.git("checkout", "--quiet", "-b", "feature")
        self.git("rm", "--quiet", "mods/alpha/check")
        feature = self.commit("the pull request deletes the check")
        self.git("checkout", "--quiet", "--detach", fork)
        self.add("mods/alpha/notes.md", "notes\n")
        tip = self.commit_base()
        self.merge_the_branch(feature)
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/alpha: check: removed", result.out)
        self.assertIn(f"{tip}, the merge base of HEAD and origin/main", result.out)

    def test_a_check_the_base_gains_after_the_merge_was_made_is_not_a_check_removed(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        fork = self.commit_base()
        self.git("checkout", "--quiet", "-b", "feature")
        self.add("mods/alpha/notes.md", "notes\n")
        feature = self.commit("the pull request")
        self.git("checkout", "--quiet", "--detach", fork)
        tip = self.commit_base()
        self.merge_the_branch(feature)
        merged = self.git("rev-parse", "HEAD")
        # The base moves on after the merge commit was made, and the checkout fetches that too.
        self.git("checkout", "--quiet", "--detach", tip)
        self.add("mods/alpha/check", PASSING_CHECK, executable=True)
        self.commit_base()
        self.git("checkout", "--quiet", "--detach", merged)
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertIn(f"{tip}, the merge base of HEAD and origin/main", result.out)

    def test_a_mod_moved_without_its_check_is_found_from_the_merge_and_the_base_it_had(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        fork = self.commit_base()
        self.git("checkout", "--quiet", "-b", "feature")
        self.git("mv", "mods/alpha", "mods/alpha2")
        self.git("rm", "--quiet", "--force", "mods/alpha2/check")
        self.marketplace(["alpha"], sources={"alpha": "./mods/alpha2"})
        feature = self.commit("the pull request moves the mod, and drops its check")
        self.git("checkout", "--quiet", "--detach", fork)
        tip = self.commit_base()
        self.merge_the_branch(feature)
        merged = self.git("rev-parse", "HEAD")
        # The base moves on after the merge commit was made, and delists the mod there.
        self.git("checkout", "--quiet", "--detach", tip)
        self.marketplace([])
        self.commit_base()
        self.git("checkout", "--quiet", "--detach", merged)
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("alpha", "mods/alpha", "mods/alpha2"), result.out)
        self.assertIn(f"{tip}, the merge base of HEAD and origin/main", result.out)

    def test_a_pull_request_on_another_branch_is_compared_with_that_branch(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.commit("a feature branch drops the check")
        self.git("update-ref", "refs/remotes/origin/feature", "HEAD")
        self.add("mods/alpha/notes.md", "notes\n")
        self.commit("a pull request on the feature branch")
        self.pull_request("feature")
        self.assertEqual(self.gate().code, 0)
        self.pull_request("main")
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/alpha: check: removed", result.out)

    def test_a_pull_request_run_that_cannot_find_its_base_fails_the_gate(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit("a commit with no base behind it")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED base: cannot compare the mods' checks with origin/main", result.out)
        self.assertTrue(self.check_ran("alpha"), "the other steps still run")

    def test_a_pull_request_run_whose_head_has_no_history_in_common_with_its_base_fails(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("checkout", "--quiet", "--orphan", "unrelated")
        self.commit("a history that does not reach the base")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(
            "FAILED base: cannot compare the mods' checks with origin/main"
            " (git merge-base failed: exit status 1)",
            result.out,
        )

    def test_a_base_with_no_marketplace_still_holds_a_listed_directory_to_its_check(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.git("rm", "--quiet", "--force", ".claude-plugin/marketplace.json")
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        self.marketplace(["alpha"])
        self.commit("list the mod, and drop its check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(removed("alpha", "mods/alpha", "mods/alpha"), result.out)
        self.assertNotIn("Traceback", result.err)

    def test_a_base_whose_marketplace_cannot_be_used_says_so_and_goes_on_by_directory(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        unusable = (b"{not json", b"\xff\xfe{}", b"[]", b"{}", b'{"plugins": 3}')
        for text in unusable:
            with self.subTest(marketplace=text):
                (self.root / MARKETPLACE).write_bytes(text)
                self.git("add", MARKETPLACE)
                base = self.commit_base()
                self.marketplace(["alpha"])
                self.commit("the pull request fixes the marketplace")
                self.pull_request()
                result = self.gate()
                self.assertEqual(result.code, 0, result.out)
                self.assertIn(f"gate: {MARKETPLACE} on {base} cannot be used", result.out)
                self.assertIn("compared by directory only", result.out)
                self.assertNotIn("Traceback", result.err)

    def test_entries_of_the_base_that_name_no_directory_are_passed_over(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        entries = [3, {"name": "x"}, {"name": "y", "source": {"source": "github", "repo": "a/b"}}]
        text = json.dumps({"name": "scratch", "plugins": entries}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)
        base = self.commit_base()
        self.marketplace(["alpha"])
        self.commit("the pull request lists the mod")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertIn(f"compared with {base}", result.out)
        self.assertNotIn("cannot be used", result.out)
        self.assertNotIn("Traceback", result.err)

    def test_a_local_run_with_no_base_goes_on_and_says_so(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit("a commit with no origin/main")
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertIn("a check removed from a listed mod would go unnoticed", result.out)

    def test_a_local_run_compares_the_working_tree_with_origin_main(self) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit_base()
        self.git("rm", "--quiet", "mods/alpha/check")
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn("FAILED mods/alpha: check: removed", result.out)

    def test_a_removed_checks_mod_name_cannot_end_a_log_line_and_start_a_workflow_command(
        self,
    ) -> None:
        self.mod(HOSTILE, check=PASSING_CHECK)
        self.marketplace([HOSTILE])
        self.commit_base()
        self.git("rm", "--quiet", f"mods/{HOSTILE}/check")
        self.commit("delete the check")
        self.pull_request()
        result = self.gate()
        self.assertEqual(result.code, 1)
        mod = f"mods/{ESCAPED}"
        commands = command_lines(result.out)
        annotation = f"::error::{mod}: check: removed"
        self.assertTrue(any(line.startswith(annotation) for line in commands), commands)
        for line in commands:
            self.assertRegex(line, r"^::(group|endgroup|error)::(?!injected)")
        summary = f"FAILED {mod}: check: removed"
        self.assertTrue(any(line.startswith(summary) for line in result.out.split("\n")))

    def test_a_mods_check_gets_the_path_of_the_shared_types_and_finds_tsc(self) -> None:
        tsc = self.with_tsc()
        self.mod("alpha", check=SEES_TYPES_AND_TSC)
        self.mod("gamma", check=SEES_TYPES_AND_TSC)
        self.marketplace(["alpha"])
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        types = (self.root / PLUGIN_TYPES).resolve()
        for name in ("alpha", "gamma"):
            with self.subTest(mod=name):
                path, found = self.saw(name)
                self.assertTrue(Path(path).is_absolute(), path)
                self.assertEqual(Path(path).resolve(), types)
                self.assertEqual(found, str(tsc))

    def test_the_path_of_the_shared_types_is_the_gates_even_when_the_caller_sets_another(
        self,
    ) -> None:
        self.env["FLEA_PLUGIN_TYPES"] = "/elsewhere"
        self.mod("alpha", check=SEES_TYPES_AND_TSC)
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        path = self.saw("alpha")[0]
        self.assertEqual(Path(path).resolve(), (self.root / PLUGIN_TYPES).resolve())

    def test_only_a_mods_check_is_given_the_path_of_the_shared_types(self) -> None:
        # The gate runs from a copy that sits beside the stand-in for the leak check.
        copy = self.scratch / "gate-copy"
        copy.mkdir()
        (copy / "gate.py").write_text(GATE.read_text(encoding="utf-8"), encoding="utf-8")
        (copy / "leak_check.py").write_text(RECORDING_LEAK_CHECK, encoding="utf-8")
        leak_saw = self.scratch / "leak-check-saw"
        self.env["LEAK_CHECK_SAW"] = str(leak_saw)
        self.mod("alpha", hooks=True, check=SEES_TYPES_AND_TSC)
        self.mod("gamma", check=SEES_TYPES_AND_TSC)
        self.marketplace(["alpha"])
        result = run([sys.executable, str(copy / "gate.py")], cwd=self.root, env=self.env)
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(result.out.splitlines()[-1], "gate: all 7 steps passed")
        calls = self.claude_calls()
        self.assertEqual(len(calls), 4, calls)  # the version, the marketplace, validate and test
        self.assertEqual(self.claude_saw_types(), [None, None, None, None])
        self.assertEqual(leak_saw.read_text(encoding="utf-8"), "<unset>\n")
        for name in ("alpha", "gamma"):
            with self.subTest(mod=name):
                path = self.saw(name)[0]
                self.assertEqual(Path(path).resolve(), (self.root / PLUGIN_TYPES).resolve())

    def test_plugin_types_of_another_cli_version_fail_the_gate_and_the_other_steps_still_run(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.add(TYPES_VERSION, "1.9.9\n")
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        why = f"{TYPES_VERSION} says '1.9.9', and the workflow pins '{PIN}'"
        self.assertIn(f"FAILED plugin types: {why}", result.out)
        self.assertIn(f"refresh them with {REFRESH}", result.out)
        self.assertIn("gate: 1 of 6 steps failed", result.out)
        self.assertTrue(self.check_ran("alpha"), "the other steps still run")

    def test_only_the_pinned_version_passes_the_plugin_types(self) -> None:
        near_misses = (
            "1.9.9",
            "2.0",
            "2.0.0.1",
            "2.0.00",
            "2.0.1",
            "12.0.0",
            "v2.0.0",
            f"{PIN} (Claude Code)",  # what `claude --version` prints, pasted whole
            "",
        )
        for written in near_misses:
            with self.subTest(written=written):
                self.add(TYPES_VERSION, f"{written}\n")
                result = self.gate()
                self.assertEqual(result.code, 1, result.out)
                why = f"{TYPES_VERSION} says {written!r}, and the workflow pins '{PIN}'"
                self.assertIn(f"FAILED plugin types: {why}", result.out)

    def test_plugin_types_with_no_readable_version_fail_the_gate(self) -> None:
        (self.root / TYPES_VERSION).unlink()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(f"FAILED plugin types: cannot read {TYPES_VERSION}", result.out)
        self.assertIn(f"refresh the types with {REFRESH}", result.out)
        self.assertEqual(result.out.count("FAILED plugin types"), 1, "one failure, not two")
        (self.root / TYPES_VERSION).write_bytes(b"\xff\xfe\n")
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(f"FAILED plugin types: cannot read {TYPES_VERSION}", result.out)
        self.assertEqual(result.out.count("FAILED plugin types"), 1, "one failure, not two")
        self.assertNotIn("Traceback", result.err)

    def test_a_workflow_that_does_not_pin_one_cli_version_fails_the_gate(self) -> None:
        pin = f'  CLAUDE_CODE_VERSION: "{PIN}"\n'
        for text, count in (("name: gate\n", 0), (f"env:\n{pin}{pin}", 2)):
            with self.subTest(pins=count):
                self.add(WORKFLOW, text)
                result = self.gate()
                self.assertEqual(result.code, 1, result.out)
                why = f"{WORKFLOW} has {count} lines that pin CLAUDE_CODE_VERSION, not one"
                self.assertIn(f"FAILED plugin types: {why}", result.out)

    def test_a_workflow_that_cannot_be_read_fails_the_gate(self) -> None:
        (self.root / WORKFLOW).unlink()
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(f"FAILED plugin types: cannot read {WORKFLOW}", result.out)

    def test_a_missing_declaration_fails_the_gate_naming_it_and_the_other_steps_still_run(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.marketplace(["alpha"])
        self.commit("the shared types")
        for declaration in DECLARATIONS:
            with self.subTest(declaration=declaration):
                (self.root / "mods" / "alpha" / "check-ran").unlink(missing_ok=True)
                self.git("rm", "--quiet", declaration)
                result = self.gate()
                self.assertEqual(result.code, 1, result.out)
                why = f"{declaration} is missing; refresh the types with {REFRESH}"
                self.assertIn(f"FAILED plugin types: {why}", result.out)
                self.assertIn("gate: 1 of 6 steps failed", result.out)
                self.assertTrue(self.check_ran("alpha"), "the other steps still run")
                self.git("checkout", "--quiet", "HEAD", "--", declaration)

    def test_two_missing_declarations_are_two_failures(self) -> None:
        for declaration in DECLARATIONS:
            self.git("rm", "--quiet", "--force", declaration)
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        for declaration in DECLARATIONS:
            self.assertIn(f"FAILED plugin types: {declaration} is missing", result.out)
        self.assertIn("gate: 2 of 5 steps failed", result.out)

    def test_a_directory_where_a_declaration_belongs_is_a_missing_declaration(self) -> None:
        declaration = DECLARATIONS[0]
        self.git("rm", "--quiet", "--force", declaration)
        (self.root / declaration).mkdir(parents=True)
        result = self.gate()
        self.assertEqual(result.code, 1, result.out)
        self.assertIn(f"FAILED plugin types: {declaration} is missing", result.out)

    def test_a_tracked_file_beside_the_shared_types_fails_the_gate_naming_it(self) -> None:
        beside = (
            f"{PLUGIN_TYPES}/claude-code-mcp/index.d.ts",  # what the engine writes for one machine
            f"{PLUGIN_TYPES}/claude-code/extra.d.ts",
            f"{PLUGIN_TYPES}/tsconfig.json",
            f"{PLUGIN_TYPES}/notes.md",
        )
        for path in beside:
            with self.subTest(path=path):
                self.add(path, "// beside the shared types\n")
                result = self.gate()
                self.assertEqual(result.code, 1, result.out)
                why = f"{path} is not one of the shared types' files ({SHARED_FILES}); remove it"
                self.assertIn(f"FAILED plugin types: {why}", result.out)
                self.assertIn("gate: 1 of 4 steps failed", result.out)
                self.git("rm", "--quiet", "--force", path)

    def test_an_untracked_file_beside_the_shared_types_does_not_fail_the_gate(self) -> None:
        self.add(f"{PLUGIN_TYPES}/.DS_Store", "x", track=False)
        self.add(f"{PLUGIN_TYPES}/claude-code-mcp/index.d.ts", "// one machine\n", track=False)
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)

    def test_a_leak_in_the_shared_types_fails_the_gate_with_its_file_and_line(self) -> None:
        for declaration in DECLARATIONS:
            with self.subTest(declaration=declaration):
                self.add(declaration, f"// fine\n// {LEAK}\n")
                result = self.gate()
                self.assertEqual(result.code, 1, result.out)
                self.assertIn(f"{declaration}:2:// {LEAK}", result.out)
                self.assertIn("FAILED leak check: exit status 1", result.out)
                self.add(declaration, "// fine\n")

    def test_failed_validate_fails_the_gate_naming_the_mod_and_the_other_steps_still_run(
        self,
    ) -> None:
        self.mod("alpha", check=PASSING_CHECK)
        self.mod("beta", check=PASSING_CHECK)
        self.marketplace(["alpha", "beta"])
        self.env["FAKE_CLAUDE_FAIL"] = "validate mods/alpha"
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(
            "FAILED mods/alpha: claude plugin validate mods/alpha: exit status 1", result.out
        )
        self.assertIn(["plugin", "validate", "mods/beta"], self.claude_calls())
        self.assertTrue(self.check_ran("alpha"))
        self.assertTrue(self.check_ran("beta"))
        self.assertIn("gate: 1 of 7 steps failed", result.out)

    def test_failed_test_fails_the_gate_naming_the_mod(self) -> None:
        self.mod("alpha", hooks=True)
        self.marketplace(["alpha"])
        self.env["FAKE_CLAUDE_FAIL"] = "plugin test mods/alpha"
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED mods/alpha: claude plugin test mods/alpha: exit status 1", result.out)

    def test_failed_marketplace_validate_fails_the_gate(self) -> None:
        self.env["FAKE_CLAUDE_FAIL"] = "plugin validate ."
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED marketplace: claude plugin validate .: exit status 1", result.out)

    def test_marketplace_that_cannot_be_read_fails_the_gate(self) -> None:
        self.add(".claude-plugin/marketplace.json", "{not json")
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(
            "FAILED marketplace: cannot read .claude-plugin/marketplace.json", result.out
        )

    def test_listed_source_that_is_not_a_directory_fails_the_gate_naming_the_entry(self) -> None:
        self.marketplace(["ghost"])
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(
            "FAILED marketplace: ghost: source ./mods/ghost is not a directory", result.out
        )

    def test_listed_source_that_is_not_a_path_fails_the_gate_naming_the_entry(self) -> None:
        entry = {"name": "remote", "source": {"source": "github", "repo": "someone/remote"}}
        text = json.dumps({"name": "scratch", "plugins": [entry]}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED marketplace: remote: source ", result.out)

    def test_leak_in_a_tracked_mod_file_fails_the_gate_with_its_file_and_line(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.add("mods/alpha/notes.md", f"fine\n{LEAK}\n")
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(f"mods/alpha/notes.md:2:{LEAK}", result.out)
        self.assertIn("FAILED leak check: exit status 1", result.out)

    def test_leak_deep_in_a_mods_directory_fails_the_gate(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.add("mods/alpha/hooks/deep/er/file.ts", f"// {LEAK}\n")
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(f"mods/alpha/hooks/deep/er/file.ts:1:// {LEAK}", result.out)

    def test_leak_in_the_readme_fails_the_gate_with_its_file_and_line(self) -> None:
        self.add("README.md", f"# scratch\nsee {LEAK}\n")
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(f"README.md:2:see {LEAK}", result.out)

    def test_leak_in_the_marketplace_fails_the_gate_with_its_file_and_line(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"], description=f"see {LEAK}")
        text = (self.root / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8")
        number, line = next(
            (n, line) for n, line in enumerate(text.splitlines(), start=1) if LEAK in line
        )
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn(f".claude-plugin/marketplace.json:{number}:{line}", result.out)

    def test_leaks_outside_every_mods_directory_and_in_untracked_files_pass(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.add("docs/notes.md", f"{LEAK}\n")
        self.add("mods/stray.md", f"{LEAK}\n")
        # The leak check's reach ends at the plugin types' directory, `plugin-types-old` is outside.
        self.add(".github/notes.md", f"{LEAK}\n")
        self.add(f"{PLUGIN_TYPES}-old/claude-code/index.d.ts", f"{LEAK}\n")
        self.add("mods/alpha/scratch.md", f"{LEAK}\n", track=False)
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(result.out.splitlines()[-1], "gate: all 4 steps passed")

    def test_no_file_to_leak_check_fails_the_gate(self) -> None:
        self.git("rm", "--quiet", "--force", "--cached", "README.md")
        self.git("rm", "--quiet", "--force", "--cached", ".claude-plugin/marketplace.json")
        for path in (TYPES_VERSION, *DECLARATIONS):
            self.git("rm", "--quiet", "--force", "--cached", path)
        result = self.gate()
        self.assertEqual(result.code, 1)
        self.assertIn("FAILED leak check: exit status 2", result.out)

    def test_outside_a_repository_exits_2_and_runs_nothing(self) -> None:
        elsewhere = self.scratch / "not-a-repository"
        elsewhere.mkdir()
        env = {**self.env, "GIT_CEILING_DIRECTORIES": str(self.scratch)}
        result = run([sys.executable, str(GATE)], cwd=elsewhere, env=env)
        self.assertEqual(result.code, 2)
        self.assertIn("gate: git rev-parse failed", result.err)
        self.assertEqual(self.claude_calls(), [])

    def test_an_argument_exits_2(self) -> None:
        result = self.gate("--no-such-option")
        self.assertEqual(result.code, 2)
        self.assertIn("--no-such-option", result.err)
        self.assertEqual(self.claude_calls(), [])

    def test_a_mods_name_cannot_end_a_log_line_and_start_a_workflow_command(self) -> None:
        # Untracked, so that the step labels are all that holds the name; the paths of a tracked
        # file under it are the subject of the test below.
        self.mod(HOSTILE, check=FAILING_CHECK, track=False)
        self.marketplace([HOSTILE])
        result = self.gate()
        self.assertEqual(result.code, 1)
        mod = f"mods/{ESCAPED}"
        self.assertEqual(
            command_lines(result.out),
            [
                *VERSION_GROUP,
                "::group::marketplace: claude plugin validate .",
                "::endgroup::",
                f"::group::{mod}: claude plugin validate {mod}",
                "::endgroup::",
                f"::group::{mod}: check",
                "::endgroup::",
                f"::error::{mod}: check: exit status 1",
                "::group::leak check",
                "::endgroup::",
            ],
        )
        lines = result.out.split("\n")
        self.assertIn(f"$ claude plugin validate '{mod}'", lines)
        self.assertIn(f"FAILED {mod}: check: exit status 1", lines)

    def test_a_marketplace_entrys_name_cannot_end_a_log_line_and_start_a_workflow_command(
        self,
    ) -> None:
        entry = {"name": HOSTILE, "source": f"./mods/{HOSTILE}"}
        text = json.dumps({"name": "scratch", "plugins": [entry]}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)
        result = self.gate()
        self.assertEqual(result.code, 1)
        why = f"{ESCAPED}: source ./mods/{ESCAPED} is not a directory of this repository"
        self.assertEqual(
            command_lines(result.out),
            [
                f"::error::marketplace: {why}",
                *VERSION_GROUP,
                "::group::marketplace: claude plugin validate .",
                "::endgroup::",
                "::group::leak check",
                "::endgroup::",
            ],
        )
        self.assertIn(f"FAILED marketplace: {why}", result.out.split("\n"))

    def test_a_tracked_path_with_a_line_end_fails_the_gate_and_stays_out_of_the_leak_check(
        self,
    ) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        for name in LINE_END_NAMES:
            self.add(f"mods/alpha/{name}", f"see {LEAK}\n")
        self.add("mods/alpha/notes.md", f"see {LEAK}\n")
        result = self.gate()
        self.assertEqual(result.code, 1)
        first = "tracked path mods/alpha/a%0A::error::boom%0Ab.md holds CR or LF"
        second = "tracked path mods/alpha/c%0D::warning::more%0Dd.md holds CR or LF"
        self.assertEqual(
            command_lines(result.out),
            [
                f"::error::leak check: {first}",
                f"::error::leak check: {second}",
                *VERSION_GROUP,
                "::group::marketplace: claude plugin validate .",
                "::endgroup::",
                "::group::mods/alpha: claude plugin validate mods/alpha",
                "::endgroup::",
                "::group::leak check",
                "::endgroup::",
                "::error::leak check: exit status 1",
            ],
        )
        lines = result.out.split("\n")
        self.assertIn("$ python3 leak_check.py -- 7 files", lines)
        self.assertIn(f"mods/alpha/notes.md:1:see {LEAK}", lines)
        self.assertIn(f"FAILED leak check: {first}", lines)
        self.assertIn(f"FAILED leak check: {second}", lines)
        self.assertIn("gate: 3 of 6 steps failed", lines)
        self.assertNotIn("\r", result.out)

    def test_a_tracked_path_with_a_line_end_outside_the_leak_checks_files_passes(self) -> None:
        self.mod("alpha")
        self.marketplace(["alpha"])
        self.add("docs/a\n::error::boom\nb.md", "notes\n")
        self.add("mods/c\rd.md", "notes\n")
        result = self.gate()
        self.assertEqual(result.code, 0, result.out)
        self.assertEqual(result.out.splitlines()[-1], "gate: all 4 steps passed")


if __name__ == "__main__":
    unittest.main()
