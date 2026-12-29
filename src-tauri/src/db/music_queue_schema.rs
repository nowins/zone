//! Preserve each old queue occurrence and migrate only what its order proves.
use rusqlite::Connection;

const QUEUE_TABLE: &str = "
CREATE TABLE music_queue_items_occurrence_new (
  position INTEGER PRIMARY KEY,
  track_id TEXT NOT NULL REFERENCES music_tracks(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  entry_id TEXT NOT NULL UNIQUE DEFAULT ('q-' || lower(hex(randomblob(16))))
    CHECK(length(entry_id) BETWEEN 1 AND 128),
  shuffle_position INTEGER UNIQUE CHECK(shuffle_position IS NULL OR shuffle_position >= 0)
);";

pub(super) fn ensure_music_queue_schema(db: &Connection) -> Result<(), String> {
  let columns = |table: &str| -> Result<Vec<String>, String> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})")).map_err(|e| e.to_string())?;
    let values = stmt.query_map([], |r| r.get::<_,String>(1)).map_err(|e| e.to_string())?
      .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    Ok(values)
  };
  let queue = columns("music_queue_items")?;
  let state = columns("music_playback_state")?;
  if queue.iter().any(|c| c == "entry_id") && state.iter().any(|c| c == "active_queue_entry_id") {
    return Ok(());
  }
  if queue != ["position", "track_id", "added_at"]
    || state != ["id", "active_track_id", "position_ms", "shuffle", "repeat_mode", "volume", "updated_at"] {
    return Err("Unrecognized music queue schema; occurrence migration was not applied".into());
  }
  let extensions: i64 = db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE tbl_name='music_queue_items' AND (type='trigger' OR (type='index' AND sql IS NOT NULL))", [], |r| r.get(0))
    .map_err(|e| e.to_string())?;
  if extensions != 0 { return Err("Unrecognized music queue indexes or triggers; migration not applied".into()); }
  migrate(db, false)
}

