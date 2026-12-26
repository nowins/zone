//! Shared-mode WASAPI. All COM interfaces live and die on the engine thread.
//! The only cross-thread handles are owned kernel events.
use crate::{Failure, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use windows::{
    core::{factory, IInspectable, Interface},
    Foundation::TypedEventHandler,
    Media::Devices::{DefaultAudioRenderDeviceChangedEventArgs, IMediaDeviceStatics, MediaDevice},
    Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Media::Audio::*,
        System::{
            Com::*,
            Threading::*,
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    },
};

pub(crate) struct Wake(OwnedHandle);

// A thread-scoped MMCSS registration. The handle must be reverted (not
// CloseHandle'd) on the registering thread, before that thread goes idle.
pub(crate) struct AudioTask(HANDLE);

impl AudioTask {
    pub fn register() -> Option<Self> {
        let mut index = 0;
        // SAFETY: the task name is static and the index is writable for this
        // call. Unsupported or disabled MMCSS leaves normal playback available.
        unsafe { AvSetMmThreadCharacteristicsW(windows::core::w!("Audio"), &mut index) }
            .ok()
            .map(Self)
    }
}

impl Drop for AudioTask {
    fn drop(&mut self) {
        // SAFETY: HANDLE is !Send; the engine owns this registration exclusively.
        let _ = unsafe { AvRevertMmThreadCharacteristics(self.0) };
    }
}

impl Wake {
    pub fn new() -> Result<Self> {
        // SAFETY: anonymous auto-reset event, no inherited handles. Transfer ownership once.
        let h = unsafe { CreateEventW(None, false, false, None) }.map_err(|_| Failure::Device)?;
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(h.0) }))
    }

    fn raw(&self) -> HANDLE {
        HANDLE(self.0.as_raw_handle())
    }

    pub fn signal(&self) {
        // SAFETY: self owns the handle across the call.
        let _ = unsafe { SetEvent(self.raw()) };
    }

    pub fn wait(&self, device: &Output) -> Result<()> {
        // SAFETY: both handles are borrowed for the entire wait.
        let result =
            unsafe { WaitForMultipleObjects(&[self.raw(), device.event.raw()], false, 2000) };
        match result {
            WAIT_TIMEOUT => Err(Failure::Device),
            r if r.0 == WAIT_OBJECT_0.0 || r.0 == WAIT_OBJECT_0.0 + 1 => Ok(()),
            _ => Err(Failure::Device),
        }
    }
}

pub(crate) struct Apartment {
    changed: Arc<AtomicBool>,
    notification: Option<(IMediaDeviceStatics, i64)>,
}

impl Apartment {
    pub fn new(wake: Arc<Wake>) -> Result<Self> {
        // SAFETY: this dedicated thread uses both WinRT device events and
        // WASAPI. Apartment outlives all registration and output handles.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| Failure::Device)?;
        let changed = Arc::new(AtomicBool::new(false));
        let flag = changed.clone();
        let callback =
            TypedEventHandler::<IInspectable, DefaultAudioRenderDeviceChangedEventArgs>::new(
                move |_, _| {
                    flag.store(true, Ordering::Release);
                    wake.signal();
                    Ok(())
                },
            );
        // The generated MediaDevice static methods cache the interface
        // across destruction of the last apartment. Acquire our own factory
        // and retain it only for the lifetime of this subscription.
        let notification = factory::<MediaDevice, IMediaDeviceStatics>()
            .and_then(|api| {
                let mut cookie = 0;
                // SAFETY: both typed interfaces are live in this apartment.
                // A successful registration keeps a reference to the handler.
                unsafe {
                    (api.vtable().DefaultAudioRenderDeviceChanged)(
                        api.as_raw(),
                        callback.as_raw(),
                        &mut cookie,
                    )
                }
                .ok()?;
                Ok((api, cookie))
            })
            .ok();
        Ok(Self {
            changed,
            notification,
        })
    }

    #[cfg(test)]
    pub fn subscribed(&self) -> bool {
        self.notification.is_some()
    }

    pub fn device_changed(&self) -> bool {
        self.changed.swap(false, Ordering::AcqRel)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        if let Some((api, cookie)) = self.notification.take() {
            // SAFETY: remove exactly our token on the same live interface.
            let _ = unsafe {
                (api.vtable().RemoveDefaultAudioRenderDeviceChanged)(api.as_raw(), cookie)
            };
        }
        // SAFETY: balances the successful RoInitialize on this same thread.
        unsafe { RoUninitialize() };
    }
}

pub(crate) struct Output {
    writer: IAudioRenderClient,
    client: IAudioClient,
    event: Wake,
    capacity: usize,
    mix_rate: u32,
}

impl Output {
    pub fn new(rate: u32) -> Result<Self> {
        let event = Wake::new()?;
        // SAFETY: created in the engine's MTA. WASAPI copies the format, and the
        // event lives until the audio client and render service are both dropped.
        unsafe {
            let devices: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let endpoint = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
            let client: IAudioClient = endpoint.Activate(CLSCTX_ALL, None)?;
            let mix = client.GetMixFormat()?;
            let mix_rate = (*mix).nSamplesPerSec;
            CoTaskMemFree(Some(mix.cast()));
            let fmt = WAVEFORMATEX {
                wFormatTag: 3,
                nChannels: 2,
                nSamplesPerSec: rate,
                nAvgBytesPerSec: rate * 8,
                nBlockAlign: 8,
                wBitsPerSample: 32,
                cbSize: 0,
            };
            let flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 800_000, 0, &fmt, None)?;
            client.SetEventHandle(event.raw())?;
            let writer = client.GetService()?;
            let capacity = client.GetBufferSize()? as usize;
            if capacity == 0 || capacity > rate as usize || !(8_000..=384_000).contains(&mix_rate) {
                return Err(Failure::Device);
            }
            Ok(Self {
                client,
                writer,
                event,
                capacity,
                mix_rate,
            })
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }
    pub fn mix_rate(&self) -> u32 {
        self.mix_rate
    }

    pub fn pending(&self) -> Result<usize> {
        // SAFETY: the initialized client stays on this thread.
        Ok(unsafe { self.client.GetCurrentPadding() }? as usize)
    }

    pub fn write(&self, frames: &[[f32; 2]]) -> Result<()> {
        if frames.is_empty() || frames.len() > self.capacity {
            return Err(Failure::Invalid);
        }
        let count = frames.len() as u32;
        // SAFETY: exactly count contiguous stereo float frames, copied before
        // ReleaseBuffer, with no fallible work or borrowed pointer escaping.
        unsafe {
            let dst = self.writer.GetBuffer(count)?;
            std::ptr::copy_nonoverlapping(
                frames.as_ptr().cast::<u8>(),
                dst,
                std::mem::size_of_val(frames),
            );
            self.writer.ReleaseBuffer(count, 0)?;
        }
        Ok(())
    }

    pub fn reset(&self) -> Result<()> {
        // SAFETY: only the engine thread calls this, with no outstanding render buffers.
        unsafe {
            self.client.Stop()?;
            self.client.Reset()?;
        }
        Ok(())
    }

    pub fn start(&self) -> Result<()> {
        // SAFETY: the client is initialized and primed on this thread.
        unsafe { self.client.Start() }?;
        Ok(())
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        // SAFETY: stop before releasing the client, including on seek and replacement.
        let _ = unsafe { self.client.Stop() };
    }
}

impl From<windows::core::Error> for Failure {
    fn from(_: windows::core::Error) -> Self {
        Self::Device
    }
}
