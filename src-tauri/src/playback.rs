//! The host authorizes tracks and translates IPC. No paths or raw PCM are sent to the UI.
use crate::{
  music::{open_music_db, MusicState},
};
use std::sync::{Arc, Mutex, Weak};
use tauri::{
  ipc::{Channel, Response},
  State,
};
use tokio::sync::{oneshot, watch};
use zone_playback::{Command, Event, Player, Snapshot, Spectrum, Track};

mod spectrum;
mod store;
use zone_playback::transport::{execute, update, Action, Controller, Program, Storage};
pub(crate) use zone_playback::transport::{Attachment, Background, Update};
type SharedSession = Arc<tokio::sync::Mutex<Controller<store::Writer>>>;
const FRAME_BYTES: usize = 20 + 4096;
const STEREO_FRAME_BYTES: usize = 16 + 2048;

#[derive(Default)]
pub(crate) struct Host(Mutex<Slot>);

#[derive(Default)]
struct Slot {
  loading: Weak<PendingLoad>,
  engine: Option<Arc<Engine>>,
  session: Option<SharedSession>,
  writer: Option<store::Writer>,
  forwarding: Option<tauri::async_runtime::JoinHandle<()>>,
  display: Option<tauri::async_runtime::JoinHandle<()>>,
}

// Only the in-flight command holds a strong reference. Cancellation and all
// error paths release the slot without holding a sync lock across an await.
struct PendingLoad;

struct Engine {
  player: Arc<Player>,
  updates: watch::Receiver<Option<(Event, Snapshot)>>,
  samples: watch::Receiver<u64>,
}

impl Engine {
  fn new() -> Result<Self, String> {
    // Keep only the latest pending clock. Slow UI work never runs on the device thread.
    let (send, updates) = watch::channel(None);
    let (ready, samples) = watch::channel(0);
    let player = Player::new(move |event, state| {
      if event == Event::Samples {
        ready.send_replace(state.revision);
      } else {
        send.send_replace(Some((event, state.clone())));
      }
    })
    .map_err(|_| "原生播放不可用")?;
    Ok(Self {
      player: Arc::new(player),
      updates,
      samples,
    })
  }
}

impl Slot {
  fn begin_load(&mut self, handoff: bool) -> Result<Arc<PendingLoad>, String> {
    // A late decoder load can replace a newer session even if we discard its
    // reply. Reserve the idle player before closing or looking up any track.
    if self.loading.upgrade().is_some() || (self.forwarding.is_some() && !handoff) {
      return Err("请先关闭上个音源".into());
    }
    let load = Arc::new(PendingLoad);
    self.loading = Arc::downgrade(&load);
    Ok(load)
  }

  fn check_load(&self, load: &Arc<PendingLoad>) -> Result<(), String> {
    if !self.loading.ptr_eq(&Arc::downgrade(load)) {
      return Err("播放请求已过期".into());
    }
    Ok(())
  }

  fn unsubscribe(&mut self) {
    self.session = None;
    if let Some(task) = self.display.take() {
      task.abort();
    }
    if let Some(task) = self.forwarding.take() {
      task.abort();
    }
  }
}

impl Host {
  pub(crate) async fn transport(&self, action: &str, position: Option<f64>) -> bool {
    let Some(session) = self.session() else {
      return false;
    };
    let mut service = session.lock().await;
    service.transport(action, position).await
  }

  pub(crate) async fn detach(
    &self,
    key: &str,
    lease: &str,
    revision: u64,
    commit: impl FnOnce() -> Result<(), String>,
  ) -> Result<watch::Receiver<Option<Background>>, String> {
    let session = self.session().ok_or("未加载音乐")?;
    let mut service = session.lock().await;
    // Releasing a view is optional. Do not hold the transport lock for
    // SQLite's busy timeout. Queued writes continue on the same writer.
    let events = tokio::time::timeout(
      std::time::Duration::from_millis(350),
      service.detach(key, lease, revision, commit),
    )
    .await
    .map_err(|_| "仍在保存音乐状态")??;
    if let Some(task) = self.0.lock().map_err(|_| "播放器暂不可用")?.display.take() {
      task.abort();
    }
    Ok(events)
  }

