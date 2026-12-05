# iOS simulator measurements on this Mac

> Measured on one Apple silicon Mac, at the versions each block names (the Xcode build, the AXe
> version and the runtime identifiers). "This Mac" below is that Mac. A session on other versions
> reports the difference.
>
> The harnesses that wrote these measurements are the author's and do not ship, and neither do the
> raw logs, which are cited by run name. `<home>` stands for the author's home directory.

What was measured, on this Mac, about driving an iOS simulator with AXe and stock `simctl` and
`devicectl`: which stock commands take effect, how agent mode, a long session and startup under
the lock behave and what they take (M9 to M12), what the gap investigations of 2026-11-25 and
2026-12-05 found, and the limits a session must work within. Each
result names its date, Xcode build, AXe version and runtime identifiers, because any of them can
change the answer.

## Settled by the AXe trial

The AXe trial of 2026-11-18 (`2026-11-18-axe-trial/README.md`, Xcode 27.2
build 27B52, AXe 2.0.4) settled these, and its README holds the numbers:

- legacy commands on an app that never goes idle (check 3);
- several simulators driven at once with legacy commands (check 5);
- per-command latency of legacy commands and of the agent-mode snapshot (§ Latencies);
- a stock launch with launch arguments, driven without a relaunch (check 4);
- the iPhone Duo's fold on `com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4` (check 2c);
- AXe's side effects and its broker's lifetime (check 6).

## M6: stock commands

<!-- m6:begin -->
### M6 run of 2026-11-19

Written by `scripts/ios-simulator/measure/m6.py` at commit `98e9f20`. Raw logs: `2026-11-18-ios-simulator-measurements/run-20261119-022503`.

