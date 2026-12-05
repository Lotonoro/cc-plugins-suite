"""The CI gate: what every pull request must pass, whichever branch it targets.

    python3 .github/gate.py

Run it from anywhere inside the repository, with no argument. It runs every step below even
when an earlier one fails, so one run names every failure, and it exits 1 when any step failed.

1. `claude --version`, first, so that the log shows which CLI the run used.
2. `.github/plugin-types/VERSION` must hold the version the workflow pins as
   `CLAUDE_CODE_VERSION`. The declarations beside it, which the TypeScript mods' checks type-check
   against, carry no version of their own, so `refresh_plugin_types.py` writes it; a CLI bump that
   leaves them behind fails here, naming both versions.
3. `claude plugin validate .`, on the marketplace.
4. For every mod `.claude-plugin/marketplace.json` lists, found by its `source` directory:
   `claude plugin validate <mod>`, and `claude plugin test <mod>` when the mod has a `hooks/`
   directory.
5. For every directory under `mods/`, listed or not, and for every listed mod: the mod's own
   check, when it has one. A mod's pull request thus runs its suite before the pull request that
   lists it, and a new mod or a new suite edits nothing here.
6. The leak check, `leak_check.py` beside this file, over every tracked file under a mod's
   directory (`mods/<name>/...`, as `git ls-files` lists them, since a mod's directory is what an
   install copies) and over `README.md` and `.claude-plugin/marketplace.json`, which the
   marketplace's page shows. A path among them that holds CR or LF fails the gate by name and is
   left out, since the check prints a path as it is and the log ends a line at either.

A mod declares its check as an executable file named `check` at the mod's root. The gate runs it
from the mod's directory, and its exit status is the step's: 0 passes. A `check` that is not
executable fails the step. A check that must run on Python 3.9 starts `python3`, which the
workflow puts first on PATH; `/usr/bin/python3` is the runner image's own Python.

A check of a TypeScript mod finds two things the gate does not make. `tsc`, the pinned TypeScript's,
is first on PATH, where the workflow puts it. `FLEA_PLUGIN_TYPES` is the absolute path of
`.github/plugin-types`, with the engine's `claude-code` and `claude-code-tools` declarations in
it; the gate sets it over any value the caller had, and only for a mod's check. A check reads the
declarations from there, and the gate copies nothing into a mod.

A listed mod's check cannot go missing unnoticed. When a mod the marketplace lists has an
executable `check` on the pull request's base and none in the working tree, whether the pull
request deleted it or renamed it, the gate fails and names the mod. A mod that drops its check on
purpose does so in the open: the same pull request removes the mod from the marketplace. The base
is the merge base of HEAD and `origin/<GITHUB_BASE_REF>`: a pull request run names its target
branch in that variable, and the workflow's checkout fetches the branch with its history
(`fetch-depth: 0`), so a run that cannot find its base fails. The merge base, not the branch's
tip, keeps a check the branch gained after the pull request was cut from being taken for one the
pull request removed. A local run has no such variable and compares with `origin/main`; when that
does not exist it says so and compares nothing.

No step has a timeout of its own. The workflow's `timeout-minutes` bounds the run, and the last
`::group::` line of the log names the step that was running.

Exit status: 0 every step passed, 1 a step failed, 2 the gate could not start (an argument, or
no git repository around the current directory).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Set, Tuple

LEAK_CHECK = Path(__file__).resolve().with_name("leak_check.py")
MARKETPLACE = ".claude-plugin/marketplace.json"
README = "README.md"

# The workflow pins the CLI on a line of its own, which the workflow's tests hold to this shape, and
# the committed plugin types keep the version of the CLI that wrote them in a file of their own.
WORKFLOW = ".github/workflows/gate.yml"
CLI_PIN = re.compile(r'(?m)^  CLAUDE_CODE_VERSION: "(\d+\.\d+\.\d+)"$')
PLUGIN_TYPES = ".github/plugin-types"
VERSION_FILE = "VERSION"
REFRESH = ".github/refresh_plugin_types.py"

# The variable that gives a mod's check the path of the plugin types.
TYPES_VARIABLE = "FLEA_PLUGIN_TYPES"

# The remote the checkout fetches from, and the branch a local run compares with.
REMOTE = "origin"
DEFAULT_BASE = "main"

# What git lists a file that is executable and not a link as, in a tree.
EXECUTABLE_MODE = "100755"

REMOVED_CHECK = (
    "removed: the mod has no check now, and had an executable one on the base; "
    "to drop a mod's check on purpose, remove the mod from the marketplace in the same pull request"
)

EXIT_PASSED = 0
EXIT_FAILED = 1
EXIT_UNSTARTED = 2

Problem = Tuple[str, str]  # a step that cannot be run: its label, and why


class StartError(Exception):
    """The gate cannot start: git is missing, or the current directory is not in a repository."""


@dataclass(frozen=True)
class Step:
    label: str
    argv: Tuple[str, ...]
    cwd: Path
    command: str = ""  # what the log shows as the command; the arguments joined when empty
    env: Tuple[Tuple[str, str], ...] = ()  # set over the gate's own environment, not instead of it

    def shown(self) -> str:
        return self.command or shlex.join(self.argv)


def escape(text: str) -> str:
    """The text with `%`, CR and LF escaped, as GitHub's workflow commands escape their data."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def say(text: str) -> None:
    """Prints a line of the log, escaped.

    The runner reads a line that starts with `::` as a workflow command and ends a line at CR as
    well as LF, so a name the pull request chose, a mod's directory or a marketplace entry's,
    must not hold a line end, wherever the line shows it.
    """
    print(escape(text), flush=True)


