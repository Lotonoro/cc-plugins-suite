"""The README against the code: the numbers and names the README gives are the ones the broker has.

The README is the first thing a person reads, and its figures drift unseen: the minutes a device stays booted, the
prefix of the names the broker keeps for what it makes, the codes an attach exits with, the verbs it names. `problems`
reads each of them out of the README and compares it with the constant, or the usage text, of the code, and
`ReadmeTest` shows that the README as it stands has none. `NegativeControlTest` changes one thing at a time in a copy of
the README and shows that the comparison finds it, and that it finds a sentence that is missing, so that the check is
not one that passes whatever the file says.
"""

from __future__ import annotations

import os
import re
import unittest
from typing import List, Set, Tuple

from broker import protocol
from broker.dispatcher import USAGE

README = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, os.pardir, "README.md")
with open(README, encoding="utf-8") as handle:
    README_TEXT = handle.read()

MINUTES = str(protocol.RELEASE_SECONDS // 60)
# What the README says in a number or a name: what it is, the pattern that finds its words in the README with its
# lines joined, and what the code has. A fact the README does not say is a problem too.
FACTS: Tuple[Tuple[str, str, str], ...] = (
    ("how many minutes a device stays booted once its lease ends", r"stays booted for (\d+) minutes", MINUTES),
    (
        "the prefix of the names the broker keeps for the devices it makes",
        r"must not begin with `([^`]*)`",
        protocol.DEVICE_PREFIX,
    ),
    (
        "the exit code of an attach that is refused",
        r"A refusal leases nothing and exits with code (\d+)",
        str(protocol.EXIT_ATTACH_REFUSED),
    ),
    (
        "the exit code of an attach that gives up waiting",
        r"gives up and exits with code (\d+)",
        str(protocol.EXIT_ATTACH_HELD),
    ),
)
# A verb the README names, in a span of code or in the block of code: the broker, then `drive` and a word, or a word.
VERB = r"broker ((?:drive )?[a-z]+)"
VERBS_NAMED = (re.compile(r"`" + VERB), re.compile(r"^\s+" + VERB, re.MULTILINE))


def exit_codes() -> Set[int]:
    """The codes the broker exits with, as the constants of the protocol name them."""
    return {value for name, value in vars(protocol).items() if name.startswith("EXIT_") and isinstance(value, int)}


def verbs() -> Set[str]:
    """The verbs the usage text of the dispatcher lists, with `drive` and its word as one."""
    return set(re.findall(r"^(?:usage: |       )broker ((?:drive )?[a-z]+)", USAGE, re.MULTILINE))


def problems(text: str) -> List[str]:
    """What the README says in a number or a name that the code does not have, or does not say at all.

    Besides the facts, it reads every mention of a length of time, of the prefix, of an exit code and of a verb,
    so that a number or a name that is added to the README is held to the code as well.
    """
    flat = " ".join(text.split())
    found: List[str] = []
    for what, pattern, wanted in FACTS:
        said = re.findall(pattern, flat)
        if not said:
            found.append(f"the README does not say {what}")
        elif any(one != wanted for one in said):
            wrong = next(one for one in said if one != wanted)
            found.append(f"the README says {what} is {wrong!r}, and the code has {wanted!r}")
    for minutes in re.findall(r"(\d+) minutes?", flat):
        if minutes != MINUTES:
            found.append(f"the README names {minutes} minutes, and the one length of time it names is {MINUTES}")
    for name in re.findall(r"`(claude-sim[^`]*)`", text):
        if name != protocol.DEVICE_PREFIX:
            found.append(f"the README names the prefix {name!r}, and the code has {protocol.DEVICE_PREFIX!r}")
    for code in re.findall(r"\bcode (\d+)", flat):
        if int(code) not in exit_codes():
            found.append(f"the README names the exit code {code}, which the broker never exits with")
    for pattern in VERBS_NAMED:
        for verb in pattern.findall(text):
            if verb not in verbs():
                found.append(f"the README names the verb {verb!r}, which the usage text does not list")
    return found


class ReadmeTest(unittest.TestCase):
    def test_the_readme_gives_the_numbers_and_names_the_code_has(self) -> None:
        self.assertEqual(problems(README_TEXT), [])

    def test_the_readme_says_each_fact_the_check_reads_once(self) -> None:
        flat = " ".join(README_TEXT.split())
        for what, pattern, wanted in FACTS:
            with self.subTest(what):
                self.assertEqual(re.findall(pattern, flat), [wanted])

    def test_the_verbs_the_readme_names_are_among_those_of_the_usage_text(self) -> None:
        named = {verb for pattern in VERBS_NAMED for verb in pattern.findall(README_TEXT)}
        self.assertLessEqual({"drive attach", "drive renew", "drive end", "status"}, named)
        self.assertLessEqual(named, verbs())
        self.assertIn("sweep", verbs())  # the check reads the usage text, and not a list of its own


# One change at a time: what it is, the words of the README to change, what they become, and a word that the problem
# the check finds for it holds.
CHANGES = (
    ("how many minutes a device stays booted", "stays booted for 30 minutes", "stays booted for 20 minutes", "is '20'"),
    ("the prefix", "must not begin with `claude-sim-`", "must not begin with `claude-box-`", "is 'claude-box-'"),
    ("the exit code of a refusal", "exits with code 91", "exits with code 92", "that is refused is '92'"),
    ("the exit code of a wait given up", "exits with code 92", "exits with code 91", "gives up waiting is '91'"),
    ("an exit code the broker never has", "exits with code 92", "exits with code 193", "never exits with"),
    ("the verb that moves a deadline", "`broker drive renew LEASE`", "`broker drive extend LEASE`", "'drive extend'"),
    ("the verb of the block of code", "broker drive attach my-device", "broker drive hold my-device", "'drive hold'"),
    (
        "a length of time that is added",
        "so that the next session's",
        "for 45 minutes, so that the next session's",
        "names 45 minutes",
    ),
    (
        "the sentence of the refusal's exit code",
        " A refusal leases nothing and exits with code 91.",
        "",
        "does not say the exit code of an attach that is refused",
    ),
    (
        "the words of the exit code of a wait given up",
        "gives up and exits with code 92",
        "gives up",
        "does not say the exit code of an attach that gives up waiting",
    ),
)  # fmt: skip


class NegativeControlTest(unittest.TestCase):
    def test_each_change_to_the_readme_is_found(self) -> None:
        for what, old, new, word in CHANGES:
            with self.subTest(what):
                self.assertEqual(README_TEXT.count(old), 1, f"{old!r} is not in one place of the README")
                self.assertNotIn("\n", old, "the words must be on one line of the README")
                found = problems(README_TEXT.replace(old, new))
                self.assertTrue(any(word in line for line in found), f"{word!r} not in {found}")

    def test_a_readme_with_nothing_in_it_has_a_problem_for_each_fact(self) -> None:
        self.assertEqual(len(problems("")), len(FACTS))


if __name__ == "__main__":
    unittest.main()
