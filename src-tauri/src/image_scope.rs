//! Grant exact image files returned by native library commands, never directories.
use std::{collections::HashSet, fs, io::Read, path::Path};
use tauri::{AppHandle, Manager};

pub(crate) fn allow_images<'a>(app: &AppHandle, paths: impl IntoIterator<Item = &'a str>) {
  let scope = app.asset_protocol_scope();
  for path in paths.into_iter().collect::<HashSet<_>>() {
    if open_image(Path::new(path)).is_some() {
      if let Err(error) = scope.allow_file(path) { eprintln!("[artwork] image scope failed: {error}"); }
    }
  }
}

pub(crate) fn allow_tracks(app: &AppHandle, tracks: &[crate::library::Track]) {
  allow_images(app, tracks.iter().filter_map(|track| track.cover_path.as_deref()));
}

fn open_image(path: &Path) -> Option<fs::File> {
  let extension = path.extension()?.to_str()?;
  if !matches!(extension.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png" | "gif" | "webp") { return None; }
  if !fs::metadata(path).ok()?.is_file() { return None; }
  let mut file = fs::File::open(path).ok()?;
  let metadata = file.metadata().ok()?;
  if !metadata.is_file() || metadata.len() > 8 * 1024 * 1024 { return None; }
  let mut header = [0; 12];
  file.read_exact(&mut header).ok()?;
  (header.starts_with(&[0xff, 0xd8, 0xff]) || header.starts_with(b"\x89PNG\r\n\x1a\n")
    || header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a")
    || (header.starts_with(b"RIFF") && &header[8..12] == b"WEBP")).then_some(file)
}

pub(crate) fn allow_music_covers(
  app: &AppHandle, paths: HashSet<String>,
) -> Vec<(String, Option<[u8; 16]>)> {
  let scope = app.asset_protocol_scope();
  paths.into_iter().filter_map(|path| {
    let file = open_image(Path::new(&path))?;
    scope.allow_file(&path).ok()?;
    Some((path, crate::file_version::file_version(&file)))
  }).collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  fn readable_image(path: &Path) -> bool { open_image(path).is_some() }

  #[test]
  fn only_bounded_images_with_valid_headers_can_enter_asset_scope() {
    let root = std::env::temp_dir().join(format!("zone-image-scope-{}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let image = root.join("cover.png");
    fs::write(&image, b"\x89PNG\r\n\x1a\nimage").unwrap();
    assert!(readable_image(&image));
    let data = root.join("database.sqlite");
    fs::write(&data, b"SQLite format 3\0").unwrap();
    assert!(!readable_image(&data));
    fs::write(&image, b"SQLite format 3\0").unwrap();
    assert!(!readable_image(&image));
    let file = fs::File::create(&image).unwrap(); file.set_len(8 * 1024 * 1024 + 1).unwrap(); drop(file);
    assert!(!readable_image(&image));
    fs::remove_dir_all(root).unwrap();
  }
}
