use super::*;
use crate::music::{import_legacy_player_state, load_library_snapshot};
use std::{path::PathBuf, sync::atomic::{AtomicU64, Ordering}};

static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture(label: &str) -> (PathBuf, MusicState) {
  let root = std::env::temp_dir().join(format!("zone-music-backup-{label}-{}-{}-{}", std::process::id(), crate::db::unix_millis(), NEXT.fetch_add(1, Ordering::Relaxed)));
  let state = MusicState::initialize_at(&root).unwrap();
  let audio = root.join("source.wav");
  fs::write(&audio, b"original audio must stay unchanged").unwrap();
  let track = serde_json::json!({
    "id":"one", "path":audio.to_string_lossy(), "file_name":"source.wav", "title":"测试歌曲",
    "artist":"测试艺术家", "album":"测试专辑", "album_artist":"测试艺术家", "genres":["测试"],
    "extension":"wav", "duration_seconds":2, "added_at":100,
  });
  let legacy = serde_json::json!({
    "folders":[{"path":root.to_string_lossy(),"name":"测试音乐"}], "tracks":[track],
    "playlists":[{"id":"favorites","name":"收藏","description":"收藏的歌曲","kind":"manual","trackIds":["one"]},
      {"id":"custom","name":"保留顺序","description":"说明","kind":"manual","trackIds":["one"]}],
    "homePins":[{"id":"track:one","kind":"track","targetId":"one","createdAt":1,"size":"medium","live":false,"tone":"cover"},
      {"id":"podcastFeed:feed","kind":"podcastFeed","targetId":"feed","createdAt":2}],
    "queue":["one"],"playHistory":["one"],"activeTrackId":"one","selectedPlaylistId":"custom",
    "trackActivity":{"one":{"addedAt":100,"playCount":8,"completedCount":5,"skipCount":2,"lastPlayedAt":200}},
  });
  import_legacy_player_state(&state, serde_json::from_value(legacy).unwrap()).unwrap();
  let db = crate::music::open_music_db(&state).unwrap();
  db.execute_batch("INSERT INTO metadata_entities VALUES('manual','track','手动歌名','manual-edit','手动编辑','Zone 手动编辑',100,1);
    INSERT INTO metadata_entity_links VALUES('one','track','manual',1);
    INSERT INTO metadata_fields VALUES('manual','title','\"手动歌名\"','manual-edit',100,1,NULL,1);
    INSERT INTO app_settings VALUES('podcast.private','\"must stay private\"',1);").unwrap();
  (root, state)
}

fn resign(backup: &mut MusicBackup) { backup.payload_sha256 = checksum(&backup.payload).unwrap(); }
fn cell<'a>(backup: &'a mut MusicBackup, table: &str, column: &str) -> &'a mut Value {
  let table = backup.payload.tables.get_mut(table).unwrap();
  let index = table.columns.iter().position(|name| name == column).unwrap();
  &mut table.rows[0][index]
}

#[test]
fn export_round_trips_user_records_without_media_or_podcast_data_and_never_overwrites() {
  let (root, state) = fixture("roundtrip");
  let before = serde_json::to_value(load_library_snapshot(&state).unwrap()).unwrap();
  let frontend = BTreeMap::from([("zone-lyrics-timing-v1".into(), serde_json::json!({"one|source":{"offsetMs":250,"updatedAt":1}}))]);
  let path = root.join("saved.zonemusic");
  export_backup(&state, &path, frontend.clone()).unwrap();
  let bytes = fs::read(&path).unwrap();
  let backup = read_backup(&path).unwrap();
  assert_eq!(backup.payload.frontend, frontend);
  assert_eq!(backup.payload.tables["music_tracks"].rows.len(), 1);
  assert_eq!(backup.payload.tables["music_playlists"].rows.len(), 2);
  assert_eq!(backup.payload.tables["music_track_stats"].rows.len(), 1);
  assert_eq!(backup.payload.tables["metadata_fields"].rows.len(), 1);
  assert_eq!(backup.payload.tables["music_home_pins"].rows.len(), 1);
  assert!(!String::from_utf8_lossy(&bytes).contains("must stay private"));
  assert!(!String::from_utf8_lossy(&bytes).contains("original audio must stay unchanged"));
  assert!(!backup.payload.tables.contains_key("music_track_features"));
  assert!(export_backup(&state, &path, BTreeMap::new()).is_err());
  assert_eq!(fs::read(&path).unwrap(), bytes);
  assert_eq!(serde_json::to_value(load_library_snapshot(&state).unwrap()).unwrap(), before);
  assert_eq!(fs::read(root.join("source.wav")).unwrap(), b"original audio must stay unchanged");
  assert!(!fs::read_dir(&root).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().starts_with(".zone-music-")));
}

