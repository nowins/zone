use super::{SystemMediaState, SystemMediaTrack};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::AppHandle;
use windows::core::{w, GUID, HSTRING};
use windows::Media::SystemMediaTransportControls;
use windows::Win32::Foundation::{HWND, PROPERTYKEY};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::Shell::{SetCurrentProcessExplicitAppUserModelID, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, HICON, RegisterWindowMessageW, SM_CXSMICON};

mod bitmap;
mod identity;
mod owner;
mod smtc;
mod taskbar;

const TASKBAR_SUBCLASS_ID: usize = 0x5A4F4E45;
const TASKBAR_PREVIOUS_ID: u32 = 0x5A01;
const TASKBAR_PLAY_PAUSE_ID: u32 = 0x5A02;
const TASKBAR_NEXT_ID: u32 = 0x5A03;
const TASKBAR_FAVORITE_ID: u32 = 0x5A04;
const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
    pid: 5,
};

static INTEGRATION: OnceLock<Mutex<Option<TaskbarIntegration>>> = OnceLock::new();

struct TaskbarIntegration {
    taskbar: Option<(isize, Arc<TaskbarData>)>,
    system_media: SystemMediaTransportControls,
    media_owner: Option<isize>,
    identifier: String,
    track: Option<SystemMediaTrack>,
}

struct TaskbarData {
    attached: AtomicBool,
    app: AppHandle,
    taskbar_created_message: u32,
    added: AtomicBool,
    has_track: AtomicBool,
    is_playing: AtomicBool,
    can_previous: AtomicBool,
    can_next: AtomicBool,
    is_favorite: AtomicBool,
    preview: Mutex<PreviewState>,
    previous_icon: Icon,
    play_icon: Icon,
    pause_icon: Icon,
    next_icon: Icon,
    favorite_icon: Icon,
    favorite_filled_icon: Icon,
}

struct Icon(isize);

impl Drop for Icon {
    fn drop(&mut self) {
        // SAFETY: each non-shared CreateIconIndirect result is owned once.
        let _ = unsafe { DestroyIcon(HICON(self.0 as *mut c_void)) };
    }
}

#[derive(Default)]
struct PreviewState {
    track_id: Option<String>,
    cover_path: Option<String>,
    title: String,
    artist: String,
    artwork: Option<Artwork>,
}

struct Artwork {
    width: u32,
    height: u32,
    bgra: Vec<u8>,
}

#[derive(Clone, Copy)]
enum MediaIcon {
    Previous,
    Play,
    Pause,
    Next,
    Favorite,
    FavoriteFilled,
}

impl TaskbarIntegration {
    fn new(app: AppHandle, hwnd: HWND) -> Result<Self, String> {
        let taskbar = TaskbarData::install(app.clone(), hwnd)?;
        let independent = owner::create().and_then(|window| {
            smtc::initialize_system_media(&app, window)
                .map(|controls| (controls, Some(window.0 as isize)))
                .inspect_err(|_| owner::destroy(window))
        });
        let (system_media, media_owner) = match independent {
            Ok(result) => result,
            // Keep the original integration and the view on older systems.
            Err(_) => (smtc::initialize_system_media(&app, hwnd)?, None),
        };
        Ok(Self {
            taskbar: Some((hwnd.0 as isize, taskbar)),
            system_media,
            media_owner,
            identifier: app.config().identifier.clone(),
            track: None,
        })
    }

    fn update(&mut self, state: SystemMediaState) -> Result<(), String> {
        if let Some((hwnd, taskbar)) = &self.taskbar {
            let changed = taskbar.apply_state(&state);
            taskbar::schedule_taskbar_refresh(*hwnd, taskbar.clone(), changed);
        }
        smtc::update_system_media_state(
            &self.system_media,
            &state,
            self.track != state.track,
            &self.identifier,
        ).map_err(|error| error.to_string())?;
        self.track = state.track;
        Ok(())
    }

    fn update_timeline(&self, duration_seconds: f64, position_seconds: f64) -> Result<(), String> {
        smtc::update_system_media_timeline(&self.system_media, duration_seconds, position_seconds)
            .map_err(|error| error.to_string())
    }
}

