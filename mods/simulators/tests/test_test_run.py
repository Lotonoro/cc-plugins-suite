"""`test-run.sh` grants the app under test its microphone and feeds it the input it is given.

`ScriptTest` runs a copy of the script beside stubs of its startup and check steps and a recording adb in place
of the emulator's, and reads the calls the script makes: the test APK installed, the microphone granted to the app
under test before the instrumentation starts, and an input WAV copied into the app's files directory with its name
passed to the instrumentation. `NegativeControlTest` changes the grant, or the guard of the WAV's name, in the copy
and shows that the same reading finds it changed, so that no check passes whatever the script does.
"""

from __future__ import annotations

import os
import string
import subprocess
import sys
import tempfile
import unittest
from typing import List, NamedTuple, Tuple

SCRIPT = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), os.pardir, "skills", "android-emulator", "scripts", "test-run.sh"
)
APP = "com.example.app"
TEST_PACKAGE = APP + ".test"
COMPONENT = TEST_PACKAGE + "/androidx.test.runner.AndroidJUnitRunner"
RECORD_AUDIO = "android.permission.RECORD_AUDIO"
GRANT = f"shell pm grant {APP} {RECORD_AUDIO}"
INSTRUMENTATION = f"instrumentation:{COMPONENT} (target={APP})"
CONSOLE_PORT = "5556"

# The characters a WAV's name may hold, and names that hold others: a letter with a diacritic in lower case and in
# capital, which a bash before 5 matches with [a-z] and [A-Z] in en_US.UTF-8, and a character that no range matches.
NAME_CHARACTERS = string.ascii_uppercase + string.ascii_lowercase + string.digits + "._-"
BEYOND_ASCII_NAMES = (
    "tone\N{LATIN SMALL LETTER E WITH ACUTE}.wav",
    "tone\N{LATIN CAPITAL LETTER A WITH GRAVE}.wav",
    "tone\N{CJK UNIFIED IDEOGRAPH-4E2D}.wav",
)
LOCALE = "en_US.UTF-8"
SYSTEM_BASH = "/bin/bash"

# The adb the script calls. It records each call after the -P and -s options the script always gives first, and
# answers the calls the script reads: the instrumentation listing, the package's dump and the grant's output.
FAKE_ADB = """#!{python}
import os
import sys

call = " ".join(sys.argv[5:])
with open(os.environ["FAKE_ADB_LOG"], "a", encoding="utf-8") as log:
    log.write(call + "\\n")
if call == "shell pm list instrumentation":
    sys.stdout.write(os.environ["FAKE_INSTRUMENTATION"] + "\\n")
elif call.startswith("shell dumpsys package "):
    package = call[len("shell dumpsys package "):]
    requested = os.environ["FAKE_REQUESTED"] if package == os.environ["FAKE_APP"] else ""
    sys.stdout.write("Packages:\\n  requested permissions:\\n" + requested + "\\n")
elif call.startswith("shell pm grant "):
    sys.stdout.write(os.environ["FAKE_GRANT_OUTPUT"])
    sys.stderr.write(os.environ["FAKE_GRANT_ERROR"])
    sys.exit(int(os.environ["FAKE_GRANT_STATUS"]))
elif call.startswith("shell am instrument "):
    sys.stdout.write(os.environ["FAKE_INSTRUMENT_OUTPUT"])
    sys.exit(int(os.environ["FAKE_INSTRUMENT_STATUS"]))
"""

# The line startup.sh adds to the state file once it has started an adb server, which it names by its pid.
PID_LINE = 'echo "ADB_PID=4242" >> "$CLAUDE_SIMULATORS_SCRATCH/state"\n'

# Stands in for startup.sh: records that it ran, and writes the state file the script reads, starting nothing.
STUB_STARTUP = """#!/bin/bash
echo "startup $*" >> "$FAKE_STARTUP_LOG"
printf 'D=%s\\nADB=%s\\nADB_PORT=5555\\nSERIAL=emulator-5554\\nCONSOLE_PORT={port}\\nAVD_NAME=stub\\n' \\
    "$CLAUDE_SIMULATORS_SCRATCH" "$FAKE_ADB" > "$CLAUDE_SIMULATORS_SCRATCH/state"
{pid_line}"""

# Stands in for check.sh, which only reads the state file and checks the processes it names.
STUB_CHECK = """. "$1"
"""

# Stands in for stop-adb.sh: records the state file it is given, and exits with the status it is given.
STUB_STOP = """echo "stop $*" >> "$FAKE_STOP_LOG"
exit {stop_status}
"""

