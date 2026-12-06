"""The iOS skill's test block, run as the skill writes it, beside stubs of `xcrun`, `xcodebuild` and `mktemp`.

`block_script` lifts the script out of the skill's one fenced block that runs `xcodebuild test`: the text the block
hands to the broker's `bash -c`, with its quoting undone and its placeholders filled in. `run_block` runs that script
under `/bin/bash` with the stubs first on the PATH, so that no simulator is made and no test is run, and reads what it
did: its exit status, the calls it made, and the files left in the directory its log is made in. `BlockTest` shows the
status each outcome of `xcodebuild` gives, which counts make a run pass, and what a run cut by TERM, HUP or INT leaves.
`NegativeControlTest` changes the block in one place and shows that the same reading finds it changed, so that no
check passes whatever the block does.
"""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import tempfile
import unittest
from typing import List, NamedTuple, Optional

SKILL = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "skills", "ios-simulator", "SKILL.md")
UDID = "11111111-2222-3333-4444-555555555555"
DEVICE_NAME = "scratch-device"
DEVICE_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17"
RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-27-2"
BUNDLE = "com.example.app"
PROJECT = "-project App.xcodeproj -scheme App"

# What the stubs record, one line per call, for the calls the block makes in the order it makes them.
CREATE = f"xcrun simctl create {DEVICE_NAME} {DEVICE_TYPE} {RUNTIME}"
BOOT = f"xcrun simctl boot {UDID}"
BOOT_STATUS = f"xcrun simctl bootstatus {UDID} -b"
GRANT = f"xcrun simctl privacy {UDID} grant microphone {BUNDLE}"
TEST = f"xcodebuild test {PROJECT} -destination id={UDID} -collect-test-diagnostics never"
SHUTDOWN = f"xcrun simctl shutdown {UDID}"
DELETE = f"xcrun simctl delete {UDID}"

# The status the xcrun stub gives the verb it is told to fail, and the status the block's trap exits with.
XCRUN_FAILS = 3
CUT = 143
CUTTING_SIGNALS = ("TERM", "HUP", "INT")

# Stands in for xcrun: records each call, answers `simctl create` with the UDID, and fails the verb it is told to.
STUB_XCRUN = """#!/bin/bash
echo "xcrun $*" >> "$STUB_CALLS"
if [ "$2" = create ]; then
    echo "$STUB_UDID"
fi
if [ "$2" = "$STUB_XCRUN_FAILS" ]; then
    exit {fails}
fi
exit 0
""".format(fails=XCRUN_FAILS)

# Stands in for xcodebuild: records its call, prints the output it is given (to stderr when told to), and then exits
# with the status it is given. Given a signal, it cuts the run as a Ctrl-C or a kill does: it sends the signal to the
# shell that runs the block, whose process id the test exports as SCRIPT_PID, and to itself.
STUB_XCODEBUILD = """#!/bin/bash
echo "xcodebuild $*" >> "$STUB_CALLS"
if [ -n "$STUB_TO_STDERR" ]; then
    cat "$STUB_OUTPUT" >&2
else
    cat "$STUB_OUTPUT"
fi
if [ -n "$STUB_SIGNAL" ]; then
    kill -s "$STUB_SIGNAL" "$SCRIPT_PID"
    kill -s "$STUB_SIGNAL" "$$"
fi
exit "$STUB_STATUS"
"""

# Stands in for mktemp, which makes the block's log in the directory the test looks in for one left behind: macOS's
# mktemp ignores TMPDIR when it is given no template.
STUB_MKTEMP = """#!/bin/bash
exec /usr/bin/mktemp "$STUB_LOGS/log.XXXXXXXX"
"""

STUBS = {"xcrun": STUB_XCRUN, "xcodebuild": STUB_XCODEBUILD, "mktemp": STUB_MKTEMP}

FENCE = re.compile(r"^( *)```bash\n(.*?)^ *```", re.S | re.M)
PLACEHOLDER = re.compile(r"<[A-Za-z][^<>\n]*>")
PLACEHOLDERS = (
    ("<device-type> <runtime>", f"{DEVICE_TYPE} {RUNTIME}"),
    ("<bundle-id>", BUNDLE),
    ("<project and scheme>", PROJECT),
)


