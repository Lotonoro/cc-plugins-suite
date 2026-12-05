# Android emulator measurements on this Mac

> Measured on one Apple silicon Mac, at the versions each block names (the emulator, adb and
> system-image versions). "This Mac" below is that Mac. A session on other versions reports the
> difference.
>
> The harnesses that wrote these measurements are the author's and do not ship, and neither do the
> raw logs, which are cited by run name. `<home>` stands for the author's home directory.

What was measured, on this Mac, about driving an Android emulator with the stock SDK commands
(`avdmanager`, `emulator`, `adb`): which commands work, with their invocations and numbers, what a
session's lock and isolation rules rest on, and the limits a session must work within. Each result
names its run, date, emulator, adb and system-image versions, and the load sampled during it, because
any of them can change the answer.

## Stock commands

The blocks below are written by `scripts/android-emulator/measure/stock_commands.py render` from the
runs they name; `## Limits` is written by hand.

<!-- M3:begin -->
### M3, the driving commands on the scratch app

Run `M3-2` on 2026-11-25 01:36:23 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 5.2 to 7.7, CPU idle 64% to 85%, emulator tree 3.94 cores at most, 5989 MB resident at most, 3 samples.

**uiautomator dump, scratch app first screen**

| Form | Works | Outcome | Bytes | Seconds | Invocation |
|---|---|---|---|---|---|
| `dump full file first` | yes | returns | 3919 | 2.785 | `adb shell uiautomator dump /sdcard/dump-full-file-first.xml` |
| `dump compressed file first` | yes | returns | 2015 | 2.210 | `adb shell uiautomator dump --compressed /sdcard/dump-compressed-file-first.xml` |
| `dump full stream first` | yes | returns | 3919 | 2.094 | `adb exec-out uiautomator dump /dev/tty` |
| `dump compressed stream first` | yes | returns | 2015 | 2.117 | `adb exec-out uiautomator dump --compressed /dev/tty` |

**uiautomator dump, Settings root**

| Form | Outcome | Bytes | Seconds |
|---|---|---|---|
| `dump full file settings` | returns | 27776 | 2.190 |
| `dump compressed file settings` | returns | 13485 | 2.012 |
| `dump full stream settings` | returns | 27776 | 1.943 |
| `dump compressed stream settings` | returns | 13485 | 1.930 |

**Commands and the tap oracle**

| Command | Works | Invocation | Seconds | Evidence |
|---|---|---|---|---|
| `input tap` at the button's centre | yes | `adb shell input tap 115 409` | 0.049 | label `Taps: 0` then `Taps: 1` |
| `input swipe` | yes | `adb shell input swipe 540 1800 540 600 300` | 0.344 | Settings' first title `Google` then `Wallpaper & style` |
| `input keyevent` Back | yes | `adb shell input keyevent KEYCODE_BACK` | 0.032 | from the second screen to the first screen's label |
| `input keyevent` Home | yes | `adb shell input keyevent KEYCODE_HOME` | 0.032 | front package `com.google.android.apps.nexuslauncher` |
| `screencap -p` through `exec-out` | yes | `adb exec-out screencap -p` | 0.202 | 39591 bytes, [1080, 2400] px |
| `input text`, ascii | yes | `adb shell input text Ab1` | 0.287 | exit 0; field read back `Ab1`; refused `none` |
| `input text`, space as %s | yes | `adb shell input text x%sy` | 0.044 | exit 0; field read back `Ab1x y`; refused `none` |
| `input text`, non-ASCII | no | `adb shell input text 'é'` | 0.027 | exit 255; field read back `Ab1x y`; refused `é` |
| `input text`, a quoted space | yes | `adb shell input text 'p q'` | not measured | field read back `Ab1x yp q` |

Punctuation typed one character at a time into Settings' search field: refused none.
Dump bounds and `input tap` share the display's pixel space: yes; the dump's root bounds are `[0, 0, 1080, 2400]`, `wm size` says `Physical size: 1080x2400` and `wm density` says `Physical density: 420`.
<!-- M3:end -->

<!-- M4:begin -->
### M4, a UI that never goes idle

Run `M4-3` on 2026-11-25 01:53:22 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 3.3 to 8.4, CPU idle 23% to 72%, emulator tree 5.54 cores at most, 6172 MB resident at most, 3 samples.

**The animator view**

| Candidate | Outcome | Seconds | Meets the oracle | Tap changed the label | `input tap` still works | `screencap` still works | `uiautomator` left running | Output when it returned no tree |
|---|---|---|---|---|---|---|---|---|
| dump full | fails | 11.40 | no | not measured | yes | yes | `[]` | `ERROR: could not get idle state.` |
| dump compressed | returns | 2.59 | yes | yes | yes | yes | `[]` | not applicable |
| dump with the animation scales at 0 | returns | 2.01 | yes | yes | yes | yes | `[]` | not applicable |
| dumpsys activity top | returns | 0.05 | yes | yes | yes | yes | `[]` | not applicable |

First candidate that works: `dump compressed`.

**The frame view**

| Candidate | Outcome | Seconds | Meets the oracle | Tap changed the label | `input tap` still works | `screencap` still works | `uiautomator` left running | Output when it returned no tree |
|---|---|---|---|---|---|---|---|---|
| dump full | returns | 1.97 | yes | yes | yes | yes | `[]` | not applicable |
| dump compressed | returns | 2.07 | yes | yes | yes | yes | `[]` | not applicable |
| dump with the animation scales at 0 | returns | 2.03 | yes | yes | yes | yes | `[]` | not applicable |
| dumpsys activity top | returns | 0.06 | yes | yes | yes | yes | `[]` | not applicable |

First candidate that works: `dump full`.

A process listing after the last candidate shows `uiautomator` processes `[]`.
<!-- M4:end -->

<!-- M5:begin -->
### M5, the audio-file commands and the grant

Run `M5-1` on 2026-11-25 01:40:18 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 7.5 to 9.1, CPU idle 49% to 58%, emulator tree 4.11 cores at most, 5837 MB resident at most, 2 samples.

| Route | Pass | Permission dialog shown | Output | Copy into private storage | Launch |
|---|---|---|---|---|---|
| Control, no grant | PASS | yes | `frequency_hz=440.00 microphone_permission=denied` | `adb shell run-as com.pangoscale.scratchapp cp /data/local/tmp/tone.wav files/tone.wav` | `adb shell am start -S -W -n com.pangoscale.scratchapp/.MainActivity --es input_wav tone.wav --es output_file out.txt` |
| `pm grant` of the microphone | PASS | no | `frequency_hz=440.00 microphone_permission=granted` | `adb shell run-as com.pangoscale.scratchapp cp /data/local/tmp/tone.wav files/tone.wav` | `adb shell am start -S -W -n com.pangoscale.scratchapp/.MainActivity --es input_wav tone.wav --es output_file out.txt` |
| Fresh install with `install -g` | PASS | no | `frequency_hz=440.00 microphone_permission=granted` | `adb shell run-as com.pangoscale.scratchapp cp /data/local/tmp/tone.wav files/tone.wav` | `adb shell am start -S -W -n com.pangoscale.scratchapp/.MainActivity --es input_wav tone.wav --es output_file out.txt` |

A grant to a running app ends its process: no (pid `2144` before, `2144` after `adb shell pm grant com.pangoscale.scratchapp android.permission.RECORD_AUDIO`).
<!-- M5:end -->

<!-- M6:begin -->
### M6, the floor

Image `system-images;android-26;google_apis;arm64-v8a`: download size 733331565 bytes, 3326496 KB on disk once installed; installed with `sdkmanager --sdk_root=/opt/homebrew/share/android-commandlinetools --install 'system-images;android-26;google_apis;arm64-v8a'`.

Run `M6-2` on 2026-11-25 01:48:52 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-26;google_apis;arm64-v8a` revision `1`; load average (1 min) 5.2 to 6.4, CPU idle 69% to 73%, emulator tree 2.35 cores at most, 3804 MB resident at most, 2 samples.

API level on the device: `26`. M15's startup: PASS. Identity confirmation by the console: yes.

| System property | Output | Names the AVD | Invocation |
|---|---|---|---|
| `ro.boot.qemu.avd_name` | empty | no | `adb shell getprop ro.boot.qemu.avd_name` |
| `ro.kernel.qemu.avd_name` | `aem_m6_20261125014852_23867` | yes | `adb shell getprop ro.kernel.qemu.avd_name` |

| Dump form | Tap oracle | Label | Note |
|---|---|---|---|
| stream | PASS | `Taps: 0 then Taps: 1` |  |
| file | PASS | `Taps: 0 then Taps: 1` |  |

Floor on this image: PASS.
<!-- M6:end -->

<!-- M9:begin -->
### M9, device settings

Run `M9-3` on 2026-11-25 02:52:17 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 2.2 to 8.8, CPU idle 13% to 85%, emulator tree 4.32 cores at most, 6416 MB resident at most, 3 samples.

| Setting | Oracle shows the change | Set back | Invocation | Evidence |
|---|---|---|---|---|
| font scale | yes | yes | `adb shell settings put system font_scale 1.5` | label width 172 px before, 219 px after |
| dark mode | yes | yes | `adb shell cmd uimode night yes` | `am get-config` reports night mode: yes; the first screen's mean colour value 223.4 before and 224.1 after |
| orientation | yes | yes | `adb shell settings put system accelerometer_rotation 0; adb shell settings put system user_rotation 1` | second screen reads `['expanded', 'landscape']` |
| display size | yes | yes | `adb shell wm size 1600x2400` | second screen reads `['compact', 'portrait']` before, `['medium', 'portrait']` after |
| open url | yes | not applicable | `adb shell am start -a android.intent.action.VIEW -d https://example.com` | resolved to `com.android.chrome`, in front: `com.android.chrome` |

M3's tap oracle after all of it: PASS. Pass: PASS.
<!-- M9:end -->

<!-- M10:begin -->
### M10, teardown

| Run | Pass | Emulator gone (s) | AVD dir gone | `avdmanager` lists none | `~/.android/avd` unchanged | adb port free | console port free | recorded processes gone | no qemu names an AVD | Other sessions' qemu seen | Files under `~/.android` changed | Seconds per step |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| M3-1 | PASS | 1.33 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.333, 'avd-dir': 0.494, 'adb-server': 0.029, 'checks': 0.168}` |
| M3-2 | PASS | 1.08 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.084, 'avd-dir': 0.185, 'adb-server': 0.012, 'checks': 0.062}` |
| M4-1 | PASS | 1.06 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.058, 'avd-dir': 0.186, 'adb-server': 0.011, 'checks': 0.064}` |
| M4-2 | PASS | 1.37 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.37, 'avd-dir': 0.214, 'adb-server': 0.011, 'checks': 0.063}` |
| M4-3 | PASS | 1.07 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.065, 'avd-dir': 0.191, 'adb-server': 0.011, 'checks': 0.061}` |
| M5-1 | PASS | 1.61 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.606, 'avd-dir': 0.188, 'adb-server': 0.011, 'checks': 0.07}` |
| M6-1 | PASS | 1.06 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.065, 'avd-dir': 0.197, 'adb-server': 0.011, 'checks': 0.061}` |
| M6-2 | PASS | 1.33 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.333, 'avd-dir': 0.182, 'adb-server': 0.01, 'checks': 0.064}` |
| M9-1 | PASS | 1.36 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.355, 'avd-dir': 0.218, 'adb-server': 0.011, 'checks': 0.063}` |
| M9-2 | PASS | 0.81 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 0.807, 'avd-dir': 0.185, 'adb-server': 0.013, 'checks': 0.064}` |
| M9-3 | PASS | 1.65 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.646, 'avd-dir': 0.202, 'adb-server': 0.011, 'checks': 0.056}` |
| M14-1 | PASS | 1.32 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.322, 'avd-dir': 0.189, 'adb-server': 0.011, 'checks': 0.059}` |
<!-- M10:end -->

<!-- M14:begin -->
### M14, an instrumented run on the session's own emulator

Run `M14-1` on 2026-11-25 01:42:34 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 10.6 to 10.9, CPU idle 30% to 55%, emulator tree 3.59 cores at most, 5647 MB resident at most, 2 samples.

Pass: PASS. Invocation: `adb shell am instrument -w -e class com.pangoscale.scratchapp.MainActivityTapTest com.pangoscale.scratchapp.test/androidx.test.runner.AndroidJUnitRunner`. Duration 5.89 s; emulator CPU during it 6.98 cores. Tests run 1, passed yes; locked command exit 0; Gradle in the command log: no; other `qemu-system-*` under the lock: `[]`; the 5037 check: PASS.

```
com.pangoscale.scratchapp.MainActivityTapTest:.

Time: 3.846

