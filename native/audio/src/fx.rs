//! Sound design in the native engine: a chain of tools (core/audio/chain.ts's `TOOLS`, in their one order), built
//! from the show's `chain` and `eq` as the audio window builds it, processing a stereo block in place. Built on the
//! control thread (every buffer and delay line is made here); the audio thread only runs it and hands it back.
//!
//! What it is to the Web Audio window's (chain.ts `build`):
//!   - filters, eq: the same biquads (RBJ's cookbook, as the Web Audio specification defines its own), Butterworth Q's
//!   - gate, compressor: chain.ts's `Dynamics`, ported; crush: `Crusher`; pitch: `PitchShifter`
//!   - drive: the same tanh curve, computed per sample (Web Audio's shaper reads it from a table, four times
//!     oversampled: this one is not oversampled, so a hard drive aliases a little more)
//!   - chorus, tremolo, auto-pan, stereo, delay: the same graph, sample by sample
//!   - reverb: NOT the same. The window convolves with a generated room (chain.ts `impulse`); this is a feedback-delay
//!     network (eight lines, a Hadamard mix, damped) set to the same size, decay, pre-delay and mix. An impulse-response
//!     file is not read here (the room stands in for it, and the engine says so).

use crate::micdsp::Biquad;
use serde_json::Value;
use std::f64::consts::PI;

#[inline]
fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// A setting from the show's chain (or eq), with its default and range (chain.ts `TOOLS`).
fn num(v: &Value, k: &str, def: f64, lo: f64, hi: f64) -> f64 {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite()).unwrap_or(def).clamp(lo, hi)
}
fn flag(v: &Value, k: &str) -> bool {
    matches!(v.get(k), Some(Value::Bool(true)))
}
fn off(v: &Value) -> bool {
    matches!(v.get("on"), Some(Value::Bool(false)))
}

/// A biquad with any coefficients (the eq's shelves and bells), Web Audio's definitions.
#[derive(Clone, Copy, Debug, Default)]
pub struct Rbj {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Band {
    LowShelf,
    Peaking,
    HighShelf,
}

impl Rbj {
    pub fn new(kind: Band, hz: f64, q: f64, db: f64, sr: f64) -> Self {
        let mut f = Rbj::default();
        let w = 2.0 * PI * hz.clamp(10.0, sr / 2.0 - 100.0) / sr;
        let (cs, sn) = (w.cos(), w.sin());
        let a = 10f64.powf(db / 40.0);
        let (b0, b1, b2, a0, a1, a2) = match kind {
            Band::Peaking => {
                let al = sn / (2.0 * q.max(1e-4));
                (1.0 + al * a, -2.0 * cs, 1.0 - al * a, 1.0 + al / a, -2.0 * cs, 1.0 - al / a)
            }
            Band::LowShelf => {
                let al = sn / 2.0 * 2f64.sqrt();
                let s = 2.0 * a.sqrt() * al;
                (
                    a * ((a + 1.0) - (a - 1.0) * cs + s),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cs),
                    a * ((a + 1.0) - (a - 1.0) * cs - s),
                    (a + 1.0) + (a - 1.0) * cs + s,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cs),
                    (a + 1.0) + (a - 1.0) * cs - s,
                )
            }
            Band::HighShelf => {
                let al = sn / 2.0 * 2f64.sqrt();
                let s = 2.0 * a.sqrt() * al;
                (
                    a * ((a + 1.0) + (a - 1.0) * cs + s),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cs),
                    a * ((a + 1.0) + (a - 1.0) * cs - s),
                    (a + 1.0) - (a - 1.0) * cs + s,
                    2.0 * ((a - 1.0) - (a + 1.0) * cs),
                    (a + 1.0) - (a - 1.0) * cs - s,
                )
            }
        };
        f.b0 = b0 / a0;
        f.b1 = b1 / a0;
        f.b2 = b2 / a0;
        f.a1 = a1 / a0;
        f.a2 = a2 / a0;
        f
    }
    #[inline]
    pub fn run(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = if y.abs() < 1e-25 { 0.0 } else { y };
        self.y1
    }
}

/// chain.ts `Dynamics`: a compressor (6 dB soft knee) or a gate (opens above, shuts 3 dB under once its hold is up),
/// the two channels linked.
#[derive(Clone, Debug)]
pub struct Dynamics {
    gate: bool,
    threshold: f64,
    ratio: f64,
    hold_n: f64,
    att: f64,
    rel: f64,
    floor: f64,
    mk: f64,
    det_rel: f64,
    env: f64,
    gr: f64,
    g: f64,
    held: f64,
    open: bool,
}

