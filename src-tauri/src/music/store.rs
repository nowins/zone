use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::db::{open_zone_database, unix_millis};
use crate::library::{self, MusicFolder, Track};

use super::types::*;
use super::track_identity::{self,Decision};

pub(crate) fn ensure_default_playlist(db_path: &Path) -> Result<(), String> {
  let connection = open_zone_database(db_path)?;
  let now = unix_millis();
  connection
    .execute(
      "
      INSERT INTO music_playlists (
        id, name, description, kind, is_system, definition_json, created_at, updated_at
      ) VALUES (?1, ?2, ?3, 'manual', 1, NULL, ?4, ?4)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        is_system = 1
      WHERE name IS NOT excluded.name OR description IS NOT excluded.description OR is_system IS NOT 1
      ",
      params![
        DEFAULT_PLAYLIST_ID,
        DEFAULT_PLAYLIST_NAME,
        DEFAULT_PLAYLIST_DESCRIPTION,
        now
      ],
    )
    .map_err(|error| format!("无法初始化默认收藏列表：{error}"))?;
  Ok(())
}

pub(crate) fn open_music_db(state: &MusicState) -> Result<Connection, String> {
  state.ensure_ready()?;
  open_zone_database(state.db_path())
}

fn bump_library_revision(connection: &Connection) -> Result<i64, String> {
  let now = unix_millis();
  let current = get_setting::<i64>(connection, "music.library_revision")?.unwrap_or(0);
  let next = current.saturating_add(1);
  set_setting(connection, "music.library_revision", &Value::from(next))?;
  let _ = now;
  Ok(next)
}

fn set_setting(connection: &Connection, key: &str, value: &Value) -> Result<(), String> {
  let now = unix_millis();
  let value_json =
    serde_json::to_string(value).map_err(|error| format!("无法序列化设置 {key}：{error}"))?;
  connection
    .execute(
      "
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?1, ?2, ?3)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
      ",
      params![key, value_json, now],
    )
    .map_err(|error| format!("无法写入设置 {key}：{error}"))?;
  Ok(())
}

fn get_setting<T: for<'de> serde::Deserialize<'de>>(
  connection: &Connection,
  key: &str,
) -> Result<Option<T>, String> {
  let value = connection
    .query_row(
      "SELECT value_json FROM app_settings WHERE key = ?1",
      params![key],
      |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|error| format!("无法读取设置 {key}：{error}"))?;
  Ok(value.and_then(|raw| serde_json::from_str(&raw).ok()))
}

fn table_has_rows(connection: &Connection, table: &str) -> Result<bool, String> {
  let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} LIMIT 1)");
  connection
    .query_row(&sql, [], |row| row.get::<_, i64>(0))
    .map(|value| value == 1)
    .map_err(|error| format!("无法检查表 {table}：{error}"))
}

fn folder_for_path(folders: &[MusicFolder], path: &str) -> Option<String> {
  folders
    .iter()
    .filter(|folder| {
      Path::new(path).starts_with(Path::new(&folder.path))
    })
    .max_by_key(|folder| folder.path.len())
    .map(|folder| folder.path.clone())
}

pub(crate) fn track_exists(connection: &Connection, track_id: &str) -> bool {
  connection
    .query_row(
      "SELECT COUNT(*) FROM music_tracks WHERE id = ?1",
      params![track_id],
      |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(false)
}

fn upsert_folder(connection: &Connection, folder: &MusicFolder, now: i64) -> Result<(), String> {
  connection
    .execute(
      "
      INSERT INTO music_folders (path, name, added_at, last_scanned_at, enabled)
      VALUES (?1, ?2, ?3, ?3, 1)
      ON CONFLICT(path) DO UPDATE SET
        name = excluded.name,
        last_scanned_at = excluded.last_scanned_at,
        enabled = 1
      ",
      params![folder.path, folder.name, now],
    )
    .map_err(|error| format!("无法保存音乐文件夹：{error}"))?;
  Ok(())
}

fn upsert_track(
  connection: &Connection,
  track: &Track,
  folder_path: Option<&str>,
  now: i64,
) -> Result<usize, String> {
  let metadata = fs::metadata(&track.path).ok();
  write_track(&mut prepare_track_upsert(connection)?, track, folder_path, now,
    metadata.as_ref())
}

fn prepare_track_upsert(connection: &Connection) -> Result<rusqlite::Statement<'_>, String> {
  connection
    .prepare(
      "
      INSERT INTO music_tracks (
        id, path, folder_path, file_name, extension, title, artist, album, album_artist,
        track_number, disc_number, year, duration_seconds, genres_json, cover_path,
        file_mtime_ms, file_size, added_at, missing, scanned_at, raw_tags_json
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
        ?10, ?11, ?12, ?13, ?14, ?15,
        ?16, ?17, ?18, 0, ?19, NULL
      )
      ON CONFLICT(id) DO UPDATE SET
        path = excluded.path,
        folder_path = excluded.folder_path,
        file_name = excluded.file_name,
        extension = excluded.extension,
        title = excluded.title,
        artist = excluded.artist,
        album = excluded.album,
        album_artist = excluded.album_artist,
        track_number = excluded.track_number,
        disc_number = excluded.disc_number,
        year = excluded.year,
        duration_seconds = excluded.duration_seconds,
        genres_json = excluded.genres_json,
        cover_path = excluded.cover_path,
        file_mtime_ms = excluded.file_mtime_ms,
        file_size = excluded.file_size,
        added_at = COALESCE(music_tracks.added_at, excluded.added_at),
        missing = 0,
        unavailable = 0,
        scanned_at = excluded.scanned_at
      WHERE (path, folder_path, file_name, extension, title, artist, album, album_artist,
             track_number, disc_number, year, duration_seconds, genres_json, cover_path,
             file_mtime_ms, file_size, missing)
        IS NOT (excluded.path, excluded.folder_path, excluded.file_name, excluded.extension,
                excluded.title, excluded.artist, excluded.album, excluded.album_artist,
                excluded.track_number, excluded.disc_number, excluded.year, excluded.duration_seconds,
                excluded.genres_json, excluded.cover_path, excluded.file_mtime_ms, excluded.file_size, 0)
        OR unavailable != 0
        OR (added_at IS NULL AND excluded.added_at IS NOT NULL)
      "
    ).map_err(|error| format!("无法准备保存曲目：{error}"))
}

fn write_track(
  statement: &mut rusqlite::Statement<'_>,
  track: &Track,
  folder_path: Option<&str>,
  now: i64,
  metadata: Option<&fs::Metadata>,
) -> Result<usize, String> {
  let genres_json = serde_json::to_string(&track.genres)
    .map_err(|error| format!("无法序列化曲目流派：{error}"))?;
  let file_mtime_ms = metadata
    .and_then(|value| value.modified().ok())
    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis() as i64);
  let file_size = metadata.map(|value| value.len() as i64);
  statement
    .execute(
      params![
        track.id,
        track.path,
        folder_path,
        track.file_name,
        track.extension,
        track.title,
        track.artist,
        track.album,
        track.album_artist,
        track.track_number.map(|value| value as i64),
        track.disc_number.map(|value| value as i64),
        track.year.map(|value| value as i64),
        track.duration_seconds.map(|value| value as f64),
        genres_json,
        track.cover_path,
        file_mtime_ms,
        file_size,
        track.added_at.map(|value| value as i64),
        now
      ],
    )
    .map_err(|error| format!("无法保存曲目：{error}"))
}

