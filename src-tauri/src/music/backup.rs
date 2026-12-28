//! Versioned logical music snapshots and internal empty-library restoration.
use super::MusicState;
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, OpenFlags, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io::{Read, Write}, path::Path};

const FORMAT: &str = "ZoneMusicBackup";
const VERSION: u32 = 1;
const LIMIT: u64 = 64 * 1024 * 1024;
const ROW_LIMIT: usize = 400_000;
const TABLES: &[&str] = &[
  "music_folders", "music_tracks", "music_playlists", "music_playlist_items",
  "music_home_pins", "music_track_stats", "music_play_sessions", "music_playback_state",
  "music_queue_items", "music_play_history", "radio_sessions", "radio_session_items",
  "metadata_entities", "metadata_entity_links", "metadata_fields", "metadata_provider_bindings",
];
const FRONTEND_KEYS: &[&str] = &[
  "zone-local-lyrics-v1", "zone-lyrics-timing-v1", "zone-lyrics-display-v1",
  "zone-lyrics-providers-v1", "zone-metadata-providers-v1",
];

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MusicBackup {
  format: String,
  version: u32,
  payload_sha256: String,
  pub(crate) payload: MusicBackupPayload,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MusicBackupPayload {
  created_at: i64,
  app_version: String,
  pub(crate) tables: BTreeMap<String, BackupTable>,
  pub(crate) settings: BTreeMap<String, Value>,
  pub(crate) frontend: BTreeMap<String, Value>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BackupTable {
  pub(crate) columns: Vec<String>,
  pub(crate) rows: Vec<Vec<Value>>,
}

fn checksum(payload: &MusicBackupPayload) -> Result<String, String> {
  let bytes = serde_json::to_vec(payload).map_err(|_| "无法校验音乐备份")?;
  if bytes.len() as u64 > LIMIT { return Err("Music backup payload is too large".into()); }
  Ok(format!("{:x}", Sha256::digest(bytes)))
}

// V1 describes user records, not current-machine scan observations. Keep
// its existing column list/order exactly, even on a newer local schema.
fn backup_column(name: &str, column: &str) -> bool {
  !(name == "music_tracks" && column == "unavailable")
}

fn snapshot_table(db: &Connection, name: &str, remaining: &mut usize) -> Result<BackupTable, String> {
  let filter = if name == "music_home_pins" { " WHERE kind != 'podcastFeed'" } else { "" };
  let mut schema = db.prepare(&format!("PRAGMA table_info({name})")).map_err(|_| "无法读取音乐备份结构")?;
  let columns = schema.query_map([], |row| row.get::<_,String>(1))
    .map_err(|_| "无法读取音乐备份结构")?.collect::<Result<Vec<_>,_>>().map_err(|_| "无法读取音乐备份结构")?;
  let projection = columns.into_iter().filter(|column| backup_column(name,column)).collect::<Vec<_>>().join(",");
  let mut query = db.prepare(&format!("SELECT {projection} FROM {name}{filter} ORDER BY rowid"))
    .map_err(|_| "无法读取音乐备份资料")?;
  let columns = query.column_names().iter().map(|s| s.to_string()).collect::<Vec<_>>();
  let mut cursor = query.query([]).map_err(|_| "无法读取音乐备份资料")?;
  let mut rows = Vec::new();
  while let Some(row) = cursor.next().map_err(|_| "无法读取音乐备份资料")? {
    if *remaining == 0 { return Err("音乐资料过多，无法备份".into()); }
    *remaining -= 1;
    let values = (0..columns.len()).map(|i| match row.get::<_, SqlValue>(i) {
      Ok(SqlValue::Null) => Ok(Value::Null),
      Ok(SqlValue::Integer(n)) => Ok(Value::from(n)),
      Ok(SqlValue::Real(n)) if n.is_finite() => Ok(Value::from(n)),
      Ok(SqlValue::Text(s)) if s.len() <= 2 * 1024 * 1024 => Ok(Value::from(s)),
      _ => Err("音乐资料包含不支持的值".to_string()),
    }).collect::<Result<Vec<_>, _>>()?;
    rows.push(values);
  }
  Ok(BackupTable { columns, rows })
}

pub(crate) fn capture_backup(state: &MusicState, frontend: BTreeMap<String, Value>) -> Result<MusicBackup, String> {
  state.ensure_ready()?;
  validate_frontend(&frontend)?;
  // A read-only connection avoids schema/bootstrap changes while exporting.
  let mut db = Connection::open_with_flags(state.db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
    .map_err(|_| "音乐资料库不可读取")?;
  db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|_| "无法读取音乐资料库")?;
  let tx = db.transaction().map_err(|_| "无法建立一致的音乐备份快照")?;
  let mut tables = BTreeMap::new();
  let mut remaining = ROW_LIMIT;
  for name in TABLES { tables.insert((*name).into(), snapshot_table(&tx, name, &mut remaining)?); }
  let mut settings = BTreeMap::new();
  let mut query = tx.prepare("SELECT key, value_json FROM app_settings WHERE key = 'music.selected_playlist_id'")
    .map_err(|_| "无法读取音乐设置")?;
  let entries = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
    .map_err(|_| "无法读取音乐设置")?;
  for entry in entries {
    let (key, raw) = entry.map_err(|_| "无法读取音乐设置")?;
    settings.insert(key, serde_json::from_str(&raw).map_err(|_| "音乐设置已损坏，未创建备份")?);
  }
  drop(query);
  let payload = MusicBackupPayload {
    created_at: crate::db::unix_millis(), app_version: env!("CARGO_PKG_VERSION").into(), tables, settings, frontend,
  };
  let backup = MusicBackup { format: FORMAT.into(), version: VERSION, payload_sha256: checksum(&payload)?, payload };
  validate_backup(&backup)?;
  Ok(backup)
}

// Mirror the existing frontend collector's explicit lyric user-data contract.
// Never parse media, apply filesystem permissions, or restore parser caches here.
fn validate_local_lyrics(value: &Value) -> bool {
  let Some(store) = value.as_object() else { return false; };
  for key in ["bindings", "providerBindings"] {
    if let Some(map) = store.get(key) {
      if !map.as_object().is_some_and(|items| items.values().all(Value::is_string)) { return false; }
    }
  }
  if let Some(overrides) = store.get("queryOverrides") {
    if !overrides.as_object().is_some_and(|items| items.values().all(|entry| {
      ["title", "artist", "album"].iter().all(|key| entry.get(*key).is_some_and(Value::is_string))
    })) { return false; }
  }
  let remote = match store.get("remoteCache") {
    Some(value) => match value.as_object() { Some(map) => Some(map), None => return false },
    None => None,
  };
  for (track_id, binding) in store.get("providerBindings").and_then(Value::as_object).into_iter().flatten() {
    let Some(candidates) = remote.and_then(|entries| entries.get(track_id)).and_then(|entry| entry.get("candidates")).and_then(Value::as_array) else { return false; };
    let found = candidates.iter().any(|candidate| {
      candidate.get("id").and_then(Value::as_str).is_some_and(|id| binding.as_str() == Some(format!("provider:{id}").as_str()))
        && candidate.get("content").is_some_and(Value::is_string)
    });
    if !found { return false; }
  }
  true
}
fn validate_frontend(frontend: &BTreeMap<String, Value>) -> Result<(), String> {
  if frontend.keys().any(|key| !FRONTEND_KEYS.contains(&key.as_str())) {
    return Err("备份包含其他类别的界面资料".into());
  }
  for (key, value) in frontend {
    let array = key == "zone-lyrics-providers-v1";
    if (array && !value.is_array()) || (!array && !value.is_object()) {
      return Err("音乐界面资料格式无效".into());
    }
    if key == "zone-local-lyrics-v1" && !validate_local_lyrics(value) {
      return Err("Invalid explicit lyric bindings in music backup".into());
    }
    if key == "zone-lyrics-timing-v1" {
      for item in value.as_object().into_iter().flat_map(|items| items.values()) {
        let offset = item.get("offsetMs").and_then(Value::as_f64);
        if !offset.is_some_and(|n| n.is_finite() && n.abs() <= 5_000.0 && n % 250.0 == 0.0) {
          return Err("Invalid lyric timing offset in music backup".into());
        }
      }
    }
    if serde_json::to_vec(value).map_err(|_| "音乐界面资料无效")?.len() > 8 * 1024 * 1024 {
      return Err("音乐界面资料过大".into());
    }
  }
  Ok(())
}

/// Validate against a disposable schema. This never opens the user's database.
pub(crate) fn validate_backup(backup: &MusicBackup) -> Result<(), String> {
  if backup.format != FORMAT || backup.version != VERSION { return Err("音乐备份版本不支持".into()); }
  if backup.payload_sha256.len() != 64 || checksum(&backup.payload)? != backup.payload_sha256 {
    return Err("音乐备份校验失败，文件可能已损坏".into());
  }
  let payload = &backup.payload;
  if !(0..=253402300799000).contains(&payload.created_at) || payload.app_version.len() > 64 {
    return Err("音乐备份信息无效".into());
  }
  if payload.tables.len() != TABLES.len() || TABLES.iter().any(|name| !payload.tables.contains_key(*name)) {
    return Err("音乐备份资料表不完整或不兼容".into());
  }
  if payload.settings.iter().any(|(key, value)| key != "music.selected_playlist_id" || !(value.is_string() || value.is_null())) {
    return Err("音乐备份设置无效".into());
  }
  validate_frontend(&payload.frontend)?;
  let mut memory = Connection::open_in_memory().map_err(|_| "无法校验音乐备份")?;
  crate::db::ensure_schema(&memory)?;
  memory.execute_batch("PRAGMA foreign_keys=ON").map_err(|_| "无法校验音乐备份")?;
  let tx = memory.transaction().map_err(|_| "无法校验音乐备份")?;
  tx.execute_batch("PRAGMA defer_foreign_keys=ON").map_err(|_| "无法校验音乐备份")?;
  insert_tables(&tx, payload)?;
  let foreign: i64 = tx.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
    .map_err(|_| "无法校验音乐备份引用")?;
  let podcast_pins: i64 = tx.query_row("SELECT COUNT(*) FROM music_home_pins WHERE kind='podcastFeed'", [], |row| row.get(0))
    .map_err(|_| "无法校验音乐固定项")?;
  let favorites: i64 = tx.query_row("SELECT COUNT(*) FROM music_playlists WHERE id='favorites' AND kind='manual' AND is_system=1 AND name=?1 AND description=?2 AND definition_json IS NULL", [super::DEFAULT_PLAYLIST_NAME,super::DEFAULT_PLAYLIST_DESCRIPTION], |row| row.get(0))
    .map_err(|_| "无法校验收藏列表")?;
  if foreign != 0 || podcast_pins != 0 || favorites != 1 { return Err("音乐备份引用或收藏列表无效".into()); }
  let invalid_pins: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM music_home_pins WHERE
    size NOT IN ('small','medium','wide','large') OR live NOT IN (0,1) OR
    tone NOT IN ('cover','pink','teal','blue','orange','purple'))", [], |row| row.get(0))
    .map_err(|_| "无法校验固定项外观")?;
  if invalid_pins { return Err("音乐备份固定项外观无效".into()); }
  Ok(())
}

fn insert_tables(db: &Connection, payload: &MusicBackupPayload) -> Result<(), String> {
  let mut remaining = ROW_LIMIT;
  for name in TABLES {
    let table = &payload.tables[*name];
    let mut schema = db.prepare(&format!("PRAGMA table_info({name})")).map_err(|_| "无法校验音乐备份结构")?;
    let columns = schema.query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(5)? != 0)))
      .map_err(|_| "无法校验音乐备份结构")?.collect::<Result<Vec<_>, _>>().map_err(|_| "无法校验音乐备份结构")?;
    let columns = columns.into_iter().filter(|(column,_,_)| backup_column(name,column)).collect::<Vec<_>>();
    if table.columns != columns.iter().map(|(name, _, _)| name.clone()).collect::<Vec<_>>() {
      return Err("音乐备份字段不兼容".into());
    }
    remaining = remaining.checked_sub(table.rows.len()).ok_or("音乐备份记录过多")?;
    let placeholders = vec!["?"; columns.len()].join(",");
    let projection = columns.iter().map(|(column,_,_)|column.as_str()).collect::<Vec<_>>().join(",");
    let mut insert = db.prepare(&format!("INSERT INTO {name} ({projection}) VALUES ({placeholders})")).map_err(|_| "无法校验音乐备份")?;
    for row in &table.rows {
      if row.len() != columns.len() { return Err("音乐备份字段数量无效".into()); }
      let values = row.iter().zip(&columns).map(|(value, (_, kind, primary_key))| match value {
        Value::Null if !*primary_key => Ok(SqlValue::Null),
        Value::String(s) if kind == "TEXT" && s.len() <= 2 * 1024 * 1024 => Ok(SqlValue::Text(s.clone())),
        Value::Number(n) if kind == "INTEGER" => n.as_i64().map(SqlValue::Integer).ok_or("音乐备份整数无效"),
        Value::Number(n) if kind == "REAL" => n.as_f64().filter(|n| n.is_finite()).map(SqlValue::Real).ok_or("音乐备份数值无效"),
        _ => Err("音乐备份值类型无效"),
      }).collect::<Result<Vec<_>, _>>()?;
      insert.execute(params_from_iter(values)).map_err(|_| "音乐备份记录约束无效")?;
    }
  }
  Ok(())
}