#[test]
fn malformed_checksum_incompatible_versions_and_truncated_files_are_rejected_read_only() {
  let (root, state) = fixture("corruption");
  let backup = capture_backup(&state, BTreeMap::new()).unwrap();
  let good = serde_json::to_value(&backup).unwrap();
  let before = fs::read(state.db_path()).unwrap();
  let path = root.join("broken.zonemusic");
  for mutation in [
    { let mut v=good.clone();v["payload"]["createdAt"]=Value::from(2);v },
    { let mut v=good.clone();v["version"]=Value::from(999);v },
    { let mut v=good.clone();v["format"]=Value::from("ZonePodcastBackup");v },
    { let mut v=good.clone();v["unexpected"]=Value::from(true);v },
  ] {
    fs::write(&path, serde_json::to_vec(&mutation).unwrap()).unwrap();
    assert!(read_backup(&path).is_err());
  }
  fs::write(&path, b"{\"format\":").unwrap();assert!(read_backup(&path).is_err());
  let oversized = fs::File::create(&path).unwrap();oversized.set_len(LIMIT + 1).unwrap();drop(oversized);
  assert!(read_backup(&path).unwrap_err().contains("过大"));
  assert_eq!(fs::read(state.db_path()).unwrap(), before);
}

#[test]
fn recomputed_checksums_cannot_bypass_schema_types_references_or_category_boundaries() {
  let (_, state) = fixture("constraints");
  let good = serde_json::to_vec(&capture_backup(&state, BTreeMap::new()).unwrap()).unwrap();
  for mutation in 0..11 {
    let mut backup: MusicBackup = serde_json::from_slice(&good).unwrap();
    match mutation {
      0 => { backup.payload.tables.remove("music_tracks"); },
      1 => { backup.payload.tables.get_mut("music_tracks").unwrap().columns[0] = "id);DROP TABLE music_tracks;--".into(); },
      2 => { *cell(&mut backup, "music_playlist_items", "track_id") = Value::from("absent"); },
      3 => { *cell(&mut backup, "music_track_stats", "play_count") = Value::from("8"); },
      4 => { *cell(&mut backup, "music_home_pins", "kind") = Value::from("podcastFeed"); },
      5 => { backup.payload.settings.insert("podcast.private".into(), Value::from("bad")); },
      6 => { backup.payload.frontend.insert("zone-podcast-playback-v1".into(), serde_json::json!({})); },
      7 => { *cell(&mut backup, "music_home_pins", "id") = Value::Null; },
      8 => { *cell(&mut backup, "music_playlists", "name") = Value::from("Altered"); },
      9 => { backup.payload.frontend.insert("zone-lyrics-timing-v1".into(), serde_json::json!({"one|source":{"offsetMs":251}})); },
      10 => { backup.payload.frontend.insert("zone-local-lyrics-v1".into(), serde_json::json!({"providerBindings":{"one":"provider:lost"},"remoteCache":{}})); },
      _ => unreachable!(),
    }
    resign(&mut backup);assert!(validate_backup(&backup).is_err(), "mutation {mutation}");
  }
}

#[test]
fn unreadable_audio_references_are_backed_up_without_scanning_or_dropping_user_data() {
  let (root, state) = fixture("offline");
  fs::remove_file(root.join("source.wav")).unwrap();
  let backup = capture_backup(&state, BTreeMap::new()).unwrap();
  assert_eq!(backup.payload.tables["music_tracks"].rows.len(), 1);
  assert_eq!(backup.payload.tables["music_playlist_items"].rows.len(), 2);
  assert_eq!(backup.payload.tables["music_track_stats"].rows.len(), 1);
}

fn fresh(label: &str) -> (PathBuf, MusicState) {
  let root = std::env::temp_dir().join(format!("zone-music-restore-{label}-{}-{}-{}", std::process::id(), crate::db::unix_millis(), NEXT.fetch_add(1, Ordering::Relaxed)));
  let state = MusicState::initialize_at(&root).unwrap();
  (root, state)
}

fn wav(path: &Path) -> Vec<u8> {
  let samples = 8000u32;
  let size = samples * 2;
  let mut bytes = b"RIFF".to_vec();
  bytes.extend((36 + size).to_le_bytes());
  bytes.extend(b"WAVEfmt ");
  bytes.extend(16u32.to_le_bytes());
  bytes.extend(1u16.to_le_bytes()); // PCM
  bytes.extend(1u16.to_le_bytes()); // mono
  bytes.extend(8000u32.to_le_bytes());
  bytes.extend(16000u32.to_le_bytes());
  bytes.extend(2u16.to_le_bytes());
  bytes.extend(16u16.to_le_bytes());
  bytes.extend(b"data");
  bytes.extend(size.to_le_bytes());
  bytes.resize(44 + size as usize, 0);
  fs::write(path, &bytes).unwrap();
  bytes
}

