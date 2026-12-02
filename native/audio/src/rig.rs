//! The mic rig on the audio thread (docs/specs/19-mics.md): one strip a microphone, each open for as long as the rig
//! is on, whatever plays or stops. The same graph the audio window builds (app/audio/audio.ts), sample by sample:
//!
//!   its channel ─▶ front (trim, low cut, de-esser, expander, compressor) ─┬─▶ dry (1 − mix) ─────────┐
//!                                                                        └─▶ voice ─▶ wet (mix) ────┴─▶ mute ─▶ level ─▶ pan ─▶ ceiling ─▶ its bus
//!
//! The input: the interleaved frames an input stream has pushed into a ring (input.rs), taken a block at a time.
//! Two clocks (an input and an output that are not the same device) drift; the ring is held near its target fill by
//! dropping or repeating ONE frame in a block when it strays (counted, and said), never by a jump. A ring that runs
//! dry is silence for what is missing, and it fills to its target again before it is read. A test run (`--silent`)
//! has no input: each channel is a quiet tone of its own.
//!
//! Nothing here allocates, locks or waits: strips, voices and the input's ring end arrive made, in boxes, and leave
//! the same way (`Trash`).

use crate::fx::Chain;
use crate::micdsp::{Ceiling, FrontParams, MicFront};
use crate::mixer::BLOCK;
use crate::shared::Peak;
use crate::voice::{Bin, Trash};
use rtrb::Consumer;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;

pub const MAX_STRIPS: usize = 32;
/// The most input channels read (an interface with more has the rest left).
pub const MAX_IN: usize = 64;
/// A voice comes in, and the old one goes out, over this long (s): never a gap, never a click.
pub const VOICE_XF: f64 = 0.05;
pub const MUTE_S: f64 = 0.02;
pub const CHANNEL_XF: f64 = 0.03;
/// How far from its target the input's ring may stray before a frame is dropped or repeated (frames).
pub const SLIP: usize = 48;

/// A gain moving in a straight line to where it was sent (the window's `linearRampToValueAtTime`, from wherever it is).
#[derive(Clone, Copy, Debug)]
pub struct Ramp {
    pub v: f64,
    to: f64,
    step: f64,
    left: u32,
}

impl Ramp {
    pub fn new(v: f64) -> Self {
        Ramp { v, to: v, step: 0.0, left: 0 }
    }
    pub fn go(&mut self, to: f64, secs: f64, sr: f64) {
        let n = (secs.max(0.0) * sr).round() as u32;
        self.to = to;
        if n == 0 {
            self.v = to;
            self.left = 0;
        } else {
            self.step = (to - self.v) / n as f64;
            self.left = n;
        }
    }
    #[inline]
    pub fn tick(&mut self) -> f64 {
        if self.left > 0 {
            self.left -= 1;
            self.v = if self.left == 0 { self.to } else { self.v + self.step };
        }
        self.v
    }
    pub fn still(&self) -> bool {
        self.left == 0
    }
}

/// What a strip's meters read since the last look: the input's peak (before the trim), what went to its bus, and the
/// most taken off (front and ceiling), kept as 1 − the least gain so a max is the most.
#[derive(Default, Debug)]
pub struct StripShared {
    pub inp: Peak,
    pub out: Peak,
    pub taken: Peak,
}

/// The pan's two gains (core/audio/lanes.ts `panGains`: equal power, unity in the middle).
pub fn pan_gains(pan: f64) -> (f64, f64) {
    let x = pan.clamp(-100.0, 100.0);
    if x == 0.0 {
        return (1.0, 1.0);
    }
    let th = (x / 100.0 + 1.0) * std::f64::consts::FRAC_PI_4;
    (std::f64::consts::SQRT_2 * th.cos(), std::f64::consts::SQRT_2 * th.sin())
}

pub struct Strip {
    pub key: u64,
    pub channel: usize,
    pub bus: Option<usize>,
    front: MicFront,
    voice: Option<Box<Chain>>,
    wet: Ramp,
    old: Option<Box<Chain>>,
    old_wet: Ramp,
    dry: Ramp,
    mute: Ramp,
    level: Ramp,
    pan_l: Ramp,
    pan_r: Ramp,
    /// the channel's own fade (a change of channel goes down, across, and back up)
    feed: Ramp,
    next_channel: Option<usize>,
    ceiling: Ceiling,
    pub shared: Arc<StripShared>,
    /// let go: muted, then handed back
    leaving: bool,
}

