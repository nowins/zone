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
    super::registered_track(&crate::music::open_music_db(&self.catalog)?, id)
  }

  async fn checkpoint(&self, value: Checkpoint) {
    self
      .save(MusicPlaybackStateInput {
        active_track_id: Some(value.id),
        position_seconds: Some(value.position),
        position_only: value.history.is_none(),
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
        position_seconds: Some(5.),
        position_only: true,
        ..Default::default()
      })
      .await;
    writer.finish(listen, Outcome::Completed).await;
    writer
      .save(MusicPlaybackStateInput {
        active_track_id: Some("two".into()),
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
  }
}