fn populate_podcast(db: &Connection) {
  db.execute_batch("INSERT INTO podcast_feeds(id,feed_url,title,last_fetched_at) VALUES('feed','https://example.invalid/feed','Private podcast',100);
    INSERT INTO music_home_pins(id,kind,target_id,position,created_at) VALUES('podcastFeed:feed','podcastFeed','feed',4,2);
    INSERT INTO app_settings VALUES('podcast.private','\"do not modify\"',1);").unwrap();
}

fn podcast_snapshot(db: &Connection) -> (BackupTable, BackupTable, BackupTable) {
  let mut remaining = ROW_LIMIT;
  // Read the shared pin table without the music-only filter for this test.
  let pins = db.query_row("SELECT id,kind,target_id,position,created_at FROM music_home_pins WHERE kind='podcastFeed'", [], |r| {
    Ok(BackupTable { columns: vec!["id".into(), "kind".into(), "target_id".into(), "position".into(), "created_at".into()], rows: vec![vec![
      Value::from(r.get::<_, String>(0)?), Value::from(r.get::<_, String>(1)?), Value::from(r.get::<_, String>(2)?), Value::from(r.get::<_, i64>(3)?), Value::from(r.get::<_, i64>(4)?)
    ]] })
  }).unwrap();
  (snapshot_table(db, "podcast_feeds", &mut remaining).unwrap(), pins, snapshot_table(db, "app_settings", &mut remaining).unwrap())
}

#[test]
fn restore_round_trips_all_domain_tables_with_real_scan_reopen_and_rescan() {
  use crate::music::scan_and_store_library_controlled;
  let (root, source) = fresh("source");
  let media_folder = root.join("media");
  fs::create_dir(&media_folder).unwrap();
  let audio = media_folder.join("track.wav");
  let original_audio = wav(&audio);
  let folders = vec![crate::library::MusicFolder { path: media_folder.to_string_lossy().into_owned(), name: "Music".into() }];
  let scan = scan_and_store_library_controlled(&source, folders.clone(), &|| false, &|_| {}).unwrap();
  assert_eq!(scan.tracks.len(), 1);
  assert_eq!(scan.parsed, 1);
  assert!(scan.tracks[0].duration_seconds.is_some(), "the test must parse real media");
  let id = &scan.tracks[0].id;
  let db = crate::music::open_music_db(&source).unwrap();
  db.execute_batch("INSERT INTO music_playlists VALUES('custom','Custom','Description','manual',0,NULL,100,100);
    INSERT INTO metadata_entities VALUES('manual','track','Manual title','manual-edit','Manual edit','manual',100,1);
    INSERT INTO metadata_fields VALUES('manual','title','\"Manual title\"','manual-edit',100,1,NULL,1);
    INSERT INTO metadata_provider_bindings VALUES('manual','manual-edit','external',100,1);
    INSERT INTO app_settings VALUES('music.selected_playlist_id','\"custom\"',1);
    INSERT INTO radio_sessions(id,seed_kind,seed_id,status,created_at,updated_at,last_active_at) VALUES('radio','playlist','custom','stopped',1,1,1);").unwrap();
  for sql in [
    "INSERT INTO music_playlist_items VALUES('favorites',?1,0,1)",
    "INSERT INTO music_playlist_items VALUES('custom',?1,0,1)",
    "INSERT INTO music_home_pins(id,kind,target_id,position,created_at) VALUES('song','track',?1,1,1)",
    "INSERT INTO music_track_stats(track_id,play_count,complete_count,skip_count,favorite,updated_at) VALUES(?1,8,5,2,1,1)",
    "INSERT INTO music_play_sessions(id,track_id,started_at,outcome) VALUES('listen',?1,1,'completed')",
    "INSERT INTO music_playback_state(id,active_track_id,position_ms,updated_at) VALUES(1,?1,250,1)",
    "INSERT INTO music_queue_items(position,track_id,added_at) VALUES(0,?1,1)",
    "INSERT INTO music_queue_items(position,track_id,added_at) VALUES(1,?1,1)",
    "INSERT INTO music_play_history VALUES(0,?1,1)",
    "INSERT INTO radio_session_items(session_id,track_id,role,created_at) VALUES('radio',?1,'played',1)",
    "INSERT INTO metadata_entity_links VALUES(?1,'track','manual',1)",
  ] { db.execute(sql, [id]).unwrap(); }
  populate_podcast(&db);
  drop(db);
  let frontend = BTreeMap::from([
    ("zone-local-lyrics-v1".into(), serde_json::json!({"bindings": {(id): "local:manual.lrc"}, "providerBindings":{}, "queryOverrides":{}, "remoteCache":{}, "cache":{}})),
    ("zone-lyrics-timing-v1".into(), serde_json::json!({(format!("{id}|source")): {"offsetMs":250,"updatedAt":1}})),
    ("zone-lyrics-display-v1".into(), serde_json::json!({"translation": true})),
    ("zone-lyrics-providers-v1".into(), serde_json::json!([])),
    ("zone-metadata-providers-v1".into(), serde_json::json!({})),
  ]);
  let path = root.join("backup.zonemusic");
  export_backup(&source, &path, frontend.clone()).unwrap();
  let backup = read_backup(&path).unwrap();
  for name in TABLES { assert!(!backup.payload.tables[*name].rows.is_empty(), "fixture must exercise {name}"); }
  let (target_root, target) = fresh("target");
  let db = crate::music::open_music_db(&target).unwrap();
  populate_podcast(&db);
  let podcast_before = podcast_snapshot(&db);
  drop(db);
  let restored_frontend = restore_empty_backup(&target, &backup).unwrap();
  assert_eq!(restored_frontend, frontend);
  let recaptured = capture_backup(&target, restored_frontend.clone()).unwrap();
  assert_eq!(recaptured.payload.tables, backup.payload.tables);
  assert_eq!(recaptured.payload.settings, backup.payload.settings);
  let db = crate::music::open_music_db(&target).unwrap();
  let podcast_after = podcast_snapshot(&db);
  assert_eq!(podcast_after.0, podcast_before.0);
  assert_eq!(podcast_after.1, podcast_before.1);
  let retained_settings = |table: BackupTable| table.rows.into_iter().filter(|row| row[0] != Value::from("music.selected_playlist_id")).collect::<Vec<_>>();
  assert_eq!(retained_settings(podcast_after.2), retained_settings(podcast_before.2));
  drop(db);
  // Reopen through the production domain, then scan the same actual file.
  let reopened = MusicState::initialize_at(&target_root).unwrap();
  let before_scan = load_library_snapshot(&reopened).unwrap();
  assert!(before_scan.tracks.is_empty(), "restored paths must not become playable before verification");
  assert_eq!(before_scan.playback.queue, vec![id.clone(),id.clone()]);
  let scan = scan_and_store_library_controlled(&reopened, folders, &|| false, &|_| {}).unwrap();
  assert_eq!(scan.tracks.len(), 1);
  assert_eq!(scan.tracks[0].id, *id);
  let after = capture_backup(&reopened, restored_frontend).unwrap();
  for name in TABLES.iter().filter(|name| !matches!(**name, "music_tracks" | "music_folders")) {
    assert_eq!(after.payload.tables[*name], backup.payload.tables[*name], "rescan changed user data in {name}");
  }
  assert_eq!(after.payload.settings, backup.payload.settings);
  assert_eq!(after.payload.frontend, frontend);
  assert_eq!(fs::read(&audio).unwrap(), original_audio);
  assert_eq!(load_library_snapshot(&reopened).unwrap().playback.queue, vec![id.clone(), id.clone()]);
}

#[test]
fn restore_rejects_orphaned_local_identity_records_before_reattaching_a_track() {
  let (_,source)=fixture("local-identity-source");
  let backup=capture_backup(&source,BTreeMap::new()).unwrap();
  for (table,insert) in [
    ("music_identity_pending","INSERT INTO music_identity_pending(track_id,path,title,artist,revision,whole_sha256,token) VALUES('one','previous.wav','Previous','Artist','previous-revision','previous-digest','previous-token')"),
    ("music_identity_confirmations","INSERT INTO music_identity_confirmations(track_id,confirmed_at,whole_sha256) VALUES('one',123,'previous-digest')"),
  ] {
    let (_,target)=fresh(table);
    let db=crate::music::open_music_db(&target).unwrap();
    populate_podcast(&db);
    // A deliberately damaged isolated target: local records outlive a
    // catalog deleted with FK enforcement off. The incoming backup happens
    // to contain the same logical ID. Simply relying on the final FK check
    // would silently attach the stale local state to that restored ID.
    db.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
    db.execute_batch(insert).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    assert_eq!(db.query_row::<i64,_,_>("PRAGMA foreign_keys",[],|r|r.get(0)).unwrap(),1);
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get(0)).unwrap(),1);
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks",[],|r|r.get(0)).unwrap(),0);
    let mut remaining=ROW_LIMIT;
    let local_before=snapshot_table(&db,table,&mut remaining).unwrap();
    let podcast_before=podcast_snapshot(&db);
    let frontend_result=restore_empty_backup(&target,&backup);
    assert!(frontend_result.unwrap_err().contains("contains existing music data"));
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks",[],|r|r.get(0)).unwrap(),0);
    assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get(0)).unwrap(),1);
    let mut remaining=ROW_LIMIT;
    assert_eq!(snapshot_table(&db,table,&mut remaining).unwrap(),local_before);
    assert_eq!(podcast_snapshot(&db),podcast_before);
  }
}

