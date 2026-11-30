//! The audio device (cpal), and the clock a test run uses instead.
//!
//! The mixer is parked between buffers (`Park`: one pointer, swapped, never a lock): a device's callback takes it
//! for the length of a buffer and puts it back. To move it to another device the control thread takes it from where
//! it is parked, and the old device's callback, finding nothing there, writes silence until it is closed.
//!
//! So a device that has died (its cable pulled: no more callbacks, ever) still gives the mixer up, with every sound
//! in it where it was: on the device opened next they play on from there. (Before, the mixer was inside the callback
//! and was asked for through a queue: a dead device never answered, and what was playing was lost.)

use crate::control::{Ends, In, Opened, Output};
use crate::mixer::{Back, Mixer, Msg};
use crate::shared::{now_ns, Meters, MAX_OUT};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use crossbeam_channel::Sender;
use rtrb::{Producer, RingBuffer};
use serde_json::{json, Value};
use std::sync::atomic::AtomicPtr;
use std::sync::atomic::Ordering::{AcqRel, Relaxed};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A new mixer and the ends of its two queues (the control thread keeps `Producer<Msg>` and `Consumer<Back>`).
pub fn engine(sr: f64, channels: usize, meters: Arc<Meters>) -> (Mixer, Ends) {
    let (tx, rx) = RingBuffer::<Msg>::new(8192);
    let (btx, brx) = RingBuffer::<Back>::new(16384);
    (Mixer::new(sr, channels, rx, btx, meters.clone()), Ends { tx, rx: brx, meters })
}

/// Where the mixer is between buffers: taken by the one callback that has this device for the length of a buffer,
/// or by the control thread when the device is being left. Whoever finds it gone goes without.
pub struct Park(AtomicPtr<Mixer>);

impl Park {
    pub fn empty() -> Arc<Park> {
        Arc::new(Park(AtomicPtr::new(std::ptr::null_mut())))
    }
    /// The mixer, if it is parked (None: someone has it, or it has been taken away for good).
    #[inline]
    pub fn take(&self) -> Option<Box<Mixer>> {
        let p = self.0.swap(std::ptr::null_mut(), AcqRel);
        // (a pointer that came from `put`'s Box and has been swapped out: this is the only owner of it now)
        (!p.is_null()).then(|| unsafe { Box::from_raw(p) })
    }
    /// The mixer, parked (a mixer found already there is the one that stays: this one is given back).
    #[inline]
    pub fn put(&self, m: Box<Mixer>) -> Option<Box<Mixer>> {
        let p = Box::into_raw(m);
        match self.0.compare_exchange(std::ptr::null_mut(), p, AcqRel, Relaxed) {
            Ok(_) => None,
            Err(_) => Some(unsafe { Box::from_raw(p) }),
        }
    }
}

impl Drop for Park {
    fn drop(&mut self) {
        drop(self.take());
    }
}

/// A test run's clock: no device, the mixer rendered in real time on a thread of its own (into nothing). Each block
/// is said to be heard at the moment it is due (not when the thread woke), as a device's clock would say.
pub fn run_silent(mut mixer: Mixer, block: usize) {
    std::thread::Builder::new()
        .name("ec-silent".into())
        .spawn(move || {
            let ch = mixer.channels;
            let mut buf = vec![0f32; block * ch];
            let period = Duration::from_secs_f64(block as f64 / mixer.sr);
            let start = Instant::now();
            let mut next = start;
            loop {
                let due = now_ns().saturating_add((next.saturating_duration_since(Instant::now())).as_nanos() as u64);
                let t = Instant::now();
                mixer.render(&mut buf, due, 0);
                mixer.meters.load.put((t.elapsed().as_secs_f64() / period.as_secs_f64()) as f32);
                next += period;
                let now = Instant::now();
                if next > now {
                    std::thread::sleep(next - now);
                } else if now - next > Duration::from_millis(200) {
                    // (the computer slept, or the thread was held up: carry on from now, not by catching up)
                    mixer.meters.xruns.fetch_add(1, Relaxed);
                    next = now;
                }
            }
        })
        .expect("the silent clock's thread");
}