  pub(crate) async fn attach(
    &self,
    events: Channel<Update>,
    valid: impl FnOnce() -> bool,
  ) -> Option<Attachment> {
    let session = self.session()?;
    let mut service = session.lock().await;
    if !valid() {
      return None;
    }
    service.attach(Box::new(move |value| {
      let _ = events.send(value);
    }))
  }

  pub(crate) async fn shutdown(&self) -> bool {
    if let Some(session) = self.session() {
      return session.lock().await.shutdown().await;
    }
    let writer = self.0.lock().ok().and_then(|slot| slot.writer.clone());
    if let Some(writer) = writer {
      return writer.flush().await;
    }
    true
  }

  fn session(&self) -> Option<SharedSession> {
    self.0.lock().ok()?.session.clone()
  }

  async fn close(&self, key: String, lease: Option<&str>) -> Result<(), String> {
    let Some(engine) = self.engine() else {
      return Ok(());
    };
    let flushed = if let Some(session) = self.session() {
      let mut service = session.lock().await;
      service.close(&key, lease).await?;
      // The retired native session may have queued a complete checkpoint
      // even on fallback. Do not acknowledge release to the compatibility
      // player until all old writes are durable, or its newer cursor could
      // be overwritten by the old native writer.
      let writer = self.0.lock().ok().and_then(|slot| slot.writer.clone());
      match writer {
        Some(writer) => writer.flush().await,
        None => false,
      }
    } else {
      execute(&engine.player, key, Command::Close).await?;
      true
    };
    let mut slot = self.0.lock().map_err(|_| "播放器暂不可用")?;
    if slot.engine.as_ref().is_some_and(|p| Arc::ptr_eq(p, &engine)) {
      slot.unsubscribe();
    }
    if !flushed {
      return Err("原生播放状态未能保存".into());
    }
    Ok(())
  }

  pub(crate) fn reset(&self) {
    if let Ok(mut slot) = self.0.lock() {
      slot.loading = Weak::new();
      slot.unsubscribe();
      if let Some(engine) = slot.engine.take() {
        tauri::async_runtime::spawn_blocking(move || drop(engine));
      }
    }
  }

  pub(crate) fn snapshot(&self) -> Option<Snapshot> {
    self.engine()?.player.snapshot()
  }

  fn engine(&self) -> Option<Arc<Engine>> {
    self.0.lock().ok()?.engine.clone()
  }
}

fn registered_track(db: &rusqlite::Connection, id: String) -> Result<Track, String> {
  let source=crate::music::media_source::open_registered_source(db,&id,&||false)?;
  Ok(Track::from_file(id,source.path,source.file))
}

fn registered_session_track(music:&MusicState,id:String)->Result<Track,String>{
  let track=registered_track(&open_music_db(music)?,id.clone())?;
  let catalog=music.clone();
  // A long-paused decoder can drop its read handle without dropping the
  // session or listen. Resume asks the existing catalog authorization
  // again for the same logical ID, never reopening the old pathname.
  Ok(track.with_reopen(move || {
    let db=open_music_db(&catalog).map_err(|_|zone_playback::Failure::Io)?;
    let source=crate::music::media_source::open_registered_source(&db,&id,&||false)
      .map_err(|_|zone_playback::Failure::Stale)?;
    Ok((source.path,source.file))
  }))
}

pub(crate) fn supported(music: &MusicState, id: String) -> bool {
  open_music_db(music)
    .and_then(|db| registered_track(&db, id))
    .ok()
    .and_then(|track| zone_playback::Stream::open_file(track.source,&track.path).ok())
    .and_then(|stream| stream.duration())
    .is_some()
}