class Result(NamedTuple):
    status: int
    calls: List[str]
    left: List[str]
    stderr: str


def write(path: str, text: str, executable: bool = False) -> None:
    # No newline translation: a test's output may carry a CR.
    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    if executable:
        os.chmod(path, 0o755)


def block_in(skill: str) -> str:
    """The one fenced block of the text of a skill that runs `xcodebuild test`, with the fence's indent taken off."""
    found: List[str] = []
    for match in FENCE.finditer(skill):
        indent = len(match.group(1))
        block = "\n".join(line[indent:] for line in match.group(2).splitlines()) + "\n"
        if "xcodebuild test" in block:
            found.append(block)
    if len(found) != 1:
        raise AssertionError(f"the skill has {len(found)} fenced blocks that run xcodebuild test, not one")
    return found[0]


with open(SKILL, encoding="utf-8") as skill_file:
    # The block under test. A test reads it when it runs, so that a copy changed in memory can stand in for it.
    BLOCK = block_in(skill_file.read())


def block_script(block: str) -> str:
    """The script `block` hands to `bash -c`, its single quotes unquoted and its placeholders filled in."""
    script = block.split("bash -c '", 1)[1].rsplit("'", 1)[0].replace("'\\''", "'")
    for placeholder, value in PLACEHOLDERS:
        script = script.replace(placeholder, value)
    left = PLACEHOLDER.search(script)
    if left is not None:
        raise AssertionError(f"the block's script has a placeholder this test does not fill: {left.group(0)}")
    return script


def make_stubs(root: str) -> str:
    """Writes the stubs into a directory of `root`, and returns it."""
    stubs = os.path.join(root, "stubs")
    os.mkdir(stubs)
    for name, text in STUBS.items():
        write(os.path.join(stubs, name), text, executable=True)
    return stubs


# The stubs take all they need from the environment, so one directory of them serves every run. A directory for each run
# would cost a third of a second on macOS, which vets each new executable the first time it runs.
_stub_root: Optional[tempfile.TemporaryDirectory[str]] = None
STUB_DIR = ""


def setUpModule() -> None:
    global _stub_root, STUB_DIR
    _stub_root = tempfile.TemporaryDirectory()
    STUB_DIR = make_stubs(_stub_root.name)


def tearDownModule() -> None:
    if _stub_root is not None:
        _stub_root.cleanup()


def stubbed_path() -> str:
    """The PATH the block runs under: the stubs first, and only the system's directories after them."""
    return os.pathsep.join([STUB_DIR, "/usr/bin", "/bin"])


def read_lines(path: str) -> List[str]:
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as handle:
        return handle.read().splitlines()


def default_signals() -> None:
    """Runs in the child just before it starts: the signals a cut sends act as they do by default.

    A signal that is ignored when a shell starts cannot be trapped by it, and a test runner started in the background
    or under nohup hands the shell some of them ignored.
    """
    for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(number, signal.SIG_DFL)


def run_block(
    output: str,
    status: int = 0,
    *,
    to_stderr: bool = False,
    xcrun_fails_on: str = "",
    signal_name: str = "",
    block: Optional[str] = None,
) -> Result:
    """Runs the block's script under /bin/bash beside the stubs and returns what it did.

    The xcodebuild stub prints `output` (to stderr when `to_stderr`), then exits `status`, or, when `signal_name` is
    given, cuts the run with that signal. The xcrun stub fails the simctl verb `xcrun_fails_on`. `block` stands in for
    the skill's own block.
    """
    script = block_script(BLOCK if block is None else block)
    with tempfile.TemporaryDirectory() as root:
        logs = os.path.join(root, "logs")
        os.mkdir(logs)
        calls = os.path.join(root, "calls")
        printed = os.path.join(root, "xcodebuild.out")
        write(printed, output)
        env = {
            "LC_ALL": "C",
            "PATH": stubbed_path(),
            "CLAUDE_SIMULATORS_DEVICE": DEVICE_NAME,
            "STUB_CALLS": calls,
            "STUB_UDID": UDID,
            "STUB_LOGS": logs,
            "STUB_OUTPUT": printed,
            "STUB_TO_STDERR": "1" if to_stderr else "",
            "STUB_STATUS": str(status),
            "STUB_XCRUN_FAILS": xcrun_fails_on,
            "STUB_SIGNAL": signal_name,
        }
        run = subprocess.run(
            ["/bin/bash", "-c", "export SCRIPT_PID=$$\n" + script],
            cwd=root,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            start_new_session=True,
            preexec_fn=default_signals,
        )
        return Result(run.returncode, read_lines(calls), sorted(os.listdir(logs)), run.stderr)