fn migrate(db: &Connection, inject_failure: bool) -> Result<(), String> {
  if !db.is_autocommit() { return Err("Music queue migration requires its own transaction".into()); }
  db.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
  let result = (|| {
    db.execute_batch(QUEUE_TABLE).map_err(|e| e.to_string())?;
    db.execute_batch("
      INSERT INTO music_queue_items_occurrence_new(position,track_id,added_at)
        SELECT position,track_id,added_at FROM music_queue_items ORDER BY position;
      DROP TABLE music_queue_items;
      ALTER TABLE music_queue_items_occurrence_new RENAME TO music_queue_items;
      ALTER TABLE music_playback_state ADD COLUMN active_queue_entry_id TEXT
        REFERENCES music_queue_items(entry_id) ON DELETE SET NULL;
    ").map_err(|e| e.to_string())?;
    bind_unambiguous_legacy_cursor(db)?;
    if inject_failure { return Err("Injected music queue migration failure".into()); }
    validate_queue_occurrences(db)?;
    let violations: i64 = db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if violations != 0 { return Err("Music queue migration failed foreign-key validation".into()); }
    db.execute("INSERT INTO app_schema_migrations(version,applied_at,note) VALUES(3,?1,'music queue occurrence and shuffle order')", [super::unix_millis()])
      .map_err(|e| e.to_string())?;
    db.execute_batch("COMMIT").map_err(|e| e.to_string())
  })();
  if result.is_err() && !db.is_autocommit() { let _ = db.execute_batch("ROLLBACK"); }
  result
}

// Old snapshots and live pre-occurrence databases do not identify which
// repeated recording was selected or what its actual randomized order was.
pub(crate) fn bind_unambiguous_legacy_cursor(db: &Connection) -> Result<(), String> {
  db.execute_batch("
    UPDATE music_playback_state SET active_queue_entry_id = CASE
      WHEN (SELECT COUNT(*) FROM music_queue_items WHERE track_id=music_playback_state.active_track_id)=1
      THEN (SELECT entry_id FROM music_queue_items WHERE track_id=music_playback_state.active_track_id)
      ELSE NULL END;
  ").map_err(|e| e.to_string())
}

// Shared validation after migration/import and before structural playback
// commits. A nonempty recorded order is exactly a permutation of every entry.
pub(crate) fn validate_queue_occurrences(db: &Connection) -> Result<(), String> {
  let bad_cursor: bool = db.query_row("
    SELECT EXISTS(SELECT 1 FROM music_playback_state p WHERE p.active_queue_entry_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM music_queue_items q WHERE q.entry_id=p.active_queue_entry_id AND q.track_id=p.active_track_id))
  ", [], |r| r.get(0)).map_err(|e|e.to_string())?;
  if bad_cursor { return Err("Queue occurrence does not match the active track".into()); }
  let (rows, ranked, min_rank, max_rank): (i64,i64,Option<i64>,Option<i64>) = db.query_row(
    "SELECT COUNT(*),COUNT(shuffle_position),MIN(shuffle_position),MAX(shuffle_position) FROM music_queue_items", [],
    |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(|e|e.to_string())?;
  let shuffled: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM music_playback_state WHERE id=1 AND shuffle=1)", [], |r|r.get(0)).map_err(|e|e.to_string())?;
  if ranked != 0 && (!shuffled || ranked != rows || min_rank != Some(0) || max_rank != Some(rows-1)) {
    return Err("Invalid or incomplete queue shuffle permutation".into());
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use rusqlite::types::Value;

  fn legacy_queue_db(active: &str) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    crate::db::ensure_schema(&db).unwrap();
    // Actual old CREATE statements from the production schema bootstrap.
    let schema = include_str!("schema.rs");
    db.execute_batch("PRAGMA foreign_keys=ON; DROP TABLE music_playback_state; DROP TABLE music_queue_items; DELETE FROM app_schema_migrations WHERE version=3;").unwrap();
    for name in ["music_playback_state", "music_queue_items"] {
      let marker = format!("CREATE TABLE IF NOT EXISTS {name} (");
      let start = schema.find(&marker).unwrap();
      let end = start + schema[start..].find(");").unwrap()+2;
      db.execute_batch(&schema[start..end]).unwrap();
    }
    for (id,path) in [("A","A.wav"),("B","B.wav"),("C","C.wav"),("outside","outside.wav")] {
      db.execute("INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at) VALUES(?1,?2,?2,'wav',?1,'','',1)", [id,path]).unwrap();
    }
    db.execute_batch("INSERT INTO music_queue_items VALUES(0,'A',10),(1,'B',20),(2,'A',30),(3,'C',40);
      INSERT INTO music_play_history(position,track_id,played_at) VALUES(0,'A',8);
      INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES('A',9,7);").unwrap();
    db.execute("INSERT INTO music_playback_state(id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at) VALUES(1,?1,1250,1,'all',0.25,1)", [active]).unwrap();
    db
  }
  fn snapshot(db:&Connection, sql:&str) -> Vec<Vec<Value>> {
    let mut statement=db.prepare(sql).unwrap();
    let n=statement.column_count();
    let rows=statement.query_map([],|row|(0..n).map(|i|row.get(i)).collect::<Result<Vec<Value>,_>>()).unwrap();
    rows.collect::<Result<Vec<_>,_>>().unwrap()
  }

  #[test]
  fn migration_rolls_back_and_preserves_ambiguous_bookmark_and_unknown_shuffle() {
    let db = legacy_queue_db("A");
    let old_queue = snapshot(&db,"SELECT * FROM music_queue_items ORDER BY position");
    let old_state = snapshot(&db,"SELECT * FROM music_playback_state");
    let old_history = snapshot(&db,"SELECT * FROM music_play_history");
    let old_stats = snapshot(&db,"SELECT * FROM music_track_stats");
    assert!(migrate(&db,true).is_err());
    assert_eq!(snapshot(&db,"SELECT * FROM music_queue_items ORDER BY position"),old_queue);
    assert_eq!(snapshot(&db,"SELECT * FROM music_playback_state"),old_state);
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM app_schema_migrations WHERE version=3",[],|r|r.get(0)).unwrap(),0);
    ensure_music_queue_schema(&db).unwrap();
    assert_eq!(snapshot(&db,"SELECT position,track_id,added_at FROM music_queue_items ORDER BY position"),old_queue);
    assert_eq!(snapshot(&db,"SELECT id,active_track_id,position_ms,shuffle,repeat_mode,volume,updated_at FROM music_playback_state"),old_state);
    assert_eq!(snapshot(&db,"SELECT * FROM music_play_history"),old_history);
    assert_eq!(snapshot(&db,"SELECT * FROM music_track_stats"),old_stats);
    assert_eq!(db.query_row::<Option<String>,_,_>("SELECT active_queue_entry_id FROM music_playback_state",[],|r|r.get(0)).unwrap(),None);
    assert_eq!(db.query_row::<(i64,i64),_,_>("SELECT COUNT(DISTINCT entry_id),COUNT(shuffle_position) FROM music_queue_items",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap(),(4,0));
    let after=snapshot(&db,"SELECT * FROM music_queue_items ORDER BY position");
    ensure_music_queue_schema(&db).unwrap();
    assert_eq!(snapshot(&db,"SELECT * FROM music_queue_items ORDER BY position"),after);
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get(0)).unwrap(),0);
  }

  #[test]
  fn only_unique_legacy_track_resolves_to_an_occurrence() {
    for (active,expected) in [("B",Some(1)),("outside",None)] {
      let db=legacy_queue_db(active);
      ensure_music_queue_schema(&db).unwrap();
      let current:Option<i64>=db.query_row("SELECT q.position FROM music_playback_state p LEFT JOIN music_queue_items q ON q.entry_id=p.active_queue_entry_id",[],|r|r.get(0)).unwrap();
      assert_eq!(current,expected);
      let bookmark:(String,i64)=db.query_row("SELECT active_track_id, position_ms FROM music_playback_state",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
      assert_eq!(bookmark,(active.into(),1250));
    }
  }
}
