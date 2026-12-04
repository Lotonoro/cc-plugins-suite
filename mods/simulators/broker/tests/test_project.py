"""Tests for the project a working directory belongs to: its repository's common git directory.

Most trees are built by hand, so each layout the module reads is written out here as git leaves it.
The last class makes real repositories with `git` where there is one, and says the module and git
agree on them.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import unittest
from typing import Dict, List

from broker.project import project_of
from broker.tests.support import scratch_dir


class TreeCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = scratch_dir(self)

    def make(self, *parts: str) -> str:
        path = os.path.join(self.dir, *parts)
        os.makedirs(path, exist_ok=True)
        return path

    def write(self, text: str, *parts: str) -> str:
        path = os.path.join(self.dir, *parts)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        return path


class RepositoryTest(TreeCase):
    def test_a_repository_is_its_git_directory(self) -> None:
        self.make("repo", ".git")
        self.assertEqual(project_of(os.path.join(self.dir, "repo")), os.path.join(self.dir, "repo", ".git"))

    def test_a_directory_below_the_repositorys_top_is_in_its_project(self) -> None:
        self.make("repo", ".git")
        deep = self.make("repo", "a", "b", "c")
        self.assertEqual(project_of(deep), os.path.join(self.dir, "repo", ".git"))

    def test_the_inner_repository_is_the_project_of_a_directory_in_both(self) -> None:
        self.make("outer", ".git")
        self.make("outer", "inner", ".git")
        self.assertEqual(
            project_of(self.make("outer", "inner", "src")), os.path.join(self.dir, "outer", "inner", ".git")
        )

    def test_a_link_to_a_directory_of_the_repository_is_in_its_project(self) -> None:
        self.make("repo", ".git")
        real = self.make("repo", "sub")
        link = os.path.join(self.dir, "link")
        os.symlink(real, link)
        self.assertEqual(project_of(link), os.path.join(self.dir, "repo", ".git"))

    def test_a_git_directory_that_is_a_link_is_named_by_where_it_leads(self) -> None:
        elsewhere = self.make("elsewhere", "store")
        os.makedirs(os.path.join(self.dir, "repo"))
        os.symlink(elsewhere, os.path.join(self.dir, "repo", ".git"))
        self.assertEqual(project_of(os.path.join(self.dir, "repo")), elsewhere)


class WorktreeTest(TreeCase):
    """`git worktree add` leaves a `.git` file naming the worktree's own git directory, which names
    the repository's by its `commondir` file."""

    def build(self, gitdir_in_file: str, commondir: str = "../..\n") -> str:
        """A main repository `main` and a worktree `wt` of it; returns the worktree's directory."""
        self.make("main", ".git")
        self.write(commondir, "main", ".git", "worktrees", "wt", "commondir")
        self.write(f"gitdir: {gitdir_in_file}\n", "wt", ".git")
        return os.path.join(self.dir, "wt")

    def test_a_worktree_is_in_the_project_of_its_repository(self) -> None:
        worktree = self.build(os.path.join(self.dir, "main", ".git", "worktrees", "wt"))
        self.assertEqual(project_of(worktree), os.path.join(self.dir, "main", ".git"))

    def test_a_worktree_and_its_repository_are_one_project(self) -> None:
        worktree = self.build(os.path.join(self.dir, "main", ".git", "worktrees", "wt"))
        self.assertEqual(project_of(worktree), project_of(os.path.join(self.dir, "main")))

    def test_a_directory_below_a_worktrees_top_is_in_the_same_project(self) -> None:
        worktree = self.build(os.path.join(self.dir, "main", ".git", "worktrees", "wt"))
        self.assertEqual(project_of(self.make("wt", "src", "deep")), project_of(worktree))

    def test_a_relative_path_in_the_git_file_is_read_from_the_directory_of_that_file(self) -> None:
        worktree = self.build("../main/.git/worktrees/wt")
        self.assertEqual(project_of(worktree), os.path.join(self.dir, "main", ".git"))

    def test_an_absolute_commondir_is_the_repository(self) -> None:
        main_git = os.path.join(self.dir, "main", ".git")
        worktree = self.build(os.path.join(main_git, "worktrees", "wt"), commondir=main_git + "\n")
        self.assertEqual(project_of(worktree), main_git)

    def test_two_worktrees_of_one_repository_are_one_project_and_another_repository_is_another(self) -> None:
        self.make("main", ".git")
        for name in ("one", "two"):
            self.write("../..\n", "main", ".git", "worktrees", name, "commondir")
            self.write(f"gitdir: {self.dir}/main/.git/worktrees/{name}\n", name, ".git")
        self.make("other", ".git")
        one, two, other = (os.path.join(self.dir, name) for name in ("one", "two", "other"))
        self.assertEqual(project_of(one), project_of(two))
        self.assertNotEqual(project_of(one), project_of(other))

    def test_a_spelling_through_a_link_names_the_same_project(self) -> None:
        worktree = self.build(os.path.join(self.dir, "main", ".git", "worktrees", "wt"))
        link = os.path.join(self.dir, "main-link")
        os.symlink(os.path.join(self.dir, "main"), link)
        self.write(f"gitdir: {link}/.git/worktrees/wt\n", "wt", ".git")
        self.assertEqual(project_of(worktree), os.path.join(self.dir, "main", ".git"))

    def test_a_worktree_whose_repository_is_gone_is_its_own_git_directory(self) -> None:
        worktree = self.build(os.path.join(self.dir, "main", ".git", "worktrees", "wt"))
        shutil.rmtree(os.path.join(self.dir, "main"))
        self.assertEqual(project_of(worktree), os.path.join(self.dir, "main", ".git", "worktrees", "wt"))


