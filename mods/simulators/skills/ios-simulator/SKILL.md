---
name: ios-simulator
description: Validate, check, manually test, drive or run the tests of an iOS or iPadOS app on a simulator — build, install and launch it, tap, type, swipe, read the screen, take screenshots, change Dynamic Type, dark mode, contrast, orientation or window size, fold or unfold the iPhone Duo, and check audio behaviour through audio files. Use whenever an iOS app's behaviour has to be seen working, not only compiled, and before any `xcodebuild test`.
---

# iOS simulator

AXe drives the app and stock `simctl` and `devicectl` do the rest. The simulators broker, which every
session on the machine shares, decides when a simulator may start. This file holds only the rules
this skill adds. Every other fact has one home, read in place:

- **Driving an app:** AXe's bundled skill, `SKILL.md` in `libexec/AXe_AXe.bundle/Contents/Resources/skills/axe/`
  beside the resolved `axe`, whose path the presence check prints, and its `references/`:
  `agent-reference.md` (limits, reply fields, refusal codes), `batch-reference.md`,
  `device-reference.md` (the iPhone Duo's screens, hinge and rotation) and `settings-reference.md`.
  Where it and this file disagree, this file wins; the overrides are listed below.
- **AXe's commands, options and exit behaviour:** `axe --help` and `axe <command> --help`.
- **What was measured:** `measurements.md` beside this file, taken on one Mac at the versions each
  block names. Its `## M6` gives the stock commands that took effect and their invocations, and its
  `## Limits` gives what fails or misleads, each with its evidence. Read `measurements.md`'s
  `## Limits` before driving.
- **The broker's verbs, exit codes and lines:** `${CLAUDE_PLUGIN_ROOT}/broker/PROTOCOL.md`.

## Presence check, first

```bash
rc=0
ls -d "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" || rc=1
xcodebuild -version || rc=1
exit "$rc"
```

If either fails, stop: report each check's output to the user. Only a step that runs `axe` needs AXe,
so a session that will run one also runs these, before loop step 2 creates a simulator:

```bash
set -o pipefail
rc=0
AXE=$(realpath "$(command -v axe)") || rc=1
echo "AXE_SKILL=$(dirname "$AXE")/../libexec/AXe_AXe.bundle/Contents/Resources/skills/axe/SKILL.md"
ls "$(dirname "$AXE")/../libexec/AXe_AXe.bundle/Contents/Resources/skills/axe/SKILL.md" || rc=1
axe describe-ui --help | grep -- --agent || rc=1
axe --version || rc=1
exit "$rc"
```

If one fails, run no `axe` command: report each check's output, with `axe --version`'s, to the user.
A build, a test run and a trace go on without AXe. Only Homebrew's layout of AXe was measured. A
version other than `measurements.md`'s (Xcode 27.2 `27B52`, AXe 2.0.4) is reported to the user as
unverified, and you go on.

## Where this file overrides the bundled skill

- Its Step 1 installs or upgrades AXe with Homebrew. The presence check replaces it: never install or
  upgrade anything.
- Its Step 2 picks a booted simulator. Use only the UDID of the simulator you created, or of the one
  you attached (§ A persistent device the user keeps); never `booted`, `all`, a simulator's name, or
  `axe list-simulators` to choose a device.
- Its recovery for `cleanupUncertain` and a quarantine has you check the device and delete the file
  at `quarantine.recordPath`. Do neither: stop all input on that simulator, then end its lease with
  `drive end`, which shuts down and deletes a simulator you created and is not input, so it discards
  any held touch or key. Report the reply to the user, and that the simulator was deleted. On an
  attached simulator, stop input, end its lease and tell the user.
- Its screenshot example writes `shot.png` in the working directory. Write each screenshot under a
  temporary directory of your own (`mktemp -d`), with a name unique within it. Copy only the ones a
  pull request needs to where the project's rules put evidence, under the names and sizes they set.
- Its settings rule "restore what you change" applies only while later checks on the same simulator
  need the default. Deleting the simulator discards every setting, so restore nothing before the delete.
  An attached simulator is never deleted: restore every setting you changed on it before you end its
  lease.
- Its `device-reference.md` teaches selected input with `--input-mode selected`. It refused every
  input on `iOS-26-5` and `iOS-27-2`: never use it.
- Physical devices are out of scope.

## The broker

The broker's client is `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker"`; write it with that path in
every call. It hands the command it runs the name the simulator must bear, and its sweep deletes
what a run or a drive leaves behind once nobody owns it.

- **A call that waits for a slot** runs in a foreground Bash call with the tool's timeout at its
  maximum, 600000 ms, and takes `--wait-limit SECONDS` as the first word after its verb, `start` or
  `attach` for a drive, as each call below writes it. The client starts a run only when a slot is
  free and the CPU is idle enough, even when no run holds a slot, and a wait writes its lines on
  stderr before the command's output: `sim-lock: waiting for a simulator run slot: <reason>; running now:`
  with each holder under it, and `sim-lock: ticket <id>: place <N>, <estimate>`. Report the wait, its
  reasons, place and estimate to the user.
- **Exit 75, or 92 from `drive attach`, means the wait limit ran out:** the call ran nothing and
  holds no ticket, so nothing is leased. Tell the user you are still waiting, with the reasons.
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
  leased, and whatever its command had made goes at the next sweep, so stop and delete nothing by
  hand. Use nothing the cut call printed: no device, UDID, scratch directory or lease. Report the
  cut to the user.
- **Exit 78 with `run configure first`** means the broker on this machine is not set up for leases.
  Never run `configure`: its settings are the user's. Report the line to the user and stop. Any other
  exit the client gives with a `sim-lock:` line, 78 and 79 included, is reported to the user as it
  printed, and you stop.
- **A lease** keeps the simulator `drive start` or `drive attach` gave you until the `deadline:` it
  printed, an epoch second. Before a step that uses the simulator, compare `date +%s` with the
  deadline; within 600 s of it, run `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive renew <lease>`,
  which prints the new deadline. A renew that exits 89 found the lease reclaimed: report it to the
  user and start again from loop step 2, once; if that drive is reclaimed too, report it and stop. A
  `drive end` that exits 89 is reported and starts nothing; one that exits 90 is reported with its
  line, and the simulator goes at the next sweep.

## The loop

1. **Build** with `xcodebuild build`, `-destination 'generic/platform=iOS Simulator'` and a
   `-derivedDataPath` of your own. The `.app` is under that path's `Build/Products/Debug-iphonesimulator/`,
   or `Release-iphonesimulator/` with `-configuration Release`.
2. **Create, boot and install through the broker, in one call as § The broker says,** that echoes the
   UDID `simctl create` returned and sends the boot's progress to a log of its own:

   ```bash
   "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive start --wait-limit 480 -- bash -c '
   set -euo pipefail
   u=$(xcrun simctl create "$CLAUDE_SIMULATORS_DEVICE" com.apple.CoreSimulator.SimDeviceType.iPhone-17 com.apple.CoreSimulator.SimRuntime.iOS-27-2)
   echo "UDID $u"
   b=$CLAUDE_SIMULATORS_SCRATCH/bootstatus.log
   echo "BOOTLOG $b"
   xcrun simctl boot "$u"
   xcrun simctl bootstatus "$u" -b > "$b" 2>&1
   xcrun simctl install "$u" <path/to/App.app>'
   ```

   The simulator bears the name the broker hands the command. Take the UDID from the line that
   begins `UDID `, never from a fixed line; on success the call ends with four lines, `device:`,
   `scratch:`, `lease:` and `deadline:`. Record the UDID, the lease and the deadline.

   A plain iPhone 17 is the default device type. The default runtime is
   `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, the one measured, where `xcrun simctl list runtimes`
   lists it; otherwise use the newest installed iOS runtime whose `supportedDeviceTypes` in
   `xcrun simctl list runtimes -j` lists the device type, and report it to the user as unmeasured.
   Take other device types and runtimes from `xcrun simctl list devicetypes` and
   `xcrun simctl list runtimes`, by identifier. `list runtimes` tells two runtimes of one version
   apart by build and identifier, and `xcrun simctl list devices` heads both groups with the same
   version.

   Create, boot and install took 21 to 41 s for one simulator, and at most 79 s for two under heavy
   load (`measurements.md`, § How long the locked calls took): its worst case is 100 s (a limit this
   skill sets), which leaves the call a wait limit of 480 s. If the call exits non-zero after its
   `UDID` line, it made no lease, and the sweep deletes that simulator: run the call again, once. If
   the second call fails too, report its output and the boot's progress to the user and stop. The
   boot's progress is in the file its `BOOTLOG` line names.
3. **Launch** with `xcrun simctl launch <UDID> <bundle-id>`, which prints `<bundle-id>: <pid>`,
   passing launch arguments after the bundle id, or child environment as
   `SIMCTL_CHILD_<NAME>=<value>` before the command, when the app has a test mode
   (`xcrun simctl help launch`). § App state says how to start in a known state.
4. **Drive** as the bundled `SKILL.md` teaches. Every command that reads or acts on a device names
   your UDID: `--udid <UDID>` for `axe`, `--device <UDID>` for `devicectl`, the device argument for
   `simctl`.
5. **End:** `"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive end <lease>`, which shuts the
   simulator down and deletes it.

Scratch scripts, fixtures and probe apps you write live under `mktemp -d`, never in a repository.

## Driving rules

- **Waiting for a screen to be drawn.** After a launch or a navigation, poll
  `axe describe-ui --agent --view reading --udid <UDID>` until a row of the element the screen draws
  last is present, at most 20 reads, and report the screen if it never appears. When you do not
  know which element is drawn last, poll for the one you need next (not measured). A read that
  fails with `observationFailed`, or whose capture's `applicationPID` is not the app's pid, is no
  verdict: read again. Act or screenshot from the capture that held the element. Never take two
  equal screenshots as a drawn screen: they match while a spinner shows and between the stages of a
  staged draw.
- **Never rely on `screenHash` for settled or changed.** It reported no change before a staged draw
  finished, and another session reported it changing on a screen that was not moving; the cause is
  unmeasured. Compare the labels or values you expect in `describe-ui --agent` instead: after a
  command with no agent form, where the content may still be moving, read until they are there,
  within the same 20 reads (Q16 needed 5 to 13 for the element drawn last), and report the screen if they never appear.
- **Refs expire.** A capture's `expiresInSeconds` says how long its snapshot lasts. On
  `snapshotMissing` or `snapshotExpired`, run `describe-ui --agent` again and act on its fresh refs.
- **Scrolling.** `axe swipe --agent --snapshot-id <S> --ref <scroll area> --direction up --distance D`
  moves the content about 280×D−10 pt in a 400 pt area, the same each time, so `--distance 1` never
  pages a full screen. To reach a row, swipe and read the returned capture until the row appears, a
  bounded number of times. `--until-label`, `--until-id` and `--max-swipes` work only on the legacy
  coordinate swipe, which has momentum, so its distance cannot be predicted; with `--agent` they are
  refused as `invalidArguments`.
- **A window not at the screen's top-left corner**, such as an iPad window that floats or is not the
  left or top tile: agent taps by selector or ref are refused with `displayChanged` or
  `targetCovered`, which here mean nothing or something else is at the point AXe computed, not that
  the display changed, and legacy `tap --id` taps the wrong place and exits 0 (`--label` was not
  tried). Tap by coordinates, `axe tap --agent --snapshot-id <S> -x X -y Y`, at the window's origin
  on the screen (its top-left corner in a screenshot, in pixels divided by the scale) plus the
  element's window-relative frame centre (from
  `axe describe-ui --agent --snapshot-id <S> --read-ref <ref>`). First check the point with
  `axe describe-ui --point X,Y`, which takes screen points: it must return the element you mean. A
  tap on a window that is not in front only raises it, and with two app windows open
  `describe-ui --agent` reads one app: terminate the other.
