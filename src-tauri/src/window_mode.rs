use std::sync::Mutex;
use serde::Serialize;
use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

const COMPACT_MIN: (f64, f64) = (220.0, 360.0);
const COMPACT_SIZE: (f64, f64) = COMPACT_MIN;
const COMPACT_MAX: (f64, f64) = (360.0, 600.0);

#[derive(Clone, Copy)]
pub(crate) struct NormalWindow {
  size: LogicalSize<f64>,
  position: PhysicalPosition<i32>,
  pub(crate) maximized: bool,
  always_on_top: bool,
}

#[derive(Default)]
pub struct CompactWindowState(Mutex<Option<NormalWindow>>);

#[derive(Serialize)]
pub struct CompactMode {
  active: bool,
  pinned: bool,
}

fn initial_window_exceeds_work_area(window: PhysicalSize<u32>, area: PhysicalSize<u32>) -> bool {
  area.width > 0 && area.height > 0 && (window.width > area.width || window.height > area.height)
}

pub(crate) fn fit_initial_window(window: &WebviewWindow) -> tauri::Result<()> {
  if !window.is_maximized()? {
    if let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) {
      // Include the native frame and exclude the taskbar in the same physical coordinate system.
      if initial_window_exceeds_work_area(window.outer_size()?, monitor.work_area().size) {
        window.maximize()?;
      }
    }
  }
  Ok(())
}

#[tauri::command]
pub fn get_main_window_visibility(window: WebviewWindow, idle: Option<bool>) -> Result<bool, String> {
  main_window(&window)?;
  let visible = window.is_visible().map_err(|error| error.to_string())?;
  let minimized = window.is_minimized().map_err(|error| error.to_string())?;
  let active = visible && !minimized;
  if active || idle.unwrap_or(false) {
    #[cfg(windows)]
    sync_webview_memory(&window, active);
  }
  Ok(active)
}

#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
  ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL as MemoryLevel,
  COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW as LOW,
  COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL as NORMAL,
};

#[cfg(windows)]
pub(crate) fn disable_external_drops(webview: &tauri::Webview) {
  use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller4;
  use windows::core::Interface;
  // Keep page-local playlist drags. Zone has no native file-drop consumer.
  let _ = webview.with_webview(|view| {
    // SAFETY: the controller is accessed only on its UI thread.
    unsafe {
      let _ = view.controller().cast::<ICoreWebView2Controller4>()
        .and_then(|controller| controller.SetAllowExternalDrop(false));
    }
  });
}

#[cfg(windows)]
fn memory_change(active: bool, current: MemoryLevel) -> Option<MemoryLevel> {
  let next = if active { NORMAL } else { LOW };
  (next != current).then_some(next)
}

#[cfg(windows)]
fn sync_webview_memory(window: &WebviewWindow, active: bool) {
  use windows::core::Interface;
  // Keep the page running for transport controls and podcasts. Older hosts
  // need no workaround. LOW is sticky, so always restore NORMAL on return.
  let _ = window.with_webview(move |view| {
    // SAFETY: the controller stays on its UI thread for the entire operation.
    unsafe {
      let Ok(core) = view.controller().CoreWebView2().and_then(|core| core.cast::<ICoreWebView2_19>()) else {
        return;
      };
      let mut level = NORMAL;
      if core.MemoryUsageTargetLevel(&mut level).is_ok() {
        if let Some(next) = memory_change(active, level) {
          let _ = core.SetMemoryUsageTargetLevel(next);
        }
      }
    }
  });
}

fn mode_snapshot(window: &WebviewWindow, active: bool) -> Result<CompactMode, String> {
  Ok(CompactMode {
    active,
    pinned: active && window.is_always_on_top().map_err(|error| error.to_string())?,
  })
}

fn main_window(window: &WebviewWindow) -> Result<(), String> {
  if window.label() == "main" { Ok(()) } else { Err("仅主窗口支持小屏模式".into()) }
}

