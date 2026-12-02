"""The project a working directory belongs to: its repository's common git directory.

A repository's worktrees all share one common git directory, so they are one project, and a
submodule keeps a git directory of its own, so it is a project of its own. A directory in no
repository is its own project. The layout is read by hand, from the `.git` directory or file and the
worktree's `commondir` file, so no `git` process runs for a verb that may be started many times a
minute, and the answer does not depend on one being installed.
"""

from __future__ import annotations

import logging
import os
from typing import Optional

logger = logging.getLogger(__name__)

_GIT = ".git"
_GITDIR_PREFIX = "gitdir:"
_COMMONDIR = "commondir"


def _first_line(path: str) -> Optional[str]:
    """The first line of the file at `path`, trimmed, or None when it cannot be read."""
    try:
        with open(path, "rb") as handle:
            text = handle.read().decode("utf-8", errors="replace")
    except OSError as err:
        logger.debug("[PROJECT] cannot read %s: %s", path, err)
        return None
    lines = text.splitlines()
    return lines[0].strip() if lines else ""


def _common_dir(dotgit: str) -> Optional[str]:
    """The common git directory a `.git` file leads to, or None when it leads nowhere.

    The file names the git directory of a worktree or a submodule, relative to the directory the
    file is in unless it is absolute. A worktree's git directory has a `commondir` file naming the
    repository's, relative to itself unless absolute; a submodule's has none, being its own.
    """
    line = _first_line(dotgit)
    if line is None or not line.startswith(_GITDIR_PREFIX):
        return None
    named = line[len(_GITDIR_PREFIX) :].strip()
    if not named:
        return None
    gitdir = os.path.realpath(os.path.join(os.path.dirname(dotgit), named))
    common = _first_line(os.path.join(gitdir, _COMMONDIR))
    if not common:
        return gitdir
    return os.path.realpath(os.path.join(gitdir, common))


def project_of(directory: str) -> str:
    """The project of the working directory `directory`.

    The directory is resolved through every link first. The nearest `.git` above it, or in it,
    decides: a directory is the repository's git directory, and a file leads to the common git
    directory of a worktree or to a submodule's own. With no `.git`, or a file that leads nowhere,
    the project is the resolved directory itself.
    """
    start = os.path.realpath(directory)
    current = start
    while True:
        dotgit = os.path.join(current, _GIT)
        if os.path.isdir(dotgit):
            return os.path.realpath(dotgit)
        if os.path.isfile(dotgit):
            return _common_dir(dotgit) or start
        above = os.path.dirname(current)
        if above == current:
            return start
        current = above
