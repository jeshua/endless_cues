//! The audio thread never allocates or frees memory: every render here runs under assert_no_alloc, whose
//! allocator stops the test at the first allocation or free on this thread while it is on. The scene asks for
//! everything the mixer does: starts, stops, a sound ending, fades with shapes, a held loop, a move, a rate ramp, a
//! cut, the lines, a stream, buses and the master. (assert_no_alloc checks only in a debug build, so the test is one.)
#![cfg(debug_assertions)]

use assert_no_alloc::{assert_no_alloc, AllocDisabler};

#[global_allocator]
static A: AllocDisabler = AllocDisabler;

mod common;
use common::*;
use serde_json::json;

fn render(rig: &mut Rig, frames: usize) {
    let mut out = vec![0f32; frames * rig.ch];
    let mixer = &mut rig.mixer;
    assert_no_alloc(|| {
        for chunk in out.chunks_mut(256 * 2) {
            mixer.render(chunk, 0, 0);
        }
    });
    rig.control.poll();
}

#[test]
fn rendering_allocates_nothing() {
    let mut rig = Rig::new(2);
    rig.insert("/r.wav", ramp(48000 * 4, 2));
    rig.insert("/short.wav", dc(2000, 1, 0.1));
    let streamed = wav("noalloc.wav", 2.0, 44100, 2, 0.1);
    rig.cmd(json!({ "op": "buses", "list": [{ "id": "music", "db": -3 }, { "id": "fx", "db": 0, "out": 3 }] }));
    rig.cmd(json!({ "op": "play", "key": "a", "file": "/r.wav", "bus": "music", "envelope": [[0, -6], [1, 0, 0.5]], "automation": { "pan": [[0, -50], [2, 50]] } }));
    rig.cmd(json!({ "op": "play", "key": "b", "file": "/short.wav", "pan": 30 }));
    rig.cmd(json!({ "op": "play", "key": "s", "file": streamed.to_str().unwrap(), "gainDb": -6 }));
    render(&mut rig, 4800);
    // the stream's thread has had time to fill its ring before it is needed
    std::thread::sleep(std::time::Duration::from_millis(300));
    render(&mut rig, 48000);
    rig.cmd(json!({ "op": "region", "key": "a", "start": 1.0, "end": 1.25 }));
    rig.cmd(json!({ "op": "fade", "key": "a", "db": -12, "secs": 0.5, "shape": (0..65).map(|i| i as f64 / 64.0).collect::<Vec<_>>() }));
    rig.cmd(json!({ "op": "rate", "key": "s", "rate": 1.5, "secs": 0.5 }));
    rig.cmd(json!({ "op": "masterDb", "db": -3, "secs": 0.2 }));
    rig.cmd(json!({ "op": "bus", "name": "music", "db": -10, "secs": 0.3 }));
    rig.cmd(json!({ "op": "others", "key": "a", "db": -6, "secs": 0.1 }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "move", "key": "a", "to": 2.0, "region": { "start": 2.0, "end": 2.5 }, "sync": { "at": 1.1, "lead": 0.05, "xf": 0.05, "blend": "fade" } }));
    rig.cmd(json!({ "op": "lanes", "key": "a", "envelope": [[0, 0]], "pan": -20 }));
    rig.cmd(json!({ "op": "pause", "key": "s" }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "resume", "key": "s" }));
    rig.cmd(json!({ "op": "cut", "key": "a", "at": 2.3 }));
    rig.cmd(json!({ "op": "seek", "key": "a", "t": 2.1 }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "stop", "key": "a" }));
    rig.cmd(json!({ "op": "play", "key": "c", "file": "/short.wav", "own": { "audition": 1 } }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "stopAll" }));
    render(&mut rig, 4800);
    let said = rig.said();
    assert!(of(&said, "ended").iter().any(|e| e["key"] == "b"), "the short one ended, under the assert");
}