- Xcode: Xcode 27.2 Build version 27B52. AXe: v2.0.4.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4`, build 24B91016s.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, build 24B8117.
- Startup under `sim-lock.sh`: waited 1 s for a slot; create, boot and install took 68 s.
- Load, sampled every 60 s (6 samples): 1-minute load average 3.45 to 536.27 on 12 cores; CPU idle 0 % to 81 %.
- Simulators created: ['C8E5954E-A9BE-4E51-B76A-084FE0B5C60A', 'D16B6B7B-1505-449B-9DAD-6DE221396E13']. Listed by `simctl list devices` after cleanup: [].
- Command log: 169 simulator commands; naming another device: 0, plus 0 in the startup script.
- Screen-reading oracles: 6; read from a capture that did not follow a verified root: 0.

| Device | Command | Invocations | Oracle | Observed | Result | General cycle: result: General shows About; back returns the root | Set back |
|---|---|---|---|---|---|---|---|
| iphone17 | simctl ui content_size | `xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A content_size extra-extra-large` (rc 0)<br>`xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A content_size` (rc 0)<br>`xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A content_size large` (rc 0) | General row frame height (read-ref) and simctl ui content_size readback | {"general_height_before": 52.0, "general_height_after": 56.0, "readback": "extra-extra-large"} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "readback": "large", "general_height": 52.0} |
| iphone17 | simctl ui appearance | `xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A appearance dark` (rc 0)<br>`xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A appearance light` (rc 0) | axe settings show appearance | {"axe_settings_show_before": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "axe_settings_show": {"appearance": "dark", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "axe_settings_show": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} |
| iphone17 | simctl ui increase_contrast | `xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A increase_contrast enabled` (rc 0)<br>`xcrun simctl ui C8E5954E-A9BE-4E51-B76A-084FE0B5C60A increase_contrast disabled` (rc 0) | axe settings show increaseContrast | {"axe_settings_show_before": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "axe_settings_show": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": true, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "axe_settings_show": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} |
| iphone17 | axe settings set --text-size | `/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --text-size extra-extra-large` (rc 0)<br>`/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --text-size large` (rc 0) | General row frame height (read-ref) and the reply's textSize | {"general_height_before": 52.0, "general_height_after": 56.0, "reply": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "extra-extra-large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "reply": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "general_height": 52.0} |
| iphone17 | axe settings set --appearance | `/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --appearance dark` (rc 0)<br>`/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --appearance light` (rc 0) | axe settings show appearance | {"axe_settings_show_before": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "reply": {"appearance": "dark", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "axe_settings_show": {"appearance": "dark", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "reply": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} |
| iphone17 | axe settings set --increase-contrast | `/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --increase-contrast on` (rc 0)<br>`/opt/homebrew/bin/axe --output json settings set --udid C8E5954E-A9BE-4E51-B76A-084FE0B5C60A --increase-contrast off` (rc 0) | axe settings show increaseContrast | {"axe_settings_show_before": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "reply": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": true, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}, "axe_settings_show": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": true, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} | took effect | passed: yes; yes (the General tap returned a capture with no back control; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "reply": {"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}} |
| iphone17 | simctl openurl | `xcrun simctl openurl C8E5954E-A9BE-4E51-B76A-084FE0B5C60A https://example.com` (rc 0) | Safari is in front in the capture after the wait for it: its application row, or with none, its pid equals Safari's | {"app": null, "capture_pid": 53036, "safari_pid": 53036, "signal": "capture pid against Safari's pid", "front": {"app": "com.apple.mobilesafari", "pid": 53036, "pids_seen": [52001, 53036], "reached": true, "seconds": 10.0}, "rows": ["button\|Page Menu", "text-field\|Address", "button\|refresh", "button\|Tabs", "other\|SafariWindow?View=Narrow&BarsKeptMinimized=false&UUID=4151697D-77CA-4A86-A831-6BF0CB7C1AA7&UsingLoweredBar=true&IsSecure=true&IsTabBarAvailable=false", "other\|TabDocument?IsLoadedUsingDesktopUserAgent=false&InReaderMode=false&UUID=6EA72FE1-6AE9-4046-AC95-637AA45C8F4F&IsPrivate=false&IsPageLoaded=true&WebViewProcessID\u2026", "other\|WebView", "other\|CapsuleViewController", "other\|CapsuleNavigationBar?isSelected=true&isDistractionControlOverlayUp=false", "scroll-view\|", "scroll-view\|"]} | took effect | passed: yes; yes (the General tap returned a capture with no back control; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | null |
| iphone17 | devicectl orientation set | `xcrun devicectl device orientation set --device C8E5954E-A9BE-4E51-B76A-084FE0B5C60A landscapeLeft` (rc 0)<br>`xcrun devicectl device orientation set --device C8E5954E-A9BE-4E51-B76A-084FE0B5C60A portrait` (rc 0) | capture.screen rotation changed and width and height swapped | {"before": [1, 402, 874, 0], "after_first": [1, 874, 402, 270], "after_second": [1, 402, 874, 0], "apps": [null, null, null]} | took effect | passed: yes; yes (the General tap returned a capture with no back control; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | {"rc": 0, "screen_equals_before": true} |
| iphone17 | simctl get_app_container | `xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data` (rc 0)<br>`xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data` (rc 0) | exit 0, directory exists, path names the UDID, and a file copied through Documents comes back identical | {"before_first_launch": {"rc": 0, "path": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03", "exists": true, "names_udid": true, "stderr": "", "invocation": "xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data"}, "after_first_launch": {"rc": 0, "path": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03", "exists": true, "names_udid": true, "stderr": "", "invocation": "xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data", "launch_rc": 0, "terminate_rc": 0, "copy": {"documents": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03/Documents", "identical": true}}} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | null |
| iphone17 | simctl privacy grant microphone | `xcrun simctl privacy C8E5954E-A9BE-4E51-B76A-084FE0B5C60A grant microphone com.pangoscale.pangometronome` (rc 0) | TCC.db microphone entry for the app: none before, allowed after | {"before": [], "after": [2]} | took effect | passed: yes; yes (the General tap returned a capture with no back control and no About; the describe-ui after it showed About: yes; back tapped from a describe-ui after it) | null |
| duo | devicectl orientation set | `xcrun devicectl device orientation set --device D16B6B7B-1505-449B-9DAD-6DE221396E13 landscapeLeft` (rc 0)<br>`xcrun devicectl device orientation set --device D16B6B7B-1505-449B-9DAD-6DE221396E13 portrait` (rc 0) | capture.screen rotation changed and width and height swapped; axe displays orientation | {"before": [3, 951, 669, 90], "after_first": [3, 951, 669, 90], "after_second": [3, 951, 669, 90], "apps": [null, null, null], "displays_after_first": "landscape", "displays_after_second": "landscape"} | no effect | not run: on the unfolded Duo, Settings' split view shows the same capture at its root and on General, so no capture tells its root apart (`## Limits`) | {"rc": 0, "screen_equals_before": true} |
| duo | axe rotate | `/opt/homebrew/bin/axe rotate left --udid D16B6B7B-1505-449B-9DAD-6DE221396E13` (rc 0)<br>`/opt/homebrew/bin/axe rotate right --udid D16B6B7B-1505-449B-9DAD-6DE221396E13` (rc 0) | capture.screen rotation changed and width and height swapped; axe displays orientation | {"before": [3, 951, 669, 90], "after_first": [3, 669, 951, 0], "after_second": [3, 951, 669, 90], "apps": [null, null, null], "displays_after_first": "portrait", "displays_after_second": "landscape"} | took effect | not run: on the unfolded Duo, Settings' split view shows the same capture at its root and on General, so no capture tells its root apart (`## Limits`) | {"rc": 0, "screen_equals_before": true} |
| duo | devicectl appResize start / set / observe | `xcrun devicectl device appResize set --device D16B6B7B-1505-449B-9DAD-6DE221396E13 --preferred-size 800x600` (rc 1) | the last scene size appResize start reports after set is 800x600 (observe prints states, no size) | {"background": ["xcrun devicectl device appResize start --device D16B6B7B-1505-449B-9DAD-6DE221396E13", "xcrun devicectl device appResize observe --device D16B6B7B-1505-449B-9DAD-6DE221396E13"], "prepared": null, "prepared_rc": null, "undone_rc": null, "ended_by": {"observe": "SIGINT", "start": "exited by itself"}, "running_after_stop": {"observe": false, "start": false}, "start_output_tail": "ERROR: Failed to initialize resizable app session. (com.apple.dt.CoreDeviceError error 24001 (0x5DC1))\n       NSLocalizedFailureReason = The device is not in a valid orientation to start a resizable app session. Rotate the device to portrait, then try again.\n", "start_scene_sizes_after_set": [], "set_actual_sizes": [], "observe_after_set": "Stopped observing resizability state.\n"} | command failed | not run: on the unfolded Duo, Settings' split view shows the same capture at its root and on General, so no capture tells its root apart (`## Limits`) | null |
| duo | devicectl appResize start / set / observe (after axe rotate left) | `xcrun devicectl device appResize set --device D16B6B7B-1505-449B-9DAD-6DE221396E13 --preferred-size 800x600` (rc 0) | the last scene size appResize start reports after set is 800x600 (observe prints states, no size) | {"background": ["xcrun devicectl device appResize start --device D16B6B7B-1505-449B-9DAD-6DE221396E13", "xcrun devicectl device appResize observe --device D16B6B7B-1505-449B-9DAD-6DE221396E13"], "prepared": "/opt/homebrew/bin/axe rotate left --udid D16B6B7B-1505-449B-9DAD-6DE221396E13", "prepared_rc": 0, "undone_rc": 1, "ended_by": {"observe": "SIGINT", "start": "SIGINT"}, "running_after_stop": {"observe": false, "start": false}, "start_output_tail": "Started resizable app session.\n  Display: Resizable (2401AA52-64A5-403B-9307-0FA295E934D9)\n  Requested corner radius: 0.0\n  Actual size: 0.0x0.0\n  Actual corner radius: 0.0\n  Minimum possible size: 375.0x375.0\n  Maximum possible size: 1280.0x1280.0\nSession active. Press Ctrl+C to end the session and exit.\nScene state updated: size=0.0x0.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nScene state updated: size=0.0x0.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nScene state updated: size=800.0x600.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nSession ended.\n", "start_scene_sizes_after_set": [[800, 600]], "set_actual_sizes": [[800, 600]], "observe_after_set": "Stopped observing resizability state.\n"} | took effect | not run: on the unfolded Duo, Settings' split view shows the same capture at its root and on General, so no capture tells its root apart (`## Limits`) | null |

Recorded facts:

- container before first launch: `{"rc": 0, "path": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03", "exists": true, "names_udid": true, "stderr": "", "invocation": "xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data"}`
- iphone settings root at start: `true`
- iphone settings at start: `{"appearance": "light", "colorFilter": {"enabled": false}, "increaseContrast": false, "liquidGlass": {"opacity": 0.5}, "reduceMotion": false, "reduceTransparency": false, "showBorders": false, "textSize": "large", "udid": "C8E5954E-A9BE-4E51-B76A-084FE0B5C60A", "voiceOver": false}`
- devicectl orientation set on iphone17: `{"before": [1, 402, 874, 0], "after_first": [1, 874, 402, 270], "after_second": [1, 402, 874, 0], "apps": [null, null, null], "verdict": "took effect", "rc": 0, "screen_equals_before": true}`
- container after first launch: `{"rc": 0, "path": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03", "exists": true, "names_udid": true, "stderr": "", "invocation": "xcrun simctl get_app_container C8E5954E-A9BE-4E51-B76A-084FE0B5C60A com.pangoscale.pangometronome data", "launch_rc": 0, "terminate_rc": 0, "copy": {"documents": "<home>/Library/Developer/CoreSimulator/Devices/C8E5954E-A9BE-4E51-B76A-084FE0B5C60A/data/Containers/Data/Application/64CD5334-6064-4041-B604-72E606541E03/Documents", "identical": true}}`
- duo hinge open: `{"rc": 0, "result": {"activeScreen": {"height": 669, "id": 3, "orientation": "landscape", "role": "inner", "rotation": 90, "scale": 3, "state": "on", "uuid": "8543C275-668B-437C-B5CD-AC87AAC9C55E", "width": 951}, "hinge": {"degrees": 180, "mechanicalDegrees": 180, "posture": "open"}, "previousDegrees": 0, "udid": "D16B6B7B-1505-449B-9DAD-6DE221396E13"}, "invocation": "/opt/homebrew/bin/axe --output json hinge set open --udid D16B6B7B-1505-449B-9DAD-6DE221396E13"}`
- duo settings capture at start: `{"snapshot": "71ABA525-C612-4E4F-A96E-DDA29BAB4046", "screen": [3, 951, 669, 90], "labels": ["Apple Account, Sign in to access your iCloud data, the App Store, Apple services, and more.", "Optimizing Search and Siri", "Home Screen & App Library", "", "Dictate", "Dictate", "General", "Accessibility", "Appearance", "Camera", "Search", "Siri", "StandBy", "About", "Screen Capture", "AutoFill & Passwords", "Dictionary", "Fonts", "Keyboard", "Settings", "Sidebar", "General", "com.apple.settings.general.featureDescription", "Manage your overall setup and preferences for iPhone, such as software updates, device language, CarPlay, AirDrop, and more."]}`
- devicectl orientation set on duo: `{"before": [3, 951, 669, 90], "after_first": [3, 951, 669, 90], "after_second": [3, 951, 669, 90], "apps": [null, null, null], "displays_after_first": "landscape", "displays_after_second": "landscape", "verdict": "no effect", "rc": 0, "screen_equals_before": true}`
- axe rotate on duo: `{"before": [3, 951, 669, 90], "after_first": [3, 669, 951, 0], "after_second": [3, 951, 669, 90], "apps": [null, null, null], "displays_after_first": "portrait", "displays_after_second": "landscape", "verdict": "took effect", "rc": 0, "screen_equals_before": true}`
- duo settings capture before appResize: `{"snapshot": "FC9C85FB-952E-4EFD-86D1-6C73DC6ECB64", "screen": [3, 951, 669, 90], "labels": ["Apple Account, Sign in to access your iCloud data, the App Store, Apple services, and more.", "Optimizing Search and Siri", "Home Screen & App Library", "", "Dictate", "Dictate", "General", "Accessibility", "Appearance", "Camera", "Search", "Siri", "StandBy", "About", "Screen Capture", "AutoFill & Passwords", "Dictionary", "Fonts", "Keyboard", "Settings", "Sidebar", "General", "com.apple.settings.general.featureDescription", "Manage your overall setup and preferences for iPhone, such as software updates, device language, CarPlay, AirDrop, and more."]}`
- appResize: `{"background": ["xcrun devicectl device appResize start --device D16B6B7B-1505-449B-9DAD-6DE221396E13", "xcrun devicectl device appResize observe --device D16B6B7B-1505-449B-9DAD-6DE221396E13"], "prepared": null, "prepared_rc": null, "undone_rc": null, "ended_by": {"observe": "SIGINT", "start": "exited by itself"}, "running_after_stop": {"observe": false, "start": false}, "start_output_tail": "ERROR: Failed to initialize resizable app session. (com.apple.dt.CoreDeviceError error 24001 (0x5DC1))\n       NSLocalizedFailureReason = The device is not in a valid orientation to start a resizable app session. Rotate the device to portrait, then try again.\n", "start_scene_sizes_after_set": [], "set_actual_sizes": [], "observe_after_set": "Stopped observing resizability state.\n"}`
- duo settings capture before appResize (after axe rotate left): `{"snapshot": "CA9B09B2-681E-4B86-B97A-33236797FB04", "screen": [3, 951, 669, 90], "labels": ["Apple Account, Sign in to access your iCloud data, the App Store, Apple services, and more.", "Optimizing Search and Siri", "Home Screen & App Library", "", "Dictate", "Dictate", "General", "Accessibility", "Appearance", "Camera", "Search", "Siri", "StandBy", "About", "Screen Capture", "AutoFill & Passwords", "Dictionary", "Fonts", "Keyboard", "Settings", "Sidebar", "General", "com.apple.settings.general.featureDescription", "Manage your overall setup and preferences for iPhone, such as software updates, device language, CarPlay, AirDrop, and more."]}`
- appResize (after axe rotate left): `{"background": ["xcrun devicectl device appResize start --device D16B6B7B-1505-449B-9DAD-6DE221396E13", "xcrun devicectl device appResize observe --device D16B6B7B-1505-449B-9DAD-6DE221396E13"], "prepared": "/opt/homebrew/bin/axe rotate left --udid D16B6B7B-1505-449B-9DAD-6DE221396E13", "prepared_rc": 0, "undone_rc": 1, "ended_by": {"observe": "SIGINT", "start": "SIGINT"}, "running_after_stop": {"observe": false, "start": false}, "start_output_tail": "Started resizable app session.\n  Display: Resizable (2401AA52-64A5-403B-9307-0FA295E934D9)\n  Requested corner radius: 0.0\n  Actual size: 0.0x0.0\n  Actual corner radius: 0.0\n  Minimum possible size: 375.0x375.0\n  Maximum possible size: 1280.0x1280.0\nSession active. Press Ctrl+C to end the session and exit.\nScene state updated: size=0.0x0.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nScene state updated: size=0.0x0.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nScene state updated: size=800.0x600.0, cornerRadius=0.0, min=375.0x375.0, max=1280.0x1280.0\nSession ended.\n", "start_scene_sizes_after_set": [[800, 600]], "set_actual_sizes": [[800, 600]], "observe_after_set": "Stopped observing resizability state.\n"}`
<!-- m6:end -->

## M9: a 40-minute session

<!-- m9:begin -->
### M9: a 40-minute session: Run

- Date 2026-11-25, harness `40888ec`. Raw logs: `2026-11-25-ios-simulator-load-measurements/runs/m9-20261125-112718`.
- Xcode: Xcode 27.2 Build version 27B52. AXe: v2.0.4.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, build 24B8117.
- Load, sampled every 60 s (41 samples): 1-minute load average 1.52 to 180.84 on 12 cores; CPU idle 8 % to 94 %.
- Simulators created 1; left after cleanup: []; commands naming another device: 0.

- First sample's device set: meets the expected set (failed: none); launchd_sim pid 81303, 252 descendants, brokers [81629], app pid 81624.
- Median spaced round trip, early window 1:30 to 9:00 (6 trips): 3.52 s; late window 31:00 to 40:00 (7 trips): 3.39 s; ratio 0.96; within 2x: yes.
- Every command exited 0 with a capture: yes. Every window trip started more than 60 s after input with no broker: yes. At most one hid-broker at any sample: yes (maximum 1).
- First round trip after the gap (25:00): 3.50 s.
- Resident memory of the device set at minute 1: 47082.2 MB, at minute 40: 52113.7 MB; of the host-side set at minute 1: 51.2 MB, at minute 40: 51.3 MB.

CPU use in cores (the host-side set is shared by every simulator on the Mac):

| Phase | Set | Mean | Peak | Intervals |
|---|---|---|---|---|
| silent gap | device set | 0.022 | 0.052 | 9 |
| silent gap | host-side set | 0.000 | 0.000 | 9 |
| minutes with traffic | device set | 0.376 | 5.083 | 31 |
| minutes with traffic | host-side set | 0.001 | 0.006 | 31 |

Burst round trips (no threshold), seconds per trip:

| Burst at | Trips | Median | Min | Max | Each |
|---|---|---|---|---|---|
| 11.25 min | 10 | 3.57 | 2.76 | 3.72 | 3.61, 3.56, 2.76, 3.46, 3.47, 3.72, 3.67, 3.59, 3.57, 3.51 |
| 12.75 min | 10 | 3.55 | 3.48 | 3.66 | 3.66, 3.60, 3.50, 3.48, 3.54, 3.55, 3.50, 3.55, 3.56, 3.55 |
| 25.75 min | 10 | 3.52 | 3.10 | 3.63 | 3.43, 3.52, 3.46, 3.10, 3.53, 3.52, 3.53, 3.45, 3.51, 3.63 |
| 27.25 min | 10 | 3.51 | 3.21 | 3.66 | 3.23, 3.50, 3.42, 3.53, 3.66, 3.58, 3.56, 3.52, 3.50, 3.21 |

Spaced round trips:

| Mark | Window | Started | Late by | Seconds | Since input | Brokers | Start ok | Re-read | Commands ok |
|---|---|---|---|---|---|---|---|---|---|
| 0.0 min |  | 0.1 | 0.0 | 11.44 | n/a | 1 | not judged | yes | yes |
| 1.5 min | early | 90.1 | 0.0 | 3.71 | 78.6 | 0 | yes | yes | yes |
| 3.0 min | early | 180.1 | 0.0 | 3.64 | 86.3 | 0 | yes | yes | yes |
| 4.5 min | early | 270.1 | 0.0 | 3.52 | 86.4 | 0 | yes | yes | yes |
| 6.0 min | early | 360.1 | 0.0 | 3.52 | 86.5 | 0 | yes | yes | yes |
| 7.5 min | early | 450.1 | 0.0 | 3.41 | 86.5 | 0 | yes | yes | yes |
| 9.0 min | early | 540.1 | 0.0 | 3.46 | 86.6 | 0 | yes | yes | yes |
| 10.5 min |  | 630.1 | 0.0 | 3.47 | 86.6 | 0 | yes | yes | yes |
| 12.0 min |  | 720.1 | 0.0 | 3.28 | 1.1 | 1 | NO | yes | yes |
| 13.5 min |  | 810.1 | 0.0 | 3.25 | 0.5 | 1 | NO | yes | yes |
| 15.0 min |  | 900.1 | 0.0 | 3.60 | 86.8 | 0 | yes | yes | yes |
| 25.0 min |  | 1500.1 | 0.0 | 3.50 | 596.4 | 0 | yes | yes | yes |
| 26.5 min |  | 1590.1 | 0.0 | 3.39 | 1.3 | 1 | NO | yes | yes |
| 28.0 min |  | 1680.1 | 0.0 | 3.31 | 1.3 | 1 | NO | yes | yes |
| 29.5 min |  | 1770.1 | 0.0 | 3.57 | 86.7 | 0 | yes | yes | yes |
| 31.0 min | late | 1860.1 | 0.0 | 3.50 | 86.4 | 0 | yes | yes | yes |
| 32.5 min | late | 1950.1 | 0.0 | 3.39 | 86.5 | 0 | yes | yes | yes |
| 34.0 min | late | 2040.1 | 0.0 | 3.64 | 86.6 | 0 | yes | yes | yes |
| 35.5 min | late | 2130.1 | 0.0 | 3.37 | 86.4 | 0 | yes | yes | yes |
| 37.0 min | late | 2220.1 | 0.0 | 3.47 | 86.6 | 0 | yes | yes | yes |
| 38.5 min | late | 2310.1 | 0.0 | 3.38 | 86.5 | 0 | yes | yes | yes |
| 40.0 min | late | 2400.1 | 0.0 | 3.16 | 86.6 | 0 | yes | yes | yes |

<!-- m9:end -->

## M10: startup under the lock

<!-- m10:begin -->
### M10: startup under the lock: Run

- Date 2026-11-25, harness `7f7415d`. Raw logs: `2026-11-25-ios-simulator-load-measurements/runs/m10-20261125-112401`.
- Xcode: Xcode 27.2 Build version 27B52. AXe: v2.0.4.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, build 24B8117.
- Load, sampled every 60 s (4 samples): 1-minute load average 3.79 to 137.25 on 12 cores; CPU idle 0 % to 79 %.
- Simulators created 5; left after cleanup: []; commands naming another device: 0.

| Run | Exit | Wait for a slot (s) | Time the slot was held (s) | Nothing of the group left |
|---|---|---|---|---|
| 1 | 0 | 1 | 27 | yes |
| 2 | 0 | 1 | 23 | yes |
| 3 | 0 | 1 | 23 | yes |
| 4 | 0 | 2 | 23 | yes |
| 5 | 0 | 1 | 23 | yes |

- Wait for a slot: median 1 s, max 2 s. Time the slot was held: median 23 s, max 27 s.
- Every locked command exited 0 and left no process of its group: yes.

<!-- m10:end -->

## How long the locked calls took

What the caps in `SKILL.md`'s loop step 2 and its test route rest on. Collected on 2026-12-03 from the
evidence named; the spans are from a call's start to its end in the session transcript.

- Create, boot and install of one simulator under the lock, in a call where the lock printed no wait:
  26.4, 27.9, 29.0, 29.2, 29.4, 31.3, 33.5 and 36.5 s (the Duo) in the acceptance runs of 2026-11-21
  and 2026-11-25 (`2026-11-21-ios-simulator-skill-acceptance`); 21.2 to 31.1 s
  (31.1 s the Duo) in the foreground calls of the first set of 2026-12-02
  (`2026-12-03-ios-simulator-skill-foreground/earlier/set-1-2fbb3b3`), and 22.5
  to 30.2 s (30.2 s the Duo) in its final set (the same directory); and 40.7 s with the lock's
  admission in Q17's second run. M10 held the slot 23 to 27 s.
- Two simulators, an iPhone 17 and an iPhone Duo, created and booted with an app installed, in M6's
  eight runs (`startup_seconds` in each run's `events.jsonl`): 61 to 79 s, at 1-minute load averages
  up to 869 on 12 cores, after lock waits of 0 to 253 s.
- The scratch app's UI test, created, booted, run with `xcodebuild test` and deleted in one locked call:
  64.2 s and 126.2 s (the 2026-11 acceptance runs), and 57.6 s and 52.7 s in the foreground
  (2026-12-02, the first and the final set).
- PangoTuner's UI tests, six runs on 2026-11-13 (`pt11b/test-A.log` to
  `test-F.log`): `Executed 19 tests` in 323 to 354 s, and 358 to 395 s from `Testing started` to its
  end.

## M11: agent mode on a never-idle app

<!-- m11:begin -->
### M11: agent mode on a never-idle app: Run

- Date 2026-11-25, harness `4631fb9`. Raw logs: `2026-11-25-ios-simulator-load-measurements/runs/m11-20261125-111018`.
- Xcode: Xcode 27.2 Build version 27B52. AXe: v2.0.4.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, build 24B8117.
- Load, sampled every 60 s (3 samples): 1-minute load average 134.94 to 202.91 on 12 cores; CPU idle 0 % to 59 %.
- Simulators created 1; left after cleanup: []; commands naming another device: 0.

- Playback started by an agent-mode tap on Start: Stop shown after it: yes.
- 80 taps and 1 swipe(s). Tempo 120 to 120 BPM.
- No action reported inputIncomplete, cleanupUncertain or a quarantine: yes (flags seen: none).
- After every successful tap the tempo moved one step in the tapped direction: yes.
- The app still shows Stop after the last action: yes.
- Refused share: 0.000, over the 5 % limit: NO; refusal codes: none.
- Latency: taps (n 80): p50 0.596 s, p95 2.300 s; swipes (n 1): p50 1.521 s, p95 1.521 s.
- Outcomes: {'enqueuedAndDrained': 81}.

<!-- m11:end -->

## M12: agent mode on three simulators at once

<!-- m12:begin -->
### M12: agent mode on three simulators at once: Run

- Date 2026-11-25, harness `4631fb9`. Raw logs: `2026-11-25-ios-simulator-load-measurements/runs/m12-20261125-111214`.
- Xcode: Xcode 27.2 Build version 27B52. AXe: v2.0.4.
- Runtime `com.apple.CoreSimulator.SimRuntime.iOS-27-2`, build 24B8117.
- Load, sampled every 60 s (8 samples): 1-minute load average 126.54 to 445.97 on 12 cores; CPU idle 0 % to 55 %.
- Simulators created 3; left after cleanup: []; commands naming another device: 0.

| Shell | Simulator | Start | Final | Successful taps | p50 (s) | p95 (s) | Refusal codes | Final = start + taps | Every capture's pid ok | Flags |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 5DF0BEB5-93DA-4930-9839-D05946F4876F | 120 | 150 | 30 | 1.388 | 5.608 | none | yes | yes | none |
| 2 | 6A5F0E12-21DF-42D7-92CA-6783300AB4D4 | 120 | 150 | 30 | 1.388 | 5.677 | none | yes | yes | none |
| 3 | 72D4EF6C-FBD2-4551-A6A3-A3BD43159292 | 120 | 150 | 30 | 1.377 | 6.025 | none | yes | yes | none |

- Each shell sent 30 taps at once with the others; every verdict met: yes.

<!-- m12:end -->

## Gap investigations of 2026-11-25

Three investigations of the gaps sessions reported in this skill, all on 2026-11-25 with Xcode 27.2
(27B52), AXe 2.0.4 and macOS 27.2.1 (26B131). Each note named below ends with what it did not cover.

- **The first**, 16:44 to 18:45, raw notes and screenshots in
  `2026-11-25-ios-skill-gaps/` (`00-environment.md`, `q1-…` to `q7-…`). An
  iPad Pro 13-inch (M5) on `com.apple.CoreSimulator.SimRuntime.iOS-27-2` (build 24B8117), Windowed
  Apps, an iPad mini (5th generation) on `com.apple.CoreSimulator.SimRuntime.iOS-26-5` (Q1 only),
  and iPhone 17s on `com.apple.CoreSimulator.SimRuntime.iOS-27-2` (Q4's XCUITest, Q7). The probe app
  was the investigation's own `com.pangoscale.gapprobe`. The 1-minute load averages recorded ran
  from 3.05 to 350.46 on 12 cores, attributed to nothing.
- **The second**, 18:47 to 19:04, raw notes, logs and tools in
  `2026-11-26-ios-skill-gaps-2/` (its folder is dated a day late). iPhone 17s
  on `com.apple.CoreSimulator.SimRuntime.iOS-27-2` (24B8117) with a probe app,
  `com.example.iosgaps2.probe`. The 1-minute load average was 16.44 at the start, 211 at 18:49 and
  100 to 135 through most of the run, on 12 cores.
- **The third**, 20:15 to 21:13, raw notes, logs, sources and screenshots in
  `2026-11-26-ios-skill-gaps-3/` (`00-environment.md`, `q32-…` to `q34-…`;
  its folder is dated a day late too). An iPhone 17, iPhone 17e, iPhone SE (3rd generation) and
  iPad (A16), all on `com.apple.CoreSimulator.SimRuntime.iOS-27-2`
  (24B8117), each created and deleted by the run (`logs/udids.txt`), with the investigation's probe
  apps `com.example.iosgaps3.q32`, `com.example.iosgaps3.q32c` and `com.example.iosgaps3.shot`.
  The 1-minute load average was 16.63 at Q32's start and 177.91 to 322.81 at the starts of Q33's
  runs, on 12 cores, from other sessions' work.

### Q1: narrow iPad windows (`q1-narrow-ipad-window.md`)

The probe printed its own window size and size classes. iPad Pro 13-inch (M5) on iOS 27.2, screen
1032x1376 pt; iPad mini (5th generation) on iOS 26.5, 768x1024 pt.

| Route | Pro 13" M5, 27.2 | mini 5th gen, 26.5 |
|---|---|---|
| `devicectl device appResize start` / `set` / `info` | exit 1, "Resizable App Management" not supported (CoreDeviceError 1001) | same |
| Corner-grabber shrink of a floating window | floor 375x486, compact width | floor 375x486 |
| The same with the app's `minimumSize` 100x100 | floor still 375x486 | floor still 375x486 |
| Slide Over | 375x1197, compact width | 375x845 |
| Thirds (Fill & Arrange) | 375x1376 | 375x1024, where a third of 768 is 256 |
| Halves | Left and Right 511 wide, compact; Top and Bottom 1032x683, regular | right half 379x1024, compact |
| The scene's `maximumSize` 320x1000 | read back, not enforced | not enforced |
| Full Screen Apps mode | regular width; no Dock reveal | same |
| Display Zoom, Larger Text | screen 774x1032; AXe input fails | not tried |

Under Display Zoom, `axe tap` and `axe touch` exited 1 with "The simulator reported an inconsistent
screen layout." and `describe-ui --agent` with `observationFailed`; `axe screenshot` and
`describe-ui --point` still worked. The simulator was deleted afterwards, so whether the failure
lasts is unknown. The states were reached with AXe: a tap on the three dots at a window's top-left,
a long press on the green dot (`axe tap -x X -y Y --hold 1.2`) for Move & Resize, Fill & Arrange and
Enter Slide Over, and `axe drag` on the corner grabber. A window's geometry survived a relaunch.

### Q2: taps in a window not at the screen's origin (`q2-displaychanged.md`)

iPad Pro 13-inch (M5), the probe and Settings in windows at four placements:

| Window (origin, size) | Agent tap by selector or ref | `describe-ui --point` at the frame's window-relative centre |
|---|---|---|
| Left tile (0,0) | `enqueuedAndDrained`, the button fired | the element |
| Right tile (521,0) | `targetCovered` | a SpringBoard icon behind the window |
| Bottom tile (0,693) | `displayChanged`, `failedBeforeInput` | "No translation object returned for simulator" |
| Settings floating (330,388) | `displayChanged` | the same error |

The default tap style, `--tap-style simulator`, `--expected-pid` with `--pre-delay 1`, `--view full`,
the refusal's own snapshot and a fresh capture were all refused the same way. Legacy
`axe tap --id touchpad` in the bottom tile printed success at (516.0, 145.5), above the window, and
the pad logged no touch. An agent coordinate tap at the window's origin plus the frame's centre
landed on the element in the bottom tile, the right tile and Settings, as did a legacy
`axe tap -x -y`. `describe-ui --point` takes screen points and returns window-relative frames. A tap
on a window not in front raised it and reached the app only on the next tap. With two app windows
open, every agent capture read Settings, and `--expected-pid` with the probe's pid answered
`processChanged`, until Settings was terminated.

### Q3: a cancelled press (`q3-cancelled-press.md`)

iPad Pro 13-inch (M5), the probe filling the screen. A `UIButton` counted its control events, a
SwiftUI `Button` its fires, a `UISwitch` its changes. A second `axe touch --down` at another point
raised the `UIButton`'s `touchDragExit` and left `touchDown` alone: it moves the same touch. Down on
the control, down off it and up there ended in `touchUpOutside` with no fire; down off and back on
before the release fired it. The SwiftUI `Button` fired in neither case. `axe drag --hold 0.5`
gave the same results in one command. A stock Settings row did not navigate after a release off it.
The probe's switch toggled on 2 of 2 releases off it, and Settings' "Show Math Results" switch on 6
of 6, released inside, outside, after a sideways drag and after another app came to the front.
`touchCancel` stayed 0 throughout. While a touch was held, `describe-ui --agent` failed with
`observationFailed` and `axe button home` with "Another AXe command is using the simulator. Try
again when it finishes."; `describe-ui --point` and `axe screenshot` worked. `axe touch` prints
nothing on success.

### Q4: values that read `nan` (`q4-nan-values.md`)

PangoMetronome's `Tempo` element, a SwiftUI view with `.accessibilityValue("120 BPM, Allegro")` and
`.accessibilityAdjustableAction`, read `nan` through agent rows, `--read-ref` and legacy
`describe-ui --point` (`AXSlider`, `AXValue "nan"`). XCUITest on its own iPhone 17 read its value as
"120 BPM, …", then "121 BPM, …", and passed. In the probe, every SwiftUI element with the adjustable
action read `nan`, with each value string tried and with none, and the same element without it read
its string. A stock SwiftUI `Slider` read 0.5, a `UISlider` 50.0, and UIKit adjustable views their
strings. Whether AXe or the accessibility translation under it makes the `nan` was not established.

### Q5: a pressed state by screenshot diff (`q5-pressed-state-while-held.md`)

iPad Pro 13-inch (M5), 2 px per pt, diffed with the investigation's `tools/pngdiff`. Two resting
screenshots were identical. Held, the probe's `UIButton` changed every pixel of a text-free strip by
at most 18 levels (none by 64 or more), and its SwiftUI `Button` by at most 45. A Settings row's
highlight changed 97 % of its rectangle by up to 46 levels; the rest of the page differed by at most
2 levels, and with the touch moved off the row the row matched rest. A Settings switch's glass knob
drew 13 pt past its frame's right edge and 18 pt below it. After each release the crop matched rest
again. A whole-image diff also caught the status-bar clock.

### Q6: the lock's wait (`q6-sim-lock.md`)

Read in the lock script, `scripts/sim-lock.sh`: a run starts only with a free slot (at most
3 runs, and beside another run 90 s after the last start) and at least 50 % idle CPU over one second, "even when no other
run holds a slot". A waiter writes to stderr `sim-lock: waiting for a simulator run slot: <reason>;
running now:` and each holder's full command, then `sim-lock: still waiting after <N>s: <reason>`
every 300 s, and `sim-lock: gave up after <N>s: <reason>` before exit 75 at 3600 s. The reasons are
`all N run slots are held`, `a run started less than 90s ago`, `the CPU is X% idle and a run needs
50%` and `the CPU's idle percentage cannot be measured`. Observed: on a scratch lock file nobody held,
with the threshold at 101 %, the lock waited for the CPU alone and exited 75. Three real waits in
background mode began `the CPU is 25% idle`, `a run started less than 90s ago` and `the CPU is 0%
idle`; two of them went on past 300 s. In background mode the wait lines open the task's output
file, the holders' commands take 15 to 30 lines, and the `UDID` line follows them; the first reason
can differ from a later one. Outside the investigations, another session reported a wait of 9 min
4 s with no run holding a slot; no log of it is in any of their evidence folders.

### Q7: Safari's web content (`q7-safari-web-content.md`)

iPhone 17, a loaded page in Safari. Agent captures in the reading, full and navigation views held
the same 11 rows, Safari's chrome and one `WebView` row, and `"textCount":0`; the legacy tree had
none of the page's labels. `describe-ui --point` returned page elements (role, label, frame) from
the web content process, whose pid differs from Safari's. An agent selector tap on a page link
returned `targetMissing`, "The agent selector matches no native target."; an agent coordinate tap at
the link's centre opened it. Safari's controls (Back, Page Menu, Page Zoom) had refs and ref taps
worked. `axe screenshot` held the rendered page.

### Q8: screenshot colour (`q8-screenshot-colour.md`)

iPhone 17, six SwiftUI `Color(.sRGB, …)` squares, `xcrun simctl io <udid> screenshot --type=png` and
`axe screenshot` taken back to back, both 1206x2622 px and both carrying the same 3144-byte ICC
profile, "sRGB IEC61966-2.1". Read over the middle 120x120 pt of each square, every square was one
colour in both files. Red, green, blue, gray #808080 and white matched the literal in both. The
accent #E8590C read #E8590C from simctl and #FB4B00 from AXe, which is the literal's bytes read as
Display P3 and converted to sRGB. Positions and sizes matched. Only one colour off the gray axis and
the primaries was tried, in light mode, on the iPhone only.

### Q9: `scripts/pixelprobe.swift` (`q9-pixelprobe-tool.md`)

The tool beside `SKILL.md` is the investigation's `tools/pixelprobe.swift`, with its options' values
checked. Validated: the Q8 squares read back as their literals over 100 % of 129,600 pixels;
`contrast 8A8A8E FFFFFF` gave 3.44:1, as worked by hand (3.435) and by independent Python (3.4389),
and black on white 21.00:1; `ink` on a simctl screenshot of Settings read the subtitle as #8A8A8E on
#FFFFFF, 3.44:1, and the "General" label as #000000 on #FFFFFF, 21.00:1; `regions` found the drawn
squares to 0.01 pt. The two-region `contrast` form over a text region compared the background with
itself (1.00:1). `regions` matched the AXe PNG's shifted accent with `--tol` 25, the one value the
note tried; #FB4B00 differs from #E8590C by 19 in its largest channel, so 19 is the least that
matches, as a review run found (18 gave no match). Not
covered: a dark-mode screenshot, a Display P3 PNG, a very large image's speed.
`scripts/tests/test_ios_simulator_pixelprobe.py` checks the tool on a PNG it writes.

### Q12: accessibility frames against drawn frames (`q12-frames.md`)

iPhone 17, the probe's `layout` screen. Drawn frames from `regions` on a simctl screenshot, equal to
the app's logged layout frames to 0.01 pt; accessibility frames from legacy `describe-ui`. In points:

| Item | Drawn | Accessibility frame | Difference |
|---|---|---|---|
| Button, 100x40 fill in a label with 30 pt clear padding | x151 y157.33 100x40 | x121 y127.33 160x100 | the frame holds the padding |
| `accessibilityHidden` 120x60 view | x141 y247.33 120x60 | legacy: an unlabelled `Group`; agent: no row | no agent row |
| 30x30 button | x186 y327.33 30x30 | the same | none |
| Text, 6 pt padded background, `.offset(x:60)` | background x227.67 y377.33 66.67x32.33 | x233.67 y383.33 54.67x20.33 | follows the offset, leaves out the background |
| 200x40 view, `.scaleEffect(0.5)` | x151 y439.67 100x20 | the same | none |
| Colour square with a 1 pt stroke | 148.67 square | 151 square | the frame holds the stroke's outer half |

Taps up to 3 pt left of and 2.3 pt above the padded button's frame fired it; 9 pt out did not.
Agent rows in the navigation and reading views carry no frames. Not covered: gradients, images,
touching areas of one colour, UIKit, rotation, text sizes, scrolled content.

### Q16: knowing a screen has been drawn (`q16-wait-until-drawn.md`)

iPhone 17, a probe screen that showed a spinner, drew "Ready" 2.0 s after a launch or a tap, then
"Late" 1.0 s after that, logging each draw. Two trials of each mode, launch and tap: four runs per
method, so the screenshot and sleep failures rest on two trials per mode. Load averages around the
runs: 106, 73 and 126.

| Method | Result |
|---|---|
| Poll agent reads for "Ready" | 0.05 to 0.14 s after "Ready", "Late" not yet drawn in 4 of 4 |
| Poll agent reads for "Late", the element drawn last | 0.04 to 0.62 s after "Late", correct in 4 of 4, in 5 to 13 reads |
| `--since-screen-hash` until unchanged | wrong in 4 of 4: after a launch between the stages, after a tap 0.7 to 1.4 s before "Ready" while the spinner showed |
| Two equal simctl screenshots | the "Ready" screen in 3 of 4 runs, about 0.5 s per screenshot |
| Sleep 3 s, then screenshot | after a launch, 0.01 s before "Late" in 2 of 2; after a tap, correct in 2 of 2 |

An agent read took about 0.3 to 0.8 s. Not covered: animations that never settle, longer delays,
UIKit apps, apps whose tree updates after their pixels.

### Q17: the startup command's output (`q17-startup-output.md`)

Two background startups under the lock in the skill's form. With `bootstatus` writing to the task
output, the file held about 100 lines: the lock's wait message on lines 1 and 2, the `UDID` line on
line 3, then about 90 lines of boot progress. With `bootstatus "$u" -b > <file> 2>&1`, the task
output held the `UDID` line and the command's own lines, 3 in all, exit 0, and the boot log's 102
lines were in the file. The completion notice carried the exit code and the command, not the UDID.
Not covered: a run that exits 75 or 124.

### Q21: accessibility text sizes (`q21-text-size.md`)

iPhone 17, the app launched once and left running; each `axe settings set --text-size` exited 0 and
took effect within the 2 s the sweep waited, with no relaunch. The accessibility sizes:

| `--text-size` | Apple name | `preferredContentSizeCategory` | SwiftUI `dynamicTypeSize` |
|---|---|---|---|
| `accessibility-medium` | AX1 | `UICTContentSizeCategoryAccessibilityM` | `accessibility1` |
| `accessibility-large` | AX2 | `…AccessibilityL` | `accessibility2` |
| `accessibility-extra-large` | AX3 | `…AccessibilityXL` | `accessibility3` |
| `accessibility-extra-extra-large` | AX4 | `…AccessibilityXXL` | `accessibility4` |
| `accessibility-extra-extra-extra-large` | AX5 | `…AccessibilityXXXL` | `accessibility5` |

The seven standard sizes, `extra-small` to `extra-extra-extra-large`, mapped to XS to XXXL the same
way, and `large` restored the default. Not covered: the shortest settle time, apps that cache fonts
at launch, the iPad and the Duo.

### Q23: swipes (`q23-swipe.md`)

iPhone 17, a 400 pt tall scroll view of 44 pt rows, whose content offset the app logged. Agent
`swipe --agent --ref <scroll view> --direction up --distance D`, each from a fresh capture:

| `--distance` | 0.1 | 0.25 | 0.5 | 0.75 | 1.0 |
|---|---|---|---|---|---|
| Content moved (pt) | 18 | 60 | 130, 130, 130 | 200 | 270 |

Down moved the same amounts back, about 280×D−10 pt. The legacy coordinate swipe had momentum: a
200 pt finger path moved 330 pt, 100 pt moved 90, 360 pt moved 565, and 200 pt with `--duration 0.3`
moved 560. With `--agent`, `--until-label` was refused with `invalidArguments`, "--until-id and
--until-label need plain input, without --agent or selected input.", and `--max-swipes` alone with
"--max-swipes needs --until-id or --until-label.", no input sent. Legacy `--until-label` reached its
row after 5 scrolls with `--max-swipes 20`, about 5 s a scroll, and failed with `--max-swipes 3`.
Not covered: horizontal and nested scrolls, UIKit tables.

### Q26: the two iOS 27.2 runtimes (`q26-runtimes.md`)

`xcrun simctl list runtimes` printed each with its build and identifier: `iOS 27.2 (27.2 - 24B91016s)
- com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4` and `iOS 27.2 (27.2 - 24B8117) -
com.apple.CoreSimulator.SimRuntime.iOS-27-2`. `list runtimes -j` listed 63 supported device types
for `iOS-27-2`, none the Duo, and one, `com.apple.CoreSimulator.SimDeviceType.iPhone-Duo`, for
`iOS-27-2-iPhone19-4`, as for `iOS-27-1`. `xcrun simctl list devices` headed both groups
`-- iOS 27.2 --`; `list devices -j` keyed them by identifier.

### Q32: installing another build on one simulator (`q32-reinstall.md`)

One iPhone 17, `logs/q32-run.log`. The probe was ad-hoc signed, with no team id and an
application-groups entitlement (`00-environment.md`). Launched with `-write YES`, it wrote two UserDefaults keys,
files in `Documents/`, `Library/Caches/` and `tmp/`, a keychain generic-password item with no access
group, and a file and a suite key in the app group `group.com.example.iosgaps3`; each launch read them
back. The builds: A, 1.0 (1); B, 2.0 (2); B', 1.0 (1) with B's code; C, another bundle id with the
same app group.

| Step | Defaults and files | Keychain item | App group | Data container |
|---|---|---|---|---|
| Install B over A, then A over B (a downgrade), then B' over A | kept | kept | kept | a new path each time: `F2777A0A…`, `478E4AE4…`, `0D51E7E6…`, `18BC8076…` |
| Uninstall, C still installed, then install A | gone | kept (`state-written-by-B`) | kept | deleted by the uninstall; a new one |
| Uninstall both, then install B | gone | kept (`state-written-by-A`) | deleted, and a new, empty one (`19FFCF60…`) | a new one |

Installing B ended the running A: its pid 923 was gone from the host and from `launchctl list`, and
the next launch got pid 1684. Every install exited 0, and B' ran its new code at an unchanged
version. `-lakey fromarg` read `fromarg` in that launch with nothing stored, and the next launch
read it absent; `-counter 99` over a stored 7 read 99 in that launch and 7 in the next. C had its own
container, none of A's defaults or files, no keychain item (`ERR-25300`), and A's app group file and
suite key. Not covered: a reinstall of the identical build, which every install here changed in
binary or version; a keychain access group shared between bundle ids, a real team id and signed
entitlements, `simctl erase`, extensions, any other device or runtime.

### Q33: the home indicator in simctl screenshots (`q33-home-indicator.md`)

A white, static UIKit probe, launched with `-hide none`, `uikit` (`prefersHomeIndicatorAutoHidden`),
`swiftui` (`persistentSystemOverlays(.hidden)`) or `both`, captured with
`xcrun simctl io <udid> screenshot --type=png`. Pixel rows from the investigation's
`tools/rowscan.swift`. Two series:

- **Bursts**, on an iPhone 17 and an iPad (A16): 12 captures after each of five launches, 120 in
  all, per-capture verdicts in `logs/q33-burst-rowscan.txt` (this revision's re-read of the PNGs)
  and times in `logs/q33b-<device>/run.log`. The indicator was in 8 of the iPhone's 60 and 6 of the
  iPad's 60; 6 were launch-transition frames. The latest capture with it began 1.54 s after
  `simctl launch` started (1.36 s after it returned); every capture begun 2.0 s or later lacked it,
  in all four modes.
- **Main series**, on an iPhone 17 (portrait and landscape), iPhone 17e, iPhone SE (3rd generation)
  and iPad (A16) (portrait and landscape): 31 captures each, before and after `axe tap`, `axe swipe`,
  `describe-ui`, a 25 s idle wait and relaunches (`logs/q33-<device>/analysis.txt` and `run.log`).
  The indicator was only in captures begun within 1.09 s of a launch starting, and in none after
  input. The SE has a home button and never showed one.

| Device, screenshot | Indicator rows (px), columns | Other bottom mark |
|---|---|---|
| iPhone 17 portrait, 1206x2622 at 3x | 2583..2597, x 387..818 | none |
| iPhone 17 landscape, 2622x1206 | 1167..1181, x 974..1648 | none |
| iPhone 17e portrait, 1170x2532 at 3x | 2493..2507, x 377..793 | none |
| iPad (A16) portrait, 1640x2360 at 2x | 2334..2344, x 547..1092 | a mark, 2306..2351, x 1586..1631 |
| iPad (A16) landscape, 2360x1640 | inside rows 1586..1631, from x 865 (merged with the mark) | a mark, 1586..1631, x 2306..2351 |

The iPad's other mark, which the investigation read as the window's resize grip (nothing in the logs
identifies it), was in every clean `none` and `swiftui` capture and in no clean `uikit` or `both`
one; early `uikit` and `both` captures with the indicator had it too
(`uikit-1795669719.88-01`, `-02`, `both-1795669763.33-02`).
`xcrun simctl status_bar <udid> list` showed the override's fields (time, data network, Wi-Fi,
cellular, operator, battery), none for the indicator. The investigation's note says to stop when two
consecutive captures are identical; consecutive burst captures held the indicator together, so this
revision does not use that test. The note's burst times and the "+6 s" of its c02 were wrong and
are corrected in its own `Correction` section. Not covered: a return from the background, a
shown keyboard, a held touch, a screen that is not static, other runtimes and iPads, the iPhone
17e's bursts and landscape (its indicator rests on one capture, c18), and whether the 2 s depends
on load.

### Q34: the status bar strip (`q34-status-bar-strip.md`)

Q33's probe and simulators. UIKit's figures from the probe's own report
(`logs/q33-<device>/report-none.json`), the frame of its "TOP" label, pinned to
`safeAreaLayoutGuide.topAnchor`, from legacy `describe-ui` (`logs/q33-<device>/describe-ui.json`),
and the status bar's drawn rows from `logs/q33-pixel-extents.txt`. In points:

| Device, screen | Safe-area top inset | `statusBarFrame` height | "TOP" frame y | Status bar content rows |
|---|---|---|---|---|
| iPhone 17, 402x874 | 62 | 54 | 62.0 | 25.7 to 39.0 (px 77..117) |
| iPhone 17e, 390x844 | 47 | 47 | 47 | 19.0 to 32.3 (px 57..97) |
| iPhone SE (3rd generation), 375x667 | 20 | 20 | 20 | 3.5 to 15.0 (px 7..30) |
| iPad (A16), 820x1180 | 32 | 32 | 32 | 9.5 to 23.0 (px 19..46) |
| iPad (A16) landscape, 1180x820 | 32 | 32 | 32 | the same |
| iPhone 17 landscape, 874x402 | 0 (sides 62, bottom 20) | 0 | 0 | none |

The legacy tree's application element spans the whole screen and holds no status bar element.
`axe describe-ui --point` inside the strip reached the system's own elements
(`logs/q33b-<device>/point-y*.json`): on the iPhone 17, "Cellular" (frame y 25.67, height 13) at
(200,5) and "Dynamic Island, Empty" (y 14, height 36.67) at (200,20) and (200,40); on the iPad, an
`AXStaticText` labelled "ShotApp" with frame y 0, height 32, at (200,5) and (200,20). Below the
strip on an empty screen, y 61 and 63 on the iPhone and 40, 61 and 63 on the iPad answered "No
translation object returned for simulator." So on the iPhone no element spans the 62 pt.
Not covered: other iPhones and iPads, a taller in-call or hotspot status bar, text sizes, apps
without an element pinned to the safe area's top, apps whose topmost elements are drawn under the
status bar (their frame y is 0), and a tiled or floating iPad window, where `describe-ui`'s frame y
is relative to the window while a screenshot crop is relative to the screen; the app filled the
screen in every run.

### Reported by another session's drive (2026-11-25)

A session driving another app reported these from its own drive; no log of them is in any of the three
evidence folders, and no investigation measured them.

- `screenHash` changed on a screen that was not moving, so the session compared labels instead.
- Refs about 60 s old were refused with `snapshotMissing`. The agent captures of Q12 carried
  `"expiresInSeconds":59.99…` (`logs/q12-describe-agent-full.json` in the second folder); `axe --help`,
  `axe describe-ui --help` and `axe tap --help` state no lifetime.

## Gap investigations of 2026-12-05

Investigations of gaps sessions reported in this skill, with Xcode 27.2 (27B52), `xctrace` 27.2, AXe
2.0.4 and macOS 27.2.1 (26B131), on `com.apple.CoreSimulator.SimRuntime.iOS-27-2` (build 24B8117).

- **The metronome session's**, 2026-12-04 to 2026-12-05, raw notes, disassembly, a probe app and logs
  in `2026-12-04-metronome-sim-gaps/` (`README.md`, `gap1/`, `gap2/`,
  `udids.txt`). An iPad mini (A20 Pro) and an iPhone 17, each created and deleted by the run. Q36 and
  Q37 rest on it, and on Q1.
- **The xctrace run's**, 2026-12-05, raw logs, traces, scripts and the scratch app in
  `2026-12-05-ios-xctrace-recipe/` (`README.md`). Three iPhone 17s, two created
  under `sim-lock.sh` and one by the simulators plugin's broker (`drive start`), an iPad mini (A20
  Pro) and an iPhone Duo by the broker, each deleted by the run; the scratch app
  `com.pangoscale.scratchapp`. The 1-minute load average read 130 to 432 on 12 cores at the nine
  readings taken; its source was not measured.
- **The allocations run's**, 2026-12-05, raw logs, exports, traces, tools and the probe app in `2026-12-05-ios-allocations-trace/` (`README.md`). One iPhone 17, created under `sim-lock.sh` and deleted by the run, and a host build of the same probe. Q39 rests on it.

### Q35: Instruments traces on a simulator (`README.md` of the xctrace run's folder)

The scratch app, a SwiftUI app built as Release, logged through `Logger` and drew a signpost interval
of a 100 ms sleep every 500 ms. `xcodebuild -project ScratchApp.xcodeproj -scheme ScratchApp
-configuration Release -destination 'generic/platform=iOS Simulator' -derivedDataPath <dir> build`
exited 0 and made `Build/Products/Release-iphonesimulator/ScratchApp.app` (`01-build-release.log`).
`xcrun simctl launch <udid> com.pangoscale.scratchapp` printed `com.pangoscale.scratchapp: 40648`, and
`com.pangoscale.scratchapp: 18632` and `com.pangoscale.scratchapp: 92972` on the second and third
iPhones. Each record below named the simulator with `--device <udid>`, the app with `--attach <pid>`,
and `--no-prompt`:

| Record | Exit | What it did |
|---|---|---|
| `--template Logging --time-limit 10s` | 0 | `export --toc` named platform "iOS Simulator", model "Simulated iPhone 17", end reason "Time limit reached", 10.64 s; tables `os-log`, `os-log-arg`, `os-signpost`, `os-signpost-arg`, `thread-info`, `process-info` |
| `--instrument os_signpost --time-limit 5s` | 0 | the log says "Blank template and os_signpost Instrument"; tables `os-signpost` and `os-signpost-arg` |
| `--instrument 'Thermal State' --time-limit 5s` | 0 | table `device-thermal-state-intervals` |
| `--template os_signpost`, `--template 'Thermal State'` | 33 | "Cannot find template matching name: os_signpost", and the same for `Thermal State`: `xctrace list templates` has neither, `xctrace list instruments` has both |
| `--template 'Activity Monitor' --time-limit 5s` | 2 | "Activity monitoring service not available on this device." twice, then "Recording failed with errors" and a trace; its `export --toc` exited 0 and named platform "macOS", model "Mac mini" and `<all-processes/>`, and its `activity-monitor-system` table had no rows |
| `--template 'Power Profiler' --time-limit 5s` | 2 | "The Power Profiler instrument is not supported on the Simulator." and "This device does not support Location energy tracing."; its `export --toc` exited 10 with "Export failed: Trace is malformed - run data is missing." |

The second iPhone gave the same exits and messages for Activity Monitor (platform "macOS"), Power
Profiler (export 10), `--template os_signpost` and `--instrument os_signpost`, and a 10 s Logging
record that exited 0 (platform "iOS Simulator"). `--attach ScratchApp`, by name, recorded a 3 s
Logging trace with exit 0.

- **The first record on each of the three fresh simulators exited 21** within seconds, with
  `Cannot find process for provided pid: <pid>`, while the app ran (`ps` and `launchctl list` showed
  it). On the first iPhone the rerun at once printed `Starting recording with the Logging template…`
  and nothing more, never the `Ctrl-C to stop the recording` line, for over 4 minutes, with `xctrace`,
  DTServiceHub and the simulator's `com.apple.instruments.deviceservice` idle (`sample` of it in
  `22-L-xctrace-hung.sample.txt`); the harness stopped it, and the next record, five minutes later,
  worked. On the second iPhone the rerun 17 s after the failure ended worked, and a third record
  there, 57 s after that, exited 21 again after 16 s, with a SIGINT sent 12 s in and no `Starting
  recording` line. On the third iPhone the rerun at once worked. Of the 16 records of Logging, Time
  Profiler or an instrument, 11 recorded, 4 exited 21 and 1 hung.
- **A record ends 5 to 18 s after its time limit.** At 1-minute load averages of 224 to 381 a 10 s
  Logging record took 27.7 s from the command to its exit; `/usr/bin/time -l` gave the `xctrace`
  process tree 2.77 s of user and 0.72 s of system CPU and 504 MB at its peak, and the simulator's
  `com.apple.instruments.deviceservice` used 2.14 s of CPU more (`ps` before and after). A 10 s Time
  Profiler record, at 323 to 270, took 19.3 s, 2.93 s, 0.56 s, 520 MB and 0.96 s. A 10 s Logging
  record took 15 s on the second iPhone and 17 s on the third.
- **The `os-signpost` table of the Logging record held 20 `tick` intervals of a 100 ms sleep**: 100.4
  to 106.7 ms, median 103.5 ms (`52-L-tick-durations.txt`), at a 1-minute load average of 202.
- **A SIGINT ended a running record and kept its trace**: sent to the recorder, started with `&`, 8 s
  after its `Ctrl-C to stop the recording` line, it exited 0 after `Stopping recording...`, and
  `export --toc` gave end reason "User pressed Stop", 9.05 s, time limit "1 minute". On the third
  iPhone a loop that waited 20 s for a record of a 300 s limit and then sent SIGINT got exit 0 and
  "User pressed Stop" at 18.32 s (`block-run-3/`).

Not covered: why the first record fails and why one hung, SIGINT on a record that hung, a Debug build,
templates other than Logging and Time Profiler, `--launch` (Q39), `--all-processes`, a physical device, and
an idle Mac (the load average read 130 or more every time it was read).

### Q36: the narrowest iPad window on iPadOS 26 and later (`README.md` of the metronome session's folder, `gap1/`)

The metronome session read the minimum window width from the 27.2 runtime's SpringBoard, disassembled
in `gap1/springboard-*.s` from `-[SBSwitcherWindowingSettings windowingConfigurationForContainerBounds:…]`:
`containerWidth > 1920 ? 414 : (isFlexibleWindowingEnabled ? 375 : 320)`, with a minimum height of
486. `isFlexibleWindowingEnabled` is true in Windowed Apps and Stage Manager and false in Full Screen
Apps, which has no side-by-side window, Slide Over or Split View. A `prototypingMinimumWindowWidth`
above 0 overrides the result, from an internal prototyping setting whose default is 0 and which no
`defaults` key, `simctl` option or public API sets. The 320 pt widths of Slide Over and Split View
belong to iPadOS 18 and earlier, as a developer's post of 2025-10-11 says; `simctl runtime list` shows
26.5, 27.1 and 27.2, so no runtime with them is installed, and whether Xcode 27.2 accepts one was not
checked.

The xctrace run measured it on an iPad mini (A20 Pro), 756x1158 pt, in Windowed Apps, with the scratch
app, which prints its horizontal size class. Each Application frame is from `axe describe-ui --udid
<udid>` after the step; the taps' points are screen points read from a screenshot (`80-` to `100-` in
the folder):

| Step | Application frame | Size class the app printed |
|---|---|---|
| Launch | `{{0, 0}, {756, 1158}}` | regular |
| `axe drag --start-x 738 --start-y 1140 --end-x 200 --end-y 300 --duration 1.0`, from the bottom-right corner grabber | `{{0, 0}, {375, 486}}` | compact |
| A tap on the three dots at the window's top-left, which became the red, yellow and green buttons, then a tap on the green one | `{{0, 0}, {756, 1158}}`; the window grew to fill the screen and no menu opened | regular |
| The drag again, a tap on the dots, then `axe tap -x 296 -y 311 --hold 1.2` on the green button | a menu of Move & Resize, Fill & Arrange and Enter Slide Over | |
| A tap on Enter Slide Over | `{{0, 0}, {375, 979}}` | compact |
| In Slide Over, a tap on the dots, then on the green button | `{{0, 0}, {756, 1158}}` | regular |

The metronome session dragged Slide Over's grip: the height went from 979 to 676 and the width stayed
375. Q1 has the floor on two more iPad types, thirds and halves, and compact width at 375 and 511 pt;
a window of 320 pt, narrower, is compact too, which was not measured. Not covered: a window at 320 pt
or at a width from 321 to 374 pt, which no route here makes; layout that depends on width at 320 pt
(fixed-width rows, `ViewThatFits`, `GeometryReader` and `containerRelativeFrame` breakpoints,
truncation, adaptive grid columns); the Application frame on another iPad type; an iPadOS 18 runtime.

### Q37: a thumb-sized press (`README.md` of the metronome session's folder, `gap2/`)

The metronome session's reading of the 27.2 shared cache and its measurements, on an iPad mini (A20
Pro) and an iPhone 17, with its probe app (`probe-src/`, `gap2/tap-grid-summary.txt`,
`gap2/tap-grid-iphone17-summary.txt`), whose `-forceRadius R` overwrote the UITouch's major radius
before delivery:

- AXe's taps arrived with `majorRadius=20.0` and `majorRadiusTolerance=5.0` on both devices.
- SwiftUI reads `-[UITouch majorRadius]` and hit-tests the touch as a cloud of points
  (`UIKitGestureRecognizer.convert(touches:with:)`, `ViewResponder.hitTest(globalPoint:radius:…)`):
  the centre alone for a radius of 1 or less, otherwise rings at steps of max(r/6, 4) pt, at most 5.
  UIKit hit-tests the touch's point with `-[UIView hitTest:withEvent:]` and reads the radius only when
  that finds no view.
- The lone SwiftUI `Button` (56x56 pt, empty space to its right) fired for taps this far outside its
  frame: at radius 0.5, 0 pt; at 10, 7 pt; at 13, 16, 20, 29, 45 and 61, 11 pt, and 12 pt was the first
  miss. So the radius is capped upstream, between 12 and 16; the cap's site was not found.
- In a row of a `Button` (a stepper) and an `onTapGesture` area (a ring) 14 pt apart, taps 1 to 6 pt
  outside the button fired the stepper and taps from 7 pt on fired the ring, for radii 10 to 61; at 0.5
  nothing fired.
- A UIKit `UIButton` fired only inside its bounds: 1 pt outside, the touch went to `_UIHostingView` and
  nothing fired.
- The iPhone 17 gave the same results for the default radius, 0.5 and 45.

The xctrace run cross-checked the reach in its scratch app: `Button("Tap me")` with
`.buttonStyle(.borderedProminent)`, 79.5x34.5 pt, in a full-screen window on the iPad mini, with AXe's
own radius. Each tap at the frame's vertical centre 11, 12, 13, 14 and 15 pt beyond its right edge added
one to the label's count, and taps 16, 17, 18, 19, 20, 22 and 24 pt beyond added none
(`101-P-ipad-swiftui-button-reach.txt`, `102-P-ipad-swiftui-button-reach-far.txt`). So how far a SwiftUI
`Button` reaches differs by control: 11 pt for the probe's, 15 pt for this one. Not covered: a
radius under about 13 pt, such as a light fingertip; the release and a drag off the control at any
radius; `contentShape` and padding on custom controls; a UIKit control that overrides
`point(inside:with:)`. AXe sets no radius, so a smaller one needs a test-only hook in the app that
overwrites the UITouch's radius, as `-forceRadius` did.

### Q38: screenshots of the iPhone Duo (`README.md` of the xctrace run's folder, `140-` to `145-`)

A Duo, device type `com.apple.CoreSimulator.SimDeviceType.iPhone-Duo`, created by the simulators
plugin's broker (`drive start`) on `com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4` (build
24B91016s), booted to the home screen, with AXe 2.0.4. The rows ran in order in `duo-check.sh`
(`142-P-duo-check.log`); each size is the PNG's pixel size from `sips`:

| After | Command | Exit | What it gave |
|---|---|---|---|
| Boot; `axe hinge read`: `Hinge 0°, closed` | `xcrun simctl io <udid> screenshot --type=png <file>` | 22 | `Cannot choose between 2 displays. Specify one with --display:`, then `--display=3  LCD-1 (primary-1) 2007x2853` and `--display=1  LCD (primary) 1398x2034`, then `Invalid argument` |
| Closed | `--display=1` | 0 | 1398x2034, the home screen |
| Closed | `--display=3` | 0 | 2007x2853, all black |
| `axe hinge set open`: `Hinge 180°, open (was 0°)` | | | `Active  inner  951×669 pt @3x  landscape`, `id 3` |
| Open | no `--display` | 22 | the same listing |
| Open | `--display=3` | 0 | 2853x2007, the home screen |
| Open | `--display=1` | 0 | 2034x1398, all black |
| `axe rotate left` | | | `Active  inner  669×951 pt @3x  portrait`, `id 3` |
| Open, rotated left | no `--display`; `--display=3` | 22; 0 | the same listing; 2007x2853 |
| `axe rotate right` | `--display=3` | 0 | 2853x2007 |

So the larger display, 3, was the inner screen and the smaller, 1, the cover screen, each live in its
own pose; the other one screenshots black with exit 0: `pixelprobe.swift dominant` over each whole PNG
found one colour, #000000, in the two black ones and over 100,000 colours in each of the other four
(`145-duo-png-dominant-colours.txt`). A tuner session reported the same exit, message, listing and
sizes on its own Duo, and M6's `hinge set open` on its Duo named the active inner screen
`id 3`. `xcrun simctl list runtimes -j` (`144-duo-runtimes.txt`) lists the Duo device type for
`iOS-27-1` (24A94425) and `iOS-27-2-iPhone19-4` (24B91016s), not for `iOS-26-5` (23F77) or `iOS-27-2`
(24B8117); F3 has the Duo on `iOS-27-1` taking no input. Not covered: whether the numbers hold after
the Duo reboots or on another build, `axe screenshot` on the Duo, and the cover screen in landscape.