OK (1 test)
```
<!-- M14:end -->

<!-- M15:begin -->
### M15, the startup and the identity confirmation

| Run | Pass | Listener on the adb port is the launched PID | Reported console port | Console names the AVD | Boot after confirmation (s) | `qemu-system-*` is the launcher process |
|---|---|---|---|---|---|---|
| M3-1 | PASS | yes | `5554` | yes | 24.5 | yes |
| M3-2 | PASS | yes | `5554` | yes | 22.4 | yes |
| M4-1 | PASS | yes | `5554` | yes | 20.3 | yes |
| M4-2 | PASS | yes | `5554` | yes | 22.4 | yes |
| M4-3 | PASS | yes | `5554` | yes | 20.3 | yes |
| M5-1 | PASS | yes | `5554` | yes | 20.3 | yes |
| M9-1 | PASS | yes | `5554` | yes | 22.4 | yes |
| M9-2 | PASS | yes | `5554` | yes | 20.3 | yes |
| M9-3 | PASS | yes | `5554` | yes | 22.5 | yes |
| M14-1 | PASS | yes | `5554` | yes | 20.4 | yes |

From `M14-1`:

- adb server: `/opt/homebrew/share/android-commandlinetools/platform-tools/adb -P 35702 server nodaemon`
- emulator: `/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd aem_m14_20261125014233_10168 -no-window -no-snapshot -no-boot-anim -no-metrics -report-console unix:/private/tmp/aem-10168-b8b834/c.sock`
- AVD creation: `/opt/homebrew/bin/avdmanager create avd -n aem_m14_20261125014233_10168 -k 'system-images;android-36;google_apis;arm64-v8a' -d pixel_6`, stderr `Error: Could not load devices from /opt/homebrew/share/android-commandlinetools/system-images/android-36/google_apis/arm64-v8a/devices.xml Error: /opt/homebrew/share/android-commandlinetools/system-images/android-36/google_apis/arm64-v8a/devices.xml`
- console `<banner>`: `Android Console: Authentication required Android Console: type 'auth <auth_token>' to authenticate Android Console: you can find your <auth_token> in  '<home>/.emulator_console_auth_token' OK` in 0.9977 s
- console `auth`: `Android Console: type 'help' for a list of commands OK` in 0.0001 s
- console `avd name`: `aem_m14_20261125014233_10168 OK` in 0.0001 s
- after the boot, `adb shell getprop ro.boot.qemu.avd_name`: `aem_m14_20261125014233_10168` in 0.029 s
- the `qemu-system-*` process: pid `10235`, name `qemu-system-aarch64-headless`; the launcher: pid `10235`, name `emulator`
<!-- M15:end -->

<!-- L5037:begin -->
### The listener on port 5037

| Run | Check | Samples | Unreadable | Violations | Another session's listener |
|---|---|---|---|---|---|
| M3-1 | PASS | 97 | 0 | 0 | `none` |
| M3-2 | PASS | 94 | 0 | 0 | `none` |
| M4-1 | PASS | 109 | 0 | 0 | `none` |
| M4-2 | PASS | 107 | 0 | 0 | `none` |
| M4-3 | PASS | 107 | 0 | 0 | `none` |
| M5-1 | PASS | 48 | 0 | 0 | `none` |
| M6-1 | PASS | 22 | 0 | 0 | `none` |
| M6-2 | PASS | 22 | 0 | 0 | `none` |
| M9-1 | PASS | 81 | 0 | 0 | `none` |
| M9-2 | PASS | 84 | 0 | 0 | `none` |
| M9-3 | PASS | 92 | 0 | 0 | `none` |
| M14-1 | PASS | 32 | 0 | 0 | `none` |
<!-- L5037:end -->

## Load, isolation and the lock

The blocks below are written by `scripts/android-emulator/measure/load_commands.py render` from the
runs they name, except M16's, which is written by hand from the files of `M16-1` because that run was
not made through the harness's M16 runner; the M10, M15 and 5037 blocks that follow M16's include
`M16-1`'s emulator-first holder. Their limits, in `## Limits`, are written by hand.

<!-- M1:begin -->
### M1, startup under the lock

Run `M1-1` on 2026-11-25 16:23:31 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 4.8 to 10.8, CPU idle 3% to 84%, emulator tree 7.17 cores at most, 5270 MB resident at most, 22 samples.

Pass: PASS (5 of 5 required runs passed).

| Run | Pass | Locked command exit | Console port reported | Startup and identity confirmation (M15) | After the locked command | After the Bash call | Lock probe after the locked command | Slot wait (s) | Slot hold (s) | Boot from launch to completed boot (s) | adb server starts | Note |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | PASS | 0 | 5554 | PASS | yes | yes | turned away, lists 0 holder(s) | 1.31 | 25.85 | 22.38 | 1 |  |
| 2 | PASS | 0 | 5554 | PASS | yes | yes | turned away, lists 0 holder(s) | 1.35 | 25.05 | 22.07 | 1 |  |
| 3 | PASS | 0 | 5554 | PASS | yes | yes | turned away, lists 0 holder(s) | 1.31 | 28.10 | 24.16 | 1 |  |
| 4 | PASS | 0 | 5554 | PASS | yes | yes | turned away, lists 0 holder(s) | 1.32 | 44.43 | 32.80 | 1 |  |
| 5 | PASS | 0 | 5554 | PASS | yes | yes | turned away, lists 0 holder(s) | 1.36 | 25.74 | 22.17 | 1 |  |

| Quantity | Runs | Median | Max | Min |
|---|---|---|---|---|
| Slot wait (s) | 5 | 1.32 | 1.36 | 1.31 |
| Slot hold (s) | 5 | 25.85 | 44.43 | 25.05 |
| Boot from launch to completed boot (s) | 5 | 22.38 | 32.80 | 22.07 |

Console ports reported: 5554, 5554, 5554, 5554, 5554. adb server port retries over the runs: 0.

| Run | Checked | Identity confirmed | adb server alive with its recorded name and start time | adb server listens on its port | Emulator alive | Bash call returned |
|---|---|---|---|---|---|---|
| 1 | after the locked command | yes | yes | yes | yes | not applicable |
| 1 | after the Bash call | yes | yes | yes | yes | yes |
| 2 | after the locked command | yes | yes | yes | yes | not applicable |
| 2 | after the Bash call | yes | yes | yes | yes | yes |
| 3 | after the locked command | yes | yes | yes | yes | not applicable |
| 3 | after the Bash call | yes | yes | yes | yes | yes |
| 4 | after the locked command | yes | yes | yes | yes | not applicable |
| 4 | after the Bash call | yes | yes | yes | yes | yes |
| 5 | after the locked command | yes | yes | yes | yes | not applicable |
| 5 | after the Bash call | yes | yes | yes | yes | yes |

Command log audit of the run: 0 violation(s) over 617 commands; adb calls 72, device commands 71, server launches 5, signals 5, removals 5.
<!-- M1:end -->

<!-- M2:begin -->
### M2, an idle emulator's cost

Run `M2-1` on 2026-11-25 18:00:06 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 4.3 to 296.0, CPU idle 0% to 86%, emulator tree 6.27 cores at most, 5752 MB resident at most, 154 samples.

| Phase | Seconds | CPU samples | Emulator tree mean CPU (cores) | Peak interval CPU (cores) | Mean resident memory (MB) | Peak resident memory (MB) | Mean load average (1 min) | Mean CPU idle (%) |
|---|---|---|---|---|---|---|---|---|
| settle | 300 | 29 | 0.61 | 4.12 | 5453 | 5753 | 65.3 | 47 |
| idle | 600 | 59 | 0.07 | 0.17 | 3389 | 3465 | 141.7 | 31 |
| driven | 600 | 60 | 0.13 | 0.60 | 3622 | 3685 | 60.2 | 52 |

The idle half's mean is above one core: no.
The driven half sent M3's tap oracle 7 times, one every 90.0 s; 7 of them changed the label.
The scratch app was in front of the emulator for the whole run: yes.

Command log audit of the run: 0 violation(s) over 2051 commands; adb calls 38, device commands 37, server launches 1, signals 1, removals 1.
<!-- M2:end -->

<!-- M7:begin -->
### M7, two emulators at once

Run `M7-1` on 2026-11-25 17:52:02 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 6.3 to 11.5, CPU idle 2% to 80%, emulator tree 7.04 cores at most, 5772 MB resident at most, 38 samples.

Pass: PASS. The second locked command was started 90.1 s after the first's.

| Emulator | Serial | AVD | adb server port | Console port | Slot wait (s) | Slot hold (s) | Boot from launch to completed boot (s) | Resident memory with both running (MB) | Alive at the end | Teardown passed |
|---|---|---|---|---|---|---|---|---|---|---|
| a | `emulator-5554` | `aem_holder_20261125175201_95517` | 34404 | 5554 | 1.30 | 230.19 | 22.1 | 5749 | yes | yes |
| b | `emulator-5556` | `aem_holder_20261125175342_12941` | 33436 | 5556 | 11.64 | 127.21 | 23.2 | 5541 | yes | yes |

Second locked command's slot wait: 11.64 s, exit 0.
- After 0 s the gate gave the reason `a run started less than 90s ago`; it gave no CPU idle figure with that reason.

| Tap sent through | Emulator tapped | Counts before | Counts after | Only the tapped emulator's label changed |
|---|---|---|---|---|
| server a | a | `emulator-5554: 0, emulator-5556: 0` | `emulator-5554: 1, emulator-5556: 0` | yes |
| server b | b | `emulator-5554: 1, emulator-5556: 0` | `emulator-5554: 1, emulator-5556: 1` | yes |

| Moment | Free (MB) | Speculative (MB) | Inactive (MB) | Swap used (MB) | Swap total (MB) | Free percentage | Swap-outs |
|---|---|---|---|---|---|---|---|
| before | 14671 | 66 | 19096 | 11322 | 12288 | 81 | 788100 |
| both running | 5071 | 86 | 23945 | 11322 | 12288 | 81 | 788100 |
| end | 2310 | 55 | 26742 | 11258 | 12288 | 80 | 788100 |

Both emulators booted, answered a tap and were alive at the end: yes. The report that two emulators do not fit this Mac's memory holds: no.

Command log audit of the run: 0 violation(s) over 1591 commands; adb calls 875, device commands 69, server launches 3, signals 3, removals 2.
<!-- M7:end -->

<!-- M8:begin -->
### M8, a long session

Run `M8-2` on 2026-11-25 19:16:59 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 3.8 to 355.9, CPU idle 0% to 81%, emulator tree 5.77 cores at most, 5741 MB resident at most, 241 samples.

Pass: PASS: every command answered, the first round trip after the gap included, and the median scheduled round trip of the late window within 2x that of the early window.

| Quantity | Value |
|---|---|
| Scheduled round trips | 60, answered 60 |
| All round trips, bursts included | 80, answered 80 |
| First round trip after the gap | due at 1800.00 s, answered yes, 6.643 s |
| Early window, scheduled round trips due from 60 s to 300 s | 8 round trips (at least 8), median 4.828 s |
| Late window, scheduled round trips due from 2100 s to 2400 s | 10 round trips (at least 10), median 4.080 s |
| Late median over early median | 0.85 (at most 2) |
| Burst at 600.0 s (minute 10.0) | 10 round trips, answered 10, median 3.909 s, slowest 4.429 s |
| Burst at 1980.0 s (minute 33.0) | 10 round trips, answered 10, median 3.952 s, slowest 4.081 s |
| Emulator tree resident memory at 60.0 s | 5733 MB |
| Emulator tree resident memory at 2400.0 s | 2330 MB |

Command log audit of the run: 0 violation(s) over 4133 commands; adb calls 260, device commands 259, server launches 1, signals 1, removals 1.
<!-- M8:end -->

<!-- M11:begin -->
### M11, what an adb server sees

Run `M7-1` on 2026-11-25 17:52:02 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 6.3 to 11.5, CPU idle 2% to 80%, emulator tree 7.04 cores at most, 5772 MB resident at most, 38 samples.

Pass: PASS.

- A private adb server port lists every emulator on the Mac: yes
- A new emulator registers with the server ANDROID_ADB_SERVER_PORT names: yes
- What keeps one session's commands off another session's emulator: the confirmed serial

The first line is judged server by server, on the emulators that had been started when each server started. A server started before every emulator is not judged.

| Server | adb server port | Lists | Emulators started naming it | Emulators that existed when it started |
|---|---|---|---|---|
| a | 34404 | `emulator-5554` | `a` | `none` |
| b | 33436 | `emulator-5554, emulator-5556` | `b` | `a` |
| c | 23624 | `emulator-5554, emulator-5556` | `none` | `a, b` |

| Server | Emulator | First listed, seconds after the emulator started | First listed, seconds after the server started |
|---|---|---|---|
| a | a | 1.03 | 1.52 |
| a | b | not measured | not measured |
| b | a | 100.39 | 0.42 |
| b | b | 0.94 | 1.45 |
| c | a | 153.83 | 0.25 |
| c | b | 53.35 | 0.25 |

| Tap sent through server | With the serial of emulator | Serial | Counts before | Counts after | Only that emulator's label changed |
|---|---|---|---|---|---|
| a | a | `emulator-5554` | `emulator-5554: 1, emulator-5556: 1` | `emulator-5554: 2, emulator-5556: 1` | yes |
| b | a | `emulator-5554` | `emulator-5554: 2, emulator-5556: 1` | `emulator-5554: 3, emulator-5556: 1` | yes |
| c | a | `emulator-5554` | `emulator-5554: 3, emulator-5556: 1` | `emulator-5554: 4, emulator-5556: 1` | yes |
| c | b | `emulator-5556` | `emulator-5554: 4, emulator-5556: 1` | `emulator-5554: 4, emulator-5556: 2` | yes |

The three servers were polled 805 times, every 0.50 s, from the moment each port was known.

Command log audit of the run: 0 violation(s) over 1591 commands; adb calls 875, device commands 69, server launches 3, signals 3, removals 2.
<!-- M11:end -->

<!-- M12:begin -->
### M12, one session cannot take another's emulator

Run `M12-2` on 2026-11-25 17:47:32 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 3.0 to 10.7, CPU idle 2% to 74%, emulator tree 6.45 cores at most, 5770 MB resident at most, 28 samples.

Pass: FAIL.

