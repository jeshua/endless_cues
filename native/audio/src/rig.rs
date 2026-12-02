//! The mic rig on the audio thread (docs/specs/19-mics.md): one strip a microphone, each open for as long as the rig
//! is on, whatever plays or stops. The same graph the audio window builds (app/audio/audio.ts), sample by sample:
//!
//!   its channel ─▶ front (trim, low cut, de-esser, expander, compressor) ─┬─▶ dry (1 − mix) ─────────┐
//!                                                                        └─▶ voice ─▶ wet (mix) ────┴─▶ mute ─▶ level ─▶ pan ─▶ ceiling ─▶ its bus
//!
//! The input: the interleaved frames an input stream has pushed into a ring (input.rs), taken a block at a time and
//! held near a fill of its own (`InputSide`: steered by its lowest fill, a frame at a time, and moved at once, faded,
//! when it is far off). A test run (`--silent`) has no input: each channel is a quiet tone of its own.
//!
//! Nothing is ever cut: a strip comes in, and goes, faded; a change of channel goes down and back up; a change of
//! voice lets the old one ring on (its tail) as its input fades; and a change of input (another device, the stand-in,
//! none) fades the whole input out, swaps it, and fades it back in.
//!
//! Nothing here allocates, locks or waits: strips, voices and the input's ring end arrive made, in boxes, and leave
//! the same way (`Trash`).

use crate::fx::Chain;
use crate::micdsp::{Ceiling, FrontParams, MicFront};
use crate::mixer::BLOCK;
use crate::pcm::Pcm;
use crate::shared::{AtomicF64, Peak};
use crate::voice::{Bin, Trash};
use rtrb::Consumer;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;

pub const MAX_STRIPS: usize = 32;
/// The most input channels read (an interface with more has the rest left).
pub const MAX_IN: usize = 64;
/// A voice comes in, and the old one's input goes out, over this long (s): never a gap, never a click.
pub const VOICE_XF: f64 = 0.05;
pub const MUTE_S: f64 = 0.02;
pub const CHANNEL_XF: f64 = 0.03;
/// Voices going out at once, each ringing on (a reverb's tail) after its input has faded. A change of voice made
/// while all of them are still ringing cuts the one closest to its end.
pub const GOING: usize = 3;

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
    /// the dry mic (the front's output) and its voice (before its gain and mix), as sums of squares over `frames`: the
    /// designer's level match
    pub dry_sq: AtomicF64,
    pub wet_sq: AtomicF64,
    pub frames: AtomicU64,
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

/// A voice going out: its input fading, its output at the wet it had, until its tail has rung out.
pub struct Going {
    chain: Box<Chain>,
    input: Ramp,
    /// its output: held while its tail rings out, or faded with its input (the same tools again: nothing to ring)
    out: Ramp,
    wet: f64,
    /// frames until it is handed back
    left: u64,
}