def git(root: Optional[Path], *args: str) -> bytes:
    """What a git command prints; raises StartError when git cannot run it or it fails."""
    try:
        done = subprocess.run(["git", *args], cwd=root, capture_output=True)
    except OSError as err:
        raise StartError(f"cannot run git: {err.strerror or err}") from err
    if done.returncode != 0:
        detail = done.stderr.decode("utf-8", errors="replace").strip()
        raise StartError(f"git {args[0]} failed: {detail or f'exit status {done.returncode}'}")
    return done.stdout


def repository_root() -> Path:
    return Path(os.fsdecode(git(None, "rev-parse", "--show-toplevel")).strip())


def read_text(root: Path, relative: str) -> str:
    """A file of the repository as text; raises ValueError, saying why, when it cannot be read."""
    try:
        return (root / relative).read_text(encoding="utf-8")
    except OSError as err:
        raise ValueError(f"cannot read {relative}: {err.strerror or err}") from err
    except ValueError as err:  # the bytes are not UTF-8
        raise ValueError(f"cannot read {relative}: {err}") from err


def pinned_version(root: Path) -> str:
    """The CLI version the workflow pins; raises ValueError, saying why, when it cannot be read."""
    pins = CLI_PIN.findall(read_text(root, WORKFLOW))
    if len(pins) != 1:
        raise ValueError(f"{WORKFLOW} has {len(pins)} lines that pin CLAUDE_CODE_VERSION, not one")
    return pins[0]


def plugin_types_problems(root: Path) -> List[Problem]:
    """What keeps the committed plugin types from being the pinned CLI's, if anything does.

    The declarations carry no version of their own, so `refresh_plugin_types.py` writes the version
    of the CLI that made them beside them, and it must be the one the workflow pins: a CLI bump
    that leaves the types behind fails here, and not as a type error in some mod.
    """
    label = "plugin types"
    try:
        pinned = pinned_version(root)
    except ValueError as err:
        return [(label, str(err))]
    version = f"{PLUGIN_TYPES}/{VERSION_FILE}"
    try:
        written = read_text(root, version).strip()
    except ValueError as err:
        return [(label, f"{err}; refresh the types with {REFRESH}")]
    if written != pinned:
        why = f"{version} says {written!r}, and the workflow pins {pinned!r}"
        return [(label, f"{why}; refresh them with {REFRESH}")]
    return []


def tracked_files(root: Path) -> List[str]:
    names = os.fsdecode(git(root, "ls-files", "-z")).split("\0")
    return [name for name in names if name]


def files_to_leak_check(tracked: Iterable[str]) -> List[str]:
    """The tracked files the leak check covers: under a mod's directory, README and marketplace."""
    return [
        path
        for path in tracked
        if path in (README, MARKETPLACE) or (path.startswith("mods/") and path.count("/") >= 2)
    ]


def local_directory(root: Path, source: object) -> Optional[str]:
    """A marketplace entry's source as a path relative to the root, if it is a directory there."""
    if not isinstance(source, str):
        return None
    relative = os.path.normpath(source)
    return relative if (root / relative).is_dir() else None


