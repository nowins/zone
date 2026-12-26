//! Serialized host adapter. Only IDs cross the boundary; the registered
//! library resolves files. A listener is disposable, the player is not.
use super::{execute, registered_track, store::Writer, update, Action, Engine, Update};
use crate::music::{open_music_db, MusicPlaybackStateInput, MusicState};
use serde::{Deserialize, Serialize};
use std::{
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
  },
  time::{Duration, Instant},
};
use tokio::sync::Mutex;
use zone_playback::{
  session::{Advance, Listen, Outcome, Queue, Repeat, Session, Step},
  Command, Event, Snapshot,
};

pub(super) type SharedSession = Arc<Mutex<Controller>>;
pub(super) type Listener = Box<dyn Fn(Update) + Send + Sync>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Program {
  queue: Vec<String>,
  shuffled: Option<Vec<String>>,
  repeat: String,
  adaptive_previous: bool,
  history: Vec<String>,
  radio: bool,
}

impl Program {
  fn parse(self) -> Result<(Queue, Vec<String>, bool), String> {
    let repeat = match self.repeat.as_str() {
      "off" => Repeat::Off,
      "one" => Repeat::One,
      "all" => Repeat::All,
      _ => return Err("无效的循环模式".into()),
    };
    let queue =
      Queue::new(self.queue, self.shuffled, repeat, self.adaptive_previous).ok_or("播放顺序与队列不符")?;
    Ok((queue, self.history, self.radio))
  }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
  history: Vec<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  shuffled: Option<Vec<String>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  continuing: Option<Continuation>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Continuation {
  session_id: String,
  start_position: f64,
  max_progress: f64,
  duration_hint: f64,
  listened_ms: f64,
  source: &'static str,
}

impl From<&Listen> for Continuation {
  fn from(l: &Listen) -> Self {
    Self {
      session_id: l.id.clone(),
      start_position: l.start,
      max_progress: l.max_progress,
      duration_hint: l.duration,
      listened_ms: l.seconds * 1000.,
      source: if l.restart { "restart" } else { "queue" },
    }
  }
}

impl Action {
  pub(super) fn command(self) -> Result<Command, String> {
    Ok(match self {
      Action::Play => Command::Play,
      Action::Pause => Command::Pause,
      Action::Seek(value) => Command::Seek(value),
      Action::Volume(value) => Command::Volume(value),
      Action::Analyze(value) => Command::Analyze(value),
      _ => return Err("当前音源不支持此操作".into()),
    })
  }
}

fn next_id() -> String {
  static NEXT: AtomicU64 = AtomicU64::new(1);
  format!(
    "native-{}-{}-{}",
    crate::db::unix_millis(),
    std::process::id(),
    NEXT.fetch_add(1, Ordering::Relaxed)
  )
}

pub(super) struct Controller {
  engine: Arc<Engine>,
  catalog: MusicState,
  writer: Writer,
  session: Session,
  state: Snapshot,
  lease: String,
  listener: Option<Listener>,
  radio: bool,
  fallback: bool,
  closed: bool,
  checkpoint: Instant,
}

impl Controller {
  pub(super) fn new(
    engine: Arc<Engine>,
    catalog: MusicState,
    writer: Writer,
    state: Snapshot,
    program: Program,
    listener: Listener,
  ) -> Result<SharedSession, String> {
    let (queue, history, radio) = program.parse()?;
    Ok(Arc::new(Mutex::new(Self {
      engine,
      catalog,
      writer,
      lease: state.key.clone(),
      state,
      session: Session::new(queue, history),
      radio,
      listener: Some(listener),
      fallback: false,
      closed: false,
      checkpoint: Instant::now(),
    })))
  }

  fn status(&self, event: &'static str) -> Update {
    Update {
      managed: true,
      event,
      ..update(self.state.clone(), Event::Position)
    }
  }

