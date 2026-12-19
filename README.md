# Perch

Free remote desktop for your own PC. Perch shows a 9-digit ID and a password on the PC you
want to reach; type them into Perch on another PC or on an Android phone and you see that
screen and can use its mouse and keyboard. No account, no subscription, no server of ours in
the middle.

![The Perch home window](design/screens/home.png)

## Use it

### On the PC you want to reach

1. Download `Perch-Setup-1.1.8.exe` (installs for your Windows user) or
   `Perch-Portable-1.1.8.exe` (runs without installing) from the
   [latest release](https://github.com/sKittyKat/perch/releases/latest) and run it.
   If you built Perch yourself, both are in `dist/`.
   The files are not code-signed, so Windows shows "Windows protected your PC" the first
   time: choose **More info**, then **Run anyway**.
2. Perch opens on **Desks**. The large number on the right is this PC's Desk ID, and the
   **Password** card under it holds the password. That is all the other device needs.
   **Connected now** lists who is connected, with an **End** button for each. Closing the
   window leaves Perch in the tray, still reachable; right-click the tray icon to quit.

### From another PC

Install Perch there too. In the left column, type the other PC's Desk ID next to this PC's
name and the password below it, and press **Connect**. Desks you have used appear as tiles
under **Recent desks**: a teal tile has its password saved and opens with one click, a coral
tile asks for the password, and the bin on a tile forgets it.

The top bar of the session window has:

| Button | What it does |
|---|---|
| Screen | Switch between that PC's monitors (Ctrl+Alt+Shift+S goes to the next one) |
| Picture | Fastest response, Balanced, Sharpest picture or Data saver |
| Keys | Start menu, Alt+Tab, Win+D, Task Manager, Alt+F4, Win+R, Print screen, type your clipboard, lock that desk |
| Files | The file manager (Ctrl+Alt+Shift+E); see below |
| Sound | Hear that PC's sound |
| Full screen | Fills the screen (Ctrl+Alt+Shift+F); move the pointer to the top edge for the bar |
| Disconnect | Ends the session |

**Keyboard and mouse.** While the session window is in front, everything you type goes to
the other PC, including the Windows key, Alt+Tab, Alt+F4 and Ctrl+Esc. All mouse buttons,
the wheel and sideways scrolling are passed on, and the pointer takes the shape it has on
the other PC. The status line at the right of the bar shows frames per second, bitrate and
the measured delay.

**Files.** The file manager shows this PC on the left and the other PC on the right. Open
folders on both sides, then double-click a file or drag it across to copy it to the folder
open on the other side. Each side can also make a folder, rename and delete (deleted items
go to that PC's Recycle Bin). You can drop files from Explorer on the session window to send
them, and files copied in Explorer on one PC can be pasted on the other with Ctrl+V. Text
you copy on one PC can be pasted on the other as before. The file manager needs **Files**
and **Use the mouse and keyboard** switched on at the desk; with files on but control off, a
visitor can only send files to `Downloads\Perch`.

### From an Android phone

Download `Perch-Android-1.1.8.apk` from the
[latest release](https://github.com/sKittyKat/perch/releases/latest) on the phone, or copy it
there (USB cable, your cloud drive, a message to yourself), and open it. Android asks once whether the app you opened it with may install
apps, and may add that it does not recognise the developer; allow both. It needs Android 8 or
newer and asks for no permissions beyond network access. Then enter the same ID and password.
If the file is not there yet, see [Build it yourself](#build-it-yourself).

| Touch | On the desk |
|---|---|
| Tap | Left click |
| Long press | Right click |
| Drag | Move the pointer |
| Double-tap, then drag | Hold the left button and drag |
| Two-finger drag | Scroll |
| Pinch | Zoom and pan the picture |

**Controls** (bottom right) opens the keyboard, the special keys, the pointer options, the
monitor list and the picture quality. The back button closes whatever is open; press it twice
to disconnect.

The pointer does not have to follow your finger. Under **Pointer** in Controls:

| Option | How it works |
|---|---|
| Touch | The table above: the pointer goes where the finger is |
| Trackpad | The whole screen is a laptop trackpad, the dark space around the picture included: dragging pushes the pointer from where it is, a tap clicks where the pointer is, and the speed can be Slow, Normal or Fast |
| Mouse buttons | A row of Left, Middle, Right and Hold buttons. Hold keeps the left button down for dragging |
| A real mouse | A mouse plugged into or paired with the phone points directly, with its left, right and middle buttons and its wheel |

Typing goes through the phone's own keyboard, with a row of keys above it for what a phone
keyboard lacks: Ctrl, Alt, Shift and Win (tap one, then the key it goes with), Esc, Tab, the
arrows, Del, Home, End, Page Up, Page Down and a few F-keys. A keyboard plugged into or paired
with the phone works as well, including shortcuts such as Ctrl+C.

### Reaching the PC while you are away

Open **Settings** on that PC before you leave (the four pills on the left jump to each group):

- **Start with Windows** so Perch is running again after a restart (installed version only).
- **Keep this PC awake** (on by default) so it does not go to sleep while it accepts
  connections. The screen can still switch off.
- **Your own password** if you want one that does not change; the password on the Desks tab
  keeps working alongside it.
- Leave Windows signed in. Perch cannot get past the Windows sign-in screen (see
  [Limits](#limits)), so do not let the PC lock itself while you are away.

## What keeps it private

- **The password never leaves either device.** The two sides prove to each other that they
  know it with a password-authenticated key exchange (CPace over ristretto255, after scrypt
  hashing). Someone who records every message learns nothing they can use to try passwords
  offline; the only way to guess is to ask the desk, one attempt at a time.
- **Guessing is slowed down.** Five wrong passwords within five minutes make the desk refuse
  everyone for a minute, doubling up to fifteen minutes.
- **Everything after the handshake is encrypted end to end.** The setup messages travel
  through AES-256-GCM with keys from the handshake, and the picture, sound, input, clipboard
  and files travel over WebRTC (DTLS-SRTP), whose certificates are checked through that same
  encrypted channel. The meeting servers below only ever carry ciphertext.
- **The person at the desk stays in charge.** A notice stays on top of the desk's screen for
  as long as anyone is connected, with an **End session** button. Settings can require a click
  on **Allow** for every connection, make visitors watch-only, switch off clipboard or files,
  and change the password after every session.
- **Nothing is stored elsewhere.** Settings and remembered desks live in your Windows profile;
  saved passwords are protected with Windows' own data protection. On the phone, a password
  you choose to remember is kept in the app's private storage, so use that only on a phone
  with a screen lock.

## How two devices find each other

There is no Perch server. To meet, the two apps pass a few short messages through free public
MQTT brokers (`broker.emqx.io`, `broker.hivemq.com`, `test.mosquitto.org`); every message goes
to all of them, so one being down does not matter. Once they have met, the session runs
directly between the two devices and the brokers are no longer involved.

Those brokers are public test services run by other companies, with no promise of being up.
If you would rather not depend on them, run your own broker (Mosquitto with WebSockets, for
example) and put its `wss://` address under **Settings → Network → Meeting servers** on the PC
and under **Meeting servers** on the phone. Both sides must use the same list.

## When there is no direct path

A session runs straight between the two devices. Perch finds that path in these cases:

- **Both on the same network**, by cable or Wi-Fi.
- **One of them behind a second router on that network**, such as a Wi-Fi router or mesh box
  plugged into the main router and handing out its own addresses. The PC cannot see through
  that router, so Perch also knocks on each device near the PC at the visitor's port; the one
  that is the visitor's router lets the session through. Perch only does this when both
  sides reach the internet through the same address; a visitor from elsewhere never causes a
  packet to another device on your network.
- **On different networks**, such as a phone on mobile data reaching a PC at home, as long as
  neither network gives every connection a different outside address. Most home connections
  do not; some mobile carriers and office networks do.

On different networks the order matters. Many internet providers put several customers
behind one address, and some of those networks change a device's outside port when the other
side writes to it first, so the two sides miss each other. The desk therefore measures its
own network (when it comes online, and again when the PC's network changes) and, if it is of
that kind, has to be the one that writes first; if it is not, it lets the visitor write
first, in case the visitor's network is. The measurement asks one of a few public
address-echo (STUN) servers run by phone-service companies to answer from a second address;
like any server you reach, they see the PC's public address and nothing else.

Some networks are stricter still: a mobile carrier may block an address for good once it has
written to a phone unasked. If the desk's network needs the desk to write first and the
visitor's needs the visitor to, both must go first. For that the desk opens a **door of its
own**: a port the app holds itself. It sends the visitor's address a packet that is allowed
only a few hops, enough to pass the PC's own routers (which note that the desk has written
there) and then die on the way, long before the visitor's network. The visitor is then told
the door's address and writes to it; its own network sees it writing first, the PC's routers
let it in, and only then does the desk answer. The door passes the session's packets on
unchanged, still encrypted end to end. The desk uses it whenever its network is of the kind
that moves its outside port; how many hops the opening packet needs is part of the
measurement above. Only a network that gives every connection a different outside port is
beyond it, and needs a relay.

The opening packets leave from the door's own port, so to Windows Firewall what the visitor
sends is a reply like any other: Perch needs no firewall permission for this and Windows does
not ask for one. If the number of hops could not be measured (no server answered in time), the
desk does not settle for that: it measures again when the next visitor calls. When a desk did
have to go without its door, the connection log says so and why.

It finds none when the two devices are kept apart on purpose (a guest Wi-Fi, or "client
isolation" switched on in the router), when both sit behind separate routers that share one
internet connection, or when a network changes its outside address per connection. Perch then
says which of these it was, on the visitor's screen and in the desk's log
(**Settings → Network → Connection log**, a text file kept on the PC only). The log also
says which side wrote first, what kind of network the desk found itself on, and how often it
wrote to the visitor's outside address and heard back.

The cure for all of them is a relay: a server both sides can reach, which passes the
traffic on. Traffic through a relay is still encrypted end to end, so the relay sees only who
talks to whom and how much. Perch has no relay of its own, and the free public ones that
needed no account have closed. You can use any TURN service (several, such as Metered, have a
free plan at the time of writing) or run [coturn](https://github.com/coturn/coturn) on a
server of your own. Enter its address, user and password under
**Settings → Network → Relay server** on the desk being reached, press **Test**, and visitors
pick it up automatically. A relay that listens on port 443 also gets through networks that
block everything else.

## Limits

- **Windows sign-in screen and "Do you want to allow…" prompts.** Windows shows these on a
  protected desktop that ordinary apps can neither see nor type into. A locked PC cannot be
  unlocked through Perch, and a permission prompt has to be answered at the PC.
- **Ctrl+Alt+Del and Win+L** always act on the PC you are sitting at; Windows does not let an
  app take them. Use **Keys** for Task Manager and **Lock that desk**.
- **The file manager and copy and paste of files** work between two Windows PCs. The phone
  app has neither.
- **The other PC's pointer is drawn in the picture as well**, so on a slow connection you can
  see it trail slightly behind your own.
- **One look.** Perch is light on every device and does not follow Windows' dark mode.
- **Apps running as administrator** ignore Perch's mouse and keyboard unless Perch itself was
  started with "Run as administrator".
- **The desk side is Windows only.** The Android app connects to a desk; it cannot be one.
- **Up to four visitors** can be connected to one desk at a time.
- **Not code-signed**, so Windows and Android warn before the first install.
- **The Android app has not been tried on a physical phone.** Version 1.0 was tested in an
  Android 15 emulator: it connected over the public brokers, showed the desk, survived
  rotation, and sent taps, long presses, drags, on-screen typing and keyboard shortcuts
  correctly. Two-finger scroll, pinch and double-tap-drag could not be exercised there, and a
  plugged-in keyboard was only simulated. What version 1.1 added to the phone (the new look,
  trackpad mode, the mouse buttons, a plugged-in mouse) was tested with the phone page running
  on a PC, not in the emulator or on a phone.

## Build it yourself

You need [Node.js](https://nodejs.org) 20 or newer.

```powershell
npm install
npm start            # run the app from source
npm test             # 85 unit tests: handshake, encryption, lockout, pairing, phone typing, files, paths, network check, the desk's door
npm run selftest     # starts a desk, a visitor and the phone page on this PC and checks them
npm run dist         # dist/Perch-Setup-<version>.exe and dist/Perch-Portable-<version>.exe
```

npm 11 no longer runs install scripts by default; if `npm start` says Electron is not
installed, run `node node_modules/electron/install.js` once.

`npm run selftest` runs twenty-five checks: the desk comes online, a wrong password is refused,
the right one opens a session, video arrives, the pointer lands where the visitor aimed, the
delay is measured, sound arrives, a file arrives intact, the file manager browses, copies both
ways, renames and deletes, switching monitors changes the picture, a Windows shortcut reaches
the desk, the phone page connects at the same time, a visitor behind a second router is reached
through that router and the path is written to the log, the side whose network needs it writes
first, a desk that must write first names its outside address only afterwards, a whole session
(picture included) passes through the desk's own door and is logged as such, and the phone's touch, trackpad, button
and mouse modes click where they should. The desk in this test only reports the clicks and
keys it is asked for and performs none of them. `node scripts/selftest.mjs --live` uses the
public brokers instead of a private one, `--exe=<path to Perch.exe>` tests a packaged build,
`--shots` saves a picture of every screen to `design/screens`, and `--clipboard` adds two
checks that copy a sample file through the real clipboard (it puts your clipboard's text
back afterwards; do not run it while the clipboard holds something else you need).

### The Android app

```powershell
npm run build:android
```

This needs a Java kit, Gradle and the Android SDK. The script lists what is missing and asks
before downloading anything (about 720 MB in all: Eclipse Temurin JDK 17 from adoptium.net,
Gradle 8.9 from services.gradle.org, and the Android SDK from dl.google.com, which comes with
Google's licence terms for you to accept). They unpack to about 900 MB in `~/.perch-build`, and
Gradle keeps about 350 MB of its own downloads in `~/.gradle`. Nothing else on the PC changes,
and both folders can be deleted afterwards. An existing JDK 17–22 or Android
SDK is used instead. The result is `dist/Perch-Android-<version>.apk`.

The first build also makes a signing key, `android/perch-release.jks`. Keep it: Android only
installs an update over an app signed with the same key.

With the phone plugged in and USB debugging allowed, `node scripts/build-android.mjs --install`
puts the app on it. You can also open the `android` folder in Android Studio after
`npm run build:ui`.

To try the app without a phone, Google's emulator runs it on the PC. It is a separate, large
download through the SDK's `sdkmanager` (`emulator` and one `system-images` package): about
4.5 GB on disk, plus about 4 GB for each virtual phone. A desk started for such a test with
`PERCH_TEST=1` and `PERCH_TEST_INPUT=dry` in its environment only reports the clicks and keys
it is asked for, on lines starting with `PERCH`, and performs none of them, so tapping around
on the virtual phone does not click in your real windows.

## What is where

| Folder | Contents |
|---|---|
| `src/shared` | Pairing, handshake and encrypted channel; used by the PC app and the phone page alike |
| `src/main` | The Windows app: windows, tray, hosting, mouse and keyboard through `SendInput`, the file manager's desk side, the clipboard and shortcut hooks |
| `src/ui` | The pages: home, session window and file manager, capture worker, on-desk notice, phone page, one stylesheet, one icon set |
| `android` | The Android app: one screen that holds the phone page |
| `scripts` | UI build, self-test, Android build |
| `test` | Unit tests |
| `design` | Logo sources and screenshots |

## Licence

MIT; see [LICENSE](LICENSE). Perch builds on Electron, mqtt.js, koffi, the @noble
cryptography libraries and the Lexend typeface (SIL Open Font License).