impl Dynamics {
    pub fn new(gate: bool, v: &Value, sr: f64) -> Self {
        let coef = |ms: f64| (-1.0 / (ms.max(0.05) / 1000.0 * sr)).exp();
        let (threshold, ratio, attack, hold, release, range, makeup) = if gate {
            (
                num(v, "threshold", -45.0, -80.0, 0.0),
                1.0,
                num(v, "attack", 2.0, 0.1, 200.0),
                num(v, "hold", 80.0, 0.0, 2000.0),
                num(v, "release", 200.0, 5.0, 4000.0),
                num(v, "range", -80.0, -80.0, 0.0),
                0.0,
            )
        } else {
            (
                num(v, "threshold", -18.0, -60.0, 0.0),
                num(v, "ratio", 3.0, 1.0, 20.0),
                num(v, "attack", 10.0, 0.1, 200.0),
                0.0,
                num(v, "release", 200.0, 5.0, 4000.0),
                -80.0,
                num(v, "makeup", 0.0, -12.0, 24.0),
            )
        };
        let floor = if gate {
            if range <= -80.0 {
                0.0
            } else {
                lin(range)
            }
        } else {
            0.0
        };
        Dynamics {
            gate,
            threshold,
            ratio,
            hold_n: hold / 1000.0 * sr,
            att: coef(attack),
            rel: coef(release),
            floor,
            mk: if gate { 1.0 } else { lin(makeup) },
            det_rel: coef(10.0),
            env: 0.0,
            gr: 0.0,
            g: if gate { floor } else { 1.0 },
            held: 0.0,
            open: false,
        }
    }
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        const W: f64 = 6.0;
        for i in 0..l.len() {
            let peak = (l[i].abs() as f64).max(r[i].abs() as f64);
            self.env = if peak > self.env { peak } else { self.env * self.det_rel + peak * (1.0 - self.det_rel) };
            let db = if self.env > 1e-6 { 20.0 * self.env.log10() } else { -120.0 };
            let g = if !self.gate {
                let over = db - self.threshold;
                let k = 1.0 - 1.0 / self.ratio;
                let want = if 2.0 * over < -W {
                    0.0
                } else if 2.0 * over > W {
                    over * k
                } else {
                    k * (over + W / 2.0) * (over + W / 2.0) / (2.0 * W)
                };
                let c = if want > self.gr { self.att } else { self.rel };
                self.gr = want + (self.gr - want) * c;
                lin(-self.gr) * self.mk
            } else {
                if db > self.threshold {
                    self.open = true;
                    self.held = self.hold_n;
                } else if db < self.threshold - 3.0 {
                    if self.held > 0.0 {
                        self.held -= 1.0;
                    } else {
                        self.open = false;
                    }
                }
                let to = if self.open { 1.0 } else { self.floor };
                self.g = to + (self.g - to) * if to > self.g { self.att } else { self.rel };
                if self.g.abs() < 1e-20 {
                    self.g = 0.0;
                }
                self.g
            };
            l[i] = (l[i] as f64 * g) as f32;
            r[i] = (r[i] as f64 * g) as f32;
        }
        if self.env < 1e-20 {
            self.env = 0.0;
        }
    }
}

/// chain.ts `Crusher`.
#[derive(Clone, Debug)]
struct Crusher {
    step: f64,
    inc: f64,
    phase: f64,
    hold: [f64; 2],
}

impl Crusher {
    fn new(v: &Value, sr: f64) -> Self {
        let bits = num(v, "bits", 8.0, 1.0, 16.0);
        let hz = num(v, "hz", 8000.0, 50.0, 192000.0);
        Crusher { step: 2.0 / 2f64.powf(bits), inc: (hz / sr).min(1.0), phase: 1.0, hold: [0.0; 2] }
    }
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for i in 0..l.len() {
            self.phase += self.inc;
            if self.phase >= 1.0 {
                self.phase -= 1.0;
                self.hold[0] = (l[i] as f64 / self.step).round() * self.step;
                self.hold[1] = (r[i] as f64 / self.step).round() * self.step;
            }
            l[i] = self.hold[0] as f32;
            r[i] = self.hold[1] as f32;
        }
    }
}

/// chain.ts `PitchShifter`: read faster or slower out of a short memory, spliced at the lag of strongest
/// self-similarity and crossfaded.
#[derive(Clone, Debug)]
struct Pitch {
    mask: usize,
    buf: [Vec<f32>; 2],
    mono: Vec<f32>,
    scores: Vec<f64>,
    w: i64,
    x: usize,
    lag_min: usize,
    lag_max: usize,
    d: f64,
    d2: f64,
    xf: usize,
    ratio: f64,
    lo: f64,
    hi: f64,
}