#[cfg(windows)]
pub(crate) fn background_bounds(window: &WebviewWindow) -> Result<NormalWindow, String> {
  use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};
  let mode = window.state::<CompactWindowState>();
  if mode.0.lock().map_err(|_| "窗口状态不可用")?.is_some() {
    return Err("小屏模式仍需要界面".into());
  }
  let valid = |value: tauri::Result<bool>| matches!(value, Ok(false));
  if !valid(window.is_fullscreen()) || !valid(window.is_visible()) || !valid(window.is_minimized()) {
    return Err("主窗口未关闭到托盘".into());
  }
  let scale = window.scale_factor().map_err(|e| e.to_string())?;
  let maximized = window.is_maximized().map_err(|e| e.to_string())?;
  let (size, position) = if maximized {
    let mut placement = WINDOWPLACEMENT {
      length: std::mem::size_of::<WINDOWPLACEMENT>() as u32, ..Default::default()
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    // SAFETY: the OS writes one initialized placement for this live HWND.
    unsafe { GetWindowPlacement(hwnd, &mut placement) }.map_err(|e| e.to_string())?;
    let r = placement.rcNormalPosition;
    let monitor = window.current_monitor().map_err(|e| e.to_string())?.ok_or("显示器不可用")?;
    let offset = monitor.work_area().position;
    let origin = monitor.position();
    (PhysicalSize::new((r.right - r.left) as u32, (r.bottom - r.top) as u32),
      PhysicalPosition::new(r.left + offset.x - origin.x, r.top + offset.y - origin.y))
  } else {
    (window.inner_size().map_err(|e| e.to_string())?, window.outer_position().map_err(|e| e.to_string())?)
  };
  Ok(NormalWindow { size: size.to_logical(scale), position, maximized,
    always_on_top: window.is_always_on_top().map_err(|e| e.to_string())? })
}

pub(crate) fn restore(window: &WebviewWindow, normal: NormalWindow) -> tauri::Result<()> {
  let config = window.app_handle().config();
  let bounds = config.app.windows.iter().find(|item| item.label == "main");
  window.set_max_size(bounds.and_then(|item| item.max_width.zip(item.max_height)).map(|(w, h)| LogicalSize::new(w, h)))?;
  window.set_min_size(bounds.and_then(|item| item.min_width.zip(item.min_height)).map(|(w, h)| LogicalSize::new(w, h)))?;
  window.set_maximizable(true)?;
  window.set_size(normal.size)?;
  // A disconnected monitor must not strand the normal window off screen.
  let monitors = window.available_monitors()?;
  let visible = monitors.iter().any(|monitor| {
    let area = monitor.work_area();
    normal.position.x >= area.position.x && normal.position.x < area.position.x + area.size.width as i32 - 80
      && normal.position.y >= area.position.y && normal.position.y < area.position.y + area.size.height as i32 - 28
  });
  if visible { window.set_position(normal.position)?; } else { window.center()?; }
  if normal.maximized { window.maximize()?; }
  window.set_always_on_top(normal.always_on_top)?;
  Ok(())
}

// Work in physical pixels for placement, retaining monitor-specific DPI for size.
fn compact_bounds(
  position: PhysicalPosition<i32>,
  previous_width: f64,
  area_position: PhysicalPosition<i32>,
  area_size: PhysicalSize<u32>,
  scale: f64,
) -> (LogicalSize<f64>, PhysicalPosition<i32>) {
  let width = COMPACT_SIZE.0.min(area_size.width as f64 / scale);
  let height = COMPACT_SIZE.1.min(area_size.height as f64 / scale);
  let max_x = area_position.x + (area_size.width as f64 - width * scale).max(0.0) as i32;
  let max_y = area_position.y + (area_size.height as f64 - height * scale).max(0.0) as i32;
  let x = position.x + ((previous_width - width) * scale) as i32;
  (LogicalSize::new(width, height), PhysicalPosition::new(
    x.clamp(area_position.x, max_x), position.y.clamp(area_position.y, max_y),
  ))
}

fn enter(window: &WebviewWindow, normal: NormalWindow) -> tauri::Result<()> {
  let monitor = window.current_monitor()?.or(window.primary_monitor()?);
  let scale = window.scale_factor()?;
  let (size, position) = if let Some(monitor) = &monitor {
    let area = monitor.work_area();
    compact_bounds(normal.position, normal.size.width, area.position, area.size, scale)
  } else {
    (LogicalSize::new(COMPACT_SIZE.0, COMPACT_SIZE.1), normal.position)
  };
  window.unmaximize()?;
  window.set_min_size(Some(LogicalSize::new(COMPACT_MIN.0.min(size.width), COMPACT_MIN.1.min(size.height))))?;
  window.set_max_size(Some(LogicalSize::new(COMPACT_MAX.0, COMPACT_MAX.1)))?;
  window.set_maximizable(false)?;
  window.set_size(size)?;
  window.set_position(position)?;
  Ok(())
}

#[tauri::command]
pub async fn get_compact_mode(window: WebviewWindow, state: tauri::State<'_, CompactWindowState>) -> Result<CompactMode, String> {
  main_window(&window)?;
  let current = state.0.lock().map_err(|_| "窗口状态不可用")?;
  mode_snapshot(&window, current.is_some())
}

/// Pinning is restricted to the main window while its compact snapshot exists.
#[tauri::command]
pub async fn set_compact_pinned(
  window: WebviewWindow,
  state: tauri::State<'_, CompactWindowState>,
  pinned: bool,
) -> Result<CompactMode, String> {
  main_window(&window)?;
  let current = state.0.lock().map_err(|_| "窗口状态不可用")?;
  if current.is_none() { return Err("仅小屏模式支持窗口置顶".into()); }
  window.set_always_on_top(pinned).map_err(|error| error.to_string())?;
  mode_snapshot(&window, true)
}