### Q39: Allocations tables on a simulator (`README.md` of the allocations run's folder)

The probe is an iOS app with no UI, built as Release with `xcodebuild -project AllocProbe.xcodeproj -scheme AllocProbe -configuration Release -destination 'generic/platform=iOS Simulator' build` (`01-build-release.log`). It starts two named threads: `alloc-worker` appends a 1 KiB `[UInt8]` to an array every 2 ms and empties the array above 256 items, and `quiet-worker` only sleeps. The device was an iPhone 17 on iOS 27.2, created, booted and installed under `sim-lock.sh` (`02-create-boot-install.log`), and deleted after the runs. Each record had a 10 s time limit.

| Record | Result |
|---|---|
| `--template Allocations`, attached to the app's pid (`09`) | Statistics and Allocations List: no rows (`v1-xpath-allocations-statistics.xml` and `v1-xpath-allocations-list.xml`, 148 bytes each) |
| `--template Allocations --launch -- <installed .app>` (`28`) | Allocations List: 1025 rows |
| the same, with `--env MallocStackLogging=1` (`30`) | List: 586 rows. Statistics "All Heap & Anonymous VM": count-persistent 586, count-transient 5253, count-total 5839, count-events 11088 |
| `--launch -- <host build of the app>` (`36`), run from the installed copy | List: 924 rows |
| `--instrument Allocations --attach <pid>`, with `MallocStackLogging=1` (`38`) | Statistics: no rows (`v5-xpath-statistics.xml`) |

