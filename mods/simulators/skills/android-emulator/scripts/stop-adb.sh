#!/bin/bash
# Stops the session's own adb server, the one startup.sh or restart-adb.sh recorded:
#
#   stop-adb.sh <state file>
#
# It signals the recorded PID only while that PID is alive with the recorded name and start time,
# and prints ADB_SERVER_STOPPED; when it is not, it signals nothing and prints ADB_SERVER_GONE. It
# touches no emulator: `drive end` does, through the broker's sweep.
set -euo pipefail
. "$1"
if ps -p "$ADB_PID" -o lstart=,comm= | grep -F "$ADB_START" | grep "[ /]$ADB_NAME\$"; then
    kill "$ADB_PID"
    echo "ADB_SERVER_STOPPED"
else
    echo "ADB_SERVER_GONE"
fi
