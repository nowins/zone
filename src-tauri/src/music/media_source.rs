//! Resolve an authorized logical music ID to the currently claimed media.
//! The caller receives the checked file handle, never a path to reopen.
use super::track_identity::{observe, Observation};
use crate::{file_version::file_version, library::is_supported_audio};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
  fs::{File, OpenOptions},
  io::{Read, Seek, SeekFrom},
  path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SourceRecord {
  id: String,
  path: String,
  key: Option<String>,
  object: Option<String>,
  revision: Option<String>,
  whole: Option<String>,
  size: Option<i64>,
  modified: Option<i64>,
  origin: String,
}

fn current(db: &Connection, id: &str) -> Result<SourceRecord, String> {
  db.query_row(
    "SELECT id,path,location_key,file_object,file_revision,whole_sha256,file_size,file_mtime_ms,identity_origin FROM music_available_tracks WHERE id=?1",
    [id], |r| Ok(SourceRecord{id:r.get(0)?,path:r.get(1)?,key:r.get(2)?,object:r.get(3)?,
      revision:r.get(4)?,whole:r.get(5)?,size:r.get(6)?,modified:r.get(7)?,origin:r.get(8)?})
  ).optional().map_err(|e|e.to_string())?.ok_or_else(||"Music source is no longer available".into())
}