| Check | Holds | Evidence |
|---|---|---|
| B's emulator reports a console port other than A's | yes | A 5554, B 5556 |
| B's confirmation passes on its own emulator | yes |  |
| B's confirmation run against `emulator-<A's port>` reports A's AVD name and fails | yes | it observed `aem_holder_20261125174731_53186`, A's AVD is `aem_holder_20261125174731_53186`, the confirmation passed: no |
| No device command of B's reaches A's emulator, whose label is unchanged | yes | the attempt was refused unsent: yes (`refused shell input tap 1 1: the serial emulator-5554 has not passed the identity confirmation`); commands naming A's serial in B's log 0; A's label 0 before, 0 after |
| B's adb child server, made to start on A's server port, exits at once | yes | port 43651, exit -6 after 0.71 s: `11-25 17:49:07.580 65825 25475173 F adb     : main.cpp:168 could not install *smartsocket* listener: Address already in use` |
| B then starts its server on another port | yes | port 43652 |
| A second emulator of B's, started with `-port` set to A's console port, does not start and leaves no process of its own, a `crashpad_handler` included | no | exited no, exit not measured, process left not measured, `crashpad_handler` left not measured |
| A's console still names A's AVD afterwards | yes |  |

The second emulator's invocation: `/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd aem_m12b_20261125174906_65818_second -no-window -no-snapshot -no-boot-anim -no-metrics -port 5554`; it ran 90.13 s; its output: ` id:0, 1080x2400 INFO         \| emulatorSetupEnvironment: Environment scene is not required USER_INFO    \| Emulator is performing a full startup. This may take upto two minutes, or more. INFO         \| Boot completed in 28328 ms INFO         \| Increasing screen off timeout, logcat buffer size to 2M.`.

It did not exit: no port it listened on named its AVD at a console, it listened on `[58063, 58064, 58069]`, and was ended by `SIGTERM`.

The console's own `help` listing:

```
Android console commands:
    help|h|?
    help-verbose
    ping
    automation
    event
    geo
    gsm
    cdma
    crash
    crash-on-exit
    kill
    restart
    network
    grpc
    power
    quit|exit
    redir
    sms
    avd
    qemu
    sensor
    physics
    finger
    debug
    rotate
    screenrecord
    fold
    unfold
    posture
    multidisplay
    icebox
    nodraw
    resize-display
    virtualscene-image
    proxy
    phonenumber

Try 'help-verbose' for more description
Try 'help <command>' for command-specific help
```

The console's own `help avd` listing:

```
allows you to control (e.g. start/stop) the execution of the virtual device

available sub-commands:
   avd stop             stop the virtual device
   avd start            start/restart the virtual device
   avd status           query virtual device status
   avd heartbeat        query the heart beat number of the guest system
   avd rewindaudio      rewind the input audio to the beginning
   avd name             query virtual device name
   avd grpc             query the grpc port
   avd snapshot         state snapshot commands
   avd pause            pause the virtual device
   avd hostmicon        activate the host audio input device
   avd hostmicoff       deactivate the host audio input device
   avd resume           resume the virtual device
   avd bugreport        generate bug report info.
   avd id               query virtual device ID
   avd windowtype       query virtual device headless or qtwindow
   avd path             query AVD path
   avd discoverypath    query AVD discovery path
   avd snapshotspath    query AVD snapshots path
   avd snapshotpath     query path to a particular AVD snapshot
