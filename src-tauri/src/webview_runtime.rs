use std::path::{Path, PathBuf};
use tauri::utils::config::WindowConfig;

fn fallback_path(executable: &Path, runtime_available: bool, explicit_override: bool) -> Option<PathBuf> {
  if runtime_available || explicit_override {
    return None;
  }
  let directory = executable.parent()?.join("WebView2");
  directory.join("msedgewebview2.exe").is_file().then_some(directory)
}

fn configure_drops(windows: &mut [WindowConfig], version: Option<&str>) {
  // Controller4 shipped partway through runtime 100. On older or unknown
  // runtimes leave the existing native handler in place.
  let major = version.and_then(|v| v.split_once('.')).and_then(|(v, _)| v.parse::<u32>().ok());
  if major.is_some_and(|v| v > 100) {
    // The same config drives initial creation and every tray reconstruction.
    if let Some(main) = windows.iter_mut().find(|w| w.label == "main") {
      main.drag_drop_enabled = false;
    }
  }
}

pub(crate) fn configure(windows: &mut [WindowConfig]) {
  // Keep Evergreen updates when available; the signed package provides the offline fallback.
  let mut version = tauri::webview_version().ok();
  if let Ok(executable) = std::env::current_exe() {
    let explicit_override = std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER")
      .is_some_and(|value| !value.is_empty());
    if let Some(directory) = fallback_path(&executable, version.is_some(), explicit_override) {
      std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", directory);
      version = tauri::webview_version().ok();
    }
  }
  configure_drops(windows, version.as_deref());
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_the_main_window_skips_native_file_registration_on_supported_runtimes() {
    let mut windows = [WindowConfig::default(), WindowConfig::default()];
    windows[0].label = "other".into();
    windows[1].label = "main".into();
    for version in [None, Some("invalid"), Some("99.1"), Some("100.0.1185.2")] {
      configure_drops(&mut windows, version);
      assert!(windows.iter().all(|w| w.drag_drop_enabled));
    }
    configure_drops(&mut windows, Some("101.0.1210.32"));
    assert!(windows[0].drag_drop_enabled);
    assert!(!windows[1].drag_drop_enabled);
  }

  #[test]
  fn uses_only_the_adjacent_runtime_when_evergreen_is_missing() {
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let root = std::env::temp_dir().join(format!("zone-runtime-{}-{nonce}", std::process::id()));
    let directory = root.join("WebView2");
    std::fs::create_dir_all(&directory).unwrap();
    let executable = root.join("zone-player.exe");
    assert_eq!(fallback_path(&executable, false, false), None);
    std::fs::write(directory.join("msedgewebview2.exe"), b"fixture").unwrap();
    assert_eq!(fallback_path(&executable, false, false), Some(directory.clone()));
    assert_eq!(fallback_path(&executable, true, false), None);
    assert_eq!(fallback_path(&executable, false, true), None);
    std::fs::remove_file(directory.join("msedgewebview2.exe")).unwrap();
    std::fs::remove_dir(directory).unwrap();
    std::fs::remove_dir(root).unwrap();
  }
}