/// A device's name, as a person knows it.
pub fn name_of(d: &cpal::Device) -> Option<String> {
    d.description().ok().map(|x| x.name().to_string())
}

/// What a device is found by (and what the host keeps of the one it wants). On macOS and Windows its name. On
/// Linux (ALSA) a card's name is shared by every way into it (hw:, plughw:, front:, surround51:, dmix:), so there it
/// is the pcm's own id, which is what told them apart before.
pub fn id_of(d: &cpal::Device) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        d.id().ok().map(|i| i.id().to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        name_of(d)
    }
}

/// What a device is called in a list: its name, and on Linux its id beside it (the name alone is the card's).
fn label_of(d: &cpal::Device) -> Option<String> {
    let id = id_of(d)?;
    match name_of(d) {
        Some(n) if n != id => Some(format!("{n} ({id})")),
        _ => Some(id),
    }
}

/// What a stream's error is to the engine. The library reports more than a device that has gone: a buffer missed
/// (which the engine counts itself, from the device's clock), a stream the system moved to another route by
/// itself, a priority it was refused. None of those is the device failing: taken for one, a single late buffer
/// would move a show off the interface it was on. A stream that must be made again (its device's rate was changed
/// under it) is made again on the same device.
fn on_error(e: cpal::Error, errors: &Sender<In>) {
    use cpal::ErrorKind::*;
    match e.kind() {
        Xrun | DeviceChanged | RealtimeDenied => {}
        StreamInvalidated => {
            let _ = errors.send(In::StreamInvalid);
        }
        _ => {
            let _ = errors.send(In::DeviceError(e.to_string()));
        }
    }
}

/// The real device.
pub struct CpalOut {
    host: cpal::Host,
    stream: Option<cpal::Stream>,
    /// the mixer while no device has it
    spare: Option<Box<Mixer>>,
    /// where the running stream's mixer is between its buffers
    park: Option<Arc<Park>>,
    current: String,
    /// the device the stream is on, by its id (`current` may be "default")
    on: Option<String>,
    /// a device that stopped asking for sound and has not yet left the system's list: not the default meanwhile
    dead: Option<String>,
    /// the rate and outputs of the device it is on
    now: (f64, usize),
    meters: Arc<Meters>,
    errors: Sender<In>,
    /// frames per buffer asked of the device (0: its own)
    pub buffer: u32,
}

impl CpalOut {
    pub fn new(mixer: Mixer, meters: Arc<Meters>, errors: Sender<In>, buffer: u32) -> Self {
        CpalOut {
            host: cpal::default_host(),
            stream: None,
            spare: Some(Box::new(mixer)),
            park: None,
            current: "default".into(),
            on: None,
            dead: None,
            now: (48000.0, 2),
            meters,
            errors,
            buffer,
        }
    }

    fn find(&self, id: Option<&str>) -> Result<cpal::Device, String> {
        match id {
            None => self.host.default_output_device().ok_or_else(|| "this computer has no audio output".to_string()),
            Some(name) => self
                .host
                .output_devices()
                .map_err(|e| e.to_string())?
                .find(|d| id_of(d).is_some_and(|n| n == name))
                .ok_or_else(|| format!("there is no output named {name}")),
        }
    }