#[test]
fn restore_rejects_existing_music_and_migrated_orphan_data_without_writing() {
  let (_, source) = fixture("source-refuse");
  let backup = capture_backup(&source, BTreeMap::new()).unwrap();
  for sql in [
    "UPDATE music_playlists SET name='Altered' WHERE id='favorites'",
    "INSERT INTO app_settings VALUES('music.legacy_library_schema_version','1',1)",
    "UPDATE app_settings SET value_json='\"done\"' WHERE key='migration.music_metadata_sqlite'",
    "INSERT INTO metadata_entities VALUES('orphan','track','name','manual-edit','manual','manual',100,1)",
    "INSERT INTO music_playlists VALUES('existing','Existing','','manual',0,NULL,1,1)",
  ] {
    let (_, target) = fresh("nonempty");
    let db = crate::music::open_music_db(&target).unwrap();
    db.execute_batch(sql).unwrap();
    drop(db);
    let before = fs::read(target.db_path()).unwrap();
    assert!(restore_empty_backup(&target, &backup).is_err(), "overwriting {sql}");
    assert_eq!(fs::read(target.db_path()).unwrap(), before);
  }
  // A shared home-pin primary-key collision cannot be resolved by replacing
  // the existing podcast pin, and must roll back preceding music inserts.
  let (_, collision) = fresh("podcast-pin-collision");
  let db = crate::music::open_music_db(&collision).unwrap();
  populate_podcast(&db);
  db.execute("UPDATE music_home_pins SET id='track:one' WHERE kind='podcastFeed'", []).unwrap();
  let podcast_before = podcast_snapshot(&db);
  let before = capture_backup(&collision, BTreeMap::new()).unwrap();
  assert!(restore_empty_backup(&collision, &backup).is_err());
  assert_eq!(podcast_snapshot(&db), podcast_before);
  assert_eq!(capture_backup(&collision, BTreeMap::new()).unwrap().payload.tables, before.payload.tables);
  let (_, target) = fixture("nonempty-full");
  let before = capture_backup(&target, BTreeMap::new()).unwrap();
  assert!(restore_empty_backup(&target, &backup).is_err());
  assert_eq!(capture_backup(&target, BTreeMap::new()).unwrap().payload.tables, before.payload.tables);
}

