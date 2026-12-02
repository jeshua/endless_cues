//! The control thread: reads the host's commands (the audio window's, app/audio/preload.ts `AudioCommand`, with a
//! file given by its path), turns each into what the audio thread does (`Msg`), and says what happened in the audio
//! window's events (`AudioEvent`). It may allocate, wait and read files; the audio thread never does.

use crate::arith::{db_of, to_lin, Point};
use crate::fx::Chain;
use crate::micdsp::FrontParams;
use crate::mixer::{db1, Back, Bus, Msg, BLOCK};
use crate::params::SHAPE_MAX;
use crate::pcm::{self, path_of, Pcm};
use crate::rig::{InputShared, RigMsg, Strip, StripSet, StripShared};
use crate::shared::{now_ns, BusShared, Meters, VoiceShared, MAX_OUT};
use crate::stream::{self, StreamInfo};
use crate::voice::{BufHead, Head, Into, Lanes, Out, Own, StreamHead, Voice, OWN_MAX};
use crossbeam_channel::Sender;
use rtrb::{Consumer, Producer};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// What reaches the control thread: a line from the host, or word from one of its helpers.
pub enum In {
    Line(String),
    Decoded {
        file: String,
        path: String,
        result: Result<Pcm, String>,
        quiet: bool,
    },
    Events(Vec<Value>),
    StreamFailed {
        id: u64,
        key: String,
        detail: String,
    },
    DeviceError(String),
    /// the stream must be made again on the device it was on (the device's rate was changed under it)
    StreamInvalid,
    /// the computer's devices changed (true: its default output did)
    DevicesChanged(bool),
    /// the mic rig's input stream has failed (its device gone)
    InputLost(String),
    /// the mic rig's input stream must be made again (its device's format was changed under it)
    InputChanged,
    Quit,
}

/// The device side, as the control thread drives it: what devices there are, and opening one.
pub trait Output {
    /// The `devices` event's fields (`list`, `inputs`, `current`), worked out by what this gives, which may be slow
    /// (listing CoreAudio's devices takes a third of a second) and so is run off the control thread.
    fn lister(&self) -> Box<dyn FnOnce() -> Value + Send>;
    /// Opens an output (None: the system's default), moving the mixer over to it. Says the rate, outputs and id
    /// of the device it is on afterwards (the old one, if the new one would not open: `error` says why), and, if
    /// the mixer could not be got back from the old device, the queues of a new one.
    fn open(&mut self, id: Option<&str>, tx: &mut Producer<Msg>) -> Opened;
    /// The device it is on has stopped asking for sound: until it has left the system's list (or is asked for by
    /// name), the system's default is not taken to mean it (Windows goes on naming a pulled device the default for
    /// some seconds).
    fn stalled(&mut self) {}
}

/// The control thread's ends of the mixer: its queue in, its queue back, its meters.
pub struct Ends {
    pub tx: Producer<Msg>,
    pub rx: Consumer<Back>,
    pub meters: Arc<Meters>,
}

pub struct Opened {
    pub sr: f64,
    pub channels: usize,
    pub id: String,
    pub fresh: Option<(Producer<Msg>, Consumer<Back>)>,
    pub error: Option<String>,
}

/// No device at all (a test run, or an offline render): every open is refused.
pub struct NoOutput(pub f64, pub usize);
impl Output for NoOutput {
    fn lister(&self) -> Box<dyn FnOnce() -> Value + Send> {
        Box::new(|| json!({ "list": [], "inputs": [], "current": { "type": "none" } }))
    }
    fn open(&mut self, _id: Option<&str>, _tx: &mut Producer<Msg>) -> Opened {
        Opened { sr: self.0, channels: self.1, id: "default".into(), fresh: None, error: Some("a test run opens no audio device".into()) }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Buf,
    Stream,
}

/// A sound the control thread knows is playing.
struct Rec {
    id: u64,
    shared: Arc<VoiceShared>,
    file: String,
    kind: Kind,
    stream: Option<Arc<StreamInfo>>,
    paused: bool,
    underruns: u64,
}

struct BusRec {
    idx: usize,
    db: f64,
    out: f64,
    shared: Arc<BusShared>,
}

pub struct Control {
    pub sr: f64,
    pub channels: usize,
    tx: Producer<Msg>,
    rx: Consumer<Back>,
    meters: Arc<Meters>,
    events: Sender<String>,
    helpers: Sender<In>,
    /// decode and probe here and now, not on a helper thread (tests, `measure`)
    pub inline: bool,
    out: Box<dyn Output>,
    device: String,
    voices: HashMap<String, Rec>,
    ids: HashMap<u64, String>,
    next_id: u64,
    buses: HashMap<String, BusRec>,
    bus_count: usize,
    cache: HashMap<String, Arc<Pcm>>,
    decoding: HashSet<String>,
    said: HashSet<(String, String)>,
    trims: Vec<f64>,
    master_db: f64,
    master_gain: Option<f64>,
    limiter: bool,
    outch_said: String,
    /// frames a stream had nothing decoded for, all streams, since the program started
    starved: u64,
    /// when a line that was not a command was last said (ns)
    bad_said_ns: u64,
    /// a real device is watched for buffers it stops asking for (`stalled`), and whether that has been said
    pub watch_stall: bool,
    stall_said: bool,
    /// when the stall was last looked for (ns): a gap in that is this program not running (the computer asleep), not
    /// the device
    stall_looked_ns: u64,
    /// the mic rig, as the control thread knows it
    mics: Mics,
    /// a test run: the rig is fed stand-in tones, never an input
    pub silent_input: bool,
    /// frames per buffer asked of the devices (the input's ring is held at about one of them)
    pub buffer: u32,
}

/// One strip of the rig: its key on the audio thread, its settings as last sent, its voice's key, its meters.
struct MicRec {
    key: u64,
    set: StripSet,
    voice: String,
    /// its voice's tools (`Chain::sig`): a voice with the same is a knob turned, not another voice
    sig: String,
    shared: Arc<StripShared>,
    trim: f64,
}

struct Watch {
    shared: Arc<InputShared>,
    label: String,
    channels: usize,
}

/// The rig (the audio window's `rig`, app/audio/audio.ts): on or off, the input asked for and the one open (kept by
/// its id, to open again only when that same device is back), the strips.
#[derive(Default)]
struct Mics {
    on: bool,
    input: String,
    /// the device opened, by id, and what it was called
    known: Option<(String, String)>,
    dev: Option<crate::input::InputDev>,
    lost: bool,
    strips: HashMap<String, MicRec>,
    next_key: u64,
    missing_said: String,
    /// the last `mics` command (the rig is made again from it on a new mixer, or at a new rate)
    last: Option<Value>,
    /// the input open, as it is watched: what its callback says, what it is called, its channels
    watch: Option<Watch>,
    /// the input has sent nothing for a while (with no error): said, and said again when it is back
    stalled: bool,
    /// when the input was last watched (ns): a gap in that is this program not running, not the device
    looked_ns: u64,
    /// a take asked for and waiting for its files to be decoded (strip key, path), looped, its stretch (s); one playing
    replay_wait: Option<(Vec<(u64, String)>, bool, Option<(f64, f64)>)>,
    replay: Option<Arc<crate::rig::ReplayShared>>,
    /// the input's ring's counts as last said (dropped, repeated, dry, jumps, overflow), and when they were last logged
    counts: [u64; 5],
    logged_ns: u64,
}

/// How long a real device may ask for no buffer before it is taken to have failed. Its buffers come every 3 to 12 ms;
/// a device pulled out stops at once, while Windows says it has gone some 2.6 s later (a USB interface's cable).
pub const STALL_NS: u64 = 250_000_000;

fn num(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite())
}
fn text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
fn r1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}
/// The wall clock, in ms since 1970, as `Date.now()`.
pub fn wall_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}
/// A moment of `shared::epoch()` (ns) on the wall clock.
pub fn wall_of(ns: u64) -> f64 {
    wall_ms() - (now_ns() as f64 - ns as f64) / 1e6
}

