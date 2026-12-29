use super::*;
use crate::{library::{MusicFolder,Track},music::{MusicState,load_library_snapshot,open_music_db,scan_and_store_library_controlled}};
use std::{fs,path::{Path,PathBuf},sync::atomic::{AtomicU64,Ordering}};

static NEXT:AtomicU64=AtomicU64::new(0);
struct Fixture{root:PathBuf,state:MusicState,folder:MusicFolder}
impl Fixture{
  fn new()->Self{
    let root=std::env::temp_dir().join(format!("zone-track-identity-{}-{}-{}",std::process::id(),crate::db::unix_millis(),NEXT.fetch_add(1,Ordering::Relaxed)));
    let media=root.join("media");fs::create_dir_all(&media).unwrap();
    let state=MusicState::initialize_at(&root).unwrap();
    let folder=MusicFolder{path:media.to_string_lossy().into_owned(),name:"Music".into()};Self{root,state,folder}
  }
  fn path(&self,name:&str)->PathBuf{Path::new(&self.folder.path).join(name)}
  fn scan(&self)->Vec<Track>{scan_and_store_library_controlled(&self.state,vec![self.folder.clone()],&||false,&|_|{}).unwrap().tracks}
  fn db(&self)->Connection{open_music_db(&self.state).unwrap()}
}
impl Drop for Fixture{fn drop(&mut self){let _=fs::remove_dir_all(&self.root);}}
fn chunk(out:&mut Vec<u8>,id:&[u8;4],data:&[u8]){out.extend(id);out.extend((data.len() as u32).to_le_bytes());out.extend(data);if data.len()%2!=0{out.push(0);}}
fn wav(path:&Path,title:&[u8],different:bool)->Vec<u8>{
  let mut fmt=Vec::new();fmt.extend(1u16.to_le_bytes());fmt.extend(1u16.to_le_bytes());fmt.extend(8000u32.to_le_bytes());fmt.extend(16000u32.to_le_bytes());fmt.extend(2u16.to_le_bytes());fmt.extend(16u16.to_le_bytes());
  let mut pcm=Vec::new();for i in 0..16000u32{let sample=if different&&i>=4000&&i<5000{(i as i16).wrapping_add(1234)}else{(i%128) as i16*100-6400};pcm.extend(sample.to_le_bytes());}
  let mut tag=b"INFO".to_vec();chunk(&mut tag,b"INAM",title);
  let mut body=b"WAVE".to_vec();chunk(&mut body,b"fmt ",&fmt);chunk(&mut body,b"LIST",&tag);chunk(&mut body,b"data",&pcm);
  let mut bytes=b"RIFF".to_vec();bytes.extend((body.len() as u32).to_le_bytes());bytes.extend(body);fs::write(path,&bytes).unwrap();bytes
}
fn by_name<'a>(tracks:&'a[Track],name:&str)->&'a Track{tracks.iter().find(|t|t.file_name==name).unwrap()}