/// Only two predefined layouts are exposed; the webview cannot request arbitrary geometry.
#[tauri::command]
pub async fn set_compact_mode(
  window: WebviewWindow,
  state: tauri::State<'_, CompactWindowState>,
  compact: bool,
) -> Result<CompactMode, String> {
  main_window(&window)?;
  let mut current = state.0.lock().map_err(|_| "窗口状态不可用")?;
  if current.is_some() == compact { return mode_snapshot(&window, compact); }
  if window.is_fullscreen().map_err(|error| error.to_string())? {
    return Err("请先退出全屏".into());
  }
  if compact {
    let maximized = window.is_maximized().map_err(|error| error.to_string())?;
    if maximized { window.unmaximize().map_err(|error| error.to_string())?; }
    let snapshot = (|| -> tauri::Result<NormalWindow> {
      Ok(NormalWindow {
        size: window.inner_size()?.to_logical(window.scale_factor()?),
        position: window.outer_position()?,
        maximized,
        always_on_top: window.is_always_on_top()?,
      })
    })();
    let normal = match snapshot {
      Ok(normal) => normal,
      Err(error) => {
        if maximized { let _ = window.maximize(); }
        return Err(error.to_string());
      }
    };
    if let Err(error) = enter(&window, normal) {
      // Retain a restoration snapshot if rollback fails, so a later exit can retry.
      if restore(&window, normal).is_err() { *current = Some(normal); }
      return Err(error.to_string());
    }
    *current = Some(normal);
  } else if let Some(normal) = *current {
    let pinned = window.is_always_on_top().map_err(|error| error.to_string())?;
    if let Err(error) = restore(&window, normal) {
      let _ = enter(&window, normal);
      let _ = window.set_always_on_top(pinned);
      return Err(error.to_string());
    }
    *current = None;
  }
  mode_snapshot(&window, compact)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[cfg(windows)]
  #[test]
  fn hidden_webviews_restore_the_normal_budget_exactly_once() {
    assert_eq!(memory_change(true, NORMAL), None);
    assert_eq!(memory_change(false, NORMAL), Some(LOW));
    assert_eq!(memory_change(false, LOW), None);
    assert_eq!(memory_change(true, LOW), Some(NORMAL));
  }

  #[test]
  fn initial_window_fits_the_work_area_including_frame_taskbar_and_dpi() {
    for (window, area, maximize) in [
      ((1196, 769), (1920, 1040), false),
      ((1196, 769), (1024, 728), true),
      ((1196, 769), (1280, 728), true),
      ((1794, 1153), (1920, 1040), true),
      ((1180, 760), (1180, 760), false),
      ((1196, 769), (0, 0), false),
    ] {
      assert_eq!(initial_window_exceeds_work_area(PhysicalSize::new(window.0, window.1),
        PhysicalSize::new(area.0, area.1)), maximize);
    }
  }

  #[test]
  fn compact_state_exposes_mode_and_native_pin_status_together() {
    for (active, pinned) in [(false, false), (true, false), (true, true)] {
      assert_eq!(serde_json::to_value(CompactMode { active, pinned }).unwrap(),
        serde_json::json!({ "active": active, "pinned": pinned }));
    }
  }

  #[test]
  fn compact_keeps_the_right_edge_at_high_dpi() {
    let (size, position) = compact_bounds(PhysicalPosition::new(100, 70), 1180.0,
      PhysicalPosition::new(0, 0), PhysicalSize::new(3840, 2080), 2.0);
    assert_eq!(size, LogicalSize::new(220.0, 360.0));
    assert_eq!(position, PhysicalPosition::new(2020, 70));
  }

  #[test]
  fn compact_stays_inside_negative_origin_work_area() {
    let (size, position) = compact_bounds(PhysicalPosition::new(-1000, 800), 1180.0,
      PhysicalPosition::new(-1920, 0), PhysicalSize::new(1920, 1040), 1.5);
    assert_eq!(size, LogicalSize::new(220.0, 360.0));
    assert_eq!(position, PhysicalPosition::new(-330, 500));
  }

  #[test]
  fn compact_fits_a_short_screen_without_hiding_window_controls() {
    let (size, position) = compact_bounds(PhysicalPosition::new(60, 100), 920.0,
      PhysicalPosition::new(0, 40), PhysicalSize::new(1280, 440), 1.25);
    assert_eq!(size.height, 352.0);
    assert_eq!(position.y, 40);
    assert!(position.x >= 0 && position.x + (size.width * 1.25) as i32 <= 1280);
  }
}