def listed_mods(root: Path) -> Tuple[List[str], List[Problem]]:
    """The directories the marketplace lists, and what is wrong with its listing."""
    try:
        data = json.loads((root / MARKETPLACE).read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        return [], [("marketplace", f"cannot read {MARKETPLACE}: {err}")]
    plugins = data.get("plugins") if isinstance(data, dict) else None
    if not isinstance(plugins, list):
        return [], [("marketplace", f"{MARKETPLACE} has no list of plugins")]
    mods: List[str] = []
    problems: List[Problem] = []
    for entry in plugins:
        name = entry.get("name") if isinstance(entry, dict) else None
        source = entry.get("source") if isinstance(entry, dict) else None
        directory = local_directory(root, source)
        if directory is None:
            problem = f"{name}: source {source} is not a directory of this repository"
            problems.append(("marketplace", problem))
        elif directory not in mods:
            mods.append(directory)
    return mods, problems


def mod_directories(root: Path) -> List[str]:
    mods = root / "mods"
    if not mods.is_dir():
        return []
    return [f"mods/{entry.name}" for entry in mods.iterdir() if entry.is_dir()]


def check_path(mod: str) -> str:
    """A mod's declared check, as a path relative to the root, the way git lists it."""
    return Path(mod, "check").as_posix()


def executable_files(root: Path, commit: str, paths: Sequence[str]) -> Set[str]:
    """Which of the paths are executable files in the commit's tree."""
    if not paths:
        return set()
    listing = os.fsdecode(git(root, "ls-tree", "-z", commit, "--", *paths))
    found: Set[str] = set()
    for entry in listing.split("\0"):
        info, _, path = entry.partition("\t")
        if info.startswith(f"{EXECUTABLE_MODE} "):
            found.add(path)
    return found


def checks_on_base(
    root: Path, mods: Sequence[str], branch: str
) -> Tuple[Set[str], List[Problem]]:
    """The mods' checks, as `check_path` gives them, that are executable on the pull request's base.

    `branch` is what GITHUB_BASE_REF holds: the pull request's target branch in a pull request run,
    empty in a local one. A pull request run that cannot find its base is a failure, since passing
    would leave every removed check unnoticed; a local run says so and goes on.
    """
    ref = f"{REMOTE}/{branch or DEFAULT_BASE}"
    try:
        base = os.fsdecode(git(root, "merge-base", "HEAD", ref)).strip()
        found = executable_files(root, base, [check_path(mod) for mod in mods])
    except StartError as err:
        if branch:
            why = (
                f"cannot compare the mods' checks with {ref} ({err}); "
                "the checkout must fetch it with its history"
            )
            return set(), [("base", why)]
        say(
            f"gate: no base to compare the mods' checks with ({err}); "
            "a check removed from a listed mod would go unnoticed"
        )
        return set(), []
    say(f"gate: the mods' checks are compared with {base}, the merge base of HEAD and {ref}")
    return found, []


def claude_step(root: Path, subject: str, verb: str, target: str) -> Step:
    label = f"{subject}: claude plugin {verb} {target}"
    return Step(label, ("claude", "plugin", verb, target), root)


def plan(root: Path, tracked: Sequence[str], base_branch: str) -> Tuple[List[Step], List[Problem]]:
    listed, problems = listed_mods(root)
    listed_set: Set[str] = set(listed)
    had_check, base_problems = checks_on_base(root, listed, base_branch)
    problems.extend(base_problems)
    problems.extend(plugin_types_problems(root))
    types_path = ((TYPES_VARIABLE, str(root / PLUGIN_TYPES)),)
    steps = [
        Step("claude --version", ("claude", "--version"), root),
        claude_step(root, "marketplace", "validate", "."),
    ]
    for mod in sorted(listed_set | set(mod_directories(root))):
        if mod in listed_set:
            steps.append(claude_step(root, mod, "validate", mod))
            if (root / mod / "hooks").is_dir():
                steps.append(claude_step(root, mod, "test", mod))
        check = root / mod / "check"
        if not check.is_file():
            if check_path(mod) in had_check:
                problems.append((f"{mod}: check", REMOVED_CHECK))
            continue
        if os.access(check, os.X_OK):
            steps.append(Step(f"{mod}: check", ("./check",), root / mod, env=types_path))
        else:
            problems.append((f"{mod}: check", "not executable"))
    # The leak check prints a path as it is, and the log ends a line at CR as well as LF, so a path
    # that holds either is named here, escaped, and left out of what the check is given.
    files: List[str] = []
    for path in files_to_leak_check(tracked):
        if "\r" in path or "\n" in path:
            problems.append(("leak check", f"tracked path {path} holds CR or LF"))
        else:
            files.append(path)
    command = f"python3 {LEAK_CHECK.name} -- {len(files)} files"
    steps.append(Step("leak check", (sys.executable, str(LEAK_CHECK), "--", *files), root, command))
    return steps, problems


def run_step(step: Step) -> Optional[str]:
    """Runs a step with its output going straight to the log; returns why it failed, if it did."""
    say(f"::group::{step.label}")
    say(f"$ {step.shown()}")
    environment = {**os.environ, **dict(step.env)}
    try:
        done = subprocess.run(step.argv, cwd=step.cwd, env=environment, stdin=subprocess.DEVNULL)
    except OSError as err:
        reason: Optional[str] = f"cannot run {step.argv[0]}: {err.strerror or err}"
    else:
        reason = None if done.returncode == 0 else f"exit status {done.returncode}"
    say("::endgroup::")
    return reason


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="gate.py",
        description="Run the CI gate on the repository the current directory is in.",
        epilog="Exit status: 0 every step passed, 1 a step failed, 2 the gate could not start.",
    )
    parser.parse_args(argv)
    try:
        root = repository_root()
        tracked = tracked_files(root)
    except StartError as err:
        print(f"gate: {err}", file=sys.stderr)
        return EXIT_UNSTARTED
    steps, problems = plan(root, tracked, os.environ.get("GITHUB_BASE_REF", ""))
    failures: List[str] = []
    for label, why in problems:
        failures.append(f"{label}: {why}")
        say(f"::error::{label}: {why}")
    for step in steps:
        reason = run_step(step)
        if reason is not None:
            failures.append(f"{step.label}: {reason}")
            say(f"::error::{step.label}: {reason}")
    total = len(steps) + len(problems)
    if not failures:
        say(f"gate: all {total} steps passed")
        return EXIT_PASSED
    say(f"gate: {len(failures)} of {total} steps failed")
    for failure in failures:
        say(f"FAILED {failure}")
    return EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main())