impl TaskbarData {
    fn install(app: AppHandle, hwnd: HWND) -> Result<Arc<Self>, String> {
        let taskbar_created_message = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
        if taskbar_created_message == 0 {
            return Err("RegisterWindowMessageW failed".into());
        }

        let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96);
        let icon_size = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, dpi) }.clamp(16, 64) as u32;
        let icon = |kind| bitmap::create_media_icon(kind, icon_size).map(|h| Icon(h.0 as isize));
        let data = Arc::new(Self {
            attached: AtomicBool::new(true),
            app,
            taskbar_created_message,
            added: AtomicBool::new(false),
            has_track: AtomicBool::new(false),
            is_playing: AtomicBool::new(false),
            can_previous: AtomicBool::new(false),
            can_next: AtomicBool::new(false),
            is_favorite: AtomicBool::new(false),
            preview: Mutex::new(PreviewState::default()),
            previous_icon: icon(MediaIcon::Previous)?,
            play_icon: icon(MediaIcon::Play)?,
            pause_icon: icon(MediaIcon::Pause)?,
            next_icon: icon(MediaIcon::Next)?,
            favorite_icon: icon(MediaIcon::Favorite)?,
            favorite_filled_icon: icon(MediaIcon::FavoriteFilled)?,
        });

        taskbar::configure_custom_thumbnail(hwnd);

        let callback_data = Arc::into_raw(data.clone()) as usize;
        let installed = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(taskbar::taskbar_subclass_proc),
                TASKBAR_SUBCLASS_ID,
                callback_data,
            )
        };
        if !installed.as_bool() {
            unsafe {
                drop(Arc::from_raw(callback_data as *const TaskbarData));
            }
            return Err("SetWindowSubclass failed".into());
        }

        unsafe {
            taskbar::refresh_taskbar(hwnd, &data, true);
        }
        Ok(data)
    }

    fn apply_state(&self, state: &SystemMediaState) -> bool {
        self.has_track
            .store(state.track.is_some(), Ordering::Relaxed);
        self.is_playing.store(state.is_playing, Ordering::Relaxed);
        self.can_previous
            .store(state.can_previous, Ordering::Relaxed);
        self.can_next.store(state.can_next, Ordering::Relaxed);
        self.is_favorite.store(state.is_favorite, Ordering::Relaxed);

        let next_track_id = state.track.as_ref().map(|track| track.id.as_str());
        let next_cover_path = state
            .track
            .as_ref()
            .and_then(|track| track.cover_path.as_deref());
        let needs_preview_update = self
            .preview
            .lock()
            .map(|preview| {
                preview.track_id.as_deref() != next_track_id
                    || preview.cover_path.as_deref() != next_cover_path
            })
            .unwrap_or(false);

        if !needs_preview_update {
            return false;
        }

        let artwork = next_cover_path.and_then(bitmap::load_artwork);
        if let Ok(mut preview) = self.preview.lock() {
            preview.track_id = next_track_id.map(str::to_owned);
            preview.cover_path = next_cover_path.map(str::to_owned);
            preview.title = state
                .track
                .as_ref()
                .map(|track| track.title.clone())
                .unwrap_or_default();
            preview.artist = state
                .track
                .as_ref()
                .map(|track| track.artist.clone())
                .unwrap_or_default();
            preview.artwork = artwork;
        }
        true
    }
}

pub fn set_process_app_id(identifier: &str, product_name: &str) -> Result<(), String> {
    unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(identifier)) }
        .map_err(|error| error.to_string())?;
    identity::register_app_identity(identifier, product_name)
}

pub fn initialize(app: AppHandle, hwnd: isize) -> Result<(), String> {
    let integration = TaskbarIntegration::new(app, HWND(hwnd as *mut c_void))?;
    let slot = INTEGRATION.get_or_init(|| Mutex::new(None));
    *slot.lock().map_err(|_| "media integration lock poisoned")? = Some(integration);
    Ok(())
}

pub fn update(state: SystemMediaState) -> Result<(), String> {
    let Some(slot) = INTEGRATION.get() else {
        return Ok(());
    };
    let mut integration = slot.lock().map_err(|_| "media integration lock poisoned")?;
    if let Some(integration) = integration.as_mut() {
        integration.update(state)?;
    }
    Ok(())
}

pub fn update_timeline(duration_seconds: f64, position_seconds: f64) -> Result<(), String> {
    let Some(slot) = INTEGRATION.get() else {
        return Ok(());
    };
    let integration = slot.lock().map_err(|_| "media integration lock poisoned")?;
    if let Some(integration) = integration.as_ref() {
        integration.update_timeline(duration_seconds, position_seconds)?;
    }
    Ok(())
}

// This check and the update share the integration lock. Metadata loaded
// during a window rebuild must never overwrite the new taskbar or a podcast.
pub fn update_background(
    state: Option<SystemMediaState>,
    duration: f64,
    position: f64,
) -> Result<(), String> {
    let Some(slot) = INTEGRATION.get() else { return Ok(()); };
    let mut guard = slot.lock().map_err(|_| "media integration lock poisoned")?;
    if let Some(integration) = guard.as_mut().filter(|i| i.taskbar.is_none()) {
        if let Some(value) = state {
            integration.update(value)?;
        }
        integration.update_timeline(duration, position)?;
    }
    Ok(())
}

fn emit_command(app: &AppHandle, action: &'static str) {
    crate::dispatch_transport(app, action, None, false);
}

pub fn can_detach() -> bool {
    INTEGRATION.get().and_then(|slot| slot.lock().ok())
        .is_some_and(|value| value.as_ref().is_some_and(|i| i.media_owner.is_some()))
}

pub fn detach_window() {
    if let Some(mut guard) = INTEGRATION.get().and_then(|slot| slot.lock().ok()) {
        if let Some((_, taskbar)) = guard.as_mut().and_then(|i| i.taskbar.take()) {
            taskbar.attached.store(false, Ordering::Release);
        }
    }
}

pub fn attach_window(app: AppHandle, hwnd: isize) -> Result<(), String> {
    let taskbar = TaskbarData::install(app, HWND(hwnd as *mut c_void))?;
    if let Some(mut guard) = INTEGRATION.get().and_then(|slot| slot.lock().ok()) {
        if let Some(i) = guard.as_mut() {
            i.taskbar = Some((hwnd, taskbar));
        }
    }
    Ok(())
}

pub fn shutdown() {
    if let Some(i) = INTEGRATION.get().and_then(|slot| slot.lock().ok()?.take()) {
        let _ = i.system_media.SetIsEnabled(false);
        let owner = i.media_owner;
        drop(i);
        if let Some(hwnd) = owner {
            owner::destroy(HWND(hwnd as *mut c_void));
        }
    }
}