  fn change(&self, reshuffle: bool) -> Change {
    Change {
      history: self.session.history().to_vec(),
      shuffled: if reshuffle {
        self.session.queue.shuffled().map(<[_]>::to_vec)
      } else {
        None
      },
      continuing: self.session.listen().map(Continuation::from),
    }
  }

  fn send(&self, message: Update) {
    if let Some(listener) = &self.listener {
      listener(message);
    }
  }

  fn current(&self) -> Option<Snapshot> {
    self.engine.player.snapshot().filter(|s| s.key == self.state.key)
  }

  fn accepts(&self, key: &str, lease: Option<&str>) -> bool {
    !self.closed && self.listener.is_some() && self.state.key == key && lease.is_none_or(|l| l == self.lease)
  }

  async fn command(&self, command: Command) -> Result<Snapshot, String> {
    execute(&self.engine.player, self.state.key.clone(), command)
      .await?
      .ok_or("未加载音乐".into())
  }

  async fn started(&mut self, restart: bool) {
    if self.session.started(&self.state, restart, next_id) {
      self.writer.start(self.session.listen().unwrap()).await;
    }
    self.checkpoint = Instant::now();
  }

  async fn finish(&mut self, outcome: Option<Outcome>) {
    if let Some(listen) = self.session.finish() {
      let outcome = outcome.unwrap_or_else(|| listen.replacement());
      self.writer.finish(listen, outcome).await;
    }
  }

  async fn save(&mut self, change: bool) {
    let queue = &self.session.queue;
    self
      .writer
      .save(MusicPlaybackStateInput {
        active_track_id: Some(self.state.id.clone()),
        position_seconds: Some(self.state.position),
        position_only: !change,
        play_history: change.then(|| self.session.history().to_vec()),
        volume: Some(self.state.volume as f64),
        shuffle: Some(queue.shuffled().is_some()),
        repeat: Some(
          match queue.repeat {
            Repeat::One => "one",
            Repeat::All => "all",
            Repeat::Off => "off",
          }
          .into(),
        ),
        ..Default::default()
      })
      .await;
    self.checkpoint = Instant::now();
  }

  pub(super) async fn close(&mut self, key: &str, lease: Option<&str>) -> Result<(), String> {
    // A view that is switching to an explicit selection can retire its own
    // connection even if a natural transition reached it one event too late.
    if !self.accepts(key, lease) && !(self.listener.is_some() && lease == Some(&self.lease)) {
      return Err("播放请求已过期".into());
    }
    if let Some(s) = self.current() {
      self.session.observe(&s, false);
      execute(&self.engine.player, s.key, Command::Close).await?;
    }
    self.closed = true;
    self.listener = None;
    if !self.fallback {
      self.finish(None).await;
    }
    Ok(())
  }

  pub(super) async fn request(
    &mut self,
    key: &str,
    lease: Option<&str>,
    action: Action,
  ) -> Result<Option<Update>, String> {
    if !self.accepts(key, lease) || self.fallback {
      return Err("播放请求已过期".into());
    }
    if let Action::Configure(program) = action {
      let (queue, _, radio) = program.parse()?;
      self.session.queue = queue;
      self.radio = radio;
      return Ok(None);
    }
    self.control(action).await?;
    Ok(Some(self.status("position")))
  }

  async fn control(&mut self, action: Action) -> Result<(), String> {
    if let Some(now) = self.current() {
      self.session.observe(&now, false);
      self.state = now;
    }
    match action {
      Action::Next | Action::Previous => {
        let reason = if matches!(action, Action::Next) {
          Advance::Next
        } else {
          Advance::Previous
        };
        self.advance(reason).await;
      }
      Action::Restart => self.switch(Step::Restart, false, None).await,
      action => {
        let seek = matches!(action, Action::Seek(_));
        let play = matches!(action, Action::Play);
        let pause = matches!(action, Action::Pause);
        let result = self.command(action.command()?).await;
        let state = match result {
          Ok(s) => s,
          Err(_) if play || seek => {
            self.failed().await;
            return Ok(());
          }
          Err(error) => return Err(error),
        };
        self.session.observe(&state, seek);
        self.state = state;
        if play {
          self.started(false).await;
        }
        if self.listener.is_none() && (seek || pause || play) {
          self.save(false).await;
        }
      }
    }
    Ok(())
  }