/// Restore to a previously initialized, isolated, empty music domain. Never use
/// this as an in-place replacement, nor implicitly grant any media-path access.
/// The caller must keep frontend persistence and other music writers stopped.
/// Return frontend user data only after the SQL transaction has committed; an
/// eventual host must stage it, then rescan the media before activating the
/// restored private database; scan-derived local availability is not in V1.
pub(crate) fn restore_empty_backup(
  state: &MusicState,
  backup: &MusicBackup,
) -> Result<BTreeMap<String, Value>, String> {
  state.ensure_ready()?;
  if backup.payload.app_version != env!("CARGO_PKG_VERSION") {
    return Err("Unsupported application version for internal music restore".into());
  }
  validate_backup(backup)?;
  // An initialized file must already exist. Do not create a database or run
  // migrations as part of a restore attempt.
  let mut db = Connection::open_with_flags(state.db_path(), OpenFlags::SQLITE_OPEN_READ_WRITE)
    .map_err(|_| "Cannot open the isolated music restore database")?;
  db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|_| "Cannot configure restore database")?;
  db.execute_batch("PRAGMA foreign_keys=ON").map_err(|_| "Cannot enable restore database constraints")?;
  let mut scan_versions = state.scan_versions.lock().map_err(|_| "Music scan state is unavailable")?;
  let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|_| "Cannot begin music restore transaction")?;
  // Check emptiness under the same write transaction, including orphaned
  // metadata/cache records and music migration settings, not just track count.
  for name in TABLES.iter().copied().chain(["music_track_features", "music_feature_jobs", "metadata_artwork_cache"]) {
    let filter = match name {
      "music_home_pins" => " WHERE kind != 'podcastFeed'",
      "music_playlists" => " WHERE NOT (id IS 'favorites' AND kind IS 'manual' AND is_system IS 1 AND name IS ?1 AND description IS ?2 AND definition_json IS NULL)",
      _ => "",
    };
    let sql = format!("SELECT EXISTS(SELECT 1 FROM {name}{filter})");
    let occupied: bool = if name == "music_playlists" {
      tx.query_row(&sql, [super::DEFAULT_PLAYLIST_NAME, super::DEFAULT_PLAYLIST_DESCRIPTION], |row| row.get(0))
    } else { tx.query_row(&sql, [], |row| row.get(0)) }
      .map_err(|_| "Cannot verify isolated music restore database")?;
    if occupied { return Err("Music restore target contains existing music data".into()); }
  }
  let settings_exist: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM app_settings WHERE key GLOB 'music.*' OR (key='migration.music_metadata_sqlite' AND value_json IS NOT ?1))", [r#""skipped""#], |row| row.get(0))
    .map_err(|_| "Cannot verify isolated music restore settings")?;
  if settings_exist { return Err("Music restore target contains existing music settings".into()); }
  // Replace only the schema's bootstrap playlist. Never delete shared podcast
  // pins, media files, other settings or tables. Any collision aborts all writes.
  tx.execute("DELETE FROM music_playlists WHERE id='favorites'", [])
    .map_err(|_| "Cannot replace the bootstrap playlist")?;
  insert_tables(&tx, &backup.payload)?;
  for (key, value) in &backup.payload.settings {
    let raw = serde_json::to_string(value).map_err(|_| "Cannot serialize restored music setting")?;
    tx.execute("INSERT INTO app_settings(key,value_json,updated_at) VALUES (?1,?2,?3)", rusqlite::params![key,raw,backup.payload.created_at])
      .map_err(|_| "Cannot restore music settings")?;
  }
  // Check actual logical values after SQLite coercion and any local triggers,
  // before committing or releasing frontend data to the host.
  let mut remaining = ROW_LIMIT;
  for name in TABLES {
    if snapshot_table(&tx, name, &mut remaining)? != backup.payload.tables[*name] {
      return Err("Music restore read-back differs from the backup".into());
    }
  }
  let mut settings = BTreeMap::new();
  let mut query = tx.prepare("SELECT key,value_json FROM app_settings WHERE key='music.selected_playlist_id'")
    .map_err(|_| "Cannot read back restored music settings")?;
  let entries = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
    .map_err(|_| "Cannot read back restored music settings")?;
  for entry in entries {
    let (key, raw) = entry.map_err(|_| "Cannot read back restored music settings")?;
    settings.insert(key, serde_json::from_str(&raw).map_err(|_| "Restored music settings are invalid")?);
  }
  drop(query);
  if settings != backup.payload.settings {
    return Err("Music restore settings read-back differs from backup".into());
  }
  let violations: i64 = tx.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
    .map_err(|_| "Cannot verify restored database relationships")?;
  if violations != 0 { return Err("Restored database has invalid relationships".into()); }
  let frontend = backup.payload.frontend.clone();
  tx.commit().map_err(|_| "Cannot commit music restore transaction")?;
  scan_versions.clear();
  Ok(frontend)
}
pub(crate) fn read_backup(path: &Path) -> Result<MusicBackup, String> {
  let file = fs::File::open(path).map_err(|_| "音乐备份文件不可读取")?;
  if file.metadata().map_err(|_| "音乐备份文件不可读取")?.len() > LIMIT { return Err("音乐备份文件过大".into()); }
  let mut bytes = Vec::new();
  file.take(LIMIT + 1).read_to_end(&mut bytes).map_err(|_| "音乐备份文件读取失败")?;
  if bytes.len() as u64 > LIMIT { return Err("音乐备份文件过大".into()); }
  let backup: MusicBackup = serde_json::from_slice(&bytes).map_err(|_| "音乐备份格式无效")?;
  validate_backup(&backup)?;
  Ok(backup)
}

