#!/bin/bash
# An instrumented test run on an emulator of its own, from the AVD's creation to the console's kill
# of the emulator, as one command of the simulators broker's `run`:
#
#   test-run.sh <image> <apk> <test apk> <test package>/<runner> [am instrument option...]
#
# It runs startup.sh, installs the test APK, runs `am instrument -w` with the options given, then
# asks the emulator to end by its console, without waiting for it to exit, and exits with the
# instrumentation's status. On every exit, a failed step's included, it stops the adb server
# startup.sh started, by stop-adb.sh: the broker's sweep stops no adb server. What else it leaves, the
# emulator, the AVD and the scratch directory, the sweep removes once the run has ended.
set -euo pipefail
if [ "$#" -lt 4 ]; then
    echo "usage: test-run.sh <image> <apk> <test apk> <test package>/<runner> [am instrument option...]" >&2
    exit 64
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
    # startup.sh records the server once it has started one; before that there is none to stop.
    if [ -f "$STATE_FILE" ] && grep -q '^ADB_PID=' "$STATE_FILE"; then
        bash "$HERE/stop-adb.sh" "$STATE_FILE" || true
    fi
    exit "$status"
}
trap stop_adb_server EXIT

bash "$HERE/startup.sh" "$IMAGE_ARG" "$APK_ARG"
. "$HERE/check.sh" "$STATE_FILE"
"$ADB" -P "$ADB_PORT" -s "$SERIAL" install -r "$TEST_APK"
set +e
"$ADB" -P "$ADB_PORT" -s "$SERIAL" shell am instrument -w "$@" "$COMPONENT"
RC=$?
# The console's kill goes on past a failed step, so the run's status stays the instrumentation's.
printf 'auth %s\navd name\nquit\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r' | tee "$D/name"
if grep -qx "$AVD_NAME" "$D/name"; then
    printf 'auth %s\nkill\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r'
fi
exit "$RC"