def counted_by_xctest(count: int) -> str:
    """The lines xcodebuild prints for an XCTest run that ends well and counts `count` tests."""
    noun = "test" if count == 1 else "tests"
    return (
        "Test Suite 'All tests' passed at 2026-12-05 10:00:00.123.\n"
        f"\t Executed {count} {noun}, with 0 failures (0 unexpected) in 0.012 (0.015) seconds\n"
        "\n** TEST SUCCEEDED **\n"
    )


def counted_by_swift_testing(count: int, suites: int) -> str:
    """The lines xcodebuild prints for a Swift Testing run that ends well: XCTest's own count is 0, and the count of
    the run is the `Test run with` line's."""
    tests = "test" if count == 1 else "tests"
    suite = "suite" if suites == 1 else "suites"
    return (
        "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds\n"
        f"✔ Test run with {count} {tests} in {suites} {suite} passed after 0.003 seconds.\n"
        "\n** TEST SUCCEEDED **\n"
    )


FAILED_RUN = "\t Executed 3 tests, with 1 failure (0 unexpected) in 0.012 (0.015) seconds\n\n** TEST FAILED **\n"
SUCCEEDED_WITH_NO_COUNT = "Test Suite 'All tests' passed at 2026-12-05 10:00:00.123.\n\n** TEST SUCCEEDED **\n"
COUNT_WITH_NO_SUCCESS_LINE = "\t Executed 1 test, with 0 failures (0 unexpected) in 0.001 (0.002) seconds\n"


def with_crlf(output: str) -> str:
    return output.replace("\n", "\r\n")


# Each run that passes: a count of one test and a count of twelve, by each framework.
PASSES = {
    "one XCTest": counted_by_xctest(1),
    "twelve XCTests": counted_by_xctest(12),
    "one Swift Testing test": counted_by_swift_testing(1, 1),
    "twelve Swift Testing tests in two suites": counted_by_swift_testing(12, 2),
}
# Each run that counts no test or never succeeds, which xcodebuild still ends with the status 0.
REJECTED = {
    "no XCTest counted": counted_by_xctest(0),
    "no Swift Testing test counted": counted_by_swift_testing(0, 0),
    "a success line and no count": SUCCEEDED_WITH_NO_COUNT,
    "a count and no success line": COUNT_WITH_NO_SUCCESS_LINE,
    "a failed run": FAILED_RUN,
    "no output at all": "",
}


