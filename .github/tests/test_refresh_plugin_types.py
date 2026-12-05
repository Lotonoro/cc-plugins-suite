"""Tests for the refresh of the shared plugin types: what it refuses, where it loads a mod from,
and what it copies.

The script runs in a scratch repository with a fake `claude` first on PATH. The fake reports the
version it is told to, and when it is asked to load a mod it records the call and writes the
declarations a logged-in engine writes into that mod, so what is tested is the script's choices,
not the engine's.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, Dict, List, Sequence

from support import GIT_ENV, Result, run, scratch_git

REFRESH = Path(__file__).resolve().parents[1] / "refresh_plugin_types.py"

PIN = "2.0.0"
WORKFLOW = f'env:\n  CLAUDE_CODE_VERSION: "{PIN}"\n'

# The directories the engine writes, and the three of them that the refresh keeps.
ENGINE_WRITES = ("claude-code", "claude-code-tools", "claude-code-mcp")
SHARED = ("claude-code", "claude-code-tools")

# Reports $FAKE_CLAUDE_VERSION when asked for a version. Asked to load a mod, it appends what it
# was given and what the mod held to $FAKE_CLAUDE_LOG, then acts as $FAKE_CLAUDE_MODE says: "fail"
# exits 3, "hang" sleeps, "no-types" and "one-dir" write less than an engine does, and "unreadable"
# leaves a link in the declarations that points nowhere.
FAKE_CLAUDE = """\
#!/usr/bin/env python3
import json
import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
version = os.environ["FAKE_CLAUDE_VERSION"]
if args == ["--version"]:
    print(version + " (fake claude)")
    sys.exit(0)