Every record saved its trace. Each TOC shows `exit(0)`, end reason "Time limit reached" and 10.4 to 10.7 s. The TOC has no allocation table: the Allocations track has two details, Statistics and Allocations List, and the rows come from XPath.

Every row of the 586-row V4 list is `live="true"`, and that count equals the Statistics' count-persistent. Each row has a backtrace. In V4 (`47`), the 178 rows whose backtrace contains `allocLoop` all carry one `thread-id`, and no row has a `quietLoop` frame. V3 and V6 give 256 and 155 such rows on one `thread-id` (`63`, `64`).

On the simulator, `malloc_history` and `leaks` refused the app's pid with "Process exists but has not fully started -- dyld has initialized but libSystem has not" (`42`, `44`, `50`, `52`). On the host, the probe built for macOS gave `malloc_history` reports with its `allocLoop` stacks and a `leaks` report (`60` to `62`).

The host's Allocations records did not finish. `--launch` (`18`) and `--attach` (`20`) stopped after "Starting recording"; each was killed after a 70 s wait and an interrupt, and their exports failed with "Document Missing Template Error" (`c1-toc.xml`, `c2-toc.xml`). A Time Profiler record on the host saved and exported (`23`, `c3-toc.xml`).

Not covered: a Debug build; the instrument form with no environment variable; `DYLD_INSERT_LIBRARIES`; a Leaks record with leaked blocks (`v7-xpath-leaks-detail.xml` has no rows); a host Allocations control; freed allocations (the export held none).