impl Pitch {
    fn new(v: &Value, sr: f64) -> Self {
        let st = num(v, "semitones", 0.0, -12.0, 12.0);
        let ct = num(v, "cents", 0.0, -100.0, 100.0);
        let ratio = 2f64.powf(st / 12.0 + ct / 1200.0).clamp(0.5, 2.0);
        let x = (sr * 0.012).round() as usize;
        let lag_max = (sr * 0.028).round() as usize;
        let lo = (x as f64 * (ratio - 1.0).max(0.0)).ceil() + 48.0;
        let hi = lo + lag_max as f64 + x as f64;
        // its memory: as far back as it ever reads (the far end of its window, a lag beyond that, and the window
        // searched), at least the kernel's 16384, so that 176.4 and 192 kHz never read what has been written over
        let reach = hi as usize + 2 * (lag_max + 2) + 2 * x + 64;
        let n = reach.next_power_of_two().max(16384);
        Pitch {
            mask: n - 1,
            buf: [vec![0.0; n], vec![0.0; n]],
            mono: vec![0.0; n],
            scores: vec![0.0; lag_max + 3],
            w: 0,
            x,
            lag_min: (sr * 0.006).round() as usize,
            lag_max,
            d: lo + (hi - lo) / 2.0,
            d2: 0.0,
            xf: 0,
            ratio,
            lo,
            hi,
        }
    }
    #[inline]
    fn at(&self, c: usize, d: f64) -> f64 {
        let pos = self.w as f64 - d;
        let i = pos.floor();
        let f = pos - i;
        let i = i as i64;
        let b = &self.buf[c];
        let a = b[(i as usize) & self.mask] as f64;
        a + (b[((i + 1) as usize) & self.mask] as f64 - a) * f
    }
    fn lag(&mut self, dir: i64) -> f64 {
        let n = self.x as i64;
        let start = (self.w as f64 - self.d).floor() as i64 - n;
        let (mut best, mut top) = (self.lag_min, f64::NEG_INFINITY);
        for l in (self.lag_min - 1)..=(self.lag_max + 1) {
            let (mut xy, mut yy) = (0.0, 0.0);
            let mut i = 0;
            while i < n {
                let a = self.mono[((start + i) as usize) & self.mask] as f64;
                let b = self.mono[((start + i - dir * l as i64) as usize) & self.mask] as f64;
                xy += a * b;
                yy += b * b;
                i += 2;
            }
            let score = xy / (yy + 1e-9).sqrt();
            self.scores[l] = score;
            if score > top && l >= self.lag_min && l <= self.lag_max {
                top = score;
                best = l;
            }
        }
        let (a, b, c) = (self.scores[best - 1], self.scores[best], self.scores[best + 1]);
        let bend = a - 2.0 * b + c;
        if bend < 0.0 {
            best as f64 + ((a - c) / (2.0 * bend)).clamp(-0.5, 0.5)
        } else {
            best as f64
        }
    }
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let drift = 1.0 - self.ratio;
        for i in 0..l.len() {
            let (x0, x1) = (l[i], r[i]);
            let k = (self.w as usize) & self.mask;
            self.buf[0][k] = x0;
            self.buf[1][k] = x1;
            self.mono[k] = (x0 + x1) / 2.0;
            self.w += 1;
            if self.ratio == 1.0 && self.xf == 0 {
                l[i] = self.at(0, self.d) as f32;
                r[i] = self.at(1, self.d) as f32;
                continue;
            }
            self.d += drift;
            if self.xf > 0 {
                self.d2 += drift;
                let a = 1.0 - self.xf as f64 / self.x as f64;
                l[i] = (self.at(0, self.d) * (1.0 - a) + self.at(0, self.d2) * a) as f32;
                r[i] = (self.at(1, self.d) * (1.0 - a) + self.at(1, self.d2) * a) as f32;
                self.xf -= 1;
                if self.xf == 0 {
                    self.d = self.d2;
                }
                continue;
            }
            l[i] = self.at(0, self.d) as f32;
            r[i] = self.at(1, self.d) as f32;
            if self.d < self.lo {
                self.d2 = self.d + self.lag(1);
                self.xf = self.x;
            } else if self.d > self.hi {
                self.d2 = self.d - self.lag(-1);
                self.xf = self.x;
            }
        }
    }
}

/// A delay line with a fractional read (made at its longest).
#[derive(Clone, Debug)]
struct Line {
    buf: Vec<f32>,
    w: usize,
}

impl Line {
    fn new(n: usize) -> Self {
        Line { buf: vec![0.0; n.max(4)], w: 0 }
    }
    #[inline]
    fn put(&mut self, x: f32) {
        self.buf[self.w] = if x.abs() < 1e-25 { 0.0 } else { x };
        self.w = (self.w + 1) % self.buf.len();
    }
    /// The sample `d` samples back (at least 1).
    #[inline]
    fn get(&self, d: f64) -> f32 {
        let n = self.buf.len();
        let d = d.clamp(1.0, (n - 2) as f64);
        let pos = self.w as f64 - d + n as f64;
        let i = pos.floor();
        let f = (pos - i) as f32;
        let i = i as usize;
        let a = self.buf[i % n];
        a + (self.buf[(i + 1) % n] - a) * f
    }
}

#[inline]
fn dry_of(mix: f64) -> f64 {
    (mix * PI / 2.0).cos()
}
#[inline]
fn wet_of(mix: f64) -> f64 {
    (mix * PI / 2.0).sin()
}

#[derive(Clone, Debug)]
struct Chorus {
    lines: [Line; 2],
    phase: f64,
    inc: f64,
    delay: f64,
    depth: f64,
    feedback: f32,
    dry: f32,
    wet: f32,
}

#[derive(Clone, Debug)]
struct Delay {
    pingpong: bool,
    lines: [Line; 2],
    tone: [Biquad; 2],
    time: f64,
    feedback: f64,
    dry: f32,
    wet: f32,
}