#[test]
fn larger_than_scan_budget_still_establishes_a_selected_baseline(){
  use std::io::Write;
  let f=Fixture::new();let path=f.path("large.wav");
  // Complete mono PCM WAV with real data extent above the per-scan budget.
  // The fixture is silent; no external media is copied or decoded.
  let data_bytes=(BASELINE_BYTES_PER_SCAN as u32)+4096;
  let mut header=b"RIFF".to_vec();header.extend((data_bytes+36).to_le_bytes());
  header.extend(b"WAVEfmt ");header.extend(16u32.to_le_bytes());header.extend(1u16.to_le_bytes());
  header.extend(1u16.to_le_bytes());header.extend(8000u32.to_le_bytes());header.extend(16000u32.to_le_bytes());
  header.extend(2u16.to_le_bytes());header.extend(16u16.to_le_bytes());header.extend(b"data");header.extend(data_bytes.to_le_bytes());
  let mut file=fs::File::create(&path).unwrap();file.write_all(&header).unwrap();file.set_len(44+u64::from(data_bytes)).unwrap();drop(file);
  let first=f.scan().remove(0);let id=first.id.clone();let db=f.db();let before=load(&db).unwrap().remove(0);
  assert_eq!(before.whole,None); assert_eq!(before.size,Some(i64::from(data_bytes)+44));
  // A second ordinary scan still honors the budget. Selected playback does
  // the on-demand authorized verification rather than blocking an entire scan.
  assert_eq!(f.scan()[0].id,id);assert!(load(&db).unwrap()[0].whole.is_none());
  let source=crate::music::media_source::open_registered_source(&db,&id,&||false).unwrap();
  let after=load(&db).unwrap().remove(0);assert_eq!(after.whole.as_deref(),Some(source.raw_digest.as_str()));
  assert_eq!(after.id,before.id);assert_eq!(after.origin,before.origin);assert!(source.still_current(&db));
  assert_eq!(first.source_revision,after.revision);
  let mut stream=zone_playback::Stream::open_file(source.file,&source.path).unwrap();
  assert!(stream.duration().unwrap()>4000.0);let mut samples=[[0f32;2];8];assert_eq!(stream.read(&mut samples).unwrap(),8);
  drop(stream);
  let selected=f.scan().remove(0);assert_eq!(selected.id,id);assert_eq!(selected.source_revision,first.source_revision);
}

#[test]
fn source_revision_projection_survives_snapshot_and_changes_with_a_real_tag_edit(){
  let f=Fixture::new();let path=f.path("song.wav");wav(&path,b"old title\0",false);
  let before=f.scan().remove(0);assert!(before.source_revision.is_some());
  let snapshot=load_library_snapshot(&f.state).unwrap();assert_eq!(snapshot.tracks[0].source_revision,before.source_revision);
  wav(&path,b"new title\0",false);
  let after=crate::music::scan_with_changes(&f.state,vec![f.folder.clone()],Some(&[path.to_string_lossy().into_owned()]),&||false,&|_|{}).unwrap().tracks.remove(0);
  assert_eq!(after.id,before.id);assert_ne!(after.source_revision,before.source_revision);assert_eq!(load_library_snapshot(&f.state).unwrap().tracks[0].source_revision,after.source_revision);
}