/// Publish a verified file without replacing any existing destination.
pub(crate) fn export_backup(state: &MusicState, path: &Path, frontend: BTreeMap<String, Value>) -> Result<(), String> {
  let backup = capture_backup(state, frontend)?;
  let bytes = serde_json::to_vec(&backup).map_err(|_| "音乐备份序列化失败")?;
  if bytes.len() as u64 > LIMIT { return Err("音乐备份文件过大".into()); }
  let parent = path.parent().ok_or("音乐备份目录无效")?;
  let mut owned = None;
  for attempt in 0..100 {
    let candidate = parent.join(format!(".zone-music-{}-{}-{attempt}.tmp", std::process::id(), crate::db::unix_millis()));
    match fs::OpenOptions::new().create_new(true).write(true).open(&candidate) {
      Ok(file) => { owned = Some((candidate, file)); break; }
      Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(_) => return Err("无法创建音乐备份文件".into()),
    }
  }
  let (temporary, mut file) = owned.ok_or("无法创建音乐备份文件")?;
  let result = (|| {
    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|_| "音乐备份写入失败")?;
    drop(file);
    read_backup(&temporary)?;
    // A hard link publishes atomically and fails when the target already exists.
    fs::hard_link(&temporary, path).map_err(|_| "无法保存音乐备份，请选择新的文件名和支持的本地目录")?;
    Ok(())
  })();
  let _ = fs::remove_file(temporary);
  result
}

#[cfg(test)]
#[path = "backup_tests.rs"]
mod tests;
