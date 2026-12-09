# 14 · Lighting

Two ways a show reaches its lights, and a show may use either or both:

- **A lighting desk runs the lights**, and the cue list calls its cues: a Light cue with a *desk cue number*, fired on the desk by the Lighting desk module ([06 · Control surfaces](06-control-surfaces.md#8-module-lighting-desk)).
- **The app runs the lights itself**: a Light cue with *levels*, faded by the app and sent as DMX over the network (or out of a USB DMX interface, section 8). This document is about that, and ends with the test scripts for both.

**Not yet widely tested on real fixtures.** The packets are built from the published Art-Net 4 and ANSI E1.31 specifications and tested byte by byte and on loopback sockets. Section 9 is the script for trying it on real gear.

## 1. The pieces

```
show.json  settings.light ─▶ core/light/patch.ts     names, fixtures, addresses, groups; what cannot work → problems
                              core/light/fixtures.ts  what a kind of light is: its channels, homes, default parameter
Light cue  levels (text)  ─▶ core/light/commands.ts  "front = 80" → { 'front.intensity': 80 }
cue engine (GO, pause…)   ─▶ core/light/lighting.ts  the glue, and the one timer (40 Hz)
                              core/light/rig.ts       every level now; moves between states; DMX per universe
                              core/light/output.ts    sockets: Art-Net (artnet.ts), sACN (sacn.ts)
```

Everything under `core/light/` is plain Node and tested with `node --test` (`test/light*.test.js`). The host (`app/main/host.ts`) makes one `createLighting`, hands it the engine, gives it `settings.light` whenever the show changes, and passes on Panic, Reset and the `light-…` commands.

## 2. The patch (`settings.light`)

```jsonc
"light": {
  "on": false,                 // Send DMX. Off: levels are kept and shown, nothing is put on the network
  "rate": 40,                  // refreshes a second (1–44)
  "panicBlackout": false,      // Esc also takes the lights out (section 6)
  "universes":   [ { "id": 1, "protocol": "artnet", "address": 0, "host": "" } ],      // "iface": "en0" (optional): the network it leaves by
  "instruments": [ { "name": "front", "fixture": "dimmer", "universe": 1, "address": 1, "note": "" } ],
  "groups":      [ { "name": "wash", "members": ["front", "side L"] } ],
  "fixtures":    [ { "id": "wash7", "name": "Wash 7", "params": [ { "key": "intensity", "bits": 8, "home": 0 }, … ] } ]
}
```

- A **universe**'s `id` is the number instruments name. `address` is the universe as the protocol counts it: an Art-Net port address 0–32767 (Net × 256 + Sub-Net × 16 + Universe), an sACN universe 1–63999. `host` empty means broadcast on every network this computer is on (Art-Net) or the universe's multicast group `239.255.hi.lo` (sACN); with an address, that receiver only.
- An **instrument**'s name is how cues talk about it, compared without case, unique across instruments and groups. Not allowed: `all` and the other command words, anything that reads as a range (`1-3`), characters other than letters, digits, space, `_ ' -`. A number is a fine name. With no universe or address it is "not patched": it has levels and nothing is sent for it.
- A **group** lists instruments or other groups; it is flattened to instruments (a group that contains itself stops there). `all` is every instrument, always.
- It is edited with `show.set` on `settings.light.…` like any setting, so it is undoable, versioned and reviewable. `patch.compile` never throws: two instruments sharing a channel, an address that runs off 512, an unknown fixture, a universe that is not set up, a clashing name are `problems`, shown in Settings ▸ Integrations ▸ Light and in the dashboard, and the instrument concerned is left unpatched.

**Fixtures.** Every level is a percentage, 0–100, whatever the parameter. A parameter takes one channel, or two (coarse then fine) when it is 16-bit, and has a `home`. `intensity` is the default parameter (what `front = 80` sets) and what a blackout removes; a fixture without one uses its first parameter. A fixture of red, green and blue with no dimmer channel (`rgb`, `rgbw`, `rgba`) gets an intensity that is not a channel: it scales the colour channels on the way out, so `all = 0` is dark for every kind of light. Colours are at home at 100 and intensity at 0. Built in: `dimmer`, `rgb`, `rgbw`, `rgba`, `dimmer-rgb`, `dimmer-rgbw`, `mover` (intensity, pan, tilt), `mover-16` (16-bit pan and tilt). A show adds its own as text, one parameter a line in DMX order (`pan 16`, `iris home 100`), kept in `settings.light.fixtures`. There is no manufacturer library and no import of QLab's or GDTF definitions.

## 3. Light commands

One a line, top to bottom, the later line winning. The language follows QLab's so its users can read it.

| Line | Means |
|---|---|
| `front = 80` | an instrument's default parameter |
| `wash = 50`, `all = 0` | each instrument of a group; every instrument |
| `cyc.red = 100` | one parameter (on a group: the members that have it) |
| `cyc.colour = #ff8800` | red, green and blue at once (`color` is read too) |
| `1 - 6 = 75`, `1, 3, front = 75`, `[1 - 3] = 50` | instruments named by numbers as a range; a list |
| `spot.pan = home` | where that parameter rests |
| `front = pass` | drops what earlier lines of this cue said about it |
| `full`, `out` | 100, 0 |
| `# …`, `// …` | a note |

Not read: QLab's `= cue A` (a pull from another cue; reported as an error on that line), `pantilt(x,y)`. A line that cannot be read is reported with its number (`show.problems` gives the cue a warning) and left out; the rest of the cue still runs.

## 4. Light cues

The `light` type (`core/show/cue-types.ts`) has `levels` (the text), `duration` (the fade time, default 3 s), `block` ("Full state"), and the desk's `lightCue` and `follows`. A cue with neither levels nor a desk cue number is an error.

- **Tracking.** A level stays where it was put until something moves it: a cue says only what changes. A cue with **Full state** also sends every parameter it does not name home, so the stage is that cue whatever ran before. There is no "collate previous cues": jumping into the middle of a show gives whatever is live plus that cue, unless it is a full state.
- **The fade** is linear, one time for the whole cue. In the engine it is an entry in `fades` (`light: true`): it shows in Active Cues, an auto-follow waits for it, it pauses and resumes with its cue, and a Stop cue aimed at it (or S) leaves the lights where they have got to. The rig has no clock for it: every refresh, `lighting.step()` reads how far the engine's fade has got. That is why pause, resume and stop need no second timer.
- **Latest takes precedence**, parameter by parameter: a new move takes a parameter from an older one still running.
- **A Fade cue aimed at a Light cue** takes what that cue's text names back home over the Fade's time (To level at −60, the default), or back to the cue's levels (any higher level). It is the Fade's own move, so it too pauses and stops.
- **Light cues are stops** is this computer's switch for desk cues called by a board operator. A cue with levels is always a stop and always runs; with the switch off only its desk number is not fired.

## 5. The dashboard and recording

The **Lights** drawer (⇧⌘D, View ▸ Light Dashboard) sits beside the cue list. It shows every group and instrument at its level (a multi-parameter instrument unfolds; a colour-mixing one shows its colour as a swatch, which is data), takes a command line with an "over N s" time, and has Blackout, Clear (everything home), and Revert (what hands changed goes back to what cues set). A level a hand has moved is drawn in the standby colour until it is recorded: it is in no cue yet.

- **New cue: changes** records only the hand-moved levels (a tracking cue), after the selected cue.
- **New cue: everything** records every level, marked Full state.
- **Update** writes the hand-moved levels into the one Light cue selected: a line that set exactly that level is rewritten in place, anything else is added at the end.

Recording is an edit (`cue.add` / `cue.set` through `core/show/ops.ts`), so it is undoable and locked in Show mode. Host commands: `light-set { text, secs }`, `light-level { name, param, value, secs }`, `light-blackout { on }`, `light-clear { secs }`, `light-revert { secs }`, `light-record { mode: 'changes' | 'all', id?, after? }`, `light-fixture { id?, name, text }`. The pushed state has `light`: instruments with their parameters, groups, `blackout`, `changed`, universes with what was sent, Art-Net nodes heard, patch problems, the fixture list.

Not built: parking, subcontrollers, an audition (blind) tab, undo of dashboard changes, update-originating-cues, MIDI control of the dashboard, a DMX status window, fade curves.

## 6. Panic, Reset, Blackout

- **Panic (Esc) stops light fades where they are and holds the levels. It does not black out.** Esc is the key for sound gone wrong, pressed in a hurry; a stage that goes dark under people who are moving is a hazard that a wrong sound is not. A show that wants Esc to take the lights too sets `settings.light.panicBlackout` (Settings ▸ Integrations ▸ Light ▸ "Esc also takes the lights out"): then everything goes home over the panic time, at once on the second Esc.
- **Reset** stops the fades and leaves the lights as they are (going back to the top in a rehearsal should not put the room in the dark). Make the first Light cue of the show a full state.
- **Blackout** is its own control, in the dashboard, with a LIGHTS BLACKOUT chip in the title bar while it is on. It is applied at render only: each instrument's intensity goes out as 0 (a moving head goes dark and does not swing home), the levels underneath are untouched, and cues go on running behind it. It is not saved with the show.

## 7. On the wire

- One timer in the main process, at `rate` (40 Hz): moves advance, every universe is rendered and **sent whether it changed or not**. That steady stream is how the last frame is held; there is no "send on change" mode. With no instrument there is no timer; with Send DMX off or no universe there is no socket.
- **Art-Net** (`artnet.ts`): ArtDmx with a 1–255 sequence per universe, always 512 levels. One socket bound to UDP 6454: it answers another controller's ArtPoll with an ArtPollReply (style: controller; up to four universes of one Net and Sub-Net declared), and polls every 3 s itself so the nodes that answer can be listed in Settings ▸ Integrations ▸ Light. If 6454 is taken the levels are still sent from another port and nodes cannot be listed. A universe with no address is broadcast to every interface's broadcast address; it is not unicast to the nodes that subscribe to it (Art-Net 4's preferred way). A universe may name the network it leaves by (`iface`, an interface's name such as `en0`, chosen as *Leaves by* in its row): it is then broadcast on that network alone.
- **sACN** (`sacn.ts`): E1.31 data packets, priority 100, a CID made from the computer's name, multicast or unicast; three stream-terminated packets when a universe stops being sent. No synchronisation packets, no universe discovery, no per-address priority. The multicast interface is the operating system's choice unless the universe names its network (`iface`): on a computer with Wi-Fi and a wired lighting network the system may pick the wrong one, so a named network gets a socket of its own, bound to this computer's address there and told (`setMulticastInterface`) that multicast leaves by it. A network that is named and is not on this computer now (a cable out) gets nothing, and the universe's row says so: levels never leave by another network because theirs has gone; it goes again by itself when the network is back.
- **A test run sends nothing.** `createLighting({ dryRun })`, set by the host for `--smoke` and for a driven session without network ports, exactly as `core/net/hub.ts` takes it: every packet is built and the last one kept (`output.last(id)`), and no socket is opened. The unit tests use loopback sockets or bytes only.

## 8. USB DMX

A universe can go out of a USB DMX interface instead of the network: for a rig with a few lights and no node. Settings ▸ Integrations ▸ Light ▸ a universe ▸ **USB**, then which kind of interface it is. **One interface has been plugged in, an Enttec DMX USB Pro, on a Mac and on Windows 10, with no fixture on it** (2026-12-09; section 9b's runs 1 and 2). It was found, opened, written to and let go as written here; whether a light follows it has not been seen. The Open DMX cable's frames have met no cable.

- **The port is Chromium's.** A USB interface is a serial port (an FTDI chip), and Node has none of its own; the native `serialport` module would be a dependency built per platform and signed with the app. Chromium has Web Serial, so the port is opened in the hidden audio window, where Web MIDI already is, and the levels go to it as MIDI does (`dmx`, `dmx-close`; the events `dmx-usb`). Nothing new is installed or packaged.
- **Two kinds, and a person says which** (`device`), because both are the same FTDI chip with the same USB numbers and cannot be told apart from outside:
  - **`pro`**: the Enttec DMX USB Pro and what speaks its language (the Pro Mk2, DMXking's ultraDMX family). It makes the DMX signal itself and repeats the last frame, so a message (label 6, "send DMX") is written only when the levels change.
  - **`open`**: an Open DMX cable (Enttec's Open DMX USB and the cheap FTDI cables like it). There is no processor: the serial line is the DMX line (250000 baud, two stop bits), and this computer makes every frame: a break, a mark, the start code and 512 levels, over and over. The break is made with timers, so it is a millisecond or more where a desk's is a tenth of that (DMX allows it), the frames come about 30 a second, and their timing is only as steady as the program's timers. A dimmer or an LED par will follow it. It is the cheap way in, not a signal for a moving head's fast chase.
- **Which port** (`port`): empty means the first interface found (a port with FTDI's vendor number, or named as an FTDI cable is: `cu.usbserial-…`, `ttyUSB0`); a second USB universe gets the next one. Or a port's name, with or without `/dev/` (`ttyUSB0`, `COM3`), or the interface's serial number (Windows gives a port no serial number of its own, so it is read from where the device sits, `FTDIBUS\VID_0403+PID_6001+EN123456A\0000`, with and without the channel letter FTDI's driver adds). A port that is not a USB serial one (a Mac lists its Bluetooth devices as serial ports) is only ever opened when it is named outright. The kind and the port are in the show file, as the MIDI output's name is: a show moved to another computer may need the port named again.
- **How the port is chosen.** The audio window asks the system for "a port" (`navigator.serial.requestPort`, which needs a click's standing, so the host calls the window's `dmxOpen` itself); the system's list, with the ports' names, is handed to the main process only (`select-serial-port`), which answers with the one for the universe being opened (`choosePort` in `core/light/usb.ts`). The list does not say who asked, so universes are opened one at a time. No other window is ever given a serial port.
- **Unplugged and back.** A universe whose interface is not there, would not open, or has gone says so on its row and is looked for again every 2 s for as long as Send DMX is on: plugging it in is enough. If the audio window restarts, its ports are opened again.
- **Off, held, a test run.** With Send DMX off no port is open. Held back for a rehearsal (the DMX override, or a show from another computer not yet turned on) the port stays open and no levels are handed to it, so the lights stay where they were. A test run opens no port, ever (`dryRun`; and the audio window, `?silent`, refuses).
- **What is not there**: DMX in, RDM, more than one universe from an interface that has two (the Pro Mk2's second output), the uDMX and other interfaces that are not a serial port, and choosing the kind by asking the interface.
- **On Linux** the user must be allowed to open serial ports (the `dialout` group on Debian and Ubuntu, `uucp` on Arch); **on Windows** the FTDI driver must give the interface a COM port (the Virtual COM Port driver, not D2XX alone). Windows 10 did not install it by itself: the Pro was listed as "DMX USB PRO" with no driver (Device Manager's error 28) until FTDI's driver was installed from Windows Update (Device Manager ▸ the device ▸ Update driver ▸ Search automatically, or Windows Update's optional driver updates; or FTDI's own setup).

## 9. Test script: the first real fixtures

Needs: an Art-Net or sACN node (or a fixture that takes either directly), one dimmer or LED fixture whose DMX chart you have, a network cable. Write down what happens at each step; a step that fails is a bug report with the step number.

1. Put the computer and the node on the same network (Art-Net nodes are usually 2.x.x.x or 10.x.x.x with mask 255.0.0.0; give the computer an address in the node's range). Close any other lighting software.
2. New show. Settings ▸ Integrations ▸ Light ▸ Add a universe. Leave it Art-Net, universe 0 (or what the node's port is set to), "Send to" empty.
3. Add an instrument: Dimmer, universe 1, the fixture's address. Rename it `test`.
4. Switch **Send DMX** on. Expect: the Output line says "sending, 40 times a second"; within about 5 s "Art-Net nodes answering:" names the node. *If the node is not listed but step 6 works, note it: polling is the least certain part.*
5. On the node (or its web page), look for its DMX/Art-Net activity light. Expect: active.
6. Open Lights (⇧⌘D). Drag `test` to 100. Expect: the light at full, no visible steps or flicker. Drag slowly from 0 to 100 and back.
7. Type `test = 50` and Enter; then set "over" to 5 and type `test = 0`. Expect: half, then a smooth five-second fade out.
8. Blackout on, off. Expect: dark at once, then back to where it was.
9. Add a Light cue `test = 100`, fade time 4; a second, `test = 20`, fade time 2. GO each. Expect smooth fades of those lengths. GO the first again and press P halfway: the light holds; P again: it carries on. GO it and press Esc halfway: the light **stays** where it is.
10. Leave it at 50 for ten minutes. Expect: steady, no flicker or dropouts. Pull the network cable: note what the node does (hold or dark is the node's own setting). Plug it back: the light returns to 50 by itself.
11. Quit the app with the light on. Note what the node does.
12. Set "Send to" to the node's address (unicast). Repeat step 6.
13. Change the universe to sACN, universe 1, the node set to sACN. Repeat steps 6, 9 and 11. Expect at 11: the node lets go at once (stream terminated) rather than after its timeout.
14. With an RGB fixture: patch it as RGB (or Dimmer + RGB, per its chart). `x = 100`, then `x.colour = #ff0000`, `#00ff00`, `#0000ff`. Expect red, green, blue: if the order is wrong the fixture's chart differs from the definition (make one under Fixtures).
15. With a moving head: patch as the 16-bit mover only if its chart is intensity, pan, pan fine, tilt, tilt fine in that order; otherwise write its definition. `x.pan = 0`, `x.pan = 100` over 10 s. Expect a smooth sweep with no stepping.
16. If another Art-Net controller or monitor is available (a desk, a node's diagnostic page, a monitoring program on a second computer): expect "Endless Cues" in its device list as a controller.

## 9b. Test script: the first USB interface

Needs: a USB DMX interface (say which: a Pro kind or an Open DMX cable), one dimmer or LED fixture whose DMX chart you have, a DMX cable (and a terminator if you have one). Write down the interface's make and model with the results.

1. Plug the interface in. New show. Settings ▸ Integrations ▸ Light ▸ Add a universe ▸ **USB**. Choose the interface's kind. Leave Port empty.
2. Add an instrument: Dimmer, universe 1, the fixture's address. Rename it `test`.
3. Switch **Send DMX** on. Expect: within 2 s the universe's row names the port (`cu.usbserial-…`, `ttyUSB0`, `COM3`) and its dot is green. *If it says no interface was found, note the port's name as the system has it (macOS: `ls /dev/cu.*`; Linux: `ls /dev/ttyUSB*`; Windows: Device Manager ▸ Ports), type that name into Port, and say so in the report. On Linux, "would not open" usually means the user is not in the `dialout` group.*
4. Open Lights (⇧⌘D). Drag `test` to 100, then slowly from 0 to 100 and back. Expect: the light follows with no visible steps. **With an Open DMX cable, watch for flicker and note it either way: this is the least certain part.**
5. Set "over" to 5 and type `test = 0`. Expect: a smooth five-second fade.
6. Leave it at 50 for ten minutes while using the computer for something else (play a sound cue, open a large show). Expect: steady. With an Open DMX cable, note any flicker and what the computer was doing.
7. Pull the USB cable. Expect: within a few seconds the row says the interface was unplugged. Note what the light does. Plug it back. Expect: within about 2 s the row names the port again and the light is at 50.
8. Switch Send DMX off. Note what the light does (a Pro goes on repeating its last frame; an Open DMX cable goes quiet, and the fixture does what it does with no signal).
9. Quit the app with the light on. Note what the light does. Start the app again and open the show: expect the light at **0** once Send DMX is on. The show opens with no cue run and no level set by hand, so every level is home: a light is never brought back to where it was before a quit unless a cue is GOne (decided 2026-12-09).
10. With a second interface, if there is one: add a second USB universe. Expect each row to name a different port.
11. Wrong kind on purpose: set a Pro to "Open DMX cable", and a cable to "Pro". Note what happens (expected: nothing lights, nothing crashes).

**Run 1: an Enttec DMX USB Pro (firmware 1.44) on a Mac, no fixture, 2026-12-09.** Driven through the window by `bin/ec-user.ts` with `--hardware`; what reached the port read from the operating system's count of bytes written to it (`lsof -o`).

- Step 3: with Port empty the row named `cu.usbserial-…` within 3 s. While the app held it no other program could open the port.
- Steps 4 and 5: a 5-second fade from 0 to 50 wrote 128 messages of 518 bytes (label 6, 513 slots), one for each DMX step it passed; nothing was written while the level was still. With no fixture, nothing was seen.
- Step 6 not run (it needs a light to watch).
- Step 7: pulled, the row said "the USB DMX interface was unplugged" in the same second, then "no USB DMX interface found: is it plugged in?"; plugged back, the port was named again by itself (the retry every 2 s), and one message (the level, 50) was written to it.
- Step 8: Send DMX off let the port go (another program could open it, and the Pro answered its parameters).
- Step 9: after quitting with the level at 50 the Pro still answered. Opened again, the show found the port by itself and wrote one message: **the level at 0, not 50**. A Dashboard level is not a cue's and is not kept in the show; a Pro left repeating 50 after a quit is taken to 0 when the show opens again. Step 9's expectation was wrong; it now expects 0.
- Step 11: Pro as "Open DMX cable": frames went out (about 37 a second, 513 bytes each, the break unseen), nothing crashed; back to Pro, it reopened. **Found and fixed**: each change of kind failed once with "The port is already open" and opened on the 2 s retry, because the port was handed back while the old one was still closing; an open now waits for every port still closing (`app/audio/audio.ts`). Four changes in a row afterwards each opened at once.

**Run 2: the same Pro on Windows 10, no fixture, 2026-12-09.** FTDI's driver 2.12.36.20 from Windows Update (it was not installed by itself: see "On Windows" above); the Pro was COM5. Driven through the window as run 1; what reached the port counted inside the audio window (its serial writer wrapped over the debugging port: Windows has no `lsof`), and the Pro asked for its parameters by a small PowerShell `SerialPort` script with the app closed (it answered: firmware 1.44, 40 frames a second).

- Step 3: with Port empty the row named `COM5` within half a second, and one message, the level at 0, was written. While the app held it, another program was refused the port ("Access to the port 'COM5' is denied").
- Step 4: one message per level change, none while still: dragged 100 → 0 → 100 in steps, 102 messages of 518 bytes, the levels in order each way.
- Step 5: a 5-second fade to 0 was 154 messages over 4.99 s, every DMX step in order, never more than 47 ms apart.
- Step 6: a 60-second fade while sounds were added, three GOs, two saves, Settings, the Rig page and an undo were done: no level skipped more than 3 DMX steps (the app was not held up). Then held at 50 for 10 minutes while sounds were added and played, the show saved, Settings and the Rig page opened every 25 s: **nothing was written** (a Pro repeats its frame, so nothing written is a steady light), and the row named COM5 throughout.
- Step 7: pulled, the row said "the USB DMX interface was unplugged" (in the log the same second), then 2 s later "no USB DMX interface found: is it plugged in?". Plugged back, the row named COM5 again by itself and one message, the level at 50, was written. The same again when the owner took the Pro out for 33 minutes to plug in another interface: found again by itself, at its level.
- Step 8: Send DMX off let the port go: another program opened it and the Pro answered.
- Step 9, with a **Light cue** at 50 this time (saved, GOne, then the app closed): the Pro answered after it; the app opened the show again by itself and found the port, and the level was **0**, as in run 1. A cue's level is not brought back either: no cue has run in the new session. That is as decided: a show opens with its lights home, and step 9 now expects 0.
- Step 11: Pro as "Open DMX cable": 513-byte frames 30 a second (the timers' pace on Windows, 37 on the Mac), at most 36 ms apart; nothing crashed. Five changes of kind in a row each opened COM5 at once (run 1's fix holds).
- The Port field: `COM5` and `com5` found it; `COM9` said "no serial port named COM9 (found: COM5)". **Found and fixed**: the interface's serial number found nothing, because Windows gives a port no `serialNumber`; Electron gives `deviceInstanceId` (`FTDIBUS\VID_0403+PID_6001+<number>A\0000`) instead. The number is now read from it, with or without FTDI's channel letter (`serialsOf` in `core/light/usb.ts`, with a test); on the Pro it then found COM5 by the number printed on it and refused a number one off. FTDI's vendor number arrives as `1027` on Windows, as assumed.
- An artefact of the harness, not the app: each `ec-user … look` held the app's main process for about half a second (the window's picture made into a PNG), and DMX levels are made there, so a fade watched with `look` stalled for 0.5 s at each look and then jumped (a 5-second fade with six looks: six gaps of 510–530 ms). Not seen without `look`. Anything else that holds the main process half a second would do the same.

## 10. The Lighting desk module: review, and a test script at a desk

Reviewed against the manufacturers' published documentation (ETC's Eos family online help and community support pages; MA Lighting's grandMA3 manual, "OSC" and the Goto keyword). Not run against either desk.

| Message | Verdict |
|---|---|
| Eos fire: `/eos/cue/<list>/<n>/fire`, no arguments | Agrees with the manual ("/fire/ activates the specified cue regardless of sequencing"). Sent with no argument on purpose: with an argument Eos treats it as a button, down then up. |
| Eos ping: `/eos/ping` → `/eos/out/ping` | Agrees. |
| Eos heard: `/eos/out/active/cue/<list>/<n>`, `/eos/out/pending/cue/<list>/<n>` | Agrees with the manual's implicit output as quoted on ETC's forum; the active cue is re-sent about once a second while it runs. |
| Eos device template: `/eos/key/go_0`, `/eos/macro/<n>/fire`, `/eos/sub/<n>` 0–1, `/eos/chan/<n>` 0–100, `/eos/newcmd "…#"` | `go_0` agrees with third-party set-up sheets. `/eos/key/stop` and the argument ranges are as remembered from the manual and were **not** re-read: check them at the desk (step E7). |
| grandMA3 fire: `/gma3/cmd "Goto Cue <n> Sequence <list>"` | The manual's keyword for running a named cue with its own timing is Goto ("jump in a list using the original cue timing"), with the cue first. The device template's "Go to cue" is in the same order. |
| grandMA3 set-up text | The manual gives a new OSC line no prefix, and commands need the line's Receive and **Receive Command** set to Yes as well as Enable Input. The address is `/cmd` with one string; with the prefix, `/gma3/cmd`. |
| grandMA3 port | The manual states no default. The template's 8000 is only a starting value: use the port on the desk's OSC line. |

**At an Eos desk (or Nomad on a second computer).** Needs a show file with cue list 1 holding cues 1, 2, 2.5 and 3 with visibly different looks, and a cue list 2 with a cue 1.

- E1. Desk: Setup ▸ System ▸ Show Control ▸ OSC: OSC RX on, OSC TX on, UDP RX port 8000, UDP TX port 8001, TX IP address = this computer's. Note the desk's address.
- E2. App: Settings ▸ Integrations ▸ Network ▸ Add a patch ▸ ETC Eos family; its address; "Answers on port" 8001. Press Test. Expect the patch to say "answering". *If not: the desk's network interface may have OSC switched off (its shell's network settings); a firewall on this computer may be dropping UDP 8001.*
- E3. Settings ▸ Integrations ▸ Modules ▸ Lighting desk on, no address of its own. Expect its chip in the title bar: "desk answering".
- E4. Add Light cues with desk cue numbers 1, 2, 2.5, 3. Put the desk on cue 3. GO the first. Expect: the desk runs cue 1 in its own time, and the chip says "on cue 1".
- E5. GO through 2, 2.5, 3. Expect each on the desk. Fire cue 2 twice (select its row and press V twice, in Edit mode): expect cue 2 to run again, never cue 2.5.
- E6. Press GO on the desk itself to move it ahead. Expect: the chip follows the desk's active cue.
- E7. From a Network cue on the Eos patch, send each template command once and say what the desk did: GO, Stop/Back, Fire macro 1, Submaster 1 at 0.5, Channel 1 at 50, Command line `Chan 1 At Full#`.
- E8. Set the module's cue list to 2; a Light cue with desk number 1. Expect: list 2's cue 1.
- E9. Pull the cable. GO a Light cue. Expect within 5 s: "desk not answering" on the chip; the cue still marked as sent (UDP cannot know). Plug in: "desk answering" returns by itself.
- E10. A Light cue numbered `abc`. Expect: flagged on the cue, a notice that it is not a number this desk takes, nothing sent.

**At a grandMA3 (or onPC).** Needs Sequence 1 with cues 1, 2 and 3, assigned to an executor, and a Sequence 2.

- M1. Desk: Menu ▸ In & Out ▸ OSC. Enable Input on. New line: Destination IP this computer's, Mode UDP, a Port (note it), Prefix `gma3`, Receive Yes, Receive Command Yes.
- M2. App: Settings ▸ Integrations ▸ Network ▸ Add a patch ▸ grandMA3; the desk's address and that port. Modules ▸ Lighting desk on.
- M3. A Network cue: Command `Go+ Sequence 1`. GO. Expect: the sequence goes one cue. *If nothing: watch the desk's System Monitor for the incoming line; an error there about the command means Receive Command, about the address means the prefix.*
- M4. Light cues with desk numbers 1, 2, 3. GO each. Expect: the desk's System Monitor shows `Goto Cue <n> Sequence 1` and the sequence lands on that cue, using the cue's own fade. **This is the changed message: if the desk refuses it, write down the monitor's exact words, then try `Goto Sequence 1 Cue 2` and `Go+ Sequence 1 Cue 2` from a Network cue and say which the desk takes.**
- M5. GO the cue for 2 twice. Expect: cue 2 both times.
- M6. Module cue list 2. Expect: Sequence 2.
- M7. A cue number with a decimal (2.5), if the sequence has one.