mode = os.environ.get("FAKE_CLAUDE_MODE", "")
names = {"no-types": [], "one-dir": ["claude-code"]}.get(
    mode, ["claude-code", "claude-code-tools", "claude-code-mcp"]
)
plugin_dir = Path(args[args.index("--plugin-dir") + 1])
held = {
    str(path.relative_to(plugin_dir)): path.read_text(encoding="utf-8")
    for path in sorted(plugin_dir.rglob("*"))
    if path.is_file()
}
record = {
    "args": args,
    "cwd": os.getcwd(),
    "plugin_dir": str(plugin_dir),
    "held": held,
    "will_write": names,
}
with open(os.environ["FAKE_CLAUDE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps(record) + "\\n")

if mode == "hang":
    time.sleep(20)
if mode == "fail":
    sys.exit(3)
types = plugin_dir / ".claude-plugin" / "types"
for name in names:
    (types / name).mkdir(parents=True)
    (types / name / "index.d.ts").write_text("// " + name + " from " + version + "\\n")
if names:
    (types / "tsconfig.json").write_text("{}\\n")
if mode == "unreadable":
    os.symlink("nowhere", types / "claude-code" / "dangling.d.ts")
"""


class RefreshTest(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.root = self.scratch / "repo"
        self.root.mkdir()
        self.types = self.root / ".github" / "plugin-types"
        self.log = self.scratch / "claude.log"
        bin_dir = self.scratch / "bin"
        bin_dir.mkdir()
        (bin_dir / "claude").write_text(FAKE_CLAUDE, encoding="utf-8")
        (bin_dir / "claude").chmod(0o755)
        self.env: Dict[str, str] = {
            **os.environ,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "FAKE_CLAUDE_LOG": str(self.log),
            "FAKE_CLAUDE_VERSION": PIN,
            **GIT_ENV,
        }
        self.env.pop("FAKE_CLAUDE_MODE", None)
        self.git("init", "--quiet")
        self.add(".github/workflows/gate.yml", WORKFLOW)
        self.add("mods/plain/README.md", "A mod with no TypeScript.\n")
        self.add("mods/alpha/tsconfig.json", "{}\n")
        self.add("mods/alpha/hooks/hook.ts", "export {}\n")
        self.add("mods/beta/tsconfig.json", "{}\n")
        self.marketplace(["plain", "alpha", "beta"])
        self.git("commit", "--quiet", "-m", "scratch")

    def git(self, *args: str) -> str:
        return scratch_git(self.root, self.env, *args)

    def add(self, relative: str, content: str, *, track: bool = True) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        if track:
            self.git("add", relative)

    def marketplace(self, listed: Sequence[str]) -> None:
        plugins = [{"name": name, "source": f"./mods/{name}"} for name in listed]
        text = json.dumps({"name": "scratch", "plugins": plugins}, indent=2) + "\n"
        self.add(".claude-plugin/marketplace.json", text)

    def refresh(self, *args: str) -> Result:
        return run([sys.executable, str(REFRESH), *args], cwd=self.root, env=self.env)

    def engine_calls(self) -> List[Dict[str, Any]]:
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def earlier_copy(self, version: str) -> None:
        """Puts types of another version where the refresh puts its own, as an earlier one did."""
        self.add(".github/plugin-types/VERSION", f"{version}\n", track=False)
        self.add(".github/plugin-types/claude-code/old.d.ts", "// old\n", track=False)

    def assert_types_untouched(self, version: str) -> None:
        self.assertEqual((self.types / "VERSION").read_text(encoding="utf-8"), f"{version}\n")
        self.assertTrue((self.types / "claude-code" / "old.d.ts").exists())

    def test_refresh_copies_the_two_shared_directories_and_records_the_version(self) -> None:
        result = self.refresh()
        self.assertEqual(result.code, 0, result.out + result.err)
        self.assertEqual(
            sorted(path.name for path in self.types.iterdir()), ["VERSION", *SHARED]
        )
        self.assertEqual((self.types / "VERSION").read_text(encoding="utf-8"), f"{PIN}\n")
        for name in SHARED:
            declarations = self.types / name / "index.d.ts"
            self.assertEqual(declarations.read_text(encoding="utf-8"), f"// {name} from {PIN}\n")

    def test_refresh_leaves_out_the_declarations_of_the_machines_mcp_tools(self) -> None:
        result = self.refresh()
        self.assertEqual(result.code, 0, result.out + result.err)
        (call,) = self.engine_calls()
        self.assertEqual(call["will_write"], list(ENGINE_WRITES))
        self.assertFalse((self.types / "claude-code-mcp").exists())
        self.assertFalse((self.types / "tsconfig.json").exists())

    def test_refresh_replaces_the_earlier_copy_instead_of_merging_into_it(self) -> None:
        self.earlier_copy("1.0.0")
        result = self.refresh()
        self.assertEqual(result.code, 0, result.out + result.err)
        self.assertFalse((self.types / "claude-code" / "old.d.ts").exists())
        self.assertEqual((self.types / "VERSION").read_text(encoding="utf-8"), f"{PIN}\n")

    def test_refresh_loads_the_first_listed_typescript_mod_from_a_copy_outside_the_repository(
        self,
    ) -> None:
        result = self.refresh()
        self.assertEqual(result.code, 0, result.out + result.err)
        (call,) = self.engine_calls()
        self.assertEqual(call["args"], ["-p", "say ok", "--plugin-dir", call["plugin_dir"]])
        plugin_dir = Path(call["plugin_dir"])
        cwd = Path(call["cwd"])
        self.assertEqual(plugin_dir.parts[-2:], ("mods", "alpha"))
        self.assertTrue(plugin_dir.resolve().is_relative_to(cwd.resolve()))
        self.assertFalse(cwd.resolve().is_relative_to(self.root.resolve()))
        self.assertFalse(cwd.exists(), "the copy is removed once the refresh is done")
        self.assertFalse((self.root / "mods" / "alpha" / ".claude-plugin").exists())

    def test_refresh_copies_what_head_holds_and_nothing_else(self) -> None:
        self.add("mods/alpha/untracked.txt", "untracked\n", track=False)
        stale = "mods/alpha/.claude-plugin/types/claude-code/stale.d.ts"
        self.add(stale, "// stale\n", track=False)
        self.add("mods/alpha/tsconfig.json", '{"edited": true}\n', track=False)
        result = self.refresh()
        self.assertEqual(result.code, 0, result.out + result.err)
        (call,) = self.engine_calls()
        self.assertEqual(sorted(call["held"]), ["hooks/hook.ts", "tsconfig.json"])
        self.assertEqual(call["held"]["tsconfig.json"], "{}\n")
        self.assertFalse((self.types / "claude-code" / "stale.d.ts").exists())

    def test_refresh_refuses_a_cli_that_is_not_exactly_the_pinned_version(self) -> None:
        self.earlier_copy("0.0.1")
        for version in ("1.0.0", "2.0.0.1", "2.0"):
            with self.subTest(version=version):
                self.env["FAKE_CLAUDE_VERSION"] = version
                result = self.refresh()
                self.assertEqual(result.code, 1, result.out + result.err)
                self.assertIn(f"claude is {version}, and the workflow pins {PIN}", result.err)
                self.assertEqual(self.engine_calls(), [])
                self.assert_types_untouched("0.0.1")

    def test_refresh_refuses_when_the_engine_fails(self) -> None:
        self.earlier_copy("0.0.1")
        self.env["FAKE_CLAUDE_MODE"] = "fail"
        result = self.refresh()
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("the engine exited with status 3", result.err)
        self.assert_types_untouched("0.0.1")

    def test_refresh_stops_an_engine_that_does_not_finish_within_the_timeout(self) -> None:
        self.earlier_copy("0.0.1")
        self.env["FAKE_CLAUDE_MODE"] = "hang"
        started = time.monotonic()
        result = self.refresh("--timeout", "1")
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("the engine did not finish within 1 s", result.err)
        self.assertLess(time.monotonic() - started, 15)
        self.assert_types_untouched("0.0.1")

    def test_refresh_refuses_when_the_engine_wrote_no_declarations(self) -> None:
        self.earlier_copy("0.0.1")
        self.env["FAKE_CLAUDE_MODE"] = "no-types"
        result = self.refresh()
        self.assertEqual(result.code, 1, result.out + result.err)
        missing = "the engine wrote no declarations for claude-code, claude-code-tools"
        self.assertIn(missing, result.err)
        self.assert_types_untouched("0.0.1")

    def test_refresh_refuses_when_one_of_the_shared_directories_is_missing(self) -> None:
        self.earlier_copy("0.0.1")
        self.env["FAKE_CLAUDE_MODE"] = "one-dir"
        result = self.refresh()
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("the engine wrote no declarations for claude-code-tools", result.err)
        self.assert_types_untouched("0.0.1")

    def test_a_copy_that_fails_leaves_no_version_for_the_gate_to_trust(self) -> None:
        self.earlier_copy(PIN)
        self.env["FAKE_CLAUDE_MODE"] = "unreadable"
        result = self.refresh()
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("cannot copy the declarations", result.err)
        self.assertFalse((self.types / "VERSION").exists())

    def test_refresh_refuses_when_no_listed_mod_has_a_tsconfig(self) -> None:
        self.marketplace(["plain"])
        result = self.refresh()
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("no mod the marketplace lists has a tsconfig.json", result.err)
        self.assertEqual(self.engine_calls(), [])

    def test_refresh_refuses_when_there_is_no_claude(self) -> None:
        env = {**self.env, "PATH": "/usr/bin:/bin"}
        result = run([sys.executable, str(REFRESH)], cwd=self.root, env=env)
        self.assertEqual(result.code, 1, result.out + result.err)
        self.assertIn("cannot run claude", result.err)

    def test_refresh_cannot_start_without_a_pin_to_compare_with(self) -> None:
        for text in ("env:\n", WORKFLOW + WORKFLOW):
            with self.subTest(text=text):
                self.add(".github/workflows/gate.yml", text, track=False)
                result = self.refresh()
                self.assertEqual(result.code, 2, result.out + result.err)
                self.assertIn("CLAUDE_CODE_VERSION", result.err)
                self.assertEqual(self.engine_calls(), [])
        (self.root / ".github" / "workflows" / "gate.yml").unlink()
        result = self.refresh()
        self.assertEqual(result.code, 2, result.out + result.err)
        self.assertIn("cannot read .github/workflows/gate.yml", result.err)

    def test_refresh_cannot_start_outside_a_repository(self) -> None:
        elsewhere = self.scratch / "not-a-repository"
        elsewhere.mkdir()
        env = {**self.env, "GIT_CEILING_DIRECTORIES": str(self.scratch)}
        result = run([sys.executable, str(REFRESH)], cwd=elsewhere, env=env)
        self.assertEqual(result.code, 2, result.out + result.err)
        self.assertIn("git rev-parse failed", result.err)
        self.assertEqual(self.engine_calls(), [])

    def test_a_timeout_that_is_not_a_number_exits_2(self) -> None:
        result = self.refresh("--timeout", "soon")
        self.assertEqual(result.code, 2, result.out + result.err)
        self.assertIn("--timeout", result.err)
        self.assertEqual(self.engine_calls(), [])


if __name__ == "__main__":
    unittest.main()