#[test]
fn real_move_copy_tag_replacement_and_unavailable_preserve_identity_relations(){
  let f=Fixture::new();let path=f.path("A.wav");let first=wav(&path,b"Title A\0",false);
  let initial=f.scan();let id=initial[0].id.clone();assert!(id.starts_with("t-"));
  let db=f.db();let before=load(&db).unwrap();assert!(before[0].whole.is_some()&&before[0].audio.is_some());
  db.execute("INSERT INTO music_playlist_items VALUES('favorites',?1,0,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES(?1,8,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_play_sessions(id,track_id,started_at) VALUES('listen',?1,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_playback_state(id,active_track_id,position_ms,updated_at) VALUES(1,?1,250,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_queue_items(position,track_id,added_at) VALUES(0,?1,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_queue_items(position,track_id,added_at) VALUES(1,?1,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_play_history VALUES(0,?1,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_home_pins(id,kind,target_id,position,created_at) VALUES('pin','track',?1,0,1)",[&id]).unwrap();
  db.execute_batch("INSERT INTO metadata_entities VALUES('manual','track','Old','manual','Manual','manual',100,1);INSERT INTO metadata_fields VALUES('manual','title','\"Edited title\"','manual',100,1,NULL,1);INSERT INTO podcast_feeds(id,feed_url,title,last_fetched_at) VALUES('feed','https://example.invalid/feed','Podcast',1);").unwrap();
  db.execute("INSERT INTO metadata_entity_links VALUES(?1,'track','manual',1)",[&id]).unwrap();
  let refs=load_library_snapshot(&f.state).unwrap();
  let retag=wav(&path,b"Title B\0",false);assert_eq!(retag.len(),first.len());
  let after_tag=f.scan();assert_eq!(by_name(&after_tag,"A.wav").id,id);
  let after_evidence=load(&db).unwrap();assert_ne!(after_evidence[0].whole,before[0].whole);assert_eq!(after_evidence[0].audio,before[0].audio);
  let copy=f.path("Copy.wav");fs::copy(&path,&copy).unwrap();
  let copied=f.scan();let copy_id=by_name(&copied,"Copy.wav").id.clone();assert_ne!(copy_id,id);assert_eq!(copied.len(),2);
  let renamed=f.path("Moved.wav");fs::rename(&path,&renamed).unwrap();
  let moved=f.scan();
  #[cfg(windows)] {assert!(before[0].object.is_some(),"NTFS fixture must expose real file identity");assert_eq!(by_name(&moved,"Moved.wav").id,id);}
  #[cfg(not(windows))] {return;}
  let replaced=wav(&renamed,b"Title B\0",true);assert_eq!(retag.len(),replaced.len());
  let after_replacement=f.scan();let new_id=by_name(&after_replacement,"Moved.wav").id.clone();assert_ne!(new_id,id);assert_ne!(new_id,copy_id);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks WHERE path=?1",[renamed.to_str().unwrap()],|r|r.get(0)).unwrap(),2);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_available_tracks WHERE id=?1",[&id],|r|r.get(0)).unwrap(),0);
  assert_eq!(db.query_row::<i64,_,_>("SELECT play_count FROM music_track_stats WHERE track_id=?1",[&id],|r|r.get(0)).unwrap(),8);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_track_stats WHERE track_id=?1",[&new_id],|r|r.get(0)).unwrap(),0);
  fs::write(&renamed,&replaced[..100]).unwrap();let damaged=f.scan();assert!(damaged.iter().all(|t|t.id!=new_id));
  assert_eq!(db.query_row::<i64,_,_>("SELECT unavailable FROM music_tracks WHERE id=?1",[&new_id],|r|r.get(0)).unwrap(),1);
  assert_eq!(db.query_row::<i64,_,_>("SELECT location_claimed FROM music_tracks WHERE id=?1",[&id],|r|r.get(0)).unwrap(),0);
  fs::write(&renamed,&replaced).unwrap();assert_eq!(by_name(&f.scan(),"Moved.wav").id,new_id);
  assert!(scan_and_store_library_controlled(&f.state,vec![],&||false,&|_|{}).unwrap().tracks.is_empty());assert_eq!(by_name(&f.scan(),"Moved.wav").id,new_id);
  let reopened=MusicState::initialize_at(&f.root).unwrap();let final_snapshot=load_library_snapshot(&reopened).unwrap();
  assert_eq!(serde_json::to_value(&refs.playback).unwrap(),serde_json::to_value(&final_snapshot.playback).unwrap());
  assert_eq!(serde_json::to_value(&refs.playlists).unwrap(),serde_json::to_value(&final_snapshot.playlists).unwrap());
  assert_eq!(serde_json::to_value(&refs.home_pins).unwrap(),serde_json::to_value(&final_snapshot.home_pins).unwrap());
  assert_eq!(db.query_row::<String,_,_>("SELECT track_id FROM metadata_entity_links WHERE entity_id='manual'",[],|r|r.get(0)).unwrap(),id);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_play_sessions WHERE id='listen' AND track_id=?1",[&id],|r|r.get(0)).unwrap(),1);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM podcast_feeds WHERE id='feed'",[],|r|r.get(0)).unwrap(),1);
  assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get(0)).unwrap(),0);
  let backup=crate::music::backup::capture_backup(&f.state,Default::default()).unwrap();
  let restored=Fixture::new();crate::music::backup::restore_empty_backup(&restored.state,&backup).unwrap();
  let target_db=restored.db();
  assert_eq!(target_db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_tracks WHERE path=?1",[renamed.to_str().unwrap()],|r|r.get(0)).unwrap(),2);
  assert_eq!(target_db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_available_tracks WHERE id=?1",[&id],|r|r.get(0)).unwrap(),0);
  assert_eq!(target_db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_available_tracks",[],|r|r.get(0)).unwrap(),0);
  assert!(load_library_snapshot(&restored.state).unwrap().tracks.is_empty());
  let restored_leases=crate::music::media_source::MediaLeases::default();
  assert!(restored_leases.acquire(&target_db,&new_id,None).is_err());
  assert!(crate::music::media_source::open_registered_source(&target_db,&id,&||false).is_err());
  assert_eq!(load_library_snapshot(&restored.state).unwrap().playback.queue,vec![id.clone(),id.clone()]);
  let after=scan_and_store_library_controlled(&restored.state,vec![f.folder.clone()],&||false,&|_|{}).unwrap();
  assert_eq!(after.tracks.len(),2);
  assert_eq!(by_name(&after.tracks,"Moved.wav").id,new_id);
  assert_eq!(by_name(&after.tracks,"Copy.wav").id,copy_id);
  assert!(after.tracks.iter().all(|t|t.id!=id));
  let token=restored_leases.acquire(&target_db,&new_id,None).unwrap();
  restored_leases.release(&token);
  assert!(crate::music::media_source::open_registered_source(&target_db,&id,&||false).is_err());
}

#[test]
fn old_non_path_id_same_path_gets_provisional_baseline_not_a_new_identity(){
  let f=Fixture::new();let path=f.path("Legacy.wav");wav(&path,b"Old title\0",false);
  let legacy=serde_json::json!({"folders":[{"path":f.folder.path,"name":"Music"}],"tracks":[{"id":"historic-id-not-derived-from-path","path":path.to_string_lossy(),"file_name":"Legacy.wav","title":"Old title","artist":"A","album":"B","album_artist":"A","extension":"wav","genres":[]}],"queue":["historic-id-not-derived-from-path"]});
  crate::music::import_legacy_player_state(&f.state,serde_json::from_value(legacy).unwrap()).unwrap();
  let db=f.db();let record_before=load(&db).unwrap();assert!(record_before[0].whole.is_none());
  let after=f.scan();assert_eq!(after[0].id,"historic-id-not-derived-from-path");
  let record_after=load(&db).unwrap();assert_eq!(record_after[0].origin,"legacy");assert!(record_after[0].whole.is_some());assert_eq!(after.len(),1);
}

#[test]
fn unconfirmed_legacy_change_does_not_inherit_or_replace(){
  let f=Fixture::new();let path=f.path("Legacy.wav");wav(&path,b"Old title\0",false);
  let legacy=serde_json::json!({"folders":[{"path":f.folder.path,"name":"Music"}],"tracks":[{"id":"legacy-old","path":path.to_string_lossy(),"file_name":"Legacy.wav","title":"Old title","artist":"A","album":"B","album_artist":"A","extension":"wav","genres":[]}],"queue":["legacy-old"]});
  crate::music::import_legacy_player_state(&f.state,serde_json::from_value(legacy).unwrap()).unwrap();
  // An affirmative old size mismatch (no historical content evidence) must
  // not be repaired by claiming the current media as a new old recording.
  let db=f.db();db.execute("UPDATE music_tracks SET file_size=1 WHERE id='legacy-old'",[]).unwrap();
  assert!(f.scan().is_empty());assert_eq!(load(&db).unwrap().len(),1);
  assert_eq!(db.query_row::<bool,_,_>("SELECT unavailable FROM music_tracks WHERE id='legacy-old'",[],|r|r.get(0)).unwrap(),true);
}

#[cfg(windows)]
#[test]
fn hardlinks_with_multiple_names_remain_independent_and_do_not_transfer_ambiguous_move(){
  let f=Fixture::new();let first=f.path("First.wav");wav(&first,b"same\0",false);
  let initial=f.scan();let old=initial[0].id.clone();let hard=f.path("Hard.wav");fs::hard_link(&first,&hard).unwrap();
  let second=f.scan();let hard_id=by_name(&second,"Hard.wav").id.clone();assert_ne!(old,hard_id);
  fs::rename(&first,f.path("Moved.wav")).unwrap();let third=f.scan();
  assert_eq!(by_name(&third,"Hard.wav").id,hard_id);assert_ne!(by_name(&third,"Moved.wav").id,old);
  assert_eq!(f.db().query_row::<i64,_,_>("SELECT missing FROM music_tracks WHERE id=?1",[&old],|r|r.get(0)).unwrap(),1);
}
#[test]
fn unsupported_container_tag_change_is_pending_not_silent_new_recording(){
  let f=Fixture::new();let path=f.path("Album.m4a");
  let original=include_bytes!("../../../tests/fixtures/track-identity/Encoded.m4a");
  let edited=include_bytes!("../../../tests/fixtures/track-identity/Retagged.m4a");
  fs::write(&path,original).unwrap(); let original_scan=f.scan();let id=original_scan[0].id.clone();
  let db=f.db();let before=load(&db).unwrap();assert!(before[0].whole.is_some()&&before[0].audio.is_none());
  fs::write(&path,edited).unwrap();assert!(f.scan().is_empty());assert_eq!(load(&db).unwrap().len(),1);
  assert_eq!(db.query_row::<i64,_,_>("SELECT location_claimed FROM music_tracks WHERE id=?1",[&id],|r|r.get(0)).unwrap(),1);
  let conflicts=crate::music::list_identity_conflicts(&f.state).unwrap();assert_eq!(conflicts.len(),1);assert_eq!(conflicts[0].track_id,id);
  fs::write(&path,original).unwrap();assert_eq!(f.scan()[0].id,id);
  assert!(crate::music::list_identity_conflicts(&f.state).unwrap().is_empty());
}

#[test]
fn human_choice_resolves_actual_m4a_tag_change_without_stealing_user_history(){
  for same in [false,true] {
    let f=Fixture::new();let path=f.path("Song.m4a");
    let original=include_bytes!("../../../tests/fixtures/track-identity/Encoded.m4a");
    let edited=include_bytes!("../../../tests/fixtures/track-identity/Retagged.m4a");
    fs::write(&path,original).unwrap();let id=f.scan()[0].id.clone();let db=f.db();
    db.execute("INSERT INTO music_playlist_items VALUES('favorites',?1,0,1)",[&id]).unwrap();
    db.execute("INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES(?1,8,1)",[&id]).unwrap();
    fs::write(&path,edited).unwrap();assert!(f.scan().is_empty());
    let mut conflict=crate::music::list_identity_conflicts(&f.state).unwrap().remove(0);
    assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_err());
    let before=load(&db).unwrap();
    fs::write(&path,original).unwrap();
    assert!(crate::music::resolve_identity_conflict(&f.state,&id,&conflict.token,same,&||false).is_err());
    assert_eq!(load(&db).unwrap(),before);
    assert_eq!(f.scan()[0].id,id);
    fs::write(&path,edited).unwrap();assert!(f.scan().is_empty());
    let next=crate::music::list_identity_conflicts(&f.state).unwrap().remove(0);assert_ne!(conflict.token,next.token);conflict=next;
    assert!(crate::music::resolve_identity_conflict(&f.state,&id,"invalid-token",same,&||false).is_err());
    let resolved=crate::music::resolve_identity_conflict(&f.state,&id,&conflict.token,same,&||false).unwrap();
    assert_eq!(resolved==id,same);
    assert!(crate::music::list_identity_conflicts(&f.state).unwrap().is_empty());
    assert_eq!(db.query_row::<i64,_,_>("SELECT play_count FROM music_track_stats WHERE track_id=?1",[&id],|r|r.get(0)).unwrap(),8);
    assert_eq!(db.query_row::<String,_,_>("SELECT track_id FROM music_playlist_items WHERE playlist_id='favorites'",[],|r|r.get(0)).unwrap(),id);
    let selected=crate::music::media_source::open_registered_source(&db,&resolved,&||false).unwrap();
    let mut stream=zone_playback::Stream::open_file(selected.file,&selected.path).unwrap();assert!(stream.read(&mut [[0f32;2];32]).unwrap()>0);drop(stream);
    if same {
      assert_eq!(db.query_row::<String,_,_>("SELECT identity_origin FROM music_tracks WHERE id=?1",[&id],|r|r.get(0)).unwrap(),"legacy");
      assert_eq!(db.query_row::<String,_,_>("SELECT whole_sha256 FROM music_identity_confirmations WHERE track_id=?1",[&id],|r|r.get(0)).unwrap(),load_one(&db,&id).unwrap().unwrap().whole.unwrap());
    }else{
      assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_err());
      assert!(!load_one(&db,&id).unwrap().unwrap().claimed);
      assert_eq!(db.query_row::<i64,_,_>("SELECT COUNT(*) FROM music_track_stats WHERE track_id=?1",[&resolved],|r|r.get(0)).unwrap(),0);
    }
    assert_eq!(f.scan()[0].id,resolved);
  }
}

