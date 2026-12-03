#!/bin/bash
# An instrumented test run on an emulator of its own, from the AVD's creation to the emulator's end,
# as one command of the simulators broker's `run`:
#
#   test-run.sh <image> <apk> <test apk> <test package>/<runner> [am instrument option...]
#
# It runs startup.sh, installs the test APK, runs `am instrument -w` with the options given, then
# stops the emulator by its console and the adb server, and exits with the instrumentation's status.
# What it leaves, the AVD and the scratch directory included, the broker's sweep removes once the
# run has ended.
set -euo pipefail
if [ "$#" -lt 4 ]; then
    echo "usage: test-run.sh <image> <apk> <test apk> <test package>/<runner> [am instrument option...]" >&2
    exit 64
fi
HERE=$(dirname "$0")
IMAGE_ARG=$1
APK_ARG=$2
TEST_APK=$3
COMPONENT=$4
shift 4
bash "$HERE/startup.sh" "$IMAGE_ARG" "$APK_ARG"
. "$HERE/check.sh" "$CLAUDE_SIMULATORS_SCRATCH/state"
"$ADB" -P "$ADB_PORT" -s "$SERIAL" install -r "$TEST_APK"
set +e
"$ADB" -P "$ADB_PORT" -s "$SERIAL" shell am instrument -w "$@" "$COMPONENT"
RC=$?
# The teardown goes on past a failed step, so the run's status stays the instrumentation's; what a
# failed step leaves, the sweep removes.
printf 'auth %s\navd name\nquit\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r' | tee "$D/name"
if grep -qx "$AVD_NAME" "$D/name"; then
    printf 'auth %s\nkill\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r'
fi
bash "$HERE/stop-adb.sh" "$STATE"
exit "$RC"