#[test]
fn the_mic_rig_allocates_nothing_on_the_audio_thread() {
    let mut rig = Rig::new(2);
    rig.control.silent_input = true;
    rig.cmd(json!({ "op": "buses", "list": [{ "id": "voice", "db": 0 }] }));
    let s = |id: &str, ch: u32, voice: serde_json::Value, mute: bool, level: f64| {
        json!({ "id": id, "channel": ch, "bus": "voice", "level": level, "pan": -30, "mute": mute, "mix": 0.8, "ceiling": -3, "front": { "lowCut": 120 },
                "voice": if voice.is_null() { "" } else { "v" }, "chain": voice, "eq": { "mid": 3 } })
    };
    let every = json!({ "pitch": { "semitones": -12 }, "reverb": { "decay": 1.0, "mix": 0.3 }, "delay": { "time": 0.2, "feedback": 0.3, "pingpong": true }, "chorus": {}, "comp": {},
                        "gate": {}, "drive": {}, "crush": {}, "tremolo": {}, "autopan": {}, "stereo": { "width": 1.5 }, "highpass": { "slope": 48 }, "lowpass": {} });
    rig.cmd(json!({ "op": "mics", "on": true, "strips": [s("a", 1, every.clone(), false, 0.0), s("b", 2, serde_json::Value::Null, false, -6.0)] }));
    render(&mut rig, 24000);
    // a voice changed, a mute, a level moved, the channel moved, a strip let go and one added: all under the assert
    rig.cmd(json!({ "op": "mics", "on": true, "secs": 0.2, "strips": [s("a", 3, json!({ "lowpass": { "hz": 700 } }), false, 6.0), s("b", 2, every.clone(), true, -6.0)] }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "mics", "on": true, "strips": [s("c", 4, serde_json::Value::Null, false, 0.0)] }));
    render(&mut rig, 24000);
    // a take into it, round a stretch, a voice turned meanwhile, and its input back
    let take = wav("noalloc-take.wav", 1.0, 48000, 1, 0.2);
    rig.cmd(json!({ "op": "mics-replay", "on": true, "loop": true, "region": { "start": 0.2, "end": 0.4 }, "files": [{ "strip": "c", "file": take.to_str().unwrap() }] }));
    render(&mut rig, 24000);
    rig.cmd(json!({ "op": "mics", "on": true, "strips": [s("c", 4, json!({ "lowpass": { "hz": 900 } }), false, 0.0)] }));
    render(&mut rig, 12000);
    rig.cmd(json!({ "op": "mics", "on": true, "strips": [s("c", 4, json!({ "lowpass": { "hz": 1500 } }), false, 0.0)] }));
    render(&mut rig, 12000);
    rig.cmd(json!({ "op": "mics-replay", "on": false }));
    render(&mut rig, 9600);
    rig.cmd(json!({ "op": "mics", "on": false }));
    render(&mut rig, 4800);
}

/// The rig's input as a device fills it: started, steady, a backlog let go, frames dropped and repeated against a
/// drifting clock, and run dry; every read under the assert.
#[test]
fn the_mic_rigs_input_ring_allocates_nothing_whatever_it_does() {
    use ec_audio::micdsp::FrontParams;
    use ec_audio::rig::{InputSide, Rig as MicRig, RigMsg, Strip, StripSet};
    use ec_audio::voice::{Bin, Trash};
    use std::sync::atomic::Ordering::Relaxed;
    struct Keep(Vec<Trash>);
    impl Bin for Keep {
        fn put(&mut self, t: Trash) {
            self.0.push(t);
        }
    }
    let mut bin = Keep(Vec::with_capacity(64));
    let (mut tx, rx) = rtrb::RingBuffer::<f32>::new(48000 * 2);
    let side = Box::new(InputSide::new(rx, 2, 256, 48000.0));
    let shared = side.shared.clone();
    let mut mic = MicRig::default();
    let set = StripSet {
        channel: 1,
        bus: Some(0),
        front: FrontParams::default(),
        level: 0.0,
        pan: 0.0,
        mute: false,
        mix: 1.0,
        ceiling: -3.0,
        has_voice: false,
        gain: 0.0,
        secs: 0.0,
    };
    mic.apply(RigMsg::Add(Box::new(Strip::new(1, &set, None, 48000.0))), 48000.0, &mut bin);
    mic.apply(RigMsg::Input(Some(side)), 48000.0, &mut bin);
    mic.out_frames = 256;
    let (mut l, mut r) = (vec![0f32; 256], vec![0f32; 256]);
    let mut t = 0.0f64;
    let mut push = |tx: &mut rtrb::Producer<f32>, frames: usize| {
        for _ in 0..frames {
            let v = (0.3 * (t * 0.05).sin()) as f32;
            t += 1.0;
            let _ = tx.push(v);
            let _ = tx.push(v);
        }
    };
    // (frames pushed before each read of 256: in step, a backlog, a fast clock, a slow one, nothing)
    let plan: Vec<usize> = std::iter::repeat_n(256, 200)
        .chain([6000])
        .chain((0..1600).map(|i| if i % 8 == 0 { 257 } else { 256 }))
        .chain((0..1600).map(|i| if i % 8 == 0 { 255 } else { 256 }))
        .chain(std::iter::repeat_n(0, 20))
        .collect();
    for (b, frames) in plan.into_iter().enumerate() {
        push(&mut tx, frames);
        assert_no_alloc(|| {
            l.fill(0.0);
            r.fill(0.0);
            let mut buses = [(&mut l[..], &mut r[..])];
            mic.render(256, 48000.0, b as u64 * 256, &mut buses, &mut bin);
        });
    }
    for (what, n) in [("dropped", &shared.dropped), ("repeated", &shared.repeated), ("jumps", &shared.jumps), ("dry", &shared.dry)] {
        assert!(n.load(Relaxed) > 0, "the ring {what} under the assert");
    }
}