#[test]
fn restore_rolls_back_late_write_failure_and_detects_readback_mutation() {
  let (_, source) = fixture("source-rollback");
  let backup = capture_backup(&source, BTreeMap::from([("zone-lyrics-display-v1".into(), serde_json::json!({"fontSize": 18}))])).unwrap();
  for trigger in [
    "CREATE TRIGGER injected_failure BEFORE INSERT ON metadata_fields BEGIN SELECT RAISE(ABORT,'late failure'); END;",
    "CREATE TRIGGER injected_mutation AFTER INSERT ON metadata_fields BEGIN UPDATE music_tracks SET title='unexpected'; END;",
  ] {
    let (_, target) = fresh("rollback");
    let db = crate::music::open_music_db(&target).unwrap();
    populate_podcast(&db);
    db.execute_batch(trigger).unwrap();
    let podcast_before = podcast_snapshot(&db);
    drop(db);
    let before = capture_backup(&target, BTreeMap::new()).unwrap();
    assert!(restore_empty_backup(&target, &backup).is_err());
    let after = capture_backup(&target, BTreeMap::new()).unwrap();
    assert_eq!(after.payload.tables, before.payload.tables);
    assert_eq!(after.payload.settings, before.payload.settings);
    let db = crate::music::open_music_db(&target).unwrap();
    assert_eq!(podcast_snapshot(&db), podcast_before);
  }
}

