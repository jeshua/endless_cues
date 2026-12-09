# The hardware run

What to do when the owner says **"run the hardware tests"**: the audio interface and the USB DMX interface, tried on
this computer by Claude, through the engine's own measuring and through the app's window. The owner does one thing
by hand: pulls a cable and plugs it back when asked. Everything else is yours.

Done on a Mac and on the Windows 10 PC on 2026-12-09, with the same MOTU M6 and Enttec DMX USB Pro (results:
[native-qa.md](native-qa.md), "On a real interface" and "On Windows"; spec 14 section 9b, runs 1 and 2; spec 19, "Its
latency"). Next: Linux.

## Before

1. The show's app is not running (Windows: `tasklist /FI "IMAGENAME eq Endless Cues.exe"`; Mac:
   `pgrep -fl "Endless Cues.app/Contents/MacOS"`). If it is, stop and say so.
2. `git pull`, `npm ci` if `package-lock.json` changed, `npm run native` (the release `ec-audio`), `npm test`.
3. Find the devices' names as this computer has them. The engine names an input or output as cpal does; a wrong name
   is refused with "there is no input named …". On Windows MOTU's driver splits the M6 into stereo devices ("Out
   1-2", "Out 3-4") and has a digital **Loopback** input (what goes to outputs 1–2, heard digitally). On Windows
   the Enttec is a COM port (FTDI's Virtual COM Port driver; Device Manager ▸ Ports, or
   `Get-CimInstance Win32_SerialPort`). Windows 10 did not install FTDI's driver by itself (the Pro was "DMX USB PRO"
   with error 28): Windows Update has it, as an optional driver update.
4. Ask the owner how the M6 is cabled. A cable from an output to an input needs the M6's main volume all the way up (at
   half, no click is found: a click is found above a fifth of its own level). Its digital Loopback input needs no
   cable and no knob.

Keep every result (the JSON each command prints) in the session's scratchpad; the write-up quotes them.

## Audio

From the repo. `<out>` is the M6's output device holding outputs 1–2, `<in>` the input that hears them (Loopback, or
the input the cable is in, `--channel` its number on that device).

| What | Command | Expect |
|---|---|---|
| The input quiet first (no feedback) | `ec-audio listen --input <in> --record quiet.wav` (stops when its stdin closes) | its channels near the noise floor |
| GO to output and the round trip, native | `ec-audio measure --device <out> --loopback <in> --clicks 100 --buffer N`, N = 256, 128, 64 | `loopback_found` 100, `xruns` 0; `loopback_minus_estimate_ms` small and steady (Mac: −0.27) |
| The same, Web Audio | `npx electron test/native-qa/webaudio.js latency --device <out> --clicks 100 --db -40 --loopback` (the `--device` is matched against Chromium's label: check it opened the M6; on Windows add `--input <in>` and `--wait 200`, the round trip being about 110 ms) | nearly every click found |
| The mic rig's latency, native | `ec-audio measure --device <out> --mic-loopback <in> --channel K --clicks 100 --buffer N` | `mic_found` 100 (Mac: 28 / 16.5 / 12 ms at 256 / 128 / 64) |
| What leaves the engine, to the sample (digital loopback only) | `cargo run --release --manifest-path native/Cargo.toml --example qa -- truth --device <out> --input <in> --loop-s 30 --stream-s 60` | the recording equal to the capture |
| How many inputs Chromium gives | a scratch Electron script: `getUserMedia` on the M6 with `channelCount: { ideal: 6 }`, then the track's `getSettings().channelCount` and each channel's peak | Mac gave 2 of 6 |

`ec-audio` is `native/target/release/ec-audio` (`.exe` on Windows). Windows gives WASAPI 512-frame buffers on the M6
whatever is asked: say what `device_buffer_frames` reports, not what was asked.

## USB DMX, through the window

The window is driven with `bin/ec-user.ts` (its commands: `node bin/ec-user.js` with no arguments). `--hardware`
gives the session this computer's sound output, MIDI and serial ports, as a person's copy has them:

```bash
node bin/ec-user.js <session dir> start --hardware
node bin/ec-user.js <session dir> look        # what is on the window, with each control's position
```

Then [spec 14 section 9b](../specs/14-lighting.md), step by step, by `click`, `choose`, `type` and `key`
(Settings ▸ Integrations ▸ Light ▸ Add a universe ▸ USB; an instrument; Send DMX on; Lights is Shift+Ctrl+D on
Windows). Without a fixture, what reached the interface is read from outside the app: on the Mac the operating
system's count of bytes written to the port (`lsof -o`: a Pro message for a universe of one instrument is 518 bytes,
one per level change, none at rest). Windows has no `lsof`, and no other program may open the port while the app
holds it: start the app as `ec-user … start --hardware` does but with `--remote-debugging-port`, and wrap
`WritableStreamDefaultWriter.prototype.write` in the audio window to count what is written (again after each restart).
Do not `look` during a fade you are timing: each `look` holds the main process about half a second. With the app closed, the Pro answering its "get widget
parameters" request (on Windows, PowerShell's `System.IO.Ports.SerialPort`) (label 3: `7E 03 02 00 00 00 E7`; the answer starts `7E 03 05 00`) shows it was left well.

For step 7, tell the owner exactly when to pull the cable and when to plug it back, and watch the row meanwhile (a
loop of `look` every second, written to a file).

`ec-user … stop` at the end; then remove the session folder.

## After

1. Write it up as the Mac run was: a section in [native-qa.md](native-qa.md) for the audio, "Run 2" under spec 14
   section 9b for DMX, spec 19 for the mic rig's numbers, and CLAUDE.md's "Not verified yet" (what is now seen, on
   which platform, and what still is not). Nothing show-specific and no serial numbers: this repo is public.
2. A bug found is fixed with its test, as anywhere; `npm test` and `npm run smoke` before the commit.
3. Commit only the run's own files (the working tree may hold someone else's work), push, and tell the owner the
   numbers, what failed, and what could not be seen.