# Stands in for nc, the emulator console's client: records each call as an `nc` line of its arguments, then what it is
# sent, and answers `avd name` with the name the session's emulator is given.
NC_STUB = """#!/bin/bash
input=$(cat)
echo "nc $*" >> "$FAKE_NC_LOG"
echo "$input" >> "$FAKE_NC_LOG"
case "$input" in
    *"avd name"*) printf '%s\\r\\nOK\\r\\n' "$FAKE_AVD_NAME" ;;
esac
"""


class Result(NamedTuple):
    status: int
    stderr: str
    calls: List[str]
    started: bool
    stopped: List[str]
    console: str


def write(path: str, text: str, executable: bool = False) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)
    if executable:
        os.chmod(path, 0o755)


def has_locale(name: str) -> bool:
    """True when the machine lists the locale `name`, spelled en_US.UTF-8 or, as some systems list it, en_US.utf8."""
    try:
        listed = subprocess.run(["locale", "-a"], capture_output=True, text=True).stdout.split()
    except FileNotFoundError:
        # A machine with no `locale` command has no locale to ask for.
        return False
    return name in listed or name.replace("UTF-8", "utf8") in listed


def ranges_follow_the_locale(shell: str, locale: str) -> bool:
    """True when `shell`, under `locale`, matches an e with an acute accent with the range [a-z], as a bash before 5
    does in en_US.UTF-8."""
    probe = 'case "$1" in [a-z]) exit 0 ;; esac; exit 1'
    run = subprocess.run(
        [shell, "-c", probe, "probe", "\N{LATIN SMALL LETTER E WITH ACUTE}"],
        env={"LC_ALL": locale, "PATH": os.environ["PATH"]},
        capture_output=True,
    )
    return run.returncode == 0


