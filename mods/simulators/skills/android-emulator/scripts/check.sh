# Sourced first by every call that reaches the session's adb server or emulator:
#
#   . check.sh <state file>
#
# It reads the state file, then prints the adb server's and the emulator's process lines when each
# is alive with its recorded name and start time, and ends the call otherwise, before any command
# after it reaches a server or a device that is no longer the session's.
. "$1"
ps -p "$ADB_PID" -o lstart=,comm= | grep -F "$ADB_START" | grep "[ /]$ADB_NAME\$" || exit 1
ps -p "$EMU_PID" -o lstart=,comm= | grep -F "$EMU_START" | grep "[ /]$EMU_NAME\$" || exit 1