- **A thumb-sized press.** Every touch AXe sends arrives with a major radius of 20 pt, which SwiftUI
  hit-tests as a cloud of points, the same as any radius from 13 pt up: a `Button` fired up to 11 pt
  outside its frame on one control and 15 pt on another, and between two SwiftUI targets the nearer
  one fired, while a UIKit `UIButton` fired only inside its bounds. To see which control a thumb
  fires, read both frames from `axe describe-ui`, tap a 1 pt grid across the gap at the control's
  vertical centre, about 0.8 s apart, record which target fires at each point, and report each as a
  20 pt contact. A light fingertip under about 13 pt, and the release and a drag off the control, are
  not covered; a smaller radius needs a test-only hook in the app that sets the UITouch's radius
  (`measurements.md`, Q37).
- **Web content, Safari's included,** is one opaque `WebView` row to AXe: a page element has no ref,
  and a selector or ref tap returns `targetMissing`. Read the page from a screenshot, find an
  element with `axe describe-ui --point X,Y`, which reaches the page and returns its role, label and
  frame, and tap it by coordinates. Safari's own controls have refs.
- A `slider` row whose value reads `nan` is not an app defect: AXe reads `nan` for every SwiftUI
  element with `.accessibilityAdjustableAction`, whatever its value. When the value matters, read it
  with XCUITest on a simulator of its own (§ XCUITest and AXe never share a simulator).