fn replace_playlist(connection: &Connection, playlist: &PlaylistRecord, now: i64) -> Result<(), String> {
  let kind = if playlist.kind == "smart" { "smart" } else { "manual" };
  let definition_json = if kind == "smart" {
    let payload = serde_json::json!({
      "smart": playlist.smart.clone().unwrap_or(Value::Null),
      "excludedTrackIds": playlist.excluded_track_ids,
    });
    Some(serde_json::to_string(&payload).map_err(|error| format!("无法序列化智能播放列表：{error}"))?)
  } else {
    None
  };
  let is_system = i64::from(playlist.id == DEFAULT_PLAYLIST_ID);
  connection
    .execute(
      "
      INSERT INTO music_playlists (
        id, name, description, kind, is_system, definition_json, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        kind = excluded.kind,
        is_system = excluded.is_system,
        definition_json = excluded.definition_json,
        updated_at = excluded.updated_at
      ",
      params![playlist.id, playlist.name, playlist.description, kind, is_system, definition_json, now],
    )
    .map_err(|error| format!("无法保存播放列表：{error}"))?;
  connection
    .execute("DELETE FROM music_playlist_items WHERE playlist_id = ?1", params![playlist.id])
    .map_err(|error| format!("无法清理播放列表曲目：{error}"))?;
  if kind == "manual" {
    for (position, track_id) in playlist.track_ids.iter().enumerate() {
      if !track_exists(connection, track_id) {
        continue;
      }
      connection
        .execute(
          "INSERT OR IGNORE INTO music_playlist_items (playlist_id, track_id, position, added_at) VALUES (?1, ?2, ?3, ?4)",
          params![playlist.id, track_id, position as i64, now],
        )
        .map_err(|error| format!("无法保存播放列表曲目：{error}"))?;
    }
  }
  Ok(())
}

fn replace_home_pins(connection: &Connection, pins: &[HomePinRecord]) -> Result<(), String> {
  for pin in pins {
    if pin.size.as_deref().is_some_and(|v| !matches!(v, "small" | "medium" | "wide" | "large"))
      || pin.tone.as_deref().is_some_and(|v| !matches!(v, "cover" | "pink" | "teal" | "blue" | "orange" | "purple")) {
      return Err("无效的磁贴外观设置".into());
    }
  }
  connection
    .execute("DELETE FROM music_home_pins", [])
    .map_err(|error| format!("无法清理 quickplay 固定项：{error}"))?;
  for (position, pin) in pins.iter().enumerate() {
    connection
      .execute(
        "INSERT INTO music_home_pins (id, kind, target_id, position, created_at, size, live, tone) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![pin.id, pin.kind, pin.target_id, position as i64, pin.created_at, pin.size, pin.live, pin.tone],
      )
      .map_err(|error| format!("无法保存 quickplay 固定项：{error}"))?;
  }
  Ok(())
}

fn upsert_track_activity(
  connection: &Connection,
  track_id: &str,
  activity: &TrackActivityRecord,
) -> Result<(), String> {
  if !track_exists(connection, track_id) {
    return Ok(());
  }
  let now = unix_millis();
  connection
    .execute(
      "
      INSERT INTO music_track_stats (
        track_id, play_count, complete_count, skip_count, favorite,
        first_played_at, last_played_at, last_completed_at, last_skipped_at,
        total_listen_ms, updated_at
      ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, NULL, ?7, 0, ?8)
      ON CONFLICT(track_id) DO UPDATE SET
        play_count = excluded.play_count,
        complete_count = excluded.complete_count,
        skip_count = excluded.skip_count,
        first_played_at = COALESCE(music_track_stats.first_played_at, excluded.first_played_at),
        last_played_at = excluded.last_played_at,
        last_skipped_at = excluded.last_skipped_at,
        updated_at = excluded.updated_at
      ",
      params![
        track_id,
        activity.play_count,
        activity.completed_count,
        activity.skip_count,
        activity.last_played_at,
        activity.last_played_at,
        activity.last_skipped_at,
        now
      ],
    )
    .map_err(|error| format!("无法保存播放统计：{error}"))?;
  if activity.added_at > 0 {
    connection
      .execute(
        "UPDATE music_tracks SET added_at = COALESCE(added_at, ?2) WHERE id = ?1",
        params![track_id, activity.added_at],
      )
      .map_err(|error| format!("无法回填曲目加入时间：{error}"))?;
  }
  Ok(())
}

#[derive(Clone, Debug)]
struct QueueRow {
  entry: QueueEntry,
  added_at: i64,
  shuffle_position: Option<i64>,
}

fn list_queue_rows(connection: &Connection) -> Result<Vec<QueueRow>, String> {
  let mut statement = connection.prepare("SELECT entry_id,track_id,added_at,shuffle_position FROM music_queue_items ORDER BY position")
    .map_err(|e| e.to_string())?;
  let rows = statement.query_map([], |row| Ok(QueueRow {
    entry: QueueEntry { entry_id: row.get(0)?, track_id: row.get(1)? },
    added_at: row.get(2)?, shuffle_position: row.get(3)?,
  })).map_err(|e| e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
  Ok(rows)
}

fn queue_shuffle(rows: &[QueueRow]) -> Option<Vec<String>> {
  if rows.is_empty() || rows.iter().any(|row| row.shuffle_position.is_none()) { return None; }
  let mut ranked: Vec<_> = rows.iter().collect();
  ranked.sort_by_key(|row| row.shuffle_position);
  Some(ranked.into_iter().map(|row| row.entry.entry_id.clone()).collect())
}

// A track-only caller cannot identify occurrences when it edits the queue.
// Keep surviving occurrences in their prior per-track order, assign new IDs
// only for new rows, and never infer an ambiguous repeated current position.
fn legacy_queue_entries(connection: &Connection, ids: &[String], previous: &[QueueRow]) -> Result<Vec<QueueEntry>, String> {
  let mut pool = HashMap::<&str, std::collections::VecDeque<&QueueEntry>>::new();
  for row in previous { pool.entry(&row.entry.track_id).or_default().push_back(&row.entry); }
  let mut entries = Vec::new();
  for track_id in ids.iter().filter(|id| track_exists(connection,id)) {
    let entry = if let Some(entry) = pool.get_mut(track_id.as_str()).and_then(|rows| rows.pop_front()) {
      entry.clone()
    } else {
      let entry_id = connection.query_row("SELECT 'q-'||lower(hex(randomblob(16)))", [], |row|row.get(0)).map_err(|e|e.to_string())?;
      QueueEntry { entry_id, track_id: track_id.clone() }
    };
    entries.push(entry);
  }
  Ok(entries)
}

fn unique_cursor(entries: &[QueueEntry], active: Option<&str>) -> Option<String> {
  let mut matches = entries.iter().filter(|entry| Some(entry.track_id.as_str()) == active);
  let one = matches.next()?;
  if matches.next().is_some() { None } else { Some(one.entry_id.clone()) }
}

fn replace_queue_entries(connection: &Connection, previous: &[QueueRow], entries: &[QueueEntry], shuffle_order: Option<&[String]>) -> Result<(), String> {
  let mut known = HashSet::new();
  let previous_by_id: HashMap<_,_> = previous.iter().map(|row| (row.entry.entry_id.as_str(),row)).collect();
  for entry in entries {
    if entry.entry_id.is_empty() || entry.entry_id.len()>128 || !known.insert(entry.entry_id.as_str())
       || previous_by_id.get(entry.entry_id.as_str()).is_some_and(|old|old.entry.track_id!=entry.track_id) {
      return Err("Invalid or reused queue occurrence".into());
    }
  }
  if let Some(order) = shuffle_order {
    if order.len()!=entries.len() || order.iter().map(String::as_str).collect::<HashSet<_>>() != known {
      return Err("Invalid or incomplete queue shuffle permutation".into());
    }
  }
  let ranks: HashMap<&str,i64> = shuffle_order.into_iter().flatten().enumerate().map(|(rank,id)|(id.as_str(),rank as i64)).collect();
  let unchanged = previous.len()==entries.len() && previous.iter().zip(entries).all(|(old,new)|
    old.entry.entry_id == new.entry_id && old.entry.track_id == new.track_id
     && old.shuffle_position == ranks.get(new.entry_id.as_str()).copied());
  if unchanged { return Ok(()); }
  // Only new entry IDs need a catalog existence check; retained IDs already
  // hold a track FK and cannot be rebound to a different recording.
  if entries.iter().any(|entry|!previous_by_id.contains_key(entry.entry_id.as_str()) && !track_exists(connection,&entry.track_id)) {
    return Err("Unknown music track for queue occurrence".into());
  }
  // The active FK clears during replacement. The same enclosing transaction
  // restores a verified cursor below; preserve identity and insertion time.
  connection.execute("DELETE FROM music_queue_items", []).map_err(|e|e.to_string())?;
  let mut insert = connection.prepare("INSERT INTO music_queue_items(position,track_id,added_at,entry_id,shuffle_position) VALUES(?1,?2,?3,?4,?5)")
    .map_err(|e|e.to_string())?;
  let now = unix_millis();
  for (position, entry) in entries.iter().enumerate() {
    let added = previous_by_id.get(entry.entry_id.as_str()).map_or(now, |row|row.added_at);
    insert.execute(params![position as i64,entry.track_id,added,entry.entry_id,ranks.get(entry.entry_id.as_str()).copied()]).map_err(|e|e.to_string())?;
  }
  Ok(())
}

fn replace_play_history(connection: &Connection, history: Option<&[String]>) -> Result<(), String> {
  let Some(ids) = history else { return Ok(()); };
  // A restored/configured native program can carry the already durable MRU.
  // Treat identical history as no change; played_at is historical evidence,
  // not the time this playback controller was attached or reopened.
  let saved = list_id_column(connection,"SELECT track_id FROM music_play_history ORDER BY position ASC")?;
  if saved == ids { return Ok(()); }
  connection.execute("DELETE FROM music_play_history", []).map_err(|e|e.to_string())?;
  let mut statement = connection.prepare("INSERT INTO music_play_history(position,track_id,played_at) SELECT ?1,id,?3 FROM music_tracks WHERE id=?2").map_err(|e|e.to_string())?;
  let now = unix_millis();
  for (position, track_id) in ids.iter().enumerate() {
    statement.execute(params![position as i64,track_id,now]).map_err(|e|e.to_string())?;
  }
  Ok(())
}

fn position_ms(seconds: f64) -> i64 {
  (seconds.clamp(0.0, 604800.0) * 1000.0).round() as i64
}

fn upsert_playback_state(
  connection: &Connection,
  active_track_id: Option<&str>,
  active_entry_id: Option<&str>,
  volume: f64,
  shuffle: bool,
  repeat: &str,
  position_seconds: Option<f64>,
) -> Result<(), String> {
  let repeat_mode = match repeat {
    "one" | "all" | "off" => repeat,
    _ => "off",
  };
  let active = active_track_id.filter(|track_id| track_exists(connection, track_id));
  let now = unix_millis();
  connection
    .execute(
      "
      INSERT INTO music_playback_state (
        id, active_track_id, position_ms, shuffle, repeat_mode, volume, updated_at, active_queue_entry_id
      ) VALUES (1, ?1, COALESCE(?6, 0), ?2, ?3, ?4, ?5, ?7)
      ON CONFLICT(id) DO UPDATE SET
        active_track_id = excluded.active_track_id,
        position_ms = CASE WHEN music_playback_state.active_track_id IS excluded.active_track_id
          AND (music_playback_state.active_queue_entry_id IS excluded.active_queue_entry_id OR excluded.active_queue_entry_id IS NULL)
          THEN COALESCE(?6, music_playback_state.position_ms) ELSE COALESCE(?6, 0) END,
        active_queue_entry_id = excluded.active_queue_entry_id,
        shuffle = excluded.shuffle,
        repeat_mode = excluded.repeat_mode,
        volume = excluded.volume,
        updated_at = excluded.updated_at
      WHERE music_playback_state.active_track_id IS NOT excluded.active_track_id
        OR music_playback_state.active_queue_entry_id IS NOT excluded.active_queue_entry_id
        OR music_playback_state.shuffle IS NOT excluded.shuffle
        OR music_playback_state.repeat_mode IS NOT excluded.repeat_mode
        OR music_playback_state.volume IS NOT excluded.volume
        OR music_playback_state.position_ms IS NOT (CASE WHEN music_playback_state.active_track_id IS excluded.active_track_id
          AND (music_playback_state.active_queue_entry_id IS excluded.active_queue_entry_id OR excluded.active_queue_entry_id IS NULL)
          THEN COALESCE(?6, music_playback_state.position_ms) ELSE COALESCE(?6, 0) END)
      ",
      params![
        active,
        i64::from(shuffle),
        repeat_mode,
        volume.clamp(0.0, 1.0),
        now,
        position_seconds.filter(|value| value.is_finite()).map(position_ms),
        active_entry_id
      ],
    )
    .map_err(|error| format!("无法保存播放状态：{error}"))?;
  Ok(())
}

fn list_folders(connection: &Connection) -> Result<Vec<MusicFolder>, String> {
  let mut statement = connection
    .prepare(
      "
      SELECT path, name
      FROM music_folders
      WHERE enabled = 1
      ORDER BY name COLLATE NOCASE, path COLLATE NOCASE
      ",
    )
    .map_err(|error| format!("无法读取音乐文件夹：{error}"))?;
  let rows = statement
    .query_map([], |row| {
      Ok(MusicFolder {
        path: row.get(0)?,
        name: row.get(1)?,
      })
    })
    .map_err(|error| format!("无法读取音乐文件夹：{error}"))?;
  let folders = rows
    .collect::<Result<Vec<_>, _>>()
    .map_err(|error| format!("无法读取音乐文件夹：{error}"))?;
  Ok(folders)
}

fn list_tracks(connection: &Connection) -> Result<Vec<Track>, String> {
  let mut statement = connection
    .prepare(
      "
      SELECT
        id, path, file_name, title, artist, album, album_artist,
        track_number, disc_number, year, duration_seconds, genres_json,
        added_at, extension, cover_path, file_revision
      FROM music_available_tracks
      ORDER BY lower(artist), lower(album),
        COALESCE(disc_number, 2147483647),
        COALESCE(track_number, 2147483647),
        lower(title), id
      ",
    )
    .map_err(|error| format!("无法读取曲目：{error}"))?;
  let rows = statement
    .query_map([], |row| {
      let genres_json: String = row.get(11)?;
      let genres = serde_json::from_str(&genres_json).unwrap_or_default();
      Ok(Track {
        id: row.get(0)?,
        path: row.get(1)?,
        file_name: row.get(2)?,
        title: row.get(3)?,
        artist: row.get(4)?,
        album: row.get(5)?,
        album_artist: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
        track_number: row.get::<_, Option<i64>>(7)?.and_then(|value| u32::try_from(value).ok()),
        disc_number: row.get::<_, Option<i64>>(8)?.and_then(|value| u32::try_from(value).ok()),
        year: row.get::<_, Option<i64>>(9)?.and_then(|value| u32::try_from(value).ok()),
        genres,
        duration_seconds: row.get::<_, Option<f64>>(10)?.map(|value| value.round() as u64),
        added_at: row.get::<_, Option<i64>>(12)?.and_then(|value| u64::try_from(value).ok()),
        extension: row.get(13)?,
        cover_path: row.get(14)?,
        source_revision: row.get(15)?,
      })
    })
    .map_err(|error| format!("无法读取曲目：{error}"))?;
  let tracks = rows
    .collect::<Result<Vec<_>, _>>()
    .map_err(|error| format!("无法读取曲目：{error}"))?;
  Ok(tracks)
}

fn list_playlists(connection: &Connection) -> Result<Vec<PlaylistRecord>, String> {
  let mut statement = connection
    .prepare(
      "
      SELECT id, name, description, kind, definition_json
      FROM music_playlists
      ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END, name COLLATE NOCASE
      ",
    )
    .map_err(|error| format!("无法读取播放列表：{error}"))?;
  let rows = statement
    .query_map(params![DEFAULT_PLAYLIST_ID], |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, String>(2)?,
        row.get::<_, String>(3)?,
        row.get::<_, Option<String>>(4)?,
      ))
    })
    .map_err(|error| format!("无法读取播放列表：{error}"))?;

  let mut playlists = Vec::new();
  for row in rows {
    let (id, name, description, kind, definition_json) =
      row.map_err(|error| format!("无法读取播放列表：{error}"))?;
    if kind == "smart" {
      let parsed = definition_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .unwrap_or(Value::Null);
      playlists.push(PlaylistRecord {
        id,
        name,
        description,
        kind,
        track_ids: Vec::new(),
        smart: parsed.get("smart").cloned(),
        excluded_track_ids: parsed
          .get("excludedTrackIds")
          .and_then(|value| serde_json::from_value::<Vec<String>>(value.clone()).ok())
          .unwrap_or_default(),
      });
    } else {
      let mut item_statement = connection
        .prepare(
          "
          SELECT track_id
          FROM music_playlist_items
          WHERE playlist_id = ?1
          ORDER BY position ASC, added_at ASC
          ",
        )
        .map_err(|error| format!("无法读取播放列表曲目：{error}"))?;
      let track_ids = item_statement
        .query_map(params![id], |item| item.get::<_, String>(0))
        .map_err(|error| format!("无法读取播放列表曲目：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("无法读取播放列表曲目：{error}"))?;
      playlists.push(PlaylistRecord {
        id,
        name,
        description,
        kind: "manual".to_string(),
        track_ids,
        smart: None,
        excluded_track_ids: Vec::new(),
      });
    }
  }

  if !playlists.iter().any(|playlist| playlist.id == DEFAULT_PLAYLIST_ID) {
    playlists.insert(
      0,
      PlaylistRecord {
        id: DEFAULT_PLAYLIST_ID.to_string(),
        name: DEFAULT_PLAYLIST_NAME.to_string(),
        description: DEFAULT_PLAYLIST_DESCRIPTION.to_string(),
        kind: "manual".to_string(),
        track_ids: Vec::new(),
        smart: None,
        excluded_track_ids: Vec::new(),
      },
    );
  }
  Ok(playlists)
}

fn list_home_pins(connection: &Connection) -> Result<Vec<HomePinRecord>, String> {
  let mut statement = connection
    .prepare(
      "
      SELECT id, kind, target_id, created_at, size, live, tone
      FROM music_home_pins
      ORDER BY position ASC, created_at ASC
      ",
    )
    .map_err(|error| format!("无法读取 quickplay 固定项：{error}"))?;
  let pins = statement
    .query_map([], |row| {
      Ok(HomePinRecord {
        id: row.get(0)?,
        kind: row.get(1)?,
        target_id: row.get(2)?,
        created_at: row.get(3)?,
        size: row.get(4)?,
        live: row.get(5)?,
        tone: row.get(6)?,
      })
    })
    .map_err(|error| format!("无法读取 quickplay 固定项：{error}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|error| format!("无法读取 quickplay 固定项：{error}"))?;
  Ok(pins)
}

// Display-only projection for a saved track pin, not an available media
// source. A missing durable track row is distinct from an unauthorized pin.
pub(crate) fn read_pin_track_labels(state: &MusicState, track_ids: &[String]) -> Result<Vec<PinTrackLabel>, String> {
  if track_ids.len() > 12 { return Err("固定曲目名称查询最多 12 项".into()); }
  if track_ids.is_empty() { return Ok(vec![]); }
  let connection = open_music_db(state)?;
  let mut statement = connection.prepare(
    "SELECT p.target_id,t.title,t.artist FROM music_home_pins p
     LEFT JOIN music_tracks t ON t.id=p.target_id
     WHERE p.kind='track' AND p.target_id=?1"
  ).map_err(|error| format!("无法准备固定曲目名称查询：{error}"))?;
  let mut labels = Vec::new();
  let mut seen = HashSet::new();
  for id in track_ids {
    if !seen.insert(id.as_str()) { continue; }
    if let Some(label) = statement.query_row([id], |row| Ok(PinTrackLabel {
      id: row.get(0)?, title: row.get(1)?, artist: row.get(2)?,
    })).optional().map_err(|error| format!("无法读取固定曲目名称：{error}"))? {
      labels.push(label);
    }
  }
  Ok(labels)
}

fn list_track_activity(
  connection: &Connection,
) -> Result<HashMap<String, TrackActivityRecord>, String> {
  let mut statement = connection
    .prepare(
      "
      SELECT
        t.id,
        COALESCE(t.added_at, s.updated_at, 0),
        COALESCE(s.play_count, 0),
        COALESCE(s.complete_count, 0),
        COALESCE(s.skip_count, 0),
        s.last_played_at,
        s.last_skipped_at
      FROM music_tracks t
      LEFT JOIN music_track_stats s ON s.track_id = t.id
      WHERE s.track_id IS NOT NULL OR t.id IN (SELECT id FROM music_available_tracks)
      ",
    )
    .map_err(|error| format!("无法读取播放统计：{error}"))?;
  let rows = statement
    .query_map([], |row| {
      Ok((
        row.get::<_, String>(0)?,
        TrackActivityRecord {
          added_at: row.get(1)?,
          play_count: row.get(2)?,
          completed_count: row.get(3)?,
          skip_count: row.get(4)?,
          last_played_at: row.get(5)?,
          last_skipped_at: row.get(6)?,
        },
      ))
    })
    .map_err(|error| format!("无法读取播放统计：{error}"))?;
  let mut map = HashMap::new();
  for row in rows {
    let (track_id, activity) = row.map_err(|error| format!("无法读取播放统计：{error}"))?;
    map.insert(track_id, activity);
  }
  Ok(map)
}

fn list_id_column(connection: &Connection, sql: &str) -> Result<Vec<String>, String> {
  let mut statement = connection
    .prepare(sql)
    .map_err(|error| format!("无法读取列表：{error}"))?;
  let values = statement
    .query_map([], |row| row.get::<_, String>(0))
    .map_err(|error| format!("无法读取列表：{error}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|error| format!("无法读取列表：{error}"))?;
  Ok(values)
}

fn read_playback_snapshot(connection: &Connection) -> Result<MusicPlaybackSnapshot, String> {
  let row = connection
    .query_row(
      "SELECT active_track_id, shuffle, repeat_mode, volume, position_ms, active_queue_entry_id FROM music_playback_state WHERE id = 1",
      [],
      |row| {
        Ok((
          row.get::<_, Option<String>>(0)?,
          row.get::<_, i64>(1)?,
          row.get::<_, String>(2)?,
          row.get::<_, f64>(3)?,
          row.get::<_, i64>(4)?,
          row.get::<_, Option<String>>(5)?,
        ))
      },
    )
    .optional()
    .map_err(|error| format!("无法读取播放状态：{error}"))?;
  let (active_track_id, shuffle, repeat, volume, position_ms, active_queue_entry_id) =
    row.unwrap_or((None, 0, "off".to_string(), 0.8, 0, None));
  let rows = list_queue_rows(connection)?;
  Ok(MusicPlaybackSnapshot {
    active_track_id,
    active_queue_entry_id,
    position_seconds: position_ms.max(0) as f64 / 1000.0,
    queue: rows.iter().map(|row|row.entry.track_id.clone()).collect(),
    queue_entries: rows.iter().map(|row|row.entry.clone()).collect(),
    shuffle_order: queue_shuffle(&rows),
    play_history: list_id_column(
      connection,
      "SELECT track_id FROM music_play_history ORDER BY position ASC",
    )?,
    volume,
    shuffle: shuffle != 0,
    repeat,
    selected_playlist_id: get_setting::<String>(connection, "music.selected_playlist_id")?
      .or_else(|| Some(DEFAULT_PLAYLIST_ID.to_string())),
  })
}

// The webview names registered tracks, never arbitrary paths or directories.
pub(crate) fn registered_cover_paths(state: &MusicState, ids: &[String]) -> Result<HashSet<String>, String> {
  if ids.len() > 128 { return Err("单次请求的封面过多".into()); }
  let connection = open_music_db(state)?;
  let mut statement = connection.prepare(
    "SELECT cover_path FROM music_available_tracks WHERE id = ?1 AND cover_path IS NOT NULL"
  ).map_err(|error| format!("无法准备封面查询：{error}"))?;
  let mut paths = HashSet::new();
  for id in ids {
    let path: Option<String> = statement.query_row([id], |row| row.get(0)).optional()
      .map_err(|error| format!("无法读取封面：{error}"))?;
    if let Some(path) = path { paths.insert(path); }
  }
  Ok(paths)
}

pub(crate) fn load_library_snapshot(state: &MusicState) -> Result<MusicLibrarySnapshot, String> {
  let connection = open_music_db(state)?;
  let folders = list_folders(&connection)?;
  let tracks = list_tracks(&connection)?;
  Ok(MusicLibrarySnapshot {
    // Availability is a view, not proof that this is a brand-new database.
    // A library with disabled folders or missing tracks must never retry legacy import.
    has_library: table_has_rows(&connection, "music_folders")? || table_has_rows(&connection, "music_tracks")?,
    folders,
    tracks,
    playlists: list_playlists(&connection)?,
    home_pins: list_home_pins(&connection)?,
    track_activity: list_track_activity(&connection)?,
    playback: read_playback_snapshot(&connection)?,
    library_revision: get_setting::<i64>(&connection, "music.library_revision")?.unwrap_or(0),
  })
}

pub(crate) fn import_legacy_player_state(
  state: &MusicState,
  legacy: LegacyPlayerStateV1,
) -> Result<MusicLibrarySnapshot, String> {
  let mut connection = open_music_db(state)?;
  let transaction = connection
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始导入旧播放状态：{error}"))?;
  // A retained legacy source must not overwrite newer edits on a later retry,
  // including libraries that contain only playlists or podcast pins.
  if table_has_rows(&transaction, "music_tracks")?
    || get_setting::<String>(&transaction, "migration.zone_player_state_v1")?.is_some()
  {
    set_setting(
      &transaction,
      "migration.zone_player_state_v1",
      &Value::String("skipped_existing".into()),
    )?;
    transaction.commit().map_err(|error| format!("无法确认旧状态迁移：{error}"))?;
    drop(connection);
    return load_library_snapshot(state);
  }

  let now = unix_millis();

  for folder in &legacy.folders {
    upsert_folder(&transaction, folder, now)?;
  }
  for track in &legacy.tracks {
    let folder_path = folder_for_path(&legacy.folders, &track.path);
    upsert_track(&transaction, track, folder_path.as_deref(), now)?;
  }

  let mut playlists = legacy.playlists;
  if !playlists.iter().any(|playlist| playlist.id == DEFAULT_PLAYLIST_ID) {
    playlists.insert(
      0,
      PlaylistRecord {
        id: DEFAULT_PLAYLIST_ID.to_string(),
        name: DEFAULT_PLAYLIST_NAME.to_string(),
        description: DEFAULT_PLAYLIST_DESCRIPTION.to_string(),
        kind: "manual".to_string(),
        track_ids: Vec::new(),
        smart: None,
        excluded_track_ids: Vec::new(),
      },
    );
  }
  for playlist in &playlists {
    replace_playlist(&transaction, playlist, now)?;
  }
  replace_home_pins(&transaction, &legacy.home_pins)?;
  for (track_id, activity) in &legacy.track_activity {
    upsert_track_activity(&transaction, track_id, activity)?;
  }
  let prior = list_queue_rows(&transaction)?;
  let entries = legacy_queue_entries(&transaction,&legacy.queue,&prior)?;
  replace_queue_entries(&transaction,&prior,&entries,None)?;
  replace_play_history(&transaction,Some(&legacy.play_history))?;
  let cursor = unique_cursor(&entries,legacy.active_track_id.as_deref());
  upsert_playback_state(
    &transaction,
    legacy.active_track_id.as_deref(),
    cursor.as_deref(),
    legacy.volume.unwrap_or(0.8),
    legacy.shuffle.unwrap_or(false),
    legacy.repeat.as_deref().unwrap_or("off"),
    None,
  )?;
  set_setting(
    &transaction,
    "music.selected_playlist_id",
    &Value::String(
      legacy
        .selected_playlist_id
        .unwrap_or_else(|| DEFAULT_PLAYLIST_ID.to_string()),
    ),
  )?;
  if let Some(version) = legacy.library_schema_version {
    set_setting(
      &transaction,
      "music.legacy_library_schema_version",
      &Value::from(version),
    )?;
  }
  set_setting(
    &transaction,
    "migration.zone_player_state_v1",
    &Value::String("done".into()),
  )?;
  let _ = bump_library_revision(&transaction)?;
  transaction
    .commit()
    .map_err(|error| format!("无法提交旧播放状态导入：{error}"))?;
  super::request_feature_analysis();
  drop(connection);
  load_library_snapshot(state)
}

pub(crate) fn scan_and_store_library_controlled(
  state: &MusicState, folders: Vec<MusicFolder>, cancelled: &dyn Fn() -> bool, progress: &dyn Fn(usize),
) -> Result<MusicScanWriteResult, String> {
  scan_with_changes(state, folders, None, cancelled, progress)
}

fn refresh_cached_track(path: &Path, mut track: Track) -> Option<(Track, bool)> {
  if Path::new(&track.path) != path { return None; }
  if let Some(cover) = track.cover_path.as_deref().map(Path::new) {
    if cover.parent() != path.parent() {
      // A missing embedded image has to be recovered from the tags.
      return cover.is_file().then_some((track, false));
    }
  }
  let cover = library::folder_cover_path(path);
  let changed = track.cover_path != cover;
  track.cover_path = cover;
  Some((track, changed))
}

// Capture local identity where available; metadata is a conservative fallback
// on filesystems that cannot supply a reliable revision. It cannot prove an
// unchanged version, so those files always bypass the parse cache.
fn observed_file(file: &fs::File) -> Option<(Option<[u8;16]>,fs::Metadata)> {
  let metadata = file.metadata().ok()?;
  if !metadata.is_file() || metadata.len() == 0 { return None; }
  Some((crate::file_version::file_version(file), metadata))
}

fn observation_matches(before: &(Option<[u8;16]>,fs::Metadata), after: &(Option<[u8;16]>,fs::Metadata)) -> bool {
  before.0 == after.0
    && before.1.len() == after.1.len()
    && before.1.modified().ok() == after.1.modified().ok()
}

pub(crate) fn scan_with_changes(
  state: &MusicState, folders: Vec<MusicFolder>, changed_paths: Option<&[String]>,
  cancelled: &dyn Fn() -> bool, progress: &dyn Fn(usize),
) -> Result<MusicScanWriteResult, String> {
  let mut versions = state.scan_versions.lock().map_err(|_| "曲库扫描暂不可用".to_string())?;
  let mut connection = open_music_db(state)?;
  let identity_before=track_identity::load(&connection)?;
  let mut previous = HashMap::new();
  if changed_paths.is_some() && !versions.is_empty() {
    for track in list_tracks(&connection)? {
      previous.insert(library::path_hash(Path::new(&track.path)), track);
    }
  }
  let dirty = changed_paths.unwrap_or_default().iter()
    .map(|path| library::path_hash(Path::new(path))).collect::<HashSet<_>>();
  let mut next = HashMap::new();
  let mut observed = HashMap::new();
  let mut identity_observed=HashMap::new();
  let mut reused = HashSet::new();
  let mut replaced = HashSet::new();
  let mut artwork_only = HashSet::new();
  let mut parsed = 0;
  let folder_paths = folders.iter().map(|folder| folder.path.clone()).collect::<Vec<_>>();
  // Hints can force a reread, never suppress one. Always walk and open every file:
  // a dropped notification, disconnect or cancellation must not lose library state.
  let mut scan = library::scan_library_controlled(folder_paths, cancelled, progress, &mut |path, file| {
    let key = library::path_hash(path);
    let observation = observed_file(file).ok_or("音乐文件尚未写入完整")?;
    let version = observation.0;
    observed.insert(key, observation);
    if let Some(identity)=track_identity::observe(path,file){identity_observed.insert(path.to_string_lossy().into_owned(),identity);}
    if let Some(version) = version {
      next.insert(key, version);
      match versions.get(&key) {
        Some(old) if *old != version => { replaced.insert(key); }
        Some(_) if !dirty.contains(&key) => {
          if let Some((track, changed_cover)) = previous.remove(&key).and_then(|t| refresh_cached_track(path, t)) {
            if changed_cover { artwork_only.insert(key); } else { reused.insert(key); }
            return Ok(track);
          }
        }
        _ => {}
      }
    }
    parsed += 1;
    library::track_from_path(path, file)
  })?;
  for path in &scan.unavailable_paths { next.remove(&library::path_hash(path)); }
  let mut rejected_paths = scan.unavailable_paths.iter().map(|p| p.to_string_lossy().into_owned())
    .collect::<HashSet<_>>();
  // Deduplicate alternate names that canonicalize to the same actual path;
  // this is not deduplication by file object (hardlinks remain independent).
  let mut location_keys=HashSet::new();
  scan.tracks.retain(|track|location_keys.insert(identity_observed.get(&track.path).and_then(|o|o.key.clone()).unwrap_or_else(||track.path.clone())));
  let mut dirty_paths=changed_paths.unwrap_or_default().iter().cloned().collect::<HashSet<_>>();
  let dirty_keys=changed_paths.unwrap_or_default().iter().filter_map(|path|track_identity::canonical_key(Path::new(path))).collect::<HashSet<_>>();
  for track in &scan.tracks {if identity_observed.get(&track.path).and_then(|o|o.key.as_ref()).is_some_and(|key|dirty_keys.contains(key)){dirty_paths.insert(track.path.clone());}}
  let mut decisions=track_identity::decide(&identity_before,&scan.tracks,&identity_observed,&rejected_paths,&dirty_paths,
    &|path|folder_for_path(&folders,path).is_some(),cancelled)?;
  let transaction = connection
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始保存扫描结果：{error}"))?;
  if track_identity::load(&transaction)?!=identity_before{return Err("Music identity changed during scan; no changes applied".into());}
  let now = unix_millis();
  let selected = folders
    .iter()
    .map(|folder| folder.path.clone())
    .collect::<HashSet<_>>();

  let enabled = list_folders(&transaction)?.into_iter()
    .map(|folder| (folder.path, folder.name)).collect::<HashMap<_, _>>();
  let mut changed = false;
  for path in enabled.keys().filter(|path| !selected.contains(*path)) {
    transaction.execute("UPDATE music_folders SET enabled = 0 WHERE path = ?1", [path])
      .map_err(|error| format!("无法更新文件夹状态：{error}"))?;
    changed = true;
  }
  for folder in &folders {
    if enabled.get(&folder.path) != Some(&folder.name) {
      upsert_folder(&transaction, folder, now)?;
      changed = true;
    }
  }

  let folders_changed = changed;
  let has_features: bool = transaction.query_row(
    "SELECT EXISTS(SELECT 1 FROM music_track_features) OR EXISTS(SELECT 1 FROM music_feature_jobs)",
    [], |row| row.get(0),
  ).map_err(|error| format!("无法检查歌曲分析状态：{error}"))?;
  let mut scanned_ids = HashSet::new();
  let mut confirmed_paths=HashSet::new();
  let mut pending_ids=HashSet::new();
  let mut save_track = prepare_track_upsert(&transaction)?;
  for track in &mut scan.tracks {
    if cancelled() { return Err("曲库扫描已取消".into()); }
    let key = library::path_hash(Path::new(&track.path));
    // Verify the same opened object and actual path key immediately before
    // publishing the resolution in this transaction.
    let current_file=fs::File::open(&track.path).ok();
    let current=current_file.as_ref().and_then(observed_file);
    let current_identity=current_file.as_ref().and_then(|file|track_identity::observe(Path::new(&track.path),file));
    let matches=observed.get(&key).zip(current.as_ref()).is_some_and(|(before,after)|observation_matches(before,after))
      && identity_observed.get(&track.path).is_some_and(|before|Some(before)==current_identity.as_ref());
    let decision=decisions.remove(&track.path).ok_or("Music identity decision missing")?;
    if !matches {
      rejected_paths.insert(track.path.clone()); next.remove(&key); continue;
    }
    let observation=identity_observed.get(&track.path).ok_or("Music source observation missing")?;
    let mut committed_observation=observation.clone();
    let (id, evidence, origin, can_reuse)=match decision {
      Decision::Keep{old,evidence}=>{
        let can_reuse=old.id==track.id&&!old.unavailable;
        if old.revision.is_some()&&old.revision==observation.revision {
          if committed_observation.key.is_none(){committed_observation.key=old.key.clone();}
          if committed_observation.object.is_none(){committed_observation.object=old.object.clone();}
        }
        (old.id,evidence,old.origin,can_reuse)
      }
      Decision::Move{old,evidence}=>{
        // Revalidation of the old name matters too: a move is not justified
        // if another entry has reappeared there during the scan.
        let absent_or_alias=match fs::metadata(&old.path){
          Ok(_)=>track_identity::canonical_key(Path::new(&old.path))==observation.key,
          Err(error)=>error.kind()==std::io::ErrorKind::NotFound,
        };
        if !absent_or_alias{return Err("Original music location changed during move verification".into());}
        (old.id,evidence,old.origin,false)
      },
      Decision::New{detach,evidence}=>{
        if let Some(old_id)=detach {
          changed|=transaction.execute("UPDATE music_tracks SET location_claimed=0,location_key=NULL,missing=1,unavailable=0 WHERE id=?1 AND location_claimed=1",[old_id])
              .map_err(|e|e.to_string())?>0;
        }
        (track_identity::allocate_id(&transaction)?,evidence,"observed".into(),false)
      }
      Decision::Pending{ids,candidate}=>{
        // Unknown tag/reencoding/legacy conflict is not a new recording. Keep
        // incumbent claims and user data, make them unavailable until verified.
        if let ([id],Some(evidence),Some(revision),Some(_))=(ids.as_slice(),candidate.as_ref(),observation.revision.as_ref(),observation.key.as_ref()) {
          if let Some(whole)=&evidence.whole {
            // A recognizable, currently readable candidate is distinct
            // from missing, unreadable or multiply-owned files. Final
            // confirmation reopens and verifies the exact whole digest.
            if candidate_can_decode(Path::new(&track.path),observation,cancelled) {
              pending_ids.insert(id.clone());
              changed|=transaction.execute("INSERT INTO music_identity_pending(track_id,path,title,artist,revision,whole_sha256,token)
                VALUES(?1,?2,?3,?4,?5,?6,lower(hex(randomblob(16)))) ON CONFLICT(track_id) DO UPDATE SET
                path=excluded.path,title=excluded.title,artist=excluded.artist,revision=excluded.revision,whole_sha256=excluded.whole_sha256,token=excluded.token
                WHERE (path,title,artist,revision,whole_sha256) IS NOT (excluded.path,excluded.title,excluded.artist,excluded.revision,excluded.whole_sha256)",
                params![id,track.path,track.title,track.artist,revision,whole]).map_err(|e|e.to_string())?>0;
            }
          }
        }
        for id in ids {
          changed|=transaction.execute("UPDATE music_tracks SET missing=0,unavailable=1 WHERE id=?1 AND location_claimed=1 AND (missing!=0 OR unavailable!=1)",[&id]).map_err(|e|e.to_string())?>0;
          scanned_ids.insert(id);
        }
        rejected_paths.insert(track.path.clone());next.remove(&key);continue;
      }
    };
    track.id=id.clone();
    let folder_path=folder_for_path(&folders,&track.path);
    let metadata=&observed.get(&key).ok_or("音乐文件观察结果丢失")?.1;
    let written=if !folders_changed&&reused.contains(&key)&&can_reuse {false}
      else {write_track(&mut save_track,track,folder_path.as_deref(),now,Some(metadata))?>0};
    let identity_changed=track_identity::save(&transaction,&id,&committed_observation,&evidence,&origin)?;
    if has_features&&(replaced.contains(&key)||(written&&!artwork_only.contains(&key)&&!reused.contains(&key))) {
      for sql in ["DELETE FROM music_track_features WHERE track_id=?1","DELETE FROM music_feature_jobs WHERE track_id=?1"] {
        transaction.execute(sql,[&id]).map_err(|error|format!("无法更新歌曲分析状态：{error}"))?;
      }
    }
    changed|=written||identity_changed||replaced.contains(&key);
    scanned_ids.insert(id);
    confirmed_paths.insert(observation.key.clone().unwrap_or_else(||track.path.clone()));
  }
  drop(save_track);
  let pending_before=list_id_column(&transaction,"SELECT track_id FROM music_identity_pending")?;
  for id in pending_before {if !pending_ids.contains(&id) {
    changed|=transaction.execute("DELETE FROM music_identity_pending WHERE track_id=?1",[&id]).map_err(|e|e.to_string())?>0;
  }}
  // A rejected new path has no trustworthy record to insert. For an existing
  // path, only the current availability and source association change. All
  // last-known metadata, user relations and acoustic features remain intact.
  for path in &rejected_paths {
    if cancelled() { return Err("曲库扫描已取消".into()); }
    let canonical=track_identity::canonical_key(Path::new(path));
    if confirmed_paths.contains(canonical.as_deref().unwrap_or(path)){continue;}
    let folder = folder_for_path(&folders, path);
    changed |= transaction.execute(
      "UPDATE music_tracks SET missing=0, unavailable=1, folder_path=?2
       WHERE location_claimed=1 AND (path=?1 OR location_key=?3) AND (missing!=0 OR unavailable!=1 OR folder_path IS NOT ?2)",
      params![path, folder, canonical],
    ).map_err(|error| format!("无法标记暂不可用曲目：{error}"))? > 0;
    let mut owner=transaction.prepare("SELECT id FROM music_tracks WHERE location_claimed=1 AND (path=?1 OR location_key=?2)").map_err(|e|e.to_string())?;
    for row in owner.query_map(params![path,canonical],|r|r.get::<_,String>(0)).map_err(|e|e.to_string())?{scanned_ids.insert(row.map_err(|e|e.to_string())?);}
  }
  let mut existing_statement = transaction
    .prepare("SELECT id, path FROM music_tracks WHERE location_claimed=1 AND missing = 0")
    .map_err(|error| format!("无法读取已有曲目：{error}"))?;
  let existing_rows = existing_statement
    .query_map([], |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
      ))
    })
    .map_err(|error| format!("无法读取已有曲目：{error}"))?;
  let mut to_mark_missing = Vec::new();
  for row in existing_rows {
    let (id, path) = row.map_err(|error| format!("无法读取已有曲目：{error}"))?;
    if scanned_ids.contains(&id) || rejected_paths.contains(&path) {
      continue;
    }
    // Only the roots successfully scanned this time can prove absence.
    // An enabled ancestor may cover a path formerly owned by a disabled child.
    if folder_for_path(&folders, &path).is_some() {
      to_mark_missing.push(id);
    }
  }
  drop(existing_statement);
  changed |= !to_mark_missing.is_empty();
  for id in to_mark_missing {
    transaction
      .execute(
        "UPDATE music_tracks SET missing = 1, unavailable = 0, scanned_at = ?2 WHERE id = ?1",
        params![id, now],
      )
      .map_err(|error| format!("无法标记缺失曲目：{error}"))?;
  }

  if cancelled() { return Err("曲库扫描已取消".into()); }
  let library_revision = if changed {
    bump_library_revision(&transaction)?
  } else {
    get_setting(&transaction, "music.library_revision")?.unwrap_or(0)
  };
  // Use the same authoritative projection as a later restart. In particular,
  // keep persisted metadata (e.g. added_at), and the same deterministic order.
  let tracks = list_tracks(&transaction)?;
  transaction
    .commit()
    .map_err(|error| format!("无法提交扫描结果：{error}"))?;
  *versions = next;
  if changed { super::request_feature_analysis(); }

  Ok(MusicScanWriteResult {
    folders: scan.folders,
    tracks,
    skipped: scan.skipped,
    unavailable: rejected_paths.len(),
    parsed,
    library_revision,
  })
}

fn candidate_can_decode(path:&Path,expected:&track_identity::Observation,cancelled:&dyn Fn()->bool)->bool{
  let Ok(file)=super::media_source::open_read_guard(path) else{return false;};
  if track_identity::observe(path,&file).as_ref()!=Some(expected){return false;}
  validate_candidate_audio(&file,path,false,cancelled).is_ok()
}

fn validate_candidate_audio(file:&fs::File,path:&Path,complete:bool,cancelled:&dyn Fn()->bool)->Result<(),String>{
  let invalid=||"Music candidate cannot be decoded".to_string();
  match zone_playback::Stream::open_file(file.try_clone().map_err(|e|e.to_string())?,path){
    Ok(mut stream)=>{
      let mut decoded=0u64;let mut buffer=[[0f32;2];8192];
      loop {if cancelled(){return Err("Music identity resolution cancelled".into());}let n=stream.read(&mut buffer).map_err(|_|invalid())?;if n==0{break;}decoded+=n as u64;if !complete{return Ok(());}}
      if decoded==0{Err(invalid())}else{Ok(())}
    }
    Err(zone_playback::Failure::Unsupported) if path.extension().is_some_and(|e|e.eq_ignore_ascii_case("wav"))=>{
      // Zone's existing compatibility WebAudio route handles multichannel
      // PCM WAV, whereas the native stereo engine explicitly refuses >2
      // channels. Use the same installed Symphonia WAV demux/decoder directly
      // to verify that known compatibility case; never assume that a browser
      // can play an otherwise unverified file or add another container parser.
      use std::io::{Seek,SeekFrom,ErrorKind};
      use symphonia::core::{audio::SampleBuffer,formats::FormatOptions,io::MediaSourceStream,probe::Hint,codecs::DecoderOptions,errors::Error};
      let mut source=file.try_clone().map_err(|e|e.to_string())?;
      source.seek(SeekFrom::Start(0)).map_err(|e|e.to_string())?;
      let mut hint=Hint::new();hint.with_extension("wav");
      let mut format=symphonia::default::get_probe().format(&hint,MediaSourceStream::new(Box::new(source),Default::default()),&FormatOptions::default(),&Default::default()).map_err(|_|invalid())?.format;
      let track=format.default_track().ok_or_else(invalid)?;let id=track.id;
      let channels=track.codec_params.channels.map(|c|c.count()).filter(|n|(3..=8).contains(n)).ok_or_else(invalid)?;
      let expected=track.codec_params.n_frames.filter(|n|*n>0).ok_or_else(invalid)?;
      let mut decoder=symphonia::default::get_codecs().make(&track.codec_params,&DecoderOptions::default()).map_err(|_|invalid())?;
      let mut count=0u64;
      loop {
        if cancelled(){return Err("Music identity resolution cancelled".into());}
        let packet=match format.next_packet(){Ok(packet)=>packet,Err(Error::IoError(e)) if e.kind()==ErrorKind::UnexpectedEof=>break,Err(_)=>return Err(invalid())};
        if packet.track_id()!=id{continue;}
        let audio=decoder.decode(&packet).map_err(|_|invalid())?;
        if audio.frames()==0{continue;}
        let spec=*audio.spec();if spec.channels.count()!=channels||spec.rate==0||audio.capacity()>1_048_576{return Err(invalid());}
        count=count.checked_add(audio.frames() as u64).filter(|n|*n<=expected).ok_or_else(invalid)?;
        let mut samples=SampleBuffer::<f32>::new(audio.capacity() as u64,spec);samples.copy_interleaved_ref(audio);
        if !samples.samples().iter().all(|v|v.is_finite()){return Err(invalid());}
        if !complete{return Ok(());}
      }
      if count==expected{Ok(())}else{Err(invalid())}
    }
    Err(_)=>Err(invalid()),
  }
}

pub(crate) fn list_identity_conflicts(state:&MusicState)->Result<Vec<MusicIdentityConflict>,String>{
  let db=open_music_db(state)?;
  let mut query=db.prepare("SELECT p.track_id,p.token,p.path,t.title,t.artist,p.title,p.artist
    FROM music_identity_pending p JOIN music_tracks t ON t.id=p.track_id JOIN music_folders f ON f.path=t.folder_path
    WHERE t.location_claimed=1 AND t.unavailable=1 AND t.missing=0 AND f.enabled=1 ORDER BY p.path,p.track_id").map_err(|e|e.to_string())?;
  let rows=query.query_map([],|r|Ok(MusicIdentityConflict{track_id:r.get(0)?,token:r.get(1)?,path:r.get(2)?,old_title:r.get(3)?,old_artist:r.get(4)?,candidate_title:r.get(5)?,candidate_artist:r.get(6)?})).map_err(|e|e.to_string())?;
  rows.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())
}

type PendingIdentitySource=(String,String,String,String);
fn pending_identity_source(db:&Connection,id:&str)->Result<Option<PendingIdentitySource>,String>{
  db.query_row("SELECT p.path,p.revision,p.whole_sha256,p.token FROM music_identity_pending p
    JOIN music_tracks t ON t.id=p.track_id JOIN music_folders f ON f.path=t.folder_path
    WHERE p.track_id=?1 AND t.location_claimed=1 AND t.unavailable=1 AND t.missing=0 AND f.enabled=1",[id],
    |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(|e|e.to_string())
}

/// A user chooses a known current candidate, not an arbitrary path or a
/// stale scan warning. Validate the exact content again before committing any
/// durable ID, then atomically preserve the old relations or detach them.
pub(crate) fn resolve_identity_conflict(state:&MusicState,id:&str,token:&str,same_recording:bool,cancelled:&dyn Fn()->bool)->Result<String,String>{
  let stale=||"Music source has changed; refresh its pending decision".to_string();
  let mut versions=state.scan_versions.lock().map_err(|_|"Music scan state unavailable")?;
  let mut db=open_music_db(state)?;
  let candidate=pending_identity_source(&db,id)?.filter(|p|p.3==token).ok_or_else(stale)?;
  let old=track_identity::load_one(&db,id)?.ok_or_else(stale)?;
  let path=Path::new(&candidate.0);
  let folder=folder_for_path(&list_folders(&db)?,&candidate.0).ok_or_else(stale)?;
  let file=super::media_source::open_read_guard(path)?;
  let observation=track_identity::observe(path,&file).filter(|o|o.revision.as_deref()==Some(candidate.1.as_str())&&o.key.is_some()).ok_or_else(stale)?;
  let mut track=library::track_from_path(path,&file)?;
  let evidence=track_identity::read_open_evidence(file.try_clone().map_err(|e|e.to_string())?,&track.extension,&observation,cancelled)?;
  if evidence.whole.as_deref()!=Some(candidate.2.as_str()){return Err(stale());}
  // Metadata alone can accept some damaged formats; a final explicit
  // adoption requires the same native decoder to read the actual recording.
  validate_candidate_audio(&file,path,true,cancelled)?;
  let tx=db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e|e.to_string())?;
  if pending_identity_source(&tx,id)?.as_ref()!=Some(&candidate)||track_identity::load_one(&tx,id)?.as_ref()!=Some(&old)
    || folder_for_path(&list_folders(&tx)?,&candidate.0).as_deref()!=Some(folder.as_str())
    || track_identity::observe(path,&file).as_ref()!=Some(&observation)
    || super::media_source::open_read_guard(path).ok().and_then(|f|track_identity::observe(path,&f)).as_ref()!=Some(&observation)
    || cancelled(){return Err(stale());}
  let now=unix_millis();
  let resolved=if same_recording {id.to_owned()}else{
    if tx.execute("UPDATE music_tracks SET location_claimed=0,location_key=NULL,missing=1,unavailable=0 WHERE id=?1 AND location_claimed=1 AND unavailable=1",[id]).map_err(|e|e.to_string())?!=1{return Err(stale());}
    track_identity::allocate_id(&tx)?
  };
  track.id=resolved.clone();
  write_track(&mut prepare_track_upsert(&tx)?,&track,Some(&folder),now,file.metadata().ok().as_ref())?;
  // User judgment establishes a *new* baseline; it is deliberately not
  // recorded as algorithmic proof of continuity with the historical ID.
  track_identity::save(&tx,&resolved,&observation,&evidence,if same_recording{"legacy"}else{"observed"})?;
  if same_recording {
    tx.execute("INSERT INTO music_identity_confirmations(track_id,confirmed_at,whole_sha256) VALUES(?1,?2,?3)
      ON CONFLICT(track_id) DO UPDATE SET confirmed_at=excluded.confirmed_at,whole_sha256=excluded.whole_sha256",params![id,now,candidate.2]).map_err(|e|e.to_string())?;
  }
  for sql in ["DELETE FROM music_track_features WHERE track_id=?1","DELETE FROM music_feature_jobs WHERE track_id=?1"]{
    tx.execute(sql,[&resolved]).map_err(|e|e.to_string())?;
  }
  tx.execute("DELETE FROM music_identity_pending WHERE track_id=?1 AND token=?2",params![id,token]).map_err(|e|e.to_string())?;
  let _=bump_library_revision(&tx)?;
  tx.commit().map_err(|e|e.to_string())?;
  versions.remove(&library::path_hash(path));
  super::request_feature_analysis();
  Ok(resolved)
}

pub(crate) fn save_playlists(
  state: &MusicState, playlists: Vec<PlaylistRecord>, removed_ids: Option<Vec<String>>,
) -> Result<(), String> {
  let mut connection = open_music_db(state)?;
  let transaction = connection
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始保存播放列表：{error}"))?;
  let now = unix_millis();
  let keep = playlists.iter().map(|playlist| playlist.id.clone()).collect::<HashSet<_>>();
  for playlist in &playlists {
    replace_playlist(&transaction, playlist, now)?;
  }
  let removable = match removed_ids {
    Some(ids) => ids,
    None => list_id_column(&transaction, "SELECT id FROM music_playlists")?,
  };
  for id in removable {
    if id == DEFAULT_PLAYLIST_ID || keep.contains(&id) { continue; }
    transaction
      .execute("DELETE FROM music_playlists WHERE id = ?1", params![id])
      .map_err(|error| format!("无法删除播放列表：{error}"))?;
  }
  let _ = bump_library_revision(&transaction)?;
  transaction
    .commit()
    .map_err(|error| format!("无法提交播放列表：{error}"))?;
  Ok(())
}

pub(crate) fn save_home_pins(state: &MusicState, pins: Vec<HomePinRecord>) -> Result<(), String> {
  let mut connection = open_music_db(state)?;
  let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始保存磁贴：{error}"))?;
  replace_home_pins(&transaction, &pins)?;
  let _ = bump_library_revision(&transaction)?;
  transaction.commit().map_err(|error| format!("无法提交磁贴设置：{error}"))?;
  Ok(())
}

pub(crate) fn save_track_activity(
  state: &MusicState,
  activity: HashMap<String, TrackActivityRecord>,
) -> Result<(), String> {
  let mut connection = open_music_db(state)?;
  let transaction = connection
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始保存播放统计：{error}"))?;
  for (track_id, item) in &activity {
    upsert_track_activity(&transaction, track_id, item)?;
  }
  transaction
    .commit()
    .map_err(|error| format!("无法提交播放统计：{error}"))?;
  Ok(())
}

pub(crate) fn save_playback_state(
  state: &MusicState,
  playback: MusicPlaybackStateInput,
) -> Result<(), String> {
  let mut connection = open_music_db(state)?;
  if playback.position_only {
    let track_id = playback.active_track_id.ok_or("Missing active music track")?;
    let seconds = playback.position_seconds.filter(|s| s.is_finite()).ok_or("Invalid playback position")?;
    let cursor = playback.active_queue_entry_id.flatten();
    let position = position_ms(seconds);
    // An identical checkpoint is a valid no-op, but a checkpoint from a
    // different occurrence is still stale. Distinguish under one write lock.
    let transaction=connection.transaction_with_behavior(TransactionBehavior::Immediate)
      .map_err(|error|error.to_string())?;
    let saved = transaction.execute(
      "UPDATE music_playback_state SET position_ms = ?1, updated_at = ?2
       WHERE id = 1 AND active_track_id = ?3 AND active_queue_entry_id IS ?4 AND position_ms IS NOT ?1",
      params![position, unix_millis(), track_id, cursor],
    ).map_err(|error| error.to_string())?;
    if saved == 0 {
      let identical:bool=transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM music_playback_state WHERE id=1 AND active_track_id=?1 AND active_queue_entry_id IS ?2 AND position_ms IS ?3)",
        params![track_id,cursor,position], |row|row.get(0)
      ).map_err(|error|error.to_string())?;
      if !identical{return Err("Stale music playback occurrence".into());}
    }
    transaction.commit().map_err(|error|error.to_string())?;
    return Ok(());
  }
  let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| error.to_string())?;
  // Playlist UI selection is independent of native playback authority.
  let selected_only = playback.selected_playlist_id.is_some()
    && playback.active_track_id.is_none() && playback.active_queue_entry_id.is_none()
    && playback.queue.is_none() && playback.queue_entries.is_none() && playback.shuffle_order.is_none()
    && playback.position_seconds.is_none() && playback.volume.is_none() && playback.shuffle.is_none()
    && playback.repeat.is_none() && playback.play_history.is_none();
  if !selected_only {
    let prior = list_queue_rows(&transaction)?;
    let prior_state = read_playback_snapshot(&transaction)?;
    if playback.queue_entries.is_some() && playback.queue.is_some() {
      return Err("Two playback queue representations supplied".into());
    }
    let legacy = playback.queue.is_some();
    let entries = if let Some(entries) = playback.queue_entries {
      entries
    } else if let Some(ids) = playback.queue.as_deref() {
      legacy_queue_entries(&transaction,ids,&prior)?
    } else {
      prior.iter().map(|row|row.entry.clone()).collect()
    };
    let structure_changed = entries.len()!=prior.len() || entries.iter().zip(&prior)
      .any(|(entry,row)|entry.entry_id!=row.entry.entry_id || entry.track_id!=row.entry.track_id);
    let active = playback.active_track_id.as_deref().filter(|id|track_exists(&transaction,id));
    let cursor = match playback.active_queue_entry_id {
      Some(cursor) => cursor,
      None => {
        // Legacy write without a cursor can preserve a previously known
        // matching occurrence only if structure was not ambiguously edited.
        let retained = prior_state.active_queue_entry_id.clone().filter(|id|
          !(legacy && structure_changed)
          && entries.iter().any(|entry| &entry.entry_id==id && Some(entry.track_id.as_str())==active));
        retained.or_else(|| unique_cursor(&entries,active))
      }
    };
    if cursor.as_ref().is_some_and(|id| !entries.iter().any(|entry| &entry.entry_id==id && Some(entry.track_id.as_str())==active)) {
      return Err("Queue occurrence does not match the active track".into());
    }
    let shuffle = playback.shuffle.unwrap_or(prior_state.shuffle);
    let order = match playback.shuffle_order {
      Some(order) => order,
      None if !shuffle => None,
      None if !structure_changed => prior_state.shuffle_order,
      None if legacy => None, // The old caller cannot supply an exact new permutation.
      None => return Err("Queue structure changed without an actual shuffle permutation".into()),
    };
    if !shuffle && order.is_some() { return Err("Shuffle order supplied while shuffle is disabled".into()); }
    replace_queue_entries(&transaction,&prior,&entries,order.as_deref())?;
    replace_play_history(&transaction,playback.play_history.as_deref())?;
    // Capture the old position before replacement clears its FK. If the same
    // cursor remains (or the current row is explicitly removed/unbound), keep
    // the bookmark unless the caller supplied a position.
    let effective_position = playback.position_seconds.or_else(||{
      (active == prior_state.active_track_id.as_deref()
        && (cursor.is_none() || cursor == prior_state.active_queue_entry_id)).then_some(prior_state.position_seconds)
    });
    upsert_playback_state(&transaction,active,cursor.as_deref(),playback.volume.unwrap_or(prior_state.volume),
      shuffle,playback.repeat.as_deref().unwrap_or(&prior_state.repeat),effective_position)?;
    crate::db::music_queue_schema::validate_queue_occurrences(&transaction)?;
  }
  if let Some(selected) = playback.selected_playlist_id {
    set_setting(&transaction,"music.selected_playlist_id",&selected.map(Value::String).unwrap_or(Value::Null))?;
  }
  transaction.commit().map_err(|error|error.to_string())
}