    /// The devices to try, in turn, for `id`. For the default, while the system still names a device that has
    /// stalled its default (Windows does for some seconds after its cable is pulled, after it has left the list):
    /// every other output first, those of the same interface last (its other pairs die with it), the default last of
    /// all. Once the system names another default, the stalled device is forgotten.
    fn candidates(&mut self, id: Option<&str>) -> Result<Vec<cpal::Device>, String> {
        let default = self.find(id)?;
        if id.is_some() {
            return Ok(vec![default]);
        }
        let Some(dead) = self.dead.clone() else { return Ok(vec![default]) };
        if id_of(&default).as_deref() != Some(dead.as_str()) {
            self.dead = None;
            return Ok(vec![default]);
        }
        let family = |n: &str| n.rfind(" (").map(|i| n[i..].to_string());
        let kin = family(&dead);
        let mut others: Vec<(bool, cpal::Device)> = self
            .host
            .output_devices()
            .map(|ds| ds.collect::<Vec<_>>())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|d| {
                let n = id_of(&d)?;
                (n != dead).then(|| (kin.is_some() && family(&n) == kin, d))
            })
            .collect();
        others.sort_by_key(|(same, _)| *same);
        let mut list: Vec<cpal::Device> = others.into_iter().map(|(_, d)| d).collect();
        list.push(default);
        Ok(list)
    }

    /// The mixer back from the running stream: taken from where it is parked between buffers. A stream in the middle
    /// of a buffer has it for that long; a stream that has died has left it parked, and it is had at once.
    fn take_back(&mut self, _tx: &mut Producer<Msg>) -> Option<Box<Mixer>> {
        if let Some(m) = self.spare.take() {
            return Some(m);
        }
        let park = self.park.as_ref()?;
        let until = Instant::now() + Duration::from_millis(1500);
        loop {
            if let Some(m) = park.take() {
                return Some(m);
            }
            if Instant::now() >= until {
                return None;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// A stream on `device` with the mixer handed to it; on failure the mixer is given back.
    fn start(&mut self, device: &cpal::Device, mut mixer: Box<Mixer>) -> Result<(), (String, Box<Mixer>)> {
        let cfg = match device.default_output_config() {
            Ok(c) => c,
            Err(e) => return Err((e.to_string(), mixer)),
        };
        let channels = (cfg.channels() as usize).min(MAX_OUT);
        let sr = cfg.sample_rate() as f64;
        let mut config: cpal::StreamConfig = cfg.config();
        config.channels = channels as u16;
        if self.buffer > 0 {
            if let cpal::SupportedBufferSize::Range { min, max } = cfg.buffer_size() {
                if (*min..=*max).contains(&self.buffer) {
                    config.buffer_size = cpal::BufferSize::Fixed(self.buffer);
                }
            }
        }
        mixer.set_device(sr, channels);
        let park = Park::empty();
        let slot = Slot { park: park.clone(), clock: Clock::new(extra_ns(device, sr), self.meters.clone()) };
        let errors = self.errors.clone();
        let built = match cfg.sample_format() {
            SampleFormat::F32 => build_f32(device, &config, slot, errors),
            SampleFormat::I16 => build_conv::<i16>(device, &config, slot, errors),
            SampleFormat::U16 => build_conv::<u16>(device, &config, slot, errors),
            SampleFormat::I32 => build_conv::<i32>(device, &config, slot, errors),
            f => Err(format!("the device's samples are {f:?}, which this cannot write")),
        };
        let stream = match built {
            Ok(s) => s,
            Err(e) => return Err((e, mixer)),
        };
        if let Err(e) = stream.play() {
            return Err((e.to_string(), mixer));
        }
        if let Some(m) = park.put(mixer) {
            return Err(("the device already had a mixer".into(), m));
        }
        self.stream = Some(stream);
        self.park = Some(park);
        self.now = (sr, channels);
        Ok(())
    }
}

/// What a stream's callback has: where its mixer is parked, and the device's clock.
struct Slot {
    park: Arc<Park>,
    clock: Clock,
}

/// The device's clock as the callback reads it: when a buffer is heard, and whether one was missed.
struct Clock {
    /// the device's own latency and its stream's, after the buffer's host time (ns; macOS, mac.rs)
    extra_ns: u64,
    /// the last callback's device timestamp, and how long its buffer was (ns)
    last: Option<(cpal::StreamInstant, u64)>,
    meters: Arc<Meters>,
}

impl Clock {
    fn new(extra_ns: u64, meters: Arc<Meters>) -> Self {
        Clock { extra_ns, last: None, meters }
    }
    /// When this buffer's first frame will be heard and the device's part of that (ns), counting a gap in the
    /// device's clock since the last buffer as buffers missed.
    #[inline]
    fn tick(&mut self, info: &cpal::OutputCallbackInfo, frames: usize, sr: f64) -> (u64, u64) {
        let ts = info.timestamp();
        let lat = ts.playback.saturating_duration_since(ts.callback).as_nanos() as u64 + self.extra_ns;
        let len = (frames as f64 / sr * 1e9) as u64;
        self.meters.buffer_frames.store(frames as u64, Relaxed);
        if let Some((prev, prev_len)) = self.last {
            if let Some(gap) = ts.callback.checked_duration_since(prev) {
                let gap = gap.as_nanos() as u64;
                if prev_len > 0 && gap > prev_len + prev_len / 2 {
                    self.meters.xruns.fetch_add(((gap + prev_len / 2) / prev_len).saturating_sub(1).max(1), Relaxed);
                }
            }
        }
        self.last = Some((ts.callback, len));
        let now = now_ns();
        self.meters.called_ns.store(now.max(1), Relaxed);
        // (macOS: the buffer's own host time, which cpal has, put on this program's clock)
        #[cfg(target_os = "macos")]
        if let Some(h) = crate::mac::instant_ns(&ts.callback) {
            let ahead = h as i64 - crate::mac::host_now_ns() as i64 + self.extra_ns as i64;
            let lat = ahead.max(0) as u64;
            return (now + lat, lat);
        }
        (now + lat, lat)
    }
    /// How long the buffer took to render, as a share of its own time.
    #[inline]
    fn busy(&self, started_ns: u64, frames: usize, sr: f64) {
        let len = frames as f64 / sr * 1e9;
        if len > 0.0 {
            self.meters.load.put(((now_ns().saturating_sub(started_ns)) as f64 / len) as f32);
        }
    }
}

/// What the device adds to cpal's idea of the delay (ns): on macOS its safety offset and latencies (mac.rs).
fn extra_ns(device: &cpal::Device, sr: f64) -> u64 {
    #[cfg(target_os = "macos")]
    {
        let name = name_of(device);
        if let Some(x) = crate::mac::extra(name.as_deref()) {
            eprintln!("[native] the device's latency: {} frames and its stream's {} (its safety offset {})", x.device, x.stream, x.safety);
            return (crate::mac::heard_frames(&x) as f64 / sr * 1e9) as u64;
        }
    }
    let _ = (device, sr);
    0
}

/// A stream of f32 samples (the usual case): the mixer writes into the device's buffer directly.
fn build_f32(device: &cpal::Device, config: &cpal::StreamConfig, mut slot: Slot, errors: Sender<In>) -> Result<cpal::Stream, String> {
    let (ch, sr) = (config.channels as usize, config.sample_rate as f64);
    let cb = move |data: &mut [f32], info: &cpal::OutputCallbackInfo| {
        let t0 = now_ns();
        let frames = data.len() / ch.max(1);
        let (present, lat) = slot.clock.tick(info, frames, sr);
        // (the mixer for this buffer, and parked again after it; none: it has not arrived, or has been taken away)
        match slot.park.take() {
            Some(mut m) => {
                m.render(data, present, lat);
                // (parked again; were another already there, which cannot be, this one would be let go off this thread's time)
                std::mem::forget(slot.park.put(m));
            }
            None => data.fill(0.0),
        }
        slot.clock.busy(t0, frames, sr);
    };
    device.build_output_stream(config.clone(), cb, move |e| on_error(e, &errors), None).map_err(|e| e.to_string())
}

/// A stream of other samples: the mixer renders f32 into a buffer of its own (made here, large enough for any
/// buffer a device asks for, else rendered in parts), converted as it is copied out.
fn build_conv<T>(device: &cpal::Device, config: &cpal::StreamConfig, mut slot: Slot, errors: Sender<In>) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let ch = config.channels as usize;
    let mut scratch = vec![0f32; 8192 * ch];
    let sr = config.sample_rate as f64;
    let cb = move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
        let t0 = now_ns();
        let (present, lat) = slot.clock.tick(info, data.len() / ch.max(1), sr);
        let Some(mut m) = slot.park.take() else {
            data.fill(T::EQUILIBRIUM);
            return;
        };
        let mut at = 0;
        while at < data.len() {
            let n = (data.len() - at).min(scratch.len());
            let ns = present + ((at / ch) as f64 / sr * 1e9) as u64;
            m.render(&mut scratch[..n], ns, lat);
            for (d, s) in data[at..at + n].iter_mut().zip(&scratch[..n]) {
                *d = T::from_sample(*s);
            }
            at += n;
        }
        slot.clock.busy(t0, data.len() / ch.max(1), sr);
        std::mem::forget(slot.park.put(m));
    };
    device.build_output_stream(config.clone(), cb, move |e| on_error(e, &errors), None).map_err(|e| e.to_string())
}