fn hex(bytes: &[u8]) -> String {
  bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn open_read_guard(path: &Path) -> Result<File, String> {
  let mut options = OpenOptions::new();
  options.read(true);
  // Deny writes while the selected source is actively consumed. Allow rename
  // and deletion: an already opened handle continues reading the old object,
  // not a later file that happens to take that pathname.
  #[cfg(windows)]
  {
    use std::os::windows::fs::OpenOptionsExt;
    options.share_mode(0x1 | 0x4);
  }
  options
    .open(path)
    .map_err(|_| "Music source cannot be opened".into())
}

pub(crate) fn digest_open_file(
  file: &mut File,
  cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
  file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
  let version = file_version(file);
  let size = file.metadata().map_err(|e| e.to_string())?.len();
  let mut hash = Sha256::new();
  let mut bytes = 0u64;
  let mut buffer = [0u8; 64 * 1024];
  loop {
    if cancelled() {
      return Err("Music source check cancelled".into());
    }
    let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
    if n == 0 {
      break;
    }
    bytes = bytes
      .checked_add(n as u64)
      .ok_or("Music source size changed")?;
    if bytes > size {
      return Err("Music source changed during verification".into());
    }
    hash.update(&buffer[..n]);
  }
  if bytes != size || version != file_version(file) {
    return Err("Music source changed during verification".into());
  }
  file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
  Ok(hex(&hash.finalize()))
}

pub(crate) struct RegisteredSource {
  record: SourceRecord,
  observation: Observation,
  pub(crate) path: PathBuf,
  pub(crate) file: File,
  // Actual bytes of the selected input, including tags. Cache keys and
  // cross-request source guards use this, never only path/mtime.
  pub(crate) raw_digest: String,
}
impl RegisteredSource {
  pub(crate) fn id(&self) -> &str {
    &self.record.id
  }
  pub(crate) fn has_observed_identity(&self) -> bool {
    self.record.origin == "observed"
  }
  pub(crate) fn still_current(&self, db: &Connection) -> bool {
    if current(db, self.id()).ok().as_ref() != Some(&self.record)
      || file_version(&self.file).map(|v| hex(&v)) != self.observation.revision
      || self
        .file
        .metadata()
        .ok()
        .and_then(|m| i64::try_from(m.len()).ok())
        != Some(self.observation.size)
    {
      return false;
    }
    // Check that the pathname still points to the selected object. This opens
    // only for metadata, never to obtain the bytes served by this lease. It
    // also prevents a stale path from discovering a replacement's sidecar.
    open_read_guard(&self.path)
      .ok()
      .and_then(|file| observe(&self.path, &file))
      .as_ref()
      == Some(&self.observation)
  }
}

pub(crate) fn open_registered_source(
  db: &Connection,
  id: &str,
  cancelled: &dyn Fn() -> bool,
) -> Result<RegisteredSource, String> {
  let mut record = current(db, id)?;
  let path = PathBuf::from(&record.path);
  if !path.is_absolute() || !is_supported_audio(&path) {
    return Err("Invalid registered music source".into());
  }
  let mut file = open_read_guard(&path)?;
  let observation = observe(&path, &file).ok_or("Music source cannot be identified")?;
  // Fresh selected playback must not accept a changed incumbent merely because
  // its path, size or version-like cache signal still agrees. Compare the
  // complete raw witness where one exists. Tags may be legitimately edited;
  // that requires the authoritative scanner to reconcile audio evidence first.
  if record
    .key
    .as_ref()
    .is_some_and(|key| observation.key.as_ref() != Some(key))
    || record
      .object
      .as_ref()
      .is_some_and(|object| observation.object.as_ref() != Some(object))
    || record
      .revision
      .as_ref()
      .is_some_and(|rev| observation.revision.as_ref() != Some(rev))
    || record.size.is_some_and(|size| size != observation.size)
    || record
      .modified
      .is_some_and(|modified| observation.modified != Some(modified))
  {
    return Err("Music source changed since the last scan".into());
  }
  // A scan budget limits background work, not a selected long recording.
  // Establish a prospective baseline only for an unchanged, available
  // incumbent with a real stored revision. A restored/pending/changed source
  // never reaches this branch. The same open descriptor supplies this proof
  // and later playback; it is not retroactive verification of a legacy ID.
  let baseline = if record.whole.is_none() && record.revision.is_some()
    && record.revision == observation.revision && record.key == observation.key
    && record.object == observation.object && record.size == Some(observation.size)
    && record.modified == observation.modified {
    Some(super::track_identity::read_open_evidence(
      file.try_clone().map_err(|e|e.to_string())?, path.extension().and_then(|e|e.to_str()).unwrap_or_default(),
      &observation,cancelled)?)
  } else {None};
  let raw_digest = if let Some(evidence) = &baseline {
    file.seek(SeekFrom::Start(0)).map_err(|e|e.to_string())?;
    evidence.whole.clone().ok_or("Music source baseline unavailable")?
  } else {digest_open_file(&mut file, cancelled)?};
  if record
    .whole
    .as_ref()
    .is_some_and(|whole| whole != &raw_digest)
  {
    return Err("Music source content differs from the last authorized scan".into());
  }
  // Older libraries without a stored witness are grandfathered for an
  // unchanged incumbent; this observation is not retroactive identity proof.
  if observe(&path, &file).as_ref() != Some(&observation) || current(db, id)? != record {
    return Err("Music source changed during verification".into());
  }
  if let Some(evidence)=baseline {
    if cancelled(){return Err("Music source check cancelled".into());}
    // Atomic compare-and-set against the exact authorized read, including
    // the current availability view. Never change identity_origin here.
    let updated=db.execute("UPDATE music_tracks SET whole_sha256=?2,audio_sha256=?3,audio_evidence_version=?4
      WHERE id=?1 AND whole_sha256 IS NULL AND EXISTS(SELECT 1 FROM music_available_tracks
        WHERE id=?1 AND path=?5 AND location_key IS ?6 AND file_object IS ?7 AND file_revision IS ?8
          AND file_size IS ?9 AND file_mtime_ms IS ?10 AND identity_origin=?11 AND whole_sha256 IS NULL)",
      rusqlite::params![id,evidence.whole,evidence.audio,evidence.context,record.path,record.key,record.object,
        record.revision,record.size,record.modified,record.origin]).map_err(|e|e.to_string())?;
    if updated!=1{return Err("Music source changed before recording its baseline".into());}
    record.whole=Some(raw_digest.clone());
  }
  let source = RegisteredSource {
    record,
    observation,
    path,
    file,
    raw_digest,
  };
  if !source.still_current(db) {
    return Err("Music source changed before verification completed".into());
  }
  Ok(source)
}

use std::{
  collections::HashMap,
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
  },
  time::{Duration, Instant},
};
const MAX_LEASES: usize = 4;
const IDLE_LIMIT: Duration = Duration::from_secs(5 * 60);

struct MediaLease {
  source: RegisteredSource,
  render_path: PathBuf,
  render_file: Option<File>,
  used: Instant,
}

/// Only active WebAudio readers need a retained file. No catalog-wide cache
/// or unbounded token history. The token is minted after strong verification.
#[derive(Default, Clone)]
pub(crate) struct MediaLeases(Arc<Mutex<HashMap<String, MediaLease>>>, Arc<AtomicU64>);