```

Limits the run recorded:

- the second emulator, started with -port naming A's console port 5554, did not exit: no port it listened on, [58063, 58064, 58069], had a console that named its AVD

Command log audit of the run: 0 violation(s) over 652 commands; adb calls 33, device commands 32, server launches 3, signals 3, removals 2.
<!-- M12:end -->

<!-- M13:begin -->
### M13, the holder form

Run `M13-1` on 2026-11-25 17:56:01 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 5.0 to 11.1, CPU idle 6% to 88%, emulator tree 5.93 cores at most, 5735 MB resident at most, 24 samples.

Pass: PASS; the cap used by the capped pass: 180 s (M1's longest hold plus 120 s, up to a whole minute).

**Released pass**: PASS.

The detached start, one plain command: `nohup sh -c '<home>/pango/scripts/sim-lock.sh /Library/Frameworks/Python.framework/Versions/3.14/bin/python3 <home>/.claude/.claude/worktrees/agent-<id>/scripts/android-emulator/measure/load_commands.py inner holder 2026-11-25-android-load-isolation-measurements/runs/M13-1/released/holder '"'"'system-images;android-36;google_apis;arm64-v8a'"'"'; echo $? > 2026-11-25-android-load-isolation-measurements/runs/M13-1/released/holder/holder.rc' > 2026-11-25-android-load-isolation-measurements/runs/M13-1/released/holder/holder.out 2>&1 < /dev/null &`

| Bash call | Exit | Returned | Tap oracle through the holder's device |
|---|---|---|---|
| start | 0 | yes | not applicable |
| drive-1 | 0 | yes | yes |
| drive-2 | 0 | yes | yes |

| Probe after | Exit | Admitted | Listing named the holder's `sim-lock.sh` | Holders listed |
|---|---|---|---|---|
| start | 75 | no | yes | `[45227]` |
| drive-1 | 75 | no | yes | `[45227]` |
| drive-2 | 75 | no | yes | `[45227]` |

After the release, the probe was admitted or no longer named the holder after 4.30 s (within 5 s: yes); 4 probe(s).
The release was written 20.3 s after the install.
The holder's lock exited 0; the run-limit message was printed: no; its teardown passed: yes; its output ended `2026-11-25 17:56:48,534 INFO [EVENT] console-kill {'port': 5554, 'text': 'OK: killing emulator, bye bye\r\nOK\r\n'} 2026-11-25 17:56:49,766 INFO [EVENT] base-dir-removed {'path': '/private/tmp/aem-45394-472305'} 2026-11-25 17:56:49,775 INFO [EVENT] signal {'pid': 45402, 'signal': 'SIGTERM', 'via': 'identity', 'matched': True, 'role': 'adb-server'} 2026-11-25 17:56:49,861 INFO [EVENT] teardown {'steps': {'emulator': 1.037, 'avd-dir': 0.205, 'adb-server': 0.013, 'checks': 0.082}, 'checks': {'emulator_gone_seconds': 1.0370759963989258, 'emulator_gone_within_limit': True, 'avd_dir_gone': True, 'avdmanager_lists_none': True, 'avdmanager_output': 'Available Android Virtual Devices:', 'dot_android_avd_unchanged': True, 'adb_port_free': True, 'console_port_free': True, 'recorded_processes_gone': True, 'no_qemu_names_avd': True, 'other_qemu_seen': [], 'dot_android_diff': {'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}, 'passed': True}, 'errors': []}`.

| Verdict input | Value |
|---|---|
| installed | yes |
| listing named holder | `[True, True, True]` |
| drives | `[True, True]` |
| release after install seconds | 20.27 |
| holder exited | yes |
| slot free within 5s | yes |

**Capped pass**: PASS.

The detached start, one plain command: `SIM_LOCK_RUN_LIMIT=180 nohup sh -c '<home>/pango/scripts/sim-lock.sh /Library/Frameworks/Python.framework/Versions/3.14/bin/python3 <home>/.claude/.claude/worktrees/agent-<id>/scripts/android-emulator/measure/load_commands.py inner holder 2026-11-25-android-load-isolation-measurements/runs/M13-1/capped/holder '"'"'system-images;android-36;google_apis;arm64-v8a'"'"'; echo $? > 2026-11-25-android-load-isolation-measurements/runs/M13-1/capped/holder/holder.rc' > 2026-11-25-android-load-isolation-measurements/runs/M13-1/capped/holder/holder.out 2>&1 < /dev/null &`
The lock's run limit in the holder's environment: 180 s.

| Bash call | Exit | Returned | Tap oracle through the holder's device |
|---|---|---|---|
| start | 0 | yes | not applicable |

| Probe after | Exit | Admitted | Listing named the holder's `sim-lock.sh` | Holders listed |
|---|---|---|---|---|
| start | 75 | no | yes | `[53095]` |

After the cap, the probe was admitted or no longer named the holder after 1.31 s (within 5 s: yes); 1 probe(s).
The holder's lock exited 124; the run-limit message was printed: yes; its teardown passed: yes; its output ended `2026-11-25 17:59:52,878 INFO [EVENT] console-kill {'port': 5554, 'text': 'OK: killing emulator, bye bye\r\nOK\r\n'} 2026-11-25 17:59:53,848 INFO [EVENT] base-dir-removed {'path': '/private/tmp/aem-53428-949567'} 2026-11-25 17:59:53,856 INFO [EVENT] signal {'pid': 53566, 'signal': 'SIGTERM', 'via': 'identity', 'matched': True, 'role': 'adb-server'} 2026-11-25 17:59:53,925 INFO [EVENT] teardown {'steps': {'emulator': 0.788, 'avd-dir': 0.192, 'adb-server': 0.01, 'checks': 0.066}, 'checks': {'emulator_gone_seconds': 0.7881460189819336, 'emulator_gone_within_limit': True, 'avd_dir_gone': True, 'avdmanager_lists_none': True, 'avdmanager_output': 'Available Android Virtual Devices:', 'dot_android_avd_unchanged': True, 'adb_port_free': True, 'console_port_free': True, 'recorded_processes_gone': True, 'no_qemu_names_avd': True, 'other_qemu_seen': [], 'dot_android_diff': {'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}, 'passed': True}, 'errors': []}`.

| Verdict input | Value |
|---|---|
| cap | 180 |
| holding at cap | yes |
| teardown seconds after cap | 1.06 |
| avd dir gone | yes |
| lock rc | 124 |
| run limit message | yes |
| no qemu names avd | yes |
| slot free within 5s | yes |

Command log audit of the run: 0 violation(s) over 517 commands; adb calls 41, device commands 40, server launches 2, signals 2, removals 2.
<!-- M13:end -->

<!-- M16:begin -->
### M16, a tuner managed run beside a session's emulator

Run `M16-1` on 2026-11-26 10:02:48 PST (its emulator-first order, third attempt); emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb version: not in this run's files; system image `system-images;android-36;google_apis;arm64-v8a`, revision: not in this run's files; load average (1 min) 29.1 to 310.3, CPU idle 0% to 61%, emulator tree 4.27 cores at most, 5458 MB resident at most, 100 samples.

A tuner managed run passes beside a session's emulator: not measured.

Emulator first passed all nine items. Tuner run first is not measured: the harness's holder was still waiting for a slot when the tuner run ended, so the harness's emulator was never started. The line needs both orders to pass for `yes` and reads `not measured` while one is not measured.

This block is written by hand from the files of `runs/M16-1/` in the evidence directory, because the harness could not record this run itself: its M16 runner starts the tuner's script from its own process and builds the record from the handle it gets, and here the session that works on the tuner (the tuner session below) started the script. The harness held only the emulator's side, a holder (`emulator_first/harness-2/`, whose `result.json` carries the startup, the 10 s samples, the 5037 listener check and the teardown checks). The rest was taken beside it: three record points (the identity confirmation, the scratch app's launch and M3's tap oracle; the device list; the package list; the process identities of the adb server and the emulator), each with the SDK's `adb` on the holder's own port only, and the device lists of the 5037 server and of the holder's server, read every 10 s over a socket (`host:devices`, no `adb` client). The holder ran with `SIM_LOCK_RUN_LIMIT=10800` and `MEASURE_HOLD_MAX_SECONDS=10200`, where the harness's own are 3600 and 3300, so that a slow admission of either side would not end the hold.

The tuner run is `:app:pixel6Api36DebugAndroidTest`, run by the tuner session with the repository's script `tuner/android/scripts/run-managed-device-test.sh` under `sim-lock.sh`, as the tuner's README gives it, from the `android-heap` worktree of `<home>/pango`: emulator first at commit `da68f01b974893f721e8cf6db6a163c17a94ecc9` and tuner run first at `35087cda959b08384ea3fbe8dfa82cdff13e6ee9`, as the tuner session reported them. The script is the same git blob at both commits, `221d8cfef225d1aac548982dd93c87993893177c`, which is also the blob of that path in `<home>/pango` on 2026-11-26, and its `MIN_EXECUTED_TESTS` is 110. Whether the worktree held changes that were not committed during either run was not read: for the first it was not checked, and for the second the worktree no longer exists.

Two earlier attempts at the emulator-first order made no measurement. The first (2026-11-25 23:40 to 23:41) ended in the tuner's own build, exit 1, with `:app:mergeExtDexDebug FAILED` and `java.lang.OutOfMemoryError: Java heap space` before any test; the harness's emulator stayed `device` on both servers throughout, and its record point after the attempt matched the one before. The tuner session then set the Gradle heap (`org.gradle.jvmargs=-Xmx2g`, at `da68f01b`, committed at 23:54:38) for the second attempt, which ended without a record. The coordinator reported that the Mac lost power shortly after 00:00:52 on 2026-11-26; the files show only that the first holder's device-list reads (`lists-attempt-1.jsonl`) stop at 00:00:52, that none of the 117 reads from 23:41:31 to that last one found the 5037 server answering, which suggests the tuner's run had not yet started its adb server, and that the holder wrote no `result.json` or `holder.rc`. The run recorded here is the third attempt, from a fresh holder. Each order was run once in the form recorded here. In the emulator-first order the Mac's load average was in the hundreds at times (below); the other order took no samples.

#### Order: emulator first

Pass: PASS.

The harness's emulator was ready at 10:03:28 and held until 10:19:11; the tuner's script ran from 10:13:54 to 10:16:50. By the 5037 server's lists the two emulators were up at the same time from 10:14:11, when it first listed a second emulator, to 10:16:42, the last list that held one; the holder's own process captures show emulators of the managed device (pids 46063, 48411 and 49138, in turn) from 10:14:06 to the last capture at 10:16:47.

| Check | Holds | Evidence |
|---|---|---|
| The tuner's script is admitted, with no refusal naming the harness's emulator | yes | its `started` line is at 10:13:54 and `tuner.out` holds no refusal; the lock held the command 85 s (10:12:29 to 10:13:54), the reason it printed being that all 3 slots were taken, and its listing names the harness's lock run (pid 77357, slot 1), an iOS test run (slot 0) and `chrome-run` (slot 2), not the harness's emulator: its pids, AVD name, serial and adb port occur 0 times in `tuner.out` |
| It exits 0 | yes | `tuner.rc` reads `exit=0` |
| Its result XML reports at least 110 executed tests | yes | `tests="110" skipped="0"`: 110 executed, `failures="0" errors="0"`, 110 test cases and no failure or skipped element |
| The tests ran on the managed device and none on the harness's emulator | yes | the results (114 files, copied by the tuner session) name only `emulator-5558`, in `device-info.pb`; `emulator-5554` is in none of them |
| The harness's console port differs from the managed device's | yes | harness 5554, managed `5556, 5558`: emulators of the managed device held 5556 and then 5558, the one the tests ran on (see Console ports below) |
| The harness's emulator passes the identity confirmation after the run | yes | the console on 5554 answered `avd name` with `aem_holder_20261126100247_94460` |
| M3's tap oracle passes on it | yes | the label went from "Taps: 0" to "Taps: 1" |
| Its adb server is alive with its recorded name and start time | yes | pid 94465, `adb`, started Thu Nov 26 10:02:47 2026, as in `ready.json`; `adb -P 27002 devices` listed `emulator-5554` as `device` |
| Its installed packages are those it held before the tuner run | yes | 246 packages, byte-identical at the three record points (sha256 `f113b2456b4ea0bbcc701784f5ccf3dff4030b53d2ec64c1c92618aa349885a4`) |
| The harness signals no process it did not record | yes | 0 such signals; the one signal of the hold is the teardown's SIGTERM to the recorded adb server (pid 94465, matched by identity) at 10:19:11, after the tuner run ended |
| The 5037 check passes, the tuner run's own server exempt | yes | 910 checks, 0 unreadable, 0 violations; one other listener, pid 44426 (`adb -L tcp:5037 fork-server server --reply-fd 4`, started 10:13:54), the tuner's own |
| The harness's emulator and the tuner run were up at the same time | yes | by the 5037 server's lists, 10:14:11 to 10:16:42; by the holder's process captures, emulators of the managed device (pids 46063, 48411 and 49138, in turn) from 10:14:06 to the last capture at 10:16:47 |

| Record point | Taken | Identity confirmed, scratch app launched, M3's tap oracle | adb server and emulator, as in `ready.json` | Packages |
|---|---|---|---|---|
| before | 10:05:05 to 10:05:22 | yes, yes, yes ("Taps: 0" to "Taps: 1") | pid 94465 started Thu Nov 26 10:02:47 2026, pid 94582 started Thu Nov 26 10:02:48 2026 | 246 |
| during | 10:15:43 to 10:16:12 | yes, yes, yes ("Taps: 0" to "Taps: 1") | the same | 246 |
| after | 10:17:30 to 10:18:33 | yes, yes, yes ("Taps: 0" to "Taps: 1") | the same | 246 |

Each point's span runs from the first command of its drive call to the last of its record files. A second `during` point, 3 minutes after the first, was not taken: the tuner's run had ended first. `during-managed.txt` (10:15:31) holds one managed device's emulator, pid 49138, `qemu-system-aarch64-headless @dev36_google_apis_arm64-v8a_Pixel_6 ... -force-snapshot-load -read-only -no-snapshot-save -id 0bf7c9b9-6dcd-4fc4-85b8-6ef7c8cafe06_GradleManagedDevice`.

- The tuner run took 2 min 56 s (176 s) from its script's `started` line (10:13:54) to its exit (10:16:50); Gradle reported `BUILD SUCCESSFUL in 2m 52s`, 37 of 72 tasks executed. The command took 4 min 21 s from 10:12:29, with the 85 s wait for a slot. No solo run of the same script at the same commit was given, so none stands beside it.
- The harness's emulator took 33.08 s from launch to a completed boot (`boot_completed_at` less `emulator_started_at` in `result.json`; 30.79 s after the identity confirmation, as the M15 table gives it), beside M1's median of 22.38 s (the M1 block, 5 runs, 22.07 to 32.80 s). The first 10 s sample read a load average (1 min) of 121.23 and 14% idle CPU. The boot ended about 10 minutes before the tuner's script started, so it does not show what a tuner run does to a boot.
- The holder's own wait for a slot was about 4 minutes (the evidence README puts its start at about 09:58:50; the lock admitted it at 10:02:46). `holder.out` gives the first wait's reason: `the CPU is 23% idle and a run needs 50%`.
- Console ports: the harness's 5554 and the managed device's 5558, the serial the tests ran on (`device-info.pb`); the 5037 server listed 5558 from 10:14:51 to 10:16:42. It also listed `emulator-5556`, `offline` and then `device`, in 4 reads from 10:14:11 to 10:14:41. The holder's own process and socket captures (`ps` and `netstat` outputs under `harness-2/out/`, indexed by `commands.jsonl`) show what held these ports. Two emulators of the managed device took the pair of ports 5556 (console) and 5557 (adb) in turn: pid 46063, started 10:14:05 with `-no-snapshot-load` and an `-id` ending in `_GradleManagedDevice`, captured on them from 10:14:06 to 10:14:37, and pid 48411, started 10:14:38 with `-force-snapshot-load -read-only -no-snapshot-save` and the same kind of `-id`, from 10:14:40 to 10:14:50. Pid 49138 (started 10:14:49, the flags of pid 48411) held 5558 (console) and 5559 (adb) from 10:14:50 to the last capture at 10:16:47. All three were children of the tuner run's Gradle JVM (pid 44673). That the first, pid 46063, was the boot of the `:app:pixel6Api36Setup` task is an inference from that task running before the tests in the Gradle output.
- The tests ran on `emulator-5558`, read from `device-info.pb` in the copy of the results directory, since neither the Gradle log nor the result XML names a serial. No test or install reached the harness's emulator, as far as the files show: its package list is identical at the three points and holds no package of the tuner's app (`com.pangoscale.pangotuner`), and its serial is in no results file. Three points would not show an install that was removed again between them.
- Which emulators each server listed, from the reads every 10 s (85 reads, 10:05:00 to 10:19:02, in `lists.jsonl`): the 5037 server listed the harness's emulator from its first answer to its last, and the harness's own server never listed a managed device.

| Reads | Count | 5037 server lists | Harness's server (port 27002) lists |
|---|---|---|---|
| 10:05:00 to 10:13:51 | 54 | no answer | `emulator-5554` device |
| 10:14:01 | 1 | `emulator-5554` device | `emulator-5554` device |
| 10:14:11 | 1 | `emulator-5554` device, `emulator-5556` offline | `emulator-5554` device |
| 10:14:21 to 10:14:41 | 3 | `emulator-5554` device, `emulator-5556` device | `emulator-5554` device |
| 10:14:51 to 10:16:42 | 12 | `emulator-5554` device, `emulator-5558` device | `emulator-5554` device |
| 10:16:52 to 10:19:02 | 14 | no answer | `emulator-5554` device |

- The Mac, in the 18 samples from 10:13:58 to 10:16:48, while the holder saw the tuner's run: load average (1 min) 31.1 to 270.25 and (5 min) 104.55 to 159.31, CPU idle 0% to 61%, free memory 98.6 to 23019 MB, swap use 0 MB, the harness's emulator tree 0.05 to 0.72 cores. Over all 100 samples (10:02:48 to 10:19:09): load average (1 min) 29.11 to 310.33, CPU idle 0% to 61%, free memory 70.1 to 23019 MB, swap use 0 MB; `unexpected_qemu`, a qemu process under the harness's lock run other than its own emulator, was empty in all 100. The lock's listing when the tuner's command began to wait (`tuner.out`, about 10:12:29) shows two other runs holding slots beside the harness's holder, an iOS test run since 10:08:17 and `chrome-run` since 10:11:25; whether they ran while the tuner's script did, and what else loaded the Mac, was not examined.

#### Order: tuner run first

Pass: not measured.

The harness's emulator was never started, so none of the nine items has an emulator of the harness to be judged on.

| Check | Holds | Evidence |
|---|---|---|
| The tuner's script is admitted, with no refusal naming the harness's emulator | not measured | `tuner.out` has no `sim-lock` line (0 of 108 lines), its `started` line is at 10:39:52, 2 s after its command began, and the tuner session reported it admitted at once; it printed no refusal, and there was no emulator of the harness to name |
| It exits 0 | not measured | `tuner.rc` reads `exit=0` |
| Its result XML reports at least 110 executed tests | not measured | `tests="110" skipped="0"`: 110 executed, `failures="0" errors="0"` |
| The tests ran on the managed device and none on the harness's emulator | not measured | the results (114 files) name only `emulator-5556`, in `device-info.pb`; there was no emulator of the harness to receive a test |
| The harness's console port differs from the managed device's | not measured | the managed device's is 5556; the harness has none |
| The harness's emulator passes the identity confirmation after the run | not measured | no emulator |
| M3's tap oracle passes on it | not measured | no emulator |
| Its adb server is alive with its recorded name and start time | not measured | no adb server of the harness was started |
| Its installed packages are those it held before the tuner run | not measured | no emulator |
| The harness signals no process it did not record | not measured | the harness ran no command: the audit of `tuner_first/` reads 0 commands |
| The 5037 check passes, the tuner run's own server exempt | not measured | no `result.json`, so no 5037 listener record; the tuner's own server was pid 23123 (`tuner.out` line 2) |
| The harness's emulator and the tuner run were up at the same time | not measured | the harness's emulator was never up |

What the files show, in time order (2026-11-26):

- 10:39:50 the tuner session's command started (`tuner-start.txt`); 10:39:52 its script's `started` line (`tuner.out` line 1) and, on the next line, its adb server (pid 23123, port 5037). The lock's listing in `holder.out` gives the tuner's run as slot 1, started 10:39:52.
- 10:39:53 the holder was launched, as `sim-lock.sh bash live.sh inner holder <tuner_first/harness> <image> beside-tuner`, the last word being the argument that lets a holder start although a tuner run is going. The README in the evidence gives the lock's environment as `SIM_LOCK_RUN_LIMIT=10800`, `MEASURE_HOLD_MAX_SECONDS=10200` and `SIM_LOCK_TIMEOUT=1800` (the lock's own default is 3600); no file records it. `holder.out` is four lines: the lock's wait line, `sim-lock: waiting for a simulator run slot: a run started less than 90s ago; running now:`, the two runs holding slots (another session's `chrome-run` in slot 0 since 10:34:51, and the tuner's run in slot 1 since 10:39:52), and the outer shell's report of the SIGTERM below. It holds nothing from the holder itself.
- 10:42:02 the tuner's run ended (`tuner-end.txt`, `tuner.rc` `exit=0`), 2 min 12 s after its command began and 2 min 10 s after its `started` line. The holder was still waiting, as the README in the evidence has it; the files agree: `holder.out` has no line of the holder's own, and no `ready.json` or `state.json` was ever written.
- The waiting lock (pid 23165) was ended with SIGTERM, so that it would not admit the holder and boot an emulator after the run; the README in the evidence puts the signal at 10:42:19, and no file records that time. `holder.rc` reads 143 (128 plus signal 15), and `holder.out` and `holder.rc` were last written at 10:42:29. `harness/` holds those two files and nothing else: no `ready.json`, `state.json`, `commands.jsonl`, `result.json`, `release`, `out/` or `drive-*`, so the harness made no emulator, AVD or adb server in this order.

Why it is not measured: the tuner's run ended before the harness's emulator was up, so the two never ran at once. The lock holds a run that starts beside others until 90 s after the last start. `holder.out` prints that settle as the reason of the first wait, and if the tuner's start at 10:39:52 was the last start, the settle ends at 10:41:22, 40 s before the tuner's run ended (the lock's file of the last start is not among the evidence, and the lock polls every 10 s). Order 1's holder took 42 s from admission (10:02:46) to `holder-ready` (10:03:28), so an emulator admitted at 10:41:22, the earliest, would have been ready at about 10:42:04, after the run ended: an estimate from order 1's figure, not measured in this order. The lock prints its reason when a wait starts and again every 300 s, and this wait did not reach 300 s, so `holder.out` gives the reason of the first attempt only, and the files do not show what held the holder after 10:41:22. That the settle alone kept this order from happening, and that the lock's CPU test (50% idle needed), which held order 1's holder for about 4 minutes, did not also hold it, is an inference.

- The tuner run took 2 min 10 s from its `started` line (10:39:52) to its exit (10:42:02); Gradle reported `BUILD SUCCESSFUL in 2m 8s`, 8 of 72 tasks executed, where order 1's run executed 37 of 72 in 2m 52s, and another session's run held slot 0 beside it; the two runs are not compared. No solo run of the same script at the same commit was given.
- The harness's emulator's time to a completed boot beside M1's median: none, no emulator was started. Console ports: the managed device's `emulator-5556` (`device-info.pb`), the harness's none. Which emulators each server listed at every 10 s: nothing was read, since the passive reads start at the holder's `ready.json`. The tests ran on `emulator-5556`; whether a test or install reached the harness's emulator: there was none to reach. The load average, CPU idle and free memory: no sample, since the holder's samples go to a `result.json` that was never written.

Command log audit of the holder (`emulator_first/harness-2/`): 0 violation(s) over 1677 commands; adb calls 36, device commands 36, server launches 1, signals 1, removals 1. The same audit over all of `emulator_first/`, which includes the first holder's log, reads 0 violation(s) over 3934 commands, and over `tuner_first/`, which holds no command log, 0 over 0.
<!-- M16:end -->

<!-- M10-05:begin -->
### M10, teardown, over the runs of the load, isolation and lock measurements

| Run | Pass | Emulator gone (s) | AVD dir gone | `avdmanager` lists none | `~/.android/avd` unchanged | adb port free | console port free | recorded processes gone | no qemu names an AVD | Other sessions' qemu seen | Files under `~/.android` changed | Seconds per step |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| M1-1/run-1 | PASS | 1.61 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.61, 'avd-dir': 0.185, 'adb-server': 0.012, 'checks': 0.078}` |
| M1-1/run-2 | PASS | 0.81 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 0.806, 'avd-dir': 0.185, 'adb-server': 0.01, 'checks': 0.078}` |
| M1-1/run-3 | PASS | 1.38 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.376, 'avd-dir': 0.196, 'adb-server': 0.01, 'checks': 0.073}` |
| M1-1/run-4 | PASS | 1.10 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.103, 'avd-dir': 0.206, 'adb-server': 0.011, 'checks': 0.086}` |
| M1-1/run-5 | PASS | 1.09 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.087, 'avd-dir': 0.178, 'adb-server': 0.01, 'checks': 0.074}` |
| M2-1 | PASS | 1.33 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.33, 'avd-dir': 0.412, 'adb-server': 0.012, 'checks': 0.075}` |
| M7-1/a | PASS | 1.04 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.041, 'avd-dir': 0.21, 'adb-server': 0.012, 'checks': 0.094}` |
| M7-1/b | PASS | 1.30 | yes | yes | yes | yes | yes | yes | yes | `[{'pid': 95601, 'start': 'Wed Nov 25 17:52:02 2026'}]` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5556']}` | `{'emulator': 1.299, 'avd-dir': 0.416, 'adb-server': 0.012, 'checks': 0.096}` |
| M8-1 | PASS | 0.00 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 0.0, 'avd-dir': 0.402, 'adb-server': 0.012, 'checks': 0.069}` |
| M8-2 | PASS | 1.35 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.348, 'avd-dir': 0.417, 'adb-server': 0.012, 'checks': 0.069}` |
| M12-1/a | PASS | 1.35 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.347, 'avd-dir': 0.19, 'adb-server': 0.011, 'checks': 0.067}` |
| M12-1/b | PASS | 1.06 | yes | yes | yes | yes | yes | yes | yes | `[{'pid': 36319, 'start': 'Wed Nov 25 16:26:40 2026'}]` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.061, 'avd-dir': 0.201, 'adb-server': 0.012, 'checks': 0.076}` |
| M12-2/a | PASS | 1.04 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.044, 'avd-dir': 0.188, 'adb-server': 0.012, 'checks': 0.078}` |
| M12-2/b | PASS | 1.06 | yes | yes | yes | yes | yes | yes | yes | `[{'pid': 53457, 'start': 'Wed Nov 25 17:47:32 2026'}]` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.056, 'avd-dir': 0.214, 'adb-server': 0.012, 'checks': 0.081}` |
| M13-1/capped/holder | PASS | 0.79 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 0.788, 'avd-dir': 0.192, 'adb-server': 0.01, 'checks': 0.066}` |
| M13-1/released/holder | PASS | 1.04 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['modem-nv-ram-5554']}` | `{'emulator': 1.037, 'avd-dir': 0.205, 'adb-server': 0.013, 'checks': 0.082}` |
| M16-1/emulator_first/harness-2 | PASS | 1.60 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': ['modem-nv-ram-5558'], 'removed': [], 'changed': ['emu-last-feature-flags.protobuf', 'emu-update-last-check.ini', 'modem-nv-ram-5554', 'modem-nv-ram-5556']}` | `{'emulator': 1.603, 'avd-dir': 0.423, 'adb-server': 0.015, 'checks': 0.082}` |
<!-- M10-05:end -->

