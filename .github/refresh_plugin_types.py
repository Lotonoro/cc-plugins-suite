"""Refreshes .github/plugin-types from the CLI the workflow pins.

    python3 .github/refresh_plugin_types.py [--timeout SECONDS]

The TypeScript mods' checks type-check against the engine's own declarations. The engine writes
them into `<mod>/.claude-plugin/types` only when a logged-in engine loads the mod, which a CI
runner cannot do, so the repository keeps one copy in `.github/plugin-types`, and the gate hands its
path to every mod's check in $FLEA_PLUGIN_TYPES. For one CLI version, `claude-code` and
`claude-code-tools` are the same in every mod. `claude-code-mcp` lists the MCP tools of the machine
that wrote it, so it is never copied.

The declarations carry no version of their own, so the script:

1. refuses unless `claude --version` is exactly the version the workflow pins, `CLAUDE_CODE_VERSION`
   in .github/workflows/gate.yml;
2. copies the first listed mod that has a tsconfig.json out of HEAD with `git archive`, into a
   temporary directory, so that no untracked or ignored file comes along, an earlier copy of the
   declarations among them;
3. loads that copy in the engine once, `claude -p "say ok" --plugin-dir <copy>`, run from the
   temporary directory. That is one model call, so the CLI must be logged in, and it is stopped
   after --timeout seconds, 300 by default;
4. replaces `claude-code` and `claude-code-tools` in .github/plugin-types with what the engine
   wrote, and writes VERSION, the pinned version, last. A copy that fails halfway leaves no VERSION,
   and the gate fails on a missing one.

Exit status: 0 refreshed, 1 refused or failed, 2 could not start (an argument, no git repository
around the current directory, or no pinned version to compare with).
"""

from __future__ import annotations

import argparse
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Optional, Sequence

import gate

# The declarations every mod shares; the engine writes `claude-code-mcp` beside them.
SHARED = ("claude-code", "claude-code-tools")
PROMPT = "say ok"

DEFAULT_TIMEOUT = 300
SHORT_TIMEOUT = 120  # for the commands that only read the version or unpack a mod

EXIT_REFRESHED = 0
EXIT_REFUSED = 1
EXIT_UNSTARTED = 2


class Refused(Exception):
    """The refresh cannot go on; the message says why."""


def say(text: str) -> None:
    print(f"refresh_plugin_types: {text}", flush=True)


def cli_version() -> str:
    """What `claude --version` prints before its first space: the version, as `2.1.332`."""
    try:
        done = subprocess.run(
            ["claude", "--version"],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=SHORT_TIMEOUT,
        )
    except OSError as err:
        raise Refused(f"cannot run claude: {err.strerror or err}") from err
    except subprocess.TimeoutExpired as err:
        raise Refused(f"claude --version did not finish within {SHORT_TIMEOUT} s") from err
    words = done.stdout.decode("utf-8", errors="replace").split()
    if done.returncode != 0 or not words:
        raise Refused(f"claude --version failed: exit status {done.returncode}")
    return words[0]


def first_typescript_mod(root: Path) -> str:
    """The first mod the marketplace lists that has a tsconfig.json."""
    entries, problems = gate.listed_mods(root)
    for _, mod in entries:
        if (root / mod / "tsconfig.json").is_file():
            return mod
    detail = "".join(f"; {why}" for _, why in problems)
    raise Refused(f"no mod the marketplace lists has a tsconfig.json{detail}")


def extract(root: Path, mod: str, into: Path) -> None:
    """Puts the mod as HEAD holds it into the directory, and nothing else of the mod."""
    try:
        archive = gate.git(root, "archive", "--format=tar", "HEAD", "--", mod)
        subprocess.run(
            ["tar", "-x", "-f", "-", "-C", str(into)],
            input=archive,
            check=True,
            capture_output=True,
            timeout=SHORT_TIMEOUT,
        )
    except (gate.StartError, OSError, subprocess.SubprocessError) as err:
        raise Refused(f"cannot copy {mod} out of HEAD: {err}") from err


def load_in_engine(plugin_dir: Path, work: Path, timeout: int) -> None:
    """Runs the engine once with the mod loaded, from the directory the mod's copy is in."""
    argv = ["claude", "-p", PROMPT, "--plugin-dir", str(plugin_dir)]
    say(f"$ {shlex.join(argv)}  (one model call, stopped after {timeout} s)")
    try:
        done = subprocess.run(argv, cwd=work, stdin=subprocess.DEVNULL, timeout=timeout)
    except subprocess.TimeoutExpired as err:
        raise Refused(f"the engine did not finish within {timeout} s") from err
    except OSError as err:
        raise Refused(f"cannot run claude: {err.strerror or err}") from err
    if done.returncode != 0:
        raise Refused(f"the engine exited with status {done.returncode}")


def replace_types(written: Path, types: Path, version: str) -> None:
    """Puts the shared declarations the engine wrote where the repository keeps them."""
    missing = [name for name in SHARED if not (written / name).is_dir()]
    if missing:
        raise Refused(f"the engine wrote no declarations for {', '.join(missing)} (logged in?)")
    try:
        types.mkdir(parents=True, exist_ok=True)
        (types / gate.VERSION_FILE).unlink(missing_ok=True)
        for name in SHARED:
            if (types / name).exists():
                shutil.rmtree(types / name)
            shutil.copytree(written / name, types / name)
        (types / gate.VERSION_FILE).write_text(f"{version}\n", encoding="utf-8")
    except OSError as err:
        raise Refused(f"cannot copy the declarations: {err}") from err


def refresh(root: Path, pinned: str, timeout: int) -> None:
    actual = cli_version()
    if actual != pinned:
        raise Refused(f"claude is {actual}, and the workflow pins {pinned}; run it with that one")
    mod = first_typescript_mod(root)
    with tempfile.TemporaryDirectory(prefix="plugin-types-") as scratch:
        work = Path(scratch)
        extract(root, mod, work)
        plugin_dir = work / mod
        load_in_engine(plugin_dir, work, timeout)
        replace_types(plugin_dir / ".claude-plugin" / "types", root / gate.PLUGIN_TYPES, pinned)
    say(f"{gate.PLUGIN_TYPES} holds the declarations of CLI {pinned}, loaded from {mod}")


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="refresh_plugin_types.py",
        description="Refresh .github/plugin-types from the CLI the workflow pins.",
        epilog="Exit status: 0 refreshed, 1 refused or failed, 2 could not start.",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_TIMEOUT,
        metavar="SECONDS",
        help=f"stop the engine after this long (default {DEFAULT_TIMEOUT})",
    )
    args = parser.parse_args(argv)
    try:
        root = gate.repository_root()
        pinned = gate.pinned_version(root)
    except (gate.StartError, ValueError) as err:
        print(f"refresh_plugin_types: {err}", file=sys.stderr)
        return EXIT_UNSTARTED
    try:
        refresh(root, pinned, args.timeout)
    except Refused as err:
        print(f"refresh_plugin_types: {err}", file=sys.stderr)
        return EXIT_REFUSED
    return EXIT_REFRESHED


if __name__ == "__main__":
    sys.exit(main())
