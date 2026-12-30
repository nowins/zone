//! Serial writes off the device and command threads. The writer is shared by
//! consecutive loads, so an old checkpoint cannot overtake a new track.
use crate::music::{
  end_play_session, save_playback_state, start_play_session, MusicPlaySessionEndInput,
  MusicPlaySessionEndResult, MusicPlaySessionStartInput, MusicPlaybackStateInput, MusicState,
};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};
use zone_playback::session::{Listen, Outcome, Repeat};

pub(super) type Settlement = Arc<dyn Fn(Result<MusicPlaySessionEndResult, ()>) + Send + Sync>;

use zone_playback::transport::{Checkpoint, Storage};

enum Write {
  Start(Listen),
  Finish(Listen, Outcome),
  Save(MusicPlaybackStateInput),
  Flush(oneshot::Sender<bool>),
}

fn ms(seconds: f64) -> Option<i64> {
  Some((seconds * 1000.0).round() as i64)
}

fn apply(state: &MusicState, write: &Write) -> Result<Option<MusicPlaySessionEndResult>, String> {
  let source = |listen: &Listen| Some(if listen.restart { "restart" } else { "queue" }.into());
  match write {
    Write::Start(l) => start_play_session(
      state,
      MusicPlaySessionStartInput {
        session_id: l.id.clone(),
        track_id: l.track.clone(),
        start_position_ms: ms(l.start),
        duration_ms: ms(l.duration),
        source: source(l),
      },
    )?,
    Write::Finish(l, outcome) => {
      return end_play_session(
        state,
        MusicPlaySessionEndInput {
          session_id: l.id.clone(),
          track_id: l.track.clone(),
          start_position_ms: ms(l.start),
          duration_ms: ms(l.duration),
          source: source(l),
          listened_ms: ms(l.seconds),
          max_progress_ms: ms(l.max_progress),
          end_position_ms: ms(l.position),
          outcome: match outcome {
            Outcome::Completed => "completed",
            Outcome::Skipped => "skipped",
            Outcome::Replaced => "replaced",
            Outcome::Stopped => "stopped",
            Outcome::Error => "error",
          }
          .into(),
        },
      )
      .map(Some)
    }
    Write::Save(value) => save_playback_state(state, value.clone())?,
    Write::Flush(_) => unreachable!(),
  }
  Ok(None)
}

#[derive(Clone)]
pub(super) struct Writer {
  queue: mpsc::Sender<Write>,
  catalog: MusicState,
}

impl Writer {
  pub(super) fn new(state: MusicState, settled: Settlement) -> Self {
    let catalog = state.clone();
    let (tx, mut rx) = mpsc::channel(64);
    tokio::spawn(async move {
      let mut success = true;
      while let Some(write) = rx.recv().await {
        if let Write::Flush(done) = write {
          // A cancelled view release must not acknowledge a failed write.
          if done.send(success).is_ok() {
            success = true;
          }
          continue;
        }
        let state = state.clone();
        let result = tokio::task::spawn_blocking(move || {
          // SQLite already waits for its configured busy timeout. A lost
          // commit acknowledgement is safe to retry by listen ID.
          apply(&state, &write).or_else(|_| apply(&state, &write))
        })
        .await;
        match result {
          Ok(Ok(Some(value))) => settled(Ok(value)),
          Ok(Ok(None)) => {}
          _ => {
            success = false;
            settled(Err(()));
          }
        }
      }
    });
    Self { queue: tx, catalog }
  }

  async fn save(&self, value: MusicPlaybackStateInput) {
    let _ = self.queue.send(Write::Save(value)).await;
  }
}

impl Storage for Writer {
  fn resolve(&self, id: String) -> Result<zone_playback::Track, String> {
    super::registered_session_track(&self.catalog,id)
  }

  async fn checkpoint(&self, value: Checkpoint) {
    let structure=value.queue_entries.is_some();
    self
      .save(MusicPlaybackStateInput {
        active_track_id: Some(value.id),
        active_queue_entry_id: Some(value.active_queue_entry_id),
        position_seconds: Some(value.position),
        position_only: !structure && value.history.is_none(),
        queue_entries: value.queue_entries,
        shuffle_order: structure.then_some(value.shuffled),
        play_history: value.history,
        volume: Some(value.volume as f64),
        shuffle: Some(value.shuffle),
        repeat: Some(
          match value.repeat {
            Repeat::One => "one",
            Repeat::All => "all",
            Repeat::Off => "off",
          }
          .into(),
        ),
        ..Default::default()
      })
      .await;
  }

  async fn start(&self, listen: &Listen) {
    let _ = self.queue.send(Write::Start(listen.clone())).await;
  }

  async fn finish(&self, listen: Listen, outcome: Outcome) {
    let _ = self.queue.send(Write::Finish(listen, outcome)).await;
  }

