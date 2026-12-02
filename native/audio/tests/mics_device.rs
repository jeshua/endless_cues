//! The mic rig across what happens to a device: a mixer made again (the old device never gave its mixer back), the
//! output's rate changed under it, and an input that stops sending with no error. No device: pretended outputs, and
//! an input's callback stood in for by its shared counts.

use crossbeam_channel::{unbounded, Receiver};
use ec_audio::control::{Control, Opened, Output};
use ec_audio::device::engine;
use ec_audio::mixer::{Mixer, Msg};
use ec_audio::rig::InputShared;
use ec_audio::shared::{now_ns, Meters};
use rtrb::Producer;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// An output that opens at `sr`, and (with `slot`) never gets its mixer back: a new one is made, and put there.
struct Pretend {
    sr: f64,
    slot: Option<Rc<RefCell<Option<Mixer>>>>,
    meters: Arc<Meters>,
}
impl Output for Pretend {
    fn lister(&self) -> Box<dyn FnOnce() -> Value + Send> {
        Box::new(|| json!({ "list": [], "inputs": [], "current": "default" }))
    }
    fn open(&mut self, _id: Option<&str>, _tx: &mut Producer<Msg>) -> Opened {
        let fresh = self.slot.as_ref().map(|slot| {
            let (m, ends) = engine(self.sr, 2, self.meters.clone());
            *slot.borrow_mut() = Some(m);
            (ends.tx, ends.rx)
        });
        Opened { sr: self.sr, channels: 2, id: "default".into(), fresh, error: None }
    }
}

fn make(sr: f64, out: impl FnOnce(Arc<Meters>) -> Pretend) -> (Control, Mixer, Receiver<String>) {
    let meters = Arc::new(Meters::default());
    let (ev_tx, events) = unbounded();
    let (in_tx, _in_rx) = unbounded();
    let (mixer, ends) = engine(sr, 2, meters.clone());
    let mut c = Control::new(sr, 2, ends, ev_tx, in_tx, Box::new(out(meters)));
    c.inline = true;
    c.silent_input = true;
    c.command(&json!({ "op": "buses", "list": [{ "id": "voice", "db": 0 }] }));
    (c, mixer, events)
}
fn rig(low_cut: f64, mute: bool) -> Value {
    json!({ "op": "mics", "on": true, "strips": [{ "id": "a", "channel": 1, "bus": "voice", "level": 0, "pan": 0, "mute": mute, "mix": 1,
            "ceiling": -3, "front": { "lowCut": low_cut }, "voice": "", "chain": null, "eq": null }] })
}
/// `frames` of the left output.
fn left(m: &mut Mixer, c: &mut Control, frames: usize) -> Vec<f32> {
    let mut out = vec![0f32; frames * 2];
    for chunk in out.chunks_mut(256 * 2) {
        m.render(chunk, 0, 0);
    }
    c.poll();
    out.chunks(2).map(|f| f[0]).collect()
}
fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0f32, |a, v| a.max(v.abs()))
}
fn said(events: &Receiver<String>) -> Vec<Value> {
    events.try_iter().map(|s| serde_json::from_str(&s).unwrap()).collect()
}

#[test]
fn on_a_mixer_made_again_the_rig_is_made_again_whole_and_still_answers() {
    let slot = Rc::new(RefCell::new(None));
    let s2 = slot.clone();
    let (mut c, mut old, events) = make(48000.0, move |meters| Pretend { sr: 48000.0, slot: Some(s2), meters });
    c.command(&rig(80.0, false));
    assert!(peak(&left(&mut old, &mut c, 24000)[12000..]) > 0.02, "heard on the first mixer");
    c.open(None).unwrap();
    let mut fresh = slot.borrow_mut().take().expect("a new mixer");
    let out = left(&mut fresh, &mut c, 24000);
    assert!(peak(&out[12000..]) > 0.02, "heard on the new one: {}", peak(&out[12000..]));
    said(&events);
    c.level();
    let lv = said(&events).into_iter().find(|e| e["type"] == "level").unwrap();
    assert!(lv["mics"]["a"]["out"].as_f64().unwrap() > -30.0, "its meters are the new strip's: {}", lv["mics"]);
    // and a change made afterwards reaches it
    c.command(&rig(80.0, true));
    let out = left(&mut fresh, &mut c, 9600);
    assert!(peak(&out[4800..]) < 1e-6, "muted on the new mixer");
}

#[test]
fn at_a_new_rate_every_strip_is_made_again_at_it() {
    let (mut c, mut m, _events) = make(48000.0, |meters| Pretend { sr: 96000.0, slot: None, meters });
    // a low cut at 300 Hz on the stand-in's 220 Hz: some 11 dB down when it is tuned to the rate it runs at
    c.command(&rig(300.0, false));
    left(&mut m, &mut c, 24000);
    m.set_device(96000.0, 2);
    c.open(None).unwrap();
    let moved = peak(&left(&mut m, &mut c, 96000)[48000..]);
    // the same rig made at 96 kHz from the start
    let (mut c2, mut m2, _e2) = make(96000.0, |meters| Pretend { sr: 96000.0, slot: None, meters });
    c2.command(&rig(300.0, false));
    let made = peak(&left(&mut m2, &mut c2, 96000)[48000..]);
    let off = 20.0 * (moved / made).log10();
    assert!(off.abs() < 0.5, "{moved} after the move, {made} made at the rate: {off:.2} dB apart");
}

#[test]
fn an_input_that_sends_nothing_is_said_to_have_gone_and_to_be_back_and_its_counts_are_said() {
    let (mut c, _m, events) = make(48000.0, |meters| Pretend { sr: 48000.0, slot: None, meters });
    c.command(&rig(80.0, false));
    let shared = Arc::new(InputShared::default());
    shared.last_ns.store(now_ns(), Relaxed);
    c.mics_watch_as_open(shared.clone(), "An interface", 2);
    said(&events);
    let poll = |c: &mut Control, ms: u64, sending: bool| {
        let until = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < until {
            if sending {
                shared.last_ns.store(now_ns(), Relaxed);
            }
            c.poll();
            std::thread::sleep(Duration::from_millis(4));
        }
    };
    poll(&mut c, 150, true);
    assert!(said(&events).iter().all(|e| e["type"] != "mics-input"), "sending: nothing said");
    poll(&mut c, 400, false);
    let gone: Vec<Value> = said(&events).into_iter().filter(|e| e["type"] == "mics-input").collect();
    assert_eq!(gone.len(), 1, "said once: {gone:?}");
    assert_eq!(gone[0]["ok"], false);
    assert_eq!(gone[0]["lost"], true);
    poll(&mut c, 100, true);
    let back: Vec<Value> = said(&events).into_iter().filter(|e| e["type"] == "mics-input").collect();
    assert_eq!(back.len(), 1, "back, said once: {back:?}");
    assert_eq!(back[0]["ok"], true);
    // what its ring has done, in the level event
    shared.dropped.store(3, Relaxed);
    shared.dry.store(1, Relaxed);
    shared.quantum.store(512, Relaxed);
    c.level();
    let lv = said(&events).into_iter().find(|e| e["type"] == "level").unwrap();
    assert_eq!(lv["micsInput"], json!({ "dropped": 3, "repeated": 0, "dry": 1, "jumps": 0, "overflow": 0, "buffer": 512 }));
}