#[tauri::command]
pub(crate) async fn music_transport_load(
  app: tauri::AppHandle,
  music: State<'_, MusicState>,
  host: State<'_, Host>,
  key: String,
  track_id: String,
  previous_key: Option<String>,
  previous_lease: Option<String>,
  program: Option<Program>,
  volume: f32,
  events: Channel<Update>,
) -> Result<Update, String> {
  if key.is_empty() || key.len() > 128 || !(0.0..=1.0).contains(&volume) {
    return Err("无效的播放请求".into());
  }
  let load = host
    .0
    .lock()
    .map_err(|_| "播放器暂不可用")?
    .begin_load(previous_key.is_some())?;
  if let Some(old) = previous_key {
    host.close(old, previous_lease.as_deref()).await?;
  }
  let music = music.inner().clone();
  let catalog = music.clone();
  let track =
    tauri::async_runtime::spawn_blocking(move || registered_session_track(&music,track_id))
      .await
      .map_err(|_| "无法读取曲目信息")??;
  let existing = {
    let slot = host.0.lock().map_err(|_| "播放器暂不可用")?;
    slot.check_load(&load)?;
    slot.engine.clone()
  };
  let engine = match existing {
    Some(engine) => engine,
    None => Arc::new(Engine::new()?),
  };
  let loaded = execute(&engine.player, key, Command::Load { track, volume })
    .await?
    .ok_or("音乐加载失败")?;
  let mut slot = host.0.lock().map_err(|_| "播放器暂不可用")?;
  slot.check_load(&load)?;
  let mut receive = engine.updates.clone();
  receive.borrow_and_update();
  let managed = program.is_some();
  let mut initial = update(loaded.clone(), Event::Position);
  let session = if let Some(program) = program {
    let writer = slot.writer.get_or_insert_with(|| {
      use tauri::Emitter;
      store::Writer::new(
        catalog.clone(),
        Arc::new(move |result| match result {
          Ok(value) => {
            let _ = app.emit("zone://music-settled", &value);
          }
          Err(()) => {
            let _ = app.emit("zone://music-write-failed", ());
          }
        }),
      )
    });
    let listener = events.clone();
    let controller=Controller::new(
      engine.player.clone(),
      writer.clone(),
      loaded.clone(),
      program,
      Box::new(move |value| {
        let _ = listener.send(value);
      }),
    )?;
    initial=controller.status("position");
    Some(Arc::new(tokio::sync::Mutex::new(controller)))
  } else {
    None
  };
  slot.engine = Some(engine);
  slot.session = session.clone();
  // The managed listener is held only by the controller so it can be
  // dropped completely when the view detaches.
  let legacy = if managed { None } else { Some(events) };
  slot.forwarding = Some(tauri::async_runtime::spawn(async move {
    while receive.changed().await.is_ok() {
      let value = receive.borrow_and_update().clone();
      if let Some((event, snapshot)) = value {
        if let Some(session) = session.as_ref() {
          session.lock().await.observe(event, snapshot).await;
        } else if let Some(channel) = legacy.as_ref() {
          if channel.send(update(snapshot, event)).is_err() {
            break;
          }
        }
      }
    }
  }));
  Ok(initial)
}

