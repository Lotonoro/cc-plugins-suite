"""What the test modules share: run a command as a child and read what it printed."""

from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Optional, Sequence


@dataclass(frozen=True)
class Result:
    code: int
    out: str
    err: str


def run(argv: Sequence[str], cwd: Path, env: Optional[Dict[str, str]] = None) -> Result:
    done = subprocess.run(list(argv), cwd=cwd, env=env, capture_output=True)
    return Result(
        done.returncode,
        done.stdout.decode("utf-8", errors="replace"),
        done.stderr.decode("utf-8", errors="replace"),
    )


# What a scratch repository's git needs to run the same on every machine: none of the user's
# configuration, and an identity to commit as.
GIT_ENV = {
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "scratch",
    "GIT_AUTHOR_EMAIL": "scratch@example.invalid",
    "GIT_COMMITTER_NAME": "scratch",
    "GIT_COMMITTER_EMAIL": "scratch@example.invalid",
}


def scratch_git(root: Path, env: Dict[str, str], *args: str) -> str:
    """Runs git in a scratch repository and returns what it printed; raises when it fails."""
    done = subprocess.run(["git", *args], cwd=root, env=env, check=True, capture_output=True)
    return done.stdout.decode("utf-8").strip()
