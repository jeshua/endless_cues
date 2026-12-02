//! The mic rig in the native engine, through the control thread as the host drives it (no device: a test run's
//! stand-in tone a channel, as the audio window's).

mod common;
use common::*;
use serde_json::{json, Value};

fn strip(id: &str, ch: u32, voice: Option<Value>) -> Value {
    let (name, chain) = match &voice {
        Some(c) => ("v", c.clone()),
        None => ("", Value::Null),
    };
    json!({ "id": id, "channel": ch, "bus": "voice", "level": 0, "pan": 0, "mute": false, "mix": 1, "ceiling": -3,
            "front": { "trim": 0, "lowCut": 100 }, "voice": name, "chain": chain, "eq": null })
}
fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0f32, |a, v| a.max(v.abs()))
}
fn rig() -> Rig {
    let mut r = Rig::new(2);
    r.control.silent_input = true;
    r.cmd(json!({ "op": "buses", "list": [{ "id": "voice", "db": 0 }, { "id": "music", "db": 0 }] }));
    r
}

#[test]
fn the_rig_comes_on_its_strips_are_heard_on_their_bus_and_metered() {
    let mut r = rig();
    r.cmd(json!({ "op": "mics", "on": true, "input": "", "strips": [strip("a", 1, None), strip("b", 3, None)] }));
    let said = r.said();
    let inp = said.iter().find(|e| e["type"] == "mics-input").expect("the input said");
    assert_eq!(inp["ok"], true);
    assert_eq!(inp["channels"], 8);
    let out = r.left(48000);
    let p = peak(&out[24000..]);
    assert!(p > 0.05 && p < 0.25, "two stand-ins (−23 dBFS each) on the voice bus: {p}");
    r.control.level();
    let lv = r.said().into_iter().find(|e| e["type"] == "level").unwrap();
    for id in ["a", "b"] {
        let m = &lv["mics"][id];
        assert_eq!(m["in"], -23.0, "{id}: {m}");
        assert!(m["out"].as_f64().unwrap() > -30.0, "{id}: {m}");
    }
}

#[test]
fn mute_lands_a_voice_change_is_clean_a_strip_let_go_and_the_rig_off_is_silence() {
    let mut r = rig();
    r.cmd(json!({ "op": "mics", "on": true, "strips": [strip("a", 1, None)] }));
    r.left(9600);
    // muted
    let mut s = strip("a", 1, None);
    s["mute"] = json!(true);
    r.cmd(json!({ "op": "mics", "on": true, "strips": [s] }));
    let out = r.left(9600);
    assert!(peak(&out[4800..]) < 1e-6, "muted");
    // on again, with a voice (down an octave and a room), then another: every sample finite, never silent for long
    r.cmd(json!({ "op": "mics", "on": true, "strips": [strip("a", 1, Some(json!({ "pitch": { "semitones": -12 }, "reverb": { "decay": 1.2, "mix": 0.3 } })))] }));
    let out = r.left(24000);
    assert!(out.iter().all(|v| v.is_finite()));
    assert!(peak(&out[12000..]) > 0.02);
    r.cmd(json!({ "op": "mics", "on": true, "strips": [strip("a", 1, Some(json!({ "highpass": { "hz": 400, "slope": 24 }, "lowpass": { "hz": 3000, "slope": 24 } })))] }));
    let out = r.left(24000);
    let worst = out.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0f32, f32::max);
    assert!(worst < 0.05, "the change of voice crossfades: the largest step is {worst}");
    // let go: gone within its mute
    r.cmd(json!({ "op": "mics", "on": true, "strips": [] }));
    let out = r.left(9600);
    assert!(peak(&out[2400..]) < 1e-6, "a strip taken away is silent");
    // the rig off
    r.cmd(json!({ "op": "mics", "on": true, "strips": [strip("a", 1, None)] }));
    r.left(4800);
    r.cmd(json!({ "op": "mics", "on": false }));
    let out = r.left(9600);
    assert!(peak(&out[2400..]) < 1e-6, "the rig off");
}

#[test]
fn whatever_the_level_nothing_reaches_the_bus_over_the_strips_ceiling() {
    let mut r = rig();
    let mut s = strip("a", 1, None);
    s["level"] = json!(12);
    s["front"] = json!({ "trim": 24, "lowCut": 100, "comp": false, "expander": false });
    s["ceiling"] = json!(-6);
    r.cmd(json!({ "op": "mics", "on": true, "strips": [s] }));
    let out = r.left(48000);
    let p = peak(&out[2400..]);
    let ceil = 10f32.powf(-6.0 / 20.0);
    assert!(p <= ceil + 1e-4, "a stand-in at +24 trim and +12 level: {p} against a ceiling of {ceil}");
    assert!(p > ceil * 0.9);
    r.control.level();
    let lv = r.said().into_iter().find(|e| e["type"] == "level").unwrap();
    // (+1 dBFS in, +12 of level, held at −6: about 19 dB taken off)
    assert!(lv["mics"]["a"]["gr"].as_f64().unwrap() < -15.0, "its meters say how much the ceiling took: {}", lv["mics"]["a"]);
}

#[test]
fn recording_and_replaying_say_they_are_not_here_yet() {
    let mut r = rig();
    r.cmd(json!({ "op": "mics", "on": true, "strips": [strip("a", 1, None)] }));
    r.said();
    r.cmd(json!({ "op": "mics-replay", "on": true, "files": [] }));
    let said = r.said();
    assert!(said.iter().any(|e| e["type"] == "mics-replay" && e["ok"] == false));
}
