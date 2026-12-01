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
more (the strip's **Exp**, **De-ess**, **Comp** and **On**). The thresholds are in dBFS at the input, so they assume
the interface's gain is set for speech around −25 dBFS: set the gain first, then the trim.

## Voices

A voice is a sound-design chain (`core/audio/chain.ts`): every tool a cue has (filters, eq, gate, compressor, drive,
crush, pitch, chorus, tremolo, delay, reverb…). Ten are built in, made only of those tools: Radio, Telephone,
Megaphone, Giant, Small creature, Robot, Cave, Underwater, Ghost, Stadium. A show's own voices are in
`settings.mics.voices`: **New voice from the selected cue** in the drawer takes a cue's Sound design tab (where a
chain is built and heard) and makes it a voice.

`mix` is how much of the voice over the dry mic (1: the voice alone). A voice that changes is built beside the old one
and the two crossfade over 50 ms: never a gap, never a click. A reverb or a delay rings on under the new voice for
as long as its tail.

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
**Chromium may give only two whatever the interface has** (not yet seen on a real interface of more inputs). A strip
on a channel the device does not give has no input, and its card says so; nothing it asks for makes the device be
opened again (which would drop every mic).

An input that goes (a USB cable pulled) is said in a notice and the show log; the strips stay built, silent. It is
opened again when **that same device** comes back (by its id, or its group and name), and never another in its
place: with no input named, the device that was the default when the rig opened is the one remembered, so a pulled
interface is never replaced by the laptop's own microphone into the PA. One open at a time: asked again while it
opens, it opens once more when that is done.

A test run opens no device: each strip is fed a quiet tone of its own instead, so its meters move.

The rig plays on the **Web Audio** engine. The native engine ([18](18-native-audio.md)) has no microphones yet: with
it chosen, the rig is not heard, and the host says so once a sitting.

## What is measured, and what is not

- The front and the ceiling are measured on synthesised signals (`test/mics.test.ts`): speech-level tones through
  untouched within 0.3 dB at every frequency with the split in; the low cut's response; a sibilant 18 dB over the
  threshold down by 4–10 dB and a loud vowel not at all; −70 dBFS noise down more than 10 dB and a word after it
  through within 0.1 s; a −8 dBFS line down about 7 dB; the ceiling never passed.
- The rig in the app is checked by the smoke run on stand-in tones: each strip built, heard on its bus, muted, its
  voice changed by a Mics cue, left open by Panic, muted and back by Mute all, put back by Reset.
- **Nobody has listened to it.** No real microphone has been through it; the built-in voices are level-matched by
  arithmetic, not by ear; the clean-up's defaults are a head mic's, not tuned in a room.
- **Its latency is not measured.** It is Chromium's input and output path plus the device's buffers; for speech in a
  room it must be checked (a click into an input, its round trip measured: `ec-audio listen`, or BlackHole with the
  app's own Record).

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

- The rig in the native engine, for a latency that is known.
- Solo, and a strip's own outputs (a matrix, as a Mic cue has).
