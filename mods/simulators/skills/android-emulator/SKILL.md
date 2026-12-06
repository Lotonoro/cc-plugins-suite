---
name: android-emulator
description: Validate, check, manually test, drive or run the instrumented tests of an Android app on an emulator — build, install and launch it, tap, type, swipe, read the screen, take screenshots, change font scale, dark mode, orientation or display size, open a URL, and check audio behaviour through audio files. Use whenever an Android app's behaviour has to be seen working, not only compiled, and before any `am instrument` or connected-device test run.
---

# Android emulator

Stock SDK tools do everything: `avdmanager` makes the AVD, `emulator` runs it headless and `adb`
drives it. The simulators broker, which every session on the machine shares, decides when an
emulator may start. This file holds only the rules this skill adds. Every other fact has one home,
read in place:

- **Options and exit behaviour:** `adb help`, `emulator -help-all` and `emulator -help-<option>`,
  `avdmanager --help` and `avdmanager --help <action>`, the console's `help`, and the `--help` of each
  `adb shell` tool.
- **What was measured:** `measurements.md` beside this file: the invocations that worked
  (M3 to M15), the load, isolation and lock results (M1, M2, M7, M8, M11 to M13, M16), and `## Limits`,
  what fails or misleads, each with its evidence. Read its `## Limits` before driving. It was
  taken on one Mac, at the emulator, adb and image versions each run names.
- **The broker's verbs, exit codes and lines:** `${CLAUDE_PLUGIN_ROOT}/broker/PROTOCOL.md`.

## Presence check, first

```bash
rc=0
SDK=${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}
JDK=${JAVA_HOME:-/opt/homebrew/opt/openjdk@17}
echo "SDK=$SDK"
echo "JDK=$JDK"
ls -d "$SDK/platform-tools/adb" "$SDK/emulator/emulator" "$SDK/cmdline-tools/latest/bin/avdmanager" "$JDK/bin/java" "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" || rc=1
ls -d "$SDK"/system-images/android-*/google_apis/arm64-v8a || rc=1
grep -H Pkg.Revision "$SDK"/system-images/android-*/google_apis/arm64-v8a/source.properties || rc=1
emulator_version=$("$SDK/emulator/emulator" -version) || rc=1
printf '%s\n' "$emulator_version" | head -1
"$SDK/platform-tools/adb" version || rc=1
exit "$rc"
```

The SDK is `ANDROID_HOME` when it is set, otherwise the Homebrew location `measurements.md` was taken
at; the JDK 17 that `avdmanager` needs is `JAVA_HOME` when it is set, otherwise Homebrew's. Only
those two Homebrew locations were measured. The scripts below take the same two.

Every route in this file starts with this check. Run the block as
a Bash call of its own, with nothing added to it: its output is the check's result.
If any check fails, stop: report to the user each failed line exactly as it printed, with the
versions. Never install or upgrade anything: no `sdkmanager` install, no `brew`, no package manager,
no Maestro or mobile-mcp. Report the emulator and adb versions and the image you will use with its
revision. A version other than `measurements.md`'s (emulator 37.2.12.0, adb 1.0.41) is reported to
the user as unverified, and you go on, with the tools' own help as the authority for an option.

Choose the image from the app's `minSdk`, read in its build file, and the arm64-v8a Google APIs images
the check listed. By default, use the highest installed one. When the check is about the lowest
supported level, use the one at the app's `minSdk`, or the lowest installed above it. API 26 is the
floor the measured apps need, and the floor M6 booted. Only API 26 and API 36 were measured; report any
other you use to the user as unmeasured. When no installed image is at or above the app's `minSdk`, the
check has failed. The image is named by its package path, such as
`system-images;android-36;google_apis;arm64-v8a`.

## The broker

The broker's client is `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker"`; write it with that path in
every call. It hands the command it runs the name the emulator's AVD must bear and a scratch
directory of the run's own, and its sweep stops and deletes what a run or a drive leaves behind once
nobody owns it.