### Q40: the microphone grant and a WAV input in a UI test run

One `xcodebuild test -only-testing:` run of a UI test that launches the scratch app with a WAV in place of the microphone, on a simulator the run created and deleted (an iPhone simulator on the iOS 27.2 runtime). The test takes its paths from `TEST_RUNNER_` variables, passes them to the app in `launchEnvironment`, polls for the app's report, prints each line as `AUDIO_FILE:`, and asserts `microphone_permission=granted` and `frequency_hz` within 2 Hz of 440.

- **Granted, the grant before `xcodebuild`:** `AUDIO_FILE: frequency_hz=440.00`, `AUDIO_FILE: microphone_permission=granted`, `** TEST SUCCEEDED **`. The grant came before the install that the same `xcodebuild` made, and it held at the app's first launch.
- **No grant, a fresh simulator:** `AUDIO_FILE: frequency_hz=440.00`, `AUDIO_FILE: microphone_permission=undetermined`, then the assertion on `granted` failed and `** TEST FAILED **`. A fresh simulator reads `undetermined` without the grant, not `denied`.
- **Granted, a silent WAV:** `AUDIO_FILE: error=fewer than two rising zero crossings`, the assertion that no error is reported and the frequency assertion failed (two failures), and `** TEST FAILED **`.
- The `TEST_RUNNER_` paths were absolute paths on the Mac. The app read the WAV from its path and wrote its report to the output path, which the test read back; no file was copied into the app's container.