def run_script(
    script: str,
    args: List[str],
    requested: str = RECORD_AUDIO,
    instrumentation: str = INSTRUMENTATION,
    grant_output: str = "",
    grant_error: str = "",
    grant_status: int = 0,
    instrument_output: str = "OK (1 test)\n",
    instrument_status: int = 0,
    records_pid: bool = False,
    stop_status: int = 0,
    console_name: str = "stub",
    lc_all: str = "C",
    shell: str = "bash",
) -> Result:
    """Runs `script` as test-run.sh, beside its stubs, with `args`, and returns what it did.

    `shell` runs it, under the locale `lc_all`.
    """
    with tempfile.TemporaryDirectory() as root:
        scripts = os.path.join(root, "scripts")
        scratch = os.path.join(root, "scratch")
        home = os.path.join(root, "home")
        bin_dir = os.path.join(root, "bin")
        for directory in (scripts, scratch, home, bin_dir):
            os.mkdir(directory)
        adb = os.path.join(root, "adb")
        calls = os.path.join(root, "calls.log")
        startup_log = os.path.join(root, "startup.log")
        stop_log = os.path.join(root, "stop.log")
        console_log = os.path.join(root, "console.log")
        write(adb, FAKE_ADB.format(python=sys.executable), executable=True)
        write(os.path.join(bin_dir, "nc"), NC_STUB, executable=True)
        write(os.path.join(home, ".emulator_console_auth_token"), "tok\n")
        write(os.path.join(scripts, "test-run.sh"), script, executable=True)
        startup_stub = STUB_STARTUP.format(port=CONSOLE_PORT, pid_line=PID_LINE if records_pid else "")
        write(os.path.join(scripts, "startup.sh"), startup_stub, executable=True)
        write(os.path.join(scripts, "check.sh"), STUB_CHECK)
        write(os.path.join(scripts, "stop-adb.sh"), STUB_STOP.format(stop_status=stop_status), executable=True)
        env = {
            # The script runs in the C locale unless a test names another, so that what it does does not follow the
            # locale of the machine that runs the test.
            "LC_ALL": lc_all,
            "PATH": bin_dir + os.pathsep + os.environ["PATH"],
            "HOME": home,
            "CLAUDE_SIMULATORS_SCRATCH": scratch,
            "FAKE_ADB": adb,
            "FAKE_ADB_LOG": calls,
            "FAKE_APP": APP,
            "FAKE_STARTUP_LOG": startup_log,
            "FAKE_STOP_LOG": stop_log,
            "FAKE_NC_LOG": console_log,
            "FAKE_AVD_NAME": console_name,
            "FAKE_INSTRUMENTATION": instrumentation,
            "FAKE_REQUESTED": requested,
            "FAKE_GRANT_OUTPUT": grant_output,
            "FAKE_GRANT_ERROR": grant_error,
            "FAKE_GRANT_STATUS": str(grant_status),
            "FAKE_INSTRUMENT_OUTPUT": instrument_output,
            "FAKE_INSTRUMENT_STATUS": str(instrument_status),
        }
        run = subprocess.run(
            [shell, os.path.join(scripts, "test-run.sh"), *args],
            cwd=root,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        recorded = []
        if os.path.exists(calls):
            with open(calls, encoding="utf-8") as handle:
                recorded = handle.read().splitlines()
        stopped = []
        if os.path.exists(stop_log):
            with open(stop_log, encoding="utf-8") as handle:
                stopped = handle.read().splitlines()
        console = ""
        if os.path.exists(console_log):
            with open(console_log, encoding="utf-8") as handle:
                console = handle.read()
        return Result(run.returncode, run.stderr, recorded, os.path.exists(startup_log), stopped, console)


def with_app_and_test_apks(*options: str) -> List[str]:
    return ["image", "app.apk", "test.apk", COMPONENT, *options]


def granted_before_instrumentation(result: Result) -> bool:
    """True when the app's microphone is granted in the calls, and before the first instrumentation starts."""
    instrument = next((i for i, call in enumerate(result.calls) if call.startswith("shell am instrument ")), None)
    if GRANT not in result.calls or instrument is None:
        return False
    return result.calls.index(GRANT) < instrument


def without_the_grant(script: str) -> str:
    """The script with its grant changed to a revoke, which the adb recorder reads as no grant at all."""
    changed = script.replace(
        'shell pm grant "$APP" android.permission.RECORD_AUDIO',
        'shell pm revoke "$APP" android.permission.RECORD_AUDIO',
    )
    if changed == script:
        raise AssertionError("the script holds no grant of RECORD_AUDIO to change")
    return changed


def with_a_range_guard(script: str) -> str:
    """The script with the guard of its WAV's name changed to the ranges it replaced, which follow the locale."""
    changed = script.replace(f"*[!{NAME_CHARACTERS}]*)", "*[!A-Za-z0-9._-]*)")
    if changed == script:
        raise AssertionError("the script holds no guard that lists the characters of NAME_CHARACTERS")
    return changed


def console_calls(console: str) -> List[Tuple[str, List[str]]]:
    """Each call the script made on the emulator console: its nc arguments, and the lines it was sent."""
    calls: List[Tuple[str, List[str]]] = []
    for line in console.splitlines():
        if line.startswith("nc "):
            calls.append((line[len("nc "):], []))
        elif calls:
            calls[-1][1].append(line)
    return calls


class ScriptTest(unittest.TestCase):
    def setUp(self) -> None:
        with open(SCRIPT, encoding="utf-8") as handle:
            self.script = handle.read()

    def test_the_app_is_granted_its_microphone_after_the_test_apk_and_before_the_instrumentation(self) -> None:
        result = run_script(self.script, with_app_and_test_apks())
        self.assertEqual(result.status, 0, result.stderr)
        self.assertTrue(granted_before_instrumentation(result), result.calls)
        self.assertLess(result.calls.index("install -r test.apk"), result.calls.index(GRANT), result.calls)

    def test_an_app_that_does_not_request_the_microphone_is_not_granted_one_and_still_runs(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), requested="")
        self.assertEqual(result.status, 0, result.stderr)
        self.assertNotIn(GRANT, result.calls)
        self.assertTrue(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)

    def test_a_grant_that_fails_stops_the_run_before_the_instrumentation(self) -> None:
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            grant_output="Exception occurred while executing 'grant': java.lang.SecurityException\n",
        )
        self.assertNotEqual(result.status, 0)
        self.assertFalse(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)
        self.assertIn("SecurityException", result.stderr)

    def test_an_input_wav_is_copied_into_the_apps_files_and_named_to_the_instrumentation(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "tone.wav")
            write(wav, "RIFF")
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks("-e", "class", "x.Y")])
        self.assertEqual(result.status, 0, result.stderr)
        push = f"push {wav} /data/local/tmp/tone.wav"
        files = f"shell run-as {APP} mkdir -p files"
        copy = f"shell run-as {APP} cp /data/local/tmp/tone.wav files/tone.wav"
        instrument = f"shell am instrument -w -e input_wav tone.wav -e class x.Y {COMPONENT}"
        self.assertIn(push, result.calls)
        self.assertIn(files, result.calls)
        self.assertIn(copy, result.calls)
        self.assertIn(instrument, result.calls)
        self.assertLess(result.calls.index(files), result.calls.index(copy), result.calls)
        self.assertLess(result.calls.index(copy), result.calls.index(instrument), result.calls)
        self.assertTrue(granted_before_instrumentation(result), result.calls)

    def test_a_package_with_no_instrumentation_target_stops_the_run_before_the_instrumentation(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrumentation="")
        self.assertNotEqual(result.status, 0)
        self.assertIn(TEST_PACKAGE, result.stderr)
        self.assertFalse(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)

    def test_an_instrumentation_that_fails_a_test_is_a_failed_run(self) -> None:
        # am instrument -w exits 0 when a test fails, so the run's status has to come from its result line.
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            instrument_output="INSTRUMENTATION_STATUS_CODE: 2\nFAILURES!!!\nTests run: 1,  Failures: 1\n",
        )
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_instrumentation_that_runs_no_test_is_a_failed_run(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_output="OK (0 tests)\n")
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_instrumentation_with_no_result_line_is_a_failed_run(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_output="INSTRUMENTATION_FAILED: x\n")
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_instrumentation_that_exits_non_zero_is_a_failed_run(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_status=1)
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_instrumentation_that_exits_with_status_seven_is_the_runs_status(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_status=7)
        self.assertEqual(result.status, 7, result.stderr)

    def test_an_input_wav_that_is_not_a_file_stops_the_run_before_startup(self) -> None:
        result = run_script(self.script, ["--input-wav", "/no/such/tone.wav", *with_app_and_test_apks()])
        self.assertEqual(result.status, 64, result.stderr)
        self.assertFalse(result.started)

    def test_an_input_wav_that_is_a_directory_stops_the_run_before_startup(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "tone.wav")
            os.mkdir(wav)
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
        self.assertEqual(result.status, 64, result.stderr)
        self.assertFalse(result.started)

    def test_the_adb_server_startup_recorded_is_stopped_when_a_step_fails_before_the_instrumentation(self) -> None:
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            grant_output="Exception occurred while executing 'grant': java.lang.SecurityException\n",
            records_pid=True,
        )
        self.assertNotEqual(result.status, 0, result.stderr)
        self.assertEqual(len(result.stopped), 1, result.stopped)
        self.assertTrue(result.stopped[0].endswith("/scratch/state"), result.stopped)

    def test_no_adb_server_is_stopped_when_startup_recorded_none(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), grant_output="Exception\n")
        self.assertNotEqual(result.status, 0, result.stderr)
        self.assertEqual(result.stopped, [], result.stopped)

    def test_a_stop_that_fails_is_reported_and_the_run_keeps_its_own_status(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), records_pid=True, stop_status=1)
        self.assertEqual(result.status, 0, result.stderr)
        self.assertEqual(len(result.stopped), 1, result.stopped)
        self.assertIn("did not stop the adb server that startup.sh started", result.stderr)

    def test_an_input_wav_whose_name_has_a_space_stops_the_run_before_startup(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "my tone.wav")
            write(wav, "RIFF")
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
        self.assertEqual(result.status, 64, result.stderr)
        self.assertIn("my tone.wav", result.stderr)
        self.assertFalse(result.started)
        self.assertEqual(result.calls, [])

    def test_an_ok_line_for_three_tests_is_a_passed_run(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_output="OK (3 tests)\n")
        self.assertEqual(result.status, 0, result.stderr)

    def test_an_ok_line_for_twelve_tests_with_a_carriage_return_is_a_passed_run(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_output="OK (12 tests)\r\n")
        self.assertEqual(result.status, 0, result.stderr)

    def test_an_ok_text_inside_another_status_line_is_no_result(self) -> None:
        result = run_script(
            self.script, with_app_and_test_apks(), instrument_output="INSTRUMENTATION_STATUS: x=OK (1 test)\n"
        )
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_ok_line_with_text_after_its_count_is_no_result(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), instrument_output="OK (1 test)x\n")
        self.assertNotEqual(result.status, 0, result.calls)

    def test_an_ok_line_beside_a_failures_line_is_a_failed_run(self) -> None:
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            instrument_output="OK (1 test)\nFAILURES!!!\nTests run: 1,  Failures: 1\n",
        )
        self.assertNotEqual(result.status, 0, result.calls)

    def test_failures_text_inside_a_status_line_beside_an_ok_line_is_still_a_passed_run(self) -> None:
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            instrument_output="OK (1 test)\nINSTRUMENTATION_STATUS: stack=x FAILURES!!!\n",
        )
        self.assertEqual(result.status, 0, result.stderr)

    def test_an_ok_line_in_another_form_than_the_count_in_parentheses_is_no_result(self) -> None:
        for output in ("OK\t(3 tests)\n", "OK [3 tests)\n"):
            with self.subTest(output=output):
                result = run_script(self.script, with_app_and_test_apks(), instrument_output=output)
                self.assertNotEqual(result.status, 0, result.calls)

    def test_the_session_emulator_is_killed_through_its_console(self) -> None:
        result = run_script(self.script, with_app_and_test_apks())
        self.assertEqual(result.status, 0, result.stderr)
        # The name is asked and the emulator killed on the same console port, with the same timeout.
        names = [args for args, sent in console_calls(result.console) if "avd name" in sent]
        kills = [args for args, sent in console_calls(result.console) if "kill" in sent]
        self.assertEqual(names, [f"-w 10 127.0.0.1 {CONSOLE_PORT}"], result.console)
        self.assertEqual(kills, names, result.console)

    def test_an_emulator_the_session_did_not_start_is_not_killed(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), console_name="other")
        self.assertEqual(result.status, 0, result.stderr)
        self.assertNotIn("kill", result.console.splitlines(), result.console)

    def test_a_console_name_that_only_contains_the_avd_name_is_not_killed(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), console_name="stub-old")
        self.assertEqual(result.status, 0, result.stderr)
        self.assertEqual([args for args, sent in console_calls(result.console) if "kill" in sent], [], result.console)

    def test_a_grant_that_exits_non_zero_with_no_output_stops_the_run_before_the_instrumentation(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), grant_status=1)
        self.assertNotEqual(result.status, 0, result.stderr)
        self.assertFalse(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)

    def test_an_app_that_requests_other_permissions_but_not_the_microphone_is_not_granted_it(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), requested="android.permission.CAMERA")
        self.assertEqual(result.status, 0, result.stderr)
        self.assertNotIn(GRANT, result.calls)
        self.assertTrue(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)

    def test_the_dump_read_for_the_grant_is_the_app_under_tests(self) -> None:
        result = run_script(self.script, with_app_and_test_apks())
        self.assertEqual(result.status, 0, result.stderr)
        self.assertIn(f"shell dumpsys package {APP}", result.calls)
        self.assertNotIn(f"shell dumpsys package {TEST_PACKAGE}", result.calls)

    def test_the_input_wav_is_pushed_before_it_is_copied_into_the_app(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "tone.wav")
            write(wav, "RIFF")
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
        self.assertEqual(result.status, 0, result.stderr)
        push = result.calls.index(f"push {wav} /data/local/tmp/tone.wav")
        copy = result.calls.index(f"shell run-as {APP} cp /data/local/tmp/tone.wav files/tone.wav")
        self.assertLess(push, copy, result.calls)

    def test_an_input_wav_whose_name_has_a_semicolon_or_a_comma_stops_the_run_before_startup(self) -> None:
        for name in ("tone;x.wav", "tone,x.wav"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                wav = os.path.join(directory, name)
                write(wav, "RIFF")
                result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
                self.assertEqual(result.status, 64, result.stderr)
                self.assertFalse(result.started, name)

    def test_an_input_wav_whose_name_has_underscores_hyphens_and_digits_runs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "tone_1-2.v3.wav")
            write(wav, "RIFF")
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
        self.assertEqual(result.status, 0, result.stderr)
        self.assertIn(f"push {wav} /data/local/tmp/tone_1-2.v3.wav", result.calls)

    def test_an_input_wav_whose_name_has_capitals_runs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "Tone_A4.WAV")
            write(wav, "RIFF")
            result = run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()])
        self.assertEqual(result.status, 0, result.stderr)
        self.assertIn(f"push {wav} /data/local/tmp/Tone_A4.WAV", result.calls)

    def run_with_wav_named(self, name: str, lc_all: str = "C", shell: str = "bash") -> Result:
        """Runs the script with an input WAV of the file name `name`, by `shell` under the locale `lc_all`."""
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, name)
            write(wav, "RIFF")
            return run_script(self.script, ["--input-wav", wav, *with_app_and_test_apks()], lc_all=lc_all, shell=shell)

    def test_an_input_wav_whose_name_has_every_character_the_guard_allows_runs(self) -> None:
        name = NAME_CHARACTERS + ".wav"
        result = self.run_with_wav_named(name)
        self.assertEqual(result.status, 0, result.stderr)
        self.assertTrue(any(call.endswith(f" /data/local/tmp/{name}") for call in result.calls), result.calls)

    def test_an_input_wav_whose_name_has_a_character_beyond_ascii_stops_the_run_before_startup(self) -> None:
        for name in BEYOND_ASCII_NAMES:
            with self.subTest(name=name):
                result = self.run_with_wav_named(name)
                self.assertEqual(result.status, 64, result.stderr)
                self.assertFalse(result.started, name)
                self.assertEqual(result.calls, [], name)

    def test_an_input_wav_whose_name_has_a_character_beyond_ascii_stops_the_run_in_the_en_us_locale(self) -> None:
        """The system's bash under en_US.UTF-8: a bash before 5, as a Mac's is, matches a letter with a diacritic
        with a range there, so a guard of ranges lets such a name through; a bash from 5 matches ranges by their ASCII
        order in every locale, and passes this test with a guard of either form."""
        if not has_locale(LOCALE):
            self.skipTest(f"the machine has no {LOCALE} locale")
        allowed = self.run_with_wav_named(NAME_CHARACTERS + ".wav", lc_all=LOCALE, shell=SYSTEM_BASH)
        self.assertEqual(allowed.status, 0, allowed.stderr)
        for name in BEYOND_ASCII_NAMES:
            with self.subTest(name=name):
                result = self.run_with_wav_named(name, lc_all=LOCALE, shell=SYSTEM_BASH)
                self.assertEqual(result.status, 64, result.stderr)
                self.assertFalse(result.started, name)
                self.assertEqual(result.calls, [], name)

    def test_three_arguments_are_a_usage_error_before_startup(self) -> None:
        result = run_script(self.script, ["image", "app.apk", "test.apk"])
        self.assertEqual(result.status, 64, result.stderr)
        self.assertFalse(result.started)

    def test_an_input_wav_flag_with_no_value_is_a_usage_error_before_startup(self) -> None:
        result = run_script(self.script, ["--input-wav"])
        self.assertEqual(result.status, 64, result.stderr)
        self.assertFalse(result.started)

    def test_a_grant_that_writes_only_to_stderr_stops_the_run_before_the_instrumentation(self) -> None:
        result = run_script(
            self.script,
            with_app_and_test_apks(),
            grant_error="Exception occurred while executing 'grant': java.lang.SecurityException\n",
        )
        self.assertNotEqual(result.status, 0, result.stderr)
        self.assertFalse(any(call.startswith("shell am instrument ") for call in result.calls), result.calls)
        self.assertIn("SecurityException", result.stderr)

    def test_a_grant_that_exits_non_zero_with_no_output_says_which_grant_failed(self) -> None:
        result = run_script(self.script, with_app_and_test_apks(), grant_status=1)
        self.assertNotEqual(result.status, 0, result.stderr)
        self.assertIn(f"the grant of RECORD_AUDIO to {APP} failed", result.stderr)


