//! A microphone's front and its ceiling: core/audio/chain.ts's `MicFront` and `Ceiling`, ported line for line, so a
//! mic sounds the same on either engine (tests/mic_parity.rs holds them to the TypeScript's own output).
//!
//! The arithmetic is in f64, as JavaScript's is; samples in and out are f32, as a worklet's are. Nothing here
//! allocates once made: `set` retunes the filters it has, keeping their state (a frequency moved on a live mic never
//! clicks or drops out), and a low cut coming in from off is the one time a filter is made, which the control thread
//! does (`FrontParams` carries the whole setting; the audio thread only calls `set` on a front that already has both).
//!
//!   MicFront   trim, a 4th-order Butterworth low cut, a split-band de-esser, an expander, an RMS compressor
//!   Ceiling    nothing out over `db` dBFS: a gain that comes down at once and back over `release`, a clip behind it
//!   Biquad     RBJ's cookbook high- and low-pass, mono, its state carried

use serde_json::Value;

#[inline]
fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// A biquad (RBJ's cookbook), mono, its state carried. `hp`: a high-pass, else a low-pass.
#[derive(Clone, Copy, Debug, Default)]
pub struct Biquad {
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

impl Biquad {
    pub fn new(hp: bool, hz: f64, q: f64, sr: f64) -> Self {
        let mut b = Biquad::default();
        b.set(hp, hz, q, sr);
        b
    }
    pub fn set(&mut self, hp: bool, hz: f64, q: f64, sr: f64) {
        let w = 2.0 * std::f64::consts::PI * hz.clamp(10.0, sr * 0.45) / sr;
        let (cs, al) = (w.cos(), w.sin() / (2.0 * q));
        let a0 = 1.0 + al;
        let (b0, b1, b2) =
            if hp { ((1.0 + cs) / 2.0, -(1.0 + cs), (1.0 + cs) / 2.0) } else { ((1.0 - cs) / 2.0, 1.0 - cs, (1.0 - cs) / 2.0) };
        self.b0 = b0 / a0;
        self.b1 = b1 / a0;
        self.b2 = b2 / a0;
        self.a1 = -2.0 * cs / a0;
        self.a2 = (1.0 - al) / a0;
    }
    #[inline]
    pub fn run(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = if y < 1e-25 && y > -1e-25 { 0.0 } else { y };
        self.y1
    }
}

/// The front's settings (mics.ts `frontOf`): numbers, and three switches.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrontParams {
    pub trim: f64,
    pub low_cut: f64,
    pub ex_threshold: f64,
    pub ex_ratio: f64,
    pub ex_release: f64,
    pub ds_hz: f64,
    pub ds_threshold: f64,
    pub ds_ratio: f64,
    pub ds_max: f64,
    pub cp_threshold: f64,
    pub cp_ratio: f64,
    pub cp_attack: f64,
    pub cp_release: f64,
    pub cp_makeup: f64,
    pub expander: bool,
    pub deesser: bool,
    pub comp: bool,
}

impl Default for FrontParams {
    fn default() -> Self {
        FrontParams {
            trim: 0.0,
            low_cut: 100.0,
            ex_threshold: -55.0,
            ex_ratio: 2.0,
            ex_release: 150.0,
            ds_hz: 5500.0,
            ds_threshold: -32.0,
            ds_ratio: 4.0,
            ds_max: 10.0,
            cp_threshold: -20.0,
            cp_ratio: 2.5,
            cp_attack: 6.0,
            cp_release: 120.0,
            cp_makeup: 0.0,
            expander: true,
            deesser: true,
            comp: true,
        }
    }
}

