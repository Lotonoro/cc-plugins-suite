# simulators

Two skills that build, drive and test an app on a simulator, and the broker they take their devices from:

- [`ios-simulator`](skills/ios-simulator/SKILL.md) drives an iOS or iPadOS app with AXe and stock `simctl` and
  `devicectl`, and runs its `xcodebuild test`.
- [`android-emulator`](skills/android-emulator/SKILL.md) drives an Android app with the stock SDK tools on a headless
  emulator, and runs its instrumented tests.
- The simulator broker, which the Claude sessions of one machine share: one queue for the simulators and emulators,
  and one set of verbs to wait for a slot, run a command under it, lease a device and sweep up the devices that runs
  leave behind. What a client sees is in [`broker/PROTOCOL.md`](broker/PROTOCOL.md). The lock family the broker
  shares with the older shell script is in [`broker/LOCK-PROTOCOL.md`](broker/LOCK-PROTOCOL.md).

Each skill creates its own devices, under the name the broker hands it, and the broker decides when one may start and
deletes it once nobody owns it. Each skill's `measurements.md` is what was measured on one Apple silicon Mac, at the
tool versions each block names: the invocations that worked and the limits found. On other versions they are where a
session starts from, and a session reports the difference.

## Get started

Run this at a Claude Code prompt, then set the broker up as "The broker on a machine" says.

```text
/plugin install simulators --marketplace Lotonoro/cc-plugins-suite
```

To try a local clone for one session, run `claude --plugin-dir mods/simulators` from the repository root.

## Prerequisites

The mod installs nothing, and its skills never install or upgrade anything. It needs:

- macOS on Apple silicon, with `/usr/bin/python3` and `iostat`, which the broker runs on, and `/usr/bin/timeout`;
- for iOS: Xcode, with `simctl` and `devicectl`, and AXe;
- for Android: the Android SDK command-line tools with `emulator`, `platform-tools` and an arm64-v8a Google APIs
  system image, and a JDK 17.

## The broker on a machine

The broker is the program `bin/simulators-broker` in the installed plugin's directory; the examples here call it
`broker`, as its usage text does. That directory is not on a terminal's `PATH`, so a terminal names the program by
its full path. Every session on the machine shares one broker state, in
`Library/Application Support/claude-simulators` in the user's home directory unless `CLAUDE_SIMULATORS_STATE_ROOT`
names another, so their runs wait in one queue and count against one set of slots.

Before the first lease, the machine's user writes the broker's configuration once, from a terminal. With no options
it takes the broker's defaults and a lock family of its own. `claude plugin list --json` gives the installed
plugin's directory:

```
BROKER="$(claude plugin list --json | /usr/bin/python3 -c 'import json, sys; print(next(p["installPath"] for p in json.load(sys.stdin) if p["id"].startswith("simulators@")))')/bin/simulators-broker"
"$BROKER" configure
```

From a local clone, the program is `mods/simulators/bin/simulators-broker` in it.

Until then the lease verbs run nothing and exit with code 78, and the skills report that and stop: a session never
writes the configuration itself. `broker help` lists the options, and `broker/PROTOCOL.md` says what each one is.

`broker status` shows who holds each slot, the queue with each waiting run's place, reason and estimate, the leases
and the machine's load. The skills report it when a run waits with no holder in sight.

## The checks

`./check` runs the broker's tests and the conformance suite against both protocol files, on fakes and scratch state
roots, and checks the numbers and names this README gives against the broker's own. It also runs the skills' text
checks in `tests/`. It starts no simulator and no emulator.

## A persistent device the user keeps

Some devices are the user's and not a run's: a simulator that is signed in to an account, say, which no session can
sign in again and no sweep may delete. The pattern is a persistent device that the user keeps, which one session at a
time borrows with `drive attach`.

1. The user makes the device once: a plain iPhone simulator, booted, and signed in by hand. Its name is the user's, and
   it must not begin with `claude-sim-`, which the broker keeps for the devices it makes itself and deletes. The
   examples here call it `my-device`.
2. A session leases it by its name or its identifier:

   ```
   broker drive attach my-device
   ```

   The verb waits until nobody holds the device, and when the device is shut down it also waits for a slot and boots
   it. It then prints the device's identifier and its name, the lease's name, which is the identifier again, and the
   deadline. When two simulators bear one name the verb refuses it and asks for the identifier of one of them, and
   a device whose name begins with the prefix it always refuses. A refusal leases nothing and exits with code 91.
3. A second session that attaches meanwhile waits for the first, and `broker status` says whose session holds the
   device. When the first session's lease ends, the second takes the device over. When the first keeps renewing, the
   second gives up and exits with code 92, one sweep after the deadline the first lease had when the second began to
   wait.
4. The session moves the deadline with `broker drive renew LEASE` and lets the lease go with
   `broker drive end LEASE`. A lease whose session has gone ends at its deadline.
5. When a lease ends, the device stays booted for 30 minutes, so that the next session's attach finds it ready and
   boots nothing. After that, the next sweep shuts it down, unless the device has been booted again in the meantime:
   the sweep tells by the time of the device's last boot, and leaves such a device booted ("The sweep" in
   `broker/PROTOCOL.md` says where that fails). A shutdown keeps the device's data: the broker never erases or deletes
   an attached device.

A device that no session attached is left as it is, in whatever state, by every sweep: only the end of an attach
shuts a device down. A second persistent device, `my-other-device` say, is leased on its own, since a lease is kept
under the device's identifier, and the lease of one never holds the other.