class BlockTest(unittest.TestCase):
    def assert_cleans_up(self, result: Result) -> None:
        """The simulator the block made is shut down, then deleted, as its last calls, and no log is left behind."""
        self.assertEqual(result.calls[-2:], [SHUTDOWN, DELETE], result.calls)
        self.assertEqual(result.left, [], result.calls)

    def test_xcrun_xcodebuild_and_mktemp_are_the_stubs_the_block_runs(self) -> None:
        for name in STUBS:
            self.assertEqual(shutil.which(name, path=stubbed_path()), os.path.join(STUB_DIR, name))

    def test_a_run_that_passes_makes_its_calls_in_order_and_cleans_up(self) -> None:
        result = run_block(counted_by_xctest(3))
        self.assertEqual(result.status, 0, result.stderr)
        self.assertEqual(result.calls, [CREATE, BOOT, BOOT_STATUS, GRANT, TEST, SHUTDOWN, DELETE], result.calls)
        self.assert_cleans_up(result)

    def test_a_run_that_counts_tests_and_succeeds_passes(self) -> None:
        for name, output in PASSES.items():
            with self.subTest(name):
                result = run_block(output)
                self.assertEqual(result.status, 0, result.stderr)
                self.assert_cleans_up(result)

    def test_a_run_whose_output_goes_to_stderr_passes(self) -> None:
        result = run_block(counted_by_xctest(3), to_stderr=True)
        self.assertEqual(result.status, 0, result.stderr)

    def test_a_run_with_status_0_that_counts_no_test_or_never_succeeds_exits_1(self) -> None:
        for name, output in REJECTED.items():
            with self.subTest(name):
                result = run_block(output, 0)
                self.assertEqual(result.status, 1, result.stderr)
                self.assert_cleans_up(result)

    def test_a_status_other_than_0_of_xcodebuild_is_the_status_of_the_block(self) -> None:
        outputs = {"a failed run": FAILED_RUN, "a run that reads as a pass": counted_by_xctest(3)}
        for status in (65, 70):
            for name, output in outputs.items():
                with self.subTest(f"{name} ended with {status}"):
                    result = run_block(output, status)
                    self.assertEqual(result.status, status, result.stderr)
                    self.assert_cleans_up(result)

    def test_line_endings_of_a_carriage_return_and_a_line_feed_change_no_verdict(self) -> None:
        for name, output in PASSES.items():
            with self.subTest(f"{name} passes"):
                self.assertEqual(run_block(with_crlf(output)).status, 0)
        for name, output in REJECTED.items():
            with self.subTest(f"{name} exits 1"):
                self.assertEqual(run_block(with_crlf(output), 0).status, 1)
        with self.subTest("a failed run ended with 65"):
            self.assertEqual(run_block(with_crlf(FAILED_RUN), 65).status, 65)

    def test_a_simctl_step_that_fails_before_xcodebuild_stops_the_run_with_its_status(self) -> None:
        for verb in ("boot", "bootstatus", "privacy"):
            with self.subTest(verb):
                result = run_block(counted_by_xctest(3), xcrun_fails_on=verb)
                self.assertEqual(result.status, XCRUN_FAILS, result.stderr)
                self.assertFalse(any(call.startswith("xcodebuild ") for call in result.calls), result.calls)
                self.assert_cleans_up(result)

    def test_a_run_cut_by_a_signal_cleans_up_and_exits_143(self) -> None:
        for name in CUTTING_SIGNALS:
            with self.subTest(name):
                result = run_block(counted_by_xctest(3), signal_name=name)
                self.assertEqual(result.status, CUT, result.stderr)
                calls = [CREATE, BOOT, BOOT_STATUS, GRANT, TEST, SHUTDOWN, DELETE]
                self.assertEqual(result.calls, calls, result.stderr)
                self.assert_cleans_up(result)


class NegativeControlTest(unittest.TestCase):
    def changed(self, old: str, new: str) -> str:
        """The block with its one `old` changed to `new`."""
        self.assertEqual(BLOCK.count(old), 1, f"{old!r} is not in one place of the block")
        return BLOCK.replace(old, new)

    def without_the_trap(self) -> str:
        """The block without its one `trap` line."""
        block, count = re.subn(r"^trap .*\n", "", BLOCK, flags=re.M)
        self.assertEqual(count, 1, "the block has not one trap line")
        return block

    def test_a_block_without_a_trap_leaves_its_log_when_it_is_cut_and_is_found(self) -> None:
        result = run_block(counted_by_xctest(3), signal_name="TERM", block=self.without_the_trap())
        self.assertNotEqual(result.status, CUT)
        self.assertNotEqual(result.left, [])

    def test_a_block_that_counts_no_test_as_a_pass_is_found(self) -> None:
        block = self.changed("Executed [1-9][0-9]* tests?, ", "Executed [0-9]* tests?, ")
        self.assertEqual(run_block(counted_by_xctest(0), block=block).status, 0)

    def test_a_block_that_gives_every_rejected_run_the_status_1_is_found(self) -> None:
        block = self.changed('if [ "$rc" -eq 0 ] && ! {', "if ! {")
        self.assertEqual(run_block(FAILED_RUN, 65, block=block).status, 1)


if __name__ == "__main__":
    unittest.main()
