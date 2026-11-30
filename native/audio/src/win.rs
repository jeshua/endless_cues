//! Windows: the devices watched, as mac.rs watches them on a Mac.
//!
//! Without this the engine learns that its device has gone only when its stream fails, which WASAPI says some
//! seconds after the cable is pulled (2.6 s on a USB interface, with silence the whole time). The system says it at
//! once to an `IMMNotificationClient`: a device added, removed or changing state, or the default output moving.

use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::{
    eConsole, eRender, EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator,
    DEVICE_STATE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows_core::{implement, Result, PCWSTR};

/// What the system said, handed to the watching thread (the system's own thread is never held up).
#[implement(IMMNotificationClient)]
struct Client(Mutex<Sender<bool>>);

impl Client {
    fn say(&self, default_moved: bool) {
        if let Ok(tx) = self.0.lock() {
            let _ = tx.send(default_moved);
        }
    }
}

#[allow(non_snake_case)]
impl IMMNotificationClient_Impl for Client_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> Result<()> {
        self.say(false);
        Ok(())
    }
    fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> {
        self.say(false);
        Ok(())
    }
    fn OnDeviceRemoved(&self, _: &PCWSTR) -> Result<()> {
        self.say(false);
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _: &PCWSTR) -> Result<()> {
        // (the default output for sound, not for calls, and not an input's)
        if flow == eRender && role == eConsole {
            self.say(true);
        }
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}

/// Says when the computer's devices change (one plugged in or taken out) or its default output does: `changed` is
/// called with whether the default output changed. A burst (a USB interface brings several endpoints at once) is
/// said once, 50 ms after its last word. For the life of the program.
pub fn watch(changed: impl Fn(bool) + Send + 'static) {
    let (tx, rx) = channel::<bool>();
    let started = std::thread::Builder::new().name("ec-devices".into()).spawn(move || {
        // SAFETY: COM is started on this thread, which lives as long as the program; the enumerator and the client are
        // kept on it, so the registration is never dropped.
        let kept = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL).and_then(|en| {
                let client: IMMNotificationClient = Client(Mutex::new(tx)).into();
                en.RegisterEndpointNotificationCallback(&client).map(|_| (en, client))
            })
        };
        let _kept = match kept {
            Ok(k) => k,
            Err(e) => {
                eprintln!("[native] the devices cannot be watched ({e})");
                return;
            }
        };
        while let Ok(first) = rx.recv() {
            let mut default_moved = first;
            while let Ok(more) = rx.recv_timeout(std::time::Duration::from_millis(50)) {
                default_moved |= more;
            }
            changed(default_moved);
        }
    });
    if let Err(e) = started {
        eprintln!("[native] the devices cannot be watched ({e})");
    }
}