- **A call that waits for a slot** runs in a foreground Bash call with the tool's timeout at its
  maximum, 600000 ms, and takes `--wait-limit SECONDS` as the first word after its verb, `start` for
  a drive, as each call below writes it. The client starts a run only when a slot is free and the
  CPU has room, and a wait writes its lines on stderr before the command's output:
  `sim-lock: waiting for a simulator run slot: <reason>; running now:` with each holder under it, and
  `sim-lock: ticket <id>: place <N>, <estimate>`. Report the wait, its reasons, place and estimate to
  the user.
- **Exit 75 means the wait limit ran out:** the call ran nothing and holds no ticket, so nothing is
  leased. Tell the user you are still waiting, with the reasons.
  At the first such exit, record `date +%s`. When a waiting line lists no holder, run
  `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" status` and report its output to the user. At each
  later such exit, compare `date +%s` with the one recorded: once 3600 s have passed since the first
  (a limit this skill sets), run `status`, report its output to the user, and stop.
  Otherwise run the same call again at once, with no other step in between, so the place kept
  for 120 s is taken; the steps above must fit in those 120 s, and
  a rerun later than that gets a new arrival. The limit bounds the wait and not the command its grant
  starts, so a call's wait limit is 600 s, the tool's limit, less 15 s that a wait can overrun it by
  (one 10 s poll and a sample), less the command's worst case: each call below gives that worst case
  and its limit.
- **A call the tool cuts at 600000 ms,** because its command outran that worst case, leaves nothing
  leased, and whatever its command had made goes at the next sweep, so stop and delete nothing by hand.
  Use nothing the cut call printed: no device, UDID, scratch directory or lease. Report the cut to
  the user.
- **Exit 78 with `run configure first`** means the broker on this machine is not set up for leases.
  Never run `configure`: its settings are the user's. Report the line to the user and stop. Any other
  exit the client gives with a `sim-lock:` line, 78 and 79 included, is reported to the user as it
  printed, and you stop.
- **A lease** keeps the emulator `drive start` made until the `deadline:` it printed, an epoch second.
  Before a step that uses the emulator, compare `date +%s` with the deadline; within 600 s of it,
  run `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive renew <lease>`, which prints the new
  deadline. A renew that exits 89 found the lease reclaimed, and its emulator gone or going: stop
  your adb server, which no sweep stops, then report it to the user and start again from loop step
  2, once; if that drive is reclaimed too, stop its server, report it and stop. A `drive end` that
  exits 89 is reported and starts nothing; one that exits 90 is reported with its line, and the
  emulator goes at the next sweep.
- **Your adb server after a reclaimed lease** is stopped by `stop-adb.sh` while your state file is
  there. When the sweep has removed it, stop the server by the last `ADB_PID=`, `ADB_NAME=` and
  `ADB_START=` lines the startup or `restart-adb.sh` printed, reading its name and start time again
  in the same call:

  ```bash
  ps -p <ADB_PID> -o lstart=,comm= | grep -F '<ADB_START>' | grep '[ /]<ADB_NAME>$' && kill <ADB_PID>
  ```

  When it prints nothing, the PID is gone or no longer the server: send nothing, and report it.

## The scripts

The scripts beside this file, in `${CLAUDE_SKILL_DIR}/scripts/`, do every step that reaches a process
the session started. Run them as they are, never a copy or an edit. Each one's header says what it
does, takes and prints; when a script fails and its output does not show why, read it before you
run anything again.

- `startup.sh <image> <apk>`, the command `drive start` runs: starts a private adb server, creates
  the AVD under the name the broker hands it, in the run's scratch directory, boots it headless,
  confirms by the console that the emulator on the reported port runs that AVD, waits for the boot
  and installs the APK. It writes the session's state file, `state` in the scratch directory, and
  prints each record as a `NAME=value` line.
- `check.sh <state file>`, sourced first by every call that reaches your adb server or your emulator:
  it reads the state file, prints each process's line when it is alive with its recorded name and
  start time, and ends the call otherwise, before any command after it reaches a server or a device
  that is no longer yours.
- `stop-adb.sh <state file>`: stops your adb server, by its recorded PID, only while that PID is
  still the server.
- `restart-adb.sh <state file>`: § Recovery.
- `test-run.sh`: § Tests.