  async fn flush(&self) -> bool {
    let (tx, rx) = oneshot::channel();
    self.queue.send(Write::Flush(tx)).await.is_ok() && rx.await.unwrap_or(false)
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::music::{import_legacy_player_state, load_library_snapshot, open_music_db};

  #[tokio::test]
  async fn passive_restore_keeps_exact_history_and_state_without_writes() {
    let root=std::env::temp_dir().join(format!("zone-passive-restore-{}-{}",std::process::id(),crate::db::unix_millis()));
    let state=MusicState::initialize_at(&root).unwrap();
    let tracks:Vec<_>=["A","B"].iter().map(|id|{
      let path=root.join(format!("{id}.wav"));std::fs::write(&path,b"isolated database fixture").unwrap();
      serde_json::json!({"id":id,"path":path,"file_name":id,"title":id,"artist":"Fixture","album":"Fixture","album_artist":"Fixture","genres":[],"extension":"wav"})
    }).collect();
    import_legacy_player_state(&state,serde_json::from_value(serde_json::json!({"tracks":tracks,"queue":["A","B"],"activeTrackId":"A","playHistory":["A"]})).unwrap()).unwrap();
    let seed=load_library_snapshot(&state).unwrap().playback;
    let active=seed.queue_entries[0].entry_id.clone();
    let volume=0.04_f32;
    let db=open_music_db(&state).unwrap();
    db.execute("UPDATE music_playback_state SET position_ms=5000,volume=?1,updated_at=12345 WHERE id=1",[volume as f64]).unwrap();
    db.execute("UPDATE music_play_history SET played_at=12345",[]).unwrap();
    db.execute_batch("CREATE TABLE restore_writes(kind TEXT NOT NULL);
      CREATE TRIGGER restore_history_del AFTER DELETE ON music_play_history BEGIN INSERT INTO restore_writes VALUES('history'); END;
      CREATE TRIGGER restore_history_add AFTER INSERT ON music_play_history BEGIN INSERT INTO restore_writes VALUES('history'); END;
      CREATE TRIGGER restore_state_upd AFTER UPDATE ON music_playback_state BEGIN INSERT INTO restore_writes VALUES('state'); END;
      CREATE TRIGGER restore_queue_del AFTER DELETE ON music_queue_items BEGIN INSERT INTO restore_writes VALUES('queue'); END;
      CREATE TRIGGER restore_queue_add AFTER INSERT ON music_queue_items BEGIN INSERT INTO restore_writes VALUES('queue'); END;").unwrap();
    let read=||{
      let clocks=db.query_row("SELECT position_ms,volume,updated_at,active_queue_entry_id FROM music_playback_state WHERE id=1",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,f64>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?))).unwrap();
      let history=db.prepare("SELECT track_id,played_at FROM music_play_history ORDER BY position").unwrap().query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
      (clocks,history)
    };
    let counts=||db.prepare("SELECT kind,COUNT(*) FROM restore_writes GROUP BY kind ORDER BY kind").unwrap().query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
    let (tx,mut rx)=mpsc::unbounded_channel();
    let writer=Writer::new(state.clone(),Arc::new(move |result|{tx.send(result).unwrap();}));
    let before=read();
    // Actual initial managed restore's full checkpoint, including the
    // already-persisted program, same MRU and the authorized seek to 5s.
    writer.checkpoint(Checkpoint{id:"A".into(),active_queue_entry_id:Some(active.clone()),position:5.,queue_entries:Some(seed.queue_entries.clone()),shuffled:None,history:Some(vec!["A".into()]),volume,shuffle:false,repeat:Repeat::Off}).await;
    assert!(writer.flush().await);
    let after=read();let writes=counts();
    eprintln!("passive restore before={before:?} after={after:?} writes={writes:?}");
    assert_eq!(after,before);assert_eq!(writes,vec![]);
    // Subsequent identical position checkpoints remain CAS-checked no-ops.
    writer.checkpoint(Checkpoint{id:"A".into(),active_queue_entry_id:Some(active.clone()),position:5.,queue_entries:None,shuffled:None,history:None,volume,shuffle:false,repeat:Repeat::Off}).await;
    assert!(writer.flush().await);assert_eq!(read(),before);assert!(counts().is_empty());
    // A true position change still writes once; a stale same-valued cursor
    // update must not be mistaken for a successful no-op.
    writer.checkpoint(Checkpoint{id:"A".into(),active_queue_entry_id:Some(active),position:6.,queue_entries:None,shuffled:None,history:None,volume,shuffle:false,repeat:Repeat::Off}).await;
    assert!(writer.flush().await);assert_eq!(read().0.0,6000);assert_eq!(counts(),vec![("state".into(),1)]);
    assert!(save_playback_state(&state,MusicPlaybackStateInput{active_track_id:Some("A".into()),active_queue_entry_id:Some(Some(seed.queue_entries[1].entry_id.clone())),position_seconds:Some(6.),position_only:true,..Default::default()}).is_err());
    // A genuine new source/history must be persisted; no optimization may
    // suppress a legitimate selection or a changed playback program.
    writer.checkpoint(Checkpoint{id:"B".into(),active_queue_entry_id:Some(seed.queue_entries[1].entry_id.clone()),position:0.,queue_entries:Some(seed.queue_entries.clone()),shuffled:None,history:Some(vec!["B".into(),"A".into()]),volume,shuffle:false,repeat:Repeat::Off}).await;
    assert!(writer.flush().await);let (clock,history)=read();assert_eq!(clock.0,0);assert_eq!(clock.3,seed.queue_entries[1].entry_id);assert_eq!(history.iter().map(|r|r.0.as_str()).collect::<Vec<_>>(),vec!["B","A"]);assert!(counts().iter().any(|r|r.0=="history"&&r.1>0));assert!(rx.try_recv().is_err());
  }