<!-- M15-05:begin -->
### M15, the startup and the identity confirmation, over the runs of the load, isolation and lock measurements

| Run | Pass | Listener on the adb port is the launched PID | Reported console port | Console names the AVD | Boot after confirmation (s) | `qemu-system-*` is the launcher process |
|---|---|---|---|---|---|---|
| M1-1/run-1 | PASS | yes | `5554` | yes | 20.4 | yes |
| M1-1/run-2 | PASS | yes | `5554` | yes | 20.3 | yes |
| M1-1/run-3 | PASS | yes | `5554` | yes | 22.4 | yes |
| M1-1/run-4 | PASS | yes | `5554` | yes | 31.0 | yes |
| M1-1/run-5 | PASS | yes | `5554` | yes | 20.4 | yes |
| M2-1 | PASS | yes | `5554` | yes | 20.3 | yes |
| M7-1/a | PASS | yes | `5554` | yes | 20.3 | yes |
| M7-1/b | PASS | yes | `5556` | yes | 22.4 | yes |
| M8-1 | PASS | yes | `5554` | yes | 38.4 | yes |
| M8-2 | PASS | yes | `5554` | yes | 22.4 | yes |
| M12-1/a | PASS | yes | `5554` | yes | 20.4 | yes |
| M12-1/b | PASS | yes | `5556` | yes | 22.4 | yes |
| M12-2/a | PASS | yes | `5554` | yes | 20.4 | yes |
| M12-2/b | PASS | yes | `5556` | yes | 22.4 | yes |
| M13-1/capped/holder | PASS | yes | `5554` | yes | 22.5 | yes |
| M13-1/released/holder | PASS | yes | `5554` | yes | 22.4 | yes |
| M16-1/emulator_first/harness-2 | PASS | yes | `5554` | yes | 30.8 | yes |

From `M16-1/emulator_first/harness-2`:

- adb server: `/opt/homebrew/share/android-commandlinetools/platform-tools/adb -P 27002 server nodaemon`
- emulator: `/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd aem_holder_20261126100247_94460 -no-window -no-snapshot -no-boot-anim -no-metrics -report-console unix:/private/tmp/aem-94460-e18112/c.sock`
- AVD creation: `/opt/homebrew/bin/avdmanager create avd -n aem_holder_20261126100247_94460 -k 'system-images;android-36;google_apis;arm64-v8a' -d pixel_6`, stderr `Error: Could not load devices from /opt/homebrew/share/android-commandlinetools/system-images/android-26/google_apis/arm64-v8a/devices.xml Error: /opt/homebrew/share/android-commandlinetools/system-images/android-26/google_apis/arm64-v8a/devices.xml Error: Could not load devices from /opt/homebrew/share/android-commandlinetools/system-images/android-36/google_apis/arm64-v8a/devices.xml Error: /opt/homebrew/share/android-commandlinetools/system-images/android-36/google_apis/arm64-v8a/devices.xml`
- console `<banner>`: `Android Console: Authentication required Android Console: type 'auth <auth_token>' to authenticate Android Console: you can find your <auth_token> in  '<home>/.emulator_console_auth_token' OK` in 0.9308 s
- console `auth`: `Android Console: type 'help' for a list of commands OK` in 0.0002 s
- console `avd name`: `aem_holder_20261126100247_94460 OK` in 0.0001 s
- after the boot, `adb shell getprop ro.boot.qemu.avd_name`: `aem_holder_20261126100247_94460` in 0.088 s
- the `qemu-system-*` process: pid `94582`, name `qemu-system-aarch64-headless`; the launcher: pid `94582`, name `emulator`
<!-- M15-05:end -->

<!-- L5037-05:begin -->
### The listener on port 5037, over the runs of the load, isolation and lock measurements

| Run | Check | Samples | Unreadable | Violations | Another session's listener |
|---|---|---|---|---|---|
| M1-1/run-1 | PASS | 26 | 0 | 0 | `none` |
| M1-1/run-2 | PASS | 25 | 0 | 0 | `none` |
| M1-1/run-3 | PASS | 28 | 0 | 0 | `none` |
| M1-1/run-4 | PASS | 43 | 0 | 0 | `none` |
| M1-1/run-5 | PASS | 26 | 0 | 0 | `none` |
| M2-1 | PASS | 1473 | 0 | 0 | `none` |
| M7-1/a | PASS | 224 | 0 | 0 | `none` |
| M7-1/b | PASS | 123 | 0 | 0 | `none` |
| M8-1 | PASS | 1463 | 0 | 0 | `none` |
| M8-2 | PASS | 2365 | 0 | 0 | `none` |
| M12-1/a | PASS | 212 | 0 | 0 | `none` |
| M12-1/b | PASS | 116 | 0 | 0 | `none` |
| M12-2/a | PASS | 224 | 0 | 0 | `none` |
| M12-2/b | PASS | 126 | 0 | 0 | `none` |
| M13-1/capped/holder | PASS | 177 | 0 | 0 | `none` |
| M13-1/released/holder | PASS | 47 | 0 | 0 | `none` |
| M16-1/emulator_first/harness-2 | PASS | 910 | 0 | 0 | `[{'pid': 44426, 'command': 'adb -L tcp:5037 fork-server server --reply-fd 4'}]` |
<!-- L5037-05:end -->

## A tone injected into the microphone

The block below is written by `scripts/android-emulator/measure/load_commands.py render --run M17-4` from
the run it names, which is the run that closes M17; its limit, in `## Limits`, is written by hand. The
path of the emulator version pin file in its table, `<home>/.claude/scripts/android-emulator/grpc_audio/emulator-version.txt`,
is the one the run read it from, in the main tree of this repository.

<!-- M17:begin -->
### M17, a tone injected into the emulator's microphone over gRPC

Run `M17-4` on 2026-12-02 07:56:45 PST; emulator `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`; adb `Android Debug Bridge version 1.0.41`; system image `system-images;android-36;google_apis;arm64-v8a` revision `7`; load average (1 min) 2.8 to 4.1, CPU idle 37% to 84%, emulator tree 7.15 cores at most, 5494 MB resident at most, 5 samples.

injectAudio delivers a tone to an app's microphone on this emulator, without host audio: not measured

Reason: `report_missing`, closing only after a recorded diagnosis and a re-run. What it was made of: `{"which": ["injected"]}`.

Earlier runs of M17 in this evidence: `M17-1` not measured, reason `report_missing`; `M17-2` not measured, reason `report_missing` (the run recorded the reason `endpoint_failed`); `M17-3` not measured, reason `report_missing` (the run recorded the reason `endpoint_failed`).

| Quantity | Value |
|---|---|
| Emulator command line | `/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd aem_m17_20261202075644_17936 -no-window -no-snapshot -no-boot-anim -no-metrics -report-console unix:/private/tmp/aem-17936-d3f422/c.sock -grpc 27231 -grpc-use-token` |
| uv | requested `uv`, resolved to `<home>/.local/bin/uv` |
| Installed emulator version | `37.2.12.0` (the first line of `emulator -version`: `Android emulator version 37.2.12.0 (build_id 16428233) (CL:N/A)`) |
| Emulator version pin | `37.2.12.0` from `<home>/.claude/scripts/android-emulator/grpc_audio/emulator-version.txt`; the installed version equals it: yes |
| gRPC port | 27231, after 1 start(s) of the emulator; the process listening on it: `[17983]`, the emulator's recorded pid: `17983`, the same: yes |
| Discovery file | `pid_17983.ini` in `<home>/Library/Caches/TemporaryItems/avd/running`; its keys: `emulator.build, avd.id, emulator.version, port.serial, port.adb, avd.name, avd.dir, cmdline, grpc.token, launcher.dir, grpc.allowlist, grpc.port`; the token's value is withheld |
| Token equals `~/.emulator_console_auth_token` | no, compared without printing either |
| Stream length | 120.00 s: given as 120.0 s; sized from M14's recorded instrumented-run duration, 5.893 s, the rule gives 15.79 s |
| M14's recorded duration | 5.89 s; the instrumentation's start plus the capture's 4 s window: 9.89 s |
| Startup allowance | 60.00 s for uv and the interpreter and 5.00 s for the client's connect wait: a client has 65.00 s from its start to write its ready line and 190.00 s in all |

| Capture | `am instrument` invocation | Seconds | Bound (s) | Abandoned | Test result | Report | Reading |
|---|---|---|---|---|---|---|---|
| control | `adb shell am instrument -r -w -e class com.pangoscale.scratchapp.MicrophoneCaptureTest com.pangoscale.scratchapp.test/androidx.test.runner.AndroidJUnitRunner` | 9.55 | 120.00 | no | 1 test, passed yes | `frequency_hz=372.95, microphone_permission=granted, peak_level=0.0002` | frequency 372.95 Hz, peak 0.0002, permission granted |
| injected | `adb shell am instrument -r -w -e class com.pangoscale.scratchapp.MicrophoneCaptureTest com.pangoscale.scratchapp.test/androidx.test.runner.AndroidJUnitRunner` | 0.08 | 189.88 | no | not measured | none | no report |

**The injected stream**

- The client's command line: `<home>/.local/bin/uv run --offline <home>/.claude/scripts/android-emulator/grpc_audio/inject_audio.py --endpoint 127.0.0.1:27231 --wav 2026-11-26-android-inject-audio-measurements/runs/M17-4/tone.wav --duration 120.0`. The token reached it by its environment alone.
- Its lines:
  - `{"event": "ready"}`
  - `{"event": "final", "outcome": "stream", "status": "UNAVAILABLE", "packets_sent": 92, "half_closed": false, "duration_s": 0.003}`