- Never `axe agent`, which sends the goal to an outside AI service.

## Screenshots, colour and drawn frames

- **A colour or contrast check reads a screenshot from `xcrun simctl io <UDID> screenshot --type=png <file>`,
  never `axe screenshot`.** `axe screenshot` shifted the sRGB colour #E8590C to #FB4B00, and both
  PNGs carry the same sRGB profile, so no profile check shows the shift. That rests on one colour
  off the gray axis, in light mode, on an iPhone 17. Use `axe screenshot` for layout only.
- **On the iPhone Duo, `simctl io screenshot` needs `--display=<n>` before the file**, and exits 22
  with a listing of the displays without it. The names do not say which is which: the larger is
  the inner screen, live while the hinge is open (`axe hinge set open`), and the smaller is the
  cover screen, live while it is closed; the other one screenshots all black with exit 0. Take
  the inner number from that listing (`measurements.md`, Q38).
- **Measure colour with `scripts/pixelprobe.swift` beside this file:**
  `swift "${CLAUDE_SKILL_DIR}/scripts/pixelprobe.swift" <command> …`. Rectangles are in
  points, with `--scale` the screenshot's pixels per point (3 on an iPhone 17); every command's
  `--scale` defaults to 1, which reads points as pixels, so always pass it. It reads only the
  pixels the PNG holds, has no alpha, and knows no text size: whether 4.5:1 or 3:1 applies is your
  call.
  - `contrast <hexA> <hexB>`: the WCAG ratio of two colours, with the AA and AAA verdicts.
  - `ink <png> --rect x,y,w,h --scale S`: for text, the region's most frequent colour as background,
    the most contrasting colour with at least 0.3 % of its pixels as ink, and their ratio.
    Anti-aliased thin text may never reach its true ink colour, so the ratio can understate it.
  - `dominant <png> --rect x,y,w,h --scale S`: a region's most frequent colours, for a solid area.
    `contrast <png> --rect … --rect2 …` compares two regions' dominant colours: never use it over
    text, where it compares the background with itself.
  - `regions <png> --color RRGGBB --tol T --min-area A --scale S`: each connected area of a colour
    as x, y, w, h in points; `--min-area` alone counts pixels (default 100). Same-coloured areas
    that touch come back as one, and gradients, images and anti-aliased edges need `--tol`.
