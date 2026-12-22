//! Identity of the opened file, including changes that preserve length and mtime.
//! If the file system can't supply a revision, callers must bypass the cache.
use std::fs::File;
use sha2::{Digest, Sha256};

pub(crate) fn file_version(file: &File) -> Option<[u8; 16]> {
  let mut hash = Sha256::new();
  hash.update(file.metadata().ok()?.len().to_le_bytes());
  add_revision(file, &mut hash)?;
  Some(hash.finalize()[..16].try_into().unwrap())
}

#[cfg(windows)]
fn add_revision(file: &File, hash: &mut Sha256) -> Option<()> {
  use std::mem::size_of_val;
  use std::os::windows::io::AsRawHandle;
  use windows::Win32::Foundation::HANDLE;
  use windows::Win32::Storage::FileSystem::{
    FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO,
  };

  let handle = HANDLE(file.as_raw_handle());
  let mut times = FILE_BASIC_INFO::default();
  let mut id = FILE_ID_INFO::default();
  // SAFETY: the borrowed file keeps the handle alive, and each information class
  // has its own correctly sized, aligned output struct for this synchronous call.
  unsafe {
    GetFileInformationByHandleEx(handle, FileBasicInfo, (&raw mut times).cast(), size_of_val(&times) as u32).ok()?;
    GetFileInformationByHandleEx(handle, FileIdInfo, (&raw mut id).cast(), size_of_val(&id) as u32).ok()?;
  }
  if times.ChangeTime <= 0 || id.FileId.Identifier == [0; 16] { return None; }
  hash.update(id.VolumeSerialNumber.to_le_bytes());
  hash.update(id.FileId.Identifier);
  hash.update(times.CreationTime.to_le_bytes());
  hash.update(times.LastWriteTime.to_le_bytes());
  hash.update(times.ChangeTime.to_le_bytes());
  Some(())
}

#[cfg(unix)]
fn add_revision(file: &File, hash: &mut Sha256) -> Option<()> {
  use std::os::unix::fs::MetadataExt;
  let meta = file.metadata().ok()?;
  hash.update(meta.dev().to_le_bytes());
  hash.update(meta.ino().to_le_bytes());
  hash.update(meta.ctime().to_le_bytes());
  hash.update(meta.ctime_nsec().to_le_bytes());
  hash.update(meta.mtime().to_le_bytes());
  hash.update(meta.mtime_nsec().to_le_bytes());
  Some(())
}

#[cfg(not(any(unix, windows)))]
fn add_revision(_: &File, _: &mut Sha256) -> Option<()> { None }