pub(crate) fn clear_library(state: &MusicState) -> Result<(), String> {
  let mut connection = open_music_db(state)?;
  let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法开始清空音乐库：{error}"))?;
  transaction
    .execute_batch(
      "
      DELETE FROM music_play_history;
      DELETE FROM music_queue_items;
      DELETE FROM music_playback_state;
      DELETE FROM music_home_pins WHERE kind != 'podcastFeed';
      DELETE FROM music_playlist_items;
      DELETE FROM music_playlists WHERE id != 'favorites';
      DELETE FROM music_track_stats;
      DELETE FROM music_feature_jobs;
      DELETE FROM music_track_features;
      DELETE FROM music_tracks;
      DELETE FROM music_folders;
      ",
    )
    .map_err(|error| format!("无法清空音乐库：{error}"))?;
  let _ = bump_library_revision(&transaction)?;
  transaction.commit().map_err(|error| format!("无法提交音乐库清理：{error}"))?;
  if let Ok(mut versions) = state.scan_versions.lock() { *versions = HashMap::new(); }
  Ok(())
}


fn classify_session_outcome(
  outcome: &str,
  listened_ms: i64,
  _max_progress_ms: i64,
  duration_ms: Option<i64>,
) -> (String, bool, bool, bool) {
  let duration = duration_ms.unwrap_or(0).max(0);
  let listened = listened_ms.max(0);
  // Keep the existing duration-relative 3s/1%, 90% and 15s/20% thresholds.
  // Actual consumed media is the evidence; max reached and terminal position
  // may have changed by a seek and are never consumption.
  let effective_threshold = (duration / 100).max(3_000);
  let complete_threshold = if duration > 0 {
    ((duration as f64) * 0.9).round().max(1.) as i64
  } else {
    i64::MAX
  };
  let skip_window = if duration > 0 {
    ((duration as f64) * 0.2).round() as i64
  } else {
    15_000
  }.max(15_000);

  // The producer supplies the raw terminal event. EOF is not itself a full
  // listen (e.g. seek-to-end), and an explicit late departure may still have
  // consumed enough media. Preserve the existing DB outcome as classification.
  let terminal = match outcome {
    "completed" | "skipped" | "replaced" | "stopped" | "error" => outcome,
    _ => "stopped",
  };
  let counted_complete = duration > 0 && listened >= complete_threshold;
  let counted_skip = !counted_complete
    && matches!(terminal, "skipped" | "replaced")
    && listened >= 3_000 && listened < skip_window
    && (duration == 0 || listened < duration / 2);
  let counted_play = counted_complete || (!counted_skip && listened >= effective_threshold);
  let classified = if counted_complete {
    "completed"
  } else if counted_skip {
    "skipped"
  } else if terminal == "completed" || (terminal == "skipped" && counted_play) {
    "stopped"
  } else if terminal == "skipped" {
    "replaced"
  } else {
    terminal
  };
  (classified.into(), counted_play, counted_complete, counted_skip)
}

