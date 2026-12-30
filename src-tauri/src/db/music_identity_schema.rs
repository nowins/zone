//! Identity schema migration. Preserve the public logical track ID and all
//! referencing user tables. Only current location ownership is exclusive.
use rusqlite::Connection;

const OLD_COLUMNS: &[&str] = &[
  "id","path","folder_path","file_name","extension","title","artist","album","album_artist",
  "track_number","disc_number","year","duration_seconds","genres_json","cover_path",
  "file_mtime_ms","file_size","added_at","missing","scanned_at","raw_tags_json","unavailable",
];

pub(super) const AVAILABLE_VIEW: &str = "CREATE VIEW music_available_tracks AS
  SELECT t.* FROM music_tracks t LEFT JOIN music_folders f ON f.path=t.folder_path
  WHERE t.location_claimed=1 AND t.missing=0 AND t.unavailable=0 AND (t.folder_path IS NULL OR f.enabled=1);";

pub(super) fn ensure_music_identity_schema(connection: &Connection) -> Result<(), String> {
  let mut info = connection.prepare("PRAGMA table_info(music_tracks)").map_err(|e| e.to_string())?;
  let columns = info.query_map([], |row| row.get::<_,String>(1)).map_err(|e|e.to_string())?
    .collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
  drop(info);
  if columns.iter().any(|c|c=="location_claimed") { return Ok(()); }
  if columns != OLD_COLUMNS.iter().map(|s|s.to_string()).collect::<Vec<_>>() {
    return Err("Unrecognized music schema; identity migration was not applied".into());
  }
  // The stock table has only the registered four named indices and automatic
  // unique/primary-key indices. Do not discard unknown schema extensions.
  let extensions:i64=connection.query_row("SELECT COUNT(*) FROM sqlite_master WHERE tbl_name='music_tracks' AND ((type='trigger') OR (type='index' AND sql IS NOT NULL AND name NOT IN ('music_tracks_album','music_tracks_artist_title','music_tracks_added_at','music_tracks_missing')))",[],|r|r.get(0)).map_err(|e|e.to_string())?;
  if extensions!=0{return Err("Unrecognized music track indexes or triggers; migration not applied".into());}
  migrate_music_identity(connection, false)
}

fn migrate_music_identity(connection:&Connection, fail_after_rebuild:bool)->Result<(),String> {
  if !connection.is_autocommit() { return Err("Music identity migration requires its own transaction".into()); }
  let fk:i64=connection.query_row("PRAGMA foreign_keys", [], |row|row.get(0)).map_err(|e|e.to_string())?;
  connection.execute_batch("PRAGMA foreign_keys=OFF").map_err(|e|e.to_string())?;
  if let Err(error)=connection.execute_batch("BEGIN IMMEDIATE"){
    let _=connection.execute_batch(if fk!=0{"PRAGMA foreign_keys=ON"}else{"PRAGMA foreign_keys=OFF"});
    return Err(error.to_string());
  }
  let result=(|| -> Result<(),String> {
    connection.execute_batch("
      DROP VIEW IF EXISTS music_available_tracks;
      CREATE TABLE music_tracks_identity_new (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        folder_path TEXT REFERENCES music_folders(path) ON DELETE SET NULL,
        file_name TEXT NOT NULL, extension TEXT NOT NULL, title TEXT NOT NULL,
        artist TEXT NOT NULL, album TEXT NOT NULL, album_artist TEXT,
        track_number INTEGER, disc_number INTEGER, year INTEGER, duration_seconds REAL,
        genres_json TEXT NOT NULL DEFAULT '[]', cover_path TEXT, file_mtime_ms INTEGER,
        file_size INTEGER, added_at INTEGER, missing INTEGER NOT NULL DEFAULT 0,
        scanned_at INTEGER NOT NULL, raw_tags_json TEXT,
        unavailable INTEGER NOT NULL DEFAULT 0 CHECK(unavailable IN (0,1)),
        location_claimed INTEGER NOT NULL DEFAULT 1 CHECK(location_claimed IN (0,1)),
        location_key TEXT,
        file_object TEXT,
        file_revision TEXT CHECK(file_revision IS NULL OR length(file_revision)=32),
        whole_sha256 TEXT CHECK(whole_sha256 IS NULL OR length(whole_sha256)=64),
        audio_sha256 TEXT CHECK(audio_sha256 IS NULL OR length(audio_sha256)=64),
        audio_evidence_version TEXT,
        identity_origin TEXT NOT NULL DEFAULT 'legacy' CHECK(identity_origin IN ('legacy','observed')),
        CHECK((audio_sha256 IS NULL)=(audio_evidence_version IS NULL)),
        CHECK(location_claimed=1 OR location_key IS NULL)
      );
    ").map_err(|e|e.to_string())?;
    let columns=OLD_COLUMNS.join(",");
    connection.execute_batch(&format!("INSERT INTO music_tracks_identity_new({columns}) SELECT {columns} FROM music_tracks;
      DROP TABLE music_tracks;
      ALTER TABLE music_tracks_identity_new RENAME TO music_tracks;
      CREATE INDEX music_tracks_album ON music_tracks(album_artist,album,disc_number,track_number,title);
      CREATE INDEX music_tracks_artist_title ON music_tracks(artist,title);
      CREATE INDEX music_tracks_added_at ON music_tracks(added_at DESC);
      CREATE INDEX music_tracks_missing ON music_tracks(missing,path);
      CREATE UNIQUE INDEX music_tracks_current_location ON music_tracks(COALESCE(location_key,path)) WHERE location_claimed=1;
      CREATE UNIQUE INDEX music_tracks_claimed_path ON music_tracks(path) WHERE location_claimed=1;
      CREATE INDEX music_tracks_file_object ON music_tracks(file_object);
      {AVAILABLE_VIEW}"
    )).map_err(|e|e.to_string())?;
    if fail_after_rebuild { return Err("Injected identity migration failure".into()); }
    let violations:i64=connection.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if violations!=0 {return Err("Music identity migration failed foreign-key validation".into());}
    connection.execute("INSERT INTO app_schema_migrations(version,applied_at,note) VALUES(2,?1,'music track identity and current location')",[super::unix_millis()]).map_err(|e|e.to_string())?;
    connection.execute_batch("COMMIT").map_err(|e|e.to_string())?;
    Ok(())
  })();
  if result.is_err() && !connection.is_autocommit(){let _=connection.execute_batch("ROLLBACK");}
  let restore_fk=connection.execute_batch(if fk!=0{"PRAGMA foreign_keys=ON"}else{"PRAGMA foreign_keys=OFF"}).map_err(|e|e.to_string());
  result.and(restore_fk)
}

#[cfg(test)]
#[path="music_identity_schema_tests.rs"]
mod tests;