#[test]
fn damaged_or_disabled_candidate_cannot_be_adopted(){
  let f=Fixture::new();let path=f.path("Song.m4a");
  fs::write(&path,include_bytes!("../../../tests/fixtures/track-identity/Encoded.m4a")).unwrap();
  let id=f.scan()[0].id.clone();
  fs::write(&path,include_bytes!("../../../tests/fixtures/track-identity/Retagged.m4a")).unwrap();
  assert!(f.scan().is_empty());let token=crate::music::list_identity_conflicts(&f.state).unwrap().remove(0).token;
  std::fs::write(&path,b"invalid truncated audio").unwrap();assert!(f.scan().is_empty());
  assert!(crate::music::list_identity_conflicts(&f.state).unwrap().is_empty());
  assert!(crate::music::resolve_identity_conflict(&f.state,&id,&token,false,&||false).is_err());
  fs::write(&path,include_bytes!("../../../tests/fixtures/track-identity/Retagged.m4a")).unwrap();assert!(f.scan().is_empty());
  let token=crate::music::list_identity_conflicts(&f.state).unwrap().remove(0).token;
  let db=f.db();db.execute("UPDATE music_folders SET enabled=0 WHERE path=?1",[&f.folder.path]).unwrap();
  assert!(crate::music::list_identity_conflicts(&f.state).unwrap().is_empty());
  assert!(crate::music::resolve_identity_conflict(&f.state,&id,&token,true,&||false).is_err());
}