What the scripts cannot show: an adb server on a bound port exits at once (M12), hence the check
after `sleep 2`, at most three ports (a limit this skill sets). The emulator is recorded only once it
has reported its console, because by then it has replaced itself with `qemu-system-aarch64-headless`
under the same PID and start time (M15). The 50 s boot budget is M1's longest boot plus half.

`avdmanager create` prints a pair of `Error: Could not load devices from …/devices.xml` lines on
stderr for each installed image and creates the AVD all the same: its exit status, not those lines,
tells success from failure. The device reads `offline` to adb for about 12 s after the console
answers, and `getprop` then reads empty: the boot is still under way, not failed.

## The loop

1. **Build** the debug APK with the project's own build. Run Gradle with `--no-daemon`: a daemon your
   build leaves running outlives your session.
2. **Start** the emulator through the broker, in one call as § The broker says:

   ```bash
   "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive start --wait-limit 480 -- bash "${CLAUDE_SKILL_DIR}/scripts/startup.sh" '<image>' <path/to/app-debug.apk>
   ```

   The startup took 25 to 44 s (`measurements.md`, M1's slot holds): its worst case is 100 s (a limit
   this skill sets), which leaves the call a wait limit of 480 s. On success it ends with four lines:
   `device:`, `scratch:`, `lease:` and `deadline:`. Your state file is `state` in the printed scratch
   directory; every later call names it by that full path. Record the lease and the deadline. Exit 3
   with `MANAGED_DEVICE_RUNNING` started nothing: § A project's managed-device tests. Any other
   non-zero exit leaves no lease, and the sweep stops what it started: § Recovery.

   The broker holds a slot for the startup only, and you drive outside it: M2 measured an idle
   emulator at 0.07 cores on average, on a loaded Mac: the run's load average ranged from 4.3 to 296.
3. **Launch** with `am start -S -W -n <package>/<activity>`, passing `--es <key> <value>` extras when
   the app has a test mode.
4. **Look** with `exec-out uiautomator dump --compressed /dev/tty` (§ Driving rules), then **act** on
   an element's bounds from the latest dump, and look again. Take a screenshot when the check is
   visual: `exec-out screencap -p > "$D/<name>.png"`, then read the file.
5. Every one of these calls sources `check.sh` first and passes your port and serial:

   ```bash
   . "${CLAUDE_SKILL_DIR}/scripts/check.sh" <scratch>/state
   "$ADB" -P "$ADB_PORT" -s "$SERIAL" shell am start -S -W -n com.example.app/.MainActivity
   "$ADB" -P "$ADB_PORT" -s "$SERIAL" exec-out uiautomator dump --compressed /dev/tty
   ```

   One `adb` call per device command, each with its own words: a quoted shell string holds no `;`.
6. **Tear down**, in two calls: `bash "${CLAUDE_SKILL_DIR}/scripts/stop-adb.sh" <scratch>/state`, then
   `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive end <lease>`, which stops the emulator and
   removes the scratch directory, AVD and state file included. Nothing reads the state file after
   the end. The emulator's console kill is not part of the teardown, and neither is `avdmanager`:
   one whose `ANDROID_AVD_HOME` names a missing directory creates `~/.android/avd`.

Scratch scripts, fixtures, dumps and screenshots live in your scratch directory, never in a repository.

## Isolation and safety

What M11 recorded:

- A private adb server port lists every emulator on the Mac: yes
- A new emulator registers with the server ANDROID_ADB_SERVER_PORT names: yes
- What keeps one session's commands off another session's emulator: the confirmed serial

So:

- Every `adb` call passes your server's port with `-P`. A bare `adb` starts a server on 5037, and
  while anything listens there the managed-device script M16 ran refuses to start. `adb help` and
  `adb version` reach no server and need neither `-P` nor a check.
- Every other `adb` call follows `check.sh` in the same call. Assume nothing about a port with no
  server: an `adb` call there may start a server of its own, so every call carries `-P` and comes
  after the check.