#[test]
fn restore_rejects_invalid_backup_including_another_app_version_without_creating_files() {
  let (_, source) = fixture("source-version");
  let mut backup = capture_backup(&source, BTreeMap::new()).unwrap();
  let (_, target) = fresh("bad-backup");
  let before = capture_backup(&target, BTreeMap::new()).unwrap();
  backup.payload.app_version = "different-version".into();
  resign(&mut backup);
  assert!(restore_empty_backup(&target, &backup).is_err());
  backup.payload.app_version = env!("CARGO_PKG_VERSION").into();
  *cell(&mut backup, "music_playlist_items", "track_id") = Value::from("unknown-track");
  resign(&mut backup);
  assert!(restore_empty_backup(&target, &backup).is_err());
  assert_eq!(capture_backup(&target, BTreeMap::new()).unwrap().payload.tables, before.payload.tables);
  let missing = MusicState { db_path: target.db_path().with_file_name("missing.sqlite"), initialization_error: None, scan_versions: Default::default() };
  let good = capture_backup(&source, BTreeMap::new()).unwrap();
  assert!(restore_empty_backup(&missing, &good).is_err());
  assert!(!missing.db_path().exists());
}
#[test]
fn restore_preserves_historical_offline_track_id_and_refuses_reapplication() {
  let (root, source) = fixture("historical-offline-source");
  fs::remove_file(root.join("source.wav")).unwrap();
  let backup = capture_backup(&source, BTreeMap::new()).unwrap();
  let (_, target) = fresh("historical-offline-target");
  restore_empty_backup(&target, &backup).unwrap();
  let after = capture_backup(&target, BTreeMap::new()).unwrap();
  assert_eq!(after.payload.tables, backup.payload.tables);
  let snapshot = load_library_snapshot(&target).unwrap();
  assert!(snapshot.tracks.is_empty());
  assert_eq!(crate::music::open_music_db(&target).unwrap().query_row::<String,_,_>("SELECT id FROM music_tracks",[],|r|r.get(0)).unwrap(),"one");
  assert_eq!(snapshot.playback.queue, vec!["one"]);
  assert!(!root.join("source.wav").exists());
  assert!(restore_empty_backup(&target, &backup).is_err());
  let second = capture_backup(&target, BTreeMap::new()).unwrap();
  assert_eq!(second.payload.tables, after.payload.tables);
  assert_eq!(second.payload.settings, after.payload.settings);
}
#[test]
fn incomplete_audio_backup_v2_keeps_identity_and_user_data_through_rescan() {
  use crate::music::{scan_and_store_library_controlled, open_music_db};
  let (root,source)=fresh("incomplete-v1");
  let dir=root.join("media");
  fs::create_dir(&dir).unwrap();
  let audio=dir.join("track.wav");
  let full=wav(&audio);
  let folders=vec![crate::library::MusicFolder { path:dir.to_string_lossy().into_owned(), name:"Music".into() }];
  let scan = |state| scan_and_store_library_controlled(state,folders.clone(),&||false,&|_|{}).unwrap();
  let id=scan(&source).tracks[0].id.clone();
  let db=open_music_db(&source).unwrap();
  db.execute("INSERT INTO music_playlist_items(playlist_id,track_id,position,added_at) VALUES('favorites',?1,0,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES(?1,8,1)",[&id]).unwrap();
  let before=capture_backup(&source,BTreeMap::new()).unwrap();
  fs::write(&audio,&full[..100]).unwrap();
  let unavailable=scan(&source);
  assert!(unavailable.tracks.is_empty());
  let backup=capture_backup(&source,BTreeMap::new()).unwrap();
  let expected=["id","path","file_name","folder_path","extension","title","artist","album","album_artist","track_number","disc_number","year","duration_seconds","genres_json","cover_path","file_mtime_ms","file_size","added_at","missing","scanned_at","raw_tags_json"];
  // Preserve the existing exact order; folder_path follows path in V1.
  let mut expected=expected;
  expected.swap(2,3);
  assert_eq!(backup.version,VERSION);
  let v1=capture_backup_version(&source,BTreeMap::new(),LEGACY_VERSION).unwrap();
  assert_eq!(v1.payload.tables["music_tracks"].columns,expected);
  assert!(backup.payload.tables["music_tracks"].columns.contains(&"location_claimed".into()));
  assert_eq!(backup.payload.tables,before.payload.tables,"scan observations are not backup user data");
  assert!(restore_empty_backup(&source,&backup).is_err(),"non-empty source must never be overwritten");
  assert_eq!(capture_backup(&source,BTreeMap::new()).unwrap().payload.tables,backup.payload.tables);
  let (target_root,target)=fresh("incomplete-v1-restored");
  restore_empty_backup(&target,&backup).unwrap();
  let reopened=MusicState::initialize_at(&target_root).unwrap();
  assert!(scan(&reopened).tracks.is_empty(),"do not activate restored media without successful availability check");
  let after_bad=capture_backup(&reopened,BTreeMap::new()).unwrap();
  assert_eq!(after_bad.payload.tables,backup.payload.tables);
  fs::write(&audio,&full).unwrap();
  assert_eq!(scan(&reopened).tracks[0].id,id);
  let restored=load_library_snapshot(&reopened).unwrap();
  assert_eq!(restored.track_activity[&id].play_count,8);
  assert!(restored.playlists.iter().any(|p|p.id=="favorites"&&p.track_ids.contains(&id)));
  let recaptured=capture_backup(&reopened,BTreeMap::new()).unwrap();
  for name in TABLES.iter().filter(|name| !matches!(**name,"music_tracks"|"music_folders")) {
    assert_eq!(recaptured.payload.tables[*name],backup.payload.tables[*name]);
  }
}

