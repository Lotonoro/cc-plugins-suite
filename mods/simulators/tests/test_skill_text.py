"""The skills' text against the rules a skill of this mod keeps, read with nothing of the machine.

`problems` reads one skill's directory, its `SKILL.md`, its scripts and its `measurements.md`, and
says what in it breaks a rule: a name that is not its directory's, a missing `measurements.md`, a
device chosen by `booted`, `all` or `list-simulators` other than in a prohibition, the broker's
client reached by any path but the plugin's root, the broker's prefix spelled out, a device named for
`drive attach` (or, in a skill that does not attach, `drive attach` named at all), a heading that
names a machine, a script the text runs that is not there, a file name in the scratch directory
too long for the room the broker leaves, an exit code that neither the broker's exit table in
`PROTOCOL.md` nor the skill's own scripts have, a call that waits for a slot without the one wait
bound, and a rule of the broker's contract missing from the text: the configure prohibition, the
no-hand-deletion rule, the cut-call rule, the countable cap and the renew rule. `SkillTextTest`
shows that each skill as it stands has none.
`NegativeControlTest` breaks one rule at a time in a copy of a skill and shows that each is found, so
that no check passes whatever the text says.
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import unittest
from typing import Dict, List, Set, Tuple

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
PROTOCOL_FILE = os.path.join(MOD, "broker", "PROTOCOL.md")
# The one bound on a call that waits for a slot: under the Bash tool's 600 s, with room for the call to return.
WAIT_BOUND = "/usr/bin/timeout 540"
WAITING_CALL = re.compile(re.escape(CLIENT) + r"\"? (?:run|drive start|drive attach)\b")
ANY_BOUND = re.compile(r"/usr/bin/timeout \d+")
EXIT_NAMED = re.compile(r"\b(?:[Ee]xit(?:s|ing)?|code) (\d+)\b")
SCRIPT_EXIT = re.compile(r"\bexit (\d+)\b")
# Codes a skill names that are another tool's, neither the broker's nor a script's, and what each is.
OTHER_TOOLS_CODES = {
    0: "a tool's success, such as a dump that got no tree or a legacy tap that hit the wrong place",
    255: "`adb shell input text` refusing a character that is not ASCII (M3)",
}
# The rules of the broker's contract each skill states, word for word, with its lines joined.
CONTRACT_RULES = (
    ("the configure prohibition", "Never run `configure`: its settings are the user's."),
    ("the no-hand-deletion rule", "goes at the next sweep, so stop and delete nothing by hand."),
    ("the cut-call rule", "Use nothing the cut call printed: no device, UDID, scratch directory or lease."),
    (
        "the countable cap",
        "once 3600 s have passed since the first exit 124 (a limit this skill sets), run `status`, report its output to"
        " the user, and stop.",
    ),
    ("the renew rule", f"within 600 s of it, run `\"{CLIENT}\" drive renew <lease>`"),
)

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


def protocol_exit_codes() -> Set[int]:
    """The codes of the exit table in `PROTOCOL.md`, a row of a range giving each code in it."""
    with open(PROTOCOL_FILE, encoding="utf-8") as handle:
        text = handle.read()
    section = text.split("\n## Exit codes\n", 1)[1].split("\n## ", 1)[0]
    codes: Set[int] = set()
    for first, last in re.findall(r"^\| (\d+)(?: to (\d+))? \|", section, re.MULTILINE):
        codes.update(range(int(first), int(last or first) + 1))
    return codes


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

    # An exit code the text names is the broker's, one of the skill's own scripts', or another tool's listed above.
    scripts_codes = {int(code) for path, text in texts.items() if path.endswith(".sh") for code in SCRIPT_EXIT.findall(text)}
    known = protocol_exit_codes() | scripts_codes | set(OTHER_TOOLS_CODES)
    for code in EXIT_NAMED.findall(skill):
        if int(code) not in known:
            found.append(f"{name} names exit code {code}, which neither PROTOCOL.md's exit table nor its scripts have")

    # Every call that waits for a slot carries the one wait bound, and no other bound appears.
    for match in WAITING_CALL.finditer(skill):
        if not skill[: match.start()].rstrip('"').endswith(WAIT_BOUND + " "):
            line = skill[skill.rfind("\n", 0, match.start()) + 1 : skill.find("\n", match.end())]
            found.append(f"{name} makes a call that waits for a slot without the wait bound {WAIT_BOUND!r}: {line.strip()!r}")
    for bound in ANY_BOUND.findall(skill):
        if bound != WAIT_BOUND:
            found.append(f"{name} bounds a call with {bound!r}, not the one wait bound {WAIT_BOUND!r}")

    joined = " ".join(prose.split())
    for what, rule in CONTRACT_RULES:
        if rule not in joined:
            found.append(f"{name} lacks {what}: {rule!r}")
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

    def test_the_exit_table_read_holds_every_code_the_protocol_names(self) -> None:
        named = {value for key, value in vars(protocol).items() if key.startswith("EXIT_") and isinstance(value, int)}
        named.discard(protocol.EXIT_SWEEP)  # the base a sweep's codes add to, which no client exits with
        self.assertLessEqual(named | {protocol.EXIT_SWEEP + 1, protocol.EXIT_SWEEP + 7}, protocol_exit_codes())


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
    ("android-emulator", "SKILL.md", "A renew that exits 89", "A renew that exits 93", "names exit code 93"),
    ("ios-simulator", "SKILL.md", "Exit 92 means", "Exit 94 means", "names exit code 94"),
    ("ios-simulator", "SKILL.md", "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach",
     "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach", "without the wait bound"),
    ("android-emulator", "SKILL.md", "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" run",
     "/usr/bin/timeout 600 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" run", "not the one wait bound"),
    ("ios-simulator", "SKILL.md", "Never run `configure`: its settings are the user's.",
     "Run `configure` if the user agrees.", "lacks the configure prohibition"),
    ("android-emulator", "SKILL.md", "so stop and delete nothing by hand.", "so delete what it made.",
     "lacks the no-hand-deletion rule"),
    ("ios-simulator", "SKILL.md", "Use nothing the cut call printed: no\n  device, UDID, scratch directory or lease.",
     "Use the UDID the cut call printed.", "lacks the cut-call rule"),
    ("android-emulator", "SKILL.md", "once 3600 s have passed", "once 60 minutes have passed", "lacks the countable cap"),
    ("ios-simulator", "SKILL.md", "deadline; within 600 s of it", "deadline; within 60 s of it", "lacks the renew rule"),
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