- Every device command passes `-s` with your confirmed serial. A serial names only a port; it is yours
  because the console there named your AVD while your emulator's PID was alive with its record. When
  the emulator's check fails, the serial is no longer yours, since another session's emulator may hold
  that port now: send nothing through it and follow § Recovery.
- Before you signal a PID, read its name and start time again in the same call; if either differs
  from the record, the PID has been reused: send no signal and report it.
- Never run `adb kill-server`, never kill an emulator or `qemu-system-*` process, yours included,
  which `drive end` stops, never run `pkill` or `killall`, never delete an AVD, and never act on a
  serial you have not confirmed.
- Never start an emulator with `-port`: on a taken console port it boots, and nothing shows it has a
  console (M12). Never with `-allow-host-audio`.
- The emulator writes in `~/.android` whatever `ANDROID_AVD_HOME` says: `modem-nv-ram-<console port>`
  in every measured run, and `emu-last-feature-flags.protobuf` and `emu-update-last-check.ini` in a
  first run (`measurements.md`'s M10 and `## Limits`). They are shared files, not yours to delete.
- An emulator can end itself under host load, its hang detector killing it (M8-1). After that every
  `adb` call answers `device 'emulator-<port>' not found` at once; the process check, not the answer,
  shows it.

## Driving rules

- **Dumps.** The compressed dump is the default: on a view that never goes idle it returned the tree
  where the full dump returned none (M4). If a node you need is missing from it on a view that is idle,
  take the full dump, `exec-out uiautomator dump /dev/tty`. A dump that gets no tree still exits 0,
  printing `ERROR: could not get idle state.` after about 11 s: check the output for a `<hierarchy`,
  not the exit status. When neither form gives a tree, `shell dumpsys activity top` did on both kinds
  of never-idle view (M4); report the limit, and fall back to screenshots if that fails too. Through
  `/dev/tty` the line `UI hierchary dumped to: /dev/tty` follows the XML. Pipe a dump into nothing and
  keep its output whole on its call: the bounds you tap come from that output, and a filter drops the
  `<hierarchy` you check for.
- **Taps** go to the centre of an element's bounds in the latest dump:
  `shell input tap <x> <y>`, with `x` the mean of the bounds' left and right and `y` of their top and
  bottom. Dump bounds and taps share the display's pixel space (M3).
- **After a swipe or any gesture**, dump until two dumps in a row match, then act, at most 5 dumps (a
  limit this skill sets); if they never match, report it.
- **Text.** `shell input text` takes ASCII letters, digits and punctuation, and `%s` for a space; it
  refuses any non-ASCII character, exiting 255 (M3). Report such text as a limit.
- **Keys:** `shell input keyevent KEYCODE_BACK` and `KEYCODE_HOME`; **swipes:**
  `shell input swipe <x1> <y1> <x2> <y2> <ms>` (M3).

## Device settings

Use M9's invocations, each through `-s`, and set each back before the emulator is deleted:

- Font scale: `shell settings put system font_scale <scale>`; back with `font_scale 1.0`.
- Dark mode: `shell cmd uimode night yes`; back with `night no`. Confirm it with `shell am get-config`,
  which reports the night mode: an app that does not restyle looks the same (M9).
- Orientation: `shell settings put system accelerometer_rotation 0`, then, at least 1.5 s later, in
  another call, `shell settings put system user_rotation 1` (landscape; 0 is portrait). Read both back
  with `shell settings get system <name>`: puts 42 ms apart did not both hold (M9). Back with
  `user_rotation 0`, then `accelerometer_rotation 1`, spaced and read back the same way.
- Display size: `shell wm size <w>x<h>`; back with `shell wm size reset`.
- A URL: `shell am start -a android.intent.action.VIEW -d <url>`.

## Audio-file tests

Audio is validated through files. Without an input WAV, the emulator's microphone delivers near silence.

- **The app's side.** The app takes a test-only launch setting, as intent extras, naming an input WAV
  and an output file in its private storage. Under it the app reads the WAV in place of the microphone
  and writes its result to the file. An app with no such setting needs one added first.
- **A test run** does steps 2 and 3 below itself (§ Tests): it grants the microphone when the app
  requests it, and copies the WAV when `--input-wav` is given. The test reads the WAV's name from its
  `input_wav` argument and launches the app with it as the extra `input_wav`.
- **The order** for a drive, every step after `check.sh` in its call:
  1. Install the app (loop step 2).
  2. Grant the microphone before the launch, which M5 found ends no running app:
     `shell pm grant <package> android.permission.RECORD_AUDIO`. A check reads
     `microphone_permission` as well as the frequency, since a denied run reads the same frequency.
  3. Copy the WAV into the app's private storage: `push <wav> /data/local/tmp/<name>.wav`, then
     `shell run-as <package> mkdir -p files`, then
     `shell run-as <package> cp /data/local/tmp/<name>.wav files/<name>.wav`.
     Before the app's first launch its `files` directory does not exist: on a fresh install the copy
     failed without the `mkdir`.
  4. Launch with the extras: `shell am start -S -W -n <package>/<activity> --es <key> <value> …`.
  5. Drive if the behaviour needs it. If the app exits, launch it again with the extras.
  6. Read the output back, `shell run-as <package> cat files/<output>`, until it is there (for an app whose
     own contract names an end marker, until the marker is there, not merely the file), at most 10
     reads 1 s apart (a limit this skill sets), and check it against what the WAV should produce.

## Tests

- **A project's own documented route** for its instrumented tests is used as documented: § A
  project's managed-device tests.
- **Otherwise**, run them on an emulator of their own, in one metered run from the AVD's creation to
  the console's kill of the emulator, never by Gradle's connected or managed-device tasks. Build the
  app and test APKs (`assembleDebug assembleDebugAndroidTest`), then run `test-run.sh`, which starts
  the emulator as `startup.sh` does, installs the test APK, runs `am instrument -w` with the options
  you give after the component, asks the emulator to end by its console, stops its adb server on
  every exit, a failed step's included, and exits 0 only when the instrumentation's result is OK for at least one test
  and no `FAILURES!!!` line is printed.
  `test-run.sh` grants the app under test its microphone when the app requests it, after the install
  and before the instrumentation, as a drive does (§ Audio-file tests). A test run always grants
  `RECORD_AUDIO` when the app requests it, so a suite that tests the permission prompt or a denied flow
  cannot run through `test-run.sh` as it is. Run it as loop step 2 runs the
  startup, the reruns included, when the suite
  took 300 s or less in an earlier run's log or the project's own notes: the command's worst case is
  those 300 s and 100 s for the startup and the rest of the command (a limit this skill sets), which
  leaves a wait limit of 180 s:

  ```bash
  "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" run --wait-limit 180 -- bash "${CLAUDE_SKILL_DIR}/scripts/test-run.sh" --input-wav <path/to/tone.wav> '<image>' <path/to/app-debug.apk> <path/to/app-debug-androidTest.apk> <test-package>/<runner>
  ```

  That command takes an input WAV. With `--input-wav <wav>` before the image, `test-run.sh` pushes the
  WAV to the device and copies it into the app's private storage under its own name, and it passes that
  name to the instrumentation as the `input_wav` argument. A WAV whose name holds a character outside
  `A-Za-z0-9._-` (a semicolon or a comma, for one) stops the run with exit 64 before the emulator starts.
  A suite that takes no input leaves out
  `--input-wav <path/to/tone.wav>`.

  A suite that took longer, or that the tool cut after the suite started, runs by the same
  command less its `--wait-limit`, in the Bash tool's background mode, with `timeout` 7200000;
  follow the host's own message on when you will hear back. Poll nothing: not its output file, not
  its processes. Its end comes as a `<task-notification>` message naming its task; a completion in
  your own words is not the notice, and only after the notice do you read its output. There, exit 75
  means the broker's own wait of 3600 s ran out and nothing ran: report its reasons and stop; exit 124
  means the suite ran over the broker's run limit and was killed. Its line says to delete the
  simulator, but the emulator bears the name the broker handed, so it goes at the next sweep: stop
  and delete nothing by hand.

  Judge the run by its result lines, not by the exit status, which M14 recorded only for a passing run:
  `OK (<n> tests)`, or `FAILURES!!!` with `Tests run:`. Report the count. `-e class <class>`, given after the
  component, narrows the run (M14).

## A project's managed-device tests

A project may run its instrumented tests by a script of its own that starts a Gradle-managed
device's emulator and takes a lock of its own. Run it as its project's README says, under the lock
it names. The one M16 ran used adb's port 5037 and refused to start while another of its runs held
its lock, while a Gradle-managed device's emulator ran, or while anything listened on 5037. Whether
such a run passes beside a session's emulator, in either order, is not measured (M16), so:

- **Before your emulator starts**, `startup.sh` exits 3 with `MANAGED_DEVICE_RUNNING`, starting
  nothing, while an emulator of a Gradle-managed device runs: an emulator process whose `-id` ends in
  `_GradleManagedDevice`, as M16's did. Record `date +%s` at the first exit 3, then wait in one call,
  with the tool's timeout at 600000 ms, for at most 540 s, checking every 5 s:

  ```bash
  for I in $(seq 108)
  do
  ps -axo command= | grep -E '^[^ ]*/(emulator|qemu-system-[^ ]*) .*-id [^ ]*_GradleManagedDevice( |$)' > /dev/null || { echo "MANAGED_DEVICE_GONE"; exit 0; }
  sleep 5
  done
  echo "MANAGED_DEVICE_STILL_RUNNING"
  ```

  After `MANAGED_DEVICE_GONE`, run loop step 2 again. After `MANAGED_DEVICE_STILL_RUNNING`, compare
  `date +%s` with the one recorded: once 1200 s have passed since the first exit 3 (a limit this
  skill sets), report to the user that a managed-device run holds the emulators and stop; until then,
  run the wait again.
- **To run such a script**, tear your emulator down first. Keep its output on the call's own output,
  not redirected to a file: its lines naming the adb server it starts and its result line are the
  record of whose server it is and of the count. M16's runs took 176 s and 130 s from their start,
  which with a lock's wait does not fit in one call, so start it in the Bash tool's background mode,
  with `timeout` 7200000, and follow the host's own message on when you will hear back. Poll nothing:
  not its output file, not its processes. Its end comes as a `<task-notification>` message naming its
  task; a completion in your own words is not the notice, and only after the notice do you read its
  output. If it refuses naming a lock holder, an emulator or a listener you did not start, stop none
  of them: record `date +%s` at the first refusal, wait 120 s in one call with
  `for I in $(seq 24); do sleep 5; done`, and run it again; once 1800 s have passed since the first
  refusal, report what the refusal named to the user and stop (both limits this skill sets). Report
  the executed count its result line gives.

## Recovery

- **The emulator.** When the startup's identity confirmation fails, the startup exits non-zero for
  another reason, the emulator stops answering through its serial, `check.sh` ends a call at the
  emulator's line, or the boot does not complete by its deadline (`BOOT_TIMEOUT`): tear down (loop
  step 6) if the startup printed a lease, and start again from loop step 2, once. A startup that
  failed has stopped its own adb server and left no lease, and the sweep stops its emulator. If the
  second start fails too, tear down what it leased and report the error to the user.
- **The adb server.** When `check.sh` ends a call at the adb server's line, restart the server with
  `bash "${CLAUDE_SKILL_DIR}/scripts/restart-adb.sh" <scratch>/state`, outside the broker, since a
  server start is not the load the broker meters. It tries your recorded port first, which the
  emulator announced itself to, then the next free one, at most three; records the new server;
  confirms the console's `avd name` again; and waits at most 30 s for the server to list your serial
  (a limit this skill sets). If it fails, follow the emulator's recovery above.

## Limits

`measurements.md`'s `## Limits` gives what fails or misleads, with its evidence. Out of scope, and
reported as limits: physical devices; the real microphone and speaker path, and audio latency,
glitches and real-time performance; Google Play services flows that need a signed-in account (the
Google APIs image has no Play Store); text `input text` cannot type; and running a project's
Gradle-managed devices from this skill, which a project's own route does. Only the SDK and JDK
locations above were measured; any other is unmeasured.
