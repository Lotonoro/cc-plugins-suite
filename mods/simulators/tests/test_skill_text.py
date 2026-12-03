"""The skills' text against the rules a skill of this mod keeps, read with nothing of the machine.

`problems` reads one skill's directory, its `SKILL.md`, its scripts and its `measurements.md`, and
says what in it breaks a rule: a name that is not its directory's, a missing `measurements.md`, a
device chosen by `booted`, `all` or `list-simulators` other than in a prohibition, the broker's
client reached by any path but the plugin's root, the broker's prefix spelled out, a device named for
`drive attach` (or, in a skill that does not attach, `drive attach` named at all), a heading that
names a machine, a script the text runs that is not there, and a file name in the scratch directory
too long for the room the broker leaves. `SkillTextTest` shows that each skill as it stands has none.
`NegativeControlTest` breaks one rule at a time in a copy of a skill and shows that each is found, so
that no check passes whatever the text says.
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import unittest
from typing import Dict, List, Tuple

from broker import protocol

MOD = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir)
SKILLS = os.path.join(MOD, "skills")
# The skills a mod ships, and which of them leases a device the user keeps.
SKILL_NAMES = ("ios-simulator", "android-emulator")
ATTACHING_SKILLS = ("ios-simulator",)
# The skill whose files live in the scratch directory, where a Unix socket path must fit.
SCRATCH_SKILL = "android-emulator"
SCRATCH_NAME_ROOM = protocol.SOCKET_PATH_LIMIT - protocol.SCRATCH_PATH_LIMIT
MEASUREMENTS = "measurements.md"
CLIENT = "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker"

Files = Dict[str, str]


def read_skill(name: str) -> Files:
    """Every file of the skill's directory, by its path in the directory."""
    root = os.path.join(SKILLS, name)
    files: Files = {}
    for directory, _, names in os.walk(root):
        for each in names:
            path = os.path.join(directory, each)
            with open(path, encoding="utf-8") as handle:
                files[os.path.relpath(path, root)] = handle.read()
    return files


def split_fences(text: str) -> Tuple[str, str]:
    """The text outside fenced blocks of code, and the text inside them, each with its lines in order."""
    prose: List[str] = []
    code: List[str] = []
    inside = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            inside = not inside
            continue
        (code if inside else prose).append(line)
    return "\n".join(prose), "\n".join(code)


def frontmatter(text: str) -> Dict[str, str]:
    """The `key: value` lines between the opening `---` and the next."""
    lines = text.splitlines()
    if not lines or lines[0] != "---":
        return {}
    found: Dict[str, str] = {}
    for line in lines[1:]:
        if line == "---":
            break
        key, _, value = line.partition(":")
        found[key.strip()] = value.strip()
    return found


DEVICE_CHOICES = re.compile(r"`booted`|`all`|list-simulators|simctl [a-z_]+ (?:all|booted)\b")
NEVER = re.compile(r"\bnever\b", re.IGNORECASE)
CLIENT_NAMED = re.compile(r"simulators-broker")
CLIENT_BY_OTHER_FORM = re.compile(
    r"broker\.dispatcher|-m broker\b|(?<!simulators-)\bbroker (?:run|drive|status|sweep|configure)\b"
)
ATTACH_ARGUMENT = re.compile(r"drive attach[ \t]+(\S+)")
UDID = re.compile(r"\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b")
MACHINE = re.compile(r"\bMac\b|\bmachine\b|\bcomputer\b", re.IGNORECASE)
SCRIPT_RUN = re.compile(r"\$\{CLAUDE_SKILL_DIR\}/(scripts/[A-Za-z0-9._-]+)")
SCRATCH_NAME = re.compile(r"(?:\$D|\$CLAUDE_SIMULATORS_SCRATCH|<scratch>)/([^\s\"'`/)]+)")