## Limits

From M6, 2026-11-18 and 2026-11-19. There were eight runs with Xcode 27.2 (27B52), AXe 2.0.4, an
iPhone 17 on `com.apple.CoreSimulator.SimRuntime.iOS-27-2` and an iPhone Duo on
`com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4`. Runs 1 to 4 are `run-20261118-223716`,
`-224823`, `-225642` and `-230420`; runs 5 to 8 are `run-20261119-010326` (harness at
`13a7f6e`), `run-20261119-011506` (at `e43a2db`), `run-20261119-014225` (at `a70ab9d`) and
`run-20261119-022503` (at `98e9f20`). The block above is run 8, the first whose harness waits,
after each launch or `openurl`, for a capture whose `pid` is the app's. Raw logs for all eight runs
are in `2026-11-18-ios-simulator-measurements/`. The Mac was heavily loaded
throughout: across the runs the 1-minute load average was 3.45 to 869 on 12 cores, with CPU idle 0
to 81 %. In every run the load rose within about a minute of that run's own simulator boot. Run 5
also overlapped another session's UI test. The harness records no per-process CPU, so the source of
the load was not measured. Timings on an idle Mac may be shorter.

- **`simctl openurl` returns before Safari is in front.** The capture right after it still showed
  Settings in runs 1, 3, 4, 5, 6 and 7. In run 7 that capture's pid was 92014 (Settings) and
  Safari's was 93677; a capture 2.8 s later had Safari's pid (4.1 s in run 6, 3.2 s in run 4,
  3.4 s in run 5). In run 8 the capture right after it had Settings' pid 52001; the next read
  answered `observationFailed` after 8.2 s, and the one after that, about 12 s after `openurl`,
  had Safari's pid 53036.
  In run 3, a capture 10.8 s later showed Safari with example.com loaded. After `openurl`, capture again until Safari is in front, and never act
  on the first capture.
- **Safari's captures carry no application row.** None of the 15 Safari captures in runs 1 and 2
  had one, and Settings' root captures on iOS 27.2 usually lack it too. To tell which app is in
  front, compare the capture's `pid` with the app's pid from
  `xcrun simctl spawn <udid> launchctl list`.
