#!/bin/bash
# Starts the session's emulator: `drive start`'s command, and test-run.sh's first step.
#
#   startup.sh <image> <apk>
#
# It runs under the simulators broker's client, which hands it the device's name
# (CLAUDE_SIMULATORS_DEVICE) and a scratch directory of the run's own (CLAUDE_SIMULATORS_SCRATCH).
# The AVD bears that name and lives in the scratch directory, and so do the console's report socket
# and the state file, which every later script reads. It starts a private adb server, creates the
# AVD, boots it headless, confirms by the console that the emulator on the reported port runs that
# AVD, waits for the boot, and installs the APK. Each record it appends to the state file is also
# printed as a NAME=value line.
#
# Exits 3 with MANAGED_DEVICE_RUNNING, before it writes or starts anything, while an emulator of a
# Gradle-managed device runs, one whose `-id` ends in `_GradleManagedDevice` (M16); 5 with BOOT_TIMEOUT when the boot outlasts its budget; 64 on a wrong command line; any other
# non-zero status when a step fails. On a failure it stops the adb server it started: the broker's
# sweep stops the emulator and removes the scratch directory once the run's ticket has ended.
set -euo pipefail

if [ "$#" -ne 2 ]; then
    echo "usage: startup.sh <image> <apk>" >&2
    exit 64
fi
D=${CLAUDE_SIMULATORS_SCRATCH:?run startup.sh under the simulators broker}
NAME=${CLAUDE_SIMULATORS_DEVICE:?run startup.sh under the simulators broker}
# An emulator process, whose program is `emulator` or the `qemu-system-*` it becomes (M15), not one
# whose arguments only name the device.
ps -axo command= | grep -E '^[^ ]*/(emulator|qemu-system-[^ ]*) .*-id [^ ]*_GradleManagedDevice( |$)' > /dev/null && echo "MANAGED_DEVICE_RUNNING" && exit 3
SDK_DIR=${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}
JDK_DIR=${JAVA_HOME:-/opt/homebrew/opt/openjdk@17}

# Every name this script puts in the scratch directory is short: a Unix socket path holds at most
# 103 bytes, and the broker leaves 40 of them for the names in the directory.
{
    printf 'D=%q\n' "$D"
    printf 'STATE=%q\n' "$D/state"
    printf 'AVD_NAME=%q\n' "$NAME"
    printf 'ANDROID_AVD_HOME=%q\n' "$D/avd"
    printf 'SOCKET=%q\n' "$D/c.sock"
    printf 'SDK=%q\n' "$SDK_DIR"
    printf 'JDK=%q\n' "$JDK_DIR"
    printf 'ADB=%q\n' "$SDK_DIR/platform-tools/adb"
    printf 'EMULATOR=%q\n' "$SDK_DIR/emulator/emulator"
    printf 'AVDMANAGER=%q\n' "$SDK_DIR/cmdline-tools/latest/bin/avdmanager"
    printf 'IMAGE=%q\n' "$1"
    printf 'APK=%q\n' "$2"
    printf 'EMU_PID=\nEMU_NAME=\nEMU_START=\n'
} > "$D/state"
. "$D/state"
echo "STATE=$STATE"

ADB_PID=
stop_own_adb_server() {
    local status=$?
    if [ "$status" -ne 0 ] && [ -n "$ADB_PID" ]; then
        kill "$ADB_PID" 2> /dev/null || true # it may have exited already, which is what is wanted
    fi
    exit "$status"
}
trap stop_own_adb_server EXIT

ADB_PORT=$((20000 + RANDOM % 30000))
for TRY in 1 2 3
do
netstat -an -p tcp | grep "[.]$ADB_PORT .*LISTEN" > /dev/null && ADB_PORT=$((20000 + RANDOM % 30000)) && continue
"$ADB" -P "$ADB_PORT" server nodaemon > "$D/adb.log" 2>&1 < /dev/null &
ADB_PID=$!
sleep 2
kill -0 "$ADB_PID" 2> /dev/null && break
ADB_PORT=$((20000 + RANDOM % 30000))
done
ps -p "$ADB_PID" -o lstart=,comm= > "$D/adb.ps"
ADB_START=$(cut -c1-24 "$D/adb.ps")
ADB_NAME=$(sed 's|.*/||' "$D/adb.ps")
printf 'ADB_PORT=%s\nADB_PID=%s\nADB_NAME=%s\nADB_START=%s\n' "$ADB_PORT" "$ADB_PID" "$ADB_NAME" "$ADB_START"
printf "ADB_PORT=%s\nADB_PID=%s\nADB_NAME=%s\nADB_START='%s'\n" "$ADB_PORT" "$ADB_PID" "$ADB_NAME" "$ADB_START" >> "$STATE"
ps -p "$ADB_PID" -o lstart=,comm= | grep -F "$ADB_START" | grep "[ /]$ADB_NAME\$" || exit 1
mkdir -p "$ANDROID_AVD_HOME"
export ANDROID_AVD_HOME ANDROID_ADB_SERVER_PORT="$ADB_PORT"
echo no | JAVA_HOME="$JDK" "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$IMAGE" -d pixel_6
/usr/bin/perl -MIO::Socket::UNIX -e 'alarm 60; my $s = IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die "listen: $!\n"; my $c = $s->accept or die "accept: $!\n"; local $/; print <$c>' "$SOCKET" > "$D/port" &
LISTENER=$!
"$EMULATOR" -avd "$AVD_NAME" -no-window -no-snapshot -no-boot-anim -no-metrics -report-console "unix:$SOCKET" > "$D/emulator.log" 2>&1 < /dev/null &
EMU_PID=$!
DEADLINE=$((SECONDS + 50))
wait "$LISTENER"
CONSOLE_PORT=$(cat "$D/port")
SERIAL=emulator-$CONSOLE_PORT
ps -p "$EMU_PID" -o lstart=,comm= > "$D/emu.ps"
EMU_START=$(cut -c1-24 "$D/emu.ps")
EMU_NAME=$(sed 's|.*/||' "$D/emu.ps")
printf 'CONSOLE_PORT=%s\nSERIAL=%s\nEMU_PID=%s\nEMU_NAME=%s\nEMU_START=%s\n' "$CONSOLE_PORT" "$SERIAL" "$EMU_PID" "$EMU_NAME" "$EMU_START"
printf "CONSOLE_PORT=%s\nSERIAL=%s\nEMU_PID=%s\nEMU_NAME=%s\nEMU_START='%s'\n" "$CONSOLE_PORT" "$SERIAL" "$EMU_PID" "$EMU_NAME" "$EMU_START" >> "$STATE"
ps -p "$EMU_PID" -o lstart=,comm= | grep -F "$EMU_START" | grep "[ /]$EMU_NAME\$" || exit 1
printf 'auth %s\navd name\nquit\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r' | tee "$D/name"
grep -qx "$AVD_NAME" "$D/name" || exit 1
until [ "$("$ADB" -P "$ADB_PORT" -s "$SERIAL" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ]
do
[ "$SECONDS" -lt "$DEADLINE" ] || { echo "BOOT_TIMEOUT"; exit 5; }
sleep 2
done
"$ADB" -P "$ADB_PORT" -s "$SERIAL" install -r "$APK"
