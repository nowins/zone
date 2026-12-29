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

/// First automatic-move scope: a verified local NTFS object and its creation
/// time. File IDs can be reused or survive content changes, so this value is
/// only a candidate key and must not stand in for complete content evidence.
#[cfg(windows)]
pub(crate) fn stable_file_object(file:&File, path_key:&str)->Option<String> {
  use std::{mem::size_of_val,os::windows::io::AsRawHandle};
  use windows::Win32::{Foundation::HANDLE,Storage::FileSystem::{FILE_BASIC_INFO,FILE_ID_INFO,FileBasicInfo,FileIdInfo,GetFileInformationByHandleEx,GetVolumeInformationByHandleW}};
  // std::fs::canonicalize produces a Win32 extended path. Do not infer local
  // file identity from mapped/network/UNC paths or other volume types.
  let local=path_key.strip_prefix(r"\\?\").unwrap_or(path_key).as_bytes();
  if local.len()<3 || !local[0].is_ascii_alphabetic() || local[1]!=b':' || local[2]!=b'\\' { return None; }
  let handle=HANDLE(file.as_raw_handle());
  let mut times=FILE_BASIC_INFO::default(); let mut id=FILE_ID_INFO::default();
  let mut filesystem=[0u16;16];
  unsafe {
    GetVolumeInformationByHandleW(handle,None,None,None,None,Some(&mut filesystem)).ok()?;
    GetFileInformationByHandleEx(handle,FileBasicInfo,(&raw mut times).cast(),size_of_val(&times) as u32).ok()?;
    GetFileInformationByHandleEx(handle,FileIdInfo,(&raw mut id).cast(),size_of_val(&id) as u32).ok()?;
  }
  let end=filesystem.iter().position(|&n|n==0).unwrap_or(filesystem.len());
  if String::from_utf16_lossy(&filesystem[..end])!="NTFS" || id.FileId.Identifier==[0;16] || times.CreationTime<=0 {return None;}
  let id_text=id.FileId.Identifier.iter().map(|b|format!("{b:02x}")).collect::<String>();
  Some(format!("ntfs:{:016x}:{id_text}:{:016x}",id.VolumeSerialNumber,times.CreationTime))
}
#[cfg(not(windows))]
pub(crate) fn stable_file_object(_: &File, _: &str)->Option<String>{None}