impl FrontParams {
    /// `prev` with what `v` (a `front` object, as the host sends it) says over it: a key missing, null, '' or not a
    /// number keeps what was there, as `MicFront.set` does.
    pub fn over(prev: &FrontParams, v: &Value) -> FrontParams {
        let mut p = *prev;
        let num = |k: &str, cur: f64| -> f64 {
            match v.get(k) {
                Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()).unwrap_or(cur),
                Some(Value::String(s)) if !s.trim().is_empty() => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()).unwrap_or(cur),
                _ => cur,
            }
        };
        let sw = |k: &str, cur: bool| v.get(k).and_then(Value::as_bool).unwrap_or(cur);
        p.trim = num("trim", p.trim);
        p.low_cut = num("lowCut", p.low_cut);
        p.ex_threshold = num("exThreshold", p.ex_threshold);
        p.ex_ratio = num("exRatio", p.ex_ratio);
        p.ex_release = num("exRelease", p.ex_release);
        p.ds_hz = num("dsHz", p.ds_hz);
        p.ds_threshold = num("dsThreshold", p.ds_threshold);
        p.ds_ratio = num("dsRatio", p.ds_ratio);
        p.ds_max = num("dsMax", p.ds_max);
        p.cp_threshold = num("cpThreshold", p.cp_threshold);
        p.cp_ratio = num("cpRatio", p.cp_ratio);
        p.cp_attack = num("cpAttack", p.cp_attack);
        p.cp_release = num("cpRelease", p.cp_release);
        p.cp_makeup = num("cpMakeup", p.cp_makeup);
        p.expander = sw("expander", p.expander);
        p.deesser = sw("deesser", p.deesser);
        p.comp = sw("comp", p.comp);
        p
    }
}

const Q1: f64 = 0.5412;
const Q2: f64 = 1.3066;
const LR_Q: f64 = std::f64::consts::FRAC_1_SQRT_2;

/// The front of a microphone: what every mic gets before its voice (chain.ts `MicFront`, which says why each part
/// is as it is). Mono in, mono out.
#[derive(Clone, Debug)]
pub struct MicFront {
    sr: f64,
    pub p: FrontParams,
    /// the low cut's two biquads (`hp_on` false: no low cut, the filters kept for when it comes back)
    hp: [Biquad; 2],
    hp_on: bool,
    lo: [Biquad; 2],
    hi: [Biquad; 2],
    ds_env: f64,
    ds_g: f64,
    ex_env: f64,
    ex_g: f64,
    cp_env: f64,
    cp_gr: f64,
    /// the input's peak, and the least gain applied to a sound that was there (read and reset by the meters)
    pub peak: f64,
    pub min_g: f64,
}

impl MicFront {
    pub fn new(sr: f64, p: &FrontParams) -> Self {
        let mut f = MicFront {
            sr,
            p: *p,
            hp: [Biquad::new(true, p.low_cut.max(10.0), Q1, sr), Biquad::new(true, p.low_cut.max(10.0), Q2, sr)],
            hp_on: p.low_cut > 0.0,
            lo: [Biquad::new(false, p.ds_hz, LR_Q, sr); 2],
            hi: [Biquad::new(true, p.ds_hz, LR_Q, sr); 2],
            ds_env: 0.0,
            ds_g: 1.0,
            ex_env: 0.0,
            ex_g: 1.0,
            cp_env: 0.0,
            cp_gr: 0.0,
            peak: 0.0,
            min_g: 1.0,
        };
        f.set(p);
        f
    }

    /// New settings, the filters retuned where they are (their state kept). A low cut that comes in from off starts
    /// from rest, as the TypeScript's new filters do.
    pub fn set(&mut self, p: &FrontParams) {
        self.p = *p;
        let hz = p.low_cut;
        if hz > 0.0 {
            if !self.hp_on {
                self.hp = [Biquad::default(); 2];
            }
            self.hp[0].set(true, hz, Q1, self.sr);
            self.hp[1].set(true, hz, Q2, self.sr);
            self.hp_on = true;
        } else {
            self.hp_on = false;
        }
        for f in &mut self.lo {
            f.set(false, p.ds_hz, LR_Q, self.sr);
        }
        for f in &mut self.hi {
            f.set(true, p.ds_hz, LR_Q, self.sr);
        }
    }