- **`devicectl device orientation set` has no effect on the iPhone Duo.** It exits 0 and prints
  `New Device Orientation: landscapeLeft`, yet in runs 2 to 8 `capture.screen` stayed
  `[3, 951, 669, 90]` and `axe displays` kept reporting landscape. In run 1 the capture after it
  failed. In run 8, Safari was verified in front first (a capture with Safari's pid 53921, after
  one with Settings' pid 53734), and the three captures before, between and after the two
  commands all had Safari's pid and stayed `[3, 951, 669, 90]`. In runs 1 to 7 Safari was not
  always in front for these captures (see `simctl launch` below), except in run 3, whose three
  captures were Safari's and also stayed `[3, 951, 669, 90]`. `axe rotate left` and `right` took
  effect in all eight runs.
  On the plain iPhone, `orientation set landscapeLeft` took effect with Safari in front, as
  rotation 270.
- **`devicectl device appResize start` refuses the unfolded Duo in its default landscape:**
  `Failed to initialize resizable app session … The device is not in a valid orientation to start
  a resizable app session. Rotate the device to portrait, then try again.` (error 24001, all eight
  runs). After `axe rotate left` (portrait) it started a session. `appResize set --preferred-size
  800x600` exited 0 with `Actual size: 800.0x600.0`, and `start` printed `Scene state updated:
  size=800.0x600.0` (runs 2 to 8). `appResize observe` printed only `• Resizing in progress` and no
  size, so it cannot show the size `set` asked for. Read the size from `set`'s reply or from
  `start`'s output instead. SIGINT ended every `start` and `observe` the harness ran, except a
  refused `start`, which exited by itself; none was left running.
- **`axe rotate right` failed after an appResize session on the Duo:** `The rotation did not
  complete. The request may have reached the simulator; it was not repeated.` (runs 2 to 8).
- **On the unfolded Duo, Settings' split view cannot tell its root apart, so the General cycle is
  not run there.** Settings shows its sidebar and the General pane side by side, and every capture
  of it holds the same rows, refs aside: the sidebar's buttons (`General`, `Accessibility`,
  `Search`, `About` and the rest), the `other` rows `Settings` and `Sidebar`, and the General
  pane's `other` rows `General`, `com.apple.settings.general.featureDescription` and its
  description. Sidebar buttons carry no value, so nothing marks the selected row, and no capture
  has a back control. The screen Settings
  launches onto and the screen a tap on `General` opens are the same screen, so no capture can
  show the root, and a cycle that passed on one would show only that nothing navigated. In run 8
  the three Duo captures of Settings, each taken once its `pid` was Settings', recorded as the
  facts `duo settings capture at start`, `duo settings capture before appResize` and `… (after
  axe rotate left)` (snapshots `71ABA525…`, `FC9C85FB…` and `CA9B09B2…`, all at `capture.screen`
  `[3, 951, 669, 90]`), list the same 24 labels, as run 7's three did (`D3B2E6E4…`, `157EE622…`
  and `653B1EA3…`). In runs 1 to 6 every Duo capture of Settings held the same rows (run 6: the
  `describe-ui` replies on the Duo's UDID from 01:18:39 to 01:19:38 in `commands.jsonl`, and its
  five `root-not-reached` events). The Duo rows' cycle cells record this limit. Whether AXe can
  still navigate Settings after a Duo command is unmeasured; the Safari captures the rotation
  oracles read show only that AXe still reads the Duo.
- **`simctl launch` can return before the app it launched is in front.** In run 7, after
  `orientation set portrait` with Safari in front, `simctl launch <udid> com.apple.Preferences`
  exited 0 printing pid 92014, yet the capture 0.4 s later still had Safari's pid 93677 and rows.
  That capture has no back control, so the root check failed and that command's General cycle
  never tapped General (its cycle cell: `FAILED`). In run 6 the same step reached the root. On the
  Duo, the capture after `simctl launch <udid> com.apple.mobilesafari` still showed Settings in
  runs 1, 2, 4, 5, 6 and 7; the capture after `orientation set landscapeLeft` did too in runs 4
  and 7, and so did the one after `portrait` in run 7. In run 8, whose harness captures until the
  `pid` is the launched app's, `openurl` and Safari's `simctl launch` on the iPhone and Safari's
  first `simctl launch` on the Duo each needed a second capture, whose `pid` was Safari's; all 24
  waits found the app in front. Before
  acting after a launch, capture until the capture's `pid` is the launched app's.
- **On iOS 27.2, the capture a navigation tap returns is often mid-transition.** In run 6, the
  capture returned by a tap on General listed `About` in 4 of 9 cycles. In 6 cycles that capture
  had no back control, 3 of them captures that listed `About`, and one `describe-ui` after it
  showed `About` in all 6. The back tap's own capture was verified as the root in all 9 back taps.
  In run 7 it listed `About` in 4 of the 8 cycles that tapped General, it had no back control in
  6, and one `describe-ui` after it showed `About` in all 8; the back tap's capture was the root in
  all 8. In run 8 it listed `About` in 3 of 10 cycles and had no back control in all 10; the
  `describe-ui` after it showed `About` in all 10, and the back tap's capture was the root in all
  10. Earlier runs were similar (`About` in 2 to 5 of 9). In run 4 one General tap exited 0
  with no capture (`postActionRefreshFailed`, and the reply's `nextSteps` said to run
  `describe-ui`), and one back tap's capture was mid-transition, listing only `BackButton`, the
  search field, `Dictate` and `Settings`. In M9 (2026-11-25, its block above) the capture a tap on
  General returned had no back control in all 62 round trips, 22 spaced and 40 burst; the capture
  read after it had one in all 62, and the back tap's capture was the root in all 62.
  Do as AXe's bundled `SKILL.md` Step 8 says: when the returned capture is missing or not what you
  expected, run `describe-ui` before the next action.
- **A tap can be refused before any input is sent.** In run 5, the tap on General right after the
  text size was set back exited 1 after 18.9 s with `displayChanged` and outcome
  `failedBeforeInput`: `nothing was sent. Act again from a current capture.` Capture again and send
  the tap again; it was never sent, so it is not a replay.
- **`describe-ui` answers `observationFailed` right after `simctl launch`.** This happened with
  Settings in run 1 and on the Duo after `orientation set`. In run 8 it answered five reads: one after
  Settings' launch on the iPhone, two in a row after Settings' launch on the Duo, one after
  `openurl`, and one after Safari's launch on the Duo. Run
  `describe-ui` again, as the error says.

From M9, 2026-11-25 (its block above holds the run, its load and its raw logs):

- **The device set's resident memory is a sum over its processes, not what the simulator costs.**
  The harness sums the `ps` resident size of `launchd_sim`, its descendants and the hid-broker. At
  minute 1 that set held 325 processes summing to 47082 MB; at minute 40 it held 362 summing to
  52114 MB. A page that several processes map is counted once for each of them, and the harness
  did not measure the footprint, so neither figure is the memory the simulator holds.

From the AXe trial (`2026-11-18-axe-trial/README.md`, § Findings and
§ Results):

- **F1.** Legacy `tap --label` on an element that is in the tree but covered reports success and
  taps whatever covers it: with Settings in search mode, `tap --label General` opened Privacy &
  Security. Agent mode refuses the same selector as `targetAmbiguous`.
- **F2.** `--input-mode selected` refuses every input on `iOS-26-5` and `iOS-27-2`: `The input was
  refused. No input was sent.`
- **F3.** The iPhone Duo on `com.apple.CoreSimulator.SimRuntime.iOS-27-1` takes no input, no
  screenshot and no hinge change (`The hinge could not be read or set.`). The Duo takes input only
  on `com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4`.
- **F4.** An adjustable SwiftUI element with a string value reads its value as `nan`
  (PangoMetronome's `Tempo`).
- **F5.** A legacy tap straight after a legacy swipe can land on content that is still moving.
  Agent-mode swipes slow to rest before lift-off and return the settled screen (AXe's bundled
  `agent-reference.md`, § Agent mode workflow).
- **The broker's lifetime.** Input commands leave a detached `axe hid-broker` per simulator
  (parent pid 1), which exits by itself 30 to 60 s after the last command; its socket and lock
  files stay in `$TMPDIR/axe-hid-502` (check 6).
- **The US keyboard layout.** `type` sends the US keyboard layout only, and fails on any other
  character before typing anything (AXe's bundled `SKILL.md`, Step 5, and `agent-reference.md`).

From AXe's tracker (the 2026-11-18 skill survey, `2026-11-18-skill-survey/README.md`):

- **AXe issue #76.** `describe-ui` can restart `testmanagerd` in its simulator, which ends any
  XCUITest run on the same device. Never drive a simulator with AXe while an XCUITest run uses it.

From the gap investigations of 2026-11-25 (§ Gap investigations of 2026-11-25 holds each one's
conditions, numbers and evidence):

- **The lock waits for idle CPU with no slot held** (Q6), and under outside load for minutes: a
  another session reported 9 min 4 s with no holder.
- **No iPad window is narrower than 375 pt, and Display Zoom stops AXe's input** (Q1, on two iPad
  types for the floor, the Pro 13-inch M5 on iOS 27.2 and the mini 5th generation on iOS 26.5, and
  on the Pro only for Display Zoom). On iPadOS 26 and later 375 pt is SpringBoard's minimum in
  Windowed Apps and Stage Manager, and 320 pt only in Full Screen Apps (Q36).
- **In a window not at the screen's origin, `displayChanged` and `targetCovered` do not mean what
  they say, and legacy selector taps hit the wrong place with exit 0** (Q2).
- **A second `touch --down` moves the touch; a `UISwitch` toggles on any release; `touchCancel`
  never arrives; the tree cannot be read while a touch is held** (Q3).
- **Every SwiftUI element with an adjustable action reads `nan` through AXe**, whatever its value
  (Q4); XCUITest reads the value.
- **A pressed state shows only in a screenshot diff, and a threshold of 64 levels misses it** (Q5).
- **Web content is one opaque `WebView` row**; selector taps on it return `targetMissing` (Q7).
- **`axe screenshot` shifts colours off the gray axis and the primaries, under an sRGB profile
  like simctl's** (Q8). One colour off the gray axis and the primaries was tried, in light mode, on
  one iPhone 17.
- **Accessibility frames differ from drawn frames, and agent rows carry none** (Q12).
- **An unchanged screen hash, two equal screenshots and a fixed sleep each misjudged a staged draw**
  (Q16, two trials per mode), and another session saw the hash change on a still screen.
- **Agent `--distance 1` moves about two thirds of the area; the until options are legacy only** (Q23).
- **`xcrun simctl list devices` heads both iOS 27.2 groups alike** (Q26).
- **Installing over an app keeps its data, keychain and app group, ends it if running, and moves its
  data container; an uninstall leaves its keychain items** (Q32, one iPhone 17).
- **The home indicator is in simctl screenshots begun within about 1.5 s of a launch and no app
  setting keeps it out; on the iPad (A16), a mark the investigation read as a window resize grip is
  in every later one unless the app sets `prefersHomeIndicatorAutoHidden`** (Q33, an iPhone 17,
  iPhone 17e and iPad (A16), on a static screen).
- **The status bar strip is the safe area's top inset, 8 pt taller than `statusBarFrame` on an
  iPhone 17, and no AXe element spans it there** (Q34, four device types).

From the gap investigations of 2026-12-05 (§ Gap investigations of 2026-12-05 holds each one's
conditions, numbers and evidence):

- **Activity Monitor and Power Profiler do not record on a simulator**: Activity Monitor records the
  Mac, and Power Profiler's trace cannot be exported (Q35, two iPhone 17s).
- **`os_signpost` and `Thermal State` are instruments, not templates**, and the first `xctrace
  record` on a fresh simulator exited 21 while the app ran, three times in three; one rerun hung
  (Q35).
- **Every AXe touch carries a radius of 20 pt, which SwiftUI hit-tests as a cloud capped near 12 to
  16 pt: a `Button` fires outside its frame, by a distance that differs by control, and UIKit's does
  not** (Q37, an iPad mini (A20 Pro) and an iPhone 17 for the radius; the reach on the iPad only).
- **On the iPhone Duo `simctl io screenshot` exits 22 and needs `--display`; the larger display, 3 on
  the two Duos seen, is the inner screen, and the other screenshots all black with exit 0** (Q38).
