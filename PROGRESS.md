# Perch progress

A simple to-do list of everything this project needs, kept up to date as the work goes.
Statuses: Not Started, In Progress, Completed. The completion time is recorded when a task is marked done.

Updated 2026-12-23 19:46 · 58 completed · 0 in progress · 1 not started

## To do

| # | Task | Status | Completed |
|---|------|--------|-----------|

## Connection and security

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 1 | Pairing over free public meeting servers (MQTT) | Completed | 2026-12-19 15:01 |
| 2 | Password check that never sends the password (CPace) | Completed | 2026-12-19 15:01 |
| 3 | Encrypted channel and lockout after wrong passwords | Completed | 2026-12-19 15:01 |

## Windows app

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 4 | Screen sharing over WebRTC with sound and monitor switching | Completed | 2026-12-19 15:01 |
| 5 | Mouse, keyboard and shortcut control of the desk | Completed | 2026-12-19 15:01 |
| 6 | Clipboard sharing and file sending | Completed | 2026-12-19 15:01 |
| 7 | Home window: this desk, reach another desk, recent desks | Completed | 2026-12-19 15:01 |
| 8 | Settings: access, visitor permissions, own password, servers | Completed | 2026-12-19 15:01 |
| 9 | Viewer window with toolbar and full screen | Completed | 2026-12-19 15:01 |
| 10 | Tray icon, on-desk session notice, start with Windows, keep awake | Completed | 2026-12-19 15:01 |

## Design

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 11 | Logo, app icon and tray icon | Completed | 2026-12-19 15:01 |
| 12 | Interface design in light and dark, polish pass | Completed | 2026-12-19 15:01 |

## Testing

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 13 | Unit tests for pairing, encryption and lockout (12 tests) | Completed | 2026-12-19 15:01 |
| 14 | End-to-end self-test: two apps and a phone page on this PC (10 checks) | Completed | 2026-12-19 15:01 |
| 15 | Self-test over the public meeting servers | Completed | 2026-12-19 15:01 |
| 16 | Self-test of the packaged app | Completed | 2026-12-19 15:01 |

## Release

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 17 | Windows installer and portable app | Completed | 2026-12-19 15:06 |
| 18 | README and licence | Completed | 2026-12-19 15:06 |

## Android app

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 19 | Phone page: touch control, soft keyboard, zoom | Completed | 2026-12-19 15:01 |
| 20 | Android project (native shell, icon, build script) | Completed | 2026-12-19 15:01 |
| 21 | Install the Android build tools and build the APK | Completed | 2026-12-19 19:18 |
| 22 | Try the APK on a real phone | Completed | 2026-12-20 01:33 |
| 23 | Test the APK in an Android emulator | Completed | 2026-12-19 20:25 |
| 24 | Fix what the emulator found: landscape controls panel, back closing keyboard and key row together, password cleared after disconnect | Completed | 2026-12-19 20:25 |
| 25 | Fix phone typing on Android: Backspace then typing, delete-word, long Backspace runs; forward plugged-in keyboard keys and shortcuts | Completed | 2026-12-19 20:25 |
| 26 | Read a settings file saved with a byte-order mark; keep a copy of one that cannot be read | Completed | 2026-12-19 20:25 |
| 27 | Dry-run test desk that logs clicks and keys instead of performing them | Completed | 2026-12-19 20:25 |

## Version 1.1

| # | Task | Status | Completed |
|---|------|--------|-----------|
| 28 | Low-delay tuning: 60 fps capture, instant pointer sends, start at full bitrate, stereo sound, delay shown in the status line | Completed | 2026-12-19 23:41 |
| 29 | Windows shortcuts (Win, Alt+Tab) go to the desk; pointer shape mirrored from the desk | Completed | 2026-12-19 23:41 |
| 30 | Remote file manager: browse, upload, download, rename, delete, new folder | Completed | 2026-12-19 23:41 |
| 31 | Drag and drop between the two PCs; copy and paste files through the clipboard | Completed | 2026-12-19 23:41 |
| 32 | Phone: trackpad mode, on-screen mouse buttons, plugged-in mouse | Completed | 2026-12-19 23:41 |
| 33 | Tests, self-test and packages for version 1.1 | Completed | 2026-12-19 23:44 |
| 34 | Frosted-glass look from the reference images: home, settings and session notice | Completed | 2026-12-19 23:41 |
| 35 | Frosted-glass look: session window and file manager | Completed | 2026-12-19 23:41 |
| 36 | Frosted-glass look: phone page and Android colours | Completed | 2026-12-19 23:41 |
| 37 | New logo (the user's mark, arc in black): in-app mark, window, tray and installer icons, Android launcher icon; version 1.1.1 | Completed | 2026-12-20 00:18 |
| 38 | Fix "no path" when the phone is on another network: paths through a second router, a named reason, relay test, connection log | Completed | 2026-12-20 01:26 |
| 39 | Make sessions work when the phone is on mobile data | Completed | 2026-12-20 03:50 |
| 40 | Get past a carrier that blocks whoever writes to it first (the desk's own door) | Completed | 2026-12-20 02:46 |
| 41 | Keep the door when Windows Firewall blocks the start-up check (one-socket door, failed measurement never kept) | Completed | 2026-12-20 03:31 |
| 42 | Publish the project on GitHub (public, sKittyKat/perch) | Completed | 2026-12-20 03:55 |
| 43 | Smooth motion on every interaction and flowing gradients (1.1.6) | Completed | 2026-12-20 04:32 |
| 44 | Ask again for the path a session used when the browser has not named it yet | Completed | 2026-12-20 04:32 |
| 45 | Make the phone's pointer dot and tap mark small and dot-coloured (1.1.7) | Completed | 2026-12-20 05:09 |
| 46 | Let the whole phone screen work as the trackpad, and make the pointer smaller still (1.1.8) | Completed | 2026-12-20 05:23 |
| 47 | Relay key so any network can reach the desk (1.1.9) | Completed | 2026-12-23 07:14 |
| 48 | Way through the meeting servers when no direct path opens (1.1.9) | Completed | 2026-12-23 08:03 |
| 49 | Port sweep: direct path for a visitor whose network hides its port (1.1.9) | Completed | 2026-12-23 08:03 |
| 50 | Android: many-port opener for the sweep, Fan.java (1.1.9) | Completed | 2026-12-23 08:20 |
| 51 | Build and self-test 1.1.9 for Windows and Android | Completed | 2026-12-23 08:24 |
| 52 | Try 1.1.9 from the phone over mobile data (needs the desk and the phone updated) | Not Started |  |
| 53 | Visitor's app measures its own network, so the sweep is aimed and the log says why (1.1.9) | Completed | 2026-12-23 08:03 |
| 54 | Start through the meeting servers at once, keep trying direct, move the running session up when a path opens (1.1.9) | Completed | 2026-12-23 08:20 |
| 55 | Fix: the meeting-server transport stopped listening when any listener was removed | Completed | 2026-12-23 08:20 |
| 56 | Install 1.1.9 on the desk PC (over 1.1.6) | Completed | 2026-12-23 18:22 |
| 57 | Publish 1.1.9 on GitHub (push and release) | Completed | 2026-12-23 18:35 |
| 58 | Fix 1.1.9: pointer, keys and files stayed on the meeting servers when the direct path opened during the start (1.1.10) | Completed | 2026-12-23 19:44 |
| 59 | Publish 1.1.10 on GitHub (push and release) | Completed | 2026-12-23 19:46 |