- **An accessibility frame is not the drawn frame.** A button's frame takes in its padding, a text's
  frame leaves out its background, and an `accessibilityHidden` view has no agent row. Agent rows
  carry no frames; the legacy `axe describe-ui --udid <UDID>` does. To find a drawn area that no
  element describes, run `regions` on a simctl screenshot and tap its centre by coordinates.
- **The home indicator is in a simctl screenshot only right after a launch.** On an iPhone 17,
  iPhone 17e and iPad (A16) on `iOS-27-2`, it was in captures begun up to 1.54 s after
  `simctl launch` started, and in none begun 2.0 s or later, after a tap, a swipe or a
  `describe-ui` read included. Neither `prefersHomeIndicatorAutoHidden` nor
  `persistentSystemOverlays(.hidden)` kept it out of the early captures, and
  `simctl status_bar override` has no setting for it. Take a screenshot that must not show it 5 s
  or more after `simctl launch` returns. On the iPad (A16), a mark within 27 pt of the bottom-right
  corner, read as the window's resize grip, stayed in every later screenshot unless the app set
  `prefersHomeIndicatorAutoHidden`: leave the bottom 27 pt out of a comparison there. This was
  measured on a static white screen; a return from the background, a shown keyboard and a held
  touch were not tried. The iPhone 17e rests on one capture with the indicator, with no burst and
  no landscape run. The runs began at 1-minute load averages of 178 to 323, so the 2 s may differ
  on an idle Mac (`measurements.md`, Q33).