- Its final line: status `UNAVAILABLE`, `half_closed` no, `packets_sent` 92, `duration_s` 0.00.
- What its ending shows of whether the emulator kept taking packets after the capture's window: the ending shows nothing of it.
- From its ready line to the capture's return: 0.08 s; the instrumentation's start plus its window: 9.89 s.
- The report arrived before the final line: not measured.
- The client exited by itself, exit status 1, 0.30 s after its start.

The refused call was not made: the emulator is gone.

Files of the run that hold the value of either token: none (58 files read).

**The evidence the run kept**

- Start 1 of the emulator: port 27231, listeners `[17983]`, problem `none`.

The client's error output ended:

```
(empty)
```

The control capture's output ended:

```
INSTRUMENTATION_STATUS: class=com.pangoscale.scratchapp.MicrophoneCaptureTest
INSTRUMENTATION_STATUS: current=1
INSTRUMENTATION_STATUS: id=AndroidJUnitRunner
INSTRUMENTATION_STATUS: numtests=1
INSTRUMENTATION_STATUS: stream=
com.pangoscale.scratchapp.MicrophoneCaptureTest:
INSTRUMENTATION_STATUS: test=recordsTheMicrophoneAndReportsTheTone
INSTRUMENTATION_STATUS_CODE: 1
INSTRUMENTATION_STATUS: frequency_hz=372.95
INSTRUMENTATION_STATUS: microphone_permission=granted
INSTRUMENTATION_STATUS: peak_level=0.0002
INSTRUMENTATION_STATUS_CODE: 2
INSTRUMENTATION_STATUS: class=com.pangoscale.scratchapp.MicrophoneCaptureTest
INSTRUMENTATION_STATUS: current=1
INSTRUMENTATION_STATUS: id=AndroidJUnitRunner
INSTRUMENTATION_STATUS: numtests=1
INSTRUMENTATION_STATUS: stream=.
INSTRUMENTATION_STATUS: test=recordsTheMicrophoneAndReportsTheTone
INSTRUMENTATION_STATUS_CODE: 0
INSTRUMENTATION_RESULT: stream=

Time: 7.212

OK (1 test)


INSTRUMENTATION_CODE: -1
```

The injected capture's output ended:

```
(empty)
```

**The teardown**

M10's teardown of this run:

| Run | Pass | Emulator gone (s) | AVD dir gone | `avdmanager` lists none | `~/.android/avd` unchanged | adb port free | console port free | recorded processes gone | no qemu names an AVD | Other sessions' qemu seen | Files under `~/.android` changed | Seconds per step |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| M17-4 | PASS | 0.00 | yes | yes | yes | yes | yes | yes | yes | `none` | `{'added': [], 'removed': [], 'changed': ['emu-last-feature-flags.protobuf', 'emu-update-last-check.ini', 'modem-nv-ram-5554']}` | `{'emulator': 0.0, 'avd-dir': 0.159, 'adb-server': 0.01, 'checks': 0.054}` |

Nothing listens on gRPC port 27231 after the teardown: yes. The emulator's discovery file `pid_17983.ini` is gone after the teardown: no. Neither is part of M10's pass.

The 5037 check of this run:

| Run | Check | Samples | Unreadable | Violations | Another session's listener |
|---|---|---|---|---|---|
| M17-4 | PASS | 38 | 0 | 0 | `none` |

**The lock**

The run is one locked command: slot wait 1.33 s, slot hold 38.32 s, exit 0, 1 attempt(s).

| Moment | Seconds after the command's first record |
|---|---|
| AVD creation began | 0.29 |
| Emulator launched | 0.91 |
| Control capture returned | 36.73 |
| Injected client started | 36.73 |
| Injected capture returned | 36.93 |
| Refused call's client exited | not measured |
| AVD directory removed | 38.24 |

Every stream and capture began and ended between the AVD's creation and the removal of its directory, inside the slot hold: not measured.

Command log audit of the run: 0 violation(s) over 134 commands; adb calls 19, device commands 18, server launches 1, signals 1, removals 1.
<!-- M17:end -->

<!-- M18:begin -->
## The microphone grant and the WAV input of a test run

### M18, `test-run.sh` on the Android scratch app: the grant, the WAV and the result line

The scratch app's test reads a WAV named by `input_wav` in place of the microphone and reports `frequency_hz` and `microphone_permission`. Each run below went through `test-run.sh` on `system-images;android-36;google_apis;arm64-v8a` as one command of the broker's `run`, and each ended with the emulator killed and the adb server stopped.

- **M18-1, granted, the 440 Hz reference:** the grant, the copy into `files/` and `am instrument -w -e input_wav`. Read: `INSTRUMENTATION_STATUS: microphone_permission=granted`, `INSTRUMENTATION_STATUS: frequency_hz=440.00`, `OK (1 test)`, exit 0.
- **M18-2, the grant removed:** the same script without its `pm grant` line. Read: `microphone_permission=denied` with `frequency_hz=440.00`; `FAILURES!!!` with `expected:<[grant]ed> but was:<[deni]ed>`; exit 1.
- **M18-3, a silent WAV, granted:** Read: `error=IllegalArgumentException: 0 rising zero crossings; at least 2 are needed` and no `frequency_hz`; `FAILURES!!!`; exit 1.
- **M18-4, a 330 Hz file, granted:** before the frequency assertion, the test passed it (`microphone_permission=granted`, `frequency_hz=330.00`, `OK (1 test)`, exit 0). After the assertion, `expected:<440.0> but was:<330.0>`, `FAILURES!!!`, exit 1.

Three things the runs showed:

- `am instrument -w` exits 0 when a test fails. M18-2 printed `FAILURES!!!` and the run's status stayed 0 until `test-run.sh` read the result line for `OK (<n> tests)` with n at least 1.
- A fresh install has no `files` directory until the app first launches. Before the fix, the copy failed with `cp: files/tone.wav: No such file or directory` and the run stopped before the instrumentation. `run-as <package> mkdir -p files` before the copy fixed it.
- The reference tone is read in place: `--input-wav` takes any file's path, so the run needs no copy of it.

<!-- M18:end -->

## Limits

From the stock-command runs of 2026-11-25, all on this Mac with emulator 37.2.12.0 (build 16428233),
adb 1.0.41 (37.0.1-15733141), `system-images;android-36;google_apis;arm64-v8a` revision 7 and, for M6,
`system-images;android-26;google_apis;arm64-v8a` revision 1, and the SDK at
`/opt/homebrew/share/android-commandlinetools`. The runs that stand are `M3-2`, `M4-3`, `M5-1`,
`M6-2`, `M9-3` and `M14-1`; `M3-1`, `M4-1`, `M4-2`, `M6-1`, `M9-1` and `M9-2` appear in the M10
and 5037 tables, all but `M6-1` in the M15 table, which leaves out the API 26 runs, and are cited
below where they show a limit. Raw logs, with the reason each run
that does not stand was superseded, are in `2026-11-21-android-emulator-measurements/`
(its `README.md`). The 1-minute load average was 2.2 to 10.9 in the runs that stand and reached
12.7 in `M4-2`. The audit of the command log of every stock-command run, `M3-1` to `M14-1`, found 0
violations: no `adb` call without the harness's port, no device command before a passed
confirmation, no signal to a process whose identity did not match, and no removal of a directory the
harness did not create.

### Stock commands