pub struct Strip {
    pub key: u64,
    pub channel: usize,
    pub bus: Option<usize>,
    front: MicFront,
    voice: Option<Box<Chain>>,
    wet: Ramp,
    going: [Option<Going>; GOING],
    dry: Ramp,
    mute: Ramp,
    level: Ramp,
    pan_l: Ramp,
    pan_r: Ramp,
    /// the channel's own fade (in as the strip is made; a change of channel goes down, across, and back up)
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
    /// the voice's output gain (dB: its level match), on the wet side only
    pub gain: f64,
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

/// The wet side's gain: the mix and the voice's own gain.
pub fn wet_of(mix: f64, gain_db: f64) -> f64 {
    mix.clamp(0.0, 1.0) * 10f64.powf(gain_db.clamp(-24.0, 24.0) / 20.0)
}

impl Strip {
    /// A new strip (made on the control thread), with its voice (or none) in at once, and its channel faded in.
    pub fn new(key: u64, s: &StripSet, voice: Option<Box<Chain>>, sr: f64) -> Self {
        let mix = if voice.is_some() { s.mix.clamp(0.0, 1.0) } else { 0.0 };
        let wet = if voice.is_some() { wet_of(s.mix, s.gain) } else { 0.0 };
        let (pl, pr) = pan_gains(s.pan);
        let mut feed = Ramp::new(0.0);
        feed.go(1.0, CHANNEL_XF, sr);
        Strip {
            key,
            channel: s.channel,
            bus: s.bus,
            front: MicFront::new(sr, &s.front),
            voice,
            wet: Ramp::new(wet),
            going: [None, None, None],
            dry: Ramp::new(1.0 - mix),
            mute: Ramp::new(if s.mute { 0.0 } else { 1.0 }),
            level: Ramp::new(to_lin(s.level)),
            pan_l: Ramp::new(pl),
            pan_r: Ramp::new(pr),
            feed,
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
        let on = self.voice.is_some() && s.has_voice;
        let mix = if on { s.mix.clamp(0.0, 1.0) } else { 0.0 };
        let t = s.secs.max(VOICE_XF);
        self.wet.go(if on { wet_of(s.mix, s.gain) } else { 0.0 }, t, sr);
        self.dry.go(1.0 - mix, t, sr);
        if s.channel == self.channel {
            // (back to the channel it is on before it has left it: it comes back up, and stays)
            if self.next_channel.take().is_some() {
                self.feed.go(1.0, CHANNEL_XF, sr);
            }
        } else if self.next_channel != Some(s.channel) {
            self.next_channel = Some(s.channel);
            self.feed.go(0.0, CHANNEL_XF, sr);
        }
    }

    /// A new voice (or none). The new one comes in over VOICE_XF; the old one's input fades over the same time, and it
    /// rings on until its tail is out (`ring`), then is handed back; or, the same tools with other numbers (a knob
    /// turned in the designer), it fades out whole with its input, as the window's glides do not ring twice.
    /// `mix` and `wet`: the dry/wet mix and the wet side's gain (`wet_of`).
    fn set_voice(&mut self, chain: Option<Box<Chain>>, mix: f64, wet: f64, ring: bool, sr: f64, bin: &mut dyn Bin) {
        let mix = if chain.is_some() { mix.clamp(0.0, 1.0) } else { 0.0 };
        let wet = if chain.is_some() { wet } else { 0.0 };
        if let Some(prev) = self.voice.take() {
            let left = ((VOICE_XF + if ring { prev.tail_secs } else { 0.0 }) * sr).ceil() as u64 + 1;
            let mut input = Ramp::new(1.0);
            input.go(0.0, VOICE_XF, sr);
            let mut out = Ramp::new(1.0);
            if !ring {
                out.go(0.0, VOICE_XF, sr);
            }
            let going = Going { chain: prev, input, out, wet: self.wet.v, left };
            // a free place, or the one closest to its end let go
            let at = match self.going.iter().position(Option::is_none) {
                Some(i) => i,
                None => {
                    let i = (0..GOING).min_by_key(|&i| self.going[i].as_ref().map_or(0, |g| g.left)).unwrap_or(0);
                    if let Some(g) = self.going[i].take() {
                        bin.put(Trash::Chain(g.chain));
                    }
                    i
                }
            };
            self.going[at] = Some(going);
        }
        self.voice = chain;
        self.wet = Ramp::new(0.0);
        self.wet.go(wet, VOICE_XF, sr);
        self.dry.go(1.0 - mix, VOICE_XF, sr);
    }
}

/// The rig's input, as the audio thread has it: the ring an input stream writes into.
///
/// The ring's fill saws up and down by an input buffer and an output buffer, whatever their sizes (512 in and 256 out
/// is a usual pair), and the two may arrive in either order. So it is steered by its LOWEST fill over half a second,
/// held near an output buffer and `MARGIN` (`aim`): equal clocks, whatever the buffers, slip nothing. The fill is
/// only seen when the output reads it, so two clocks that drift (an input and an output that are not one device) do
/// not move it smoothly: it holds, until an input buffer comes after a read it used to come before (or the other
/// way), and then the lowest fill steps by an output buffer at once. Held an output buffer above the margin, that
/// step never runs it dry; past half of it the fill is brought back one frame at a time, at most one frame in
/// `SLIP_EVERY`, so over a long sitting it slips as many frames as the clocks drift. Far off (the output stopped while
/// the input went on: a device moved, a fallback, a stall) it is moved at once to where it should be, faded out and
/// in, never left to creep back.
pub struct InputSide {
    pub ring: Consumer<f32>,
    pub channels: usize,
    /// the input's buffer as asked for (frames), until its first callback says what it really is
    asked: usize,
    started: bool,
    /// the window the lowest fill is looked for in: frames read in it, its length, the lowest fill (as if nothing had
    /// been slipped in it), and the frames slipped in it (dropped − repeated)
    seen: usize,
    window: usize,
    lo: i64,
    net: i64,
    /// a short window after a start or a jump, which may move it again at once
    settling: bool,
    /// frames still to slip (+: dropped, −: repeated), and frames read since the last
    pending: i64,
    since_slip: usize,
    /// frames of fade-in still to give (after a start or a jump)
    fade_in: usize,
    sr: f64,
    pub shared: Arc<InputShared>,
}

/// What the input side says back (read by the control thread).
#[derive(Default, Debug)]
pub struct InputShared {
    /// frames dropped and repeated to stay near the target (two clocks drifting); blocks that ran dry; times the
    /// place was moved at once (a backlog let go)
    pub dropped: AtomicU64,
    pub repeated: AtomicU64,
    pub dry: AtomicU64,
    pub jumps: AtomicU64,
    /// frames that arrived when the ring was full (written by the input's own callback)
    pub overflow: AtomicU64,
    /// the largest buffer the input has given (frames), and when it last gave one (ns since `shared::epoch()`)
    pub quantum: AtomicU64,
    pub last_ns: AtomicU64,
}

/// What the ring holds at its lowest beyond an output buffer (frames): what rides out a buffer arriving a little late.
pub const MARGIN: i64 = 64;
/// Further than this above where it is aimed (frames), it is moved at once, not a frame at a time.
const JUMP: i64 = 512;
/// At most one frame slipped in this many read (some 47 a second at 48 kHz: far more than two clocks drift).
pub const SLIP_EVERY: usize = 1024;
/// A start, a jump or running dry is faded over this many frames.
pub const FADE: usize = 128;

impl InputSide {
    pub fn new(ring: Consumer<f32>, channels: usize, asked: usize, sr: f64) -> Self {
        InputSide {
            ring,
            channels: channels.clamp(1, MAX_IN),
            asked: asked.max(32),
            started: false,
            seen: 0,
            window: 0,
            lo: i64::MAX,
            net: 0,
            settling: true,
            pending: 0,
            since_slip: 0,
            fade_in: 0,
            sr,
            shared: Arc::new(InputShared::default()),
        }
    }