#[test]
#[ignore = "requires previous-version isolated QA backup at ZONE_MUSIC_V1_COMPAT_FIXTURE"]
fn incomplete_audio_historical_backup_v1_real_artifact_validates_without_mutation() {
  let path=PathBuf::from(std::env::var_os("ZONE_MUSIC_V1_COMPAT_FIXTURE").expect("old V1 backup fixture"));
  let bytes=fs::read(&path).unwrap();
  let backup=read_backup(&path).unwrap();
  validate_backup(&backup).unwrap();
  assert_eq!(backup.version,1);
  assert!(!backup.payload.tables["music_tracks"].columns.contains(&"unavailable".into()));
  assert_eq!(fs::read(&path).unwrap(),bytes);
  let (_,target)=fresh("historical-v1-actual-restore");
  restore_empty_backup(&target,&backup).unwrap();
  let projected=capture_backup_version(&target,backup.payload.frontend.clone(),LEGACY_VERSION).unwrap();
  assert_eq!(projected.payload.tables,backup.payload.tables);
  assert_eq!(projected.payload.settings,backup.payload.settings);
  let db=crate::music::open_music_db(&target).unwrap();
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks WHERE identity_origin!='legacy' OR whole_sha256 IS NOT NULL",[],|r|r.get(0)).unwrap(),0);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_available_tracks",[],|r|r.get(0)).unwrap(),0);
  let id:String=db.query_row("SELECT id FROM music_tracks LIMIT 1",[],|r|r.get(0)).unwrap();
  assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_err());
  let (_,rollback)=fresh("historical-v1-actual-rollback");
  let rollback_db=crate::music::open_music_db(&rollback).unwrap();
  populate_podcast(&rollback_db);
  rollback_db.execute_batch("CREATE TRIGGER fail_v1_late BEFORE INSERT ON music_queue_items BEGIN SELECT RAISE(ABORT,'actual V1 injected failure'); END;").unwrap();
  let before=capture_backup(&rollback,BTreeMap::new()).unwrap();
  let podcast_before=podcast_snapshot(&rollback_db);
  assert!(restore_empty_backup(&rollback,&backup).is_err());
  let after=capture_backup(&rollback,BTreeMap::new()).unwrap();
  assert_eq!(before.payload.tables,after.payload.tables);
  assert_eq!(before.payload.settings,after.payload.settings);
  assert_eq!(podcast_snapshot(&rollback_db),podcast_before);
  assert_eq!(fs::read(&path).unwrap(),bytes);
}

