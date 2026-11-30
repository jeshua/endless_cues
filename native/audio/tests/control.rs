//! The control thread on its own: what it does while something slow is going on.

use crossbeam_channel::unbounded;
use ec_audio::control::{Control, In, Opened, Output};
use ec_audio::device::engine;
use ec_audio::mixer::Msg;
use ec_audio::pcm::Pcm;
use ec_audio::shared::Meters;
use rtrb::Producer;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A device whose list takes as long as CoreAudio's (a third of a second).
struct Slow;
impl Output for Slow {
    fn lister(&self) -> Box<dyn FnOnce() -> Value + Send> {
        Box::new(|| {
            std::thread::sleep(Duration::from_millis(300));
            json!({ "list": [{ "id": "default", "label": "System default" }], "inputs": [], "current": "default" })
        })
    }
    fn open(&mut self, _id: Option<&str>, _tx: &mut Producer<Msg>) -> Opened {
        Opened { sr: 48000.0, channels: 2, id: "default".into(), fresh: None, error: None }
    }
}

#[test]
fn a_go_is_not_kept_waiting_by_the_list_of_devices() {
    let meters = Arc::new(Meters::default());
    let (ev_tx, events) = unbounded();
    let (in_tx, in_rx) = unbounded();
    let (_mixer, ends) = engine(48000.0, 2, meters);
    let mut c = Control::new(48000.0, 2, ends, ev_tx, in_tx, Box::new(Slow));
    c.insert("/a.wav", Pcm::new(48000, 2, vec![0.1; 4800]));
    let t = Instant::now();
    c.command(&json!({ "op": "devices" }));
    c.command(&json!({ "op": "play", "key": "a", "file": "/a.wav", "exact": true }));
    assert!(t.elapsed() < Duration::from_millis(50), "the play was taken at once: {:?}", t.elapsed());
    let first: Value = serde_json::from_str(&events.recv_timeout(Duration::from_secs(1)).unwrap()).unwrap();
    assert_eq!(first["type"], "mode", "the play is said before the devices are");
    // the list arrives later, from its helper, for the control thread to say
    match in_rx.recv_timeout(Duration::from_secs(2)).unwrap() {
        In::Events(list) => assert_eq!(list[0]["type"], "devices"),
        _ => panic!("the devices"),
    }
}

/// What `stalled` heard: the events of the control thread, polled every 4 ms for `ms` (as the program's loop does).
fn polled(c: &mut Control, events: &crossbeam_channel::Receiver<String>, ms: u64) -> Vec<Value> {
    let until = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < until {
        c.poll();
        std::thread::sleep(Duration::from_millis(4));
    }
    events.try_iter().map(|l| serde_json::from_str(&l).unwrap()).filter(|e: &Value| e["type"] == "ctx").collect()
}

#[test]
fn a_device_that_stops_asking_for_sound_is_said_to_have_failed_once() {
    use ec_audio::shared::now_ns;
    use std::sync::atomic::Ordering::Relaxed;
    let meters = Arc::new(Meters::default());
    let (ev_tx, events) = unbounded();
    let (in_tx, _in_rx) = unbounded();
    let (_mixer, ends) = engine(48000.0, 2, meters.clone());
    let mut c = Control::new(48000.0, 2, ends, ev_tx, in_tx, Box::new(Slow));
    c.watch_stall = true;
    // not before its first buffer
    assert!(polled(&mut c, &events, 300).is_empty(), "nothing said of a device that has not started");
    // a device asking every 5 ms: nothing said
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(400) {
        meters.called_ns.store(now_ns(), Relaxed);
        c.poll();
        std::thread::sleep(Duration::from_millis(4));
    }
    assert!(events.try_iter().all(|l| !l.contains("\"ctx\"")), "nothing said of a device that is asking");
    // then it stops: said once, within the limit and a little
    let stopped = Instant::now();
    let said = polled(&mut c, &events, 600);
    assert_eq!(said.len(), 1, "said once: {said:?}");
    assert_eq!(said[0]["error"], true);
    assert!(stopped.elapsed() >= Duration::from_millis(250));
    // opened again: not said again until the new stream has asked and then stopped
    c.open(None).unwrap();
    assert!(polled(&mut c, &events, 400).is_empty(), "a new stream that has not asked yet is not stalled");
}

#[test]
fn a_gap_in_this_program_itself_is_not_the_device_failing() {
    use ec_audio::shared::now_ns;
    use std::sync::atomic::Ordering::Relaxed;
    let meters = Arc::new(Meters::default());
    let (ev_tx, events) = unbounded();
    let (in_tx, _in_rx) = unbounded();
    let (_mixer, ends) = engine(48000.0, 2, meters.clone());
    let mut c = Control::new(48000.0, 2, ends, ev_tx, in_tx, Box::new(Slow));
    c.watch_stall = true;
    meters.called_ns.store(now_ns(), Relaxed);
    c.poll();
    // the whole program held up (the computer asleep) past the limit: the device is given its time again
    std::thread::sleep(Duration::from_millis(400));
    c.poll();
    assert!(events.try_iter().all(|l| !l.contains("\"ctx\"")), "a program that was not running blames no device");
    meters.called_ns.store(now_ns(), Relaxed);
    assert!(polled(&mut c, &events, 100).is_empty());
}