#[tauri::command]
pub(crate) async fn music_transport(
  host: State<'_, Host>,
  key: String,
  action: Action,
  lease: Option<String>,
  webview: tauri::Webview,
  display: Option<String>,
  stereo_only: Option<bool>,
) -> Result<Option<Update>, String> {
  let Some(engine) = host.engine() else {
    return if matches!(action, Action::Close) {
      Ok(None)
    } else {
      Err("未加载音乐".into())
    };
  };
  if matches!(action, Action::Close) {
    return host.close(key, lease.as_deref()).await.map(|_| None);
  }
  let subscribe = matches!(action, Action::Analyze(true));
  let update_display = matches!(action, Action::Analyze(_));
  let result = if let Some(session) = host.session() {
    let mut service = session.lock().await;
    service.request(&key, lease.as_deref(), action).await?
  } else {
    execute(&engine.player, key.clone(), action.command()?)
      .await?
      .map(|s| update(s, Event::Position))
  };
  if update_display {
    let stereo_only = stereo_only.unwrap_or(false);
    let publisher = if subscribe {
      match display {
        Some(token) if token.len() <= 64 => display_mapping(webview, token, stereo_only).await,
        _ => None,
      }
    } else {
      None
    };
    let mut slot = host.0.lock().map_err(|_| "播放器暂不可用")?;
    if slot.engine.as_ref().is_some_and(|p| Arc::ptr_eq(p, &engine))
      && engine.player.snapshot().is_some_and(|s| s.key == key)
    {
      if let Some(task) = slot.display.take() {
        task.abort();
      }
      if let Some(mut publisher) = publisher {
        let mut signals = engine.samples.clone();
        slot.display = Some(tauri::async_runtime::spawn(async move {
          while signals.changed().await.is_ok() {
            let revision = *signals.borrow_and_update();
            if let Some(data) = read_spectrum(&engine.player, &key, stereo_only) {
              publisher.publish(revision as u32, &encode_spectrum(data));
            }
          }
        }));
      }
    }
  }
  Ok(result)
}

#[tauri::command]
pub(crate) async fn music_transport_status(host: State<'_, Host>) -> Result<Option<Update>,String> {
  if let Some(session)=host.session(){
    return Ok(Some(session.lock().await.status("position")));
  }
  Ok(host.snapshot().map(|state|update(state,Event::Position)))
}

async fn display_mapping(webview: tauri::Webview, token: String, stereo_only: bool) -> Option<spectrum::Publisher> {
  let (send, receive) = oneshot::channel();
  webview
    .with_webview(move |view| {
      let _ = send.send(spectrum::Publisher::open(view, &token, stereo_only).ok());
    })
    .ok()?;
  receive.await.ok().flatten()
}

fn read_spectrum(player: &Player, key: &str, stereo_only: bool) -> Option<Spectrum> {
  if stereo_only { player.stereo_spectrum(key) } else { player.spectrum(key) }
}

// Rate, position and per-channel RMS as little-endian floats, then bins.
// Stereo-only subscriptions omit both the mono RMS and the 2048 mono bins.
fn encode_spectrum(frame: Spectrum) -> Vec<u8> {
  let stereo = frame.mono.is_empty();
  let mut bytes = Vec::with_capacity(if stereo { STEREO_FRAME_BYTES } else { FRAME_BYTES });
  for value in [frame.rate as f32, frame.position as f32]
    .into_iter()
    .chain(frame.rms.into_iter().skip(usize::from(stereo)))
  {
    bytes.extend_from_slice(&value.to_le_bytes());
  }
  bytes.extend_from_slice(&frame.mono);
  bytes.extend_from_slice(&frame.left);
  bytes.extend_from_slice(&frame.right);
  bytes
}