def problems(name: str, files: Files) -> List[str]:
    """What the skill `name`, whose files are `files`, says that breaks a rule of this mod's skills."""
    found: List[str] = []
    skill = files.get("SKILL.md")
    if skill is None:
        return [f"{name} has no SKILL.md"]
    texts = {path: text for path, text in files.items() if path != MEASUREMENTS}
    prose, code = split_fences(skill)

    if frontmatter(skill).get("name") != name:
        found.append(f"{name}'s SKILL.md is named {frontmatter(skill).get('name')!r}, not after its directory")
    if MEASUREMENTS not in files:
        found.append(f"{name} has no {MEASUREMENTS} beside its SKILL.md")

    # A device is chosen by the UDID a session was handed: the other ways appear only as what never to do.
    flat = " ".join(prose.split())
    for sentence in re.split(r"(?<=\.)\s+", flat):
        for match in DEVICE_CHOICES.finditer(sentence):
            if not NEVER.search(sentence[: match.start()]):
                found.append(f"{name} names {match.group(0)!r} other than as a prohibition: {sentence!r}")
    for path, text in texts.items():
        body = code if path == "SKILL.md" else text
        for match in DEVICE_CHOICES.finditer(body):
            found.append(f"{name}'s {path} runs {match.group(0)!r} in a command")

    # The client is reached by the plugin's root, which the host puts in the text, and by no other path.
    named = 0
    for path, text in texts.items():
        for match in CLIENT_NAMED.finditer(text):
            named += 1
            if not text[: match.start()].endswith(CLIENT[: -len("simulators-broker")]):
                line = text[text.rfind("\n", 0, match.start()) + 1 : text.find("\n", match.end())]
                found.append(f"{name}'s {path} reaches the client by another path than {CLIENT}: {line.strip()!r}")
        for match in CLIENT_BY_OTHER_FORM.finditer(text):
            found.append(f"{name}'s {path} runs the client as {match.group(0)!r}, not as {CLIENT}")
    if named == 0:
        found.append(f"{name} never names the client {CLIENT}")

    for path, text in files.items():
        if protocol.DEVICE_PREFIX.rstrip("-") in text:
            found.append(f"{name}'s {path} spells the broker's prefix {protocol.DEVICE_PREFIX!r}")

    if name in ATTACHING_SKILLS:
        if "drive attach" not in skill:
            found.append(f"{name} does not teach `drive attach`")
        for match in ATTACH_ARGUMENT.finditer(skill):
            if not match.group(1).startswith("<"):
                found.append(f"{name} names the device {match.group(1)!r} for `drive attach`")
        for match in UDID.finditer(skill):
            found.append(f"{name} names the device {match.group(0)!r}")
    else:
        for path, text in files.items():
            if "drive attach" in text:
                found.append(f"{name}'s {path} names `drive attach`, which only {ATTACHING_SKILLS} teach")

    headings = [line for line in prose.splitlines() if line.startswith("#")]
    for line in headings + [frontmatter(skill).get("description", "")]:
        if MACHINE.search(line):
            found.append(f"{name}'s heading or description names a machine: {line!r}")

    for path, text in texts.items():
        for match in SCRIPT_RUN.finditer(text):
            if match.group(1) not in files:
                found.append(f"{name}'s {path} runs {match.group(1)}, which the skill does not have")

    if name == SCRATCH_SKILL:
        names = {match.group(1) for text in texts.values() for match in SCRATCH_NAME.finditer(text)}
        names = {each for each in names if "<" not in each}
        if not names:
            found.append(f"{name} puts no file in the scratch directory that the check can read")
        for each in sorted(names):
            if len(("/" + each).encode("utf-8")) > SCRATCH_NAME_ROOM:
                found.append(
                    f"{name} puts {each!r} in the scratch directory, longer than the {SCRATCH_NAME_ROOM} bytes left"
                )
    return found


def bash_syntax_errors(files: Files) -> List[str]:
    """Each shell script of the skill that `bash -n` refuses, with what bash said."""
    errors: List[str] = []
    for path, text in sorted(files.items()):
        if not path.endswith(".sh"):
            continue
        with tempfile.NamedTemporaryFile("w", suffix=".sh") as handle:
            handle.write(text)
            handle.flush()
            run = subprocess.run(["bash", "-n", handle.name], capture_output=True, text=True, timeout=30)
        if run.returncode != 0:
            errors.append(f"{path}: {run.stderr.strip()}")
    return errors