/// A line's points as the show keeps them: [[seconds, value, bend?], …] (or { t, v, c } objects).
fn points(v: Option<&Value>) -> Vec<Point> {
    let Some(Value::Array(a)) = v else { return Vec::new() };
    let mut out = Vec::with_capacity(a.len());
    for p in a {
        let (t, x, c) = match p {
            Value::Array(q) => (q.first().and_then(Value::as_f64), q.get(1).and_then(Value::as_f64), q.get(2).and_then(Value::as_f64)),
            Value::Object(_) => (num(p, "at").or(num(p, "t")), num(p, "db").or(num(p, "v")).or(num(p, "value")), num(p, "c")),
            _ => (None, None, None),
        };
        match (t, x) {
            (Some(t), Some(x)) if t.is_finite() && x.is_finite() => out.push([t, x, c.filter(|c| c.is_finite()).unwrap_or(0.0)]),
            _ => return Vec::new(),
        }
    }
    out
}

impl Control {
    pub fn new(sr: f64, channels: usize, ends: Ends, events: Sender<String>, helpers: Sender<In>, out: Box<dyn Output>) -> Self {
        let Ends { tx, rx, meters } = ends;
        Control {
            sr,
            channels,
            tx,
            rx,
            meters,
            events,
            helpers,
            inline: false,
            out,
            device: "default".into(),
            voices: HashMap::new(),
            ids: HashMap::new(),
            next_id: 1,
            buses: HashMap::new(),
            bus_count: 0,
            cache: HashMap::new(),
            decoding: HashSet::new(),
            said: HashSet::new(),
            trims: vec![1.0; MAX_OUT],
            master_db: 0.0,
            master_gain: None,
            limiter: true,
            outch_said: String::new(),
            starved: 0,
            bad_said_ns: 0,
            watch_stall: false,
            stall_said: false,
            stall_looked_ns: 0,
            mics: Mics::default(),
            silent_input: false,
            buffer: 256,
        }
    }

    pub fn emit(&self, v: Value) {
        let _ = self.events.send(v.to_string());
    }
    fn send(&mut self, m: Msg) {
        if self.tx.push(m).is_err() {
            eprintln!("[native] the audio thread's queue is full: a command was lost");
        }
    }
    /// A command (or a part of one) this engine cannot carry out yet: said once for that op and key.
    fn not_yet(&mut self, op: &str, key: &str, what: &str) {
        if self.said.insert((op.to_string(), key.to_string())) {
            let detail =
                if what.is_empty() { "not in the native engine yet".to_string() } else { format!("not in the native engine yet: {what}") };
            self.emit(json!({ "type": "operror", "op": op, "key": key, "detail": detail }));
        }
    }

    /// The device, opened (None: the default). Says `sink` (when asked by a command) and `outputs`.
    pub fn open(&mut self, id: Option<&str>) -> Result<(), String> {
        // (watched again from the new stream's first buffer)
        self.meters.called_ns.store(0, Relaxed);
        self.stall_said = false;
        let Opened { sr, channels, id, fresh, error } = self.out.open(id, &mut self.tx);
        let was_fresh = fresh.is_some();
        if let Some((tx, rx)) = fresh {
            // the old device never gave the mixer back: a new one, set as the old one was (what was playing is gone)
            eprintln!("[native] the old device did not answer: starting the mixer again");
            self.tx = tx;
            self.rx = rx;
            for (_, r) in self.voices.drain() {
                self.ids.remove(&r.id);
            }
            let mut list: Vec<(String, usize, f64, f64)> = self.buses.iter().map(|(n, b)| (n.clone(), b.idx, b.db, b.out)).collect();
            list.sort_by_key(|b| b.1);
            self.buses.clear();
            self.bus_count = 0;
            for (name, _, db, out) in list {
                let idx = self.ensure_bus(&name);
                if let Some(b) = self.buses.get_mut(&name) {
                    b.out = out;
                }
                self.send(Msg::BusLevel { bus: idx, db, secs: 0.0 });
                self.route_bus(&name);
            }
            let db = self.master_db;
            self.send(Msg::Master { db, secs: 0.0 });
            if let Some(g) = self.master_gain {
                self.send(Msg::MasterGain(g));
            }
            let on = self.limiter;
            self.send(Msg::Limiter(on));
        }
        let rate_changed = (sr - self.sr).abs() > 0.5;
        self.sr = sr;
        self.channels = channels;
        self.device = id;
        // every bus finds its pair again (or finds it gone); the trims are the outputs'
        let names: Vec<String> = self.buses.keys().cloned().collect();
        for n in names {
            self.route_bus(&n);
        }
        for o in 0..MAX_OUT {
            let gain = self.trims[o];
            self.send(Msg::Trim { out: o, gain });
        }
        if rate_changed {
            // what was decoded ahead plays at the right speed as it is; it is decoded again at the new rate
            let stale: Vec<String> = self.cache.iter().filter(|(_, p)| p.sr as f64 != sr).map(|(k, _)| k.clone()).collect();
            for path in stale {
                self.decode_file(path.clone(), path, true);
            }
        }
        self.emit(json!({ "type": "outputs", "channels": channels }));
        // the mic rig: on a new mixer, made again whole (the old one kept its strips and its ring); at a new rate,
        // every strip made again at it (its front, ceiling and voice are tuned to the rate they were made at), and
        // its input opened again at it
        if was_fresh || rate_changed {
            if self.mics.on {
                eprintln!("[native] the mic rig is made again {}", if was_fresh { "on the new mixer" } else { "at the output's new rate" });
            }
            self.mics_rebuild(was_fresh);
        }
        error.map_or(Ok(()), Err)
    }

    // ── buses ──
    fn ensure_bus(&mut self, name: &str) -> usize {
        if let Some(b) = self.buses.get(name) {
            return b.idx;
        }
        let bus = Bus::new(0.0);
        let shared = bus.shared.clone();
        let idx = self.bus_count;
        self.bus_count += 1;
        self.send(Msg::AddBus(Box::new(bus)));
        self.buses.insert(name.to_string(), BusRec { idx, db: 0.0, out: 1.0, shared });
        idx
    }
    /// A bus to its pair (`out`: the first output of the pair, 1, 3, 5…); a pair the device does not have: nowhere.
    fn route_bus(&mut self, name: &str) {
        let Some(b) = self.buses.get(name) else { return };
        let want = ((b.out.max(1.0) - 1.0) / 2.0).floor() as usize;
        let pair = (want == 0 || want * 2 + 2 <= self.channels).then_some(want);
        let bus = b.idx;
        self.send(Msg::BusOut { bus, pair });
    }