#[tauri::command]
pub(crate) async fn music_transport_spectrum(
  host: State<'_, Host>,
  key: String,
  stereo_only: Option<bool>,
) -> Result<Response, String> {
  Ok(Response::new(
    host
      .engine()
      .and_then(|engine| read_spectrum(&engine.player, &key, stereo_only.unwrap_or(false)))
      .map(encode_spectrum)
      .unwrap_or_default(),
  ))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  #[ignore = "Replay the TypeScript oracle via node scripts/qa/session.mjs"]
  fn replay_compatibility_queue() {
    use zone_playback::session::{Advance, Queue, Repeat, Step};
    let input = std::fs::read(std::env::var("ZONE_SESSION_TRACES").unwrap()).unwrap();
    let rows: Vec<serde_json::Value> = serde_json::from_slice(&input).unwrap();
    assert!(rows.len() > 1000);
    for row in rows {
      let mut queue = Queue::new(
        serde_json::from_value(row["entries"].clone()).unwrap(),
        serde_json::from_value(row["shuffled"].clone()).unwrap(),
        row["shuffleEnabled"].as_bool().unwrap(),
        serde_json::from_value(row["availableTrackIds"].clone()).unwrap(),
        match row["repeat"].as_str().unwrap() {
          "one" => Repeat::One,
          "all" => Repeat::All,
          "off" => Repeat::Off,
          _ => unreachable!(),
        },
        row["adaptive"].as_bool().unwrap(),
      )
      .unwrap();
      let reason = match row["reason"].as_str().unwrap() {
        "next" => Advance::Next,
        "previous" => Advance::Previous,
        "ended" => Advance::Ended,
        _ => unreachable!(),
      };
      let step = queue.advance_with(
        row["current"].as_str(),
        row["position"].as_f64().unwrap(),
        reason,
        |_| 0.75,
      );
      let result = match &step {
        Step::Move(id) => id.as_str(),
        Step::Restart => "restart",
        Step::Boundary => "boundary",
        Step::Empty => "empty",
      };
      assert_eq!(row["expected"], result, "{row}");
      assert_eq!(row["order"], serde_json::json!(queue.order()), "{row}");
    }
  }

  #[test]
  fn reserve_the_decoder_until_load_completion_cancellation_or_page_reset() {
    let host = Host::default();
    let begin = |handoff| host.0.lock().unwrap().begin_load(handoff);
    let first = begin(false).unwrap();
    assert!(begin(false).is_err());
    assert!(begin(true).is_err());
    drop(first);
    let interrupted = begin(true).unwrap();
    host.reset();
    let next = begin(false).unwrap();
    let slot = host.0.lock().unwrap();
    assert!(slot.check_load(&interrupted).is_err());
    assert!(slot.check_load(&next).is_ok());
  }

  #[test]
  fn loads_only_registered_local_music_by_id() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::ensure_schema(&db).unwrap();
    let root=std::env::temp_dir().join(format!("zone-registered-native-{}-{}",std::process::id(),crate::db::unix_millis()));
    std::fs::create_dir(&root).unwrap();let path=root.join("music.flac");
    std::fs::write(&path,b"synthetic media authorization").unwrap();
    for (id, file, gone) in [
      ("ok", path.clone(), 0),
      ("missing", path.with_file_name("missing-music.flac"), 1),
      ("other", path.with_extension("txt"), 0),
      ("relative", "relative.wav".into(), 0),
    ] {
      db.execute(
        "INSERT INTO music_tracks(id,path,missing,file_name,extension,title,artist,album,scanned_at)
          VALUES (?1,?2,?3,?1,'wav',?1,'','',1)",
        rusqlite::params![id, file.to_string_lossy(), gone],
      )
      .unwrap();
    }
    assert_eq!(registered_track(&db, "ok".into()).unwrap().path, path);
    for id in ["missing", "other", "relative", "unknown", path.to_str().unwrap()] {
      assert!(registered_track(&db, id.into()).is_err());
    }
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn spectrum_is_fixed_size_and_preserves_channel_order() {
    let bytes = encode_spectrum(Spectrum {
      rate: 48000,
      position: 0.5,
      rms: [0., 1., 0.5],
      mono: vec![7; 2048],
      left: vec![8; 1024],
      right: vec![9; 1024],
    });
    assert_eq!(bytes.len(), 4116);
    assert_eq!(&bytes[..4], &48000f32.to_le_bytes());
    assert_eq!(bytes[20], 7);
    assert_eq!(bytes[2068], 8);
    assert_eq!(bytes[3092], 9);
    let stereo = encode_spectrum(Spectrum {
      rate: 48000,
      position: 0.5,
      rms: [0., 1., 0.5],
      mono: vec![],
      left: vec![8; 1024],
      right: vec![9; 1024],
    });
    assert_eq!(stereo.len(), STEREO_FRAME_BYTES);
    assert_eq!(stereo, [&bytes[..8], &bytes[12..20], &bytes[2068..]].concat());
  }
}