class SkillTextTest(unittest.TestCase):
    def test_each_skill_breaks_no_rule(self) -> None:
        for name in SKILL_NAMES:
            with self.subTest(name):
                self.assertEqual(problems(name, read_skill(name)), [])

    def test_the_skills_directory_holds_the_skills_and_nothing_else(self) -> None:
        self.assertEqual(sorted(os.listdir(SKILLS)), sorted(SKILL_NAMES))

    def test_each_shell_script_parses(self) -> None:
        for name in SKILL_NAMES:
            with self.subTest(name):
                self.assertEqual(bash_syntax_errors(read_skill(name)), [])

    def test_the_android_skill_has_scripts_for_bash_to_read(self) -> None:
        self.assertTrue(any(path.endswith(".sh") for path in read_skill(SCRATCH_SKILL)))


# One break at a time: the skill, the file, the words to change, what they become, and a word that the problem the
# check finds for it holds.
CHANGES = (
    ("ios-simulator", "SKILL.md", "name: ios-simulator", "name: ios-sim", "not after its directory"),
    ("ios-simulator", MEASUREMENTS, None, None, "has no measurements.md"),
    ("ios-simulator", "SKILL.md", "xcrun simctl launch <UDID> <bundle-id>", "xcrun simctl launch booted <bundle-id>",
     "simctl launch booted"),
    ("ios-simulator", "SKILL.md", "Use only the UDID of the simulator you created, or of the one",
     "Use `all`, or the UDID of the simulator you created, or of the one", "'`all`' other than as a prohibition"),
    ("ios-simulator", "SKILL.md", "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start",
     "/usr/bin/timeout 540 \"/opt/plugins/simulators/bin/simulators-broker\" drive start", "by another path"),
    ("android-emulator", "SKILL.md", "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start",
     "/usr/bin/timeout 540 simulators-broker drive start", "by another path"),
    ("android-emulator", "SKILL.md", "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start",
     "/usr/bin/timeout 540 python3 -m broker.dispatcher drive start", "runs the client as"),
    ("ios-simulator", "SKILL.md", "u=$(xcrun simctl create \"$CLAUDE_SIMULATORS_DEVICE\" com.apple",
     "u=$(xcrun simctl create \"claude-sim-$CLAUDE_SIMULATORS_TICKET\" com.apple", "spells the broker's prefix"),
    ("ios-simulator", "SKILL.md", "drive attach <name or UDID the user gave>", "drive attach my-device",
     "names the device 'my-device'"),
    ("ios-simulator", "SKILL.md", "drive attach <name or UDID the user gave>",
     "drive attach 3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64", "names the device"),
    ("ios-simulator", "SKILL.md", "## Driving rules", "## Driving rules this Mac adds", "names a machine"),
    ("android-emulator", "SKILL.md", "# Android emulator", "# Android emulator on this Mac", "names a machine"),
    ("android-emulator", "SKILL.md", "## The scripts", "## The scripts\n\nLease a kept emulator with `drive attach`.",
     "names `drive attach`"),
    ("android-emulator", "scripts/startup.sh", "\"$D/c.sock\"",
     "\"$D/the-emulators-console-report-socket.sock\"", "longer than the 40 bytes"),
    ("android-emulator", "SKILL.md", "scripts/stop-adb.sh\" <scratch>/state", "scripts/stop-adb2.sh\" <scratch>/state",
     "does not have"),
)  # fmt: skip


class NegativeControlTest(unittest.TestCase):
    def test_each_break_is_found(self) -> None:
        for name, path, old, new, word in CHANGES:
            with self.subTest(f"{name} {path} {old!r}"):
                files = read_skill(name)
                if old is None:
                    del files[path]
                else:
                    self.assertEqual(files[path].count(old), 1, f"{old!r} is not in one place of {path}")
                    files[path] = files[path].replace(old, new)
                found = problems(name, files)
                self.assertTrue(any(word in line for line in found), f"{word!r} not in {found}")

    def test_a_script_bash_cannot_parse_is_found(self) -> None:
        files = read_skill(SCRATCH_SKILL)
        files["scripts/stop-adb.sh"] += "\nif then\n"
        self.assertEqual(len(bash_syntax_errors(files)), 1)


if __name__ == "__main__":
    unittest.main()