class NegativeControlTest(unittest.TestCase):
    def setUp(self) -> None:
        with open(SCRIPT, encoding="utf-8") as handle:
            self.script = handle.read()

    def test_a_script_whose_grant_is_a_revoke_is_found(self) -> None:
        result = run_script(without_the_grant(self.script), with_app_and_test_apks())
        self.assertFalse(granted_before_instrumentation(result), result.calls)
        self.assertNotIn(GRANT, result.calls)
        self.assertIn(f"shell pm revoke {APP} {RECORD_AUDIO}", result.calls)

    def test_a_script_whose_guard_is_a_range_is_found_where_ranges_follow_the_locale(self) -> None:
        if not (has_locale(LOCALE) and ranges_follow_the_locale(SYSTEM_BASH, LOCALE)):
            self.skipTest(f"no bash here matches [a-z] by the order of {LOCALE}")
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, BEYOND_ASCII_NAMES[0])
            write(wav, "RIFF")
            result = run_script(
                with_a_range_guard(self.script),
                ["--input-wav", wav, *with_app_and_test_apks()],
                lc_all=LOCALE,
                shell=SYSTEM_BASH,
            )
        self.assertNotEqual(result.status, 64, result.stderr)
        self.assertTrue(result.started)


if __name__ == "__main__":
    unittest.main()
