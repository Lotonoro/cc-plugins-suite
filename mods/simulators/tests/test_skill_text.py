"""The skills' text against the rules a skill of this mod keeps, read with nothing of the machine.

`problems` reads one skill's directory, its `SKILL.md`, its scripts and its `measurements.md`, and
says what in it breaks a rule: a name that is not its directory's, a missing `measurements.md`, a
device chosen by `booted`, `all` or `list-simulators` other than in a prohibition, the broker's
client reached by any path but the plugin's root, the broker's prefix spelled out, a device named for
`drive attach` (or, in a skill that does not attach, `drive attach` named at all), a heading that
names a machine, a script the text runs that is not there, a file name in the scratch directory
too long for the room the broker leaves, an exit code that neither the broker's exit table in
`PROTOCOL.md` nor the skill's own scripts have, a call that waits for a slot inside another command or
without its wait limit as the first word after its verb, a wait limit outside the range the broker takes
or too large for the wait, its overrun and the command to fit in the Bash tool's limit, a rule of
the broker's contract missing from the text: the configure prohibition, the no-hand-deletion rule, the
cut-call rule, which never says that a call timed out, the rerun and its exit codes, the countable cap, the wait
limit's budget and the renew rule, a fact the skill states from this mod's own measurements that a session cannot
work out for itself (`measured_rules`, and `measured_commands` for its code blocks), a place that runs a command in
the Bash tool's background mode that the check does not list or that lacks what a session does with the run
(`background_rules`), a prohibition that the skill no longer states, such as the one on a device chosen by `booted`
or `all` (`prohibition_rules`), a command that records an Instruments trace without naming its device or inside a
call of the broker, a presence check whose block lets a failed check pass for a success (`masking_problems`),
and a presence check whose one block would stop a session that drives nothing for want of AXe. `SkillTextTest`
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
from typing import Callable, Dict, List, Set, Tuple

from broker import protocol

MOD = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir)
SKILLS = os.path.join(MOD, "skills")
# The skills a mod ships, and which of them leases a device the user keeps.
SKILL_NAMES = ("ios-simulator", "android-emulator")
ATTACHING_SKILLS = ("ios-simulator",)
# The skills that teach AXe, whose presence only a step that runs `axe` needs.
AXE_SKILLS = ("ios-simulator",)
# The skill whose files live in the scratch directory, where a Unix socket path must fit.
SCRATCH_SKILL = "android-emulator"
SCRATCH_NAME_ROOM = protocol.SOCKET_PATH_LIMIT - protocol.SCRATCH_PATH_LIMIT
MEASUREMENTS = "measurements.md"
CLIENT = "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker"
PROTOCOL_FILE = os.path.join(MOD, "broker", "PROTOCOL.md")
# The Bash tool's limit on a foreground call, under which a call that waits for a slot keeps its wait and its command.
TOOL_TIMEOUT_MS = 600000
TOOL_LIMIT_SECONDS = TOOL_TIMEOUT_MS // 1000
# A wait ends at its first attempt at or after its limit, so it can overrun the limit by a poll period and the
# attempt's own time, a CPU sample, which takes about a second and is allowed five.
OVERRUN_SECONDS = protocol.POLL_SECONDS + 5
# The seconds of waiting after which a skill stops, a limit the skills set.
GIVE_UP_AFTER_SECONDS = 3600
# What the command of each call that waits takes at its worst, in seconds, which the call's wait limit has to leave
# room for. They are the check's own and no skill's text sets them: a start (create, boot and install, or an
# emulator's startup) took 79 s at most, of two simulators under heavy load, and 100 s leaves room for an app's
# install; a run fits one foreground call when its suite took SUITE_SECONDS or less; the boot of an attach runs under
# the broker's own limit.
START_SECONDS = 100
SUITE_SECONDS = 300
COMMAND_WORST_CASE = {
    ("ios-simulator", "drive start"): START_SECONDS,
    ("ios-simulator", "run"): SUITE_SECONDS + START_SECONDS,
    ("ios-simulator", "drive attach"): protocol.BOOT_TIMEOUT_SECONDS,
    ("android-emulator", "drive start"): START_SECONDS,
    ("android-emulator", "run"): SUITE_SECONDS + START_SECONDS,
}
# A call that waits for a slot: the client, its verb, and the rest of its line, where its wait limit goes.
WAITING_CALL = re.compile(re.escape(CLIENT) + r"\"? (run|drive start|drive attach)\b([^\n]*)")
# The wait limit as the broker takes it: the first word after the verb, with its number as a word of its own.
WAIT_LIMIT_FIRST = re.compile(" " + re.escape(protocol.WAIT_LIMIT_OPTION) + r" ([0-9]+)(?: |$)")
# A timeout wrapped around a call, named by its path or by its name and a number of seconds: the wait limit bounds the
# wait alone, and the wrapper would cut the command the grant starts as well.
WRAPPER = re.compile(r"/usr/bin/timeout|\btimeout [0-9]+")
EXIT_NAMED = re.compile(r"\b(?:[Ee]xit(?:s|ing)?|code) (\d+)\b")
SCRIPT_EXIT = re.compile(r"\bexit (\d+)\b")
# Codes a skill names that are neither the broker's nor a script's, another tool's or its own, and what each is.
OTHER_TOOLS_CODES = {
    0: "a tool's success, such as a dump that got no tree or a legacy tap that hit the wrong place",
    2: "`xctrace record` failing to record on a simulator, as Activity Monitor and Power Profiler do (Q35)",
    10: "`xctrace export` refusing the trace of a record that failed (Q35)",
    21: "`xctrace record` finding no process of the pid it was given, on a fresh simulator (Q35)",
    22: "`simctl io screenshot` finding two displays and no `--display` option, on an iPhone Duo (Q38)",
    33: "`xctrace record` finding no template of the name it was given (Q35)",
    143: "the command of a test run cut by TERM, HUP or INT, which its trap ends with after the clean-up, as 128+15",
    255: "`adb shell input text` refusing a character that is not ASCII (M3)",
}
# The guard of test-run.sh on its input WAV's name: it lists the characters, as a range follows the locale of a bash
# before 5.
NAME_GUARD = "*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)"
# The timeout, in ms, that a skill gives a command it runs in the Bash tool's background mode: the broker's wait for a
# slot and its run limit, one after the other, so that the tool cuts a run only after the broker's own limits would
# have ended it.
BACKGROUND_TIMEOUT_MS = (protocol.TIMEOUT_SECONDS + protocol.RUN_LIMIT_SECONDS) * 1000
# How many places of each skill run a command in the Bash tool's background mode. A run there leaves out the wait limit
# that fits a foreground call into the tool's own limit and has the timeout above instead, so each place is counted and
# has to say what a session does with the run: the iOS skill has one, a suite that does not fit a call, and the Android
# skill has that one and the script of a managed-device test.
BACKGROUND_PLACES = {"ios-simulator": 1, "android-emulator": 2}
BACKGROUND_MODE = "in the Bash tool's background mode"
# The cut-call rule, from its head to its last sentence, and the words it never has. It is for a call the tool cut, and
# a call that reached its timeout is not necessarily one the tool cut: a rule worded as for a call that "timed out"
# would send a session to treat a call that may still run as one that left nothing leased.
CUT_CALL_RULE = re.compile(r"\*\*A call the tool cuts at .*? Report the cut to the user\.")
CUT_CALL_NEVER_SAYS = "timed out"

Files = Dict[str, str]


def contract_rules(name: str) -> Tuple[Tuple[str, str], ...]:
    """The rules of the broker's contract that skill `name` states, each word for word with its lines joined.

    A wait that runs out exits with the code of a timeout, and with the code of an attach that gave up when the skill
    attaches; the numbers are the broker's and the Bash tool's, never read from the text.
    """
    codes = (
        f"{protocol.EXIT_TIMEOUT}, or {protocol.EXIT_ATTACH_HELD} from `drive attach`,"
        if name in ATTACHING_SKILLS
        else str(protocol.EXIT_TIMEOUT)
    )
    return (
        ("the configure prohibition", "Never run `configure`: its settings are the user's."),
        ("the tool's timeout on a call that waits", f"timeout at its maximum, {TOOL_TIMEOUT_MS} ms"),
        ("the exit codes of a wait that ran out", f"Exit {codes} means the wait limit ran out"),
        ("the report of a wait", "Tell the user you are still waiting, with the reasons."),
        (
            "the rerun at once",
            f"Otherwise run the same call again at once, with no other step in between, so the place kept for"
            f" {protocol.PLACE_GRACE_SECONDS} s is taken; the steps above must fit in those"
            f" {protocol.PLACE_GRACE_SECONDS} s, and a rerun later than that gets a new arrival.",
        ),
        ("the record of the first give-up", "At the first such exit, record `date +%s`."),
        (
            "the countable cap",
            f"once {GIVE_UP_AFTER_SECONDS} s have passed since the first (a limit this skill sets), run `status`,"
            " report its output to the user, and stop.",
        ),
        (
            "the budget of a wait limit",
            f"a call's wait limit is {TOOL_LIMIT_SECONDS} s, the tool's limit, less {OVERRUN_SECONDS} s that a wait can"
            f" overrun it by (one {protocol.POLL_SECONDS} s poll and a sample)",
        ),
        ("the no-hand-deletion rule", "goes at the next sweep, so stop and delete nothing by hand."),
        ("the cut-call rule", "Use nothing the cut call printed: no device, UDID, scratch directory or lease."),
        (
            "the call the tool cuts",
            f"**A call the tool cuts at {TOOL_TIMEOUT_MS} ms,** because its command outran that worst case, leaves"
            " nothing leased",
        ),
        ("the report of a cut call", "Report the cut to the user."),
        ("the suite a call can hold", f"took {SUITE_SECONDS} s or less"),
        ("the wait of a run in the background", "the same command less its `--wait-limit`"),
        ("the renew rule", f"within 600 s of it, run `\"{CLIENT}\" drive renew <lease>`"),
    )


def measured_rules(name: str) -> Tuple[Tuple[str, str], ...]:
    """What skill `name` states from this mod's own measurements, each word for word with its lines joined.

    Each is a fact that a session cannot work out for itself, and the gap it closed: the path of a Release build for a
    simulator, the pid that a launch prints, what a failed check of AXe stops, what Instruments cannot record on a
    simulator and what it answers, the slot of a record, the narrowest iPad window, what a thumb-sized press fires,
    the option that a screenshot of the iPhone Duo needs, and the launch and the live-only list of an Allocations
    table. For the emulator, they are the grant a test run gives its app, the input WAV it takes and the names it
    refuses, the near silence its microphone delivers without one (M5, M17), the end marker a read-back waits for,
    and the status a run's result sets (M18). The numbers and messages are those measured (Q35 to Q39, M5, M17, M18).
    """
    if name == SCRATCH_SKILL:
        return (
            ("the grant a test run gives its app", "`test-run.sh` grants the app under test its microphone"),
            ("the input WAV a test run takes", "With `--input-wav <wav>` before the image"),
            ("the near silence without an input",
             "Without an input WAV, the emulator's microphone delivers near silence"),
            ("the files directory a fresh install lacks",
             "Before the app's first launch its `files` directory does not exist"),
            ("the end marker a read-back waits for",
             "an end marker, until the marker is there, not merely the file"),
            ("the grant a test run always makes when the app requests it",
             "A test run always grants `RECORD_AUDIO` when the app requests it, so a suite that tests the permission"
             " prompt or a denied flow cannot run through `test-run.sh` as it is."),
            ("the status of a run with no FAILURES!!! line",
             "exits 0 only when the instrumentation's result is OK for at least one test and no `FAILURES!!!` line is"
             " printed."),
            ("the input WAV names a run refuses, with exit 64",
             "A WAV whose name holds a character outside `A-Za-z0-9._-` (a semicolon or a comma, for one) stops the run"
             " with exit 64 before the emulator starts."),
        )
    if name != "ios-simulator":
        return ()
    return (
        ("the Release product path", "or `Release-iphonesimulator/` with `-configuration Release`"),
        ("the pid that launch prints", "which prints `<bundle-id>: <pid>`"),
        ("what a failed check of AXe stops", "If one fails, run no `axe` command"),
        ("what goes on without AXe", "A build, a test run and a trace go on without AXe."),
        ("the TEST_RUNNER_ route to a UI test",
         "`TEST_RUNNER_<name>=<value>` before `xcodebuild test` reaches the UI test as `<name>`"),
        ("the grant at the first launch", "a grant made before the install holds at the app's first launch"),
        ("the state a fresh simulator reads without the grant",
         "On a fresh simulator the app reads `undetermined` without the grant, not `denied`"),
        ("the exit of a first record that finds no process", "Exit 21 with `Cannot find process for provided pid`"),
        (
            "the rerun of a first record",
            "run the same call again, once, and report its log to the user if it fails too",
        ),
        (
            "the instruments that are not templates",
            "`os_signpost` and `Thermal State` are instruments, not templates",
        ),
        (
            "the exit of a template that does not exist",
            "A `--template` of either name exits 33 with `Cannot find template matching name`.",
        ),
        (
            "the pass rule of a test run",
            "A test run passes only when `xcodebuild` exits 0, prints `** TEST SUCCEEDED **`, and counts at least one"
            " test, by an `Executed N tests,` line with N at least 1 (XCTest) or a `✔ Test run with N tests` line with N"
            " at least 1 (Swift Testing), so a run that counts zero tests fails even at exit 0.",
        ),
        (
            "Activity Monitor failing on a simulator",
            "exits 2 with `Activity monitoring service not available on this device.`",
        ),
        (
            "Power Profiler failing on a simulator",
            "exits 2 with `The Power Profiler instrument is not supported on the Simulator.`",
        ),
        (
            "the export of a Power Profiler trace failing",
            "`export --toc` of its trace exits 10 with `Trace is malformed`",
        ),
        ("the slot of a record", "A record takes no slot and never goes through `run`."),
        (
            "the narrowest iPad window",
            "SpringBoard's minimum width is 375 pt in Windowed Apps and Stage Manager",
        ),
        ("the 320 pt window of Full Screen Apps only", "and 320 pt only in Full Screen Apps"),
        (
            "the long press that offers Slide Over",
            "long-press the green dot (`axe tap -x X -y Y --hold 1.2`) for Enter Slide Over or Fill & Arrange",
        ),
        ("width-dependent layout as not covered", "Layout that depends on width is not covered"),
        (
            "the window's size from the Application frame",
            "Read the window's size from the Application element's frame in `axe describe-ui --udid <UDID>`",
        ),
        (
            "the radius of every touch",
            "Every touch AXe sends arrives with a major radius of 20 pt, which SwiftUI hit-tests as a cloud of points",
        ),
        (
            "how far a SwiftUI Button fires outside its frame",
            "a `Button` fired up to 11 pt outside its frame on one control and 15 pt on another",
        ),
        ("the nearer of two SwiftUI targets firing", "between two SwiftUI targets the nearer one fired"),
        ("a UIKit button firing only inside its bounds", "a UIKit `UIButton` fired only inside its bounds"),
        (
            "the recipe for the gap between two controls",
            "tap a 1 pt grid across the gap at the control's vertical centre, about 0.8 s apart, "
            "record which target fires at each point, and report each as a 20 pt contact",
        ),
        (
            "what a thumb-sized press does not cover",
            "A light fingertip under about 13 pt, and the release and a drag off the control, are not covered",
        ),
        (
            "the hook that sets a smaller radius",
            "a smaller radius needs a test-only hook in the app that sets the UITouch's radius",
        ),
        (
            "the contact patch among the limits",
            "every touch has a major radius of 20 pt and no force, and at most two contacts.",
        ),
        (
            "the display option of a Duo screenshot",
            "On the iPhone Duo, `simctl io screenshot` needs `--display=<n>` before the file",
        ),
        (
            "the exit of a Duo screenshot without a display",
            "and exits 22 with a listing of the displays without it",
        ),
        (
            "the larger display as the inner screen",
            "the larger is the inner screen, live while the hinge is open (`axe hinge set open`)",
        ),
        (
            "the other display of a Duo screenshot",
            "the other one screenshots all black with exit 0",
        ),
        (
            "the inner screen's number taken from the listing",
            "Take the inner number from that listing",
        ),
        (
            "the launch an Allocations table needs",
            "An Allocations table needs `--launch`, not `--attach`",
        ),
        (
            "the recipe's launch in place of the attach",
            "`--launch -- <path to the .app>` in place of `--attach <pid>`",
        ),
        (
            "the live-only limit of the Allocations list",
            "The list holds only allocations still alive when the record stopped",
        ),
        (
            "the log reported when the export has no row",
            "If the export has no `<row>`, report the record's log to the user",
        ),
    )


def background_rules(name: str) -> Tuple[Tuple[str, str, int], ...]:
    """What skill `name` says where it runs a command in the Bash tool's background mode, as (what, words, times).

    A run that does not fit one call goes there with the timeout of `BACKGROUND_TIMEOUT_MS`. A session follows the
    host's own message on when it ends, polls nothing, takes only the host's notice for its end and reads its output
    after that notice: each is said in every place the skill has (`BACKGROUND_PLACES`), so that one place cannot lose
    it while another keeps it. The exits of a run that ended, the suite that does not fit one call and the line of a
    killed run that tells a session to delete its device are said once, where the run is a suite.
    """
    places = BACKGROUND_PLACES.get(name)
    if places is None:
        return ()
    android = name == SCRATCH_SKILL
    poll = "Poll nothing: not its output file, not its processes" + ("." if android else ", not its simulator.")
    ended = "suite ran" if android else "run went"
    rules: List[Tuple[str, str, int]] = [
        (
            "the Bash tool's background mode and its timeout",
            f"{BACKGROUND_MODE}, with `timeout` {BACKGROUND_TIMEOUT_MS}",
            places,
        ),
        (
            "the host's message on when a run in the background ends",
            "follow the host's own message on when you will hear back",
            places,
        ),
        ("the prohibition to poll a run in the background", poll, places),
        (
            "the notice that ends a run in the background",
            "Its end comes as a `<task-notification>` message naming its task; a completion in your own words is not"
            " the notice, and only after the notice do you read its output.",
            places,
        ),
        (
            "the exit of a run in the background whose wait ran out",
            f"exit {protocol.EXIT_TIMEOUT} means the broker's own wait of {protocol.TIMEOUT_SECONDS} s ran out and"
            " nothing ran: report its reasons and stop",
            1,
        ),
        (
            "the exit of a run in the background that went over the run limit",
            f"exit {protocol.EXIT_RUN_LIMIT} means the {ended} over the broker's run limit and was killed",
            1,
        ),
    ]
    if android:
        rules += [
            (
                "the suite that does not fit one call",
                "A suite that took longer, or that the tool cut after the suite started, runs by the same command less"
                " its `--wait-limit`",
                1,
            ),
            (
                "the line of a killed run that says to delete the emulator",
                "Its line says to delete the simulator, but the emulator bears the name the broker handed, so it goes"
                " at the next sweep: stop and delete nothing by hand.",
                1,
            ),
            (
                "the output of a managed-device script kept on the call's own output",
                "Keep its output on the call's own output, not redirected to a file",
                1,
            ),
        ]
    else:
        rules += [
            (
                "the run that does not fit one call",
                f"A run whose build and suite together took longer than {SUITE_SECONDS} s, or that the tool cut after"
                " the suite started, does not fit in one call",
                1,
            ),
            (
                "the measured length of a suite that does not fit one call",
                "one app's UI tests took 358 to 395 s of testing alone",
                1,
            ),
            (
                "the line of a killed run that says to delete the simulator",
                "Its line says to delete the simulator, but the command made it under the name the broker handed, so"
                " it goes at the next sweep: delete nothing by hand.",
                1,
            ),
        ]
    return tuple(rules)


def prohibition_rules(name: str) -> Tuple[Tuple[str, str], ...]:
    """What skill `name` forbids a session, each word for word with its lines joined.

    The check of a device chosen by `booted` or `all` accepts the words that follow a `never` and finds nothing when
    the prohibition is gone, so the skill has to say each of these: the devices a session may choose and the ways it
    never chooses one, what it never ends, installs or types into, and what is never done to an attached simulator,
    which is the user's.
    """
    if name == SCRATCH_SKILL:
        return (
            (
                "the prohibition to install or upgrade anything",
                "Never install or upgrade anything: no `sdkmanager` install, no `brew`, no package manager, no Maestro"
                " or mobile-mcp.",
            ),
        )
    if name != "ios-simulator":
        return ()
    return (
        (
            "the prohibition to install or upgrade anything",
            "The presence check replaces it: never install or upgrade anything.",
        ),
        (
            "the devices a session may choose and the ways it never chooses one",
            "Use only the UDID of the simulator you created, or of the one you attached (§ A persistent device the user"
            " keeps); never `booted`, `all`, a simulator's name, or `axe list-simulators` to choose a device.",
        ),
        (
            "the prohibition of the selected input mode",
            "It refused every input on `iOS-26-5` and `iOS-27-2`: never use it.",
        ),
        (
            "the simulators and the process a session never ends",
            "Never shut down or delete a simulator you did not create, never run `xcrun simctl shutdown all`, and never"
            " kill `axe hid-broker`, which exits by itself 30 to 60 s after the last command.",
        ),
        ("the prohibition of `axe agent`", "Never `axe agent`, which sends the goal to an outside AI service."),
        (
            "the prohibition of the XcodeBuildMCP tools that run outside the broker",
            "never use its tools that create or boot a simulator or run tests: they run outside the broker.",
        ),
        (
            "the prohibition to create, erase or delete a persistent device",
            "A session uses one only when the user names it, and never creates, erases or deletes it.",
        ),
        (
            "the attached simulator that `drive end` lets go",
            "`drive end` lets it go and leaves it booted; the broker shuts it down later, and never deletes it.",
        ),
        (
            "the attached simulator whose settings are restored before its lease ends",
            "An attached simulator is never deleted: restore every setting you changed on it before you end its lease.",
        ),
        (
            "the attached simulator that a quarantine leaves",
            "On an attached simulator, stop input, end its lease and tell the user.",
        ),
        (
            "the attached simulator that is not ready",
            "An attached simulator is never deleted: when it is not ready, stop input, end its lease and tell the"
            " user.",
        ),
        ("the prohibition to type into a sign-in page", "Never type into a sign-in page or enter credentials."),
        (
            "the prohibition to install a loopback device",
            "never install a loopback device or change the Mac's audio devices.",
        ),
    )


def measured_commands(name: str) -> Tuple[Tuple[str, str], ...]:
    """What skill `name` states in a command of its code blocks, each word for word with its lines joined.

    The export of an Allocations record names the list detail its rows are read from (Q39).
    """
    if name == SCRATCH_SKILL:
        return (("the WAV option of a test run", 'scripts/test-run.sh" --input-wav <path/to/tone.wav>'),)
    if name != "ios-simulator":
        return ()
    return (
        ("the export's Allocations List detail", 'detail[@name="Allocations List"]'),
        ("the microphone grant a test run gives its app", 'xcrun simctl privacy "$u" grant microphone <bundle-id>'),
        ("the rc a test run takes from xcodebuild", r'rc=${PIPESTATUS[0]}'),
        ("the log a test run keeps xcodebuild's output in", r'2>&1 | tee "$log"'),
        ("the TEST SUCCEEDED line a test run needs", r'grep -q "\*\* TEST SUCCEEDED \*\*" "$log"'),
        ("the count of tests a test run needs",
         r'grep -Eq "Executed [1-9][0-9]* tests?, " "$log" || grep -Eq "✔ Test run with [1-9][0-9]* tests?" "$log"'),
        ("the exit 0 a test run needs first", r'if [ "$rc" -eq 0 ] &&'),
    )


def script_commands(name: str) -> Tuple[Tuple[str, str, str], ...]:
    """What a script of skill `name` must run, as (path, what, rule): each rule is a command's words, normalised as
    the text is.

    The test run's grant and its input are the device's state a drive gives the app before an audio check, so a
    script that drops one runs the app's audio with the microphone denied or with silence, and passes all the same.
    """
    if name != SCRATCH_SKILL:
        return ()
    run = "scripts/test-run.sh"
    return (
        (run, "the microphone grant a test run gives its app", 'shell pm grant "$APP" android.permission.RECORD_AUDIO'),
        (run, "the grant only to an app that requests the microphone",
         "grep -q 'android.permission.RECORD_AUDIO' <<< \"$DUMP\""),
        (run, "the input WAV pushed to the device",
         '"$ADB" -P "$ADB_PORT" -s "$SERIAL" push "$WAV" "/data/local/tmp/$NAME"'),
        (run, "the files directory made before the copy", 'shell run-as "$APP" mkdir -p files'),
        (run, "the input WAV copied into the app's files directory",
         'shell run-as "$APP" cp "/data/local/tmp/$NAME" "files/$NAME"'),
        (run, "the input WAV named to the instrumentation as input_wav", 'INPUT_ARGS=(-e input_wav "$NAME")'),
        (run, "the result line that sets the run's status",
         r'''grep -Eq '^OK \([1-9][0-9]* tests?\)[[:space:]]*$' "$D/instrument.out"'''),
        (run, "the input WAV's name held to the characters the device shell takes", NAME_GUARD),
        (run, "the adb server stopped on every exit", "trap stop_adb_server EXIT"),
        (run, "the adb server stopped only once startup has recorded one", "grep -q '^ADB_PID=' \"$STATE_FILE\""),
        (run, "the message when an adb server that will not stop is reported",
         "did not stop the adb server that startup.sh started"),
    )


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


def fenced_blocks(text: str) -> List[str]:
    """Each fenced block of code of the text, its lines in order."""
    blocks: List[List[str]] = []
    inside = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            if not inside:
                blocks.append([])
            inside = not inside
        elif inside:
            blocks[-1].append(line)
    return ["\n".join(block) for block in blocks]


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
# The word after `drive attach`, which is the device unless it is the wait limit and its number.
ATTACH_ARGUMENT = re.compile(
    r"drive attach[ \t]+(?:" + re.escape(protocol.WAIT_LIMIT_OPTION) + r"[ \t]+[0-9]+[ \t]+)?(\S+)"
)
UDID = re.compile(r"\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b")
MACHINE = re.compile(r"\bMac\b|\bmachine\b|\bcomputer\b", re.IGNORECASE)
SCRIPT_RUN = re.compile(r"\$\{CLAUDE_SKILL_DIR\}/(scripts/[A-Za-z0-9._-]+)")
SCRATCH_NAME = re.compile(r"(?:\$D|\$CLAUDE_SIMULATORS_SCRATCH|<scratch>)/([^\s\"'`/)]+)")
# A command that records an Instruments trace, and the option that names the device it records.
RECORD = "xctrace record"
RECORD_DEVICE = re.compile(r"--device \S+")
# The presence check's section, and what its blocks hold: the checks every session runs, and those of AXe.
PRESENCE_HEADING = "\n## Presence check, first\n"
EVERY_SESSION_CHECK = re.compile(r"simulators-broker|xcodebuild")
AXE_CHECK = re.compile(r"\baxe\b|\$AXE\b")
# A line of a presence block that runs no check: a comment, or a command that only prints or ends the block.
NOT_A_CHECK = re.compile(r"#|(?:echo|printf|set|exit)\b")
# An assignment whose value runs no command. A `$(` substitution in one runs a command, so it is a check.
PLAIN_ASSIGNMENT = re.compile(r"[A-Za-z_]\w*=(?!\$\()")
# The status a check sets when it fails, and the `exit` that closes the block with that status.
FAILURE_SETS = re.compile(r"\|\| ([A-Za-z_]\w*)=1$")
CLOSING_EXIT = re.compile(r'exit "\$([A-Za-z_]\w*)"$')
# A pipe, not the `||` of a guard, whose failing command `pipefail` makes the pipe's status.
PIPE = re.compile(r"(?<!\|)\|(?!\|)")


def record_problems(name: str, skill: str) -> List[str]:
    """What is wrong with a command of the skill that records an Instruments trace.

    It names no device, so that `xctrace` records the host's, or it sits in a block that calls the broker, which would
    take the record for a run of its own and file its length among the test runs that other sessions' waits are
    estimated from.
    """
    found: List[str] = []
    for block in fenced_blocks(skill):
        if RECORD not in block:
            continue
        for line in block.splitlines():
            if RECORD in line and not RECORD_DEVICE.search(line):
                found.append(f"{name} records a trace without naming its device: {line.strip()!r}")
        if CLIENT_NAMED.search(block):
            found.append(f"{name} records a trace inside a call of the broker, which takes it for a run")
    return found


def masking_problems(name: str, block: str) -> List[str]:
    """What in a presence block lets a failed check pass for a success.

    The block's exit status is that of its last command alone, so each check sets the block's status when it fails,
    the block starts that status at 0, and it closes with `exit` of it. A pipe's status is its last command's unless
    `pipefail` is set, so a piped check needs `pipefail`.
    """
    lines = [line.strip() for line in block.splitlines() if line.strip()]
    if not lines:
        return []
    closing = CLOSING_EXIT.match(lines[-1])
    status = closing.group(1) if closing else None
    found: List[str] = []
    if closing is None:
        found.append(f'{name}\'s presence block does not close with exit "$<status>": {lines[-1]!r}')
    elif f"{status}=0" not in lines:
        found.append(f"{name}'s presence block never sets {status}=0, so its exit status is empty when every check "
                     "passes")
    checks = [line for line in lines if not NOT_A_CHECK.match(line) and not PLAIN_ASSIGNMENT.match(line)]
    for line in checks:
        failure = FAILURE_SETS.search(line)
        if failure is None or failure.group(1) != status:
            found.append(f"{name}'s presence block runs {line!r}, and its failure does not reach the block's exit "
                         "status")
    if any(PIPE.search(line) for line in checks) and "set -o pipefail" not in lines:
        found.append(f"{name}'s presence block pipes a check without `set -o pipefail`, which would hide its failure")
    return found


def presence_problems(name: str, skill: str) -> List[str]:
    """What is wrong with the skill's presence check: a block lets a failed check pass (`masking_problems`), and an
    AXe skill's block holds a check of AXe and one every session runs.

    A failed check of AXe stops the session, so a session that runs no `axe` would stop for want of AXe.
    """
    parts = skill.split(PRESENCE_HEADING, 1)
    if len(parts) != 2:
        return [f"{name} has no section {PRESENCE_HEADING.strip()!r}"]
    found: List[str] = []
    for block in fenced_blocks(parts[1].split("\n## ", 1)[0]):
        found.extend(masking_problems(name, block))
        if name in AXE_SKILLS and AXE_CHECK.search(block) and EVERY_SESSION_CHECK.search(block):
            found.append(f"{name}'s presence check holds a check of AXe and one every session runs in a block: {block!r}")
    return found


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
    scripts_codes = {
        int(number) for path, text in texts.items() if path.endswith(".sh") for number in SCRIPT_EXIT.findall(text)
    }
    known = protocol_exit_codes() | scripts_codes | set(OTHER_TOOLS_CODES)
    for number in EXIT_NAMED.findall(skill):
        if int(number) not in known:
            found.append(
                f"{name} names exit code {number}, which neither PROTOCOL.md's exit table nor its scripts have"
            )

    # Every call that waits for a slot, in the text or in a script, is bounded by its wait limit and by nothing else.
    for path, text in texts.items():
        for match in WRAPPER.finditer(text):
            found.append(f"{name}'s {path} names the wrapper {match.group(0)!r}, which no call is given")
        for match in WAITING_CALL.finditer(text):
            found.extend(waiting_call_problems(name, path, text, match))

    joined = " ".join(prose.split())
    for what, rule in contract_rules(name) + measured_rules(name) + prohibition_rules(name):
        if rule not in joined:
            found.append(f"{name} lacks {what}: {rule!r}")
    for what, rule, times in background_rules(name):
        have = joined.count(rule)
        if have != times:
            found.append(f"{name} states {what} {have} times, not {times}: {rule!r}")
    cut_call = CUT_CALL_RULE.search(joined)
    if cut_call is not None and CUT_CALL_NEVER_SAYS in cut_call.group(0):
        found.append(
            f"{name}'s cut-call rule says {CUT_CALL_NEVER_SAYS!r}, the words of a call at its timeout, and not that the"
            " tool cut the call"
        )
    places = BACKGROUND_PLACES.get(name, 0)
    if joined.count(BACKGROUND_MODE) != places:
        found.append(
            f"{name} has {joined.count(BACKGROUND_MODE)} places in the Bash tool's background mode, not the {places}"
            " of BACKGROUND_PLACES: each is one that says what a session does with the run"
        )
    joined_code = " ".join(code.split())
    for what, rule in measured_commands(name):
        if rule not in joined_code:
            found.append(f"{name} lacks {what}: {rule!r}")
    for path, what, rule in script_commands(name):
        if rule not in " ".join(files.get(path, "").split()):
            found.append(f"{name}'s {path} lacks {what}: {rule!r}")
    found.extend(record_problems(name, skill))
    found.extend(presence_problems(name, skill))
    return found


def waiting_call_problems(name: str, path: str, text: str, call: "re.Match[str]") -> List[str]:
    """What is wrong with one call that waits for a slot, found in `text` as `call`.

    It is run inside another command, or it has no wait limit as the first word after its verb, or the limit is out of
    the range the broker takes, or the limit with the overrun of a wait and the worst case of the call's command is not
    under the Bash tool's limit, so that the tool would cut the call.
    """
    verb, rest = call.group(1), call.group(2)
    start = text.rfind("\n", 0, call.start()) + 1
    line = text[start : call.end()].strip()
    where = f"{name}'s {path} makes a call that waits for a slot"
    found: List[str] = []
    if text[start : call.start()].strip().strip('"'):
        found.append(f"{where} inside another command: {line!r}")
    limit = WAIT_LIMIT_FIRST.match(rest)
    if limit is None:
        found.append(f"{where} without {protocol.WAIT_LIMIT_OPTION} SECONDS as the first word after its verb: {line!r}")
        return found
    seconds = int(limit.group(1))
    low, high = protocol.MIN_WAIT_LIMIT_SECONDS, protocol.MAX_WAIT_LIMIT_SECONDS
    if not low <= seconds <= high:
        found.append(
            f"{where} with a wait limit of {seconds}, which is not a whole number from {low} to {high}: {line!r}"
        )
    worst = COMMAND_WORST_CASE.get((name, verb))
    if worst is None:
        found.append(f"{where}, `{verb}`, whose command's worst case the check does not know: {line!r}")
    elif seconds + OVERRUN_SECONDS + worst >= TOOL_LIMIT_SECONDS:
        found.append(
            f"{where} with a wait limit of {seconds}, which with the {OVERRUN_SECONDS} s a wait can overrun it by and"
            f" the {worst} s its command can take is not under the tool's {TOOL_LIMIT_SECONDS} s: {line!r}"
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

    def test_each_presence_block_carries_every_failure_to_its_exit(self) -> None:
        for name in SKILL_NAMES:
            with self.subTest(name):
                self.assertEqual(presence_problems(name, read_skill(name)["SKILL.md"]), [])

    def test_the_skills_directory_holds_the_skills_and_nothing_else(self) -> None:
        self.assertEqual(sorted(os.listdir(SKILLS)), sorted(SKILL_NAMES))

    def test_each_shell_script_parses(self) -> None:
        for name in SKILL_NAMES:
            with self.subTest(name):
                self.assertEqual(bash_syntax_errors(read_skill(name)), [])

    def test_the_android_skill_has_scripts_for_bash_to_read(self) -> None:
        self.assertTrue(any(path.endswith(".sh") for path in read_skill(SCRATCH_SKILL)))

    def test_the_worst_cases_are_those_of_the_calls_each_skill_makes(self) -> None:
        for name in SKILL_NAMES:
            with self.subTest(name):
                made = {call.group(1) for call in WAITING_CALL.finditer(read_skill(name)["SKILL.md"])}
                self.assertEqual(made, {verb for skill, verb in COMMAND_WORST_CASE if skill == name})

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
    ("ios-simulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start --wait-limit",
     "\"/opt/plugins/simulators/bin/simulators-broker\" drive start --wait-limit", "by another path"),
    ("android-emulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start --wait-limit",
     "simulators-broker drive start --wait-limit", "by another path"),
    ("android-emulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive start --wait-limit",
     "python3 -m broker.dispatcher drive start --wait-limit", "runs the client as"),
    ("ios-simulator", "SKILL.md", "u=$(xcrun simctl create \"$CLAUDE_SIMULATORS_DEVICE\" com.apple",
     "u=$(xcrun simctl create \"claude-sim-$CLAUDE_SIMULATORS_TICKET\" com.apple", "spells the broker's prefix"),
    ("ios-simulator", "SKILL.md", "<name or UDID the user gave>", "my-device", "names the device 'my-device'"),
    ("ios-simulator", "SKILL.md", "<name or UDID the user gave>", "3B1F6C58-0E7D-4A52-9C4B-8D2E5A7F1B64",
     "names the device"),
    ("ios-simulator", "SKILL.md", "## Driving rules", "## Driving rules this Mac adds", "names a machine"),
    ("android-emulator", "SKILL.md", "# Android emulator", "# Android emulator on this Mac", "names a machine"),
    ("android-emulator", "SKILL.md", "## The scripts", "## The scripts\n\nLease a kept emulator with `drive attach`.",
     "names `drive attach`"),
    ("android-emulator", "scripts/startup.sh", "\"$D/c.sock\"",
     "\"$D/the-emulators-console-report-socket.sock\"", "longer than the 40 bytes"),
    ("android-emulator", "SKILL.md", "scripts/stop-adb.sh\" <scratch>/state", "scripts/stop-adb2.sh\" <scratch>/state",
     "does not have"),
    ("android-emulator", "SKILL.md", "A renew that exits 89", "A renew that exits 93", "names exit code 93"),
    ("ios-simulator", "SKILL.md", "Exit 91 means", "Exit 94 means", "names exit code 94"),
    ("ios-simulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach --wait-limit",
     "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach --wait-limit",
     "inside another command"),
    ("ios-simulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach --wait-limit",
     "/usr/bin/timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach --wait-limit",
     "names the wrapper '/usr/bin/timeout'"),
    ("android-emulator", "SKILL.md", "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" run --wait-limit",
     "timeout 540 \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" run --wait-limit", "names the wrapper 'timeout 540'"),
    ("ios-simulator", "SKILL.md", "ls -d \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\"",
     "ls -d /usr/bin/timeout \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\"", "names the wrapper '/usr/bin/timeout'"),
    ("android-emulator", "SKILL.md", "\"$JDK/bin/java\" \"${CLAUDE_PLUGIN_ROOT}",
     "\"$JDK/bin/java\" /usr/bin/timeout \"${CLAUDE_PLUGIN_ROOT}", "names the wrapper '/usr/bin/timeout'"),
    ("android-emulator", "SKILL.md", "## The scripts",
     "## The scripts\n\n\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" drive attach --wait-limit 60 <emulator>",
     "whose command's worst case the check does not know"),
    ("ios-simulator", "SKILL.md", "Exit 75, or 92 from `drive attach`, means the wait limit ran out",
     "Exit 124 means the wait limit ran out", "lacks the exit codes of a wait that ran out"),
    ("android-emulator", "SKILL.md", "Exit 75 means the wait limit ran out", "Exit 124 means the wait limit ran out",
     "lacks the exit codes of a wait that ran out"),
    ("ios-simulator", "SKILL.md", "Exit 75, or 92 from `drive attach`, means", "Exit 75 means",
     "lacks the exit codes of a wait that ran out"),
    ("ios-simulator", "SKILL.md", "Exit 75, or 92 from `drive attach`, means", "Exit 92 means",
     "lacks the exit codes of a wait that ran out"),
    ("android-emulator", "SKILL.md", "run the same call again", "stop", "lacks the rerun"),
    ("ios-simulator", "SKILL.md", "At the first such exit, record `date +%s`.", "",
     "lacks the record of the first give-up"),
    ("android-emulator", "SKILL.md", "once 3600 s have passed", "once 60 minutes have passed",
     "lacks the countable cap"),
    ("ios-simulator", "SKILL.md", "once 3600 s have passed", "once 7200 s have passed", "lacks the countable cap"),
    ("ios-simulator", "SKILL.md", "less 15 s that a wait", "less 5 s that a wait", "lacks the budget of a wait limit"),
    ("android-emulator", "SKILL.md", "a call's wait limit is 600 s", "a call's wait limit is 540 s",
     "lacks the budget of a wait limit"),
    ("ios-simulator", "SKILL.md", "maximum, 600000 ms", "maximum, 120000 ms",
     "lacks the tool's timeout on a call that waits"),
    ("android-emulator", "SKILL.md", "maximum, 600000 ms", "maximum, 120000 ms",
     "lacks the tool's timeout on a call that waits"),
    ("ios-simulator", "SKILL.md", "took 300 s or less", "took 400 s or less", "lacks the suite a call can hold"),
    ("android-emulator", "SKILL.md", "took 300 s or less", "took 400 s or less", "lacks the suite a call can hold"),
    ("ios-simulator", "SKILL.md", "less its `--wait-limit`", "less nothing",
     "lacks the wait of a run in the background"),
    ("android-emulator", "SKILL.md", "less its `--wait-limit`", "less nothing",
     "lacks the wait of a run in the background"),
    ("ios-simulator", "SKILL.md", "Never run `configure`: its settings are the user's.",
     "Run `configure` if the user agrees.", "lacks the configure prohibition"),
    ("android-emulator", "SKILL.md", "so stop and delete nothing by hand.", "so delete what it made.",
     "lacks the no-hand-deletion rule"),
    ("ios-simulator", "SKILL.md", "Use nothing the cut call printed:", "Use the UDID the cut call printed:",
     "lacks the cut-call rule"),
    ("ios-simulator", "SKILL.md", "deadline; within 600 s of it", "deadline; within 60 s of it",
     "lacks the renew rule"),
    ("ios-simulator", "SKILL.md", "or `Release-iphonesimulator/` with `-configuration Release`",
     "or `Release-iphoneos/` with `-configuration Release`", "lacks the Release product path"),
    ("ios-simulator", "SKILL.md", "which prints `<bundle-id>: <pid>`", "which prints `<bundle-id>`",
     "lacks the pid that launch prints"),
    ("ios-simulator", "SKILL.md", "If one fails, run no `axe` command:", "If one fails, stop:",
     "lacks what a failed check of AXe stops"),
    ("ios-simulator", "SKILL.md", "A build, a test run and a trace go on without AXe.", "",
     "lacks what goes on without AXe"),
    ("ios-simulator", "SKILL.md",
     "`TEST_RUNNER_<name>=<value>` before `xcodebuild test` reaches the UI test as `<name>`",
     "`TEST_RUNNER_<name>=<value>` after `xcodebuild test` reaches the UI test as `<name>`",
     "lacks the TEST_RUNNER_ route to a UI test"),
    ("ios-simulator", "SKILL.md", "a grant made before the install holds at the app's first launch",
     "a grant made after the install holds at the app's first launch",
     "lacks the grant at the first launch"),
    ("ios-simulator", "SKILL.md",
     "On a fresh simulator the app reads `undetermined` without the grant, not `denied`",
     "On a fresh simulator the app reads `denied` without the grant",
     "lacks the state a fresh simulator reads without the grant"),
    ("ios-simulator", "SKILL.md", "xcodebuild -version || rc=1\nexit \"$rc\"",
     "xcodebuild -version || rc=1\naxe --version || rc=1\nexit \"$rc\"",
     "holds a check of AXe and one every session runs"),
    ("ios-simulator", "SKILL.md", "rc=0\nls -d", "ls -d", "never sets rc=0"),
    ("ios-simulator", "SKILL.md", "ls -d \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" || rc=1",
     "ls -d \"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\"", "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "xcodebuild -version || rc=1\nexit \"$rc\"", "xcodebuild -version\nexit \"$rc\"",
     "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "axe describe-ui --help | grep -- --agent || rc=1",
     "axe describe-ui --help | grep -- --agent", "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "set -o pipefail\n", "", "without `set -o pipefail`"),
    ("ios-simulator", "SKILL.md", "axe --version || rc=1\nexit \"$rc\"", "axe --version\nexit \"$rc\"",
     "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "axe --version || rc=1\nexit \"$rc\"", "axe --version || rc=1",
     "does not close with exit"),
    ("ios-simulator", "SKILL.md", "axe --version || rc=1\nexit \"$rc\"", "axe --version || rc=1\nexit 0",
     "does not close with exit"),
    ("ios-simulator", "SKILL.md", "axe describe-ui --help | grep -- --agent || rc=1",
     "axe describe-ui --help | grep -- --agent || true", "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "AXE=$(realpath \"$(command -v axe)\") || rc=1",
     "AXE=$(realpath \"$(command -v axe)\")", "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "skills/axe/SKILL.md\" || rc=1", "skills/axe/SKILL.md\"",
     "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "rc=0\nAXE=", "AXE=", "never sets rc=0"),
    ("ios-simulator", "SKILL.md", "xcodebuild -version || rc=1\nexit \"$rc\"", "xcodebuild -version || rc=1",
     "does not close with exit"),
    ("ios-simulator", "SKILL.md", "xcodebuild -version || rc=1\nexit \"$rc\"", "xcodebuild -version || rc=1\nexit 0",
     "does not close with exit"),
    ("ios-simulator", "SKILL.md", "simulators-broker\" || rc=1", "simulators-broker\" || true",
     "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "rc=0\nSDK=", "SDK=", "never sets rc=0"),
    ("android-emulator", "SKILL.md",
     "grep -H Pkg.Revision \"$SDK\"/system-images/android-*/google_apis/arm64-v8a/source.properties || rc=1",
     "grep -H Pkg.Revision \"$SDK\"/system-images/android-*/google_apis/arm64-v8a/source.properties",
     "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "emulator_version=$(\"$SDK/emulator/emulator\" -version) || rc=1",
     "emulator_version=$(\"$SDK/emulator/emulator\" -version)", "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "\"$SDK/platform-tools/adb\" version || rc=1\nexit \"$rc\"",
     "\"$SDK/platform-tools/adb\" version\nexit \"$rc\"", "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "\"$SDK/platform-tools/adb\" version || rc=1\nexit \"$rc\"",
     "\"$SDK/platform-tools/adb\" version || rc=1", "does not close with exit"),
    ("android-emulator", "SKILL.md", "\"$SDK/platform-tools/adb\" version || rc=1\nexit \"$rc\"",
     "\"$SDK/platform-tools/adb\" version || rc=1\nexit 0", "does not close with exit"),
    ("android-emulator", "SKILL.md", "simulators-broker\" || rc=1", "simulators-broker\"",
     "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "arm64-v8a || rc=1", "arm64-v8a",
     "does not reach the block's exit status"),
    ("android-emulator", "SKILL.md", "source.properties || rc=1", "source.properties || true",
     "does not reach the block's exit status"),
    ("ios-simulator", "SKILL.md", "Exit 21 with `Cannot find process", "Exit 22 with `Cannot find process",
     "lacks the exit of a first record that finds no process"),
    ("ios-simulator", "SKILL.md", "run the same call again, once, and report", "stop and report",
     "lacks the rerun of a first record"),
    ("ios-simulator", "SKILL.md", "are instruments, not templates:", "are templates, not instruments:",
     "lacks the instruments that are not templates"),
    ("ios-simulator", "SKILL.md", "exits 33 with", "exits 3 with", "lacks the exit of a template that does not exist"),
    ("ios-simulator", "SKILL.md", "exits 33 with", "exits 34 with", "names exit code 34"),
    ("ios-simulator", "SKILL.md", "and exits 2 with `Activity", "and exits 0 with `Activity",
     "lacks Activity Monitor failing on a simulator"),
    ("ios-simulator", "SKILL.md", "Power Profiler exits 2 with", "Power Profiler exits 0 with",
     "lacks Power Profiler failing on a simulator"),
    ("ios-simulator", "SKILL.md", "exits 10 with", "exits 0 with", "lacks the export of a Power Profiler trace failing"),
    ("ios-simulator", "SKILL.md", "A record takes no slot and never goes through `run`.", "A record goes through `run`.",
     "lacks the slot of a record"),
    ("ios-simulator", "SKILL.md", "--device <UDID> --attach <pid>", "--attach <pid>",
     "records a trace without naming its device"),
    ("ios-simulator", "SKILL.md", "xcrun xctrace record --template Logging",
     "\"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker\" run --wait-limit 180 -- xcrun xctrace record --template Logging",
     "records a trace inside a call of the broker"),
    ("ios-simulator", "SKILL.md", "width is 375 pt in Windowed Apps", "width is 320 pt in Windowed Apps",
     "lacks the narrowest iPad window"),
    ("ios-simulator", "SKILL.md", "pt only in Full Screen Apps", "pt in every mode",
     "lacks the 320 pt window of Full Screen Apps only"),
    ("ios-simulator", "SKILL.md", "(`axe tap -x X -y Y --hold 1.2`)", "(`axe tap -x X -y Y`)",
     "lacks the long press that offers Slide Over"),
    ("ios-simulator", "SKILL.md", "Layout that depends on width is not covered",
     "Layout that depends on width is covered", "lacks width-dependent layout as not covered"),
    ("ios-simulator", "SKILL.md", "the Application element's frame in", "a screenshot's size in",
     "lacks the window's size from the Application frame"),
    ("ios-simulator", "SKILL.md", "major radius of 20 pt, which SwiftUI", "major radius of 10 pt, which SwiftUI",
     "lacks the radius of every touch"),
    ("ios-simulator", "SKILL.md", "a `Button` fired up to 11 pt", "a `Button` fired up to 16 pt",
     "lacks how far a SwiftUI Button fires outside its frame"),
    ("ios-simulator", "SKILL.md", "and between two SwiftUI targets the nearer", "and between two SwiftUI targets the first",
     "lacks the nearer of two SwiftUI targets firing"),
    ("ios-simulator", "SKILL.md", "while a UIKit `UIButton` fired only inside its bounds",
     "while a UIKit `UIButton` fired outside its bounds too", "lacks a UIKit button firing only inside its bounds"),
    ("ios-simulator", "SKILL.md", "tap a 1 pt grid across the gap", "tap the middle of the gap",
     "lacks the recipe for the gap between two controls"),
    ("ios-simulator", "SKILL.md", "A light fingertip under about 13 pt, and the release and a drag off the control, are",
     "A light fingertip, the release and a drag off the control are", "lacks what a thumb-sized press does not cover"),
    ("ios-simulator", "SKILL.md", "a smaller radius needs a test-only hook in the app that sets the UITouch's radius",
     "a smaller radius is set with an `axe touch` option", "lacks the hook that sets a smaller radius"),
    ("ios-simulator", "SKILL.md", "every touch has a major radius of 20 pt and no force,", "a touch has no radius or force,",
     "lacks the contact patch among the limits"),
    ("ios-simulator", "SKILL.md", "needs `--display=<n>` before the file**,", "takes no further option**,",
     "lacks the display option of a Duo screenshot"),
    ("ios-simulator", "SKILL.md", "before the file**, and exits 22", "before the file**, and exits 0",
     "lacks the exit of a Duo screenshot without a display"),
    ("ios-simulator", "SKILL.md", "the inner screen, live while the hinge is open",
     "the cover screen, live while the hinge is open", "lacks the larger display as the inner screen"),
    ("ios-simulator", "SKILL.md", "the other one screenshots all black with exit 0.", "the other one fails with exit 22.",
     "lacks the other display of a Duo screenshot"),
    ("ios-simulator", "SKILL.md", "the inner number from that listing", "the inner number, which is always 3",
     "lacks the inner screen's number taken from the listing"),
    ("ios-simulator", "SKILL.md", "An Allocations table needs `--launch`, not `--attach`",
     "An Allocations table needs `--attach`, not `--launch`", "lacks the launch an Allocations table needs"),
    ("ios-simulator", "SKILL.md", "An Allocations table needs `--launch`, not `--attach`", "",
     "lacks the launch an Allocations table needs"),
    ("ios-simulator", "SKILL.md", "`--launch -- <path to the .app>` in place of `--attach <pid>`",
     "`--attach <pid>` in place of `--launch -- <path to the .app>`", "lacks the recipe's launch in place of the attach"),
    ("ios-simulator", "SKILL.md", "`--launch -- <path to the .app>` in place of `--attach <pid>`", "",
     "lacks the recipe's launch in place of the attach"),
    ("ios-simulator", "SKILL.md", "The list holds only allocations still alive when the record stopped",
     "The list holds every allocation the record made", "lacks the live-only limit of the Allocations list"),
    ("ios-simulator", "SKILL.md", "The list holds only allocations still alive when the record stopped", "",
     "lacks the live-only limit of the Allocations list"),
    ("ios-simulator", "SKILL.md", "If the export has no `<row>`, report the record's log to the user",
     "If the export has no `<row>`, run the export again", "lacks the log reported when the export has no row"),
    ("ios-simulator", "SKILL.md", "If the export has no `<row>`, report the record's log to the user", "",
     "lacks the log reported when the export has no row"),
    ("ios-simulator", "SKILL.md", 'detail[@name="Allocations List"]', 'detail[@name="Allocations"]',
     "lacks the export's Allocations List detail"),
    ("ios-simulator", "SKILL.md", '/details/detail[@name="Allocations List"]', "/details",
     "lacks the export's Allocations List detail"),
    ("ios-simulator", "SKILL.md", "Otherwise run the same call again at once", "", "lacks the rerun at once"),
    ("android-emulator", "SKILL.md", "Otherwise run the same call again at once", "", "lacks the rerun at once"),
    ("ios-simulator", "SKILL.md", "for 120 s is taken", "for 600 s is taken", "lacks the rerun at once"),
    ("android-emulator", "SKILL.md", "for 120 s is taken", "for 600 s is taken", "lacks the rerun at once"),
    ("ios-simulator", "SKILL.md", "run the same call again at once", "run the same call again later",
     "lacks the rerun at once"),
    ("android-emulator", "SKILL.md", "run the same call again at once", "run the same call again later",
     "lacks the rerun at once"),
    ("ios-simulator", "SKILL.md", "the steps above must fit in those 120 s", "the steps above may take longer",
     "lacks the rerun at once"),
    ("android-emulator", "SKILL.md", "the steps above must fit in those 120 s", "the steps above may take longer",
     "lacks the rerun at once"),
    ("ios-simulator", "SKILL.md", "a rerun later than that gets a new arrival",
     "a rerun later than that keeps its arrival", "lacks the rerun at once"),
    ("android-emulator", "SKILL.md", "a rerun later than that gets a new arrival",
     "a rerun later than that keeps its arrival", "lacks the rerun at once"),
    ("android-emulator", "scripts/test-run.sh", 'shell pm grant "$APP" android.permission.RECORD_AUDIO',
     'shell pm revoke "$APP" android.permission.RECORD_AUDIO', "lacks the microphone grant a test run gives its app"),
    ("android-emulator", "scripts/test-run.sh", "grep -q 'android.permission.RECORD_AUDIO' <<< \"$DUMP\"", "true",
     "lacks the grant only to an app that requests the microphone"),
    ("android-emulator", "scripts/test-run.sh",
     '"$ADB" -P "$ADB_PORT" -s "$SERIAL" push "$WAV" "/data/local/tmp/$NAME"',
     '"$ADB" -P "$ADB_PORT" -s "$SERIAL" push "$WAV" "/data/local/tmp/input.wav"',
     "lacks the input WAV pushed to the device"),
    ("android-emulator", "scripts/test-run.sh", 'shell run-as "$APP" cp "/data/local/tmp/$NAME" "files/$NAME"',
     'shell run-as "$APP" true', "lacks the input WAV copied into the app's files directory"),
    ("android-emulator", "scripts/test-run.sh", 'INPUT_ARGS=(-e input_wav "$NAME")',
     'INPUT_ARGS=(-e input_name "$NAME")', "lacks the input WAV named to the instrumentation as input_wav"),
    ("android-emulator", "scripts/test-run.sh", 'shell run-as "$APP" mkdir -p files', 'shell run-as "$APP" true',
     "lacks the files directory made before the copy"),
    ("android-emulator", "SKILL.md", "Before the app's first launch its `files` directory does not exist",
     "After the app's first launch its `files` directory exists", "lacks the files directory a fresh install lacks"),
    ("android-emulator", "scripts/test-run.sh",
     r'''grep -Eq '^OK \([1-9][0-9]* tests?\)[[:space:]]*$' "$D/instrument.out"''',
     r'''grep -Eq '^OK \([0-9]* tests?\)[[:space:]]*$' "$D/instrument.out"''',
     "lacks the result line that sets the run's status"),
    ("android-emulator", "SKILL.md", "`test-run.sh` grants the app under test its microphone",
     "`test-run.sh` leaves the app's permissions as installed", "lacks the grant a test run gives its app"),
    ("android-emulator", "SKILL.md", "cannot run through `test-run.sh` as it is", "can run through `test-run.sh` as it is",
     "lacks the grant a test run always makes when the app requests it"),
    ("android-emulator", "SKILL.md", "and no `FAILURES!!!` line is printed", "",
     "lacks the status of a run with no FAILURES!!! line"),
    ("android-emulator", "SKILL.md", "stops the run with exit 64 before the emulator starts",
     "stops the run with exit 0 before the emulator starts", "lacks the input WAV names a run refuses"),
    ("android-emulator", "SKILL.md", "With `--input-wav <wav>` before the image", "With a WAV before the image",
     "lacks the input WAV a test run takes"),
    ("android-emulator", "SKILL.md", "Without an input WAV, the emulator's microphone delivers near silence",
     "Without an input WAV, the emulator's microphone delivers a tone", "lacks the near silence without an input"),
    ("android-emulator", "SKILL.md", "until the marker is there, not merely the file", "",
     "lacks the end marker a read-back waits for"),
    ("ios-simulator", "SKILL.md", 'xcrun simctl privacy "$u" grant microphone <bundle-id> &&', "",
     "lacks the microphone grant a test run gives its app"),
    ("ios-simulator", "SKILL.md", 'simctl privacy "$u" grant microphone <bundle-id>',
     'simctl privacy "$u" grant camera <bundle-id>', "lacks the microphone grant a test run gives its app"),
    ("ios-simulator", "SKILL.md", "rc=${PIPESTATUS[0]}", "rc=$?", "lacks the rc a test run takes from xcodebuild"),
    ("ios-simulator", "SKILL.md", ' 2>&1 | tee "$log"', "", "lacks the log a test run keeps xcodebuild's output in"),
    ("ios-simulator", "SKILL.md", r'grep -q "\*\* TEST SUCCEEDED \*\*" "$log" && ', "",
     "lacks the TEST SUCCEEDED line a test run needs"),
    ("ios-simulator", "SKILL.md", "Executed [1-9][0-9]* tests?, ", "Executed [0-9]* tests?, ",
     "lacks the count of tests a test run needs"),
    ("ios-simulator", "SKILL.md", ' || grep -Eq "✔ Test run with [1-9][0-9]* tests?" "$log"', "",
     "lacks the count of tests a test run needs"),
    ("ios-simulator", "SKILL.md", 'if [ "$rc" -eq 0 ] && ', "if ", "lacks the exit 0 a test run needs first"),
    ("ios-simulator", "SKILL.md", "so a run that counts zero tests fails even at exit 0",
     "so a run that counts zero tests passes at exit 0", "lacks the pass rule of a test run"),
    ("android-emulator", "scripts/test-run.sh", NAME_GUARD, "*)",
     "lacks the input WAV's name held to the characters the device shell takes"),
    ("android-emulator", "scripts/test-run.sh", "trap stop_adb_server EXIT", "",
     "lacks the adb server stopped on every exit"),
    ("android-emulator", "scripts/test-run.sh", "grep -q '^ADB_PID=' \"$STATE_FILE\"", "true",
     "lacks the adb server stopped only once startup has recorded one"),
    ("android-emulator", "scripts/test-run.sh",
     '|| echo "test-run.sh: stop-adb.sh did not stop the adb server that startup.sh started" >&2', "|| true",
     "lacks the message when an adb server that will not stop is reported"),
    ("ios-simulator", "SKILL.md", "with `timeout` 7200000, and follow the", "with `timeout` 600000, and follow the",
     "the Bash tool's background mode and its timeout"),
    ("ios-simulator", "SKILL.md", "in the Bash tool's background mode, with", "in the foreground, with",
     "places in the Bash tool's background mode"),
    ("ios-simulator", "SKILL.md", "- A drive holds a slot for create, boot and install only.",
     "- A drive holds a slot for create, boot and install only; run a trace in the Bash tool's background mode.",
     "places in the Bash tool's background mode"),
    ("ios-simulator", "SKILL.md", "host's own message on when you will hear back",
     "host's own message on when to check back", "the host's message on when a run in the background ends"),
    ("ios-simulator", "SKILL.md", "Poll nothing: not its output file, not its", "Poll its output file, not its",
     "the prohibition to poll a run in the background"),
    ("ios-simulator", "SKILL.md", "processes, not its simulator.", "processes.",
     "the prohibition to poll a run in the background"),
    ("ios-simulator", "SKILL.md", "completion in your own words is not the notice",
     "completion in your own words is the notice", "the notice that ends a run in the background"),
    ("ios-simulator", "SKILL.md", "exit 75 means the broker's own wait of 3600 s ran out",
     "exit 75 means the broker's own wait of 360 s ran out", "the exit of a run in the background whose wait ran out"),
    ("ios-simulator", "SKILL.md", "exit 124 means the run went over the broker's run limit and was killed",
     "exit 124 means the run went over the broker's run limit and was left alone",
     "the exit of a run in the background that went over the run limit"),
    ("ios-simulator", "SKILL.md", "does not fit in one call: one app's UI tests",
     "fits in one call: one app's UI tests", "the run that does not fit one call"),
    ("ios-simulator", "SKILL.md", "358 to 395 s of testing alone", "58 to 95 s of testing alone",
     "the measured length of a suite that does not fit one call"),
    ("ios-simulator", "SKILL.md", "next sweep: delete nothing by hand.", "next sweep: delete it by hand.",
     "the line of a killed run that says to delete the simulator"),
    ("android-emulator", "SKILL.md", "with `timeout` 7200000;", "with `timeout` 600000;",
     "the Bash tool's background mode and its timeout"),
    ("android-emulator", "SKILL.md", "with `timeout` 7200000, and follow the host's own message",
     "with `timeout` 600000, and follow the host's own message", "the Bash tool's background mode and its timeout"),
    ("android-emulator", "SKILL.md", "in the Bash tool's background mode, with `timeout` 7200000;",
     "in the foreground, with `timeout` 7200000;", "places in the Bash tool's background mode"),
    ("android-emulator", "SKILL.md", "so start it in the Bash tool's background mode,",
     "so start it in the foreground,", "places in the Bash tool's background mode"),
    ("android-emulator", "SKILL.md", "Every route in this file starts with this check.",
     "Every route in this file starts with this check, and a long one runs in the Bash tool's background mode.",
     "places in the Bash tool's background mode"),
    ("android-emulator", "SKILL.md", "7200000;\n  follow the host's own message on when you will hear back",
     "7200000;\n  follow the host's own message on when to look",
     "the host's message on when a run in the background ends"),
    ("android-emulator", "SKILL.md", "and follow the host's own message on when you will hear back",
     "and follow the host's own message on when to look", "the host's message on when a run in the background ends"),
    ("android-emulator", "SKILL.md", "Poll nothing: not its output file, not\n  its processes.",
     "Poll its output file, not\n  its processes.", "the prohibition to poll a run in the background"),
    ("android-emulator", "SKILL.md", "Poll nothing:\n  not its output file", "Poll it:\n  its output file",
     "the prohibition to poll a run in the background"),
    ("android-emulator", "SKILL.md", "a completion in\n  your own words is not the notice",
     "a completion in\n  your own words is the notice", "the notice that ends a run in the background"),
    ("android-emulator", "SKILL.md", "task; a completion in your own words is not the notice",
     "task; a completion in your own words is the notice", "the notice that ends a run in the background"),
    ("android-emulator", "SKILL.md", "means the broker's own wait of 3600 s ran out",
     "means the broker's own wait of 360 s ran out", "the exit of a run in the background whose wait ran out"),
    ("android-emulator", "SKILL.md", "means the suite ran over the broker's run limit and was killed",
     "means the suite ran over the broker's run limit and was left alone",
     "the exit of a run in the background that went over the run limit"),
    ("android-emulator", "SKILL.md", "or that the tool cut after the suite started, runs by the same",
     "runs by the same", "the suite that does not fit one call"),
    ("android-emulator", "SKILL.md", "so it goes at the next sweep: stop\n  and delete nothing by hand.",
     "so delete it by hand.", "the line of a killed run that says to delete the emulator"),
    ("android-emulator", "SKILL.md", "not redirected to a file", "redirected to a file",
     "the output of a managed-device script kept on the call's own output"),
    ("ios-simulator", "SKILL.md", "replaces it: never install or", "replaces it: install or",
     "the prohibition to install or upgrade anything"),
    ("android-emulator", "SKILL.md", "Never install or upgrade anything: no `sdkmanager` install",
     "Install or upgrade what is missing: no `sdkmanager` install", "the prohibition to install or upgrade anything"),
    ("ios-simulator", "SKILL.md", "never `booted`, `all`, a simulator's name, or",
     "never `booted`, a simulator's name, or", "the devices a session may choose and the ways it never chooses one"),
    ("ios-simulator", "SKILL.md", "never `booted`, `all`, a simulator's name, or",
     "never `all`, a simulator's name, or", "the devices a session may choose and the ways it never chooses one"),
    ("ios-simulator", "SKILL.md", "`axe list-simulators` to choose a device.", "an `axe` listing to choose a device.",
     "the devices a session may choose and the ways it never chooses one"),
    ("ios-simulator", "SKILL.md", "`iOS-27-2`: never use it.", "`iOS-27-2`: use it when needed.",
     "the prohibition of the selected input mode"),
    ("ios-simulator", "SKILL.md", "- Never shut down or delete a simulator you did not create,",
     "- Shut down or delete a simulator you did not create,", "the simulators and the process a session never ends"),
    ("ios-simulator", "SKILL.md", "never run `xcrun simctl shutdown all`,", "run `xcrun simctl shutdown all`,",
     "the simulators and the process a session never ends"),
    ("ios-simulator", "SKILL.md", "and never kill `axe hid-broker`, which exits",
     "and kill `axe hid-broker`, which exits", "the simulators and the process a session never ends"),
    ("ios-simulator", "SKILL.md", "- Never `axe agent`, which sends", "- Use `axe agent`, which sends",
     "the prohibition of `axe agent`"),
    ("ios-simulator", "SKILL.md", "and never use its tools that create or boot a",
     "and use its tools that create or boot a",
     "the prohibition of the XcodeBuildMCP tools that run outside the broker"),
    ("ios-simulator", "SKILL.md", "and never creates, erases or deletes it.", "and creates it when it is missing.",
     "the prohibition to create, erase or delete a persistent device"),
    ("ios-simulator", "SKILL.md", "later, and never deletes it.", "later, and deletes it.",
     "the attached simulator that `drive end` lets go"),
    ("ios-simulator", "SKILL.md", "An attached simulator is never deleted: restore every setting",
     "An attached simulator is deleted: restore every setting",
     "the attached simulator whose settings are restored before its lease ends"),
    ("ios-simulator", "SKILL.md", "attached simulator, stop input, end its lease and tell the user.",
     "attached simulator, stop input, end its lease and delete it.", "the attached simulator that a quarantine leaves"),
    ("ios-simulator", "SKILL.md", "end its lease and tell the\nuser.", "end its lease and delete it.",
     "the attached simulator that is not ready"),
    ("ios-simulator", "SKILL.md", "- Never type into a sign-in page or enter credentials.",
     "- Type into a sign-in page or enter credentials.", "the prohibition to type into a sign-in page"),
    ("ios-simulator", "SKILL.md", "so never install a loopback device", "so install a loopback device",
     "the prohibition to install a loopback device"),
    ("ios-simulator", "SKILL.md", "because its command outran that worst case, leaves nothing",
     "because its command ran long, leaves nothing", "lacks the call the tool cuts"),
    ("android-emulator", "SKILL.md", "because its command outran that worst case, leaves nothing",
     "because its command ran long, leaves nothing", "lacks the call the tool cuts"),
    ("ios-simulator", "SKILL.md", "leaves nothing\n  leased,", "leaves its lease\n  held,",
     "lacks the call the tool cuts"),
    ("android-emulator", "SKILL.md", "leaves nothing\n  leased,", "leaves its lease\n  held,",
     "lacks the call the tool cuts"),
    ("ios-simulator", "SKILL.md", "Report the\n  cut to the user.", "Say nothing\n  of it.",
     "lacks the report of a cut call"),
    ("android-emulator", "SKILL.md", "Report the cut to\n  the user.", "Say nothing of\n  it.",
     "lacks the report of a cut call"),
    ("ios-simulator", "SKILL.md", "or lease. Report the", "or lease. A call that timed out is not cut. Report the",
     "cut-call rule says 'timed out'"),
    ("android-emulator", "SKILL.md", "or lease. Report the cut to",
     "or lease. A call that timed out is not cut. Report the cut to", "cut-call rule says 'timed out'"),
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

    def with_call_rewritten(self, name: str, verb: str, rewrite: Callable[[str, int], str]) -> Files:
        """The skill with what follows the verb of its one call of `verb`, rewritten from it and the call's limit."""
        files = read_skill(name)
        text = files["SKILL.md"]
        calls = [call for call in WAITING_CALL.finditer(text) if call.group(1) == verb]
        self.assertEqual(len(calls), 1, f"{name} has not one call of {verb}")
        rest = calls[0].group(2)
        limit = WAIT_LIMIT_FIRST.match(rest)
        self.assertIsNotNone(limit, f"the call of {verb} has no wait limit to rewrite")
        files["SKILL.md"] = text[: calls[0].start(2)] + rewrite(rest, int(limit.group(1))) + text[calls[0].end(2) :]
        return files

    def test_a_wait_limit_that_is_not_the_first_word_after_the_verb_is_found(self) -> None:
        option = protocol.WAIT_LIMIT_OPTION

        def dropped(rest: str, limit: int) -> str:
            return rest.replace(f" {option} {limit}", "", 1)

        def joined_to_its_number_by_an_equals_sign(rest: str, limit: int) -> str:
            return rest.replace(f"{option} {limit}", f"{option}={limit}", 1)

        def after_the_command_or_the_device(rest: str, limit: int) -> str:
            return dropped(rest, limit) + f" {option} {limit}"

        for name, verb in COMMAND_WORST_CASE:
            for rewrite in (dropped, joined_to_its_number_by_an_equals_sign, after_the_command_or_the_device):
                with self.subTest(f"{name} {verb} {rewrite.__name__}"):
                    found = problems(name, self.with_call_rewritten(name, verb, rewrite))
                    self.assertTrue(any("as the first word after its verb" in line for line in found), found)

    def with_limit(self, name: str, verb: str, seconds: int) -> Files:
        """The skill with the wait limit of its one call of `verb` changed to `seconds`."""
        option = protocol.WAIT_LIMIT_OPTION
        return self.with_call_rewritten(
            name, verb, lambda rest, limit: rest.replace(f" {option} {limit}", f" {option} {seconds}", 1)
        )

    def test_a_wait_limit_outside_the_range_the_broker_takes_is_found(self) -> None:
        low, high = protocol.MIN_WAIT_LIMIT_SECONDS, protocol.MAX_WAIT_LIMIT_SECONDS
        for name, verb in COMMAND_WORST_CASE:
            for seconds in (low - 1, high + 1):
                with self.subTest(f"{name} {verb} {seconds}"):
                    found = problems(name, self.with_limit(name, verb, seconds))
                    self.assertTrue(any(f"not a whole number from {low} to {high}" in line for line in found), found)

    def test_a_wait_limit_is_held_to_the_second_under_the_tool_limit(self) -> None:
        for (name, verb), worst in COMMAND_WORST_CASE.items():
            fits = TOOL_LIMIT_SECONDS - OVERRUN_SECONDS - worst - 1
            with self.subTest(f"{name} {verb} {fits}, the most that fits"):
                found = problems(name, self.with_limit(name, verb, fits))
                self.assertFalse(any("is not under the tool's" in line for line in found), found)
            with self.subTest(f"{name} {verb} {fits + 1}, one more"):
                found = problems(name, self.with_limit(name, verb, fits + 1))
                self.assertTrue(any("is not under the tool's" in line for line in found), found)

    def test_a_script_bash_cannot_parse_is_found(self) -> None:
        files = read_skill(SCRATCH_SKILL)
        files["scripts/stop-adb.sh"] += "\nif then\n"
        self.assertEqual(len(bash_syntax_errors(files)), 1)


if __name__ == "__main__":
    unittest.main()
