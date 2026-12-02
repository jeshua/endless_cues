# 18 · The native audio engine

Source: `native/audio/` (Rust: the `ec-audio` program), `app/main/native-audio.ts` (starting it, talking to it, and
falling back), `app/main/host.ts` (which of the two engines a command goes to). Decided in
[ADR 0007](../adr/0007-native-audio.md).

## What it is

A second way to make the sound: a small Rust program the app starts beside itself, which opens the audio device
directly and does, once per sample, what the hidden audio window ([05](05-audio.md)) does with Web Audio. It is
**off until switched on** (Settings ▸ Audio ▸ Audio engine ▸ Native, experimental; `audio.engine` in this computer's
`config.json`, never in a show), and the Web Audio window stays the default until the native engine has played real
shows ([00](00-defaults.md)).

The line between the two languages: **Rust does what runs once per sample or must land on an exact sample; TypeScript
decides what should happen.** The cue engine (`core/engine/`) is unchanged: it says what to play, fade, loop and stop,
in the same commands it sends the audio window, and either engine carries them out.

Why: latency, steadiness and the audio thread's safety. Web Audio streams a sound through an `<audio>` element and
starts it "soon"; the native engine starts a preloaded sound on the next audio buffer (a few milliseconds at 128 or
256 frames), loops and lands to the sample, and has no garbage collector between the GO and the sound.

## The process

- One program, `ec-audio`, per platform and architecture. In development it is `native/target/release/ec-audio`
  (`npm run native`, which runs `cargo build --release`); in a packaged app it is in the app's resources, outside the
  archive (`process.resourcesPath`), signed with the app.
- The host starts it when the native engine is chosen, and starts it again if it exits (as it makes a new audio window
  today: nothing the engine knows about the show is in it). Three exits in a minute, or no binary at all: the host
  goes back to Web Audio for this sitting and says so in a notice and the show log.
- It never opens a network port, never reads a show, never writes a file except the recording it is asked to make.

## The mic rig

The engine runs the mic rig ([19](19-mics.md), "Where it runs") from the audio window's own `mics` command: its input
opened with cpal (every channel; at the output's rate), each strip in the mixer before its bus's fader (the front, the
voice, mute, level, pan, the ceiling: `rig.rs`, `micdsp.rs`, `fx.rs`), its meters in the `level` event's `mics` (in, out,
the most taken off), the input said in `mics-input` events as the window says it (and, of its own, `level`'s
`micsInput`: what its ring has dropped, repeated, run dry, let go and lost, and the buffer the input really gives;
how the ring is steered is in 19, "Where it runs"; and each strip's `dry` and `wet` RMS, for the voice designer's
level match). `mics-replay` plays a take's files (by path) into the strips, a looped stretch of them with `region`
(`rig.rs` `Replay`, decoded by the control thread first). `mics-rec` is not here yet (refused with the reason). `ec-audio measure --mic-loopback` times a voice's way from the mic to the speakers.
A voice's chain is the same tools as sound design's, built in Rust, which is the start of sound design on this engine;
a cue's own `design` is still not carried out here (said, as before).

## The protocol

Newline-delimited JSON on the program's standard input and output, one object a line; anything it prints on standard
error is a log line (`[native]`).

- **In:** exactly the audio window's commands (`AudioCommand` in `app/audio/preload.ts`), with one change: a file is
  given by its path (`file`), never by its bytes or a `file://` URL. (`decode`, `ir`, `peaks` and `pcm` carry no
  `bytes`; the program reads the file itself.)
- **Out:** exactly the audio window's events (`AudioEvent`), the same `type`s with the same fields. Times named `at` are
  the wall clock in milliseconds, as `Date.now()` gives them, so the host reads both engines' events the same way.
- **A command it cannot carry out yet** (a sound design, ducking by listening, LTC, a microphone, …): it says
  `{ "type": "operror", "op", "key", "detail": "not in the native engine yet" }` once for that op and key, and plays
  the sound without it. Nothing is silently dropped.

## What it does

| Part | Commands | Notes |
|---|---|---|
| The device | `devices`, `sink`, `outputs` | Lists outputs and inputs; opens the chosen output with as many channels as it has; falls back to the default, and says so, as the audio window does. `--silent` (a test run): no device at all, the clock runs on a timer. |
| Sounds | `play`, `stop`, `stopAll`, `pause`, `resume`, `seek`, `cut`, `loop`, `region`, `rate`, `move` | A sound that was decoded ahead (`decode`, kept by `keep`) starts on the next buffer and loops to the sample (`mode` exact). Any other sound streams from disk through a decoding thread and a ring buffer. `rate` is varispeed (the pitch moves with it); keep-pitch is not in this version. |
| Files | `decode`, `keep`, `probe` | `decoded` and `duration` and `missing` as the audio window reports them. WAV, AIFF, MP3, FLAC, Ogg/Vorbis, AAC/M4A (symphonia). |
| Levels | `fade` (with `shape`), `others`, `masterDb`, `master`, `bus`, `buses`, `limiter`, `play`'s `gainDb`, `envelope` and `pan` | Every change of level is a ramp computed on the audio thread, per sample. The limiter is the last thing before each pair of outputs, as now. |
| Where things are | `where`, events `where`, `ended`, `level` | `level` about 30 times a second: the same fields the audio window sends. |
| Measuring itself | `ec-audio measure`, `ec-audio listen` | GO-to-output latency and its spread, by the program's own clock and the device's own timestamps; with `--loopback <input>` (a cable, or BlackHole, from an output back to an input) as found in the recorded input, stamped by the input's own clock. `listen` hears clicks on an input (and records it) for measuring another program the same way. |
| Saying how it is doing | `level`'s `xruns`, `starved`, `load` | `xruns`: buffers the device played that the engine never filled, since it started (a gap in the device's own clock between two callbacks); the host writes each new one in the show log. `starved`: frames a streamed sound had nothing decoded for. `load`: the busiest buffer since the last `level`, as a share of its own time. |
| A test's capture | `--capture FILE.wav` | Off unless given. Every buffer handed to the device, written to a 32-bit float WAV (a new file at each change of rate or outputs), each buffer's moment beside it (`FILE.blocks.csv`) and each command as it was taken (`FILE.cmds.jsonl`). Through a ring and a writer thread: the callback copies and never waits. |