    /// The input's buffer (frames): what its callbacks have given, or what was asked before the first.
    pub fn quantum(&self) -> usize {
        match self.shared.quantum.load(Relaxed) as usize {
            0 => self.asked,
            q => q,
        }
    }
    /// The fill (frames) the ring is started at: an input buffer, two output buffers and the margin (enough whichever
    /// comes first; the short window after it takes it down to its aim).
    pub fn reach(&self, out_frames: usize) -> usize {
        self.quantum() + 2 * out_frames.max(1) + MARGIN as usize
    }
    /// Where its lowest fill is held (frames), and how far either side it may be before it is steered.
    fn aim(out_frames: usize) -> (i64, i64, i64) {
        let o = out_frames.max(1) as i64;
        let aim = o + MARGIN;
        (aim, aim - MARGIN / 2, aim + (o / 2).max(MARGIN))
    }
    fn new_window(&mut self, out_frames: usize, settling: bool) {
        self.settling = settling;
        // (a short one after a start or a move: long enough for the two buffers to have met at every offset)
        let (a, b) = (self.quantum().max(1), out_frames.max(1));
        let (mut x, mut y) = (a, b);
        while y != 0 {
            (x, y) = (y, x % y);
        }
        let half = (self.sr / 2.0) as usize;
        self.window = if settling { (2 * (a / x) * b).clamp(2048, half.max(2048)) } else { half };
        self.seen = 0;
        self.lo = i64::MAX;
        self.net = 0;
    }

    /// `n` frames into `out` (interleaved, `channels` wide): what has come, held near its target. `out_frames`: the
    /// output's own buffer (frames a callback), of which this block is a part.
    pub fn read(&mut self, out: &mut [f32], n: usize, out_frames: usize) {
        let ch = self.channels;
        let out = &mut out[..n * ch];
        let have = self.ring.slots() / ch;
        let reach = self.reach(out_frames).max(n);
        if !self.started {
            if have < reach {
                out.fill(0.0);
                return;
            }
            // started at its reach: whatever came before that is let go
            self.skip(have - reach);
            self.started = true;
            self.fade_in = FADE;
            self.pending = 0;
            self.since_slip = 0;
            self.new_window(out_frames, true);
            self.take(out);
            self.after_read(out, n, out_frames);
            return;
        }
        if have < n {
            // ran dry: what there is, faded to nothing, then silence; started again (faded in) at its reach
            let got = have;
            self.take(&mut out[..got * ch]);
            out[got * ch..].fill(0.0);
            fade_out(&mut out[..got * ch], ch, got.min(FADE));
            self.started = false;
            self.shared.dry.fetch_add(1, Relaxed);
            return;
        }
        let after = have - n;
        self.since_slip += n;
        if after > 2 * reach + BLOCK {
            // a backlog (the output stopped while the input went on): let go at once, faded out and in, to an input
            // buffer and the margin
            self.take(out);
            let keep = reach - out_frames.min(reach - 1);
            self.jump(out, n, after as i64 - keep as i64, out_frames);
            return;
        }
        if self.pending > 0 && self.since_slip >= SLIP_EVERY && after > 0 {
            // ahead (the input's clock is faster): the block read whole, one frame after it let go
            self.take(out);
            self.skip(1);
            self.pending -= 1;
            self.net += 1;
            self.since_slip = 0;
            self.shared.dropped.fetch_add(1, Relaxed);
        } else if self.pending < 0 && self.since_slip >= SLIP_EVERY && n > 1 {
            // behind: one frame fewer read, the last of them said twice
            self.take(&mut out[..(n - 1) * ch]);
            let (head, tail) = out.split_at_mut((n - 1) * ch);
            tail.copy_from_slice(&head[(n - 2) * ch..(n - 1) * ch]);
            self.pending += 1;
            self.net -= 1;
            self.since_slip = 0;
            self.shared.repeated.fetch_add(1, Relaxed);
        } else {
            self.take(out);
        }
        self.after_read(out, n, out_frames);
    }

    /// After a block is read: its fade-in, and the window's lowest fill, looked at when the window is done.
    fn after_read(&mut self, out: &mut [f32], n: usize, out_frames: usize) {
        let ch = self.channels;
        if self.fade_in > 0 {
            let done = FADE - self.fade_in;
            for k in 0..n.min(self.fade_in) {
                let g = (done + k + 1) as f32 / FADE as f32;
                for v in &mut out[k * ch..(k + 1) * ch] {
                    *v *= g;
                }
            }
            self.fade_in -= n.min(self.fade_in);
        }
        let fill = (self.ring.slots() / ch) as i64;
        self.lo = self.lo.min(fill + self.net);
        self.seen += n;
        if self.seen < self.window {
            return;
        }
        let lo = self.lo - self.net;
        let settling = self.settling;
        let (aim, low, high) = Self::aim(out_frames);
        self.new_window(out_frames, false);
        if lo > aim + JUMP || (settling && lo > high) {
            self.jump(out, n, lo - aim, out_frames);
        } else if !(low..=high).contains(&lo) || (self.pending != 0 && (lo - aim).signum() == self.pending.signum()) {
            // (once steered, all the way back to its aim)
            self.pending = lo - aim;
        } else {
            self.pending = 0;
        }
    }