/// A strip's settings as the control thread sends them (a whole strip each time; `secs`: how long a level or a mix
/// takes to move there).
#[derive(Clone, Debug)]
pub struct StripSet {
    pub channel: usize,
    pub bus: Option<usize>,
    pub front: FrontParams,
    pub level: f64,
    pub pan: f64,
    pub mute: bool,
    pub mix: f64,
    pub ceiling: f64,
    pub has_voice: bool,
    pub secs: f64,
}

#[inline]
fn to_lin(db: f64) -> f64 {
    if db <= -60.0 {
        0.0
    } else {
        10f64.powf(db / 20.0)
    }
}

impl Strip {
    /// A new strip (made on the control thread), with its voice (or none) in at once.
    pub fn new(key: u64, s: &StripSet, voice: Option<Box<Chain>>, sr: f64) -> Self {
        let mix = if voice.is_some() { s.mix.clamp(0.0, 1.0) } else { 0.0 };
        let (pl, pr) = pan_gains(s.pan);
        Strip {
            key,
            channel: s.channel,
            bus: s.bus,
            front: MicFront::new(sr, &s.front),
            voice,
            wet: Ramp::new(mix),
            old: None,
            old_wet: Ramp::new(0.0),
            dry: Ramp::new(1.0 - mix),
            mute: Ramp::new(if s.mute { 0.0 } else { 1.0 }),
            level: Ramp::new(to_lin(s.level)),
            pan_l: Ramp::new(pl),
            pan_r: Ramp::new(pr),
            feed: Ramp::new(1.0),
            next_channel: None,
            ceiling: Ceiling::new(sr, s.ceiling),
            shared: Arc::new(StripShared::default()),
            leaving: false,
        }
    }

    /// New settings for a strip that is playing (the voice apart: `set_voice`).
    fn set(&mut self, s: &StripSet, sr: f64) {
        if s.front != self.front.p {
            self.front.set(&s.front);
        }
        self.ceiling.set(s.ceiling, f64::NAN);
        self.mute.go(if s.mute { 0.0 } else { 1.0 }, MUTE_S, sr);
        self.level.go(to_lin(s.level), if s.secs > 0.0 { s.secs } else { 0.03 }, sr);
        let (pl, pr) = pan_gains(s.pan);
        self.pan_l.go(pl, 0.03, sr);
        self.pan_r.go(pr, 0.03, sr);
        self.bus = s.bus;
        let mix = if self.voice.is_some() && s.has_voice { s.mix.clamp(0.0, 1.0) } else { 0.0 };
        let t = s.secs.max(VOICE_XF);
        self.wet.go(mix, t, sr);
        self.dry.go(1.0 - mix, t, sr);
        if s.channel != self.channel && self.next_channel != Some(s.channel) {
            self.next_channel = Some(s.channel);
            self.feed.go(0.0, CHANNEL_XF, sr);
        }
    }

    /// A new voice (or none), crossfading with the one it had over VOICE_XF. The old one is handed back when it is out.
    fn set_voice(&mut self, chain: Option<Box<Chain>>, mix: f64, sr: f64, bin: &mut dyn Bin) {
        if let Some(gone) = self.old.take() {
            bin.put(Trash::Chain(gone));
        }
        let mix = if chain.is_some() { mix.clamp(0.0, 1.0) } else { 0.0 };
        if let Some(prev) = self.voice.take() {
            self.old_wet = self.wet;
            self.old_wet.go(0.0, VOICE_XF, sr);
            self.old = Some(prev);
        }
        self.voice = chain;
        self.wet = Ramp::new(0.0);
        self.wet.go(mix, VOICE_XF, sr);
        self.dry.go(1.0 - mix, VOICE_XF, sr);
    }
}

/// The rig's input, as the audio thread has it: the ring an input stream writes into.
pub struct InputSide {
    pub ring: Consumer<f32>,
    pub channels: usize,
    /// the fill (frames) it is held near: enough to ride out an input buffer arriving late
    pub target: usize,
    started: bool,
    pub shared: Arc<InputShared>,
}