#[test]
fn valid_four_channel_compatibility_candidate_can_be_resolved_after_native_rejection(){
  use tauri::http::{Request,StatusCode,header};
  fn surround(path:&Path,frames:u32)->Vec<u8>{
    let mut fmt=Vec::new();fmt.extend(1u16.to_le_bytes());fmt.extend(4u16.to_le_bytes());fmt.extend(8000u32.to_le_bytes());fmt.extend(64000u32.to_le_bytes());fmt.extend(8u16.to_le_bytes());fmt.extend(16u16.to_le_bytes());
    let mut pcm=Vec::new();for i in 0..frames*4{pcm.extend((i.wrapping_mul(7) as i16).to_le_bytes());}
    let mut body=b"WAVE".to_vec();chunk(&mut body,b"fmt ",&fmt);chunk(&mut body,b"data",&pcm);
    let mut bytes=b"RIFF".to_vec();bytes.extend((body.len() as u32).to_le_bytes());bytes.extend(body);fs::write(path,&bytes).unwrap();bytes
  }
  let f=Fixture::new();let path=f.path("Surround.wav");surround(&path,8000);
  let id=f.scan()[0].id.clone();let db=f.db();db.execute("INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES(?1,8,1)",[&id]).unwrap();
  let replacement=surround(&path,12000);
  // Actual old candidate predicate depended on this same native decoder.
  // A real playable compatibility WAV fails it solely due to channel count.
  assert_eq!(zone_playback::Stream::open_file(fs::File::open(&path).unwrap(),&path).err(),Some(zone_playback::Failure::Unsupported));
  assert!(f.scan().is_empty());let pending=crate::music::list_identity_conflicts(&f.state).unwrap().remove(0);
  let new_id=crate::music::resolve_identity_conflict(&f.state,&id,&pending.token,false,&||false).unwrap();assert_ne!(new_id,id);
  assert_eq!(db.query_row::<i64,_,_>("SELECT play_count FROM music_track_stats WHERE track_id=?1",[&id],|r|r.get(0)).unwrap(),8);
  let leases=crate::music::media_source::MediaLeases::default();let token=leases.acquire(&db,&new_id,None).unwrap();
  let request=Request::builder().uri(format!("zone-audio://localhost/music-{token}")).header(header::RANGE,"bytes=44-123").body(Vec::new()).unwrap();
  let response=crate::audio_protocol::serve_registered_audio_protocol(request,None,Some(&f.state),None,&leases);
  assert_eq!(response.status(),StatusCode::PARTIAL_CONTENT);assert_eq!(response.body(),&replacement[44..124]);
  leases.release(&token);assert!(leases.acquire(&db,&id,None).is_err());
  assert_eq!(f.scan()[0].id,new_id);
}
#[cfg(windows)]
#[test]
fn selected_source_checks_raw_witness_even_if_ntfs_revision_is_spoofed(){
  use std::io::{Seek,SeekFrom,Write};
  use std::os::windows::io::AsRawHandle;
  use windows::Win32::{Foundation::HANDLE,Storage::FileSystem::{FILE_BASIC_INFO,FileBasicInfo,GetFileInformationByHandleEx,SetFileInformationByHandle}};
  let f=Fixture::new();let path=f.path("A.wav");let original=wav(&path,b"Original\0",false);
  let id=f.scan()[0].id.clone();let db=f.db();
  let before=crate::file_version::file_version(&fs::File::open(&path).unwrap()).unwrap();
  assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_ok());
  let mut writer=fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
  let handle=HANDLE(writer.as_raw_handle());let mut info=FILE_BASIC_INFO::default();
  unsafe{GetFileInformationByHandleEx(handle,FileBasicInfo,(&raw mut info).cast(),std::mem::size_of::<FILE_BASIC_INFO>() as u32).unwrap();}
  writer.seek(SeekFrom::Start(1000)).unwrap();writer.write_all(&[1,2,3,4,5,6,7,8]).unwrap();writer.sync_all().unwrap();
  info.FileAttributes=0;
  unsafe{SetFileInformationByHandle(handle,FileBasicInfo,(&raw const info).cast(),std::mem::size_of::<FILE_BASIC_INFO>() as u32).unwrap();}
  drop(writer);
  let after=crate::file_version::file_version(&fs::File::open(&path).unwrap()).unwrap();
  assert_eq!(before,after,"fixture must restore all actual revision observations");
  assert_ne!(fs::read(path).unwrap(),original);
  let error=crate::music::media_source::open_registered_source(&db,&id,&||false).err().unwrap();
  assert!(error.contains("content differs"),"{error}");
  assert_eq!(crate::music::media_source::MediaLeases::default().acquire(&db,&id,None).err().unwrap(),error);
}

