use super::*;
use rusqlite::types::Value;

fn legacy_db()->Connection {
  let db=Connection::open_in_memory().unwrap();
  // Bootstrap the actual current shared schema, then deliberately recreate the
  // frozen pre-identity music_tracks DDL from schema.rs. Synthetic rows only.
  super::super::ensure_schema(&db).unwrap();
  let schema=include_str!("schema.rs");
  let start=schema.find("CREATE TABLE IF NOT EXISTS music_tracks (").unwrap();
  let end=start+schema[start..].find(");").unwrap()+2;
  db.execute_batch("PRAGMA foreign_keys=OFF; DROP VIEW music_available_tracks; DROP TABLE music_tracks; DELETE FROM app_schema_migrations WHERE version=2;").unwrap();
  db.execute_batch(&schema[start..end]).unwrap();
  db.execute_batch("PRAGMA foreign_keys=ON;
    INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at) VALUES('legacy-non-path','C:\\old.wav','old.wav','wav','Old','A','B',1);
    INSERT INTO music_playlists VALUES('manual','Manual','','manual',0,NULL,1,1);
    INSERT INTO music_playlist_items VALUES('manual','legacy-non-path',0,1);
    INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES('legacy-non-path',8,1);
    INSERT INTO music_play_sessions(id,track_id,started_at) VALUES('listen','legacy-non-path',1);
    INSERT INTO music_playback_state(id,active_track_id,updated_at) VALUES(1,'legacy-non-path',1);
    INSERT INTO music_queue_items(position,track_id,added_at) VALUES(0,'legacy-non-path',1);
    INSERT INTO music_play_history VALUES(0,'legacy-non-path',1);
    INSERT INTO music_home_pins(id,kind,target_id,position,created_at) VALUES('pin','track','legacy-non-path',0,1);
    INSERT INTO radio_sessions(id,seed_kind,seed_id,status,created_at,updated_at,last_active_at) VALUES('radio','track','legacy-non-path','stopped',1,1,1);
    INSERT INTO radio_session_items(session_id,track_id,role,created_at) VALUES('radio','legacy-non-path','played',1);
    INSERT INTO metadata_entities VALUES('m','track','Title','manual','Manual','manual',100,1);
    INSERT INTO metadata_entity_links VALUES('legacy-non-path','track','m',1);
    INSERT INTO metadata_fields VALUES('m','title','\"Hand edited\"','manual',100,1,NULL,1);
    INSERT INTO podcast_feeds(id,feed_url,title,last_fetched_at,subscribed,subscribed_at,last_checked_at) VALUES('feed','https://example.invalid/feed','Podcast',1,1,1,1);
  ").unwrap();
  db
}
fn snapshot(db:&Connection,table:&str)->Vec<Vec<Value>>{
  let mut stmt=db.prepare(&format!("SELECT * FROM {table} ORDER BY rowid")).unwrap();let n=stmt.column_count();
  let rows=stmt.query_map([],|r|(0..n).map(|i|r.get::<_,Value>(i)).collect::<Result<Vec<_>,_>>()).unwrap();
  rows.collect::<Result<Vec<_>,_>>().unwrap()
}
const PROTECTED:&[&str]=&["music_playlists","music_playlist_items","music_track_stats","music_play_sessions","music_playback_state","music_queue_items","music_play_history","music_home_pins","radio_sessions","radio_session_items","metadata_entities","metadata_entity_links","metadata_fields","podcast_feeds"];