- **The status bar strip to leave out of a screenshot is the safe area's top inset**, not UIKit's
  `statusBarFrame`. On an iPhone 17 the inset is 62 pt and the status bar frame 54 pt tall; on an
  iPhone 17e (47 pt), iPhone SE (3rd generation) (20 pt) and iPad (A16) (32 pt) the two match, and
  an iPhone 17 in landscape has none. Read the inset from the legacy
  `axe describe-ui --udid <UDID>` as the frame's y of an element the app pins to the top of its
  safe area, the smallest y among elements that are not full-screen containers: the tree holds no
  status bar element. An element drawn under the status bar has y 0 too, so it does not give the
  inset. In pixels the inset is its points times the scale, 186 px on an iPhone 17. Measured on
  `iOS-27-2` with the app filling the screen and a probe app that pins such an element; for an app
  with none, take the inset above for the device. No other device was measured, nor a taller
  in-call or hotspot status bar, nor a tiled or floating iPad window, where `describe-ui`'s y is
  relative to the window and a screenshot crop to the screen (`measurements.md`, Q34).

## App state

- **Launch arguments put the app in a known state.** `-<key> <value>` after the bundle id sets that
  app's own UserDefaults key, an `@AppStorage` key included, for that launch. `axe settings set`
  changes system settings, such as text size and appearance. Neither replaces the other.
- **Seeding app data:**
  1. Launch the app once, then `xcrun simctl terminate <UDID> <bundle-id>`.
  2. Find its data container with `xcrun simctl get_app_container <UDID> <bundle-id> data`, after
     the last install: each `simctl install` of another build moved it to a new path (every install
     measured changed the binary or the version).
  3. Copy the fixture files, documents included, into it, such as its `Documents/`.
  4. Launch again, with launch arguments naming the files by their paths inside the container when
     the app reads them by name.
- **Installing another build over the app**, with `simctl install` and the same bundle id, keeps
  its defaults, its files (`Documents/`, `Library/Caches/` and `tmp/`), its keychain items and its
  app group, whatever the version, a downgrade included, and ends the app if it is running. To start
  without its defaults and files, run `xcrun simctl uninstall <UDID> <bundle-id>` before the install.
  The uninstall leaves the keychain items the app wrote, and its app group while another installed
  app shares the group. Measured on one iPhone 17 on `iOS-27-2`, with an ad-hoc signed app with no
  team id and a keychain item with no access group (`measurements.md`, Q32).

## XCUITest and AXe never share a simulator

AXe's `describe-ui` can restart `testmanagerd`, which ends any XCUITest run on the same device (AXe
issue #76).

## Test runs