    /// The block just read faded out, `frames` let go, and what comes next faded in.
    fn jump(&mut self, out: &mut [f32], n: usize, frames: i64, out_frames: usize) {
        let ch = self.channels;
        fade_out(&mut out[..n * ch], ch, n);
        let have = (self.ring.slots() / ch) as i64;
        self.skip(frames.clamp(0, have) as usize);
        self.fade_in = FADE;
        self.pending = 0;
        self.shared.jumps.fetch_add(1, Relaxed);
        self.new_window(out_frames, true);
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
        if frames == 0 {
            return;
        }
        if let Ok(chunk) = self.ring.read_chunk(frames * self.channels) {
            chunk.commit_all();
        }
    }
}

/// The last `frames` of `out` (interleaved, `ch` wide) faded to nothing, in a straight line.
fn fade_out(out: &mut [f32], ch: usize, frames: usize) {
    let n = out.len() / ch;
    let frames = frames.min(n);
    if frames == 0 {
        return;
    }
    let from = n - frames;
    for k in 0..frames {
        let g = (frames - 1 - k) as f32 / frames as f32;
        for v in &mut out[(from + k) * ch..(from + k + 1) * ch] {
            *v *= g;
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

/// A take played into the strips in place of their input (Replay, and the voice designer's source): each strip's own
/// track, or silence for a strip with none (the mics are off meanwhile). Looped, a stretch of it goes round, faded
/// 5 ms at each end so the wrap never clicks; not looped, it ends, and the strips have their input back.
pub struct Replay {
    /// each strip's track (by its key): a take's raw file, at the mixer's rate, its first channel read
    pub tracks: Vec<(u64, Arc<Pcm>)>,
    pub start: usize,
    pub end: usize,
    pub looped: bool,
    pos: usize,
    fade: usize,
    pub shared: Arc<ReplayShared>,
}

#[derive(Default, Debug)]
pub struct ReplayShared {
    /// it played to its end (said by the control thread)
    pub ended: AtomicBool,
}

impl Replay {
    /// `start`, `end`: frames (end 0: the longest track's end).
    pub fn new(tracks: Vec<(u64, Arc<Pcm>)>, start: usize, end: usize, looped: bool, sr: f64) -> Self {
        let longest = tracks.iter().map(|t| t.1.frames).max().unwrap_or(0);
        let end = if end == 0 || end > longest { longest } else { end };
        let start = start.min(end);
        let fade = ((sr * 0.005) as usize).min((end - start) / 2);
        Replay { tracks, start, end, looped, pos: start, fade, shared: Arc::new(ReplayShared::default()) }
    }
    /// The frame of the take `k` frames into this block, and its edge fade (None: past its end).
    #[inline]
    fn at(&self, k: usize) -> Option<(usize, f32)> {
        let len = self.end - self.start;
        if len == 0 {
            return None;
        }
        let i = if self.looped { self.start + (self.pos - self.start + k) % len } else { self.pos + k };
        if i >= self.end {
            return None;
        }
        if !self.looped || self.fade == 0 {
            return Some((i, 1.0));
        }
        let d = (i - self.start).min(self.end - 1 - i);
        Some((i, (d as f32 / self.fade as f32).min(1.0)))
    }
    fn sample(&self, key: u64, k: usize) -> f32 {
        let Some((i, g)) = self.at(k) else { return 0.0 };
        match self.tracks.iter().find(|t| t.0 == key) {
            Some((_, p)) if i < p.frames => p.data[i * p.channels] * g,
            _ => 0.0,
        }
    }
    fn advance(&mut self, n: usize) -> bool {
        let len = self.end - self.start;
        if self.looped && len > 0 {
            self.pos = self.start + (self.pos - self.start + n) % len;
            false
        } else {
            self.pos += n;
            self.pos >= self.end
        }
    }
}

pub enum RigMsg {
    Add(Box<Strip>),
    Remove(u64),
    Set(u64, Box<StripSet>),
    /// `wet`: the wet side's gain (`wet_of`); `ring`: the old voice's tail rings out (another set of tools)
    Voice {
        key: u64,
        chain: Option<Box<Chain>>,
        mix: f64,
        wet: f64,
        ring: bool,
    },
    Input(Option<Box<InputSide>>),
    StandIn(bool),
    Probe(Option<Arc<Probe>>),
    /// a take into the strips in place of their input (None: their input back), faded across as a change of input is
    Replay(Option<Box<Replay>>),
}

/// The rig, inside the mixer.
pub struct Rig {
    // (boxes: they arrive made on the control thread, and leave to be freed there)
    #[allow(clippy::vec_box)]
    strips: Vec<Box<Strip>>,
    input: Option<Box<InputSide>>,
    stand_in: bool,
    /// a change of input waiting for the one there to fade out (`swap`): the new ring end (or none), the stand-in
    next_input: Option<Option<Box<InputSide>>>,
    next_stand: Option<bool>,
    replay: Option<Box<Replay>>,
    next_replay: Option<Option<Box<Replay>>>,
    swap: Ramp,
    /// the swap's gain, frame by frame, in this block
    sw: Box<[f32; BLOCK]>,
    stand_phase: [f64; 8],
    probe: Option<Arc<Probe>>,
    /// the output's buffer (frames a callback; 0: a block is one), as the mixer was last given it
    pub out_frames: usize,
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
            next_input: None,
            next_stand: None,
            replay: None,
            next_replay: None,
            swap: Ramp::new(1.0),
            sw: Box::new([1.0; BLOCK]),
            stand_phase: [0.0; 8],
            probe: None,
            out_frames: 0,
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
            RigMsg::Voice { key, chain, mix, wet, ring } => match self.strips.iter_mut().find(|s| s.key == key) {
                Some(s) => s.set_voice(chain, mix, wet, ring, sr, bin),
                None => {
                    if let Some(c) = chain {
                        bin.put(Trash::Chain(c));
                    }
                }
            },
            RigMsg::Input(i) => {
                if self.heard() {
                    // (faded out first: swapped in `render` once it is silent)
                    if let Some(Some(old)) = self.next_input.replace(i) {
                        bin.put(Trash::Input(old));
                    }
                    self.swap.go(0.0, CHANNEL_XF, sr);
                } else if let Some(old) = std::mem::replace(&mut self.input, i) {
                    bin.put(Trash::Input(old));
                }
            }
            RigMsg::StandIn(on) => {
                if self.heard() {
                    self.next_stand = Some(on);
                    self.swap.go(0.0, CHANNEL_XF, sr);
                } else {
                    self.stand_in = on;
                }
            }
            RigMsg::Replay(r) => {
                if self.heard() || self.replay.is_some() {
                    if let Some(Some(old)) = self.next_replay.replace(r) {
                        bin.put(Trash::Replay(old));
                    }
                    self.swap.go(0.0, CHANNEL_XF, sr);
                } else if let Some(old) = std::mem::replace(&mut self.replay, r) {
                    bin.put(Trash::Replay(old));
                }
            }
            RigMsg::Probe(p) => {
                if let Some(old) = std::mem::replace(&mut self.probe, p) {
                    bin.put(Trash::Probe(old));
                }
            }
        }
    }

    /// Whether the input is reaching a strip now (and so must be faded out before it changes).
    fn heard(&self) -> bool {
        !self.strips.is_empty()
            && (self.input.is_some() || self.stand_in || self.replay.is_some() || self.next_input.is_some() || self.next_stand.is_some())
    }

    pub fn is_idle(&self) -> bool {
        self.strips.is_empty()
            && self.input.is_none()
            && self.probe.is_none()
            && self.next_input.is_none()
            && self.replay.is_none()
            && self.next_replay.is_none()
    }

    /// A change of input waiting, made once the old one has faded out; the new one faded in.
    fn swap_now(&mut self, sr: f64, bin: &mut dyn Bin) {
        if self.next_input.is_none() && self.next_stand.is_none() && self.next_replay.is_none() {
            return;
        }
        let out = self.swap.still() && self.swap.v == 0.0;
        if !out && !self.strips.is_empty() {
            return;
        }
        if let Some(i) = self.next_input.take() {
            if let Some(old) = std::mem::replace(&mut self.input, i) {
                bin.put(Trash::Input(old));
            }
        }
        if let Some(on) = self.next_stand.take() {
            self.stand_in = on;
        }
        if let Some(r) = self.next_replay.take() {
            if let Some(old) = std::mem::replace(&mut self.replay, r) {
                bin.put(Trash::Replay(old));
            }
        }
        self.swap.go(1.0, CHANNEL_XF, sr);
    }

    /// One block: the input read, each strip into its bus's two buffers (`bus_l(b)`, before the bus's fader).
    /// `frame`: the mixer's count at the block's first frame (the probe's clock).
    pub fn render(&mut self, n: usize, sr: f64, frame: u64, buses: &mut [(&mut [f32], &mut [f32])], bin: &mut dyn Bin) {
        if self.is_idle() {
            return;
        }
        let n = n.min(BLOCK);
        self.swap_now(sr, bin);
        let out_frames = if self.out_frames == 0 { n } else { self.out_frames };
        // the input, a block of it (every channel the device gives)
        let ch = match &mut self.input {
            Some(inp) => {
                let ch = inp.channels;
                inp.read(&mut self.inbuf, n, out_frames);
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
        // the input's own fade, while it is being changed (a take's too)
        let swapping = !(self.swap.still() && self.swap.v == 1.0);
        for k in 0..n {
            self.sw[k] = self.swap.tick() as f32;
        }
        if ch > 0 && swapping {
            for k in 0..n {
                let g = self.sw[k];
                for v in &mut self.inbuf[k * ch..(k + 1) * ch] {
                    *v *= g;
                }
            }
        }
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
                self.x[k] = match &self.replay {
                    // (a take in place of the input: this strip's own track, or nothing)
                    Some(r) => (r.sample(s.key, k) as f64 * g) as f32 * self.sw[k],
                    None if s.channel < ch => (self.inbuf[k * ch + s.channel] as f64 * g) as f32,
                    None => 0.0,
                };
            }
            let peak_in = self.x[..n].iter().fold(0f32, |a, v| a.max(v.abs()));
            s.shared.inp.put(peak_in);
            s.front.min_g = 1.0;
            s.front.process(&self.x[..n], &mut self.f[..n]);
            let front_g = s.front.min_g;
            let mut sq = 0f64;
            for v in &self.f[..n] {
                sq += (*v as f64) * (*v as f64);
            }
            s.shared.dry_sq.add(sq);
            s.shared.frames.fetch_add(n as u64, Relaxed);
            // the voice (and the ones going out)
            let has_voice = s.voice.is_some();
            if has_voice {
                self.wl[..n].copy_from_slice(&self.f[..n]);
                self.wr[..n].copy_from_slice(&self.f[..n]);
                if let Some(v) = &mut s.voice {
                    v.process(&mut self.wl[..n], &mut self.wr[..n]);
                }
                let mut sq = 0f64;
                for k in 0..n {
                    let m = (self.wl[k] as f64 + self.wr[k] as f64) / 2.0;
                    sq += m * m;
                }
                s.shared.wet_sq.add(sq);
            }
            for k in 0..n {
                let (w, d) = (s.wet.tick(), s.dry.tick());
                let x = self.f[k] as f64;
                let (a, b) = if has_voice { (self.wl[k] as f64, self.wr[k] as f64) } else { (0.0, 0.0) };
                self.dl[k] = (x * d + a * w) as f32;
                self.dr[k] = (x * d + b * w) as f32;
            }
            for slot in s.going.iter_mut() {
                let Some(g) = slot else { continue };
                // (its input fading, its output as it was: what it holds rings out)
                for k in 0..n {
                    let a = (self.f[k] as f64 * g.input.tick()) as f32;
                    self.wl[k] = a;
                    self.wr[k] = a;
                }
                g.chain.process(&mut self.wl[..n], &mut self.wr[..n]);
                for k in 0..n {
                    let w = g.wet * g.out.tick();
                    self.dl[k] += (self.wl[k] as f64 * w) as f32;
                    self.dr[k] += (self.wr[k] as f64 * w) as f32;
                }
                g.left = g.left.saturating_sub(n as u64);
                if g.left == 0 {
                    if let Some(g) = slot.take() {
                        bin.put(Trash::Chain(g.chain));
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
                let mut gone = self.strips.swap_remove(i);
                for g in gone.going.iter_mut() {
                    if let Some(g) = g.take() {
                        bin.put(Trash::Chain(g.chain));
                    }
                }
                bin.put(Trash::Strip(gone));
                continue;
            }
            i += 1;
        }
        // a take played to its end: said, and the strips' input back (faded in)
        if let Some(r) = &mut self.replay {
            if r.advance(n) && !r.shared.ended.swap(true, Relaxed) && self.next_replay.is_none() {
                self.next_replay = Some(None);
                self.swap.go(0.0, CHANNEL_XF, sr);
            }
        }
        // (with no strip left to hear it, a change of input waits for nothing)
        if self.strips.is_empty() {
            self.swap_now(sr, bin);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtrb::{Producer, RingBuffer};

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
            gain: 0.0,
            secs: 0.0,
        }
    }
    fn render(rig: &mut Rig, n: usize, frame: u64, l: &mut [f32], r: &mut [f32], bin: &mut Keep) {
        let mut buses = [(&mut l[..], &mut r[..])];
        rig.render(n, 48000.0, frame, &mut buses, bin);
    }
    /// `blocks` blocks of `n` frames of the left bus, one after the other.
    fn run(rig: &mut Rig, blocks: usize, n: usize, bin: &mut Keep) -> Vec<f32> {
        let (mut l, mut r) = (vec![0f32; n], vec![0f32; n]);
        let mut all = Vec::with_capacity(blocks * n);
        for b in 0..blocks {
            l.fill(0.0);
            r.fill(0.0);
            render(rig, n, (b * n) as u64, &mut l, &mut r, bin);
            all.extend_from_slice(&l);
        }
        all
    }
    fn worst_step(x: &[f32]) -> f32 {
        x.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0f32, f32::max)
    }
    fn peak(x: &[f32]) -> f32 {
        x.iter().fold(0f32, |a, v| a.max(v.abs()))
    }
    /// Sign changes: twice a tone's frequency over a second.
    fn crossings(x: &[f32]) -> usize {
        x.windows(2).filter(|w| (w[0] < 0.0) != (w[1] < 0.0)).count()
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
    fn a_strip_added_to_a_live_input_fades_in() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &set(0), None, 48000.0))), 48000.0, &mut bin);
        run(&mut rig, 20, 128, &mut bin);
        let mut s = set(1);
        s.bus = Some(1);
        let (mut l, mut r, mut l2, mut r2) = (vec![0f32; 128], vec![0f32; 128], vec![0f32; 128], vec![0f32; 128]);
        rig.apply(RigMsg::Add(Box::new(Strip::new(2, &s, None, 48000.0))), 48000.0, &mut bin);
        let mut all = Vec::new();
        for b in 0..20 {
            for x in [&mut l, &mut r, &mut l2, &mut r2] {
                x.fill(0.0);
            }
            let mut buses = [(&mut l[..], &mut r[..]), (&mut l2[..], &mut r2[..])];
            rig.render(128, 48000.0, b * 128, &mut buses, &mut bin);
            all.extend_from_slice(&l2);
        }
        assert!(all[0].abs() < 1e-3, "its first sample is (nearly) nothing: {}", all[0]);
        assert!(worst_step(&all) < 0.006, "it comes up with no step: {}", worst_step(&all));
        assert!(peak(&all[1500..]) > 0.03, "and it is there: {}", peak(&all[1500..]));
    }