/// What the input side says back (read by the control thread).
#[derive(Default, Debug)]
pub struct InputShared {
    /// frames dropped and repeated to stay near the target (two clocks drifting); blocks that ran dry
    pub dropped: AtomicU64,
    pub repeated: AtomicU64,
    pub dry: AtomicU64,
    /// frames that arrived when the ring was full (written by the input's own callback)
    pub overflow: AtomicU64,
}

impl InputSide {
    pub fn new(ring: Consumer<f32>, channels: usize, target: usize) -> Self {
        InputSide { ring, channels: channels.clamp(1, MAX_IN), target, started: false, shared: Arc::new(InputShared::default()) }
    }

    /// `n` frames into `out` (interleaved, `channels` wide): what has come, held near the target fill.
    pub fn read(&mut self, out: &mut [f32], n: usize) {
        let ch = self.channels;
        let out = &mut out[..n * ch];
        let have = self.ring.slots() / ch;
        if !self.started {
            if have >= self.target + n {
                self.started = true;
            } else {
                out.fill(0.0);
                return;
            }
        }
        if have < n {
            // ran dry: what there is, then silence, and filled again to the target before it is read
            let got = have;
            self.take(&mut out[..got * ch]);
            out[got * ch..].fill(0.0);
            self.started = false;
            self.shared.dry.fetch_add(1, Relaxed);
            return;
        }
        let after = have - n;
        if after > self.target + SLIP && have > n {
            // ahead (the input's clock is faster): one frame dropped, the block read whole
            self.take(out);
            self.skip(1);
            self.shared.dropped.fetch_add(1, Relaxed);
        } else if after + SLIP < self.target && n > 1 {
            // behind: one frame fewer read, the last of them said twice
            self.take(&mut out[..(n - 1) * ch]);
            let (head, tail) = out.split_at_mut((n - 1) * ch);
            tail.copy_from_slice(&head[(n - 2) * ch..(n - 1) * ch]);
            self.shared.repeated.fetch_add(1, Relaxed);
        } else {
            self.take(out);
        }
    }
    fn take(&mut self, out: &mut [f32]) {
        if out.is_empty() {
            return;
        }
        if let Ok(chunk) = self.ring.read_chunk(out.len()) {
            let (a, b) = chunk.as_slices();
            out[..a.len()].copy_from_slice(a);
            out[a.len()..a.len() + b.len()].copy_from_slice(b);
            chunk.commit_all();
        } else {
            out.fill(0.0);
        }
    }
    fn skip(&mut self, frames: usize) {
        if let Ok(chunk) = self.ring.read_chunk(frames * self.channels) {
            chunk.commit_all();
        }
    }
}

/// For `ec-audio measure --mic-loopback`: the mixer frame a click was played at, and the frame the rig first read it
/// back on a channel of its input (both on the mixer's own count).
#[derive(Debug)]
pub struct Probe {
    pub channel: usize,
    pub threshold: f32,
    pub armed: AtomicBool,
    pub sent: AtomicU64,
    pub heard: AtomicU64,
}

impl Probe {
    pub fn new(channel: usize, threshold: f32) -> Self {
        Probe { channel, threshold, armed: AtomicBool::new(false), sent: AtomicU64::new(0), heard: AtomicU64::new(u64::MAX) }
    }
}

pub enum RigMsg {
    Add(Box<Strip>),
    Remove(u64),
    Set(u64, Box<StripSet>),
    Voice { key: u64, chain: Option<Box<Chain>>, mix: f64 },
    Input(Option<Box<InputSide>>),
    StandIn(bool),
    Probe(Option<Arc<Probe>>),
}

/// The rig, inside the mixer.
pub struct Rig {
    // (boxes: they arrive made on the control thread, and leave to be freed there)
    #[allow(clippy::vec_box)]
    strips: Vec<Box<Strip>>,
    input: Option<Box<InputSide>>,
    stand_in: bool,
    stand_phase: [f64; 8],
    probe: Option<Arc<Probe>>,
    inbuf: Box<[f32]>,
    x: Box<[f32; BLOCK]>,
    f: Box<[f32; BLOCK]>,
    dl: Box<[f32; BLOCK]>,
    dr: Box<[f32; BLOCK]>,
    wl: Box<[f32; BLOCK]>,
    wr: Box<[f32; BLOCK]>,
}