impl Output for CpalOut {
    fn lister(&self) -> Box<dyn FnOnce() -> Value + Send> {
        let current = self.current.clone();
        Box::new(move || {
            let host = cpal::default_host();
            let mut list = vec![json!({ "id": "default", "label": "System default" })];
            if let Ok(devs) = host.output_devices() {
                for d in devs {
                    if let (Some(id), Some(label)) = (id_of(&d), label_of(&d)) {
                        list.push(json!({ "id": id, "label": label }));
                    }
                }
            }
            let inputs: Vec<String> = host.input_devices().map(|ds| ds.filter_map(|d| id_of(&d)).collect()).unwrap_or_default();
            json!({ "list": list, "inputs": inputs, "current": current })
        })
    }

    fn stalled(&mut self) {
        self.dead = self.on.clone();
    }

    fn open(&mut self, id: Option<&str>, tx: &mut Producer<Msg>) -> Opened {
        if id.is_some() && id == self.dead.as_deref() {
            self.dead = None; // (asked for by name: the operator's choice, or the show going back)
        }
        let (sr0, ch0) = self.now;
        let devices = match self.candidates(id) {
            Ok(d) => d,
            Err(e) => return Opened { sr: sr0, channels: ch0, id: self.current.clone(), fresh: None, error: Some(e) },
        };
        let mut fresh = None;
        let mixer = match self.take_back(tx) {
            Some(m) => m,
            None => {
                let (m, ends) = engine(sr0, ch0, self.meters.clone());
                fresh = Some((ends.tx, ends.rx));
                Box::new(m)
            }
        };
        drop(self.stream.take());
        self.park = None;
        let was = self.current.clone();
        let mut tried = Err((String::new(), mixer));
        for device in &devices {
            let Err((_, m)) = tried else { break };
            tried = self.start(device, m).map(|()| device);
        }
        match tried {
            Ok(device) => {
                self.current = id.unwrap_or("default").to_string();
                self.on = id_of(device);
                Opened { sr: self.now.0, channels: self.now.1, id: self.current.clone(), fresh, error: None }
            }
            Err((e, mixer)) => {
                // back to the device it was on, if it is still there
                let old = if was == "default" { self.find(None) } else { self.find(Some(&was)) };
                match old {
                    Ok(d) => {
                        if let Err((_, m)) = self.start(&d, mixer) {
                            self.spare = Some(m);
                        }
                    }
                    Err(_) => self.spare = Some(mixer),
                }
                Opened { sr: self.now.0, channels: self.now.1, id: self.current.clone(), fresh, error: Some(e) }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mixer() -> Box<Mixer> {
        let meters = Arc::new(Meters::default());
        Box::new(engine(48000.0, 2, meters).0)
    }

    #[test]
    fn a_parked_mixer_is_had_by_one_taker_at_a_time_and_is_still_there_when_its_device_has_died() {
        let park = Park::empty();
        assert!(park.take().is_none(), "nothing has arrived yet: the callback writes silence");
        assert!(park.put(mixer()).is_none());
        // a buffer: taken, rendered, parked again
        let mut m = park.take().expect("the callback's mixer");
        assert!(park.take().is_none(), "while a buffer is being rendered nobody else has it");
        let mut out = [0f32; 256];
        m.render(&mut out, 0, 0);
        let frame = m.frame;
        assert_eq!(frame, 128);
        assert!(park.put(m).is_none());
        // the device dies here: no more callbacks. The control thread still finds the mixer, as it was.
        let back = park.take().expect("left parked by the last buffer");
        assert_eq!(back.frame, frame, "the same mixer, where it had got to");
        // …and the old device's callback, were it to run once more, goes without
        assert!(park.take().is_none());
        // a second mixer is never parked over one that is there
        assert!(park.put(back).is_none());
        assert!(park.put(mixer()).is_some(), "given back, not swapped in");
        drop(park); // (the mixer left in it is let go with it)
    }
}