#[cfg(windows)]
#[test]
fn native_checked_handle_and_web_ranges_never_reopen_a_replaced_path(){
  use tauri::http::{Request,StatusCode,header};
  let f=Fixture::new();let path=f.path("A.wav");let original=wav(&path,b"Title\0",false);
  let id=f.scan()[0].id.clone();let db=f.db();
  db.execute("INSERT INTO music_track_stats(track_id,play_count,updated_at) VALUES(?1,8,1)",[&id]).unwrap();
  db.execute("INSERT INTO music_queue_items(position,track_id,added_at) VALUES(0,?1,1)",[&id]).unwrap();
  let source=crate::music::media_source::open_registered_source(&db,&id,&||false).unwrap();
  let leases=crate::music::media_source::MediaLeases::default();
  let token=leases.acquire(&db,&id,None).unwrap();
  let uri=format!("zone-audio://localhost/music-{token}");
  let request=|uri:&str,start:usize,end:usize|Request::builder().uri(uri).header(header::RANGE,format!("bytes={start}-{end}")).body(Vec::new()).unwrap();
  let read=|uri:&str,start:usize,end:usize|crate::audio_protocol::serve_registered_audio_protocol(request(uri,start,end),None,Some(&f.state),None,&leases);
  assert_eq!(read(&uri,100,199).body(),&original[100..200]);
  let raw=format!("zone-audio://localhost/{}",path.to_string_lossy().replace('\\',"/"));
  assert_eq!(read(&raw,0,43).status(),StatusCode::NOT_FOUND);
  // Active reads deny mutation but allow rename, and an opened handle still
  // reads the original bytes when another file takes its former name.
  assert!(fs::OpenOptions::new().write(true).open(&path).is_err());
  fs::rename(&path,f.path("Moved.wav")).unwrap();
  let replacement=wav(&path,b"Title\0",true);
  let late=read(&uri,8200,8400);
  assert!(late.status()==StatusCode::NOT_FOUND || late.body()==&original[8200..8401]);
  assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_err());
  let mut native=zone_playback::Stream::open_file(source.file,&source.path).unwrap();
  let mut pcm=[[0f32;2];4200];let mut total=0;
  while total<pcm.len(){let n=native.read(&mut pcm[total..]).unwrap();if n==0{break;}total+=n;}
  assert_eq!(total,4200);
  let old=((4100%128) as i16*100-6400) as f32/32768.;
  assert!((pcm[4100][0]-old).abs()<0.0001);
  drop(native);
  let scanned=f.scan();let new_id=by_name(&scanned,"A.wav").id.clone();assert_ne!(new_id,id);
  assert_eq!(read(&uri,0,43).status(),StatusCode::NOT_FOUND);
  assert!(crate::music::media_source::open_registered_source(&db,&id,&||false).is_err());
  let new_token=leases.acquire(&db,&new_id,None).unwrap();
  let new_uri=format!("zone-audio://localhost/music-{new_token}");
  let ranges=[(8300,8500),(0,43),(500,900),(2000,2100)];
  std::thread::scope(|scope|for (start,end) in ranges {
    let state=f.state.clone();let media=leases.clone();let uri=new_uri.clone();let expected=&replacement[start..=end];
    scope.spawn(move||{
      let request=Request::builder().uri(uri).header(header::RANGE,format!("bytes={start}-{end}")).body(Vec::new()).unwrap();
      let response=crate::audio_protocol::serve_registered_audio_protocol(request,None,Some(&state),None,&media);
      assert_eq!(response.status(),StatusCode::PARTIAL_CONTENT);assert_eq!(response.body(),expected);
    });
  });
  assert_eq!(db.query_row::<i64,_,_>("SELECT play_count FROM music_track_stats WHERE track_id=?1",[&id],|r|r.get(0)).unwrap(),8);
  assert_eq!(db.query_row::<String,_,_>("SELECT track_id FROM music_queue_items WHERE position=0",[],|r|r.get(0)).unwrap(),id);
  assert!(scan_and_store_library_controlled(&f.state,vec![],&||false,&|_|{}).unwrap().tracks.is_empty());
  assert_eq!(read(&new_uri,0,43).status(),StatusCode::NOT_FOUND);
  let restored=f.scan();assert_eq!(by_name(&restored,"A.wav").id,new_id);
  let token=leases.acquire(&db,&new_id,None).unwrap();
  leases.release(&token);
  assert_eq!(read(&format!("zone-audio://localhost/music-{token}"),0,43).status(),StatusCode::NOT_FOUND);
  assert!(fs::OpenOptions::new().write(true).open(&path).is_ok());
}