pub(crate) fn start_play_session(
  state: &MusicState,
  input: MusicPlaySessionStartInput,
) -> Result<(), String> {
  let connection = open_music_db(state)?;
  if !track_exists(&connection, &input.track_id) {
    return Ok(());
  }
  let now = unix_millis();
  connection
    .execute(
      "
      INSERT INTO music_play_sessions (
        id, track_id, started_at, ended_at, start_position_ms, end_position_ms,
        duration_ms, listened_ms, outcome, source, session_kind
      ) VALUES (?1, ?2, ?3, NULL, ?4, NULL, ?5, 0, 'playing', ?6, 'music')
      ON CONFLICT(id) DO NOTHING
      ",
      params![
        input.session_id,
        input.track_id,
        now,
        input.start_position_ms.unwrap_or(0).max(0),
        input.duration_ms,
        input.source.unwrap_or_else(|| "queue".to_string()),
      ],
    )
    .map_err(|error| format!("无法开始播放会话：{error}"))?;
  Ok(())
}

pub(crate) fn end_play_session(
  state: &MusicState,
  input: MusicPlaySessionEndInput,
) -> Result<MusicPlaySessionEndResult, String> {
  let mut connection = open_music_db(state)?;
  if !track_exists(&connection, &input.track_id) {
    return Ok(MusicPlaySessionEndResult {
      track_id: input.track_id,
      activity: TrackActivityRecord {
        added_at: 0,
        play_count: 0,
        completed_count: 0,
        skip_count: 0,
        last_played_at: None,
        last_skipped_at: None,
      },
      outcome: "stopped".to_string(),
      counted_play: false,
      counted_complete: false,
      counted_skip: false,
    });
  }

  let transaction = connection
    .transaction_with_behavior(TransactionBehavior::Immediate)
    .map_err(|error| format!("无法结束播放会话：{error}"))?;
  let now = unix_millis();
  let listened_ms = input.listened_ms.unwrap_or(0).max(0);
  let max_progress_ms = input
    .max_progress_ms
    .or(input.end_position_ms)
    .unwrap_or(0)
    .max(0);
  let (outcome, counted_play, counted_complete, counted_skip) = classify_session_outcome(
    &input.outcome,
    listened_ms,
    max_progress_ms,
    input.duration_ms,
  );

  // The terminal write is the receipt. A repeated end or a delayed start
  // cannot reopen it, even if the success reply was lost on page teardown.
  let applied = transaction
    .execute(
      "
      INSERT INTO music_play_sessions (
        id, track_id, started_at, ended_at, start_position_ms, end_position_ms,
        duration_ms, listened_ms, outcome, source, session_kind
      ) VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'music')
      ON CONFLICT(id) DO UPDATE SET
        ended_at = excluded.ended_at,
        end_position_ms = excluded.end_position_ms,
        duration_ms = COALESCE(excluded.duration_ms, music_play_sessions.duration_ms),
        listened_ms = excluded.listened_ms,
        outcome = excluded.outcome,
        source = COALESCE(excluded.source, music_play_sessions.source)
      WHERE music_play_sessions.ended_at IS NULL
        AND music_play_sessions.track_id = excluded.track_id
      ",
      params![
        input.session_id,
        input.track_id,
        now,
        input.start_position_ms.unwrap_or(0).max(0),
        input.end_position_ms.map(|position| position.max(0)),
        input.duration_ms,
        listened_ms,
        outcome,
        input.source.unwrap_or_else(|| "queue".to_string()),
      ],
    )
    .map_err(|error| format!("无法写入播放会话：{error}"))?;

  // Load current stats
  let current = transaction
    .query_row(
      "
      SELECT
        COALESCE(t.added_at, 0),
        COALESCE(s.play_count, 0),
        COALESCE(s.complete_count, 0),
        COALESCE(s.skip_count, 0),
        s.first_played_at,
        s.last_played_at,
        s.last_completed_at,
        s.last_skipped_at,
        COALESCE(s.total_listen_ms, 0)
      FROM music_tracks t
      LEFT JOIN music_track_stats s ON s.track_id = t.id
      WHERE t.id = ?1
      ",
      params![input.track_id],
      |row| {
        Ok((
          row.get::<_, i64>(0)?,
          row.get::<_, i64>(1)?,
          row.get::<_, i64>(2)?,
          row.get::<_, i64>(3)?,
          row.get::<_, Option<i64>>(4)?,
          row.get::<_, Option<i64>>(5)?,
          row.get::<_, Option<i64>>(6)?,
          row.get::<_, Option<i64>>(7)?,
          row.get::<_, i64>(8)?,
        ))
      },
    )
    .map_err(|error| format!("无法读取曲目统计：{error}"))?;

  let (
    added_at,
    mut play_count,
    mut complete_count,
    mut skip_count,
    first_played_at,
    mut last_played_at,
    mut last_completed_at,
    mut last_skipped_at,
    mut total_listen_ms,
  ) = current;

  if applied == 0 {
    let outcome = transaction.query_row(
      "SELECT outcome FROM music_play_sessions WHERE id = ?1 AND track_id = ?2 AND ended_at IS NOT NULL",
      params![input.session_id, input.track_id], |row| row.get::<_,String>(0)
    ).map_err(|_| "收听会话与曲目不匹配")?;
    return Ok(MusicPlaySessionEndResult {
      track_id: input.track_id,
      activity: TrackActivityRecord {
        added_at, play_count, completed_count: complete_count, skip_count, last_played_at, last_skipped_at,
      },
      outcome, counted_play: false, counted_complete: false, counted_skip: false,
    });
  }

  if counted_play {
    play_count += 1;
    last_played_at = Some(now);
  }
  if counted_complete {
    complete_count += 1;
    last_completed_at = Some(now);
    last_played_at = Some(now);
  }
  if counted_skip {
    skip_count += 1;
    last_skipped_at = Some(now);
  }
  total_listen_ms = total_listen_ms.saturating_add(listened_ms);

  transaction
    .execute(
      "
      INSERT INTO music_track_stats (
        track_id, play_count, complete_count, skip_count, favorite,
        first_played_at, last_played_at, last_completed_at, last_skipped_at,
        total_listen_ms, updated_at
      ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(track_id) DO UPDATE SET
        play_count = excluded.play_count,
        complete_count = excluded.complete_count,
        skip_count = excluded.skip_count,
        first_played_at = COALESCE(music_track_stats.first_played_at, excluded.first_played_at),
        last_played_at = excluded.last_played_at,
        last_completed_at = excluded.last_completed_at,
        last_skipped_at = excluded.last_skipped_at,
        total_listen_ms = excluded.total_listen_ms,
        updated_at = excluded.updated_at
      ",
      params![
        input.track_id,
        play_count,
        complete_count,
        skip_count,
        first_played_at.or(last_played_at),
        last_played_at,
        last_completed_at,
        last_skipped_at,
        total_listen_ms,
        now
      ],
    )
    .map_err(|error| format!("无法更新曲目统计：{error}"))?;

  transaction
    .commit()
    .map_err(|error| format!("无法提交播放会话：{error}"))?;

  Ok(MusicPlaySessionEndResult {
    track_id: input.track_id,
    activity: TrackActivityRecord {
      added_at,
      play_count,
      completed_count: complete_count,
      skip_count,
      last_played_at,
      last_skipped_at,
    },
    outcome,
    counted_play,
    counted_complete,
    counted_skip,
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::library::Track;

  /// Real PCM WAVE fixture: no stubs for file enumeration, tags or SQLite.
  fn source_consistency_wave(path: &Path, frequency: f32) {
    let samples = 16_000_u32;
    let mut bytes = Vec::new();
    bytes.extend(b"RIFF");
    bytes.extend((36 + samples * 2).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16_u32.to_le_bytes());
    bytes.extend(1_u16.to_le_bytes());
    bytes.extend(1_u16.to_le_bytes());
    bytes.extend(8_000_u32.to_le_bytes());
    bytes.extend(16_000_u32.to_le_bytes());
    bytes.extend(2_u16.to_le_bytes());
    bytes.extend(16_u16.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend((samples * 2).to_le_bytes());
    for n in 0..samples {
      let value = ((n as f32 * frequency * std::f32::consts::TAU / 8_000.0).sin() * 10_000.0) as i16;
      bytes.extend(value.to_le_bytes());
    }
    fs::write(path, bytes).unwrap();
  }

  fn source_consistency_fixture(label: &str) -> (MusicState, std::path::PathBuf, MusicFolder, MusicFolder) {
    let root = test_root(label);
    let parent = root.join("Parent");
    let child = parent.join("Child");
    fs::create_dir_all(&child).unwrap();
    let a = parent.join("A.wav");
    let b = child.join("B.wav");
    source_consistency_wave(&a, 440.0);
    source_consistency_wave(&b, 660.0);
    let parent = MusicFolder { path: parent.to_string_lossy().into(), name: "Parent".into() };
    let child = MusicFolder { path: child.to_string_lossy().into(), name: "Child".into() };
    let state = MusicState::initialize_at(&root).unwrap();
    (state, root, parent, child)
  }

  fn fixture_ids(tracks:&[Track])->(String,String){
    (tracks.iter().find(|t|t.file_name=="A.wav").unwrap().id.clone(),tracks.iter().find(|t|t.file_name=="B.wav").unwrap().id.clone())
  }
  #[test]
  fn pin_track_labels_use_retained_local_rows_and_require_saved_pins() {
    let (state, _root, parent, child) = source_consistency_fixture("offline-pin-labels");
    let scan = |folders| scan_and_store_library_controlled(&state, folders, &|| false, &|_| {}).unwrap();
    let tracks = scan(vec![parent.clone(), child.clone()]).tracks;
    let (a,b) = fixture_ids(&tracks);
    let source = tracks.iter().find(|track| track.id == a).unwrap();
    let unknown = "t-no-retained-record".to_string();
    save_home_pins(&state, serde_json::from_value(serde_json::json!([
      {"id":format!("track:{a}"),"kind":"track","targetId":a,"createdAt":1},
      {"id":format!("track:{unknown}"),"kind":"track","targetId":unknown,"createdAt":2}
    ])).unwrap()).unwrap();
    scan(vec![child.clone()]);
    let before = load_library_snapshot(&state).unwrap();
    assert!(!before.tracks.iter().any(|track| track.id == a));
    let requested = [a.clone(), b.clone(), unknown.clone(), a.clone()];
    let expected = vec![PinTrackLabel { id:a.clone(), title:Some(source.title.clone()), artist:Some(source.artist.clone()) },
      PinTrackLabel { id:unknown.clone(), title:None, artist:None }];
    assert_eq!(read_pin_track_labels(&state,&requested).unwrap(), expected);
    assert!(read_pin_track_labels(&state,&vec![a.clone();13]).is_err());
    assert_eq!(serde_json::to_value(&load_library_snapshot(&state).unwrap()).unwrap(),serde_json::to_value(&before).unwrap());
    // A physically missing file also retains its trusted metadata, without
    // making the file available or creating a replacement pin identity.
    fs::remove_file(&source.path).unwrap();
    scan(vec![parent, child]);
    assert!(!load_library_snapshot(&state).unwrap().tracks.iter().any(|track| track.id == a));
    assert_eq!(read_pin_track_labels(&state,&requested).unwrap(),expected);
    save_home_pins(&state,vec![]).unwrap();
    assert!(read_pin_track_labels(&state,&requested).unwrap().is_empty());
  }
  #[test]
  fn source_consistency_overlapping_roots_read_once_and_restart_same_tracks() {
    let (state, root, parent, child) = source_consistency_fixture("overlap");
    let scan = scan_and_store_library_controlled(&state, vec![parent.clone(), child.clone()], &|| false, &|_| {}).unwrap();
    let restart = load_library_snapshot(&MusicState::initialize_at(&root).unwrap()).unwrap();
    let ids = scan.tracks.iter().map(|t| t.id.clone()).collect::<HashSet<_>>();
    let restarted_ids = restart.tracks.iter().map(|t| t.id.clone()).collect::<HashSet<_>>();
    println!("overlap enumeration={} parsed={} unique={} restart={}", scan.tracks.len(), scan.parsed, ids.len(), restart.tracks.len());
    assert_eq!(ids.len(),2);
    assert!(ids.iter().all(|id|id.starts_with("t-")));
    assert_eq!(ids, restarted_ids);
    assert_eq!(scan.tracks.len(), 2);
    assert_eq!(scan.parsed, 2);
    assert_eq!(restart.tracks.len(), 2);
    assert!(scan.tracks.iter().all(|t| t.duration_seconds == Some(2)));
  }

  #[test]
  fn source_consistency_disable_reenable_retains_all_user_records() {
    let (state, root, parent, child) = source_consistency_fixture("disabled");
    assert!(!load_library_snapshot(&state).unwrap().has_library, "a truly new library is still eligible for legacy import");
    let scan = |folders| scan_and_store_library_controlled(&state, folders, &|| false, &|_| {}).unwrap();
    let (a,b)=fixture_ids(&scan(vec![parent.clone(),child.clone()]).tracks);
    save_track_activity(&state, serde_json::from_value(serde_json::json!({ a.clone(): {
      "addedAt": 1, "playCount": 8, "completedCount": 4, "skipCount": 0
    } })).unwrap()).unwrap();
    // Seed the actual system playlist metadata, not a fictitious renamed
    // favorites list which initialization intentionally normalizes on reopening.
    let records = |id: &str| serde_json::from_value(serde_json::json!({
      "id":id,
      "name":if id == DEFAULT_PLAYLIST_ID { DEFAULT_PLAYLIST_NAME } else { id },
      "description":if id == DEFAULT_PLAYLIST_ID { DEFAULT_PLAYLIST_DESCRIPTION } else { "" },
      "kind":"manual", "trackIds":[a.clone()]
    })).unwrap();
    save_playlists(&state, vec![records("favorites"),records("personal")], Some(vec![])).unwrap();
    save_home_pins(&state, serde_json::from_value(serde_json::json!([
      {"id":"pin","kind":"track","targetId":a.clone(),"createdAt":1}
    ])).unwrap()).unwrap();
    save_playback_state(&state, serde_json::from_value(serde_json::json!({
      "activeTrackId":a.clone(),"queue":[a.clone(),b.clone()],"playHistory":[a.clone()],"positionSeconds":1.25
    })).unwrap()).unwrap();
    let db = open_music_db(&state).unwrap();
    let first = load_library_snapshot(&state).unwrap();
    let disabled = scan(vec![child.clone()]);
    let reopened = MusicState::initialize_at(&root).unwrap();
    let hidden = load_library_snapshot(&reopened).unwrap();
    let missing: i64 = db.query_row("SELECT missing FROM music_tracks WHERE id=?1", [&a], |r| r.get(0)).unwrap();
    let count: i64 = db.query_row("SELECT COUNT(*) FROM music_tracks", [], |r| r.get(0)).unwrap();
    let plays: i64 = db.query_row("SELECT play_count FROM music_track_stats WHERE track_id=?1", [&a], |r| r.get(0)).unwrap();
    let none = scan(vec![]);
    let none_restarted = load_library_snapshot(&MusicState::initialize_at(&root).unwrap()).unwrap();
    println!("disable scan={} restart={} all-disabled scan={} restart={} rows={} missing={} plays={}", disabled.tracks.len(), hidden.tracks.len(), none.tracks.len(), none_restarted.tracks.len(), count, missing, plays);
    let restored = scan(vec![parent.clone()]);
    let again = load_library_snapshot(&MusicState::initialize_at(&root).unwrap()).unwrap();
    let owner: String = db.query_row("SELECT folder_path FROM music_tracks WHERE id=?1", [&b], |r| r.get(0)).unwrap();
    assert_eq!(disabled.tracks.len(), 1);
    assert_eq!(hidden.tracks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec![b.as_str()]);
    assert!(none.tracks.is_empty());
    assert!(none_restarted.tracks.is_empty());
    assert!(none_restarted.has_library, "all-disabled is an existing library, not a legacy migration candidate");
    assert_eq!(count, 2);
    assert_eq!(missing, 0, "disabled is not missing");
    assert_eq!(plays, 8);
    for snapshot in [&hidden, &none_restarted, &again] {
      assert_eq!(snapshot.track_activity[&a].play_count, 8);
      assert_eq!(serde_json::to_value(&snapshot.playback).unwrap(),serde_json::to_value(&first.playback).unwrap());
      assert_eq!(serde_json::to_value(&snapshot.playlists).unwrap(),serde_json::to_value(&first.playlists).unwrap());
      assert_eq!(serde_json::to_value(&snapshot.home_pins).unwrap(),serde_json::to_value(&first.home_pins).unwrap());
    }
    assert_eq!(restored.tracks.len(), 2);
    assert_eq!(again.tracks.len(), 2);
    assert_eq!(again.track_activity[&a].play_count, 8);
    assert_eq!(owner, parent.path);
  }

  #[test]
  fn source_consistency_missing_inside_selected_overlap_is_not_hidden_by_old_owner() {
    let (state, root, parent, child) = source_consistency_fixture("overlap-missing");
    let scan = |folders| scan_and_store_library_controlled(&state, folders, &|| false, &|_| {}).unwrap();
    let (_,b)=fixture_ids(&scan(vec![parent.clone(),child.clone()]).tracks);
    fs::remove_file(Path::new(&child.path).join("B.wav")).unwrap();
    let scanned = scan(vec![parent]);
    let restarted = load_library_snapshot(&MusicState::initialize_at(&root).unwrap()).unwrap();
    let db = open_music_db(&state).unwrap();
    let missing: i64 = db.query_row("SELECT missing FROM music_tracks WHERE id=?1", [&b], |r|r.get(0)).unwrap();
    println!("overlap removed file scan={} restart={} missing={}", scanned.tracks.len(), restarted.tracks.len(), missing);
    assert_eq!(scanned.tracks.len(), 1);
    assert_eq!(restarted.tracks.len(), 1);
    assert_eq!(missing, 1, "a selected ancestor can authoritatively mark a file missing");
  }

  #[test]
  fn source_consistency_disabled_source_not_recommended_or_analyzed_or_granted_cover() {
    use base64::Engine as _;
    let (state, root, parent, child) = source_consistency_fixture("projection");
    let cover = Path::new(&parent.path).join("cover.png");
    fs::write(&cover, base64::engine::general_purpose::STANDARD.decode(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfkAAAAASUVORK5CYII="
    ).unwrap()).unwrap();
    let scan = |folders| scan_and_store_library_controlled(&state, folders, &|| false, &|_| {}).unwrap();
    let (a,b)=fixture_ids(&scan(vec![parent.clone(),child.clone()]).tracks);
    let db = open_music_db(&state).unwrap();
    for id in [&a, &b] { super::super::analyze_and_store_track(&db, id).unwrap(); }
    assert_eq!(super::super::load_feature_map(&db, None).unwrap().len(), 2);
    assert_eq!(registered_cover_paths(&state, &[a.clone()]).unwrap().len(), 1);
    scan(vec![child.clone()]);
    let reopened = MusicState::initialize_at(&root).unwrap();
    let db = open_music_db(&reopened).unwrap();
    let matches = super::super::find_similar_tracks(&db, &b, 10).unwrap();
    let map = super::super::load_feature_map(&db, None).unwrap();
    let covers = registered_cover_paths(&reopened, &[a.clone()]).unwrap();
    let status = super::super::feature_status(&db).unwrap();
    let persisted: i64 = db.query_row("SELECT COUNT(*) FROM music_track_features WHERE track_id=?1", [&a], |r| r.get(0)).unwrap();
    db.execute("DELETE FROM music_track_features WHERE track_id=?1", [&a]).unwrap();
    let enqueued = super::super::enqueue_missing_feature_jobs(&db, 10).unwrap();
    println!("disabled-source projection recommendations={} feature_map={} covers={} status_total={} jobs_enqueued={} preserved_features={}", matches.len(), map.len(), covers.len(), status.total_tracks, enqueued, persisted);
    assert!(matches.is_empty());
    assert_eq!(map.len(), 1);
    assert!(map.contains_key(&b));
    assert!(covers.is_empty());
    assert_eq!(status.total_tracks, 1);
    assert_eq!(status.done, 1);
    assert_eq!(persisted, 1, "disabling must not delete valid feature data");
    assert_eq!(enqueued, 0, "disabled source must not create work");
  }

  #[test]
  fn incomplete_audio_mixed_scan_preserves_trusted_records_and_reconciles_other_files() {
    let (state, root, parent, _child) = source_consistency_fixture("incomplete-mixed");
    let path = Path::new(&parent.path).join("A.wav");
    let full = fs::read(&path).unwrap();
    let scan = || scan_with_changes(&state, vec![parent.clone()], Some(&[]), &|| false, &|_| {}).unwrap();
    let first = scan();
    let (a,b)=fixture_ids(&first.tracks);
    assert_eq!(first.tracks.len(), 2);
    save_track_activity(&state, serde_json::from_value(serde_json::json!({ a.clone(): {
      "addedAt":1, "playCount":8,"completedCount":4,"skipCount":0
    } })).unwrap()).unwrap();
    save_home_pins(&state, serde_json::from_value(serde_json::json!([
      {"id":"pin","kind":"track","targetId":a.clone(),"createdAt":1}
    ])).unwrap()).unwrap();
    save_playback_state(&state, serde_json::from_value(serde_json::json!({
      "activeTrackId":a.clone(),"queue":[a.clone(),b.clone()],"playHistory":[a.clone()],"positionSeconds":1.25
    })).unwrap()).unwrap();
    save_playlists(&state, vec![serde_json::from_value(serde_json::json!({
      "id":DEFAULT_PLAYLIST_ID,"name":DEFAULT_PLAYLIST_NAME,"description":DEFAULT_PLAYLIST_DESCRIPTION,
      "kind":"manual","trackIds":[a.clone()]
    })).unwrap()], Some(vec![])).unwrap();
    let db = open_music_db(&state).unwrap();
    super::super::analyze_and_store_track(&db,&a).unwrap();
    let before = load_library_snapshot(&state).unwrap();
    fs::write(&path, &full[..1024]).unwrap(); // RIFF/data declares 32000 PCM bytes; actual payload is truncated.
    fs::remove_file(Path::new(&parent.path).join("Child").join("B.wav")).unwrap();
    let good = Path::new(&parent.path).join("good.wav");
    source_consistency_wave(&good, 330.0);
    let mut short = fs::read(&good).unwrap();
    short.truncate(44+8000);
    let riff_len = (short.len()-8) as u32;
    short[4..8].copy_from_slice(&riff_len.to_le_bytes());
    short[40..44].copy_from_slice(&8000_u32.to_le_bytes());
    let short_path=Path::new(&parent.path).join("short.wav");
    fs::write(&short_path,short).unwrap(); // valid tagless 0.5s; UI integer duration may be absent.
    let invalid = Path::new(&parent.path).join("invalid.mp3");
    fs::write(&invalid, b"this is not an MP3 file").unwrap();
    let empty = Path::new(&parent.path).join("empty.wav");
    fs::write(&empty,b"").unwrap();
    let mut header_only=full[..44].to_vec();
    header_only[4..8].copy_from_slice(&36_u32.to_le_bytes());
    header_only[40..44].copy_from_slice(&0_u32.to_le_bytes());
    fs::write(Path::new(&parent.path).join("header-only.wav"),header_only).unwrap();
    let mixed = scan();
    let reopened = MusicState::initialize_at(&root).unwrap();
    let after = load_library_snapshot(&reopened).unwrap();
    let raw = |id: &str| db.query_row("SELECT missing,duration_seconds,file_size FROM music_tracks WHERE id=?1",
      [id], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,Option<f64>>(1)?,r.get::<_,Option<i64>>(2)?))).unwrap();
    let a_state=raw(&a);
    let b_state=raw(&b);
    let vector: bool=db.query_row("SELECT EXISTS(SELECT 1 FROM music_track_features WHERE track_id=?1)",[&a],|r|r.get(0)).unwrap();
    let row_count:i64=db.query_row("SELECT COUNT(*) FROM music_tracks",[],|r|r.get(0)).unwrap();
    println!("incomplete mixed scan={} reopen={} rows={} old={:?} removed={:?} vector={}", mixed.tracks.len(),after.tracks.len(),row_count,a_state,b_state,vector);
    assert_eq!(mixed.tracks.len(),2,"valid additions must not be blocked or corrupt entries admitted");
    assert_eq!(after.tracks.iter().map(|t| t.path.as_str()).collect::<HashSet<_>>(),
      HashSet::from([good.to_str().unwrap(),short_path.to_str().unwrap()]));
    assert_eq!(row_count,4);
    assert_eq!(a_state,(0,Some(2.0),Some(full.len() as i64)));
    assert_eq!(b_state.0,1);
    assert!(vector);
    assert_eq!(after.track_activity[&a].play_count,8);
    assert_eq!(serde_json::to_value(&before.playback).unwrap(),serde_json::to_value(&after.playback).unwrap());
    assert_eq!(serde_json::to_value(&before.playlists).unwrap(),serde_json::to_value(&after.playlists).unwrap());
    assert_eq!(serde_json::to_value(&before.home_pins).unwrap(),serde_json::to_value(&after.home_pins).unwrap());
    fs::write(&path,&full).unwrap();
    let recovered=scan();
    assert_eq!(recovered.tracks.len(),3,"persistent bad files must not block recovery");
    assert!(recovered.tracks.iter().any(|t|t.id==a));
    assert_eq!(load_library_snapshot(&state).unwrap().track_activity[&a].play_count,8);
  }

  #[test]
  fn incomplete_audio_change_after_cached_enumeration_is_not_published() {
    let (state, root, parent, _child) = source_consistency_fixture("incomplete-cache-race");
    let path=Path::new(&parent.path).join("A.wav");
    let full=fs::read(&path).unwrap();
    let first=scan_with_changes(&state,vec![parent.clone()],Some(&[]),&||false,&|_|{}).unwrap();
    let (a,b)=fixture_ids(&first.tracks);
    let did_mutate=std::cell::Cell::new(false);
    let raced=scan_with_changes(&state,vec![parent.clone()],Some(&[]),&||false,&|count|{
      if count == 2 && !did_mutate.replace(true) { fs::write(&path,&full[..1024]).unwrap(); }
    }).unwrap();
    assert!(did_mutate.get());
    let reopened=load_library_snapshot(&MusicState::initialize_at(&root).unwrap()).unwrap();
    let db=open_music_db(&state).unwrap();
    let old:(i64,Option<f64>,Option<i64>)=db.query_row("SELECT missing,duration_seconds,file_size FROM music_tracks WHERE id=?1",
      [&a],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
    println!("incomplete race scanned={} parsed={} reopened={} rev={}=>{} preserved={:?}",raced.tracks.len(),raced.parsed,reopened.tracks.len(),first.library_revision,raced.library_revision,old);
    assert_eq!(raced.tracks.len(),1);
    assert_eq!(reopened.tracks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),vec![b.as_str()]);
    assert_eq!(old,(0,Some(2.0),Some(full.len() as i64)));
    assert_eq!(raced.library_revision,first.library_revision+1);
    fs::write(&path,&full).unwrap();
    assert_eq!(scan_with_changes(&state,vec![parent],Some(&[]),&||false,&|_|{}).unwrap().tracks.len(),2);
  }

  #[test]
  #[ignore = "uses the existing QA-generated real files in ZONE_AUDIO_FIXTURES"]
  fn incomplete_audio_supported_formats_remain_scannable() {
    let fixture=std::path::PathBuf::from(std::env::var_os("ZONE_AUDIO_FIXTURES").expect("QA audio fixture directory"));
    let root=test_root("incomplete-formats");
    let state=MusicState::initialize_at(&root).unwrap();
    let dir=root.join("Music");
    fs::create_dir(&dir).unwrap();
    let files=["sample.wav","sample.mp3","sample.flac","sample.m4a","sample.aac","sample.ogg","alac.m4a"];
    for name in files { fs::copy(fixture.join(name),dir.join(name)).unwrap(); }
    let folder=MusicFolder { path:dir.to_string_lossy().into_owned(),name:"Music".into() };
    let scan=scan_and_store_library_controlled(&state,vec![folder],&||false,&|_|{}).unwrap();
    println!("valid QA formats scanned: {:?}",scan.tracks.iter().map(|t|(&t.file_name,t.duration_seconds)).collect::<Vec<_>>());
    assert_eq!(scan.tracks.len(),files.len());
  }

  #[test]
  fn incomplete_audio_schema_upgrades_existing_catalog_and_preserves_rows() {
    let db=Connection::open_in_memory().unwrap();
    crate::db::ensure_schema(&db).unwrap();
    db.execute_batch("DROP VIEW music_available_tracks;").unwrap();
    let added:i64=db.query_row("SELECT COUNT(*) FROM pragma_table_info('music_tracks') WHERE name='unavailable'",[],|r|r.get(0)).unwrap();
    if added==1 { db.execute_batch("ALTER TABLE music_tracks DROP COLUMN unavailable;").unwrap(); }
    db.execute_batch("CREATE VIEW music_available_tracks AS SELECT t.* FROM music_tracks t
      LEFT JOIN music_folders f ON f.path=t.folder_path
      WHERE t.missing=0 AND (t.folder_path IS NULL OR f.enabled=1);
      INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at)
      VALUES('old','unchanged.wav','unchanged.wav','wav','Old','artist','album',1);").unwrap();
    crate::db::ensure_schema(&db).unwrap();
    let unavailable:i64=db.query_row("SELECT unavailable FROM music_tracks WHERE id='old'",[],|r|r.get(0)).unwrap();
    assert_eq!(unavailable,0);
    assert_eq!(list_tracks(&db).unwrap().len(),1);
    db.execute("UPDATE music_tracks SET unavailable=1 WHERE id='old'",[]).unwrap();
    assert!(list_tracks(&db).unwrap().is_empty());
    assert!(track_exists(&db,"old"));
  }

  #[test]
  fn clear_is_atomic_and_preserves_podcast_pins_and_audio_files() {
    let root = test_root("atomic-clear");
    let state = MusicState::initialize_at(&root).unwrap();
    let path = root.join("track.mp3");
    fs::write(&path, b"id3").unwrap();
    let legacy = serde_json::json!({
      "tracks": [sample_track("one", &path.to_string_lossy())],
      "queue": ["one"],
      "playlists": [{ "id": "custom", "name": "测试", "description": "", "kind": "manual", "trackIds": ["one"] }],
      "homePins": [
        { "id": "track:one", "kind": "track", "targetId": "one", "createdAt": 1 },
        { "id": "podcastFeed:feed", "kind": "podcastFeed", "targetId": "feed", "createdAt": 2 }
      ]
    });
    import_legacy_player_state(&state, serde_json::from_value(legacy).unwrap()).unwrap();
    let before = load_library_snapshot(&state).unwrap();
    let connection = open_music_db(&state).unwrap();
    connection.execute_batch("CREATE TRIGGER fail_clear BEFORE DELETE ON music_tracks BEGIN SELECT RAISE(ABORT, 'injected failure'); END;").unwrap();
    assert!(clear_library(&state).is_err());
    let after = load_library_snapshot(&state).unwrap();
    assert_eq!(serde_json::to_value(&before).unwrap(), serde_json::to_value(&after).unwrap());
    connection.execute_batch("DROP TRIGGER fail_clear").unwrap();
    clear_library(&state).unwrap();
    let cleared = load_library_snapshot(&state).unwrap();
    assert!(cleared.tracks.is_empty());
    assert!(cleared.playback.queue.is_empty());
    assert_eq!(cleared.playlists.len(), 1);
    assert!(cleared.playlists[0].track_ids.is_empty());
    assert_eq!(cleared.home_pins.len(), 1);
    assert_eq!(cleared.home_pins[0].kind, "podcastFeed");
    assert!(path.exists());
  }

  #[test]
  fn retrying_empty_music_migration_preserves_newer_podcast_pins() {
    let state = MusicState::initialize_at(&test_root("retry-empty-migration")).unwrap();
    let legacy = serde_json::json!({ "homePins": [{ "id": "pin", "kind": "podcastFeed", "targetId": "feed", "createdAt": 1 }] });
    let first = import_legacy_player_state(&state, serde_json::from_value(legacy.clone()).unwrap()).unwrap();
    assert_eq!(first.home_pins.len(), 1);
    save_home_pins(&state, vec![]).unwrap();
    let retry = import_legacy_player_state(&state, serde_json::from_value(legacy).unwrap()).unwrap();
    assert!(retry.home_pins.is_empty());
  }

  #[test]
  fn home_pin_customization_round_trips_and_failed_replacement_is_atomic() {
    let root = test_root("pin-customization");
    let state = MusicState::initialize_at(&root).unwrap();
    let small: HomePinRecord = serde_json::from_value(serde_json::json!({
      "id": "track:one", "kind": "track", "targetId": "one", "createdAt": 17,
      "size": "small", "tone": "teal", "live": false
    })).unwrap();
    let legacy: HomePinRecord = serde_json::from_value(serde_json::json!({
      "id": "podcastFeed:two", "kind": "podcastFeed", "targetId": "two", "createdAt": 20
    })).unwrap();
    save_home_pins(&state, vec![legacy.clone(), small.clone()]).unwrap();
    let reopened = MusicState::initialize_at(&root).unwrap();
    let before = load_library_snapshot(&reopened).unwrap();
    assert_eq!(before.home_pins[0].id, legacy.id);
    assert_eq!(before.home_pins[0].size, None);
    assert_eq!(before.home_pins[1].size.as_deref(), Some("small"));
    assert_eq!(before.home_pins[1].tone.as_deref(), Some("teal"));
    assert_eq!(before.home_pins[1].live, Some(false));
    // A constraint failure after the first INSERT must restore the entire wall.
    assert!(save_home_pins(&state, vec![small.clone(), small.clone()]).is_err());
    let mut invalid = small.clone();
    invalid.tone = Some("invalid".into());
    assert!(save_home_pins(&state, vec![invalid]).is_err());
    let after = load_library_snapshot(&state).unwrap();
    assert_eq!(serde_json::to_value(&before.home_pins).unwrap(), serde_json::to_value(&after.home_pins).unwrap());
    assert_eq!(before.library_revision, after.library_revision);
    save_home_pins(&state, vec![small, legacy]).unwrap();
    assert_eq!(load_library_snapshot(&state).unwrap().home_pins[0].id, "track:one");
  }

  #[test]
  fn scan_reuses_only_committed_file_versions_and_revalidates_folder_covers() {
    let root = test_root("scan-reuse");
    let state = MusicState::initialize_at(&root).unwrap();
    let dir = root.join("Music");
    fs::create_dir(&dir).unwrap();
    for i in 0..12 { source_consistency_wave(&dir.join(format!("{i}.wav")), 440.0 + i as f32); }
    let folder = MusicFolder { path: dir.to_string_lossy().into(), name: "音乐".into() };
    let scan = |paths: &[String]| scan_with_changes(&state, vec![folder.clone()], Some(paths), &|| false, &|_| {}).unwrap();
    let first = scan(&[]);
    assert_eq!(first.parsed, 12);
    let file = dir.join("4.wav");
    if crate::file_version::file_version(&fs::File::open(&file).unwrap()).is_none() {
      assert_eq!(scan(&[]).parsed, 12);
      return;
    }
    let second = scan(&[]);
    assert_eq!(second.parsed, 0);
    assert_eq!(second.library_revision, first.library_revision);
    assert_eq!(serde_json::to_value(&first.tracks).unwrap(), serde_json::to_value(&second.tracks).unwrap());
    let hint = file.to_string_lossy().to_string();
    assert_eq!(scan(&[hint.clone(), hint]).parsed, 1, "an explicit hint forces one parse");
    let db = open_music_db(&state).unwrap();
    let id=first.tracks.iter().find(|t|Path::new(&t.path)==file).unwrap().id.clone();
    crate::music::analyze_and_store_track(&db, &id).unwrap();
    let has_vector = || db.query_row("SELECT EXISTS(SELECT 1 FROM music_track_features WHERE track_id = ?1)",
      [&id], |row| row.get::<_, bool>(0)).unwrap();
    let cover = dir.join("cover.png");
    fs::write(&cover, b"image").unwrap();
    let art = scan(&[]);
    assert_eq!(art.parsed, 0);
    assert!(art.tracks.iter().all(|t| t.cover_path.as_deref() == cover.to_str()));
    fs::remove_file(&cover).unwrap();
    let no_art = scan(&[]);
    assert!(no_art.tracks.iter().all(|t| t.cover_path.is_none()));
    assert!(has_vector(), "art changes should not discard the PCM results");

    let modified = file.metadata().unwrap().modified().unwrap();
    fs::remove_file(&file).unwrap();
    source_consistency_wave(&file, 660.0);
    fs::File::options().write(true).open(&file).unwrap().set_modified(modified).unwrap();
    db.execute_batch("CREATE TRIGGER fail_scan BEFORE UPDATE ON app_settings BEGIN SELECT RAISE(ABORT,'rollback'); END;").unwrap();
    let failed = scan_with_changes(&state, vec![folder.clone()], Some(&[]), &|| false, &|_| {});
    assert!(failed.is_err());
    assert!(has_vector());
    db.execute_batch("DROP TRIGGER fail_scan").unwrap();
    let replaced = scan(&[]);
    assert_eq!(replaced.parsed, 1, "same length and mtime, but new file identity");
    assert_eq!(replaced.library_revision, no_art.library_revision + 1);
    assert!(has_vector(), "historical recording retains its own analysis");
    let new_id=replaced.tracks.iter().find(|t|Path::new(&t.path)==file).unwrap().id.clone();
    assert_ne!(new_id,id);
    let fresh_vector:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM music_track_features WHERE track_id=?1)",[&new_id],|r|r.get(0)).unwrap();
    assert!(!fresh_vector,"new recording never inherits analysis");
    assert_eq!(scan(&[]).parsed, 0);
    let full = scan_and_store_library_controlled(&state, vec![folder.clone()], &|| false, &|_| {}).unwrap();
    assert_eq!(full.parsed, 12);
    assert_eq!(full.library_revision, replaced.library_revision);
    fs::rename(&file, dir.join("renamed.wav")).unwrap();
    let renamed = scan(&[]);
    assert_eq!(renamed.parsed, 1);
    assert!(renamed.tracks.iter().all(|track| track.id != id));
    #[cfg(windows)]
    assert!(renamed.tracks.iter().any(|track|track.file_name=="renamed.wav"&&track.id==new_id));
    assert_eq!(renamed.tracks.len(), 12);
  }

  #[test]
  fn full_reconciliation_does_not_rewrite_unchanged_rows_or_advance_the_revision() {
    let root = test_root("scan-noop");
    let state = MusicState::initialize_at(&root).unwrap();
    let dir = root.join("Music");
    fs::create_dir(&dir).unwrap();
    for i in 0..30 { source_consistency_wave(&dir.join(format!("{i}.wav")), 440.0 + i as f32); }
    let folder = MusicFolder { path: dir.to_string_lossy().into(), name: "音乐".into() };
    let scan = || scan_and_store_library_controlled(&state, vec![folder.clone()], &|| false, &|_| {}).unwrap();
    let first = scan();
    let db = open_music_db(&state).unwrap();
    db.execute_batch("CREATE TABLE changes(id TEXT);
      CREATE TRIGGER count_updates AFTER UPDATE ON music_tracks BEGIN INSERT INTO changes VALUES(NEW.id); END;
      CREATE TRIGGER count_folders AFTER UPDATE ON music_folders BEGIN INSERT INTO changes VALUES(NEW.path); END;").unwrap();
    let changes = || db.query_row("SELECT COUNT(*) FROM changes", [], |row| row.get::<_, i64>(0)).unwrap();
    let again = scan();
    assert_eq!(changes(), 0);
    assert_eq!(again.library_revision, first.library_revision);
    assert_eq!(serde_json::to_value(&first.tracks).unwrap(), serde_json::to_value(&again.tracks).unwrap());
    let changed = dir.join("12.wav");
    source_consistency_wave(&changed, 720.0);
    let update = scan();
    assert_eq!(changes(), 2,"old claim released and new identity observed");
    assert_eq!(update.library_revision, first.library_revision + 1);
    fs::remove_file(&changed).unwrap();
    let deleted = scan();
    assert_eq!(deleted.tracks.len(), 29);
    assert_eq!(scan().library_revision, deleted.library_revision);
    assert_eq!(changes(), 3, "the new missing row is marked only once");
  }

  #[test]
  fn cancellation_after_scanning_rolls_back_folder_and_revision_changes() {
    let root = test_root("cancel-scan");
    let state = MusicState::initialize_at(&root).unwrap();
    let folder = MusicFolder { path: root.to_string_lossy().to_string(), name: "Original".into() };
    scan_and_store_library_controlled(&state, vec![folder], &|| false, &|_| {}).unwrap();
    let before = load_library_snapshot(&state).unwrap();
    let cancelled = std::cell::Cell::new(false);
    let result = scan_and_store_library_controlled(&state, vec![], &|| cancelled.get(), &|_| cancelled.set(true));
    assert!(result.unwrap_err().contains("取消"));
    let after = load_library_snapshot(&state).unwrap();
    assert_eq!(after.folders.len(), 1);
    assert_eq!(after.folders[0].name, before.folders[0].name);
    assert_eq!(after.library_revision, before.library_revision);
  }

  fn test_root(name: &str) -> std::path::PathBuf {
    let directory = std::env::temp_dir().join(format!(
      "zone-music-{}-{}-{}",
      name,
      std::process::id(),
      unix_millis()
    ));
    fs::create_dir_all(&directory).expect("create test root");
    directory
  }

  #[test]
  fn unavailable_scan_keeps_the_snapshot_and_reconnection_preserves_activity() {
    let root = test_root("offline-scan");
    let state = MusicState::initialize_at(&root).unwrap();
    let dir = root.join("Music");
    fs::create_dir(&dir).unwrap();
    let file = dir.join("one.wav");
    source_consistency_wave(&file, 440.0);
    let folder = MusicFolder { path: dir.to_string_lossy().into(), name: "音乐".into() };
    let first = scan_and_store_library_controlled(&state, vec![folder.clone()], &|| false, &|_| {}).unwrap();
    let id = first.tracks[0].id.clone();
    save_track_activity(&state, serde_json::from_value(serde_json::json!({ id.clone(): {
      "addedAt": 1, "playCount": 7, "completedCount": 5, "skipCount": 0
    } })).unwrap()).unwrap();
    save_home_pins(&state, serde_json::from_value(serde_json::json!([
      { "id": "pin", "kind": "track", "targetId": id, "createdAt": 1 }
    ])).unwrap()).unwrap();
    let before = load_library_snapshot(&state).unwrap();
    fs::rename(&dir, root.join("Offline")).unwrap();
    assert!(scan_and_store_library_controlled(&state, vec![folder.clone()], &|| false, &|_| {}).unwrap_err().contains("已保留"));
    assert_eq!(serde_json::to_value(&before).unwrap(), serde_json::to_value(load_library_snapshot(&state).unwrap()).unwrap());
    fs::rename(root.join("Offline"), &dir).unwrap();
    let invalid = MusicFolder { path: root.join("Missing").to_string_lossy().into(), name: "离线".into() };
    source_consistency_wave(&dir.join("two.wav"), 660.0);
    assert!(scan_and_store_library_controlled(&state, vec![folder.clone(), invalid], &|| false, &|_| {}).is_err());
    assert_eq!(serde_json::to_value(&before).unwrap(), serde_json::to_value(load_library_snapshot(&state).unwrap()).unwrap());
    scan_and_store_library_controlled(&state, vec![folder.clone()], &|| false, &|_| {}).unwrap();
    assert_eq!(load_library_snapshot(&state).unwrap().track_activity[&id].play_count, 7);
    fs::remove_file(&file).unwrap();
    fs::remove_file(dir.join("two.wav")).unwrap();
    let empty = scan_and_store_library_controlled(&state, vec![folder], &|| false, &|_| {}).unwrap();
    assert!(empty.tracks.is_empty(), "a successfully scanned empty directory is authoritative");
  }

  fn sample_track(id: &str, path: &str) -> Track {
    Track {
      id: id.to_string(),
      path: path.to_string(),
      file_name: format!("{id}.mp3"),
      title: id.to_string(),
      artist: "Artist".to_string(),
      album: "Album".to_string(),
      album_artist: "Artist".to_string(),
      track_number: Some(1),
      disc_number: Some(1),
      year: Some(2024),
      genres: vec!["Pop".to_string()],
      duration_seconds: Some(200),
      added_at: Some(1_700_000_000_000),
      extension: "mp3".to_string(),
      cover_path: None,
      source_revision: None,
    }
  }

  #[test]
  fn cover_grants_require_registered_present_tracks_and_are_bounded() {
    let state = MusicState::initialize_at(&test_root("cover-grants")).unwrap();
    let db = open_music_db(&state).unwrap();
    for id in ["one", "two", "gone"] {
      let mut track = sample_track(id, &format!("{id}.wav"));
      track.cover_path = Some(if id == "gone" { "gone.png" } else { "album.jpg" }.into());
      upsert_track(&db, &track, None, 1).unwrap();
    }
    db.execute("UPDATE music_tracks SET missing=1 WHERE id='gone'", []).unwrap();
    let ids = ["one", "two", "gone", "C:/files/other.jpg"].map(String::from);
    assert_eq!(registered_cover_paths(&state, &ids).unwrap(), HashSet::from(["album.jpg".into()]));
    assert!(registered_cover_paths(&state, &vec!["one".into(); 129]).is_err());
    clear_library(&state).unwrap();
    assert!(registered_cover_paths(&state, &ids).unwrap().is_empty());
  }

  #[test]
  fn playlist_edits_do_not_replace_unrelated_memberships() {
    let state = MusicState::initialize_at(&test_root("playlist-patches")).unwrap();
    let db = open_music_db(&state).unwrap();
    upsert_track(&db, &sample_track("one", "one.wav"), None, 1).unwrap();
    let list = |id: &str| serde_json::from_value(serde_json::json!({
      "id":id,"name":id,"kind":"manual","description":"","trackIds":["one"]
    })).unwrap();
    save_playlists(&state, vec![list("a"), list("b")], Some(vec![])).unwrap();
    db.execute_batch("CREATE TRIGGER protect_items BEFORE DELETE ON music_playlist_items
      WHEN old.playlist_id = 'a' BEGIN SELECT RAISE(ABORT, 'untouched list'); END;").unwrap();
    save_playlists(&state, vec![list("c")], Some(vec!["b".into(), "favorites".into()])).unwrap();
    let saved = list_playlists(&db).unwrap();
    assert_eq!(saved.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["favorites","a","c"]);
    assert_eq!(saved[1].track_ids, ["one"]);
    assert!(save_playlists(&state, vec![list("a")], Some(vec!["c".into()])).is_err());
    assert_eq!(list_playlists(&db).unwrap().len(), 3);
    ensure_default_playlist(state.db_path()).unwrap();
  }

  #[test]
  fn checkpoints_preserve_order_and_reject_stale_positions() {
    let root = test_root("playback-patches");
    let state = MusicState::initialize_at(&root).unwrap();
    let db = open_music_db(&state).unwrap();
    for id in ["one", "two"] {
      upsert_track(&db, &sample_track(id, &format!("{id}.wav")), None, 1).unwrap();
    }
    let save = |value| save_playback_state(&state, serde_json::from_value(value).unwrap());
    save(serde_json::json!({"activeTrackId":"one", "volume":0.25, "shuffle":true,
      "queue":["one","two","one"], "playHistory":["one"]})).unwrap();
    db.execute_batch("CREATE TRIGGER untouched_queue BEFORE DELETE ON music_queue_items
      BEGIN SELECT RAISE(ABORT, 'queue rewritten'); END;").unwrap();
    save(serde_json::json!({"activeTrackId":"one","positionSeconds":5.123,"positionOnly":true})).unwrap();
    let restored = read_playback_snapshot(&db).unwrap();
    assert_eq!(restored.position_seconds, 5.123);
    assert!(restored.shuffle);
    assert_eq!(restored.volume, 0.25);
    assert_eq!(restored.queue, ["one", "two", "one"]);
    assert_eq!(restored.play_history, ["one"]);
    save(serde_json::json!({"activeTrackId":"two", "playHistory":["two","one"]})).unwrap();
    assert!(save(serde_json::json!({"activeTrackId":"one","positionSeconds":10,"positionOnly":true})).is_err());
    assert_eq!(read_playback_snapshot(&db).unwrap().position_seconds, 0.0);
    assert!(save(serde_json::json!({"activeTrackId":"one", "queue":[], "playHistory":[]})).is_err());
    assert_eq!(read_playback_snapshot(&db).unwrap().play_history, ["two","one"]);
    db.execute_batch("DROP TRIGGER untouched_queue").unwrap();
    save(serde_json::json!({"activeTrackId":"two","queue":[]})).unwrap();
    let restored = read_playback_snapshot(&db).unwrap();
    assert!(restored.queue.is_empty());
    assert_eq!(restored.play_history, ["two","one"]);
    clear_library(&state).unwrap();
    assert!(save(serde_json::json!({"activeTrackId":"two","positionSeconds":12,"positionOnly":true})).is_err());
    assert_eq!(read_playback_snapshot(&db).unwrap().active_track_id, None);
  }

  #[test]
  fn distinct_occurrences_restore_shuffle_cursor_and_reject_late_checkpoint_or_invalid_structure() {
    let root = test_root("occurrence-state");
    let state = MusicState::initialize_at(&root).unwrap();
    let db = open_music_db(&state).unwrap();
    for id in ["A","B","C","D"] { upsert_track(&db,&sample_track(id,&format!("{id}.wav")),None,1).unwrap(); }
    let save = |value| save_playback_state(&state,serde_json::from_value(value).unwrap());
    let queue = serde_json::json!([
      {"entryId":"A1","trackId":"A"},{"entryId":"B1","trackId":"B"},
      {"entryId":"A2","trackId":"A"},{"entryId":"C1","trackId":"C"}]);
    save(serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A1","queueEntries":queue,
      "shuffle":true,"shuffleOrder":["C1","A2","A1","B1"],"positionSeconds":4.0})).unwrap();
    db.execute("UPDATE music_queue_items SET added_at=10*position+5",[]).unwrap();
    save(serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A2","positionSeconds":1.25})).unwrap();
    assert!(save(serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A1","positionOnly":true,"positionSeconds":73})).is_err());
    assert!(save(serde_json::json!({"activeTrackId":"A","positionOnly":true,"positionSeconds":73})).is_err());
    let saved = read_playback_snapshot(&db).unwrap();
    assert_eq!(saved.active_queue_entry_id.as_deref(),Some("A2"));
    assert_eq!(saved.position_seconds,1.25);
    assert_eq!(saved.queue,["A","B","A","C"]);
    assert_eq!(saved.shuffle_order.unwrap(),["C1","A2","A1","B1"]);
    let before = serde_json::to_value(read_playback_snapshot(&db).unwrap()).unwrap();
    for invalid in [
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"B1"}),
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"missing"}),
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A2","shuffleOrder":["A1","A1","B1","C1"]}),
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A2","shuffleOrder":["A1","A2","B1"]}),
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":null,"shuffleOrder":["A1","A2","B1","unknown"]}),
      serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A2","queueEntries":[{"entryId":"A1","trackId":"B"}],"shuffleOrder":null}),
    ] {
      assert!(save(invalid).is_err());
      assert_eq!(serde_json::to_value(read_playback_snapshot(&db).unwrap()).unwrap(),before);
    }
    save(serde_json::json!({"selectedPlaylistId":"custom"})).unwrap();
    let after=read_playback_snapshot(&db).unwrap();
    assert_eq!(after.active_queue_entry_id.as_deref(),Some("A2")); assert_eq!(after.position_seconds,1.25);
    assert_eq!(after.selected_playlist_id.as_deref(),Some("custom"));
    // A nullable preference still has no authority over native playback.
    save(serde_json::json!({"selectedPlaylistId":null})).unwrap();
    let cleared=read_playback_snapshot(&db).unwrap();
    assert_eq!(cleared.active_queue_entry_id.as_deref(),Some("A2"));
    assert_eq!(cleared.position_seconds,1.25);
    assert_eq!(cleared.shuffle_order,after.shuffle_order);
    assert_eq!(cleared.selected_playlist_id.as_deref(),Some(DEFAULT_PLAYLIST_ID));
    let reordered=serde_json::json!([
      {"entryId":"A2","trackId":"A"},{"entryId":"B1","trackId":"B"},
      {"entryId":"A1","trackId":"A"},{"entryId":"C1","trackId":"C"},{"entryId":"D1","trackId":"D"}]);
    save(serde_json::json!({"activeTrackId":"A","activeQueueEntryId":"A2","queueEntries":reordered,
      "shuffle":true,"shuffleOrder":["C1","A2","A1","B1","D1"]})).unwrap();
    assert_eq!(db.query_row::<i64,_,_>("SELECT added_at FROM music_queue_items WHERE entry_id='A2'",[],|r|r.get(0)).unwrap(),25);
    assert_eq!(read_playback_snapshot(&db).unwrap().position_seconds,1.25);
    drop(db);
    let reopened = MusicState::initialize_at(&root).unwrap();
    let snapshot=read_playback_snapshot(&open_music_db(&reopened).unwrap()).unwrap();
    assert_eq!(snapshot.active_queue_entry_id.as_deref(),Some("A2"));
    assert_eq!(snapshot.shuffle_order.unwrap(),["C1","A2","A1","B1","D1"]);
    assert_eq!(snapshot.position_seconds,1.25);
    save(serde_json::json!({"activeTrackId":"A","activeQueueEntryId":null,"shuffle":false,"shuffleOrder":null})).unwrap();
    let unbound=read_playback_snapshot(&open_music_db(&reopened).unwrap()).unwrap();
    assert!(unbound.active_queue_entry_id.is_none() && unbound.shuffle_order.is_none());
    assert_eq!(unbound.position_seconds,1.25);
  }

  #[test]
  fn playback_position_round_trips_and_resets_for_a_different_track() {
    let root = test_root("resume-position");
    let state = MusicState::initialize_at(&root).unwrap();
    let connection = open_music_db(&state).unwrap();
    upsert_track(&connection, &sample_track("one", "one.mp3"), None, 1).unwrap();
    upsert_track(&connection, &sample_track("two", "two.mp3"), None, 1).unwrap();
    upsert_playback_state(&connection, Some("one"), None, 0.5, false, "off", Some(42.125)).unwrap();
    assert_eq!(read_playback_snapshot(&connection).unwrap().position_seconds, 42.125);
    upsert_playback_state(&connection, Some("one"), None, 0.7, false, "off", None).unwrap();
    assert_eq!(read_playback_snapshot(&connection).unwrap().position_seconds, 42.125);
    upsert_playback_state(&connection, Some("two"), None, 0.7, false, "off", None).unwrap();
    assert_eq!(read_playback_snapshot(&connection).unwrap().position_seconds, 0.0);
    upsert_playback_state(&connection, Some("two"), None, 0.7, false, "off", Some(-30.0)).unwrap();
    assert_eq!(read_playback_snapshot(&connection).unwrap().position_seconds, 0.0);
  }

  #[test]
  fn late_start_and_duplicate_end_never_reopen_or_double_count_a_session() {
    let root = test_root("session-replay");
    let state = MusicState::initialize_at(&root).unwrap();
    let path = root.join("track.mp3");
    fs::write(&path, b"id3").unwrap();
    let legacy = serde_json::json!({"tracks": [sample_track("one", &path.to_string_lossy())]});
    import_legacy_player_state(&state, serde_json::from_value(legacy).unwrap()).unwrap();
    let end = || end_play_session(&state, serde_json::from_value(serde_json::json!({
      "sessionId":"replay", "trackId":"one", "durationMs":120000, "listenedMs":120000,
      "endPositionMs":120000, "outcome":"completed"
    })).unwrap()).unwrap();
    assert!(end().counted_complete);
    assert_eq!(end().activity.completed_count, 1);
    start_play_session(&state, serde_json::from_value(serde_json::json!({
      "sessionId":"replay", "trackId":"one"
    })).unwrap()).unwrap();
    let db = open_music_db(&state).unwrap();
    let result: (String, i64, i64, i64) = db.query_row(
      "SELECT outcome,play_count,complete_count,total_listen_ms FROM music_play_sessions
       JOIN music_track_stats USING(track_id) WHERE id='replay' AND ended_at IS NOT NULL", [],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap();
    assert_eq!(result, ("completed".into(), 1, 1, 120000));
  }

  #[test]
  fn seek_position_does_not_establish_music_consumption() {
    // This is the actual 85s/3.3s original audit input; max position alone
    // cannot constitute an effective or completed listen.
    assert_eq!(classify_session_outcome("skipped", 3300, 78740, Some(85000)),
      ("skipped".into(), false, false, true));
    // Even actual EOF following a seek is distinct from 90% consumption.
    assert_eq!(classify_session_outcome("completed", 600, 85000, Some(85000)),
      ("stopped".into(), false, false, false));
    assert_eq!(classify_session_outcome("error", 300, 85000, Some(85000)),
      ("error".into(), false, false, false));
    assert_eq!(classify_session_outcome("stopped", 0, 78000, Some(85000)),
      ("stopped".into(), false, false, false));
    // Genuine complete, short naturally ending media, direct early skip,
    // and meaningful partly consumed tracks retain explicit semantics.
    assert_eq!(classify_session_outcome("completed", 85000, 85000, Some(85000)),
      ("completed".into(), true, true, false));
    assert_eq!(classify_session_outcome("completed", 1800, 1800, Some(1800)),
      ("completed".into(), true, true, false));
    assert_eq!(classify_session_outcome("skipped", 8000, 8000, Some(200000)),
      ("skipped".into(), false, false, true));
    assert_eq!(classify_session_outcome("replaced", 80000, 81000, Some(85000)),
      ("completed".into(), true, true, false));
  }

  #[test]
  fn seeked_session_receipt_records_actual_terminal_position_and_is_idempotent() {
    let root = test_root("seek-session-receipt");
    let state = MusicState::initialize_at(&root).unwrap();
    let path = root.join("track.mp3");
    fs::write(&path, b"id3").unwrap();
    import_legacy_player_state(&state, serde_json::from_value(serde_json::json!({
      "tracks": [sample_track("one", &path.to_string_lossy())]
    })).unwrap()).unwrap();
    let end = || end_play_session(&state, serde_json::from_value(serde_json::json!({
      "sessionId":"seek", "trackId":"one", "startPositionMs":0,
      "durationMs":85000, "listenedMs":3300, "endPositionMs":11000,
      "maxProgressMs":78740, "outcome":"skipped"
    })).unwrap()).unwrap();
    let first = end();
    assert!(first.counted_skip);
    assert!(!first.counted_complete);
    let second = end();
    assert!(!second.counted_skip);
    assert_eq!(second.activity.skip_count, 1);
    assert_eq!(second.activity.completed_count, 0);
    let db = open_music_db(&state).unwrap();
    let row: (i64, i64, String, i64) = db.query_row(
      "SELECT end_position_ms,listened_ms,outcome,total_listen_ms FROM music_play_sessions
       JOIN music_track_stats USING(track_id) WHERE id='seek' AND ended_at IS NOT NULL", [],
       |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
    assert_eq!(row, (11000,3300,"skipped".into(),3300));
    let unknown = end_play_session(&state, serde_json::from_value(serde_json::json!({
      "sessionId":"unknown-end", "trackId":"one", "durationMs":85000,
      "listenedMs":0, "maxProgressMs":85000, "outcome":"stopped"
    })).unwrap()).unwrap();
    assert!(!unknown.counted_play && !unknown.counted_complete && !unknown.counted_skip);
    let actual: Option<i64> = db.query_row(
      "SELECT end_position_ms FROM music_play_sessions WHERE id='unknown-end'", [],
      |r| r.get(0)).unwrap();
    assert_eq!(actual, None, "no final position is better than inventing it from max");
  }

  #[test]
  fn classifies_completed_and_skipped_sessions() {
    let root = test_root("sessions");
    let state = MusicState::initialize_at(&root).expect("init music state");
    let music_dir = root.join("Music");
    fs::create_dir_all(&music_dir).expect("create music dir");
    let track_path = music_dir.join("a.mp3");
    fs::write(&track_path, b"id3").expect("write fake track");

    // Seed one track through legacy import.
    let legacy = LegacyPlayerStateV1 {
      library_schema_version: Some(6),
      folders: vec![MusicFolder {
        path: music_dir.to_string_lossy().to_string(),
        name: "Music".to_string(),
      }],
      tracks: vec![sample_track("track-1", &track_path.to_string_lossy())],
      active_track_id: None,
      queue: vec![],
      play_history: vec![],
      track_activity: HashMap::new(),
      volume: Some(0.8),
      shuffle: Some(false),
      repeat: Some("off".to_string()),
      playlists: vec![],
      selected_playlist_id: None,
      home_pins: vec![],
    };
    import_legacy_player_state(&state, legacy).expect("import");

    start_play_session(
      &state,
      MusicPlaySessionStartInput {
        session_id: "s1".to_string(),
        track_id: "track-1".to_string(),
        start_position_ms: Some(0),
        duration_ms: Some(200_000),
        source: Some("queue".to_string()),
      },
    )
    .expect("start");

    let completed = end_play_session(
      &state,
      MusicPlaySessionEndInput {
        session_id: "s1".to_string(),
        track_id: "track-1".to_string(),
        start_position_ms: Some(0),
        end_position_ms: Some(190_000),
        duration_ms: Some(200_000),
        listened_ms: Some(190_000),
        outcome: "completed".to_string(),
        source: Some("queue".to_string()),
        max_progress_ms: Some(190_000),
      },
    )
    .expect("complete");
    assert!(completed.counted_play);
    assert!(completed.counted_complete);
    assert!(!completed.counted_skip);
    assert_eq!(completed.activity.play_count, 1);
    assert_eq!(completed.activity.completed_count, 1);

    start_play_session(
      &state,
      MusicPlaySessionStartInput {
        session_id: "s2".to_string(),
        track_id: "track-1".to_string(),
        start_position_ms: Some(0),
        duration_ms: Some(200_000),
        source: Some("queue".to_string()),
      },
    )
    .expect("start skip session");
    let skipped = end_play_session(
      &state,
      MusicPlaySessionEndInput {
        session_id: "s2".to_string(),
        track_id: "track-1".to_string(),
        start_position_ms: Some(0),
        end_position_ms: Some(8_000),
        duration_ms: Some(200_000),
        listened_ms: Some(8_000),
        outcome: "skipped".to_string(),
        source: Some("queue".to_string()),
        max_progress_ms: Some(8_000),
      },
    )
    .expect("skip");
    assert!(!skipped.counted_play);
    assert!(!skipped.counted_complete);
    assert!(skipped.counted_skip);
    assert_eq!(skipped.activity.play_count, 1);
    assert_eq!(skipped.activity.skip_count, 1);
  }

  #[test]
  fn import_legacy_player_state_roundtrip() {
    let root = test_root("import");
    let state = MusicState::initialize_at(&root).expect("init music state");
    let music_dir = root.join("Music");
    fs::create_dir_all(&music_dir).expect("create music dir");
    let track_path = music_dir.join("a.mp3");
    fs::write(&track_path, b"id3").expect("write fake track");
    let legacy = LegacyPlayerStateV1 {
      library_schema_version: Some(6),
      folders: vec![MusicFolder {
        path: music_dir.to_string_lossy().to_string(),
        name: "Music".to_string(),
      }],
      tracks: vec![sample_track("track-1", &track_path.to_string_lossy())],
      active_track_id: Some("track-1".to_string()),
      queue: vec!["track-1".to_string()],
      play_history: vec!["track-1".to_string()],
      track_activity: HashMap::from([(
        "track-1".to_string(),
        TrackActivityRecord {
          added_at: 10,
          play_count: 3,
          completed_count: 2,
          skip_count: 1,
          last_played_at: Some(20),
          last_skipped_at: Some(15),
        },
      )]),
      volume: Some(0.4),
      shuffle: Some(true),
      repeat: Some("all".to_string()),
      playlists: vec![PlaylistRecord {
        id: DEFAULT_PLAYLIST_ID.to_string(),
        name: DEFAULT_PLAYLIST_NAME.to_string(),
        description: DEFAULT_PLAYLIST_DESCRIPTION.to_string(),
        kind: "manual".to_string(),
        track_ids: vec!["track-1".to_string()],
        smart: None,
        excluded_track_ids: Vec::new(),
      }],
      selected_playlist_id: Some(DEFAULT_PLAYLIST_ID.to_string()),
      home_pins: vec![HomePinRecord {
        id: "pin-1".to_string(),
        kind: "track".to_string(),
        target_id: "track-1".to_string(),
        created_at: 30,
        size: None,
        live: None,
        tone: None,
      }],
    };

    let snapshot = import_legacy_player_state(&state, legacy).expect("import legacy");
    assert!(snapshot.has_library);
    assert_eq!(snapshot.tracks.len(), 1);
    assert_eq!(snapshot.playback.queue, vec!["track-1".to_string()]);
    assert_eq!(snapshot.playback.volume, 0.4);
    assert!(snapshot.playback.shuffle);
    assert_eq!(snapshot.track_activity.get("track-1").map(|item| item.play_count), Some(3));
  }
}


#[allow(dead_code)]
pub(crate) fn open_music_db_path(db_path: &std::path::Path) -> Result<Connection, String> {
  crate::db::open_zone_database(db_path)
}

pub(crate) fn track_exists_on(connection: &Connection, track_id: &str) -> bool {
  track_exists(connection, track_id)
}