- Every `xcodebuild test` runs as one metered run of the broker on a simulator its command creates
  and deletes, with `-collect-test-diagnostics never`. When the build and the suite together
  took 300 s or less, in an earlier run's log or the project's own notes, the command's worst case
  is those 300 s and 100 s for the simulator's start and removal (a limit this skill sets), which
  leaves a wait limit of 180 s: run it in one call as § The broker says, the reruns included:

  ```bash
  "${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" run --wait-limit 180 -- bash -c '
  set -euo pipefail
  u=$(xcrun simctl create "$CLAUDE_SIMULATORS_DEVICE" <device-type> <runtime>)
  echo "UDID $u"
  trap '\''xcrun simctl shutdown "$u"; xcrun simctl delete "$u"; rm -f "${log:-}"; exit 143'\'' TERM HUP INT
  log=$(mktemp)
  set +e
  xcrun simctl boot "$u" && xcrun simctl bootstatus "$u" -b &&
    xcrun simctl privacy "$u" grant microphone <bundle-id> &&
    xcodebuild test <project and scheme> -destination "id=$u" -collect-test-diagnostics never 2>&1 | tee "$log"
  rc=${PIPESTATUS[0]}
  if [ "$rc" -eq 0 ] && ! { grep -q "\*\* TEST SUCCEEDED \*\*" "$log" && { grep -Eq "Executed [1-9][0-9]* tests?, " "$log" || grep -Eq "✔ Test run with [1-9][0-9]* tests?" "$log"; }; }; then rc=1; fi
  set -e
  xcrun simctl shutdown "$u"
  xcrun simctl delete "$u"
  rm -f "$log"
  exit "$rc"'
  ```

  A test run passes only when `xcodebuild` exits 0, prints `** TEST SUCCEEDED **`, and counts at least one test, by an `Executed N tests,` line with N at least 1 (XCTest) or a `✔ Test run with N tests` line with N at least 1 (Swift Testing), so a run that counts zero tests fails even at exit 0.

  A simulator the command leaves, after a cut or a failure, goes at the next sweep: delete none by
  hand.
- A test run that takes an input WAV names its paths for the UI test:
  `TEST_RUNNER_<name>=<value>` before `xcodebuild test` reaches the UI test as `<name>`, and the test
  sets it in the app's `launchEnvironment`. The paths are absolute paths on the Mac, which the app
  reads and writes in place (Q40).
- The block's grant comes before the install that `xcodebuild test` makes:
  a grant made before the install holds at the app's first launch.
  On a fresh simulator the app reads `undetermined` without the grant, not `denied` (Q40).

- A run whose build and suite together took longer than 300 s, or that the tool cut after the
  suite started, does not fit in one call: one app's UI tests took 358 to 395 s of testing alone
  (`measurements.md`, § How long the locked calls took). Run it with the same command
  less its `--wait-limit`, in the Bash tool's background mode, with `timeout` 7200000, and follow the
  host's own message on when you will hear back. Poll nothing: not its output file, not its
  processes, not its simulator. Its end comes as a `<task-notification>` message naming its task; a
  completion in your own words is not the notice, and only after the notice do you read its output.
  There, exit 75 means the broker's own wait of 3600 s ran out and nothing ran: report its reasons and
  stop; exit 124 means the run went over the broker's run limit and was killed. Its line says to
  delete the simulator, but the command made it under the name the broker handed, so it goes at the
  next sweep: delete nothing by hand.

- A drive holds a slot for create, boot and install only.
- Never shut down or delete a simulator you did not create, never run `xcrun simctl shutdown all`,
  and never kill `axe hid-broker`, which exits by itself 30 to 60 s after the last command.

## Instruments traces

Trace a Release build: step 1 with `-configuration Release`. A record's default output is a uniquely
named file in the working directory, so name a path in a `mktemp -d` directory of your own. A record
ends by itself 5 to 18 s after its time limit, and one hung for over 4 minutes, so this call
interrupts a record still running at 70 s, its 10 s limit plus 60 s (a bound this skill sets; use the
limit plus 60 for another limit). An interrupt ends a working record and keeps its trace:

```bash
D=$(mktemp -d)
xcrun xctrace record --template Logging --device <UDID> --attach <pid> --time-limit 10s --output "$D/run.trace" --no-prompt > "$D/record.log" 2>&1 &
rec=$!
n=0; while kill -0 "$rec" 2>/dev/null && [ "$n" -lt 70 ]; do sleep 1; n=$((n + 1)); done
kill -0 "$rec" 2>/dev/null && { kill -INT "$rec"; sleep 5; kill "$rec" 2>/dev/null; }
wait "$rec"; echo "RECORD EXIT $?"
cat "$D/record.log"
echo "TRACE $D/run.trace"
```

- **Exit 21 with `Cannot find process for provided pid`** while the app is still running was the
  first record on each of three fresh simulators: run the same call again, once, and report its log
  to the user if it fails too (`measurements.md`, Q35).
- **`os_signpost` and `Thermal State` are instruments, not templates:** record them with
  `--instrument os_signpost` or `--instrument 'Thermal State'` in place of `--template`. A
  `--template` of either name exits 33 with `Cannot find template matching name`.
