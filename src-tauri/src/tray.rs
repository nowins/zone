//! The tray is an application lifetime, never a second audio engine.
mod idle_memory;
mod lifecycle;
mod media;

use crate::{
  playback::{Attachment, Host, Update},
  system_media,
  window_mode::{self, NormalWindow},
};
use lifecycle::{Activation, Lifecycle, Phase};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{
  ipc::Channel, AppHandle, Emitter, Listener, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder,
  WindowEvent,
};

#[derive(Default)]
struct Desktop {
  view: Lifecycle,
  registered: bool,
  scene: String,
  bounds: Option<NormalWindow>,
  maximize_on_show: bool,
}

#[derive(Default)]
pub(crate) struct Tray(Mutex<Desktop>);

impl Tray {
  fn edit<T>(&self, action: impl FnOnce(&mut Desktop) -> T) -> T {
    action(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
  }

  pub(crate) fn registered(&self) {
    self.edit(|s| s.registered = true);
  }

  pub(crate) fn attached(&self) -> bool {
    self.edit(|s| s.view.phase == Phase::Attached)
  }
}

pub(crate) fn activate(app: &AppHandle, reveal: bool) {
  let action = app.state::<Tray>().edit(|s| s.view.activate(reveal));
  perform(app, action);
}

fn perform(app: &AppHandle, action: Activation) {
  match action {
    Activation::None => {}
    Activation::Show => {
      if let Some(window) = app.get_webview_window("main") {
        let maximize = app
          .state::<Tray>()
          .edit(|s| std::mem::take(&mut s.maximize_on_show));
        let _ = window.show();
        let _ = window.unminimize();
        if maximize {
          let _ = window.maximize();
        }
        let _ = window.set_focus();
      }
    }
    Activation::Build => {
      let app = app.clone();
      // WebView2 creation must not block a synchronous message-loop callback.
      tauri::async_runtime::spawn_blocking(move || {
        let result = rebuild(&app);
        if let Err(error) = &result {
          eprintln!("Unable to reopen Zone: {error}");
        }
        let created = result.is_ok() && app.get_webview_window("main").is_some();
        let next = app.state::<Tray>().edit(|s| s.view.built(created));
        perform(&app, next);
      });
    }
  }
}

fn rebuild(app: &AppHandle) -> Result<(), String> {
  let config = app
    .config()
    .app
    .windows
    .iter()
    .find(|w| w.label == "main")
    .ok_or("主窗口配置不可用")?;
  let window = WebviewWindowBuilder::from_config(app, config)
    .map_err(|e| e.to_string())?
    .visible(false)
    .focused(false)
    .initialization_script("Object.defineProperty(window, '__ZONE_RESUME__', { value: true });")
    .build()
    .map_err(|e| e.to_string())?;
  if let Some(mut normal) = app.state::<Tray>().edit(|s| s.bounds) {
    let maximize = std::mem::take(&mut normal.maximized);
    if window_mode::restore(&window, normal).is_err() {
      let _ = window.center();
    }
    app.state::<Tray>().edit(|s| s.maximize_on_show = maximize);
  }
  let (tx, rx) = std::sync::mpsc::sync_channel(1);
  let handle = app.clone();
  if app
    .run_on_main_thread(move || {
      if let Ok(hwnd) = window.hwnd() {
        if let Err(error) = system_media::attach_window(handle, hwnd.0 as isize) {
          eprintln!("Unable to restore taskbar controls: {error}");
        }
      }
      let _ = tx.send(());
    })
    .is_ok()
  {
    let _ = rx.recv_timeout(std::time::Duration::from_secs(3));
  }
  Ok(())
}

#[tauri::command]
pub(crate) async fn music_transport_detach(
  window: WebviewWindow,
  host: State<'_, Host>,
  tray: State<'_, Tray>,
  key: String,
  lease: String,
  revision: u64,
  scene: String,
) -> Result<bool, String> {
  if window.label() != "main"
    || scene.len() > 128 * 1024
    || !system_media::can_detach()
    || window
      .state::<crate::podcast::PodcastState>()
      .has_pending_transfer()
    || std::env::var_os("ZONE_KEEP_WEBVIEW").is_some()
  {
    return Ok(false);
  }
  let bounds = window_mode::background_bounds(&window)?;
  let app = window.app_handle().clone();
  if !tray.edit(|s| {
    if !s.registered || !s.view.begin_release() {
      return false;
    }
    s.scene = scene;
    s.bounds = Some(bounds);
    true
  }) {
    return Ok(false);
  }
  let result = host
    .detach(&key, &lease, revision, || {
      if !tray.edit(|s| s.view.commit_allowed())
        || !matches!(window.is_visible(), Ok(false))
        || !matches!(window.is_minimized(), Ok(false))
      {
        return Err("窗口已重新打开".into());
      }
      window.destroy().map_err(|e| e.to_string())
    })
    .await;
  match result {
    Ok(events) => {
      tauri::async_runtime::spawn(media::follow(app, events));
      Ok(true)
    }
    Err(error) => {
      let action = tray.edit(|s| {
        s.scene.clear();
        s.view.attached()
      });
      perform(&app, action);
      Err(error)
    }
  }
}

#[derive(Serialize)]
pub(crate) struct Restored {
  source: Attachment,
  scene: String,
}

#[tauri::command]
pub(crate) async fn music_transport_reconnect(
  window: WebviewWindow,
  host: State<'_, Host>,
  tray: State<'_, Tray>,
  events: Channel<Update>,
) -> Result<Option<Restored>, String> {
  if window.label() != "main" || tray.attached() {
    return Ok(None);
  }
  // The document can finish before the taskbar subclass is installed.
  tokio::time::timeout(std::time::Duration::from_secs(6), async {
    while tray.edit(|s| s.view.phase == Phase::Building) {
      tokio::time::sleep(std::time::Duration::from_millis(8)).await;
    }
  })
  .await
  .map_err(|_| "主窗口未就绪")?;
  let source = host
    .attach(events, || tray.edit(|s| s.view.phase == Phase::Connecting))
    .await
    .ok_or("播放会话未就绪")?;
  let scene = tray.edit(|s| {
    s.view.attached();
    std::mem::take(&mut s.scene)
  });
  Ok(Some(Restored { source, scene }))
}

pub(crate) fn quit(app: &AppHandle) {
  let Some(connected) = app.state::<Tray>().edit(|s| {
    let connected = s.view.phase == Phase::Attached;
    s.view.exit().then_some(connected)
  }) else {
    return;
  };
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    // Only a live document can own an HTML listen or unsaved edits. A
    // crashed document must never hold the native player open indefinitely.
    if connected && app.get_webview_window("main").is_some() {
      let (tx, rx) = tokio::sync::oneshot::channel();
      let id = app.once("zone://tray-flushed", move |event| {
        let _ = tx.send(event.payload() == "true");
      });
      if app.emit_to("main", "zone://tray-quit", ()).is_err()
        || !matches!(
          tokio::time::timeout(std::time::Duration::from_secs(3), rx).await,
          Ok(Ok(true))
        )
      {
        eprintln!("Zone could not finish saving the window before exit");
      }
      app.unlisten(id);
    }
    if !app.state::<Host>().shutdown().await {
      eprintln!("Zone could not finish saving playback before exit");
    }
    app.exit(0);
  });
}

pub(crate) fn on_event(app: &AppHandle, event: &RunEvent) {
  let tray = app.state::<Tray>();
  match event {
    RunEvent::WindowEvent {
      label,
      event: WindowEvent::Destroyed,
      ..
    } if label == "main" => {
      system_media::detach_window();
      let (action, detached) = tray.edit(|s| (s.view.released(), s.view.phase == Phase::Detached));
      perform(app, action);
      if detached {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
          // Let window teardown finish. Never hold the lifecycle lock during
          // heap maintenance or run it in an audio or window callback.
          tokio::time::sleep(std::time::Duration::from_millis(750)).await;
          if app.state::<Tray>().edit(|s| s.view.phase == Phase::Detached) {
            let _ = idle_memory::release_unused_pages();
          }
        });
      }
    }
    RunEvent::ExitRequested { code: None, api, .. } => {
      // Only automatic last-window exits can be deferred. Explicit exit
      // is issued once by quit() after draining the serial writer.
      api.prevent_exit();
      if tray.attached() {
        quit(app);
      }
    }
    RunEvent::Exit => system_media::shutdown(),
    _ => {}
  }
}