#[test]
fn old_schema_rollback_then_migrate_keeps_all_references_and_releases_only_location(){
  let db=legacy_db();
  let old_row=snapshot(&db,"music_tracks");
  let old_values=PROTECTED.iter().map(|table|snapshot(&db,table)).collect::<Vec<_>>();
  let before_schema:String=db.query_row("SELECT sql FROM sqlite_master WHERE name='music_tracks'",[],|r|r.get(0)).unwrap();
  assert!(migrate_music_identity(&db,true).is_err());
  assert_eq!(snapshot(&db,"music_tracks"),old_row);
  assert_eq!(db.query_row::<String,_,_>("SELECT sql FROM sqlite_master WHERE name='music_tracks'",[],|r|r.get(0)).unwrap(),before_schema);
  assert_eq!(PROTECTED.iter().map(|table|snapshot(&db,table)).collect::<Vec<_>>(),old_values);
  assert_eq!(db.query_row::<i64,_,_>("PRAGMA foreign_keys",[],|r|r.get(0)).unwrap(),1);
  super::super::ensure_schema(&db).unwrap();
  let current=snapshot(&db,"music_tracks");
  assert_eq!(&current[0][..OLD_COLUMNS.len()],old_row[0].as_slice());
  assert_eq!(db.query_row::<String,_,_>("SELECT identity_origin FROM music_tracks WHERE id='legacy-non-path'",[],|r|r.get(0)).unwrap(),"legacy");
  assert_eq!(PROTECTED.iter().map(|table|snapshot(&db,table)).collect::<Vec<_>>(),old_values);
  super::super::ensure_schema(&db).unwrap();
  assert_eq!(snapshot(&db,"music_tracks"),current);
  // A new recording cannot take an already claimed path. After the old
  // location is released, keep its historical path and exact user relations.
  let insert="INSERT INTO music_tracks(id,path,file_name,extension,title,artist,album,scanned_at) VALUES('new','C:\\old.wav','old.wav','wav','New','A','B',1)";
  assert!(db.execute(insert,[]).is_err());
  db.execute("UPDATE music_tracks SET location_claimed=0,missing=1 WHERE id='legacy-non-path'",[]).unwrap();
  db.execute(insert,[]).unwrap();
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks WHERE path='C:\\old.wav'",[],|r|r.get(0)).unwrap(),2);
  assert_eq!(db.query_row::<String,_,_>("SELECT id FROM music_available_tracks WHERE path='C:\\old.wav'",[],|r|r.get(0)).unwrap(),"new");
  assert_eq!(PROTECTED.iter().map(|table|snapshot(&db,table)).collect::<Vec<_>>(),old_values);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get(0)).unwrap(),0);
}
#[test]
fn actual_old_database_open_creates_consistent_local_safety_snapshot_before_migration(){
  let root=std::env::temp_dir().join(format!("zone-identity-old-snapshot-{}-{}",std::process::id(),super::super::unix_millis()));
  std::fs::create_dir(&root).unwrap();let path=root.join("zone.sqlite");
  let legacy=legacy_db();let old_rows=snapshot(&legacy,"music_tracks");
  legacy.execute("VACUUM INTO ?1",[path.to_string_lossy().as_ref()]).unwrap();drop(legacy);
  let raw=Connection::open(&path).unwrap();
  raw.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO music_play_history VALUES(1,'legacy-non-path',2);").unwrap();
  let wal=root.join("zone.sqlite-wal");
  assert!(std::fs::metadata(&wal).unwrap().len()>32);
  let protected=PROTECTED.iter().map(|t|snapshot(&raw,t)).collect::<Vec<_>>();
  let dest_dir=root.join("legacy");std::fs::create_dir(&dest_dir).unwrap();
  let dest=dest_dir.join("zone-before-track-identity-v2.sqlite");
  let abandoned=dest_dir.join(".zone-before-track-identity-v2-before-crash.tmp");
  std::fs::write(&abandoned,b"abandoned incomplete temporary").unwrap();
  std::fs::write(&dest,b"incomplete snapshot").unwrap();
  assert!(super::super::snapshot_before_music_identity(&raw,&path).is_err());
  assert_eq!(std::fs::read(&dest).unwrap(),b"incomplete snapshot");
  std::fs::remove_file(&dest).unwrap();
  super::super::snapshot_before_music_identity(&raw,&path).unwrap();
  super::super::snapshot_before_music_identity(&raw,&path).unwrap();
  assert!(std::fs::metadata(&wal).unwrap().len()>32);
  let before=std::fs::read(&dest).unwrap();
  let direct=Connection::open_with_flags(&dest,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
  assert_eq!(direct.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_play_history WHERE position=1 AND track_id='legacy-non-path' AND played_at=2",[],|r|r.get(0)).unwrap(),1);
  drop(direct);
  raw.execute("UPDATE music_tracks SET title='changed' WHERE id='legacy-non-path'",[]).unwrap();
  assert!(super::super::snapshot_before_music_identity(&raw,&path).is_err());
  assert_eq!(std::fs::read(&dest).unwrap(),before);
  raw.execute("UPDATE music_tracks SET title='Old' WHERE id='legacy-non-path'",[]).unwrap();drop(raw);
  let db=super::super::open_zone_database(&path).unwrap();
  assert_eq!(db.query_row::<String,_,_>("SELECT identity_origin FROM music_tracks WHERE id='legacy-non-path'",[],|r|r.get(0)).unwrap(),"legacy");
  let files=std::fs::read_dir(root.join("legacy")).unwrap().map(|e|e.unwrap().path()).collect::<Vec<_>>();
  assert_eq!(files.len(),2);
  assert!(files.contains(&dest)&&files.contains(&abandoned));
  assert_eq!(std::fs::read(&abandoned).unwrap(),b"abandoned incomplete temporary");
  let safe=Connection::open_with_flags(&dest,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
  assert_eq!(snapshot(&safe,"music_tracks"),old_rows);
  assert_eq!(PROTECTED.iter().map(|t|snapshot(&safe,t)).collect::<Vec<_>>(),protected);
  assert_eq!(safe.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_table_info('music_tracks') WHERE name='location_claimed'",[],|r|r.get(0)).unwrap(),0);
  assert_eq!(PROTECTED.iter().map(|t|snapshot(&db,t)).collect::<Vec<_>>(),protected);
  drop(safe);drop(db);let _=std::fs::remove_dir_all(root);
}