- **Activity Monitor and Power Profiler do not record on a simulator.** With `--device` naming it,
  Activity Monitor records the Mac, its trace's platform being `macOS`, and exits 2 with `Activity
  monitoring service not available on this device.` Power Profiler exits 2 with `The Power Profiler
  instrument is not supported on the Simulator.`, and `export --toc` of its trace exits 10 with
  `Trace is malformed`. Take no number from either: report each as not recorded.
- **A record takes no slot and never goes through `run`.** It is part of the drive (§ Test runs).
  `run` files its command's length as a test run, and the estimate of every session waiting behind a
  test run is made from the median of those lengths, which a record of seconds would shorten. A slot
  held through a record would not steady it either: two more runs can start beside it, and the CPU
  is checked only when a run starts.

**An Allocations table needs `--launch`, not `--attach`** (`measurements.md`, Q39). Use the block above with `--template Allocations` in place of `--template Logging`, and `--launch -- <path to the .app>` in place of `--attach <pid>`, put last after `--no-prompt`, as measured. An attach record saved no Allocations rows (the template with no environment variable, and the instrument with `MallocStackLogging=1`). A launch record with no environment variable saved the living allocations with their backtraces. Read the rows with:

```bash
xcrun xctrace export --input "$D/run.trace" --xpath '/trace-toc/run[@number="1"]/tracks/track[@name="Allocations"]/details/detail[@name="Allocations List"]'
```

The list holds only allocations still alive when the record stopped: Q39's Statistics counted 5839 allocations and the list had 586 rows, every one `live="true"`. So it cannot show that a thread made no short-lived allocation; that needs a counter inside the app. Measured on Xcode 27.2 only. If the export has no `<row>`, report the record's log to the user: a host Mac's Allocations record hung, and `malloc_history` and `leaks` refuse a simulator's pid, so no other route is measured.

## A persistent device the user keeps

Some simulators are the user's to keep, such as one the user signed in to a web service. A session
uses one only when the user names it, and never creates, erases or deletes it. Lease it by the name
or UDID the user gave, in one call as § The broker says:

```bash
"${CLAUDE_PLUGIN_ROOT}/bin/simulators-broker" drive attach --wait-limit 460 <name or UDID the user gave>
```

- It waits until no session holds the simulator, and, when the simulator is shut down, for a slot
  to boot it, which the broker limits to 120 s: that worst case leaves the call a wait limit of
  460 s. It ends with four lines, `device:` (the UDID you drive it by), `name:`, `lease:` and
  `deadline:`. Renew and end the lease as a drive's. `drive end` lets it go and leaves it booted; the
  broker shuts it down later, and never deletes it.
- Exit 91 means the broker refused it and leased nothing, such as for a name two simulators bear:
  report the line to the user, and attach by the UDID the user then gives. Exit 92 ends the wait as
  § The broker says, and its reasons name the session that keeps the simulator and its deadline.
- A web page is web content: drive it by coordinates and screenshots (§ Driving rules;
  `measurements.md`, Q7).
- Never type into a sign-in page or enter credentials. If the sign-in has lapsed, stop and tell the
  user.
- A session on a service the simulator is signed in to, such as claude.ai, is a real session on the
  user's account: announce it to the user before creating one.

## The iPhone Duo

Create it, device type `com.apple.CoreSimulator.SimDeviceType.iPhone-Duo`, only on
`com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4`, never on `iOS-27-1`, where it takes no
input. Rotate it with `axe rotate`: M6 recorded `devicectl device orientation set` as having no
effect on the Duo.

## Device settings and orientation

Use the commands M6 recorded as taking effect, with the invocations it recorded, naming your UDID:

- Text size, appearance and contrast: `axe settings set`. A running app takes a new text size
  without a relaunch. Accessibility sizes AX1 to AX5 are `--text-size accessibility-medium`,
  `accessibility-large`, `accessibility-extra-large`, `accessibility-extra-extra-large` and
  `accessibility-extra-extra-extra-large`.
- Orientation on a plain iPhone: `xcrun devicectl device orientation set`.
- Window size, on the iPhone Duo only: `xcrun devicectl device appResize start` and `set`, after
  `axe rotate left`, since `start` refuses the Duo's default landscape. `start` runs until it is
  interrupted: run it with `&` in a call that prints `$!`, and end it with SIGINT by that printed
  PID once you are done.
- Opening a URL: `xcrun simctl openurl`.

**A narrow iPad window is 375 pt wide at the least** on iPadOS 26 and later. SpringBoard's minimum
width is 375 pt in Windowed Apps and Stage Manager, where windows float, tile and slide over, and 320
pt only in Full Screen Apps, which has no split or Slide Over (`measurements.md`, Q36): report 320 pt
as not covered. Width is compact at 375 pt (measured) and, being narrower, at 320 pt, so a size-class
branch runs the same at both. Layout that depends on width is not covered: fixed-width rows,
`ViewThatFits`, `GeometryReader` and `containerRelativeFrame` breakpoints, truncation, adaptive grid
columns. A real 320 pt window needs an iPadOS 18 runtime, and none is installed. `appResize` fails on
an iPad. A window's controls are the three dots at its top-left. Shrink a floating window with its
bottom-right corner grabber (`axe drag`) to its 375×486 floor, or long-press the green dot
(`axe tap -x X -y Y --hold 1.2`) for Enter Slide Over or Fill & Arrange, whose thirds are 375 pt
wide. Read the window's size from the Application element's frame in `axe describe-ui --udid <UDID>`.
Tap in such a window as the rule for a window not at the screen's top-left says. Never turn on
Display Zoom: under it AXe's taps, touches and agent reads fail.

## Audio-file tests

Audio behaviour is validated through files. A simulator's audio uses the Mac's default input and
output, so never install a loopback device or change the Mac's audio devices.

- **The app's side.** The app accepts a test-only launch setting, an argument or environment
  variable, that names an input WAV and an output file. Under it, the app takes its input from the
  WAV instead of the microphone and writes its result, such as detected pitch or click times, to the
  output file. An app without such a setting needs one added before an audio behaviour can be
  checked.
- **The order:**
  1. Install the app (loop step 2).
  2. Grant the microphone with `xcrun simctl privacy <UDID> grant microphone <bundle-id>` before any
     launch: a permission change can end a running app.
  3. Seed the input WAV as § App state says, and launch with the setting naming paths inside the
     data container.
  4. Drive the app with AXe if the behaviour needs it. If the app exits, through a crash or a
     permission change, launch it again with the setting.
  5. Copy the output file out of the data container and check its contents against what the input
     should produce.

## Recovery

When `axe doctor --udid <UDID>` reports the simulator not ready, end its lease and start again from
loop step 2, once; if that fails too, end the second lease, then report the error to the user. An
attached simulator is never deleted: when it is not ready, stop input, end its lease and tell the
user.

## XcodeBuildMCP

Optional, for builds only. Nothing here depends on it, and never use its tools that create or boot a
simulator or run tests: they run outside the broker.

## Limits

- **A fixed contact patch and no pressure:** every touch has a major radius of 20 pt and no force,
  and at most two contacts.
- **A cancelled press:** a second `axe touch -x X -y Y --down` moves the same touch, so `--down`,
  `--down` elsewhere and `--up` there is a press released outside the control. A button or list row
  does not fire, a `UISwitch` toggles on every release, and UIKit's `touchCancel` never arrives.
  While a touch is held the tree cannot be read: `describe-ui --agent` fails and `axe button` is
  refused, while `describe-ui --point` and `axe screenshot` work. Always send `--up`.
- **A pressed state while a touch is held shows only in a screenshot diff.** Take two resting
  screenshots, which must match, then one between `--down` and `--up`, all three with
  `axe screenshot`, which works while a touch is held: a simctl screenshot's colours differ from
  it. Compare a crop with a
  margin around the control, counting pixels that differ by 16 levels or more: a press changed by as
  little as 18 levels, and a glass control drew past its frame. The diff shows that pixels changed,
  not the app's pressed state.
- Anything that needs a real device or signing, such as the real microphone and speaker path, and
  audio latency, glitches and real-time performance, is out of scope.