impl Default for Rig {
    fn default() -> Self {
        Rig {
            strips: Vec::with_capacity(MAX_STRIPS),
            input: None,
            stand_in: false,
            stand_phase: [0.0; 8],
            probe: None,
            inbuf: vec![0f32; BLOCK * MAX_IN].into_boxed_slice(),
            x: Box::new([0.0; BLOCK]),
            f: Box::new([0.0; BLOCK]),
            dl: Box::new([0.0; BLOCK]),
            dr: Box::new([0.0; BLOCK]),
            wl: Box::new([0.0; BLOCK]),
            wr: Box::new([0.0; BLOCK]),
        }
    }
}

impl Rig {
    pub fn apply(&mut self, m: RigMsg, sr: f64, bin: &mut dyn Bin) {
        match m {
            RigMsg::Add(s) => {
                if let Some(i) = self.strips.iter().position(|x| x.key == s.key) {
                    let old = std::mem::replace(&mut self.strips[i], s);
                    bin.put(Trash::Strip(old));
                } else if self.strips.len() < MAX_STRIPS {
                    self.strips.push(s);
                } else {
                    bin.put(Trash::Strip(s));
                }
            }
            RigMsg::Remove(key) => {
                if let Some(s) = self.strips.iter_mut().find(|s| s.key == key) {
                    s.leaving = true;
                    s.mute.go(0.0, MUTE_S, sr);
                }
            }
            RigMsg::Set(key, set) => {
                if let Some(s) = self.strips.iter_mut().find(|s| s.key == key) {
                    s.set(&set, sr);
                }
                bin.put(Trash::Set(set));
            }
            RigMsg::Voice { key, chain, mix } => match self.strips.iter_mut().find(|s| s.key == key) {
                Some(s) => s.set_voice(chain, mix, sr, bin),
                None => {
                    if let Some(c) = chain {
                        bin.put(Trash::Chain(c));
                    }
                }
            },
            RigMsg::Input(i) => {
                if let Some(old) = std::mem::replace(&mut self.input, i) {
                    bin.put(Trash::Input(old));
                }
            }
            RigMsg::StandIn(on) => self.stand_in = on,
            RigMsg::Probe(p) => {
                if let Some(old) = std::mem::replace(&mut self.probe, p) {
                    bin.put(Trash::Probe(old));
                }
            }
        }
    }

    pub fn is_idle(&self) -> bool {
        self.strips.is_empty() && self.input.is_none() && self.probe.is_none()
    }