#[test]
fn occurrence_v3_roundtrip_and_frozen_v1_v2_keep_ambiguous_legacy_position() {
  let (_,source)=fixture("queue-version-source");
  let save=|value|crate::music::save_playback_state(&source,serde_json::from_value(value).unwrap());
  save(serde_json::json!({"activeTrackId":"one","activeQueueEntryId":"one-b",
    "positionSeconds":1.25,"shuffle":true,"queueEntries":[{"entryId":"one-a","trackId":"one"},{"entryId":"one-b","trackId":"one"}],
    "shuffleOrder":["one-b","one-a"]})).unwrap();
  let v3=capture_backup(&source,BTreeMap::new()).unwrap();
  assert_eq!(v3.version,3);
  assert_eq!(v3.payload.tables["music_queue_items"].columns,["position","track_id","added_at","entry_id","shuffle_position"]);
  assert_eq!(v3.payload.tables["music_playback_state"].columns,["id","active_track_id","position_ms","shuffle","repeat_mode","volume","updated_at","active_queue_entry_id"]);
  let (_,new_target)=fresh("queue-v3-target");
  restore_empty_backup(&new_target,&v3).unwrap();
  let restored=load_library_snapshot(&new_target).unwrap();
  assert_eq!(restored.playback.queue,["one","one"]);
  assert_eq!(restored.playback.active_queue_entry_id.as_deref(),Some("one-b"));
  assert_eq!(restored.playback.shuffle_order.unwrap(),["one-b","one-a"]);
  assert_eq!(restored.playback.position_seconds,1.25);
  assert!(restored.tracks.is_empty(),"backup must not grant media authorization");
  assert_eq!(capture_backup(&new_target,BTreeMap::new()).unwrap().payload.tables,v3.payload.tables);
  for version in [LEGACY_VERSION,IDENTITY_VERSION] {
    let old=capture_backup_version(&source,BTreeMap::new(),version).unwrap();
    assert_eq!(old.payload.tables["music_queue_items"].columns,["position","track_id","added_at"]);
    assert_eq!(old.payload.tables["music_playback_state"].columns,["id","active_track_id","position_ms","shuffle","repeat_mode","volume","updated_at"]);
    assert_eq!(old.payload.tables["music_tracks"].columns.contains(&"location_claimed".into()),version==IDENTITY_VERSION);
    let (_,target)=fresh(&format!("queue-old-{version}"));
    restore_empty_backup(&target,&old).unwrap();
    let snapshot=load_library_snapshot(&target).unwrap();
    assert_eq!(snapshot.playback.queue,["one","one"]);
    assert_eq!(snapshot.playback.queue_entries.len(),2);
    assert_ne!(snapshot.playback.queue_entries[0].entry_id,snapshot.playback.queue_entries[1].entry_id);
    assert_eq!(snapshot.playback.active_track_id.as_deref(),Some("one"));
    assert_eq!(snapshot.playback.active_queue_entry_id,None);
    assert_eq!(snapshot.playback.position_seconds,1.25);
    assert!(snapshot.playback.shuffle && snapshot.playback.shuffle_order.is_none());
    assert_eq!(capture_backup_version(&target,BTreeMap::new(),version).unwrap().payload.tables,old.payload.tables);
    assert_eq!(snapshot.track_activity["one"].play_count,8);
  }
}

#[test]
fn invalid_occurrence_backup_or_late_restore_failure_is_atomic() {
  let (_,source)=fixture("queue-corruption-source");
  crate::music::save_playback_state(&source,serde_json::from_value(serde_json::json!({
    "activeTrackId":"one","activeQueueEntryId":"one-b","positionSeconds":73.0,"shuffle":true,
    "queueEntries":[{"entryId":"one-a","trackId":"one"},{"entryId":"one-b","trackId":"one"}],
    "shuffleOrder":["one-b","one-a"]
  })).unwrap()).unwrap();
  let (_,target)=fresh("queue-corrupt-target");
  let db=crate::music::open_music_db(&target).unwrap();
  populate_podcast(&db);
  let podcast_before=podcast_snapshot(&db);
  let before=capture_backup(&target,BTreeMap::new()).unwrap();
  // Checksum-valid invalid cursor, duplicate and incomplete shuffle ranks.
  for variant in 0..4 {
    let mut corrupt=capture_backup(&source,BTreeMap::new()).unwrap();
    match variant {
      0 => *cell(&mut corrupt,"music_playback_state","active_queue_entry_id")=Value::from("foreign"),
      1 => {
        let table=corrupt.payload.tables.get_mut("music_queue_items").unwrap();
        let rank=table.columns.iter().position(|n|n=="shuffle_position").unwrap();
        table.rows[0][rank]=Value::Null;
      }
      2 => {
        let table=corrupt.payload.tables.get_mut("music_queue_items").unwrap();
        let rank=table.columns.iter().position(|n|n=="shuffle_position").unwrap();
        table.rows[0][rank]=table.rows[1][rank].clone();
      }
      _ => {
        // V2's identity evidence checks still apply after changing latest VERSION.
        corrupt=capture_backup_version(&source,BTreeMap::new(),IDENTITY_VERSION).unwrap();
        *cell(&mut corrupt,"music_tracks","whole_sha256")=Value::from("z".repeat(64));
      }
    }
    resign(&mut corrupt);
    assert!(restore_empty_backup(&target,&corrupt).is_err());
    assert_eq!(capture_backup(&target,BTreeMap::new()).unwrap().payload.tables,before.payload.tables);
    assert_eq!(podcast_snapshot(&db),podcast_before);
  }
  db.execute_batch("CREATE TRIGGER fail_occurrence_restore BEFORE INSERT ON music_queue_items WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'late occurrence insertion failed'); END;").unwrap();
  let backup=capture_backup(&source,BTreeMap::new()).unwrap();
  assert!(restore_empty_backup(&target,&backup).is_err());
  assert_eq!(capture_backup(&target,BTreeMap::new()).unwrap().payload.tables,before.payload.tables);
  assert_eq!(podcast_snapshot(&db),podcast_before);
}