/// The reverb: a feedback-delay network (not the window's convolution: see the head of this file).
#[derive(Clone, Debug)]
struct Fdn {
    pre: Line,
    pre_n: f64,
    lines: Vec<Line>,
    lens: [f64; 8],
    gains: [f64; 8],
    damp: [f64; 8],
    lp: [f64; 8],
    dry: f32,
    wet: f32,
}

const FDN_BASE: [f64; 8] = [1031.0, 1327.0, 1523.0, 1811.0, 2063.0, 2333.0, 2617.0, 2939.0];

impl Fdn {
    fn new(v: &Value, sr: f64) -> Self {
        let size = num(v, "size", 0.5, 0.0, 1.0);
        let decay = num(v, "decay", 1.8, 0.1, 12.0);
        let predelay = num(v, "predelay", 20.0, 0.0, 250.0);
        let mix = num(v, "mix", 0.25, 0.0, 1.0);
        let scale = (0.45 + 0.9 * size) * sr / 48000.0;
        let mut lens = [0.0; 8];
        let mut gains = [0.0; 8];
        let mut damp = [0.0; 8];
        for k in 0..8 {
            lens[k] = (FDN_BASE[k] * scale).round().max(64.0);
            // each line loses what puts the whole room 60 dB down after `decay` s
            gains[k] = 10f64.powf(-3.0 * lens[k] / (sr * decay));
            // and its top darkens as it goes round (a one-pole low-pass in the loop)
            damp[k] = (-2.0 * PI * 6000.0 / sr).exp().clamp(0.0, 0.95) * 0.6;
        }
        Fdn {
            pre: Line::new((0.3 * sr) as usize + 4),
            pre_n: (predelay / 1000.0 * sr).max(1.0),
            lines: lens.iter().map(|n| Line::new(*n as usize + 4)).collect(),
            lens,
            gains,
            damp,
            lp: [0.0; 8],
            dry: dry_of(mix) as f32,
            wet: wet_of(mix) as f32,
        }
    }
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for i in 0..l.len() {
            let (xl, xr) = (l[i], r[i]);
            self.pre.put((xl + xr) * 0.5);
            let x = self.pre.get(self.pre_n) as f64;
            let mut o = [0f64; 8];
            for k in 0..8 {
                let y = self.lines[k].get(self.lens[k]) as f64;
                self.lp[k] = y + (self.lp[k] - y) * self.damp[k];
                o[k] = self.lp[k] * self.gains[k];
            }
            // a Hadamard mix (8 × 8, scaled to keep the energy): every line feeds every other
            let mut h = o;
            let mut len = 1;
            while len < 8 {
                for s in (0..8).step_by(len * 2) {
                    for j in s..s + len {
                        let (a, b) = (h[j], h[j + len]);
                        h[j] = a + b;
                        h[j + len] = a - b;
                    }
                }
                len *= 2;
            }
            for k in 0..8 {
                self.lines[k].put((h[k] / 8f64.sqrt() + x * 0.35) as f32);
            }
            let wl = (o[0] - o[2] + o[4] - o[6]) * 0.6;
            let wr = (o[1] - o[3] + o[5] - o[7]) * 0.6;
            l[i] = xl * self.dry + wl as f32 * self.wet;
            r[i] = xr * self.dry + wr as f32 * self.wet;
        }
    }
}

#[derive(Clone, Debug)]
enum Stage {
    Filter { l: Vec<Biquad>, r: Vec<Biquad> },
    Eq { l: Vec<Rbj>, r: Vec<Rbj> },
    Dyn(Dynamics),
    Drive { g: f64, norm: f64, tone: [Biquad; 2], out: f64 },
    Crush(Crusher),
    Pitch(Box<Pitch>),
    Chorus(Box<Chorus>),
    Tremolo { phase: f64, inc: f64, depth: f64 },
    Autopan { phase: f64, inc: f64, depth: f64 },
    Stereo { a: f32, b: f32 },
    Delay(Box<Delay>),
    Reverb(Box<Fdn>),
}

/// A sound's chain of tools, built.
#[derive(Clone, Debug, Default)]
pub struct Chain {
    stages: Vec<Stage>,
    /// how long it rings after its sound stops (s): a delay's repeats, a reverb's tail
    pub tail_secs: f64,
    /// what it could not do as the window does (said once by the control thread): an impulse-response file
    pub unlike: Vec<&'static str>,
}

const SLOPE_Q: [(i64, &[f64]); 3] = [(12, &[0.7071]), (24, &[0.5412, 1.3066]), (48, &[0.5098, 0.6013, 0.9, 2.5629])];