    /// One block: the input read, each strip into its bus's two buffers (`bus_l(b)`, before the bus's fader).
    /// `frame`: the mixer's count at the block's first frame (the probe's clock).
    pub fn render(&mut self, n: usize, sr: f64, frame: u64, buses: &mut [(&mut [f32], &mut [f32])], bin: &mut dyn Bin) {
        if self.is_idle() {
            return;
        }
        let n = n.min(BLOCK);
        // the input, a block of it (every channel the device gives)
        let ch = match &mut self.input {
            Some(inp) => {
                let ch = inp.channels;
                inp.read(&mut self.inbuf, n);
                ch
            }
            None if self.stand_in => {
                // a test run's stand-in: channel c a quiet tone of its own (−23 dBFS), as the audio window's
                let ch = 8;
                for (c, ph) in self.stand_phase.iter_mut().enumerate() {
                    let inc = (220.0 + 110.0 * c as f64) / sr;
                    for k in 0..n {
                        self.inbuf[k * ch + c] = (0.07 * (2.0 * std::f64::consts::PI * *ph).sin()) as f32;
                        *ph += inc;
                        if *ph >= 1.0 {
                            *ph -= 1.0;
                        }
                    }
                }
                ch
            }
            None => 0,
        };
        // the probe: the first sample over its threshold on its channel, by the mixer's frame
        if let Some(p) = &self.probe {
            if p.armed.load(Relaxed) && p.channel < ch {
                for k in 0..n {
                    if self.inbuf[k * ch + p.channel].abs() > p.threshold {
                        p.heard.store(frame + k as u64, Relaxed);
                        p.armed.store(false, Relaxed);
                        break;
                    }
                }
            }
        }
        let mut i = 0;
        while i < self.strips.len() {
            let s = &mut self.strips[i];
            // its channel (none the device gives: silence, and its meters say so)
            for k in 0..n {
                let g = s.feed.tick();
                if s.feed.still() {
                    if let Some(c) = s.next_channel.take() {
                        s.channel = c;
                        s.feed.go(1.0, CHANNEL_XF, sr);
                    }
                }
                self.x[k] = if s.channel < ch { (self.inbuf[k * ch + s.channel] as f64 * g) as f32 } else { 0.0 };
            }
            let peak_in = self.x[..n].iter().fold(0f32, |a, v| a.max(v.abs()));
            s.shared.inp.put(peak_in);
            s.front.min_g = 1.0;
            s.front.process(&self.x[..n], &mut self.f[..n]);
            let front_g = s.front.min_g;
            // the voice (and the one going out)
            let has_voice = s.voice.is_some();
            if has_voice {
                self.wl[..n].copy_from_slice(&self.f[..n]);
                self.wr[..n].copy_from_slice(&self.f[..n]);
                if let Some(v) = &mut s.voice {
                    v.process(&mut self.wl[..n], &mut self.wr[..n]);
                }
            }
            for k in 0..n {
                let (w, d) = (s.wet.tick(), s.dry.tick());
                let x = self.f[k] as f64;
                let (a, b) = if has_voice { (self.wl[k] as f64, self.wr[k] as f64) } else { (0.0, 0.0) };
                self.dl[k] = (x * d + a * w) as f32;
                self.dr[k] = (x * d + b * w) as f32;
            }
            if let Some(o) = &mut s.old {
                // (the voice going out, under its own fade; handed back once it is silent)
                self.wl[..n].copy_from_slice(&self.f[..n]);
                self.wr[..n].copy_from_slice(&self.f[..n]);
                o.process(&mut self.wl[..n], &mut self.wr[..n]);
                for k in 0..n {
                    let w = s.old_wet.tick();
                    self.dl[k] += (self.wl[k] as f64 * w) as f32;
                    self.dr[k] += (self.wr[k] as f64 * w) as f32;
                }
                if s.old_wet.still() && s.old_wet.v == 0.0 {
                    if let Some(gone) = s.old.take() {
                        bin.put(Trash::Chain(gone));
                    }
                }
            }
            // mute, level, pan
            for k in 0..n {
                let g = s.mute.tick() * s.level.tick();
                let (pl, pr) = (s.pan_l.tick(), s.pan_r.tick());
                self.dl[k] = (self.dl[k] as f64 * g * pl) as f32;
                self.dr[k] = (self.dr[k] as f64 * g * pr) as f32;
            }
            // the ceiling, last: whatever the level, nothing reaches the bus over it
            s.ceiling.min_g = 1.0;
            s.ceiling.process(&mut self.dl[..n], &mut self.dr[..n]);
            let least = (front_g * s.ceiling.min_g).clamp(0.0, 1.0);
            s.shared.taken.put((1.0 - least) as f32);
            let mut peak_out = 0f32;
            for k in 0..n {
                peak_out = peak_out.max(self.dl[k].abs()).max(self.dr[k].abs());
            }
            s.shared.out.put(peak_out);
            if let Some(b) = s.bus {
                if let Some((bl, br)) = buses.get_mut(b) {
                    for k in 0..n {
                        bl[k] += self.dl[k];
                        br[k] += self.dr[k];
                    }
                }
            }
            if s.leaving && s.mute.still() && s.mute.v == 0.0 {
                let gone = self.strips.swap_remove(i);
                bin.put(Trash::Strip(gone));
                continue;
            }
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtrb::RingBuffer;

    struct Keep(Vec<Trash>);
    impl Bin for Keep {
        fn put(&mut self, t: Trash) {
            self.0.push(t);
        }
    }

    fn set(channel: usize) -> StripSet {
        StripSet {
            channel,
            bus: Some(0),
            front: FrontParams::default(),
            level: 0.0,
            pan: 0.0,
            mute: false,
            mix: 1.0,
            ceiling: -3.0,
            has_voice: false,
            secs: 0.0,
        }
    }
    fn render(rig: &mut Rig, n: usize, frame: u64, l: &mut [f32], r: &mut [f32], bin: &mut Keep) {
        let mut buses = [(&mut l[..], &mut r[..])];
        rig.render(n, 48000.0, frame, &mut buses, bin);
    }

    #[test]
    fn a_strip_takes_its_own_channel_and_its_mute_and_level_land() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &set(2), None, 48000.0))), 48000.0, &mut bin);
        let (mut l, mut r) = (vec![0f32; 256], vec![0f32; 256]);
        for b in 0..40 {
            l.fill(0.0);
            r.fill(0.0);
            render(&mut rig, 256, b * 256, &mut l, &mut r, &mut bin);
        }
        let peak = l.iter().fold(0f32, |a, v| a.max(v.abs()));
        assert!(peak > 0.02 && peak < 0.1, "the stand-in on channel 3 through the front: {peak}");
        // muted: silent within the mute's time
        let mut m = set(2);
        m.mute = true;
        rig.apply(RigMsg::Set(1, Box::new(m)), 48000.0, &mut bin);
        for b in 40..48 {
            l.fill(0.0);
            r.fill(0.0);
            render(&mut rig, 256, b * 256, &mut l, &mut r, &mut bin);
        }
        assert!(l.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn a_voice_change_crossfades_with_no_jump_and_the_old_voice_is_handed_back() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        let mut s = set(0);
        s.has_voice = true;
        let radio = serde_json::json!({ "highpass": { "hz": 400, "slope": 24 }, "lowpass": { "hz": 3000, "slope": 24 } });
        let v = Box::new(Chain::new(&radio, &serde_json::Value::Null, 48000.0));
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &s, Some(v), 48000.0))), 48000.0, &mut bin);
        let (mut l, mut r) = (vec![0f32; 128], vec![0f32; 128]);
        let mut all = Vec::new();
        for b in 0..200 {
            if b == 100 {
                let pitch = serde_json::json!({ "pitch": { "semitones": -12, "cents": 0 } });
                rig.apply(
                    RigMsg::Voice { key: 1, chain: Some(Box::new(Chain::new(&pitch, &serde_json::Value::Null, 48000.0))), mix: 1.0 },
                    48000.0,
                    &mut bin,
                );
            }
            l.fill(0.0);
            r.fill(0.0);
            render(&mut rig, 128, b * 128, &mut l, &mut r, &mut bin);
            all.extend_from_slice(&l);
        }
        // no sample-to-sample jump bigger than the stand-in's own steepest
        let worst = all[100 * 128 - 64..110 * 128].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0f32, f32::max);
        assert!(worst < 0.02, "the largest step across the change: {worst}");
        assert!(bin.0.iter().any(|t| matches!(t, Trash::Chain(_))), "the old voice handed back once it was out");
    }

    #[test]
    fn the_input_ring_is_held_near_its_target_one_frame_at_a_time_and_a_dry_ring_is_silence() {
        let (mut tx, rx) = RingBuffer::<f32>::new(48000);
        let mut side = InputSide::new(rx, 2, 256);
        let mut out = vec![0f32; 512 * 2];
        // not yet at the target: silence, nothing taken
        for _ in 0..100 {
            tx.push(0.5).unwrap();
        }
        side.read(&mut out, 128);
        assert!(out[..256].iter().all(|v| *v == 0.0));
        // a fast input: it gets ahead, and is brought back a frame a block
        for _ in 0..2000 {
            tx.push(0.25).unwrap();
        }
        for _ in 0..10 {
            side.read(&mut out, 128);
        }
        assert!(side.shared.dropped.load(Relaxed) > 0);
        // dry: what there is, then silence
        while side.ring.slots() > 0 {
            side.read(&mut out, 128);
        }
        assert!(side.shared.dry.load(Relaxed) >= 1);
    }

    #[test]
    fn the_probe_reads_the_first_click_by_the_mixers_frame() {
        let (mut tx, rx) = RingBuffer::<f32>::new(48000);
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::Input(Some(Box::new(InputSide::new(rx, 1, 64)))), 48000.0, &mut bin);
        let p = Arc::new(Probe::new(0, 0.3));
        p.armed.store(true, Relaxed);
        rig.apply(RigMsg::Probe(Some(p.clone())), 48000.0, &mut bin);
        for i in 0..4096 {
            tx.push(if i == 1000 { 0.9 } else { 0.0 }).unwrap();
        }
        let (mut l, mut r) = (vec![0f32; 256], vec![0f32; 256]);
        for b in 0..12 {
            render(&mut rig, 256, b * 256, &mut l, &mut r, &mut bin);
        }
        // (the ring started well over its target, so a frame a block was dropped to come back to it: a frame or three early)
        let at = p.heard.load(Relaxed);
        assert!((990..=1000).contains(&at), "heard at frame {at}");
    }
}