    /// One block: `inp` in (mono), `out` (as long) out.
    pub fn process(&mut self, inp: &[f32], out: &mut [f32]) {
        let (p, sr) = (self.p, self.sr);
        let co = |ms: f64| (-1.0 / (ms.max(0.05) / 1000.0 * sr)).exp();
        let (det, rms, ds_down, ds_up, ex_att, ex_rel, cp_att, cp_rel) =
            (co(5.0), co(20.0), co(1.0), co(60.0), co(2.0), co(p.ex_release), co(p.cp_attack), co(p.cp_release));
        let trim = lin(p.trim);
        let mk = if p.comp { lin(p.cp_makeup) } else { 1.0 };
        let mut peak = self.peak;
        for (i, o) in out.iter_mut().enumerate() {
            let mut s = inp.get(i).copied().unwrap_or(0.0) as f64 * trim;
            let a = s.abs();
            if a > peak {
                peak = a;
            }
            if self.hp_on {
                for f in &mut self.hp {
                    s = f.run(s);
                }
            }
            // the de-esser: the top band's level against its threshold, down fast and back slowly
            let (mut l, mut h) = (s, s);
            for f in &mut self.lo {
                l = f.run(l);
            }
            for f in &mut self.hi {
                h = f.run(h);
            }
            self.ds_env = self.ds_env * det + h * h * (1.0 - det);
            if self.ds_env < 1e-20 {
                self.ds_env = 0.0;
            }
            let mut ds_want = 1.0;
            if p.deesser {
                let lvl = 10.0 * (self.ds_env + 1e-12).log10();
                let over = lvl - p.ds_threshold;
                if over > 0.0 {
                    ds_want = lin(-(p.ds_max.min(over * (1.0 - 1.0 / p.ds_ratio))));
                }
            }
            self.ds_g = ds_want + (self.ds_g - ds_want) * if ds_want < self.ds_g { ds_down } else { ds_up };
            s = l + h * self.ds_g;
            // the expander: under its threshold, the level falls `ratio` times as fast (at most 40 dB)
            let sa = s.abs();
            self.ex_env = if sa > self.ex_env { sa + (self.ex_env - sa) * ex_att } else { sa + (self.ex_env - sa) * ex_rel };
            if self.ex_env < 1e-20 {
                self.ex_env = 0.0;
            }
            let mut g = 1.0;
            if p.expander {
                let lvl = 20.0 * (self.ex_env + 1e-9).log10();
                let under = p.ex_threshold - lvl;
                let want = if under > 0.0 { lin(-(40f64.min(under * (p.ex_ratio - 1.0)))) } else { 1.0 };
                self.ex_g = want + (self.ex_g - want) * if want > self.ex_g { ex_att } else { ex_rel };
                g = self.ex_g;
            }
            // the compressor: on the loudness (mean square over ~20 ms), over its threshold `ratio` to 1 (6 dB soft knee)
            self.cp_env = self.cp_env * rms + s * s * (1.0 - rms);
            if self.cp_env < 1e-20 {
                self.cp_env = 0.0;
            }
            if p.comp {
                let over = 10.0 * (self.cp_env + 1e-18).log10() - p.cp_threshold;
                let (w, r) = (6.0, 1.0 - 1.0 / p.cp_ratio);
                let want = if 2.0 * over < -w {
                    0.0
                } else if 2.0 * over > w {
                    over * r
                } else {
                    r * (over + w / 2.0) * (over + w / 2.0) / (2.0 * w)
                };
                self.cp_gr = want + (self.cp_gr - want) * if want > self.cp_gr { cp_att } else { cp_rel };
                g *= lin(-self.cp_gr);
            }
            let gg = g * self.ds_g;
            if gg < self.min_g && sa > 1e-4 {
                self.min_g = gg;
            }
            *o = (s * g * mk) as f32;
        }
        self.peak = peak;
    }
}

/// A ceiling: nothing out of it over `db` (dBFS). Stereo, the two channels' gain linked (chain.ts `Ceiling`).
#[derive(Clone, Copy, Debug)]
pub struct Ceiling {
    sr: f64,
    g: f64,
    pub db: f64,
    pub release: f64,
    /// the least gain since the meters last read it
    pub min_g: f64,
}

impl Ceiling {
    pub fn new(sr: f64, db: f64) -> Self {
        let mut c = Ceiling { sr, g: 1.0, db: -3.0, release: 80.0, min_g: 1.0 };
        c.set(db, 80.0);
        c
    }
    pub fn set(&mut self, db: f64, release: f64) {
        if db.is_finite() {
            self.db = db.clamp(-24.0, 0.0);
        }
        if release.is_finite() {
            self.release = release.clamp(5.0, 2000.0);
        }
    }
    /// One block, in place.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let ceil = lin(self.db);
        let rel = (-1.0 / (self.release / 1000.0 * self.sr)).exp();
        for i in 0..l.len().min(r.len()) {
            let peak = (l[i].abs() as f64).max(r[i].abs() as f64);
            let want = if peak > ceil { ceil / peak } else { 1.0 };
            self.g = if want < self.g { want } else { want + (self.g - want) * rel };
            if self.g < self.min_g {
                self.min_g = self.g;
            }
            l[i] = (l[i] as f64 * self.g).clamp(-ceil, ceil) as f32;
            r[i] = (r[i] as f64 * self.g).clamp(-ceil, ceil) as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f64, amp: f64, sr: f64, n: usize) -> Vec<f32> {
        (0..n).map(|i| (amp * (2.0 * std::f64::consts::PI * hz * i as f64 / sr).sin()) as f32).collect()
    }
    fn rms_db(x: &[f32]) -> f64 {
        let s: f64 = x.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>() / x.len().max(1) as f64;
        10.0 * (s + 1e-30).log10()
    }