    /// Takes a line from the host.
    pub fn line(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(cmd) if cmd.is_object() => self.command(&cmd),
            Ok(_) => self.bad_line("not a command (a command is one JSON object)", line),
            Err(e) => self.bad_line(&format!("not a command ({e})"), line),
        }
    }

    /// A line that is not a command: said (once a second at most, so a flood of them cannot flood the host back).
    fn bad_line(&mut self, why: &str, line: &str) {
        let shown: String = line.chars().take(120).collect();
        eprintln!("[native] {why}: {shown}");
        let now = now_ns();
        if now.saturating_sub(self.bad_said_ns) >= 1_000_000_000 || self.bad_said_ns == 0 {
            self.bad_said_ns = now;
            self.emit(json!({ "type": "operror", "op": "", "key": "", "detail": format!("{why}: {shown}") }));
        }
    }

    pub fn command(&mut self, c: &Value) {
        let op = text(c, "op").unwrap_or("");
        let key = text(c, "key").unwrap_or("").to_string();
        match op {
            "play" => self.play(c, &key),
            "stop" => self.stop(&key),
            "stopAll" => {
                self.send(Msg::StopAll);
                self.voices.clear();
                self.ids.clear();
            }
            "pause" => {
                if let Some(r) = self.voices.get_mut(&key) {
                    r.paused = true;
                    let id = r.id;
                    self.send(Msg::Pause(id));
                }
            }
            "resume" => self.resume(c, &key),
            "seek" => {
                if let Some(t) = num(c, "t") {
                    self.seek(&key, t.max(0.0));
                }
            }
            "fade" => self.fade(c, &key),
            "cut" => {
                if let (Some(id), Some(at)) = (self.id(&key), num(c, "at")) {
                    self.send(Msg::Cut(id, at));
                }
            }
            "loop" => {
                if let Some(r) = self.voices.get(&key) {
                    let on = c.get("on").and_then(Value::as_bool).unwrap_or(false);
                    if let Some(s) = &r.stream {
                        s.looping.store(on, Relaxed);
                    }
                    let id = r.id;
                    self.send(Msg::Loop(id, on));
                }
            }
            "region" => {
                if let Some(r) = self.voices.get(&key) {
                    let id = r.id;
                    let region = match (num(c, "start"), num(c, "end")) {
                        (Some(s), Some(e)) => Some((s, e)),
                        _ => None,
                    };
                    self.send(Msg::Region(id, region));
                }
            }
            "rate" => {
                if let (Some(id), Some(rate)) = (self.id(&key), num(c, "rate").filter(|r| *r > 0.0)) {
                    if c.get("preservePitch").and_then(Value::as_bool) == Some(true) {
                        self.not_yet("preservePitch", &key, "a rate that keeps the pitch (it plays as a tape)");
                    }
                    let secs = num(c, "secs").unwrap_or(0.0);
                    self.send(Msg::Rate { id, rate, secs });
                }
            }
            "others" => {
                if let Some(id) = self.id(&key) {
                    let db = num(c, "db").unwrap_or(0.0);
                    let secs = num(c, "secs").unwrap_or(0.0);
                    self.send(Msg::Others { id, db, secs });
                }
            }
            "lanes" => {
                if let Some(id) = self.id(&key) {
                    let lanes = self.lanes_of(c, &key);
                    self.send(Msg::Lanes(id, lanes));
                }
            }
            "move" => self.move_to(c, &key),
            "decode" => {
                if let Some(f) = text(c, "file").or(text(c, "url")) {
                    let path = path_of(f);
                    self.decode_file(f.to_string(), path, false);
                }
            }
            "keep" => self.keep(c),
            "probe" => self.probe(c),
            "where" => self.where_(c),
            "devices" => self.devices(),
            "sink" => self.sink(c),
            "master" => {
                if let Some(g) = num(c, "gain") {
                    self.master_gain = Some(g);
                    self.send(Msg::MasterGain(g));
                }
            }
            "masterDb" => {
                let db = num(c, "db").unwrap_or(0.0);
                let secs = num(c, "secs").unwrap_or(0.03);
                self.master_db = db;
                self.master_gain = None;
                self.send(Msg::Master { db, secs });
            }
            "limiter" => {
                let on = c.get("on").and_then(Value::as_bool) != Some(false);
                self.limiter = on;
                self.send(Msg::Limiter(on));
            }
            "bus" => {
                if let Some(name) = text(c, "name") {
                    let idx = self.ensure_bus(name);
                    let db = num(c, "db").unwrap_or(0.0);
                    let secs = num(c, "secs").unwrap_or(0.0);
                    if let Some(b) = self.buses.get_mut(name) {
                        b.db = db;
                    }
                    self.send(Msg::BusLevel { bus: idx, db, secs });
                }
            }
            "buses" => self.set_buses(c),
            "outputs" => {
                let trims = c.get("trims").and_then(Value::as_object).cloned().unwrap_or_default();
                for o in 0..MAX_OUT {
                    let db = trims.get(&(o + 1).to_string()).and_then(Value::as_f64).unwrap_or(0.0);
                    let gain = if db < 0.0 { to_lin(db.max(-60.0)) } else { 1.0 };
                    if gain != self.trims[o] {
                        self.trims[o] = gain;
                        self.send(Msg::Trim { out: o, gain });
                    }
                }
            }
            "monitor" => {
                let on = c.get("on").and_then(Value::as_bool).unwrap_or(false);
                if on {
                    self.not_yet("monitor", "", "the monitor feed");
                }
                self.emit(json!({ "type": "monitor", "on": false, "wanted": on, "out": c.get("out").cloned().unwrap_or(json!(2)), "channels": self.channels }));
            }
            "ducker" => {
                let rules = c.get("rules").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false);
                if rules || c.get("on").and_then(Value::as_bool) == Some(true) {
                    self.not_yet("ducker", "", "ducking by listening");
                }
            }
            "duck" => {
                if num(c, "db").unwrap_or(0.0) != 0.0 {
                    self.not_yet("duck", text(c, "bus").unwrap_or(""), "the ducker's dip");
                }
            }
            "mics" => self.mics(c),
            "mics-rec" => {
                if c.get("on").and_then(Value::as_bool) == Some(true) {
                    self.not_yet(op, "", "recording the mics (switch to Web Audio to record a take)");
                    self.emit(json!({ "type": "mics-rec", "done": true }));
                }
            }
            "mics-replay" => self.mics_replay(c),
            "record" => {
                if c.get("on").and_then(Value::as_bool) == Some(true) {
                    self.not_yet("record", "", "recording");
                }
            }
            "design" | "sweep" | "ir" | "fx" | "midi" | "ltc" | "ltc-in" | "peaks" | "pcm" => {
                let what = match op {
                    "design" | "sweep" | "ir" => "sound design",
                    "fx" => "the reverb and delay sends",
                    "midi" => "MIDI (the audio window sends it)",
                    "ltc" | "ltc-in" => "LTC",
                    _ => "waveforms and samples (the audio window reads them)",
                };
                let k = text(c, "key").or(text(c, "file")).unwrap_or("").to_string();
                self.not_yet(op, &k, what);
            }
            "" => self.bad_line("a command with no op", &c.to_string()),
            // (every op of the audio window's is named above: this one is no command at all)
            other => {
                if self.said.insert((other.to_string(), String::new())) {
                    self.emit(json!({ "type": "operror", "op": other, "key": key, "detail": "not a command this engine knows" }));
                }
            }
        }
    }

    fn id(&self, key: &str) -> Option<u64> {
        self.voices.get(key).map(|r| r.id)
    }

    fn lanes_of(&mut self, c: &Value, key: &str) -> Box<Lanes> {
        let auto = c.get("automation").and_then(Value::as_object);
        if let Some(a) = auto {
            if a.keys().any(|k| k != "pan") {
                self.not_yet("automation", key, "lines over a sound's design (only Volume and Pan play)");
            }
        }
        Box::new(Lanes {
            env: points(c.get("envelope")),
            pan: points(auto.and_then(|a| a.get("pan"))),
            pan_base: num(c, "pan").unwrap_or(0.0),
        })
    }

    fn stop(&mut self, key: &str) {
        if let Some(r) = self.voices.remove(key) {
            self.ids.remove(&r.id);
            self.send(Msg::Stop(r.id));
        }
    }

    fn play(&mut self, c: &Value, key: &str) {
        self.stop(key);
        if c.get("mic").is_some_and(|m| !m.is_null()) {
            self.not_yet("mic", key, "microphones");
            return;
        }
        let Some(file) = text(c, "file").or(text(c, "url")).map(str::to_string) else {
            self.emit(json!({ "type": "error", "key": key, "url": "", "detail": "no file" }));
            return;
        };
        let path = path_of(&file);
        let own = c.get("own").filter(|o| o.is_object());
        let mut out = None;
        let mut own_outs: Option<Own> = None;
        if let Some(o) = own {
            let has = |k: &str| o.get(k).is_some_and(|v| !v.is_null() && v.as_object().map(|m| !m.is_empty()).unwrap_or(true));
            if has("chain") || has("eq") {
                self.not_yet("design", key, "sound design (it plays without it)");
            }
            // outputs of its own: a row a channel, each an output's number (from 1) to its level in dB. A sound of
            // more than two channels is not sent this way yet (it plays on its bus, and that is said).
            if let Some(rows) = o.get("outputs").and_then(Value::as_array).filter(|a| !a.is_empty()) {
                if rows.len() > 2 {
                    self.not_yet("outputs", key, "outputs of its own for a sound of more than two channels (it plays on its bus)");
                } else {
                    let mut m = Own { n: 0, map: [(0, 0, 0.0); OWN_MAX] };
                    for (src, row) in rows.iter().enumerate() {
                        for (out_n, db) in row.as_object().into_iter().flatten() {
                            let (Ok(at), Some(db)) = (out_n.parse::<usize>(), db.as_f64()) else { continue };
                            if at < 1 || at > MAX_OUT || db <= -60.0 || m.n >= OWN_MAX {
                                continue;
                            }
                            m.map[m.n] = (src as u8, (at - 1) as u8, to_lin(db) as f32);
                            m.n += 1;
                        }
                    }
                    own_outs = Some(m);
                }
            }
            if let Some(a) = num(o, "audition").filter(|a| *a >= 1.0) {
                let k = ((a - 1.0) / 2.0).floor() as usize;
                out = Some(if k == 0 || k * 2 + 2 <= self.channels { Out::Pair(k) } else { Out::Nowhere });
            }
        }
        let out = match out {
            Some(o) => o,
            None => Out::Bus(self.ensure_bus(text(c, "bus").unwrap_or("effects"))),
        };
        let gain_db = num(c, "gainDb").unwrap_or(0.0);
        let from = num(c, "from").unwrap_or(0.0).max(0.0);
        let looped = c.get("loop").and_then(Value::as_bool).unwrap_or(false);
        let rate = num(c, "rate").filter(|r| *r > 0.0).unwrap_or(1.0);
        if c.get("preservePitch").and_then(Value::as_bool) == Some(true) && rate != 1.0 {
            self.not_yet("preservePitch", key, "a rate that keeps the pitch (it plays as a tape)");
        }
        let exact = c.get("exact").and_then(Value::as_bool).unwrap_or(false);
        let lanes = self.lanes_of(c, key);
        let id = self.next_id;
        self.next_id += 1;
        let (head, kind, info) = match self.cache.get(&path) {
            Some(pcm) => {
                let pcm = pcm.clone();
                let last = (pcm.secs() - 0.01).max(0.0);
                (Head::Buf(BufHead::new(pcm, from.min(last), looped)), Kind::Buf, None)
            }
            None => {
                let helpers = self.helpers.clone();
                let k = key.to_string();
                match stream::start(PathBuf::from(&path), from, self.sr as u32, looped, move |detail| {
                    let _ = helpers.send(In::StreamFailed { id, key: k, detail });
                }) {
                    Ok(r) => {
                        let info = r.info.clone();
                        (Head::Stream(StreamHead::new(r)), Kind::Stream, Some(info))
                    }
                    Err(detail) => {
                        self.emit(json!({ "type": "error", "key": key, "url": file, "detail": detail }));
                        return;
                    }
                }
            }
        };
        let mut voice = Voice::new(id, head, gain_db, rate, lanes, out);
        // (a sound auditioned goes to the audition pair alone: its own outputs are for the show)
        if matches!(out, Out::Bus(_)) {
            voice.own = own_outs;
        }
        let shared = voice.shared.clone();
        self.send(Msg::Play(Box::new(voice)));
        if kind == Kind::Buf || exact {
            self.emit(json!({ "type": "mode", "key": key, "exact": kind == Kind::Buf }));
        }
        self.voices.insert(key.to_string(), Rec { id, shared, file: path, kind, stream: info, paused: false, underruns: 0 });
        self.ids.insert(id, key.to_string());
    }

    /// A streamed sound from a new place: a new stream, taken over once it has something to play.
    fn restream(&mut self, key: &str, t: f64, delay: f64, out_s: f64, gap: f64, in_s: f64) {
        let Some(r) = self.voices.get(key) else { return };
        let (id, path) = (r.id, r.file.clone());
        let looping = r.stream.as_ref().map(|s| s.looping.load(Relaxed)).unwrap_or(false);
        let helpers = self.helpers.clone();
        let k = key.to_string();
        match stream::start(PathBuf::from(&path), t, self.sr as u32, looping, move |detail| {
            let _ = helpers.send(In::StreamFailed { id, key: k, detail });
        }) {
            Ok(rd) => {
                if let Some(r) = self.voices.get_mut(key) {
                    r.stream = Some(rd.info.clone());
                }
                self.send(Msg::Swap { id, into: Into::Given(Head::Stream(StreamHead::new(rd))), delay, out_s, in_s, gap });
            }
            Err(detail) => self.emit(json!({ "type": "error", "key": key, "url": path, "detail": detail })),
        }
    }

    fn seek(&mut self, key: &str, t: f64) {
        let Some(r) = self.voices.get(key) else { return };
        match r.kind {
            Kind::Buf => {
                let id = r.id;
                self.send(Msg::Seek(id, t));
            }
            Kind::Stream => self.restream(key, t, 0.0, 0.005, 0.0, 0.005),
        }
    }

    fn resume(&mut self, c: &Value, key: &str) {
        let Some(r) = self.voices.get_mut(key) else { return };
        r.paused = false;
        let (id, kind) = (r.id, r.kind);
        let t = num(c, "t");
        match (kind, t) {
            (Kind::Stream, Some(t)) => {
                self.restream(key, t.max(0.0), 0.0, 0.005, 0.0, 0.005);
                self.send(Msg::Resume(id, None));
            }
            _ => self.send(Msg::Resume(id, t.map(|t| t.max(0.0)))),
        }
    }

    fn fade(&mut self, c: &Value, key: &str) {
        let Some(id) = self.id(key) else { return };
        if text(c, "range") == Some("voice") {
            self.not_yet("fade", key, "a fade of the voice range (the level is left as it is)");
            return;
        }
        let db = num(c, "db").unwrap_or(0.0);
        let secs = num(c, "secs").unwrap_or(0.0);
        let mut shape = Box::new([0f64; SHAPE_MAX]);
        let mut len = 0;
        if let Some(a) = c.get("shape").and_then(Value::as_array) {
            let s: Vec<f64> = a.iter().filter_map(Value::as_f64).collect();
            if s.len() >= 2 {
                len = s.len().min(SHAPE_MAX);
                for (k, x) in shape[..len].iter_mut().enumerate() {
                    *x = if len == s.len() { s[k] } else { crate::arith::along(&s, k as f64 / (len - 1) as f64) };
                }
            }
        }
        self.send(Msg::Fade { id, db, secs, shape, len });
    }

    fn move_to(&mut self, c: &Value, key: &str) {
        let Some(r) = self.voices.get(key) else { return };
        let Some(sync) = c.get("sync").filter(|s| s.is_object()) else { return };
        let (id, kind) = (r.id, r.kind);
        let to = num(c, "to").unwrap_or(0.0).max(0.0);
        let xf = num(sync, "xf").unwrap_or(0.0).max(0.005);
        let lead = num(sync, "lead").unwrap_or(0.0).max(0.0);
        let blend = text(sync, "blend").unwrap_or("fade");
        let region = c.get("region").and_then(|g| Some((num(g, "start")?, num(g, "end")?))).filter(|(s, e)| e > s);
        match kind {
            Kind::Buf => {
                if blend == "dj" {
                    self.not_yet("move", key, "the bass swap of a dj blend (it crossfades)");
                }
                self.send(Msg::Move { id, to, region, lead, at: num(sync, "at"), xf, power: blend != "cut" });
            }
            // a stream can only jump: a 30 ms dip, then it plays from the new place
            Kind::Stream => self.restream(key, to + xf / 2.0, (lead + xf / 2.0 - 0.03).max(0.0), 0.03, 0.035, 0.05),
        }
    }

    // ── files ──
    fn decode_file(&mut self, file: String, path: String, quiet: bool) {
        if !quiet && (self.cache.contains_key(&path) || self.decoding.contains(&path)) {
            return;
        }
        self.decoding.insert(path.clone());
        let sr = self.sr as u32;
        if self.inline {
            let result = pcm::decode(std::path::Path::new(&path), sr);
            self.decoded(file, path, result, quiet);
            return;
        }
        let helpers = self.helpers.clone();
        let _ = std::thread::Builder::new().name("ec-decode".into()).spawn(move || {
            let result = pcm::decode(std::path::Path::new(&path), sr);
            let _ = helpers.send(In::Decoded { file, path, result, quiet });
        });
    }

    /// A file decoded: kept, said, and whatever is streaming it moves over to the buffer.
    pub fn decoded(&mut self, file: String, path: String, result: Result<Pcm, String>, quiet: bool) {
        if !self.decoding.remove(&path) {
            return; // let go while decoding (`keep`)
        }
        match result {
            Ok(pcm) => {
                let secs = pcm.secs();
                let pcm = Arc::new(pcm);
                self.cache.insert(path.clone(), pcm.clone());
                self.mics_replay_ready(None);
                if !quiet {
                    self.emit(json!({ "type": "decoded", "file": file, "secs": r1(secs) }));
                }
                let moving: Vec<String> = self
                    .voices
                    .iter()
                    .filter(|(_, r)| r.kind == Kind::Stream && r.file == path && r.shared.pos.get() < secs - 0.25)
                    .map(|(k, _)| k.clone())
                    .collect();
                for key in moving {
                    if let Some(r) = self.voices.get_mut(&key) {
                        r.kind = Kind::Buf;
                        let id = r.id;
                        self.send(Msg::Swap { id, into: Into::Upgrade(pcm.clone()), delay: 0.0, out_s: 0.03, in_s: 0.03, gap: 0.0 });
                        self.emit(json!({ "type": "mode", "key": key, "exact": true }));
                    }
                }
            }
            Err(e) => {
                self.mics_replay_ready(Some((&path, &e)));
                if !quiet {
                    self.emit(json!({ "type": "decoded", "file": file, "secs": 0, "error": e }));
                }
            }
        }
    }

    /// Let go of decoded files no longer wanted (a sound playing from one keeps it until it ends).
    fn keep(&mut self, c: &Value) {
        let mut want = HashSet::new();
        for k in ["urls", "files"] {
            if let Some(a) = c.get(k).and_then(Value::as_array) {
                for f in a.iter().filter_map(Value::as_str) {
                    want.insert(path_of(f));
                }
            }
        }
        self.cache.retain(|p, _| want.contains(p));
        self.decoding.retain(|p| want.contains(p));
    }

    fn probe(&mut self, c: &Value) {
        let files: Vec<(String, String)> = c
            .get("files")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|f| {
                        let file = text(f, "file").or(text(f, "url"))?;
                        Some((file.to_string(), path_of(text(f, "file").unwrap_or(file))))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let work = move || {
            files
                .into_iter()
                .map(|(file, path)| match pcm::probe(std::path::Path::new(&path)) {
                    Ok(secs) => json!({ "type": "duration", "file": file, "secs": secs }),
                    Err(_) => json!({ "type": "missing", "file": file }),
                })
                .collect::<Vec<Value>>()
        };
        if self.inline {
            for e in work() {
                self.emit(e);
            }
            return;
        }
        let helpers = self.helpers.clone();
        let _ = std::thread::Builder::new().name("ec-probe".into()).spawn(move || {
            let _ = helpers.send(In::Events(work()));
        });
    }

    /// Where each sound is in its file, and when that was so (the wall clock).
    fn where_(&mut self, c: &Value) {
        let keys: Vec<String> = match c.get("keys").and_then(Value::as_array) {
            Some(a) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            None => self.voices.keys().cloned().collect(),
        };
        let at = wall_of(self.meters.frame_ns.load(Relaxed));
        for key in keys {
            if let Some(r) = self.voices.get(&key) {
                if r.paused || !r.shared.playing.load(Relaxed) {
                    continue;
                }
                self.emit(json!({ "type": "where", "key": key, "t": r.shared.pos.get(), "at": at }));
            }
        }
    }

    /// The devices, said once they are listed (on a helper thread: a GO is never kept waiting by it).
    fn devices(&mut self) {
        let list = self.out.lister();
        let work = move || {
            let mut d = list();
            if let Some(o) = d.as_object_mut() {
                o.insert("type".into(), json!("devices"));
            }
            d
        };
        if self.inline {
            let d = work();
            self.emit(d);
            return;
        }
        let helpers = self.helpers.clone();
        let _ = std::thread::Builder::new().name("ec-devices".into()).spawn(move || {
            let _ = helpers.send(In::Events(vec![work()]));
        });
    }

    /// The computer's devices changed: said to the host (which decides whether to move); and on the system's
    /// default output, the new default is followed, as the audio window's is.
    pub fn devices_changed(&mut self, default_moved: bool) {
        if default_moved && self.device == "default" {
            eprintln!("[native] the system's default output changed: following it");
            if let Err(e) = self.open(None) {
                eprintln!("[native] the new default output: {e}");
            }
        }
        // a rig whose input went is opened again if, and only if, that same device is back
        if self.mics.on && self.mics.lost {
            self.mics_open(true);
        }
        self.devices();
    }

    // ── the mic rig ──
    /// The whole rig, from the host: strips made, changed or let go to match; the input opened when it is asked anew.
    fn mics(&mut self, c: &Value) {
        self.mics_apply(c, false);
    }
    /// (`reopen`: the rig made again, and its input is the one it had, found again by its id)
    fn mics_apply(&mut self, c: &Value, reopen: bool) {
        let on = c.get("on").and_then(Value::as_bool).unwrap_or(false);
        self.mics.last = on.then(|| c.clone());
        let input = text(c, "input").unwrap_or("").to_string();
        let secs = num(c, "secs").unwrap_or(0.0).max(0.0);
        let empty = Vec::new();
        let want: &Vec<Value> = if on { c.get("strips").and_then(Value::as_array).unwrap_or(&empty) } else { &empty };
        let (was_on, was_input) = (self.mics.on, self.mics.input.clone());
        self.mics.on = on;
        // strips gone
        let ids: HashSet<&str> = want.iter().filter_map(|s| text(s, "id")).collect();
        let gone: Vec<String> = self.mics.strips.keys().filter(|k| !ids.contains(k.as_str())).cloned().collect();
        for id in gone {
            if let Some(r) = self.mics.strips.remove(&id) {
                self.send(Msg::Rig(RigMsg::Remove(r.key)));
            }
        }
        for s in want {
            let Some(id) = text(s, "id") else { continue };
            let bus = text(s, "bus").unwrap_or("voice").to_string();
            let bus_idx = self.ensure_bus(&bus);
            let voice = text(s, "voice").unwrap_or("").to_string();
            let chain = s.get("chain").cloned().unwrap_or(Value::Null);
            let eq = s.get("eq").cloned().unwrap_or(Value::Null);
            let vkey = if voice.is_empty() { String::new() } else { json!([voice, chain, eq]).to_string() };
            let prev = self.mics.strips.get(id).map(|r| r.set.front).unwrap_or_default();
            let front = FrontParams::over(&prev, s.get("front").unwrap_or(&Value::Null));
            let set = StripSet {
                channel: (num(s, "channel").unwrap_or(1.0).max(1.0) as usize) - 1,
                bus: Some(bus_idx),
                front,
                level: num(s, "level").unwrap_or(0.0),
                pan: num(s, "pan").unwrap_or(0.0),
                mute: s.get("mute").and_then(Value::as_bool).unwrap_or(false),
                mix: num(s, "mix").unwrap_or(1.0),
                ceiling: num(s, "ceiling").unwrap_or(-3.0),
                has_voice: !vkey.is_empty(),
                gain: num(s, "gain").unwrap_or(0.0),
                secs,
            };
            let sr = self.sr;
            let make_voice = |this: &mut Control| -> Option<Box<Chain>> {
                if vkey.is_empty() {
                    return None;
                }
                let ch = Chain::new(&chain, &eq, sr);
                for what in &ch.unlike {
                    this.not_yet("mics", id, what);
                }
                Some(Box::new(ch))
            };
            let sig_of = |v: &Option<Box<Chain>>| v.as_ref().map(|c| c.sig()).unwrap_or_default();
            match self.mics.strips.get(id).map(|r| (r.key, r.voice.clone(), r.sig.clone())) {
                None => {
                    let v = make_voice(self);
                    let sig = sig_of(&v);
                    self.mics.next_key += 1;
                    let key = self.mics.next_key;
                    let strip = Strip::new(key, &set, v, sr);
                    let shared = strip.shared.clone();
                    self.send(Msg::Rig(RigMsg::Add(Box::new(strip))));
                    self.mics.strips.insert(id.to_string(), MicRec { key, set, voice: vkey, sig, shared, trim: front.trim });
                }
                Some((key, had, had_sig)) => {
                    let mut sig = had_sig.clone();
                    if had != vkey {
                        let v = make_voice(self);
                        sig = sig_of(&v);
                        // (the same tools with other numbers: no second tail; another voice: the old one rings out)
                        let ring = had.is_empty() || vkey.is_empty() || sig != had_sig;
                        let wet = crate::rig::wet_of(set.mix, set.gain);
                        self.send(Msg::Rig(RigMsg::Voice { key, chain: v, mix: set.mix, wet, ring }));
                    }
                    self.send(Msg::Rig(RigMsg::Set(key, Box::new(set.clone()))));
                    if let Some(r) = self.mics.strips.get_mut(id) {
                        r.set = set;
                        r.voice = vkey;
                        r.sig = sig;
                        r.trim = front.trim;
                    }
                }
            }
        }
        if !on {
            self.mics.replay_wait = None;
            if self.mics.replay.take().is_some() {
                self.send(Msg::Rig(RigMsg::Replay(None)));
                self.emit(json!({ "type": "mics-replay", "ok": true, "ended": true }));
            }
            self.send(Msg::Rig(RigMsg::StandIn(false)));
            self.mics_close();
            self.mics.input.clear();
            self.mics.known = None;
            self.mics.lost = false;
            return;
        }
        self.mics.input = input;
        if self.silent_input {
            if !was_on {
                self.send(Msg::Rig(RigMsg::StandIn(true)));
                let label = if self.mics.input.is_empty() { "a stand-in (test run)".to_string() } else { self.mics.input.clone() };
                self.emit(json!({ "type": "mics-input", "ok": true, "label": label, "channels": 8, "missing": [] }));
            }
            return;
        }
        // (opened when the rig comes on, or another input is named: never because a strip asks for a channel the device lacks)
        if reopen && self.mics.known.is_some() {
            self.mics_open(true);
        } else if !was_on || self.mics.input != was_input {
            self.mics.known = None;
            self.mics_open(false);
        } else {
            self.mics_missing(false);
        }
    }

    /// The rig made again from the last command: on a fresh mixer (`fresh`: the old one kept the strips and the
    /// input's ring end), or at a new rate (the strips let go, faded, and made again at it).
    fn mics_rebuild(&mut self, fresh: bool) {
        let Some(last) = self.mics.last.clone() else { return };
        if !self.mics.on {
            return;
        }
        // (a take playing is over: its strips are made again)
        self.mics.replay_wait = None;
        if self.mics.replay.take().is_some() {
            self.emit(json!({ "type": "mics-replay", "ok": true, "ended": true }));
        }
        if !fresh {
            self.send(Msg::Rig(RigMsg::Replay(None)));
        }
        for (_, r) in std::mem::take(&mut self.mics.strips) {
            if !fresh {
                self.send(Msg::Rig(RigMsg::Remove(r.key)));
            }
        }
        if fresh {
            self.mics.dev = None;
            self.mics.watch = None;
        } else {
            self.mics_close();
        }
        self.mics.on = false;
        self.mics_apply(&last, true);
    }

    fn mics_close(&mut self) {
        if self.mics.dev.take().is_some() {
            self.send(Msg::Rig(RigMsg::Input(None)));
        }
        self.mics.watch = None;
        self.mics.stalled = false;
    }

    /// Replay (and the voice designer's source): a take's files into the strips in place of their input, once each is
    /// decoded at this rate; looped, a stretch of it (`region`, s) round and round.
    fn mics_replay(&mut self, c: &Value) {
        let on = c.get("on").and_then(Value::as_bool).unwrap_or(false);
        self.mics.replay_wait = None;
        if !on {
            if self.mics.replay.take().is_some() {
                self.send(Msg::Rig(RigMsg::Replay(None)));
                self.emit(json!({ "type": "mics-replay", "ok": true, "ended": true }));
            }
            return;
        }
        let mut files = Vec::new();
        for f in c.get("files").and_then(Value::as_array).into_iter().flatten() {
            let (Some(strip), Some(file)) = (text(f, "strip"), text(f, "file").or_else(|| text(f, "url"))) else { continue };
            if let Some(r) = self.mics.strips.get(strip) {
                files.push((r.key, path_of(file)));
            }
        }
        if files.is_empty() {
            self.emit(json!({ "type": "mics-replay", "ok": false, "detail": "none of its files is a mic the rig has" }));
            return;
        }
        let region = c.get("region").and_then(|r| Some((num(r, "start")?, num(r, "end")?))).filter(|(a, b)| b > a);
        let looped = c.get("loop").and_then(Value::as_bool).unwrap_or(false);
        for (_, p) in &files {
            if !self.cache.contains_key(p) {
                self.decode_file(p.clone(), p.clone(), true);
            }
        }
        self.mics.replay_wait = Some((files, looped, region));
        self.mics_replay_ready(None);
    }

    /// A take waiting: started once all its files are decoded; one that could not be read said, and dropped.
    fn mics_replay_ready(&mut self, failed: Option<(&str, &str)>) {
        let Some((files, looped, region)) = &self.mics.replay_wait else { return };
        if let Some((path, why)) = failed {
            if files.iter().any(|f| f.1 == path) {
                let detail = format!(
                    "{} could not be read: {why}",
                    std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
                );
                self.mics.replay_wait = None;
                self.emit(json!({ "type": "mics-replay", "ok": false, "detail": detail }));
            }
            return;
        }
        if !files.iter().all(|f| self.cache.contains_key(&f.1)) {
            return;
        }
        let tracks: Vec<(u64, Arc<Pcm>)> = files.iter().map(|f| (f.0, self.cache[&f.1].clone())).collect();
        let (start, end) = region.map(|(a, b)| ((a * self.sr) as usize, (b * self.sr) as usize)).unwrap_or((0, 0));
        let r = crate::rig::Replay::new(tracks, start, end, *looped, self.sr);
        self.mics.replay_wait = None;
        self.mics.replay = Some(r.shared.clone());
        self.send(Msg::Rig(RigMsg::Replay(Some(Box::new(r)))));
        self.emit(json!({ "type": "mics-replay", "ok": true }));
    }

    /// The input's stream must be made again (its format changed under it): the same device, opened again.
    pub fn input_changed(&mut self) {
        if self.mics.on && self.mics.dev.is_some() {
            eprintln!("[native] the mic rig's input was changed under it: opening it again");
            self.mics_open(true);
        }
    }

    /// An input that has sent nothing for `STALL_NS`, with no error, is said to have gone (the strips silent, as if
    /// pulled); when it sends again it is said to be back. A gap in the looking (the computer asleep) is not it.
    fn mics_watch(&mut self) {
        let Some(w) = &self.mics.watch else { return };
        let now = now_ns();
        let looked = std::mem::replace(&mut self.mics.looked_ns, now);
        let last = w.shared.last_ns.load(Relaxed);
        if looked == 0 || now > looked + STALL_NS / 2 {
            w.shared.last_ns.store(now.max(last), Relaxed);
            return;
        }
        let quiet = now.saturating_sub(last);
        let (label, channels) = (w.label.clone(), w.channels);
        if !self.mics.stalled && quiet > STALL_NS {
            self.mics.stalled = true;
            self.mics.lost = true;
            eprintln!("[native] the mic rig's input ({label}) has sent nothing for {} ms", quiet / 1_000_000);
            self.emit(json!({ "type": "mics-input", "ok": false, "lost": true, "label": label, "detail": format!("{label} has sent nothing for {} ms: the mics are silent until it sends again", quiet / 1_000_000) }));
        } else if self.mics.stalled && quiet < STALL_NS / 5 {
            self.mics.stalled = false;
            self.mics.lost = false;
            eprintln!("[native] the mic rig's input ({label}) is sending again");
            let missing = self.mics_missing_ids(channels);
            self.mics.missing_said = missing.join(",");
            self.emit(json!({ "type": "mics-input", "ok": true, "label": label, "channels": channels, "missing": missing }));
        }
    }

    /// The input watched (`mics_watch`, `mic_counts`) as if it had been opened: for a test, which has no device.
    #[doc(hidden)]
    pub fn mics_watch_as_open(&mut self, shared: Arc<InputShared>, label: &str, channels: usize) {
        self.mics.watch = Some(Watch { shared, label: label.into(), channels });
        self.mics.looked_ns = 0;
    }

    /// The input's ring's counts (`level`'s `micsInput`), and a line in the log, at most every ten seconds, when
    /// they have grown.
    fn mic_counts(&mut self) -> Option<Value> {
        let Some(w) = self.mics.watch.as_ref() else {
            // (a test run's stand-in has no ring: nothing it does is ever out of step)
            return (self.silent_input && self.mics.on)
                .then(|| json!({ "dropped": 0, "repeated": 0, "dry": 0, "jumps": 0, "overflow": 0, "buffer": 0 }));
        };
        let s = &w.shared;
        let now = [s.dropped.load(Relaxed), s.repeated.load(Relaxed), s.dry.load(Relaxed), s.jumps.load(Relaxed), s.overflow.load(Relaxed)];
        let t = now_ns();
        if now != self.mics.counts && t > self.mics.logged_ns + 10_000_000_000 {
            let d: Vec<u64> = now.iter().zip(self.mics.counts.iter()).map(|(a, b)| a.saturating_sub(*b)).collect();
            eprintln!(
                "[native] the mic rig's input ({}): {} frames dropped and {} repeated to keep in step, {} times run dry, {} times moved at once, {} frames lost to a full ring",
                w.label, d[0], d[1], d[2], d[3], d[4]
            );
            self.mics.counts = now;
            self.mics.logged_ns = t;
        }
        Some(
            json!({ "dropped": now[0], "repeated": now[1], "dry": now[2], "jumps": now[3], "overflow": now[4], "buffer": s.quantum.load(Relaxed) }),
        )
    }

    /// The rig's input opened: the one named (none: the default as it is now), or after it went, only that same one.
    fn mics_open(&mut self, again: bool) {
        let label_asked = if !self.mics.input.is_empty() {
            self.mics.input.clone()
        } else if again {
            self.mics.known.as_ref().map(|k| k.1.clone()).unwrap_or_else(|| "the input".into())
        } else {
            "the default input".into()
        };
        let id: Option<String> = if again {
            match self.mics.known.clone() {
                Some(k) => {
                    if !crate::input::ids().contains(&k.0) {
                        eprintln!("[native] the mic rig's input ({}) is not back yet", k.1);
                        // (opened when it is: `devices_changed`)
                        self.mics_close();
                        self.mics.lost = true;
                        return;
                    }
                    Some(k.0)
                }
                None => return,
            }
        } else if self.mics.input.is_empty() {
            None
        } else {
            Some(self.mics.input.clone())
        };
        self.mics_close();
        match crate::input::open(id.as_deref(), self.sr, self.buffer, self.helpers.clone()) {
            Ok((dev, side)) => {
                eprintln!("[native] the mic rig's input: {} ({} channels, {} frames a buffer)", dev.label, dev.channels, dev.frames);
                self.mics.known = Some((dev.id.clone(), dev.label.clone()));
                self.mics.lost = false;
                self.mics.looked_ns = 0;
                self.mics.counts = [0; 5];
                self.mics.watch = Some(Watch { shared: dev.shared.clone(), label: dev.label.clone(), channels: dev.channels });
                let (label, channels) = (dev.label.clone(), dev.channels);
                self.mics.dev = Some(dev);
                self.send(Msg::Rig(RigMsg::Input(Some(side))));
                let missing = self.mics_missing_ids(channels);
                self.mics.missing_said = missing.join(",");
                self.emit(json!({ "type": "mics-input", "ok": true, "label": label, "channels": channels, "missing": missing }));
            }
            Err(detail) => {
                eprintln!("[native] the mic rig's input could not be opened: {detail}");
                if again {
                    self.mics.lost = true;
                }
                self.emit(json!({ "type": "mics-input", "ok": false, "label": label_asked, "detail": detail }));
            }
        }
    }

    fn mics_missing_ids(&self, channels: usize) -> Vec<String> {
        let mut m: Vec<String> = self.mics.strips.iter().filter(|(_, r)| r.set.channel >= channels).map(|(id, _)| id.clone()).collect();
        m.sort();
        m
    }

    /// The strips on a channel the device does not give: said when that changes.
    fn mics_missing(&mut self, force: bool) {
        let Some(dev) = &self.mics.dev else { return };
        let (label, channels) = (dev.label.clone(), dev.channels);
        let missing = self.mics_missing_ids(channels);
        let key = missing.join(",");
        if key == self.mics.missing_said && !force {
            return;
        }
        self.mics.missing_said = key;
        self.emit(json!({ "type": "mics-input", "ok": true, "label": label, "channels": channels, "missing": missing }));
    }

    /// The input's stream has failed (its cable pulled): the strips kept, silent, until that same device is back.
    pub fn input_lost(&mut self, detail: String) {
        if self.mics.dev.is_none() {
            return;
        }
        let name = self.mics.dev.as_ref().map(|d| d.label.clone()).unwrap_or_default();
        eprintln!("[native] the mic rig's input has gone: {detail}");
        self.mics_close();
        self.mics.lost = true;
        self.emit(json!({ "type": "mics-input", "ok": false, "lost": true, "label": name, "detail": format!("{name} has gone (unplugged?): the mics are silent until it is back") }));
    }

    /// The strips' meters since the last look (the audio window's `level` `mics`): in (after its trim), out (to its bus),
    /// and the most taken off (dB, ≤ 0).
    fn mic_meters(&self) -> Option<Value> {
        if self.mics.strips.is_empty() {
            return None;
        }
        let mut m = Map::new();
        for (id, r) in &self.mics.strips {
            let inp = r.shared.inp.take() as f64 * to_lin(r.trim);
            let out = r.shared.out.take() as f64;
            let taken = (r.shared.taken.take() as f64).clamp(0.0, 1.0);
            let gr = if taken > 0.0 { db_of(1.0 - taken).min(0.0) } else { 0.0 };
            // (+ 0.0: a reduction of nothing is 0, not −0)
            let mut e = json!({ "in": db_of(inp).round() + 0.0, "out": db_of(out).round() + 0.0, "gr": gr.round() + 0.0 });
            // (the dry mic and its voice as RMS since the last look, for the designer's level match)
            let (dry, wet, frames) = (r.shared.dry_sq.take(), r.shared.wet_sq.take(), r.shared.frames.swap(0, Relaxed));
            if r.set.has_voice && frames > 0 {
                let rms = |sq: f64| ((10.0 * (sq / frames as f64 + 1e-14).log10()).max(-120.0) * 10.0).round() / 10.0 + 0.0;
                e["dry"] = json!(rms(dry));
                e["wet"] = json!(rms(wet));
            }
            m.insert(id.clone(), e);
        }
        Some(Value::Object(m))
    }

    fn sink(&mut self, c: &Value) {
        let id = text(c, "id").map(str::to_string);
        let fallback = c.get("fallback").and_then(Value::as_bool).unwrap_or(false);
        let want = id.clone().filter(|i| !i.is_empty() && i != "default");
        match self.open(want.as_deref()) {
            Ok(()) => self.emit(json!({ "type": "sink", "id": id.unwrap_or_else(|| "default".into()), "ok": true, "fallback": fallback })),
            Err(detail) => self.emit(json!({ "type": "sink", "id": id, "ok": false, "detail": detail, "fallback": fallback })),
        }
        self.devices();
    }

    fn set_buses(&mut self, c: &Value) {
        let Some(list) = c.get("list").and_then(Value::as_array) else { return };
        for b in list {
            let Some(name) = text(b, "id") else { continue };
            let idx = self.ensure_bus(name);
            let db = num(b, "db").unwrap_or(0.0);
            let out = num(b, "out").filter(|o| *o > 1.0).unwrap_or(1.0);
            if let Some(r) = self.buses.get_mut(name) {
                r.db = db;
                r.out = out;
            }
            self.send(Msg::BusLevel { bus: idx, db, secs: 0.02 });
            self.route_bus(name);
            if num(b, "reverb").is_some_and(|x| x > -60.0) || num(b, "delay").is_some_and(|x| x > -60.0) {
                self.not_yet("fx", name, "the reverb and delay sends");
            }
        }
    }

    /// What the audio thread has said since: sounds that ended, and what it has finished with (let go of here).
    pub fn poll(&mut self) {
        self.stalled();
        self.mics_watch();
        if self.mics.replay.as_ref().is_some_and(|r| r.ended.load(Relaxed)) {
            self.mics.replay = None;
            self.emit(json!({ "type": "mics-replay", "ok": true, "ended": true }));
        }
        while let Ok(b) = self.rx.pop() {
            match b {
                Back::Ended(id) => {
                    if let Some(key) = self.ids.remove(&id) {
                        if self.voices.get(&key).is_some_and(|r| r.id == id) {
                            self.voices.remove(&key);
                            self.emit(json!({ "type": "ended", "key": key }));
                        }
                    }
                }
                Back::Trash(t) => drop(t),
            }
        }
    }

    pub fn stream_failed(&mut self, id: u64, key: String, detail: String) {
        if self.voices.get(&key).is_some_and(|r| r.id == id) {
            let file = self.voices.get(&key).map(|r| r.file.clone()).unwrap_or_default();
            self.stop(&key);
            self.emit(json!({ "type": "error", "key": key, "url": file, "detail": detail }));
        }
    }

    /// The stream is no longer good and the device is still there: opened again on the same device, the sounds kept.
    pub fn stream_invalid(&mut self) {
        eprintln!("[native] the output's stream must be made again (its device was changed under it): opening it again");
        let id = (self.device != "default").then(|| self.device.clone());
        if let Err(e) = self.open(id.as_deref()) {
            self.device_error(e);
        }
        self.devices();
    }

    /// A real device that has stopped asking for buffers (pulled out, before the system says so) is said to have
    /// failed, once, as a device error is: the host moves the show to the default output.
    fn stalled(&mut self) {
        if !self.watch_stall || self.stall_said {
            return;
        }
        let now = now_ns();
        let looked = std::mem::replace(&mut self.stall_looked_ns, now);
        let last = self.meters.called_ns.load(Relaxed);
        if looked == 0 || now > looked + STALL_NS / 2 {
            // (this program was not running either: the device is given its time again from now)
            if last != 0 {
                self.meters.called_ns.store(now, Relaxed);
            }
            return;
        }
        if last == 0 || now < last + STALL_NS {
            return;
        }
        self.stall_said = true;
        self.out.stalled();
        self.device_error(format!("it has asked for no sound for {} ms", (now - last) / 1_000_000));
    }

    pub fn device_error(&mut self, detail: String) {
        eprintln!("[native] the output device: {detail}");
        self.emit(json!({ "type": "ctx", "state": "interrupted", "error": true }));
        self.devices();
    }

    /// The meters, as the audio window's `level` (and `outch` when it changes): about 30 times a second.
    pub fn level(&mut self) {
        let m = &self.meters;
        let frames = m.frames.swap(0, Relaxed).max(1) as f64;
        let ch = self.channels.min(MAX_OUT);
        let mut channels = Vec::with_capacity(ch);
        let mut pre = Vec::with_capacity(ch);
        for o in 0..ch.max(2) {
            let p = m.post[o].take() as f64;
            let rms = (m.sq[o].take() / frames).sqrt();
            channels.push(json!({ "peak": r1(db_of(p)), "rms": r1(db_of(rms)) }));
            pre.push(m.pre[o].take());
        }
        let outs: Vec<f64> = pre.chunks(2).map(|p| db1(p.iter().fold(0f32, |a, b| a.max(*b)))).collect();
        let outch: Vec<i64> = pre.iter().map(|p| db_of(*p as f64).round() as i64).collect();
        let main = db_of(m.main.take() as f64);
        let limiting = m.limited.take() as f64 > 1.0 - to_lin(-0.5);
        let mut buses = Map::new();
        for (name, b) in &self.buses {
            buses.insert(name.clone(), json!(db1(b.shared.peak.take())));
        }
        let mut cues = Map::new();
        let mut slow = Vec::new();
        for (key, r) in &mut self.voices {
            cues.insert(key.clone(), json!(db_of(r.shared.peak.take() as f64).round() as i64));
            if let Some(s) = &r.stream {
                let u = s.underruns.load(Relaxed);
                if u > r.underruns {
                    slow.push((key.clone(), u - r.underruns));
                    r.underruns = u;
                }
            }
        }
        for (key, n) in slow {
            self.starved += n;
            eprintln!("[native] {key}: the stream ran dry for {n} frames (the disk was slow)");
        }
        let said = outch.iter().map(|x| x.to_string()).collect::<Vec<_>>().join(",");
        if said != self.outch_said {
            self.outch_said = said;
            self.emit(json!({ "type": "outch", "ch": outch }));
        }
        let mut ev = json!({
            "type": "level", "monitor": null, "ducking": false, "ducked": [], "db": main, "channels": channels,
            "buses": buses, "outs": outs, "cues": cues, "voices": self.voices.len(), "limiting": limiting,
            "xruns": self.meters.xruns.load(Relaxed), "starved": self.starved, "load": (m.load.take() as f64 * 1000.0).round() / 1000.0,
        });
        if let (Some(mics), Some(o)) = (self.mic_meters(), ev.as_object_mut()) {
            o.insert("mics".into(), mics);
        }
        if let Some(counts) = self.mic_counts() {
            if let Some(o) = ev.as_object_mut() {
                o.insert("micsInput".into(), counts);
            }
        }
        self.emit(ev);
    }

    /// The moment (ns since `shared::epoch()`) a sound's first sample was heard, once it has been.
    pub fn started_ns(&self, key: &str) -> Option<u64> {
        self.voices.get(key).map(|r| r.shared.started_ns.load(Relaxed)).filter(|n| *n != u64::MAX)
    }
    /// A probe on a channel of the rig's input (`measure --mic-loopback`): the mixer frame a click is first read back.
    pub fn mic_probe(&mut self, channel: usize, threshold: f32) -> Arc<crate::rig::Probe> {
        let p = Arc::new(crate::rig::Probe::new(channel, threshold));
        self.send(Msg::Rig(RigMsg::Probe(Some(p.clone()))));
        p
    }
    /// The mixer's frame a sound's first sample is at, once it has played.
    pub fn started_frame(&self, key: &str) -> Option<u64> {
        self.voices.get(key).map(|r| r.shared.started_frame.load(Relaxed)).filter(|n| *n != u64::MAX)
    }
    /// A decoded sound put in the cache directly (tests, `measure`).
    pub fn insert(&mut self, path: &str, pcm: Pcm) {
        self.cache.insert(path.to_string(), Arc::new(pcm));
    }
    pub fn playing(&self) -> usize {
        self.voices.len()
    }
}

/// The block the silent clock renders at a time.
pub const SILENT_BLOCK: usize = BLOCK / 2;