    #[test]
    fn a_change_of_channel_taken_back_within_its_fade_stays_where_it_was() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &set(0), None, 48000.0))), 48000.0, &mut bin);
        run(&mut rig, 40, 128, &mut bin);
        // to channel 3, and back to 1 ten milliseconds later
        rig.apply(RigMsg::Set(1, Box::new(set(2))), 48000.0, &mut bin);
        run(&mut rig, 4, 120, &mut bin);
        rig.apply(RigMsg::Set(1, Box::new(set(0))), 48000.0, &mut bin);
        let out = run(&mut rig, 400, 120, &mut bin);
        // channel 1 is 220 Hz, channel 3 440 Hz: a second of it crosses zero some 440 times, not 880
        let n = crossings(&out[out.len() - 48000..]);
        assert!((420..=460).contains(&n), "on channel 1 still: {n} crossings in a second");
    }

    #[test]
    fn a_voice_change_crossfades_with_no_jump_and_the_old_voice_rings_out_before_it_is_handed_back() {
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
                    RigMsg::Voice {
                        key: 1,
                        chain: Some(Box::new(Chain::new(&pitch, &serde_json::Value::Null, 48000.0))),
                        mix: 1.0,
                        wet: 1.0,
                        ring: true,
                    },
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
    fn voices_changed_quickly_each_fade_out_whole_and_a_room_rings_on() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        let mut s = set(0);
        s.has_voice = true;
        let room = serde_json::json!({ "reverb": { "decay": 1.0, "mix": 1.0 } });
        let v = Box::new(Chain::new(&room, &serde_json::Value::Null, 48000.0));
        let tail = v.tail_secs;
        assert!(tail > 0.5, "a room has a tail: {tail}");
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &s, Some(v), 48000.0))), 48000.0, &mut bin);
        let mut all = run(&mut rig, 100, 128, &mut bin);
        // three changes ten milliseconds apart: none of the voices going out is cut
        for c in [serde_json::json!({ "lowpass": { "hz": 2000 } }), serde_json::json!({ "highpass": { "hz": 300 } })] {
            rig.apply(
                RigMsg::Voice {
                    key: 1,
                    chain: Some(Box::new(Chain::new(&c, &serde_json::Value::Null, 48000.0))),
                    mix: 1.0,
                    wet: 1.0,
                    ring: true,
                },
                48000.0,
                &mut bin,
            );
            all.extend(run(&mut rig, 4, 120, &mut bin));
        }
        rig.apply(RigMsg::Voice { key: 1, chain: None, mix: 1.0, wet: 1.0, ring: true }, 48000.0, &mut bin);
        all.extend(run(&mut rig, 40, 120, &mut bin));
        // (the two filters, with no tail, are handed back once their input is out; the room is not)
        assert_eq!(bin.0.iter().filter(|t| matches!(t, Trash::Chain(_))).count(), 2, "a tenth of a second on, the room still rings");
        assert!(worst_step(&all[12000..]) < 0.02, "no step across the changes: {}", worst_step(&all[12000..]));
        run(&mut rig, ((tail + 0.2) * 48000.0 / 128.0) as usize, 128, &mut bin);
        assert_eq!(bin.0.iter().filter(|t| matches!(t, Trash::Chain(_))).count(), 3, "all three handed back once rung out");
    }

    #[test]
    fn a_change_of_input_fades_out_and_in_and_the_rig_off_never_cuts() {
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        rig.apply(RigMsg::Add(Box::new(Strip::new(1, &set(0), None, 48000.0))), 48000.0, &mut bin);
        let mut all = run(&mut rig, 100, 128, &mut bin);
        // the stand-in let go (an input opened in its place, which has nothing in it yet): faded, not cut
        let (_tx, rx) = RingBuffer::<f32>::new(48000);
        rig.apply(RigMsg::Input(Some(Box::new(InputSide::new(rx, 1, 256, 48000.0)))), 48000.0, &mut bin);
        rig.apply(RigMsg::StandIn(false), 48000.0, &mut bin);
        all.extend(run(&mut rig, 40, 128, &mut bin));
        assert!(worst_step(&all) < 0.004, "faded out: {}", worst_step(&all));
        assert!(peak(&all[all.len() - 1000..]) < 1e-6);
        // the rig off as the host turns it off: the strip let go and the input gone in the same breath
        rig.apply(RigMsg::Input(None), 48000.0, &mut bin);
        rig.apply(RigMsg::StandIn(true), 48000.0, &mut bin);
        let mut all = run(&mut rig, 100, 128, &mut bin);
        assert!(peak(&all[6000..]) > 0.03, "the stand-in back");
        rig.apply(RigMsg::Remove(1), 48000.0, &mut bin);
        rig.apply(RigMsg::Input(None), 48000.0, &mut bin);
        rig.apply(RigMsg::StandIn(false), 48000.0, &mut bin);
        all.extend(run(&mut rig, 40, 128, &mut bin));
        assert!(worst_step(&all) < 0.004, "faded out: {}", worst_step(&all));
        assert!(rig.is_idle(), "and the rig is idle");
    }

    #[test]
    fn the_probe_reads_the_first_click_by_the_mixers_frame() {
        let (mut tx, rx) = RingBuffer::<f32>::new(48000);
        let mut rig = Rig::default();
        let mut bin = Keep(Vec::new());
        rig.apply(RigMsg::Input(Some(Box::new(InputSide::new(rx, 1, 256, 48000.0)))), 48000.0, &mut bin);
        let p = Arc::new(Probe::new(0, 0.3));
        p.armed.store(true, Relaxed);
        rig.apply(RigMsg::Probe(Some(p.clone())), 48000.0, &mut bin);
        let (mut l, mut r) = (vec![0f32; 256], vec![0f32; 256]);
        // an input in step with the output, a buffer of 256 before each of the output's; its frame 3000 a click
        for b in 0..40u64 {
            for i in b * 256..(b + 1) * 256 {
                tx.push(if i == 3000 { 0.9 } else { 0.0 }).unwrap();
            }
            render(&mut rig, 256, b * 256, &mut l, &mut r, &mut bin);
        }
        // heard as late as the ring holds it: an input buffer and the margin
        let at = p.heard.load(Relaxed);
        assert!((3000..=3000 + 256 + 64).contains(&at), "heard at frame {at}");
    }

    // ── the input's ring, against two pretended clocks ──

    struct Sim {
        tx: Producer<f32>,
        side: InputSide,
        out: Vec<f32>,
        heard: Vec<f32>,
        fills: Vec<(f64, usize)>,
    }
    struct Clocks {
        q_in: usize,
        q_out: usize,
        /// how much faster the input's clock runs (parts per million)
        ppm: f64,
        /// how late an input buffer may arrive (frames, at random, so that it lands either side of an output's)
        jitter: f64,
    }
    /// `secs` of an input pushing `q_in` frames of a steady 0.5 and an output taking `q_out` a callback, by the
    /// output's clock; `gap`: a stretch (s) in which the output asks for nothing, the input going on.
    fn simulate(c: &Clocks, secs: f64, gap: Option<(f64, f64)>, input_stops: Option<f64>) -> Sim {
        let sr = 48000.0;
        let (tx, rx) = RingBuffer::<f32>::new(24000);
        let mut s = Sim { tx, side: InputSide::new(rx, 1, c.q_in, sr), out: vec![0f32; BLOCK], heard: Vec::new(), fills: Vec::new() };
        let mut seed = 12345u64;
        let mut rnd = move || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as f64 / (1u64 << 31) as f64
        };
        let period_in = c.q_in as f64 / (1.0 + c.ppm * 1e-6);
        let (mut k_in, mut k_out) = (0u64, 0u64);
        let mut t_in = rnd() * c.jitter;
        let end = secs * sr;
        loop {
            let t_out = k_out as f64 * c.q_out as f64;
            if t_out >= end {
                break;
            }
            let input_on = input_stops.is_none_or(|at| t_in < at * sr);
            if input_on && t_in <= t_out {
                s.side.shared.quantum.fetch_max(c.q_in as u64, Relaxed);
                if s.tx.slots() >= c.q_in {
                    for _ in 0..c.q_in {
                        s.tx.push(0.5).unwrap();
                    }
                } else {
                    s.side.shared.overflow.fetch_add(c.q_in as u64, Relaxed);
                }
                k_in += 1;
                t_in = k_in as f64 * period_in + rnd() * c.jitter;
                continue;
            }
            k_out += 1;
            if gap.is_some_and(|(a, b)| t_out >= a * sr && t_out < b * sr) {
                continue;
            }
            let mut left = c.q_out;
            while left > 0 {
                let n = left.min(BLOCK);
                s.side.read(&mut s.out, n, c.q_out);
                s.heard.extend_from_slice(&s.out[..n]);
                left -= n;
            }
            s.fills.push((t_out / sr, s.side.ring.slots()));
        }
        s
    }
    fn slips(s: &InputSide) -> u64 {
        s.shared.dropped.load(Relaxed) + s.shared.repeated.load(Relaxed)
    }

    #[test]
    fn equal_clocks_slip_nothing_whatever_the_two_buffers_and_however_they_arrive() {
        for (q_in, q_out, jitter) in [
            (256, 256, 0.0),
            (512, 256, 0.0),
            (256, 512, 0.0),
            (512, 256, 120.0),
            (128, 256, 60.0),
            (480, 512, 40.0),
            (441, 512, 30.0),
            (1024, 128, 200.0),
        ] {
            let c = Clocks { q_in, q_out, ppm: 0.0, jitter };
            let first = simulate(&c, 3.0, None, None);
            let all = simulate(&c, 60.0, None, None);
            let sh = &all.side.shared;
            assert_eq!(slips(&all.side), slips(&first.side), "{q_in} in, {q_out} out, {jitter} late: slipped after it settled");
            assert_eq!(sh.jumps.load(Relaxed), first.side.shared.jumps.load(Relaxed), "{q_in}/{q_out}: moved after it settled");
            assert_eq!(sh.dry.load(Relaxed), 0, "{q_in}/{q_out}: never ran dry");
            assert!(slips(&first.side) < 100, "{q_in}/{q_out}: settled with few slips: {}", slips(&first.side));
            // as late as an input buffer, an output buffer and the margin, at most
            let late = all.fills.iter().skip(all.fills.len() / 2).map(|f| f.1).max().unwrap();
            assert!(late <= q_in + 2 * q_out + 64 + jitter as usize + 16, "{q_in}/{q_out}: holds {late} frames at most");
        }
    }

    #[test]
    fn two_clocks_that_drift_slip_as_often_as_they_drift_and_no_more() {
        for (ppm, q_in, q_out) in [(50.0, 512, 256), (-50.0, 512, 256), (-50.0, 256, 256), (50.0, 480, 512)] {
            let c = Clocks { q_in, q_out, ppm, jitter: 40.0 };
            let s = simulate(&c, 200.0, None, None);
            let (dropped, repeated) = (s.side.shared.dropped.load(Relaxed) as f64, s.side.shared.repeated.load(Relaxed) as f64);
            let drift = 200.0 * 48000.0 * ppm.abs() * 1e-6; // 480 frames
            let (with, against) = if ppm > 0.0 { (dropped, repeated) } else { (repeated, dropped) };
            // (within an output buffer of it: the fill is seen to move in steps of one)
            assert!((with - drift).abs() <= (q_out + 64) as f64, "{ppm} ppm, {q_in}/{q_out}: {with} slipped for {drift} drifted");
            assert!(against <= 64.0, "{ppm} ppm: {against} the other way");
            assert_eq!(s.side.shared.dry.load(Relaxed), 0, "{ppm} ppm: {:?}", s.side.shared);
        }
    }

    #[test]
    fn a_backlog_from_an_output_that_stopped_is_let_go_at_once_faded() {
        let c = Clocks { q_in: 256, q_out: 256, ppm: 0.0, jitter: 0.0 };
        let s = simulate(&c, 6.0, Some((3.0, 3.4)), None);
        assert!(s.side.shared.jumps.load(Relaxed) >= 1);
        // a tenth of a second after the output came back, the mics are as late as they were before it stopped
        let before = s.fills.iter().filter(|f| f.0 > 2.0 && f.0 < 3.0).map(|f| f.1).max().unwrap();
        let after = s.fills.iter().filter(|f| f.0 > 3.5).map(|f| f.1).max().unwrap();
        assert!(after <= before + 256, "{after} frames held after it came back, {before} before");
        // the move faded: a steady input has no step in it but the fades'
        let worst = worst_step(&s.heard[48000..]);
        assert!(worst < 0.01, "the largest step: {worst}");
        assert_eq!(s.side.shared.dry.load(Relaxed), 0);
    }

    #[test]
    fn an_input_that_stops_fades_to_silence() {
        let c = Clocks { q_in: 256, q_out: 256, ppm: 0.0, jitter: 0.0 };
        let s = simulate(&c, 3.0, None, Some(2.0));
        assert!(s.side.shared.dry.load(Relaxed) >= 1);
        let worst = worst_step(&s.heard[48000..]);
        assert!(worst < 0.01, "the largest step: {worst}");
        assert!(peak(&s.heard[s.heard.len() - 4800..]) == 0.0);
    }
}