    #[test]
    fn a_low_cut_moved_on_a_live_mic_keeps_the_filters_state_no_step_no_dropout() {
        for sr in [44100.0, 48000.0] {
            let p = FrontParams { expander: false, deesser: false, comp: false, ..Default::default() };
            let mut f = MicFront::new(sr, &p);
            let x = tone(1000.0, 0.3, sr, 4096);
            let mut y = vec![0f32; 4096];
            f.process(&x[..2048], &mut y[..2048]);
            f.set(&FrontParams { low_cut: 110.0, ..p });
            f.process(&x[2048..], &mut y[2048..]);
            // around the change, every sample stays on the tone (a 1 kHz tone is untouched by a 100 or 110 Hz low cut)
            let worst = (2040..2100).map(|i| (y[i] - y[i - 1]).abs()).fold(0f32, f32::max);
            let step = (2.0 * std::f64::consts::PI * 1000.0 / sr * 0.3) as f32;
            assert!(worst < step * 1.05, "{sr}: the largest change from one sample to the next is {worst}, a tone's is {step}");
        }
    }

    #[test]
    fn the_ceiling_holds_whatever_comes_in_and_its_gain_does_the_work() {
        for sr in [44100.0, 48000.0] {
            let mut c = Ceiling::new(sr, -3.0);
            let mut l = tone(200.0, 2.0, sr, 4800);
            let mut r = l.clone();
            c.process(&mut l, &mut r);
            let top = lin(-3.0) as f32;
            assert!(l.iter().chain(r.iter()).all(|v| v.abs() <= top + 1e-6));
            // the gain stage acts: a hard clip of this tone would sit at the ceiling for most of each cycle; held by the
            // gain, the wave keeps its shape and is near the ceiling only round its peaks (a sine: about 13% of the time)
            let near = l[480..].iter().filter(|v| v.abs() > top * 0.98).count() as f64 / (l.len() - 480) as f64;
            assert!(near < 0.3, "{:.0}% of the samples sit at the ceiling: it is clipping, not turning down", near * 100.0);
            assert!(c.min_g < lin(-8.5) && c.min_g > lin(-9.5), "a 2.0 peak held at −3 dBFS is about 9 dB down: {}", c.min_g);
        }
    }

    #[test]
    fn silence_through_the_front_for_seconds_stays_silence_and_never_denormal() {
        let mut f = MicFront::new(48000.0, &FrontParams::default());
        let x = vec![0f32; 48000];
        let mut y = vec![1f32; 48000];
        let mut kick = tone(300.0, 0.5, 48000.0, 480);
        kick.resize(48000, 0.0);
        f.process(&kick, &mut y);
        for _ in 0..5 {
            f.process(&x, &mut y);
        }
        assert!(y.iter().all(|v| v.is_finite() && (*v == 0.0 || v.abs() > 1e-30)));
        assert!(f.ex_env == 0.0 || f.ex_env > 1e-20);
        assert!(f.cp_env == 0.0 || f.cp_env > 1e-20);
        assert!(f.ds_env == 0.0 || f.ds_env > 1e-20);
    }

    #[test]
    fn speech_level_comes_through_the_front_as_it_went_in() {
        // a steady tone at a speaking level (−26 dBFS RMS) under every threshold: the front leaves it where it was
        let sr = 48000.0;
        let mut f = MicFront::new(sr, &FrontParams::default());
        let x = tone(400.0, lin(-23.0), sr, 48000);
        let mut y = vec![0f32; 48000];
        f.process(&x, &mut y);
        let (a, b) = (rms_db(&x[24000..]), rms_db(&y[24000..]));
        assert!((a - b).abs() < 0.5, "in {a:.2} dB, out {b:.2} dB");
    }
}