  #[tokio::test]
  async fn flush_orders_position_end_and_successor_without_rewriting_the_queue() {
    let root = std::env::temp_dir().join(format!(
      "zone-session-{}-{}",
      std::process::id(),
      crate::db::unix_millis()
    ));
    let state = MusicState::initialize_at(&root).unwrap();
    let tracks: Vec<_> = ["one", "two"]
      .iter()
      .map(|id| {
        let path = root.join(format!("{id}.mp3"));
        std::fs::write(&path, b"ID3").unwrap();
        serde_json::json!({"id": id, "path": path, "file_name": id, "title": id,
        "artist":"artist", "album":"album", "album_artist":"artist", "genres":[], "extension":"mp3"})
      })
      .collect();
    let legacy = serde_json::json!({"tracks": tracks, "queue":["one","two"], "activeTrackId":"one"});
    import_legacy_player_state(&state, serde_json::from_value(legacy).unwrap()).unwrap();
    let playback=load_library_snapshot(&state).unwrap().playback;
    let one_entry=playback.queue_entries[0].entry_id.clone();
    let two_entry=playback.queue_entries[1].entry_id.clone();
    let db = open_music_db(&state).unwrap();
    db.execute_batch(
      "CREATE TRIGGER prevent_queue_writes BEFORE DELETE ON music_queue_items
      BEGIN SELECT RAISE(ABORT, 'unexpected queue write'); END;",
    )
    .unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let writer = Writer::new(
      state.clone(),
      Arc::new(move |result| {
        tx.send(result).unwrap();
      }),
    );
    let listen = Listen {
      id: "first".into(),
      track: "one".into(),
      start: 0.,
      duration: 12.,
      seconds: 12.,
      max_progress: 12.,
      position: 12.,
      restart: false,
    };
    writer.start(&listen).await;
    writer
      .save(MusicPlaybackStateInput {
        active_track_id: Some("one".into()),
        active_queue_entry_id: Some(Some(one_entry)),
        position_seconds: Some(5.),
        position_only: true,
        ..Default::default()
      })
      .await;
    writer.finish(listen, Outcome::Completed).await;
    writer
      .save(MusicPlaybackStateInput {
        active_track_id: Some("two".into()),
        active_queue_entry_id: Some(Some(two_entry)),
        play_history: Some(vec!["two".into(), "one".into()]),
        position_seconds: Some(0.5),
        ..Default::default()
      })
      .await;
    assert!(writer.flush().await);
    let result = rx.try_recv().unwrap().unwrap();
    assert_eq!(result.activity.completed_count, 1);
    assert!(rx.try_recv().is_err());
    let playback = load_library_snapshot(&state).unwrap().playback;
    assert_eq!(playback.queue, ["one", "two"]);
    assert_eq!(playback.play_history, ["two", "one"]);
    assert_eq!(playback.position_seconds, 0.5);
    assert_eq!(playback.active_track_id.as_deref(), Some("two"));

    // A fallback can retire with a complete checkpoint pending on the
    // native writer. The host's release barrier must finish that write
    // before a new compatibility cursor is persisted directly.
    db.execute_batch("DROP TRIGGER prevent_queue_writes").unwrap();
    let mut entries = playback.queue_entries;
    let repeated = zone_playback::session::QueueEntry {
      entry_id: "duplicate-one".into(),
      track_id: "one".into(),
    };
    entries.push(repeated.clone());
    writer.save(MusicPlaybackStateInput {
      active_track_id: Some("one".into()),
      active_queue_entry_id: Some(Some(repeated.entry_id.clone())),
      queue_entries: Some(entries.clone()),
      shuffle: Some(true),
      shuffle_order: Some(Some(vec![repeated.entry_id.clone(), entries[0].entry_id.clone(), entries[1].entry_id.clone()])),
      position_seconds: Some(4.),
      ..Default::default()
    }).await;
    assert!(writer.flush().await);
    save_playback_state(&state, MusicPlaybackStateInput {
      active_track_id: Some("one".into()),
      active_queue_entry_id: Some(Some(entries[0].entry_id.clone())),
      position_seconds: Some(7.),
      ..Default::default()
    }).unwrap();
    let after = load_library_snapshot(&state).unwrap().playback;
    assert_eq!(after.queue_entries, entries);
    assert_eq!(after.active_queue_entry_id.as_deref(), Some(entries[0].entry_id.as_str()));
    assert_eq!(after.position_seconds, 7.);
  }
}
