//! The mic rig's input device (cpal): opened on the control thread, its callback doing nothing but copying each
//! buffer into the ring the audio thread reads (rig.rs `InputSide`). Every channel the device gives, at the output's
//! rate (a device that cannot run at that rate is refused with the reason: this engine does not convert an input's
//! rate). On a Mac an interface's input and output are two streams on one clock, so its ring never drifts; an input
//! that is another device has its own clock, and the ring absorbs the difference a frame at a time. The device is
//! opened with all the channels it has (one asked for fewer may refuse); the first `MAX_IN` of them are kept.
//!
//! Its callback says the buffer it was really given, and when (`InputShared`): the ring is held by the first, and the
//! second is how an input that stops sending without an error is found (control.rs `mics_watch`).
//!
//! A device found again is found by its id only (`id_of`): with none named, the system's default AS IT IS when the
//! rig opens it, kept by its own id, so a pulled interface is never replaced by the computer's own microphone.

use crate::control::In;
use crate::device::{id_of, name_of};
use crate::rig::{InputShared, InputSide, MAX_IN};
use crate::shared::now_ns;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use crossbeam_channel::Sender;
use rtrb::{Producer, RingBuffer};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;

/// An open input: its stream (dropped: closed), and what it is.
pub struct InputDev {
    _stream: cpal::Stream,
    pub id: String,
    pub label: String,
    pub channels: usize,
    pub frames: u32,
    pub shared: Arc<InputShared>,
}

/// The input named `id` (None: the default as it is now), at `sr`, with as many channels as it gives.
pub fn open(id: Option<&str>, sr: f64, buffer: u32, errors: Sender<In>) -> Result<(InputDev, Box<InputSide>), String> {
    let host = cpal::default_host();
    let device = match id {
        None => host.default_input_device().ok_or("this computer has no input")?,
        Some(want) => host
            .input_devices()
            .map_err(|e| e.to_string())?
            .find(|d| id_of(d).is_some_and(|n| n == want))
            .ok_or_else(|| format!("there is no input named {want}"))?,
    };
    let dev_id = id_of(&device).ok_or("the input has no name")?;
    let label = name_of(&device).unwrap_or_else(|| dev_id.clone());
    // its configurations at the output's rate, the widest first
    let rate = sr.round() as u32;
    let mut fits: Vec<cpal::SupportedStreamConfigRange> = device
        .supported_input_configs()
        .map_err(|e| e.to_string())?
        .filter(|c| c.min_sample_rate() <= rate && rate <= c.max_sample_rate())
        .collect();
    fits.sort_by_key(|c| (std::cmp::Reverse(c.channels()), matches!(c.sample_format(), SampleFormat::F32) as u8 ^ 1));
    let Some(range) = fits.into_iter().next() else {
        let native = device.default_input_config().map(|c| c.sample_rate()).unwrap_or(0);
        return Err(format!(
            "{label} runs at {native} Hz and the output at {rate} Hz: set them the same (Audio MIDI Setup, or the interface's own panel)"
        ));
    };
    let cfg = range.with_sample_rate(rate);
    let width = (cfg.channels() as usize).max(1);
    let channels = width.min(MAX_IN);
    let mut config: cpal::StreamConfig = cfg.config();
    let frames = if buffer > 0 {
        match cfg.buffer_size() {
            cpal::SupportedBufferSize::Range { min, max } if (*min..=*max).contains(&buffer) => {
                config.buffer_size = cpal::BufferSize::Fixed(buffer);
                buffer
            }
            _ => buffer,
        }
    } else {
        256
    };
    let (tx, rx) = RingBuffer::<f32>::new((sr as usize / 2).max(4096) * channels);
    let side = Box::new(InputSide::new(rx, channels, frames as usize, sr));
    let shared = side.shared.clone();
    // (watched for silence from now: a stream that never gives a buffer has stopped too)
    shared.last_ns.store(now_ns(), Relaxed);
    let lost = errors.clone();
    let on_err = move |e: cpal::Error| {
        use cpal::ErrorKind::*;
        match e.kind() {
            Xrun | RealtimeDenied => {}
            // (its format was changed under it: opened again, the same device)
            DeviceChanged => {
                let _ = lost.send(In::InputChanged);
            }
            _ => {
                let _ = lost.send(In::InputLost(e.to_string()));
            }
        }
    };
    let s2 = shared.clone();
    let stream = match cfg.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, &config, width, channels, tx, s2, on_err),
        SampleFormat::I16 => build::<i16>(&device, &config, width, channels, tx, s2, on_err),
        SampleFormat::I32 => build::<i32>(&device, &config, width, channels, tx, s2, on_err),
        SampleFormat::U16 => build::<u16>(&device, &config, width, channels, tx, s2, on_err),
        f => Err(format!("the input's samples are {f:?}, which this cannot read")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok((InputDev { _stream: stream, id: dev_id, label, channels, frames, shared }, side))
}

/// The input's stream: each buffer (`width` channels a frame) into the ring, the first `keep` channels of each frame.
fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    width: usize,
    keep: usize,
    mut ring: Producer<f32>,
    shared: Arc<InputShared>,
    on_err: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let cb = move |data: &[T], _: &cpal::InputCallbackInfo| {
        let frames = data.len() / width;
        shared.quantum.fetch_max(frames as u64, Relaxed);
        shared.last_ns.store(now_ns(), Relaxed);
        // (whole buffers only: a frame split across a full ring would turn every channel after it round by one)
        match ring.write_chunk_uninit(frames * keep) {
            Ok(chunk) => {
                chunk.fill_from_iter(data.chunks_exact(width).flat_map(|f| f[..keep].iter()).map(|s| s.to_sample::<f32>()));
            }
            Err(_) => {
                shared.overflow.fetch_add(frames as u64, Relaxed);
            }
        }
    };
    device.build_input_stream(config.clone(), cb, on_err, None).map_err(|e| e.to_string())
}

/// The inputs this computer has, by id (for `ec-audio measure --mic-loopback`'s list).
pub fn ids() -> Vec<String> {
    cpal::default_host().input_devices().map(|ds| ds.filter_map(|d| id_of(&d)).collect()).unwrap_or_default()
}