impl MediaLeases {
  pub(crate) fn acquire(
    &self,
    db: &Connection,
    id: &str,
    cache: Option<&Path>,
  ) -> Result<String, String> {
    let generation = self.1.load(Ordering::Acquire);
    let source = open_registered_source(db, id, &|| self.1.load(Ordering::Acquire) != generation)?;
    let (render_path, render_file) = if let Some(cache) = cache {
      crate::audio_transcode::prepare_verified_file(
        &source.path,
        &source.file,
        &source.raw_digest,
        cache,
      )?
    } else {
      (source.path.clone(), None)
    };
    if !source.still_current(db) {
      return Err("Music source changed before playback".into());
    }
    let token: String = db
      .query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))
      .map_err(|e| e.to_string())?;
    let mut leases = self.0.lock().map_err(|_| "Music media state unavailable")?;
    if self.1.load(Ordering::Acquire) != generation {
      return Err("Music media request was cancelled".into());
    }
    leases.retain(|_, lease| lease.used.elapsed() < IDLE_LIMIT);
    if leases.len() >= MAX_LEASES {
      if let Some(old) = leases
        .iter()
        .min_by_key(|(_, lease)| lease.used)
        .map(|(token, _)| token.clone())
      {
        leases.remove(&old);
      }
    }
    if leases.contains_key(&token) {
      return Err("Unable to allocate music media token".into());
    }
    leases.insert(
      token.clone(),
      MediaLease {
        source,
        render_path,
        render_file,
        used: Instant::now(),
      },
    );
    Ok(token)
  }

  pub(crate) fn with_file<T>(
    &self,
    db: &Connection,
    token: &str,
    read: impl FnOnce(&mut File, &Path) -> T,
  ) -> Result<T, String> {
    if token.len() != 32 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
      return Err("Invalid music media token".into());
    }
    let mut leases = self.0.lock().map_err(|_| "Music media state unavailable")?;
    let valid = leases
      .get(token)
      .is_some_and(|lease| lease.used.elapsed() < IDLE_LIMIT && lease.source.still_current(db));
    if !valid {
      leases.remove(token);
      return Err("Music media source is no longer available".into());
    }
    let lease = leases
      .get_mut(token)
      .ok_or("Music media source is no longer available")?;
    lease.used = Instant::now();
    // Lock covers seek+read for every request, preventing shared cursor races.
    let file = match &mut lease.render_file {
      Some(file) => file,
      None => &mut lease.source.file,
    };
    Ok(read(file, &lease.render_path))
  }

  pub(crate) fn release(&self, token: &str) {
    if let Ok(mut leases) = self.0.lock() {
      leases.remove(token);
    }
  }
  pub(crate) fn clear(&self) {
    if let Ok(mut leases) = self.0.lock() {
      self.1.fetch_add(1, Ordering::Release);
      leases.clear();
    }
  }
  pub(crate) fn reconcile(&self, db: &Connection) {
    if let Ok(mut leases) = self.0.lock() {
      leases.retain(|_, lease| lease.source.still_current(db));
    }
  }
  pub(crate) fn prune(&self) {
    if let Ok(mut leases) = self.0.lock() {
      leases.retain(|_, lease| lease.used.elapsed() < IDLE_LIMIT);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn leases_are_bounded_expire_and_release_without_reopening_tokens() {
    let root = std::env::temp_dir().join(format!(
      "zone-media-lease-{}-{}",
      std::process::id(),
      crate::db::unix_millis()
    ));
    std::fs::create_dir(&root).unwrap();
    let path = root.join("synthetic.wav");
    std::fs::write(&path, b"synthetic file").unwrap();
    let db = Connection::open_in_memory().unwrap();
    crate::db::ensure_schema(&db).unwrap();
    db.execute("INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at) VALUES('one',?1,'synthetic','wav','one','','',1)",[path.to_string_lossy().as_ref()]).unwrap();
    let leases = MediaLeases::default();
    let initial = leases.acquire(&db, "one", None).unwrap();
    for _ in 0..MAX_LEASES {
      leases.acquire(&db, "one", None).unwrap();
    }
    assert_eq!(leases.0.lock().unwrap().len(), MAX_LEASES);
    assert!(leases.with_file(&db, &initial, |_, _| ()).is_err());
    let token = leases.acquire(&db, "one", None).unwrap();
    leases.0.lock().unwrap().get_mut(&token).unwrap().used =
      Instant::now() - (IDLE_LIMIT - Duration::from_secs(1));
    assert!(leases.with_file(&db, &token, |_, _| ()).is_ok());
    assert!(leases.0.lock().unwrap().get(&token).unwrap().used.elapsed() < Duration::from_secs(1));
    leases.0.lock().unwrap().get_mut(&token).unwrap().used = Instant::now() - IDLE_LIMIT;
    leases.prune();
    assert!(leases.with_file(&db, &token, |_, _| ()).is_err());
    let current = leases.acquire(&db, "one", None).unwrap();
    assert_ne!(token, current);
    assert!(leases.with_file(&db, &current, |_, _| ()).is_ok());
    db.execute("UPDATE music_tracks SET unavailable=1 WHERE id='one'", [])
      .unwrap();
    leases.reconcile(&db);
    assert_eq!(leases.0.lock().unwrap().len(), 0);
    assert!(leases.with_file(&db, &current, |_, _| ()).is_err());
    assert!(leases.acquire(&db, "one", None).is_err());
    leases.clear();
    assert!(std::fs::OpenOptions::new().write(true).open(&path).is_ok());
    std::fs::remove_dir_all(root).unwrap();
  }
}