impl Chain {
    /// The chain for a show's `chain` and `eq` (chain.ts `plan`: the tools that are on, in TOOLS order; the eq between
    /// the filters and the gate; a bypassed chain, or none, is no stages).
    pub fn new(chain: &Value, eq: &Value, sr: f64) -> Chain {
        let mut c = Chain::default();
        if flag(chain, "bypass") {
            return c;
        }
        let tool = |k: &str| chain.get(k).filter(|v| v.is_object() && !off(v));
        let nyq = sr / 2.0 - 100.0;
        for (key, hp) in [("highpass", true), ("lowpass", false)] {
            if let Some(v) = tool(key) {
                let hz = num(v, "hz", if hp { 80.0 } else { 8000.0 }, 20.0, 20000.0).min(nyq);
                let slope = v.get("slope").and_then(Value::as_f64).unwrap_or(12.0) as i64;
                let qs = SLOPE_Q.iter().min_by_key(|(s, _)| (s - slope).abs()).unwrap().1;
                let make = || qs.iter().map(|q| Biquad::new(hp, hz, *q, sr)).collect::<Vec<_>>();
                c.stages.push(Stage::Filter { l: make(), r: make() });
            }
        }
        // the eq: four bands, each a dB number at its usual place or { db, hz, q }
        if eq.is_object() {
            let mut l = Vec::new();
            for (key, kind, hz0, q0) in [
                ("low", Band::LowShelf, 250.0, 0.0),
                ("mid", Band::Peaking, 1000.0, 0.8),
                ("mid2", Band::Peaking, 3000.0, 0.8),
                ("high", Band::HighShelf, 4000.0, 0.0),
            ] {
                let Some(b) = eq.get(key) else { continue };
                let (db, hz, q) = match b {
                    Value::Number(n) => (n.as_f64().unwrap_or(0.0), hz0, q0),
                    Value::Object(_) => (num(b, "db", 0.0, -40.0, 6.0), num(b, "hz", hz0, 20.0, 20000.0), num(b, "q", q0, 0.1, 18.0)),
                    _ => continue,
                };
                let db = (db.clamp(-40.0, 6.0) * 2.0).round() / 2.0;
                if db != 0.0 {
                    l.push(Rbj::new(kind, hz.min(nyq), q, db, sr));
                }
            }
            if !l.is_empty() {
                c.stages.push(Stage::Eq { r: l.clone(), l });
            }
        }
        if let Some(v) = tool("gate") {
            c.stages.push(Stage::Dyn(Dynamics::new(true, v, sr)));
        }
        if let Some(v) = tool("comp") {
            c.stages.push(Stage::Dyn(Dynamics::new(false, v, sr)));
        }
        if let Some(v) = tool("drive") {
            let g = lin(num(v, "db", 12.0, 0.0, 36.0));
            let tone = num(v, "tone", 8000.0, 500.0, 20000.0).min(nyq);
            c.stages.push(Stage::Drive {
                g,
                norm: g.tanh(),
                tone: [Biquad::new(false, tone, 0.7071, sr); 2],
                out: lin(num(v, "out", 0.0, -24.0, 12.0)),
            });
        }
        if let Some(v) = tool("crush") {
            c.stages.push(Stage::Crush(Crusher::new(v, sr)));
        }
        if let Some(v) = tool("pitch") {
            if num(v, "semitones", 0.0, -12.0, 12.0) != 0.0 || num(v, "cents", 0.0, -100.0, 100.0) != 0.0 {
                c.stages.push(Stage::Pitch(Box::new(Pitch::new(v, sr))));
            }
        }
        if let Some(v) = tool("chorus") {
            let delay = num(v, "delay", 15.0, 0.5, 40.0);
            let mix = num(v, "mix", 0.5, 0.0, 1.0);
            c.stages.push(Stage::Chorus(Box::new(Chorus {
                lines: [Line::new((0.1 * sr) as usize + 4), Line::new((0.1 * sr) as usize + 4)],
                phase: 0.0,
                inc: num(v, "rate", 0.8, 0.05, 10.0) / sr,
                delay: delay / 1000.0 * sr,
                depth: num(v, "depth", 3.0, 0.0, 10.0).min(delay * 0.95) / 1000.0 * sr,
                feedback: num(v, "feedback", 0.0, 0.0, 0.9) as f32,
                dry: dry_of(mix) as f32,
                wet: wet_of(mix) as f32,
            })));
        }
        if let Some(v) = tool("tremolo") {
            c.stages.push(Stage::Tremolo { phase: 0.0, inc: num(v, "rate", 5.0, 0.05, 40.0) / sr, depth: num(v, "depth", 0.5, 0.0, 1.0) });
        }
        if let Some(v) = tool("autopan") {
            c.stages.push(Stage::Autopan { phase: 0.0, inc: num(v, "rate", 0.5, 0.02, 20.0) / sr, depth: num(v, "depth", 1.0, 0.0, 1.0) });
        }
        if let Some(v) = tool("stereo") {
            let width = num(v, "width", 1.0, 0.0, 2.0);
            let sign = if flag(v, "invert") { -1.0 } else { 1.0 };
            if width != 1.0 || sign < 0.0 {
                c.stages.push(Stage::Stereo { a: (sign * (1.0 + width) / 2.0) as f32, b: (sign * (1.0 - width) / 2.0) as f32 });
            }
        }
        let mut delay_tail: f64 = 0.0;
        if let Some(v) = tool("delay") {
            let time = num(v, "time", 0.35, 0.01, 4.0);
            let feedback = num(v, "feedback", 0.35, 0.0, 0.95);
            let tone = num(v, "tone", 6000.0, 200.0, 20000.0).min(nyq);
            let mix = num(v, "mix", 0.3, 0.0, 1.0);
            let n = (4.1 * sr) as usize + 4;
            c.stages.push(Stage::Delay(Box::new(Delay {
                pingpong: flag(v, "pingpong"),
                lines: [Line::new(n), Line::new(n)],
                tone: [Biquad::new(false, tone, 0.7071, sr); 2],
                time: time * sr,
                feedback,
                dry: dry_of(mix) as f32,
                wet: wet_of(mix) as f32,
            })));
            delay_tail = if feedback > 0.001 { (time * (1.0 + (0.001f64.ln() / feedback.ln()).ceil())).min(30.0) } else { time } + 0.05;
        }
        let mut reverb_tail: f64 = 0.0;
        if let Some(v) = tool("reverb") {
            if v.get("file").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                c.unlike.push("a reverb's impulse-response file (a room of the engine's own is used)");
            }
            reverb_tail = num(v, "predelay", 20.0, 0.0, 250.0) / 1000.0 + num(v, "decay", 1.8, 0.1, 12.0) + 0.1;
            c.stages.push(Stage::Reverb(Box::new(Fdn::new(v, sr))));
        }
        c.tail_secs = delay_tail.max(reverb_tail).min(30.0);
        c
    }

    pub fn is_empty(&self) -> bool {
        self.stages.is_empty()
    }

    /// One stereo block, in place.
    /// What it is made of: its tools in order (a filter by its poles). Two chains alike are the same tools with other
    /// numbers (a knob turned), which the rig crossfades without letting the old one ring on.
    pub fn sig(&self) -> String {
        let mut out = String::new();
        for st in &self.stages {
            let part = match st {
                Stage::Filter { l, .. } => format!("filter{}", l.len()),
                Stage::Eq { l, .. } => format!("eq{}", l.len()),
                Stage::Dyn(_) => "dyn".into(),
                Stage::Drive { .. } => "drive".into(),
                Stage::Crush(_) => "crush".into(),
                Stage::Pitch(_) => "pitch".into(),
                Stage::Chorus(_) => "chorus".into(),
                Stage::Tremolo { .. } => "tremolo".into(),
                Stage::Autopan { .. } => "autopan".into(),
                Stage::Stereo { .. } => "stereo".into(),
                Stage::Delay(_) => "delay".into(),
                Stage::Reverb(_) => "reverb".into(),
            };
            if !out.is_empty() {
                out.push('>');
            }
            out.push_str(&part);
        }
        out
    }

    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(r.len());
        let (l, r) = (&mut l[..n], &mut r[..n]);
        for s in &mut self.stages {
            match s {
                Stage::Filter { l: fl, r: fr } => {
                    for i in 0..n {
                        let (mut a, mut b) = (l[i] as f64, r[i] as f64);
                        for f in fl.iter_mut() {
                            a = f.run(a);
                        }
                        for f in fr.iter_mut() {
                            b = f.run(b);
                        }
                        l[i] = a as f32;
                        r[i] = b as f32;
                    }
                }
                Stage::Eq { l: fl, r: fr } => {
                    for i in 0..n {
                        let (mut a, mut b) = (l[i] as f64, r[i] as f64);
                        for f in fl.iter_mut() {
                            a = f.run(a);
                        }
                        for f in fr.iter_mut() {
                            b = f.run(b);
                        }
                        l[i] = a as f32;
                        r[i] = b as f32;
                    }
                }
                Stage::Dyn(d) => d.process(l, r),
                Stage::Drive { g, norm, tone, out } => {
                    for i in 0..n {
                        let a = ((*g * (l[i] as f64).clamp(-1.0, 1.0)).tanh() / *norm) * *out;
                        let b = ((*g * (r[i] as f64).clamp(-1.0, 1.0)).tanh() / *norm) * *out;
                        l[i] = tone[0].run(a) as f32;
                        r[i] = tone[1].run(b) as f32;
                    }
                }
                Stage::Crush(c) => c.process(l, r),
                Stage::Pitch(p) => p.process(l, r),
                Stage::Chorus(c) => {
                    for i in 0..n {
                        let d = c.delay + c.depth * (2.0 * PI * c.phase).sin();
                        c.phase += c.inc;
                        if c.phase >= 1.0 {
                            c.phase -= 1.0;
                        }
                        for (k, x) in [&mut l[i], &mut r[i]].into_iter().enumerate() {
                            let y = c.lines[k].get(d);
                            c.lines[k].put(*x + y * c.feedback);
                            *x = *x * c.dry + y * c.wet;
                        }
                    }
                }
                Stage::Tremolo { phase, inc, depth } => {
                    for i in 0..n {
                        let g = (1.0 - *depth / 2.0) + *depth / 2.0 * (2.0 * PI * *phase).sin();
                        *phase += *inc;
                        if *phase >= 1.0 {
                            *phase -= 1.0;
                        }
                        l[i] = (l[i] as f64 * g) as f32;
                        r[i] = (r[i] as f64 * g) as f32;
                    }
                }
                Stage::Autopan { phase, inc, depth } => {
                    // Web Audio's stereo panner, on a stereo sound: the far side's share moved over to the near one
                    for i in 0..n {
                        let p = (*depth * (2.0 * PI * *phase).sin()).clamp(-1.0, 1.0);
                        *phase += *inc;
                        if *phase >= 1.0 {
                            *phase -= 1.0;
                        }
                        let x = if p <= 0.0 { p + 1.0 } else { p };
                        let (gl, gr) = ((x * PI / 2.0).cos(), (x * PI / 2.0).sin());
                        let (a, b) = (l[i] as f64, r[i] as f64);
                        let (ol, or) = if p <= 0.0 { (a + b * gl, b * gr) } else { (a * gl, b + a * gr) };
                        l[i] = ol as f32;
                        r[i] = or as f32;
                    }
                }
                Stage::Stereo { a, b } => {
                    for i in 0..n {
                        let (x, y) = (l[i], r[i]);
                        l[i] = *a * x + *b * y;
                        r[i] = *b * x + *a * y;
                    }
                }
                Stage::Delay(d) => {
                    for i in 0..n {
                        if d.pingpong {
                            let ya = d.lines[0].get(d.time);
                            let yb = d.lines[1].get(d.time);
                            let back = d.tone[0].run(yb as f64) * d.feedback;
                            d.lines[0].put((l[i] + r[i]) * 0.5 + back as f32);
                            d.lines[1].put(ya);
                            l[i] = l[i] * d.dry + ya * d.wet;
                            r[i] = r[i] * d.dry + yb * d.wet;
                        } else {
                            for k in 0..2 {
                                let x = if k == 0 { l[i] } else { r[i] };
                                let y = d.lines[k].get(d.time);
                                let back = d.tone[k].run(y as f64) * d.feedback;
                                d.lines[k].put(x + back as f32);
                                let o = x * d.dry + y * d.wet;
                                if k == 0 {
                                    l[i] = o;
                                } else {
                                    r[i] = o;
                                }
                            }
                        }
                    }
                }
                Stage::Reverb(f) => f.process(l, r),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tone(hz: f64, amp: f32, n: usize) -> Vec<f32> {
        (0..n).map(|i| amp * (2.0 * PI * hz * i as f64 / 48000.0).sin() as f32).collect()
    }
    fn rms(x: &[f32]) -> f64 {
        (x.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / x.len().max(1) as f64).sqrt()
    }
    fn run(chain: Value, eq: Value, x: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let mut c = Chain::new(&chain, &eq, 48000.0);
        let (mut l, mut r) = (x.to_vec(), x.to_vec());
        for k in (0..x.len()).step_by(256) {
            let e = (k + 256).min(x.len());
            c.process(&mut l[k..e], &mut r[k..e]);
        }
        (l, r)
    }

    #[test]
    fn the_pitch_shifter_shifts_at_every_rate_up_to_192_khz() {
        for sr in [44100.0, 48000.0, 96000.0, 176400.0, 192000.0] {
            for (st, want) in [(-12.0, 200.0), (12.0, 800.0)] {
                // its memory reaches as far back as it ever reads: the far end of its window, a lag beyond, the
                // stretch it compares
                let p = Pitch::new(&json!({ "semitones": st }), sr);
                let farthest = p.hi + 2.0 * (p.lag_max + 2) as f64 + 2.0 * p.x as f64;
                assert!((p.mask + 1) as f64 >= farthest, "{sr} Hz: {} frames of memory, read {farthest} back", p.mask + 1);
                let n = sr as usize * 2;
                let x: Vec<f32> = (0..n).map(|i| 0.5 * (2.0 * PI * 400.0 * i as f64 / sr).sin() as f32).collect();
                let mut c = Chain::new(&json!({ "pitch": { "semitones": st } }), &Value::Null, sr);
                let (mut l, mut r) = (x.clone(), x);
                for k in (0..n).step_by(256) {
                    let e = (k + 256).min(n);
                    c.process(&mut l[k..e], &mut r[k..e]);
                }
                let second = &l[n / 2..]; // (a second)
                let crossings = second.windows(2).filter(|w| (w[0] < 0.0) != (w[1] < 0.0)).count() as f64;
                assert!((crossings / 2.0 - want).abs() < want * 0.08, "{sr} Hz, {st} semitones: about {} Hz", crossings / 2.0);
            }
        }
    }

    #[test]
    fn filters_take_away_what_they_should_at_every_slope() {
        let x = tone(100.0, 0.5, 48000);
        for slope in [12, 24, 48] {
            let (l, _) = run(json!({ "highpass": { "hz": 1000, "slope": slope } }), Value::Null, &x);
            let down = 20.0 * (rms(&l[24000..]) / rms(&x[24000..])).log10();
            assert!(down < -(slope as f64) * 3.0 + 2.0, "{slope} dB/oct: 100 Hz is {down:.1} dB down (over three octaves)");
        }
        let (l, _) = run(json!({ "lowpass": { "hz": 300, "slope": 24 } }), Value::Null, &tone(5000.0, 0.5, 48000));
        assert!(rms(&l[24000..]) < 0.5 * 0.7071 * 0.001);
    }

    #[test]
    fn a_bell_and_shelves_move_their_band_by_their_db() {
        let x = tone(1000.0, 0.1, 48000);
        let (l, _) = run(Value::Null, json!({ "mid": 6 }), &x);
        let up = 20.0 * (rms(&l[24000..]) / rms(&x[24000..])).log10();
        assert!((up - 6.0).abs() < 0.2, "a +6 dB bell at 1 kHz: {up:.2}");
        let (l, _) = run(Value::Null, json!({ "low": -12 }), &tone(40.0, 0.1, 48000));
        let down = 20.0 * (rms(&l[24000..]) / rms(&tone(40.0, 0.1, 48000)[24000..])).log10();
        assert!((down + 12.0).abs() < 0.5, "a −12 dB low shelf at 40 Hz: {down:.2}");
    }

    #[test]
    fn the_compressor_turns_down_what_is_over_and_the_drive_keeps_full_scale() {
        let x = tone(300.0, 0.9, 48000);
        let (l, _) = run(json!({ "comp": { "threshold": -20, "ratio": 4, "attack": 1, "release": 100, "makeup": 0 } }), Value::Null, &x);
        let peak = l[24000..].iter().fold(0f32, |a, v| a.max(v.abs()));
        let db = 20.0 * (peak as f64).log10();
        assert!(db < -12.0 && db > -18.0, "a −1 dB peak through −20 dB 4:1: {db:.1} dB");
        let (l, _) = run(json!({ "drive": { "db": 24, "tone": 20000, "out": 0 } }), Value::Null, &tone(300.0, 1.0, 48000));
        let peak = l[24000..].iter().fold(0f32, |a, v| a.max(v.abs()));
        assert!(peak > 0.9 && peak < 1.1, "{peak}");
    }

    #[test]
    fn pitch_down_an_octave_halves_a_tones_frequency() {
        let x = tone(440.0, 0.5, 48000);
        let (l, _) = run(json!({ "pitch": { "semitones": -12, "cents": 0 } }), Value::Null, &x);
        // count rising zero crossings over the second half
        let ups = l[24000..].windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
        assert!((ups as f64 - 110.0).abs() < 6.0, "{ups} cycles in half a second (220 Hz: 110)");
    }

    #[test]
    fn a_delay_repeats_after_its_time_and_a_reverb_rings_and_dies() {
        let mut x = vec![0f32; 48000];
        x[0] = 1.0;
        let (l, _) = run(json!({ "delay": { "time": 0.1, "feedback": 0.5, "tone": 20000, "mix": 1 } }), Value::Null, &x);
        let at = l.iter().position(|v| v.abs() > 0.3).unwrap_or(0);
        assert!((at as i64 - 4800).abs() < 3, "the first repeat at sample {at} (0.1 s: 4800)");
        let (l, _) = run(json!({ "reverb": { "size": 0.5, "decay": 0.5, "predelay": 10, "mix": 1 } }), Value::Null, &x);
        let early = rms(&l[480..9600]);
        let late = rms(&l[40000..48000]);
        assert!(early > 1e-3, "it rings: {early}");
        assert!(late < early * 0.001, "and is 60 dB down well after its decay: {early} then {late}");
        assert!(l.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn every_built_in_voice_builds_and_keeps_a_voice_finite_and_bounded() {
        // (the voices of core/audio/mics.ts VOICES, as the host sends them)
        let voices = [
            json!({ "highpass": { "hz": 400, "slope": 24 }, "lowpass": { "hz": 3000, "slope": 24 }, "drive": { "db": 10, "tone": 3500, "out": -6 } }),
            json!({ "pitch": { "semitones": -12, "cents": 0 }, "reverb": { "size": 0.8, "decay": 2.2, "predelay": 30, "mix": 0.25 } }),
            json!({ "highpass": { "hz": 250, "slope": 24 }, "crush": { "bits": 6, "hz": 9000 }, "chorus": { "rate": 0.1, "depth": 0, "delay": 5, "feedback": 0.7, "mix": 0.6 } }),
            json!({ "lowpass": { "hz": 700, "slope": 24 }, "chorus": { "rate": 0.4, "depth": 4, "delay": 12, "feedback": 0.3, "mix": 0.6 }, "reverb": { "size": 0.5, "decay": 1.4, "predelay": 10, "mix": 0.25 } }),
            json!({ "delay": { "time": 0.28, "feedback": 0.35, "tone": 2500, "mix": 0.25 }, "reverb": { "size": 0.9, "decay": 3.5, "predelay": 40, "mix": 0.35 } }),
        ];
        let x = tone(200.0, 0.5, 48000);
        for v in voices {
            let (l, r) = run(v.clone(), json!({ "mid": 4 }), &x);
            let peak = l.iter().chain(r.iter()).fold(0f32, |a, s| a.max(s.abs()));
            assert!(l.iter().chain(r.iter()).all(|s| s.is_finite()), "{v}");
            assert!(peak < 4.0 && peak > 0.01, "{v}: peak {peak}");
        }
    }
}