- **`input text` takes no non-ASCII character.** `adb shell input text 'é'` exited 255, the device
  printed a `NullPointerException` from `InputShellCommand.sendText`, and the field was unchanged
  (`M3-2`). ASCII letters and digits, `%s` for a space, a quoted space, and all 32 ASCII punctuation
  marks, typed one at a time (`` !"#$&'()*+,-./:;<=>?@[\]^_`{|}~% ``), arrived.
- **A full `uiautomator dump` returns no tree on the animator-driven view, and exits 0.** On that
  view `adb exec-out uiautomator dump /dev/tty` printed `ERROR: could not get idle state.` after
  11.4 to 11.5 s with exit code 0, in all three M4 runs (`M4-1`, `M4-2`, `M4-3`). The compressed
  dump, the full dump with the three animation scales at 0, and the hierarchy from
  `dumpsys activity top` each gave the button's bounds, and a tap there changed the label. On the
  per-frame view all four candidates worked. No candidate hung, no `uiautomator` process was left
  running after any, and `screencap` and `input tap` worked after every one. Check a dump's output
  for a tree, not its exit code.
- **The animation scales are put back by two different commands.** Before M4, `settings get global`
  read `1.0` for `window_animation_scale` and `transition_animation_scale` and `null` for
  `animator_duration_scale`; the first two were put back with `settings put`, and the unset one with
  `settings delete`, after which it read `null` again (`M4-3`).
- **`cmd uimode night yes` does not restyle the scratch app.** `am get-config` reported night mode,
  and the first screen's mean colour value was 223.4 before and 224.1 after (`M9-3`). Dark mode is
  confirmed by the configuration, not by the scratch app's appearance.
- **Puts of `accelerometer_rotation` and `user_rotation` 42 ms apart did not both hold.** In `M9-1`,
  `accelerometer_rotation` read 0 after being put back to 1 with `user_rotation` put 42 ms before
  it. In `runs/explore-rotation`, `accelerometer_rotation` read 1 after being put to 0 with
  `user_rotation` put 68 ms after it, and put 7.4 s and 4.6 s apart they held. Put 1.5 s apart they
  held (`M9-2`, `M9-3`).
- **The AVD-name system property differs by API level.** On API 36 `ro.boot.qemu.avd_name` names the
  AVD (every M15 row); on API 26 it is empty and `ro.kernel.qemu.avd_name` names it (`M6-2`). The
  console's `avd name` named the AVD on both.
- **`avdmanager create avd` prints `Error: Could not load devices from …/devices.xml` on stderr and
  creates the AVD anyway,** one pair of lines for each installed system image: one pair in every run
  that started before the API 26 image was installed (`M3-1`, `M3-2`, `M4-1`, `M5-1`, `M9-1`,
  `M14-1`), and two in every run after (`M6-1`, `M9-2`, `M6-2`, `M4-2`, `M4-3`, `M9-3`).
- **`uiautomator dump` prints `UI hierchary dumped to: <path>` (sic),** and through `exec-out` to
  `/dev/tty` that line follows the XML on the same stream, so the stream is not a bare XML document
  (`M3-2`).
- **`adb shell` answered `device offline` for about 12 s after the console had confirmed the AVD:**
  the first seven `getprop sys.boot_completed` polls, 2 s apart, then four read the property empty
  before the twelfth read `1` (`M3-2`). A wait for boot treats both answers as not yet booted.
- **No view line in `dumpsys activity top` carried a scroll offset** on the scratch app's first
  screen, which does not scroll (`M4-3`). A view in a scrolled container was not tried, so the scroll
  term of the screen-position sum is unmeasured.

### What the emulator process is, and what it leaves

- **The `qemu-system-*` process is the launcher itself.** `emulator` replaces itself with
  `qemu-system-aarch64-headless` under the same PID and start time (every M15 row). `netsimd` is its
  child; `crashpad_handler`, whose `--monitor-pid` names it, has PPID 1 and is outside its tree
  (`M3-2`), so the tree CPU and memory figures above leave it out.
- **The console's kill leaves `emulator -kill <PID> -sleep 20` behind,** re-parented to `launchd`
  (PPID 1), still alive at the teardown's last process listing in every M run but `M9-2`, and gone
  by it in `M9-2`.
- **`~/.android` gains or rewrites files outside the AVD directory:** `modem-nv-ram-5554` in every run
  (the M10 table), and in the first live run, `runs/explore-1`, also
  `emu-last-feature-flags.protobuf` and `emu-update-last-check.ini`.
- **`avdmanager` run with an `ANDROID_AVD_HOME` that does not exist creates `~/.android/avd`.** In
  `runs/explore-1` the listing after the run's directory was removed left an empty `~/.android/avd`
  behind, and that teardown failed its `~/.android/avd unchanged` check. Every later run listed AVDs
  while its own AVD home existed and left `~/.android/avd` unchanged.
- **The boot completed 20.3 to 24.5 s after the confirmation on API 36** (the M15 table) and 6.1 s
  after it on API 26 (`M6-1`, `M6-2`).

### The API 26 floor

- **API 26 passed** the startup, both confirmation forms (the console, and the kernel property), and
  the tap oracle with both dump forms (`M6-2`). 26 is the lowest level the scratch app installs on,
  so no lower level was tried.
- **The image's download is 733 331 565 bytes** (`arm64-v8a-26_r03.zip`), 3 326 496 KB on disk once
  installed, and `sdkmanager` took 22 s (`m6-install.json`).

### Not measured, or measured once

- **The wait for a running tuner run was not met live.** No `run-managed-device-test.sh` run was
  found by the check before a run or by any once-a-minute load sample, in any run, so no run waited.
  The retry every 60 s up to 20 times, the exit without creating anything, and the README entry are
  exercised only by the offline tests. Whether a tuner run and an emulator disturb each other is
  unmeasured here, in the runs before `M16-1`.
- **No listener on port 5037 was seen in any sample of any run before `M16-1`,** so in those runs the
  branches that judge a listener another session's or the harness's own were exercised only by the
  offline tests.
- **The display-size change was judged once** (`M9-3`): `wm size 1600x2400` changed the second
  screen's width class from `compact` to `medium`. `M9-2` read the class only after `wm size`, so its
  display size is unjudged.
- **Only the default SDK root was used;** an `ANDROID_HOME` that names another SDK is unmeasured.
- **No threshold was missed with the load average above 12,** so no run was repeated for load. M4 was
  repeated twice, and gave the same outcome for every candidate on both views each time (`M4-1`,
  `M4-2`, `M4-3`).
- **`input text` was tried on API 36 only, and only into Settings' search field** (`M3-2`).
- **The microphone permission dialog was identified by its package,**
  `com.google.android.permissioncontroller` in a dump, on API 36 only (`M5-1`).
- **A grant to a running app did not end its process** (the same PID before and after `pm grant`),
  seen once, on API 36 (`M5-1`).

### The load, isolation and lock measurements

From the runs of 2026-11-25, all on this Mac with emulator 37.2.12.0 (build 16428233), adb 1.0.41
(37.0.1-15733141), `system-images;android-36;google_apis;arm64-v8a` revision 7 and the SDK at
`/opt/homebrew/share/android-commandlinetools`, and from `M16-1` of 2026-11-26, whose files give the same
emulator version and image id and do not record the adb version or the image's revision. The runs that
stand are `M1-1`, `M2-1`, `M7-1` (which is also M11's run), `M8-2`, `M12-2`, `M13-1` and `M16-1`; `M8-1`
and `M12-1` appear in the M10, M15 and 5037 tables and are cited below where they show a limit. Raw logs,
and a README that says which commit made each run, are in
`2026-11-25-android-load-isolation-measurements/`. Other sessions were using the
Mac throughout, so every figure is for a busy Mac: the 1-minute load average was 3.0 to 11.5 in `M1-1`,
`M7-1`, `M12-2` and `M13-1`, 4.3 to 296.0 in `M2-1`, 3.8 to 355.9 in `M8-2` and 29.1 to 310.3 in
`M16-1`'s emulator-first order, and the CPU idle read 0% in `M2-1`, `M8-2` and `M16-1`. The audit of the
command log of every run but `M8-1`, which was stopped before its audit was read, found 0 violations;
`M16-1`'s tuner-run-first order has no command log, since its holder never started.

#### An emulator under host load

- **An emulator ended itself, once in two long sessions, while the Mac had no idle CPU.** In `M8-1` the
  emulator started at 18:25:49 and its boot completed 40.2 s later. At 18:26:49 and 18:27:49 the host
  read 0% idle CPU, with a load average of 20.7 and then 90.6, and the emulator's tree was using 2.0 and
  then 2.5 cores. At 18:28:25, 2 min 36 s after the start, the emulator's own hang detector
  (`HangDetector::LooperWatcher::process`, then `CrashReporter::GenerateDumpAndDie`) ended it with
  SIGSEGV, having found `QEMU2 main loop` and the threads `QEMU2 CPU0` to `QEMU2 CPU3` with no response
  for 15,018 ms (`runs/M8-1/out/emulator.out`, lines 98 to 103). macOS wrote a crash report for it to
  `~/Library/Logs/DiagnosticReports`, copied byte for byte to
  `runs/M8-1/qemu-system-aarch64-headless-2026-11-25-182829.ips`. The `input tap` in flight returned 255
  after 38.9 s. The files do not show why the threads made no progress. The skill must say that an
  emulator can end itself this way, and that its process, not an `adb` answer, shows that it has.
- **After the crash every `adb` call answered `device not found`, and nothing in the answer says
  why.** `M8-1` sent 48 more `adb` calls over 17 min 45 s, until its silent gap began; each answered at
  once (0.11 s at most) with rc 255 and `error: device 'emulator-5554' not found`. The harness, which
  then looked only at those answers, did not notice that its emulator was gone, and was stopped by hand
  22 minutes after the crash.
- **The same Mac under a heavier load did not end the next emulator.** `M8-2` ran the same schedule with
  241 samples, one every 10 s: a load average of 3.8 to 355.9 (above 100 in 80 samples), CPU idle 0% in
  45 samples, free memory under 100 MB in 42 and swap use of 6,429 to 8,997 MB. Its emulator was not
  ended, every command answered, and the slowest round trip took 7.2 s (the median 3.96 s). Its boot
  took 24.7 s from launch where `M8-1`'s took 40.2 s. Its emulator's tree was using 0.1 to 0.6 cores
  through the first stretch with no idle CPU (119 to 189 s after its launch, load average 11 to 293),
  where `M8-1`'s was using 2.5 cores 119 s after its launch, and 2.0 at 59 s, with no idle CPU either.
  These times after a launch, and those in the next item, are counted from each run's
  `emulator_started_at` in its `result.json`.
  Two runs are not a rate: load alone did not decide which of them lost its emulator, and the files do
  not say what did.
- **An emulator's resident memory by `ps` fell by half in 30 s and stayed down, so its figure at boot is
  a peak.** The tree held 5,735 to 5,741 MB in every sample of `M8-2` from 149 s to 409 s after the
  emulator's launch, then 5,471, 4,711 and 2,919 MB at 419, 429 and 439 s, the fall coming while the
  load average went from 43 to 154 with no idle CPU and under 450 MB free; it stayed between 1,982 and
  3,191 MB for the rest of the run (5,733 MB at the schedule's first minute, 2,330 MB at its 40th). Swap
  use did not grow in that time (8,821 MB throughout), and the samples do not show where the pages went.
  In `M2-1` the settle phase's mean was 5,453 MB and the idle phase's 3,389 MB. `M7-1`'s 5,749 and
  5,541 MB for two emulators were read within three minutes of the first boot.
- **A listing of every process on the Mac took up to 22 s, where it takes 0.06 s at rest.** In `M8-2`
  the harness listed the whole table 247 times (`ps -axww`): the median took 0.06 s and the 95th
  percentile 0.31 s, and three listings took 11.4, 17.6 and 22.1 s, at load averages of 287, 182 and 350
  with no idle CPU and under 140 MB of free memory (`runs/M8-2/commands.jsonl`, with the sample nearest
  in time). The harness gave a listing 30 s, so the slowest came within 8 s of the limit; none was lost
  in any run (the command logs of all the runs hold 638 listings of the whole table, every one answered
  with exit 0). In an offline run of the harness's own tests, at a load average of about 500, one
  listing did time out, and the harness now reads a listing that fails again, up to three tries, before
  it calls the table unreadable. A session that waits on a command that is instant at rest must allow it
  a limit many times longer on a Mac this busy.
- **`M2-1`'s idle figure of 0.07 cores was measured in the busiest of its three phases, and starvation
  may have depressed it.** The idle phase (600 s) ran at a mean load average of 141.7 (30.8 to 240.0)
  and a mean CPU idle of 31%, and the host read 0% idle in 23 of the 60 samples from the mark
  `idle_start` up to `driven_start` (`runs/M2-1/result.json`, `samples`; the table's 59 CPU samples are
  the intervals that lie wholly inside the phase). The settle phase (mean load 65.3, mean idle 47%) and
  the driven phase (60.2, 52%) were lighter. An emulator that other sessions' processes kept off the CPU
  for part of the phase would show fewer cores than on a quiet Mac, and these samples cannot tell that
  apart from an emulator that was idle. The answer to whether the idle half's mean is above one core is
  no at 0.07 cores (peak interval 0.17); the cost of an idle emulator on a quiet Mac was not measured.

#### The lock

- **A lock probe that finds every slot free is turned away, not admitted.** `sim-lock.sh` applies its
  CPU test to a run that finds every slot free as well, so the probe, which asks for 101% idle CPU,
  exits 75 with an empty listing whenever `iostat` can measure the CPU. "turned away, lists 0
  holder(s)" in the M1 block means that no run held a slot.
- **M1's slot waits, 1.31 to 1.36 s** (median 1.32 s, `M1-1`), lie in the upper of the two clusters
  of the stock-command runs' waits: 0.26 to 0.29 s in four runs (`M3-2`, `M4-1`, `M5-1`, `M9-1`) and
  1.29 to 1.34 s in seven (`M4-2`, `M4-3`, `M6-1`, `M6-2`, `M9-2`, `M9-3`, `M14-1`), as their
  `lock_wait_seconds` in `2026-11-21-android-emulator-measurements/runs/*/outer.json`
  give them (`M3-1`'s is empty). A wait is read from the `sim-lock.sh` invocation to the locked
  command's first log record, so it spans the lock's admission and the command's start, and the files
  do not split the two.
- **M13's 5 s window was counted from the release or the cap, so the released pass's figure includes
  the holder's teardown.** The harness counts the released pass from the moment it wrote the release
  file and the capped pass from the moment the lock's cap signal arrived: the probe was admitted or no
  longer named the holder 4.30 s (4 probes, about one a second) and 1.31 s (1 probe) after them. The
  time from the end of the holder's teardown, on which the pass is stated, is not a figure the harness
  records; computed from the run's `teardown_ended_at` and `free_at` timestamps
  (`runs/M13-1/result.json`) it is 1.76 s for the released pass and 0.25 s for the capped one. Each
  figure ends with the first probe that found the slot free, not at the moment the slot came free. The
  capped pass's one probe took 1.28 s, from 0.03 s after the holder's teardown began to 0.25 s after
  it ended, so its 0.25 s is the end of a probe that spanned almost the whole teardown.
- **M13 was run once, on harness commit `e4c882a`, at a load average of 5.0 to 11.1.** It was not run
  again after `0d45999` changed how a holder is stopped, so its pass within 5 s is for the earlier way
  of stopping and was seen at that load only.

#### One session and another's emulator

- **M12 reads FAIL: a second emulator started with `-port` naming a taken console port boots, and by the
  comparison with A's listeners it has no console.** In `M12-2` the second emulator (`-port 5554`, A's
  console port, from an AVD of B's own) did not exit and printed no error: it logged
  `Boot completed in 28328 ms`, ran 90.13 s until the harness ended it with SIGTERM, and listened on
  58063, 58064 and 58069. The harness asked each of the three for a console's `avd name` at 127.0.0.1
  only. The connection was refused at 58063 and 58064, and both listen on `::1` alone
  (`runs/M12-2/b/out/104.stdout`, a `netstat -anv -p tcp` listing taken while the second emulator ran),
  so those two refusals show nothing about them. 58069 listens on both addresses and the probe timed out
  there; the files do not say what it is. That the emulator has no console rests on the comparison with
  A's emulator in the same listing. A listens on six ports: 5554 and 5555 on both addresses, 8554 on
  127.0.0.1, 57412 and 57413 on `::1` alone, and 57416 on both. The second emulator listens on three, of
  the kind of A's last three (two on `::1` alone, one on both), and on nothing like A's first three: no
  consecutive pair on both addresses and no port on 127.0.0.1 alone. B's emulator has the same six, as
  5556, 5557, 8556, 57898, 57899 and 57904. The M12 block's "no port it listened on named its AVD at a
  console" and the run's own limit, "no port it listened on, [58063, 58064, 58069], had a console that
  named its AVD", report what that probe found at 127.0.0.1 and no more. A's console still named A's
  AVD. `M12-1`, on an earlier harness, saw the same: `Boot completed in 26771 ms`, 90.16 s, listening on
  61478, 61479 and 61484, the console not asked for. The emulator neither refuses a taken port nor says
  that it did not get it, so a session that passes `-port` and sees the emulator boot has not learned
  that it holds that port. The skill must say so, and must take the console port from the one the
  emulator reports (`-report-console`) and confirm the AVD name there. `M12-2`'s load average was 3.0
  to 10.7, below the 12 above which a missed threshold is re-run.
- **M11's first answer is for servers started after an emulator, and `M7-1` has two of them.** Server
  `b` was started after A and listed A 0.42 s after it started; server `c` was started after both and
  listed both 0.25 s after. Server `a` was started before either emulator, listed only A, which was
  started naming it, and never listed B, which named `b`, so it is not judged: in this run a server
  started before an emulator listed it only when it was the server that emulator named, and B
  registered with `b` (the second line reads yes). A tap through `b` with A's serial and taps through
  `c` with A's and with B's each changed only the label of the emulator whose serial they named, so a
  server started after another session's emulator listed that emulator and carried a command to it; the
  confirmed serial is what keeps a session's commands off it. This is one pair of emulators on one Mac,
  measured once.
- **M11's answer was judged again from `M7-1`'s files after the run, and the run's own answer is kept
  beside it.** The run was made on harness commit `e4c882a`, which judged the first line on every
  server, `a` included, and read "no", "yes" and "both". Commit `0d45999` judges each server on the
  emulators that had started when it started. `rederive_m11.py`, in the evidence directory, reads
  `M7-1`'s servers, listings, emulators and taps from `result.json` and the moment each adb server
  started from its command log, judges them with the harness's own functions, and prints "yes", "yes"
  and "the confirmed serial", which the M11 block shows. `runs/M7-1/result.json` was edited by hand to
  those values, and its field `judged_again` keeps the values the run wrote; the listings, taps and
  start times are as the run wrote them. No run was made on `0d45999`.

#### What the memory figures are

- **Two emulators fit this Mac with its swap nearly full.** In `M7-1` the Mac had 11,322 MB of its
  12,288 MB swap in use and 14,671 MB free before the first emulator started; with both running, free
  memory read 5,071 MB and at the end 2,310 MB, and swap use (11,322 MB, then 11,258 MB) and the
  swap-out count (788,100) did not grow. Both emulators booted, answered a tap and were alive at the
  end, so the 2026-11-14 report that two emulators do not fit does not hold on this Mac at this moment.
  It was measured once, with two emulators, not three.

#### Not measured, or measured once

- **M16 was measured in one order, once.** In the emulator-first order a tuner run passed beside the
  harness's emulator on all nine items (`M16-1`, the third attempt: the first ended in the tuner's own
  build, with a Java heap error before any test, and the second ended without a record, from a power
  outage as the coordinator reported it). The tuner's script executed 110 tests on the managed device
  (`emulator-5558`); none reached the harness's emulator as far as its serial in the results and its
  unchanged package list show, and that emulator kept its identity and its adb server. The tuner's
  managed-device test runs through Gradle from `<home>/pango`, which uses `adb` on port 5037,
  and neither is inside `~/.claude`, so another session made the run and the M16 block is written by hand
  from its files; the harness's own runner for M16 (`load_tuner.py`) starts the script from its own
  process and has run only in its offline tests. The question line reads `not measured`, because the
  other order is.
- **M16's tuner-run-first order is not measured.** `holder.out` prints `sim-lock.sh`'s 90 s settle as the
  reason the harness's holder waited, and the tuner's run ended, 2 min 12 s after its command began
  (2 min 10 s after its `started` line), before the holder was admitted, so the harness's emulator was
  never started and the two never ran at once. If the tuner's start (10:39:52) was the last start, the
  settle ended at 10:41:22, 40 s before the run ended; an emulator admitted then would have been ready
  at about 10:42:04, after the run ended, by the 42 s that order 1's holder took from admission to ready
  (an estimate, not measured in this order). That the settle alone kept the holder out, and that the
  lock's CPU test (50% idle needed), which held order 1's holder for about 4 minutes, did not also hold
  it, are inferences: `holder.out` gives the reason of the first wait only, and nothing in the files
  shows what held the holder after 10:41:22. A measured order needs a tuner run longer than the settle
  plus a boot, about 90 s plus 42 s after the last start by these figures, with the measurements still
  to be taken beside it.
- **No solo run of the tuner's script at the same commit was given,** so the tuner run's duration has
  nothing to be compared with: 2 min 56 s from its `started` line beside the harness's emulator (37 of
  72 Gradle tasks executed) and 2 min 10 s in the other order, with no harness emulator beside it (8 of
  72 tasks executed). The two differ in the work Gradle did, so they are not compared with each other.
- **M8 was judged once** (`M8-2`); `M8-1` ended with its emulator and gives no verdict either way.
- **M8's bursts ran back to back, not 1 s apart.** A round trip (a dump, a tap and a dump) took 3.9 to
  4.4 s in the bursts, so the starts of consecutive round trips were 4.40 to 4.95 s apart (18 intervals
  over the two bursts) and the tenth of each began about 36 s after its due time; the scheduled round
  trip after each burst began 19.4 s and 19.5 s late. None of these is in a window (the windows' medians
  were 4.83 s and 4.08 s).
- **No listener on port 5037 was seen in any sample of any run before `M16-1`** (the 5037 table). In
  `M16-1`'s emulator-first order the check saw one, the tuner run's own adb server (pid 44426, started
  10:13:54 with the tuner's script), and exempted it, with 0 violations in 910 checks; no other
  listener was seen.
- **`M1-1` was made with commit `87fc944` and not repeated on the later ones.** The changes since to
  code that M1 runs through are a line in `Session.identity_matches` that collects the exit status of a
  child process that has ended, and, in `d501ce9`, a second and third try of a listing of the whole
  process table that fails; no run lost a listing, so none of them used it. The commit after that
  (`0d45999`) changes what M7 and M11 judge, how a holder is stopped and the offline tests, and nothing
  M1 runs through.

### A tone injected into the microphone (M17)

From the runs on this Mac (macOS 27.2.1), with emulator 37.2.12.0 (build 16428233), adb
1.0.41 (37.0.1-15733141), `system-images;android-36;google_apis;arm64-v8a` revision 7 and the SDK at
`/opt/homebrew/share/android-commandlinetools`: `M17-1`, `M17-2` and `M17-3` on 2026-11-26, with,
between the first and the second, a check that is not an M17 run, `explore-stream-1`, and `M17-4` on
2026-12-02. Raw logs, and a README that says which commit made each run and what was found, are in
`2026-11-26-android-inject-audio-measurements/`. Other sessions were using the
Mac during the first three runs: the 1-minute load average was 35.9 to 57.4 in `M17-1`, 55.1 to 145.3
in `M17-2` and 60.6 to 173.4 in `M17-3`. In `M17-4` it was 2.82 to 4.07 over five samples, and
`uptime` gave 2.46 just before the run. The audit of the command log of each run found 0 violations.
The five macOS crash reports named below are in `~/Library/Logs/DiagnosticReports`, and a copy of each, byte for byte,
is in the directory of the run it belongs to; the README gives their sizes and SHA-256. The system log of
each run's window was saved afterwards as `system-log.txt` in the run's directory, from `/usr/bin/log
show`; the README gives the commands and what each file holds.

- **M17 is not measured, and the harness's closing rule closes it so.** The line that rule requires reads "injectAudio
  delivers a tone to an app's microphone on this emulator, without host audio: not measured". `M17-1`,
  with a stream and a control bound of 15.79 s (twice M14's 5.893 s plus the 4 s window), gave
  `report_missing` for both captures. `M17-2`, given 120 s so that the control's bound would outlast
  `M17-1`'s, found the emulator gone after its control capture, which ended with no report: the same
  key, `report_missing`, with `emulator_gone` in its detail. The reason is of the class that closes
  only after a recorded diagnosis and a re-run; the diagnosis recorded is in the README (`explore-stream-1`,
  the crash reports and the system log extracts). The harness recorded `M17-2` and `M17-3` as
  `endpoint_failed` with problem `emulator_gone`, which was wrong: the listener check had passed at the
  start of each run, and the harness's `report_missing` covers a capture whose output holds no report. The
  harness now keys such a run `report_missing`. `M17-3` was run under the earlier key, as the re-run of
  `endpoint_failed`. `M17-4`, with the same 120 s, by the harness of the first runs plus the commits
  that changed that key and the render, is the run that closes M17, and the block above is its own: its
  control capture returned a report and its injected capture returned none, `report_missing` with
  `which` `injected`. `M17-2` and `M17-3` are kept as evidence that the result repeated. No injected
  capture returned a report in any run, so nothing was measured of whether a tone reaches an app's
  recording. The skill's audio route stays the WAV test mode.
- **The checks made found no defect in how the harness ran the capture test or the injection client behind
  the missing reports.** The token came from the discovery file the emulator wrote (`pid_<pid>.ini`, key
  `grpc.token`, not the console's token) and went into the client's environment alone; the process
  listening on the gRPC port was the emulator the harness had recorded, in all four runs; the client,
  where it ran (`M17-1`, `explore-stream-1`, `M17-4`), wrote the ready and final lines its contract states, and its
  final status was `UNAVAILABLE`, which the emulator's own end explains. The control capture's
  `am instrument -r` output holds its start block (`INSTRUMENTATION_STATUS_CODE: 1`) and no report in
  the first three runs: the harness abandoned it at its bound in `M17-1`, and it ended with exit status
  255 after 41.30 s and 40.88 s, when the emulator ended, in `M17-2` and `M17-3`. In `M17-4` it
  returned its report with exit status 0 after 9.548 s, its test passing.
- **In the first three runs a guest app that opened the microphone left the emulator's virtual CPU
  waiting on macOS, with no host audio asked for, and in `M17-2` and `M17-3` the emulator ended
  itself in its hang detector.** The emulator's output in
  `M17-2` and `M17-3` ends `detected a hanging thread 'QEMU2 main loop'. No response for 15023 ms`
  (15014 ms in `M17-3`) and the same for each of its four CPU threads, and the emulator died by
  SIGSEGV in its own hang detector (`CrashReporter::GenerateDumpAndDie`) at 12:13:57 and 12:20:18. In
  the crash reports of all three runs (`M17-1` thread 68, `M17-2` and `M17-3` thread 66) the thread
  that runs the guest's virtual CPU is in `virtio_snd_handle_ctl`, `virtio_snd_stream_prepare0_locked`,
  `AUD_open_in` and `coreaudio_init_impl`, calling `AudioDeviceCreateIOProcID` and waiting in
  `mach_msg` for macOS (`HALC_ProxyObject::SetPropertyData`). So without `-allow-host-audio` the guest's
  open of its microphone still goes through the emulator's CoreAudio backend. The system log, read
  during the session, had in `M17-1` `coreaudiod`'s request to macOS's permission daemon, `function=TCCAccessRequest,
  service=kTCCServiceMicrophone, target_token={pid:75194, ...}`, 3.1 s after the control capture began;
  that line is reported, not saved: the log no longer returns it. The extract saved afterwards,
  `runs/M17-1/system-log.txt`, holds `coreaudiod`'s own lines for the window: the two requests of the
  emulator's start, each closed within 14 ms, and a third at 11:53:44.461 whose connection to
  `com.apple.tccd.system` was opened, with no line closing it before the extract's end, 20 s later. In
  `M17-2` and `M17-3` the saved extracts hold `coreaudiod`'s `(TCC) TCCAccessRequest() IPC` 5.5 s and
  5.4 s after the control capture began, and no line after it: no line of `tccd`'s and no reply. The
  extracts are incomplete: they were saved afterwards, `log show` prints only the lines the log still
  holds, and `M17-1`'s lacks the request line read during the session. So in none of the first three
  runs is a missing reply seen; it is inferred from the absence of a reply line. The files do not show
  whether macOS was waiting for a person to answer a prompt or its permission daemon did not answer.
  In `M17-4` the extract, saved 19 s after the run, holds `tccd`'s answers: it answered `coreaudiod`'s
  Microphone requests for the emulator `Allowed (User Consent)` within 9 to 12 ms, attributed to
  iTerm2, with no denial for the emulator or iTerm2 in the extract, and the control capture returned its report. Whether iTerm2's
  Microphone access was already on during the first three runs is not recorded, so why their requests
  had no reply in the extracts is not established, and these runs do not show that a permission
  caused the hangs or that one changed between the runs. The crash reports name iTerm2 as the
  responsible process of each emulator. The way the emulator ended in `M17-2` and `M17-3` is `M8-1`'s,
  under "An emulator under host load", with the waiting thread shown this time. What these runs show is
  limited to four emulators started under iTerm2 on this Mac: three ended while their guest's
  microphone open waited on macOS and the saved extracts held no reply, and in the fourth the request
  was answered and the open completed. They do not show that an app that records the microphone ends
  the emulator, nor what happens from another terminal, so they support no rule of the skill about
  apps that record the microphone. Audio stays validated through files, as the audio ruling says.
- **The control was not silent.** The measurement took the microphone to deliver zeros unless the emulator
  starts with `-allow-host-audio`. `M17-4`'s control capture, without `-allow-host-audio` and with no
  stream, reported `peak_level=0.0002` and `frequency_hz=372.95`. `peak_level` is printed to four
  decimals, so the control's largest sample was not zero. What makes it non-zero is not shown by the
  files. Under the harness's rule a control peak above 0 gives `control_not_silent`; `M17-4` did not get to that
  check, since `report_missing` is judged first.
- **`injectAudio` ended the emulator on its first call, with no microphone open.** In
  `explore-stream-1`, which opened no microphone on the guest, the emulator was the recorded process
  before the stream, the client wrote its ready line and its final line, `UNAVAILABLE` with
  `half_closed` false after 0.005 s (92 packets, which count what grpc pulled and not what the
  emulator took), and the emulator was gone. Its crash report holds one fault, `SIGSEGV` at
  `KERN_INVALID_ADDRESS 0x0000000000000058`, in `audio_forwarder_enable`, called from
  `QemuAudioInputEngine::start`, from the constructor of `QemuAudioInputStream`, in the emulator's own
  `EmulatorControllerImpl::injectAudio` on one of its gRPC worker threads, which the call reached
  through the emulator's logging and breadcrumb interceptors; no other thread of that emulator had an
  audio frame. `M17-1`'s injected stream gave the same final line (0.004 s) and the same fault at the
  same address, with the guest's microphone open still waiting on macOS in the other thread. `M17-4`
  gave it again at a 1-minute load of 2.82 to 4.07: after the control capture had returned, the client
  wrote its ready line and its final line, `UNAVAILABLE` after 0.003 s, the injected capture's
  `am instrument` ended after 0.077 s with `error: closed`, and the emulator was gone. Its crash report
  has the same fault at the same address, and the 15 frames of its faulting thread are, in order, those
  of `M17-1`'s and `explore-stream-1`'s; no other thread of it had an audio frame. `M17-2`'s and
  `M17-3`'s crash reports fault elsewhere, in the hang detector's dump. In the order 08 chose, the
  stream starts while no recorder is open on the guest, which is the case in which the emulator ended
  here.
- **What these runs do not show.** Why the first three runs' requests had no reply in the extracts.
  What makes the control's samples non-zero. Whether `injectAudio` works with a guest recorder already
  open: that is untested, since the calls made came when no recorder was open, or when its open was
  still waiting. Whether the emulator enforces its token: the refused call was made in no run (skipped
  in `M17-1` and `M17-4`, the emulator being gone, and not reached in `M17-2` and `M17-3`), so there
  is no status for a wrong token and no "token auth not enforced". Host audio, which 08 forbids M17 to
  try, and another emulator version or another Mac.
- **Left on this Mac.** The five crash reports, `qemu-system-aarch64-headless-2026-11-26-115358.ips`,
  `-121125.ips`, `-121357.ips`, `-122019.ips` and `-2026-12-02-075722.ips`. The harness never removes
  an emulator's discovery file and an emulator that ends by SIGSEGV does not; looked for after the
  third run, `pid_95779.ini` was in `~/Library/Caches/TemporaryItems/avd/running` and `pid_75194.ini`,
  `pid_40868.ini` and `pid_49250.ini` were not, and which process removed them is not recorded. After
  `M17-4` the directory holds `pid_17983.ini` alone. Every run's teardown passed and left nothing
  listening on its gRPC port.