class SubmoduleTest(TreeCase):
    def test_a_submodule_is_a_project_of_its_own(self) -> None:
        self.make("super", ".git", "modules", "sub")
        self.write("gitdir: ../.git/modules/sub\n", "super", "sub", ".git")
        inside = project_of(os.path.join(self.dir, "super", "sub"))
        self.assertEqual(inside, os.path.join(self.dir, "super", ".git", "modules", "sub"))
        self.assertNotEqual(inside, project_of(os.path.join(self.dir, "super")))


class NoRepositoryTest(TreeCase):
    def test_a_directory_outside_any_repository_is_its_own_project(self) -> None:
        here = self.make("plain", "dir")
        self.assertEqual(project_of(here), here)

    def test_two_directories_outside_any_repository_are_two_projects(self) -> None:
        one, two = self.make("one"), self.make("two")
        self.assertNotEqual(project_of(one), project_of(two))

    def test_a_directory_below_another_that_is_no_repository_is_a_project_of_its_own(self) -> None:
        self.make("plain")
        deep = self.make("plain", "deep")
        self.assertEqual(project_of(deep), deep)

    def test_a_link_is_the_project_its_target_is(self) -> None:
        real = self.make("real")
        link = os.path.join(self.dir, "link")
        os.symlink(real, link)
        self.assertEqual(project_of(link), real)

    def test_a_directory_that_is_not_there_is_its_own_project(self) -> None:
        gone = os.path.join(self.dir, "gone", "away")
        self.assertEqual(project_of(gone), gone)

    def test_a_git_file_that_names_no_directory_is_no_repository(self) -> None:
        for what, content in (
            ("not a gitdir line", "this is not a git file\n"),
            ("an empty file", ""),
            ("a gitdir line with no path", "gitdir:\n"),
        ):
            with self.subTest(what=what):
                here = self.make(what.replace(" ", "-"))
                self.write(content, what.replace(" ", "-"), ".git")
                self.assertEqual(project_of(here), here)

    @unittest.skipIf(os.geteuid() == 0, "root can read any file")
    def test_a_git_file_that_cannot_be_read_is_no_repository(self) -> None:
        here = self.make("locked")
        path = self.write("gitdir: /elsewhere\n", "locked", ".git")
        os.chmod(path, 0)
        self.assertEqual(project_of(here), here)


@unittest.skipUnless(shutil.which("git"), "git is not installed")
class RealGitTest(TreeCase):
    """The module and `git` agree on the layouts git makes."""

    def git(self, *args: str, cwd: str) -> str:
        env: Dict[str, str] = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self.dir,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.com",
        }
        command: List[str] = ["git", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", *args]
        done = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, check=True, timeout=60)
        return done.stdout.strip()

    def common_dir(self, directory: str) -> str:
        return os.path.realpath(
            os.path.join(directory, self.git("rev-parse", "--git-common-dir", cwd=directory))
        )

    def repository(self, name: str) -> str:
        path = self.make(name)
        self.git("init", "-q", cwd=path)
        self.git("commit", "-q", "--allow-empty", "-m", "first", cwd=path)
        return path

    def test_a_repository_and_a_worktree_of_it_are_what_git_says(self) -> None:
        main = self.repository("main")
        worktree = os.path.join(self.dir, "wt")
        self.git("worktree", "add", "-q", "-b", "other", worktree, cwd=main)
        self.assertEqual(project_of(main), self.common_dir(main))
        self.assertEqual(project_of(worktree), self.common_dir(worktree))
        self.assertEqual(project_of(worktree), project_of(main))

    def test_a_directory_inside_a_repository_is_what_git_says(self) -> None:
        main = self.repository("main")
        deep = self.make("main", "a", "b")
        self.assertEqual(project_of(deep), self.common_dir(deep))

    def test_a_submodule_is_what_git_says_and_is_not_its_superproject(self) -> None:
        library = self.repository("library")
        main = self.repository("main")
        self.git("submodule", "add", "-q", library, "lib", cwd=main)
        inside = os.path.join(main, "lib")
        self.assertEqual(project_of(inside), self.common_dir(inside))
        self.assertNotEqual(project_of(inside), project_of(main))


if __name__ == "__main__":
    unittest.main()
