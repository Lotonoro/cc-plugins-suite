#!/bin/bash
# Restarts the session's adb server when check.sh ended a call at the server's line:
#
#   restart-adb.sh <state file>
#
# It tries the recorded port first, which the emulator announced itself to, then a free one, at most
# three; records the new server in the state file; confirms by the console that the emulator still
# runs the session's AVD; and waits at most 30 s for the server to list the serial.
set -euo pipefail
. "$1"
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
. "$(dirname "$0")/check.sh" "$STATE"
printf 'auth %s\navd name\nquit\n' "$(cat ~/.emulator_console_auth_token)" | nc -w 10 127.0.0.1 "$CONSOLE_PORT" | tr -d '\r' | tee "$D/name"
grep -qx "$AVD_NAME" "$D/name" || exit 1
for I in $(seq 15)
do
"$ADB" -P "$ADB_PORT" devices | grep "^$SERIAL[[:space:]]" > /dev/null && break
sleep 2
done
"$ADB" -P "$ADB_PORT" devices | grep "^$SERIAL[[:space:]]" || exit 1