Not done yet (each says so by `operror`, and the sound plays without it): sound design (`design`,
`sweep`, `ir`, a `play`'s `own.chain`/`own.eq`), outputs of its own for a sound of more than two channels (`own.outputs` with more than two rows; one or two rows are done: each channel into the outputs its row names, by its bus's fader and not into its bus's pair, an output the device has not got getting nothing), the ducker (`ducker`,
`duck`), sends (`fx`), the monitor feed, lines over a sound other than Volume and Pan
(`automation`), a Mic cue (`play` with `mic`: the mic rig is here, below), recording, the mic rig's Record and Replay, LTC
in and out, keep-pitch rate. While the native engine is chosen, the audio
window still runs for what is not sound: MIDI (Web MIDI), and reading a file's peaks and samples for the waveform and
the tempo (`peaks`, `pcm`).

## Details found by measuring (docs/internal/native-qa.md)

- **When a buffer is heard, on macOS.** cpal says a buffer plays one buffer after its callback, whatever the device.
  The engine reads the buffer's own CoreAudio host time out of cpal's timestamp and adds the device's own latency
  and its stream's (`mac.rs`), as Chromium does for `outputLatency`; `measure` and `where` use that moment.
- **Listing the devices takes a third of a second on macOS**, so it is done on a helper thread: a GO sent after a
  `devices` or a `sink` is not kept waiting behind it.
- **The mixer is parked between buffers** (`Park` in `device.rs`: one pointer, swapped, never a lock). A device's
  callback takes it for the length of a buffer and puts it back; to move to another device the control thread takes
  it from where it is parked, and the old device's callback, finding nothing, writes silence until it is closed. So a
  device that has died (no more callbacks, ever) still gives the mixer up with every sound in it where it was, and
  they play on from there on the device opened next. (Before, the mixer was inside the callback and was asked for
  through a queue: a dead device never answered, 1.5 s went by, and what was playing was lost.) Run on BlackHole:
  the output opened again twice under a playing sound, and once more by a name that is not there; the sound's place
  went on through each. A device really pulled has not been tried.
- **A streamed file with one channel is heard on every output**, as a decoded mono sound is. A mono AAC in an M4A
  does not say how many channels it has and was taken for two, with the second silent: it played on the left alone
  (seen on BlackHole's meters; a mono WAV, and the same M4A now, read the same on both).
- **Devices plugged in or taken out are said.** The engine listens to CoreAudio for a change of the devices or of the
  system's default output, and says `devices` (as the audio window does on `devicechange`), so the host's fallback
  and return work; on the system default, it follows a new default, as the window's context does. On Windows it
  listens to the system's `IMMNotificationClient` (`win.rs`) for the same.
- **A device that stops asking for sound has failed.** A real device's buffers come every few milliseconds; one that
  has asked for none in 250 ms (`STALL_NS`, `control.rs`) is said to have failed, once, as a device error is, and
  the host moves the show to the default. Found on Windows, where a USB interface pulled out stops at once but is
  said to have gone some 2.6 s later, and is named the system's default for that long: so the default, while it is
  still the device that stalled, is taken to be every other output in turn (the same interface's other outputs last;
  they die with it). A gap in the engine itself (the computer asleep) is not blamed on the device.
- **An M4A's encoder priming is left out** (its `iTunSMPB` tag: AAC's 2112 frames of silence at the start, and its
  padding at the end), as Chromium leaves it out; MP3's is left out by symphonia from its LAME header.
- **A file too long to hold is not decoded** (more than 2²⁸ samples: about 46 minutes of stereo at 48 kHz): `decoded`
  says why, and it streams. With the native engine the host does not read a file's bytes to decode it.

## The arithmetic both sides use

Fade shapes, the Volume and Pan lines, and a knob's scale are drawn by the window (TypeScript) and played by the
engine (Rust). They are written twice, and held to one answer: `test/native-audio.test.ts` asks
`core/audio/curves.ts` and `core/audio/lanes.ts` for values at many points and the native engine's own tests read the
same vectors (`native/audio/tests/vectors.json`, written by `npm run native:vectors`).

## Not verified yet

Run on one Mac with no interface (docs/internal/native-qa.md): BlackHole (a digital loopback), RØDE's
virtual devices and the built-in speakers, measured through the capture and the loopback; the scripts are
`native/audio/qa/` and `test/native-qa/webaudio.ts`, and `EC_SMOKE_NATIVE=1 npm run smoke` runs the smoke run on this
engine (what fails there, and why, is in that report). Not yet: an audio interface (its latency, a real analogue
round trip, more than two outputs), a Video cue's sound (WebM's Opus: symphonia has no decoder for it, so
the cue is unplayable on this engine), Linux (ALSA), and listening to any of it. Since then: a MOTU M6 on a Mac (in
`CLAUDE.md`'s list), and on Windows 10 (WASAPI, 2026-11-30): its digital Loopback input heard every sample sent,
within one step of 24 bits; 10 minutes of 32 sounds with no buffer missed; outputs changed under a playing sound;
its cable pulled under a playing sound (0.3 s of silence, then the computer's output, and back when it returned).
