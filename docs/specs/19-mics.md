# 19 · The mic rig

Microphones that are open all show, each with a voice of its own that the cue list can change.

A **Mic cue** opens an input for as long as it runs: a stand-mic for a song, an offstage announcement. The **mic
rig** is for performers who wear a mic all show (head mics, lavaliers, a puppeteer's mic): every strip is open while
the rig is on, whatever plays or stops, and a cue changes what a mic sounds like rather than opening it.

It is off until a person turns it on ([00](00-defaults.md)): **View ▸ Mics** (⌥⌘M) ▸ **Use a mic rig**. Off, it opens
no input.

## The model (`core/audio/mics.ts`)

`settings.mics` in the show:

```json
"mics": {
  "on": true,
  "input": "MOTU M6",
  "strips": [
    { "id": "mic1", "name": "Lead", "channel": 1, "trim": 0, "level": 0, "pan": 0, "mute": false, "bus": "vocals",
      "lowCut": 100, "ceiling": -3, "voice": "radio", "mix": 1,
      "cleanup": { "on": true,
        "expander": { "on": true, "threshold": -55, "ratio": 2, "release": 150 },
        "deesser": { "on": true, "hz": 5500, "threshold": -32, "ratio": 4, "max": 10 },
        "comp": { "on": true, "threshold": -20, "ratio": 2.5, "attack": 6, "release": 120, "makeup": 0 } } }
  ],
  "voices": { "captain": { "name": "Captain", "chain": { "highpass": { "hz": 400, "slope": 24 } } } }
}
```

- **One input device for the rig** (`input`: its name; "" is this computer's default input), opened once with all its
  channels. A strip is one channel of it (`channel`, counted from 1).
- **A strip is a person, not a channel**: `trim` is that performer's own gain into the strip (a quiet speaker, a
  loud one), so a voice or a level set for the part holds when the part changes hands.
- It is changed through `show.set` like any setting; a strip by its id (`settings.mics.strips.<id>.<setting>`), the
  list whole (`settings.mics.strips`). An edit that would leave two strips with one id is refused; numbers out of
  range are clamped as the show is read. **Check the show** says when a strip is on a bus or has a voice that is not
  there, or two strips share a channel.

## What every mic gets

In order, before any voice, so it holds with no voice on:

| Step | Default | What it is for |
|---|---|---|
| Trim | 0 dB | the performer's own gain |
| Low cut | 100 Hz, 4th-order Butterworth (24 dB/oct) | rumble, handling, mains hum: 60 Hz is down more than 15 dB, 250 Hz within 1 dB (measured) |
| De-esser | above 5.5 kHz, 4:1 over −32 dBFS, at most 10 dB | the hard *s* a head mic exaggerates. The band is split by a 4th-order Linkwitz–Riley crossover whose halves add back flat, and the split is always in the path, so the de-esser coming in never clicks |
| Expander | 2:1 under −55 dBFS, at most 40 dB | breath and stage noise between lines. Not a gate: it opens at once for a word (2 ms) and closes slowly (150 ms) |
| Compressor | 2.5:1 over −20 dBFS (its loudness: an RMS over ~20 ms), 6 / 120 ms, 6 dB knee, no make-up | only loud lines come down; ordinary speech, with peaks 10–12 dB over its level, is left where it was set (measured: within 0.5 dB at −25 dBFS) |
| *the voice* | none | below |
| *mute, level (up to +12 dB), pan* | | |
| Ceiling | −3 dBFS, down at once, back over 80 ms, a hard clip behind it | last, after the level and the pan: a shout, a knocked mic or a level pushed up never reaches the bus louder |

A frequency changed while a mic plays (the low cut, the de-esser's) retunes the filters where they are, their state
kept: nothing drops out or clicks. The front (trim to compressor) is one worklet, `MicFront`, and the ceiling another, `Ceiling` (both in
`core/audio/chain.ts`, beside the sound-design kernels). Each part has its own switch, and the clean-up as a whole one
more (on a mic's card: **Clean-up** On or Off, and **Breaths**, **Hard s**, **Shouts**). The thresholds are fixed
defaults, in dBFS at the input (the show file keeps them, and the assistant can set them; the drawer does not show
them): they assume the interface's gain is set for speech around −25 dBFS, so set the gain first, then the trim.

### The drawer

The Mics drawer is held to the rest of the window (07): a card per mic, its name as text (double-click to rename in
Edit mode), its meters, its voice, its Mix and Level as Lights draws a level (a slider and the number, typed or
dragged). A level dragged moves the mic as it goes (the rig as it is now) and is written to the show when it is let
go of; in Show mode it stays the rig as it is now. A mic a cue or a hand has changed says so on its card in words
("Changed by cue 4.5: level") with ↺ back to the show's. The keys 1–9 (0: none) give the chosen mic a voice: the
window passes a digit on to the drawer after the cues' hotkeys, so a digit a cue has is the cue's. Show mode locks
editing and Replay (Replay is for rehearsals; Record stays). The input is the chip in the drawer's head (click to
choose another); how its ring keeps in step is in that chip's title, and a line of its own only once something has
slipped. Deleting a mic a Mics cue names, or a voice in use, says who and asks first.

## Voices

A voice is a sound-design chain (`core/audio/chain.ts`): every tool a cue has (filters, eq, gate, compressor, drive,
crush, pitch, chorus, tremolo, delay, reverb…). Ten are built in, made only of those tools: Radio, Telephone,
Megaphone, Giant, Small creature, Robot, Cave, Underwater, Ghost, Stadium. A show's own voices are in
`settings.mics.voices`, made in the designer (below); **Start from the selected cue** there takes a cue's Sound
design tab into the voice being designed.

`mix` is how much of the voice over the dry mic (1: the voice alone). A voice that changes is built beside the old one
and the two crossfade over 50 ms: never a gap, never a click. A reverb or a delay rings on under the new voice for
as long as its tail. A voice has its own output `gain` (dB, ±24, on its wet side only): its level match, so that
changing voices never jumps in level.

A show's voices are changed only by their own operations (`core/show/ops.ts`): `voice.add` (an id made from the name;
never a built-in's), `voice.set`, `voice.rename`, `voice.remove`. A built-in voice is read-only. A voice a mic or a
Mics cue uses is not removed unless asked again (`force`), and then they let go of it (heard as they are). Check the
show flags a Mics cue that names a voice that is not there.

### Designing a voice

**Design…** on a mic's card (Edit mode) opens the designer over the drawer's cards: the inspector's rack (every tool,
the eq, presets; the order is the chain's own, as on a cue) editing a voice that the mic is heard through **as it is
changed**. Nothing is kept in the show until it is saved: a knob turned is the rig as it is now (the host's
`micsDesign`, sent with the strip as a voice called `design:<id>`), not an edit.

- **Live on both engines.** In the audio window the same tools with other numbers glide there (`fx.set`, 20 ms) and
  nothing is rebuilt; another tool rebuilds the voice beside the old one and they crossfade. In the native engine
  every change is a new voice crossfaded over 50 ms; when it is the same tools (`Chain::sig`) the old one fades out
  whole rather than ringing on, so turning a reverb's knob never stacks its tails.
- **Source**: the mic live, or **a take**: a stretch of one of its tracks (the mic's own track if the take has it),
  round and round, faded 5 ms at each end (`mics-replay` with `region`; both engines). The other mics are off
  meanwhile, and a banner says so.
- **Hear**: Voice or Dry (A/B; the voice keeps running to be measured), and its Mix while designing.
- **Gain** and **Match level**: both engines report each strip's dry (the front's output) and wet (the voice before
  its gain) as RMS in the level event; the host keeps about three seconds of them, says how far the voice is from the
  dry mic, and Match level sets the gain to make up the difference (`matchGain`: mean power over the readings with
  something in them, so the gaps between words do not count).
- **Save**: *Update <voice>* for a show's own voice; *Save as new* (named) for anything, a built-in voice included,
  which is how a built-in one is copied. Each is one edit, undoable. *Rename* and *Delete* are the operations above;
  a voice in use is deleted only after the drawer says who uses it.
- Leaving with changes not saved (Done, another voice, another mic, closing the drawer) asks first. Show mode closes
  the designer. Keys 1–9 load that voice into the designer; nothing here takes Space or GO.

## Cues and hands

A **Mics** cue changes any of the strips: its `mics` is a list of `{ strip, voice?, mute?, level?, mix? }` (a strip
by its id or its name), and a level or a mix moves over the cue's duration (a voice and a mute change at once). It
changes the rig *as it is now*, not the show: the host keeps what cues have changed over the show's own settings
(`micsLive` in `app/main/host.ts`) until **Reset**, which puts the rig back as the show has it.

In the drawer, in Edit mode a change is a change to the show (saved with it). In Show mode, where the show is locked,
a hand on a strip (voice, mute, level, mix) changes the rig as it is now, as a cue does (`mics-set`). With a strip
chosen and the drawer holding the keyboard, **1**–**9** pick a voice and **0** none; Space and the other show keys are
never taken.

**Panic, Fade All and a Stop never mute a mic.** A performer's mic cut by a key pressed for the sound effects is the
worse failure in a theatre. **Mute all** in the drawer mutes every mic at once, and again brings them back as they
were (`mics-mute-all`); nothing else lifts it, not Reset and not opening another show. An audition (V) never changes
the rig either.

**Reset** puts every voice, level and mix back as the show has them and **keeps every mute** (a cue's, a hand's, and
Mute all): a mic muted for an offstage actor, or for feedback, that Reset opened again could put a mic into the PA
no one meant to hear. A mute is undone by a cue or a hand.

In Edit mode, a change in the drawer is a change to the show, and what a cue (or a hand) had changed of that setting
is let go of (`mics-clear`), so the show's setting is the one heard. A strip removed takes what was changed on it; one
added again with its id starts afresh.

**Run from here** leaves the rig as the Mics cues before the cue would: each mic's last word on its voice, mute,
level and mix (`core/engine/run-from.ts`, `mics` in its plan). Mute all, if it is on, stays on.

## Where the sound goes

Each strip goes to its bus (a new strip goes on the show's first bus of the kind *live*, else *voice*), so the bus's
fader, its outputs and ducking by kind work for it as for any sound: a mic on a live or voice bus dips the music when
ducking is on ([05](05-audio.md)). Its meters (in, after the level, and the most the clean-up and the ceiling took off)
are in the drawer.

## Its input

The audio window (`app/audio/audio.ts`, "The mic rig") opens the device once, when the rig comes on or another input
is named, with no echo cancelling, noise suppression or automatic gain (those are for calls), asking for as many
channels as the strips need, and splits it to the channels it gives. How many it gives is read from its track:
**Chromium gives only two whatever the interface has**: a MOTU M6 (six inputs) on a Mac, asked for six, gave its
inputs 1 and 2 (2026-12-09). On Web Audio a mic on an interface's input 3 or above has no input; the native engine
opens every channel. A strip
on a channel the device does not give has no input, and its card says so; nothing it asks for makes the device be
opened again (which would drop every mic).

An input that goes (a USB cable pulled) is said in a notice and the show log; the strips stay built, silent. It is
opened again when **that same device** comes back (by its id, or its group and name), and never another in its
place: with no input named, the device that was the default when the rig opened is the one remembered, so a pulled
interface is never replaced by the laptop's own microphone into the PA. One open at a time: asked again while it
opens, it opens once more when that is done.

A test run opens no device: each strip is fed a quiet tone of its own instead, so its meters move.

## Where it runs

The rig plays on whichever engine makes the show's sound (Settings ▸ Audio ▸ Audio engine), from the same `mics`
command:

- **Web Audio** (the default): the audio window, as above. Its latency is Chromium's input path, its output path and
  the device's buffers; unmeasured, and expected to be more than a live voice should have. It reaches only an
  interface's first two inputs (above).
- **The native engine** (`ec-audio`, [18](18-native-audio.md)): each strip runs in the device's own callback, as a
  dedicated vocal rack does. `native/audio/src/input.rs` opens the input with cpal: **every channel the device gives**
  (no limit of two), at the output's rate (a device that cannot run at it is refused, with the reason: the engine
  does not convert an input's rate). The callback only copies each buffer into a ring; the audio thread
  (`native/audio/src/rig.rs`) reads a block of it per output block and runs the strips there: the front and the
  ceiling are core/audio/chain.ts's kernels ported to Rust (`micdsp.rs`) and held to the TypeScript's own output sample
  for sample (`native/audio/tests/mic_parity.rs`, from `build/mic-fixtures.ts`); a voice is sound design's chain built
  in Rust (`fx.rs`: the same tools, but the **reverb is a feedback-delay network, not the window's convolution**, and
  the drive is not oversampled). The ring (`InputSide`) is steered by its **lowest** fill over half a second, held
  at one output buffer plus 64 frames: its fill saws by an input buffer and an output buffer whatever their sizes
  (the size the input really gives is what counts, not the one asked for: a MOTU on WASAPI gives 512 whatever is
  asked), so equal clocks slip nothing, however the two buffers fall. The fill is only seen at a read, so two devices'
  clocks that drift move it in steps of an output buffer; past half of one it is brought back **one frame** at a
  time, at most one in 1024, and over a sitting it slips as many frames as the clocks drift (`rig.rs` tests: 50 ppm
  either way). Far off (the output stopped while the input went on: a device moved, a fallback) the backlog is let go
  at once, faded out and in over a few ms, never left to creep back; a ring that runs dry fades to silence and comes
  back faded. Counted, said in the level event (`micsInput`), the log every ten seconds when they grow, and the Mics
  drawer's **In step** line. An input that goes is opened again only when that same device (by its id) is back; one
  that sends nothing for 250 ms with no error is said to have gone, and to be back when it sends again; one whose
  format changes under it is opened again. A new output rate makes every strip again at it (its front, ceiling and
  voice are tuned to their rate) and reopens the input; a mixer made again (an old device that never gave it back) is
  given the whole rig again. Nothing is cut: a strip comes in and goes faded, a channel changed goes down and back up
  (and changed back within its fade, stays), a change of input fades the old one out first, and a voice changed lets
  the old one's input fade while its tail rings out. Nothing allocates, locks or waits on the audio thread
  (`native/audio/tests/noalloc.rs` holds the rig and its ring to that). **Record is not in the native engine yet**:
  it is refused there, with the reason; Replay is. Switching engines closes the rig (and stops a take) on the
  one left before the other opens it: never both.

  What to expect: from a mic to the speakers, the input's buffer, the ring (an output buffer, the margin, and on
  average half the two buffers' saw), the output's buffer and the interface's converters. At 256 frames each and
  48 kHz that is about 5.3 + 6.7 + 5.3 + 5.3 ms plus the device's own (a few ms on a USB interface): roughly 20–25 ms;
  at `--buffer 128`, roughly 12–15 ms. A voice with the pitch shifter adds its ~30 ms. **These are arithmetic: measure
  it** (below).

## What is measured, and what is not

- The front and the ceiling are measured on synthesised signals (`test/mics.test.ts`): speech-level tones through
  untouched within 0.3 dB at every frequency with the split in; the low cut's response; a sibilant 18 dB over the
  threshold down by 4–10 dB and a loud vowel not at all; −70 dBFS noise down more than 10 dB and a word after it
  through within 0.1 s; a −8 dBFS line down about 7 dB; the ceiling never passed.
- The rig in the app is checked by the smoke run on stand-in tones: each strip built, heard on its bus, muted, its
  voice changed by a Mics cue, left open by Panic, muted and back by Mute all, put back by Reset.
- **Nobody has listened to it.** No real microphone has been through it; the built-in voices are level-matched by
  arithmetic, not by ear; the clean-up's defaults are a head mic's, not tuned in a room.
- **Its latency on the native engine**, measured on a MOTU M6 on a Mac (2026-12-09; a cable from its line output 1
  to its line input 5, 100 clicks each, every one found, no buffer missed): **28.1 ms at 256 frames, 16.5 ms at 128,
  12.2 ms at 64**, the same on every click. That is about four buffers and 5 ms: the output's buffer and the
  device's output latency, the input's buffer and its latency, and the ring's floor of a buffer and 64 frames. For
  live voices, 64 or 128 frames. **On Windows the same M6 and cable gave 111.7 ms** (2026-12-09, at 256 and at 64
  frames, every click, the same each time): MOTU's driver gives WASAPI 512-frame buffers whatever is asked, in and
  out, and shared mode adds its own. That is an echo, not reinforcement: on Windows the rig is for a voice that is
  meant to sound processed, until the engine has an exclusive-mode or ASIO path. On Web Audio it is not measured: Chromium's input and output path plus the
  device's buffers. On the native engine it is measured by `ec-audio measure --mic-loopback <input> [--channel N] [--buffer FRAMES]` opens
  that input as the rig does (no strip: nothing goes back out) and times each click from the mixer frame it was played
  at to the mixer frame the rig read it back, which is a voice's delay from the mic to the speakers through the rig
  (it prints `mic_in_to_out_ms`). On the M6 with a cable from output 1 to an input (on Windows its digital Loopback
  input instead; which input channels carry it is the M6's own setting), input 5 here, the M6's main volume all the way up (at half,
  the clicks came back too quiet to be found), from `native/`:

  ```bash
  cargo build --release
  target/release/ec-audio measure --device "M6" --mic-loopback "M6" --channel 5 --clicks 100 --buffer 128
  target/release/ec-audio measure --device "M6" --mic-loopback "M6" --channel 5 --clicks 100 --buffer 256
  ```

  (with BlackHole 2ch as both: `--device "BlackHole 2ch" --mic-loopback "BlackHole 2ch"`, a check of the program's
  own part with no converters). macOS asks once for the terminal's microphone access; without it the input is silence
  and no click is found.
- **The native rig in the app** is checked by the smoke run on its stand-in tones (`app/main/smoke-native.ts`): its
  input said, each strip heard on its bus by its meters, a hand mute, a Mics cue's voice, the show put back.

## Record and replay

**● Record** in the drawer writes a take into the show folder, `recordings/<date>/<time>/` (`core/audio/takes.ts`):
one 16-bit mono WAV for each mic, its input **as it came in** (before its trim, clean-up and voice), and `rig out.wav`
(stereo: what the rig sent to its buses), all one length and starting at the same moment, with `take.json` beside
them. The show must be saved to a folder first. A take cut short still has its samples (its headers are written as it
ends; `readTake` reads a file's length from its size).

**Replay** plays a take's files into the mics in place of their inputs (each by its strip's id), through everything a
strip has now: its clean-up and its voice. So voices and settings can be tried and set without the performers there.
The mics are off until it ends or is stopped (a banner says so), and then each has its input back. A take recorded
with strips the rig no longer has plays into the ones it still has.

## Next

- Its latency on Web Audio, and a voice listened to on the native engine against Web Audio's (the reverb is not the
  same).
- Record on the native engine (Replay is there).
- Solo, and a strip's own outputs (a matrix, as a Mic cue has).