  pub(super) async fn observe(&mut self, event: Event, state: Snapshot) {
    if self.closed || self.fallback || state.key != self.state.key || state.revision < self.state.revision {
      return;
    }
    let accepted = self.session.observe(&state, false);
    if !accepted && !matches!(event, Event::Error(_)) {
      return;
    }
    self.state = state;
    match event {
      Event::Ended => {
        self.finish(Some(Outcome::Completed)).await;
        if self.radio {
          self.send(self.status("ended"));
        } else {
          self.advance(Advance::Ended).await;
        }
      }
      Event::Error(_) => self.failed().await,
      Event::DeviceChanged | Event::Position => {
        if self.checkpoint.elapsed() >= Duration::from_secs(5) {
          self.save(false).await;
        }
        self.send(self.status(if event == Event::DeviceChanged {
          "device"
        } else {
          "position"
        }));
      }
      Event::Samples => {}
    }
  }

  async fn advance(&mut self, reason: Advance) {
    let queue = &mut self.session.queue;
    let reshuffle = queue.repeat == Repeat::All
      && reason != Advance::Previous
      && queue
        .shuffled()
        .is_some_and(|order| order.len() > 1 && order.last() == Some(&self.state.id));
    let step = queue.advance(&self.state.id, self.state.position, reason);
    if matches!(step, Step::Empty | Step::Boundary) {
      if reason == Advance::Ended {
        if self.listener.is_none() {
          self.save(false).await;
        }
        self.send(self.status("stopped"));
      }
      return;
    }
    let outcome = (reason == Advance::Previous).then_some(Outcome::Replaced);
    self.switch(step, reshuffle, outcome).await;
  }

  async fn switch(&mut self, step: Step, reshuffle: bool, outcome: Option<Outcome>) {
    let restart = step == Step::Restart;
    self.finish(outcome).await;
    let loaded = match step {
      Step::Move(id) => self.load_next(id).await,
      Step::Restart => self.command(Command::Seek(0.)).await,
      _ => return,
    };
    let result = match loaded {
      Ok(state) => {
        self.state = state;
        self.command(Command::Play).await
      }
      Err(e) => Err(e),
    };
    match result {
      Ok(playing) => {
        self.state = playing;
        self.started(restart).await;
        if self.listener.is_none() {
          self.save(true).await;
        }
        self.send(Update {
          change: Some(self.change(reshuffle)),
          ..self.status("track")
        });
      }
      Err(_) => self.failed().await,
    }
  }

  async fn load_next(&mut self, id: String) -> Result<Snapshot, String> {
    let catalog = self.catalog.clone();
    let next = id.clone();
    let track = tokio::task::spawn_blocking(move || registered_track(&open_music_db(&catalog)?, next))
      .await
      .map_err(|_| "无法读取曲目信息".to_string())?;
    if self.current().is_some() {
      execute(&self.engine.player, self.state.key.clone(), Command::Close).await?;
    }
    self.state.key = next_id();
    self.state.id = id;
    self.state.revision = 0;
    self.state.position = 0.;
    self.state.duration = 0.;
    self.state.playing = false;
    self
      .command(Command::Load {
        track: track?,
        volume: self.state.volume,
      })
      .await
  }

  async fn failed(&mut self) {
    if let Some(s) = self.current() {
      self.state = s;
      if execute(&self.engine.player, self.state.key.clone(), Command::Close)
        .await
        .is_err()
      {
        return;
      }
    }
    self.fallback = true;
    self.state.playing = false;
    self.send(Update {
      change: Some(self.change(true)),
      ..self.status("fallback")
    });
  }
}
