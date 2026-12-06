#!/bin/bash
# An instrumented test run on an emulator of its own, from the AVD's creation to the console's kill
# of the emulator, as one command of the simulators broker's `run`:
#
#   test-run.sh [--input-wav <wav>] <image> <apk> <test apk> <test package>/<runner> [am instrument option...]
#
# It runs startup.sh, installs the test APK, and grants the app under test RECORD_AUDIO when the app
# requests it, as a drive grants it before an audio check. It runs `am instrument -w` with the options
# given, then asks the emulator to end by its console, without waiting for it to exit. It exits 0 only
# when the instrumentation reports OK for at least one test. With --input-wav it first copies the WAV
# into the app's files directory under its own name, and passes that name as the instrumentation
# argument input_wav, which a test reads to launch the app's audio route in place of the microphone. On
# every exit, a failed step's included, it stops the adb server startup.sh started, by stop-adb.sh: the
# broker's sweep stops no adb server. What else it leaves, the emulator, the AVD and the scratch
# directory, the sweep removes once the run has ended.
set -euo pipefail
usage() {
    echo "usage: test-run.sh [--input-wav <wav>] <image> <apk> <test apk> <test package>/<runner> [am instrument option...]" >&2
    exit 64
}
WAV=
if [ "${1:-}" = --input-wav ]; then
    [ "$#" -ge 2 ] || usage
    WAV=$2
    shift 2
fi
if [ "$#" -lt 4 ]; then
    usage
fi
if [ -n "$WAV" ] && [ ! -f "$WAV" ]; then
    echo "test-run.sh: the input WAV $WAV is not a file" >&2
    exit 64
fi
# The name goes to the device's shell, which splits a name with a space and reads any other metacharacter in it. The
# guard lists its characters: a range of a bash before 5 follows the locale, and in en_US.UTF-8 [a-z] matches e with an
# acute accent.
if [ -n "$WAV" ]; then
    NAME=$(basename -- "$WAV")
    case "$NAME" in
        *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
            echo "test-run.sh: the input WAV's name $NAME holds a character other than A-Za-z0-9._- in it" >&2
            exit 64
            ;;
    esac
fi
HERE=$(dirname "$0")
STATE_FILE=${CLAUDE_SIMULATORS_SCRATCH:?run test-run.sh under the simulators broker}/state
IMAGE_ARG=$1
APK_ARG=$2
TEST_APK=$3
COMPONENT=$4
shift 4

stop_adb_server() {
    local status=$?
    # startup.sh records the server once it has started one; before that there is none to stop. A stop that fails is
    # reported, and the run keeps its own status.
    if [ -f "$STATE_FILE" ] && grep -q '^ADB_PID=' "$STATE_FILE"; then
        bash "$HERE/stop-adb.sh" "$STATE_FILE" || echo "test-run.sh: stop-adb.sh did not stop the adb server that startup.sh started" >&2
    fi
    exit "$status"
}
trap stop_adb_server EXIT

bash "$HERE/startup.sh" "$IMAGE_ARG" "$APK_ARG"
. "$HERE/check.sh" "$STATE_FILE"
"$ADB" -P "$ADB_PORT" -s "$SERIAL" install -r "$TEST_APK"

# The app under test is the target of the test package's instrumentation, as the device's listing names it.
TEST_PACKAGE=${COMPONENT%%/*}
LISTING=$("$ADB" -P "$ADB_PORT" -s "$SERIAL" shell pm list instrumentation)
APP=$(awk -v test="$TEST_PACKAGE" '
    index($0, "instrumentation:" test "/") == 1 && match($0, /\(target=[^)]*\)/) {
        print substr($0, RSTART + 8, RLENGTH - 9)
    }' <<< "$LISTING" | head -n 1)
if [ -z "$APP" ]; then
    echo "test-run.sh: the listing names no instrumentation target for $TEST_PACKAGE" >&2
    exit 1
fi

# The grant a drive makes before an audio check. The app's dump names the permissions it requests, and
# only one that requests RECORD_AUDIO is granted it. A grant the device refuses stops the run before the
# instrumentation starts, whether it prints the refusal or exits non-zero.
DUMP=$("$ADB" -P "$ADB_PORT" -s "$SERIAL" shell dumpsys package "$APP")
if grep -q 'android.permission.RECORD_AUDIO' <<< "$DUMP"; then
    GRANT_STATUS=0
    GRANT_OUTPUT=$("$ADB" -P "$ADB_PORT" -s "$SERIAL" shell pm grant "$APP" android.permission.RECORD_AUDIO 2>&1) || GRANT_STATUS=$?
    if [ "$GRANT_STATUS" -ne 0 ] || [ -n "$GRANT_OUTPUT" ]; then
        [ -z "$GRANT_OUTPUT" ] || printf '%s\n' "$GRANT_OUTPUT" >&2
        echo "test-run.sh: the grant of RECORD_AUDIO to $APP failed" >&2
        exit 1
    fi
fi

# The input WAV goes where a drive puts it, into the app's files directory, by way of /data/local/tmp,
# and its name goes to the test as the input_wav argument.
INPUT_ARGS=()
if [ -n "$WAV" ]; then
    "$ADB" -P "$ADB_PORT" -s "$SERIAL" push "$WAV" "/data/local/tmp/$NAME"
    # A fresh install has no files directory until the app first runs, so the copy needs it made first.
    "$ADB" -P "$ADB_PORT" -s "$SERIAL" shell run-as "$APP" mkdir -p files
    "$ADB" -P "$ADB_PORT" -s "$SERIAL" shell run-as "$APP" cp "/data/local/tmp/$NAME" "files/$NAME"
    INPUT_ARGS=(-e input_wav "$NAME")
fi
set +e
"$ADB" -P "$ADB_PORT" -s "$SERIAL" shell am instrument -w ${INPUT_ARGS[@]+"${INPUT_ARGS[@]}"} "$@" \
    "$COMPONENT" | tee "$D/instrument.out"
RC=${PIPESTATUS[0]}
# The console's kill goes on past a failed step, so the run's status stays the instrumentation's result.
printf 'auth %s\navd name\nquit\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r' | tee "$D/name"
if grep -qx "$AVD_NAME" "$D/name"; then
    printf 'auth %s\nkill\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r'
fi
# am instrument -w exits 0 when a test fails, so the run passes only with an OK result for at least one test and no
# FAILURES!!! line.
if [ "$RC" -ne 0 ]; then
    exit "$RC"
fi
if grep -Eq '^OK \([1-9][0-9]* tests?\)[[:space:]]*$' "$D/instrument.out" && ! grep -q '^FAILURES!!!' "$D/instrument.out"; then
    exit 0
fi
echo "test-run.sh: the instrumentation printed no OK result for a test" >&2
exit 1
