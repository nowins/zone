//! A single local music session across any number of UI connections.
//! Serialize calls to the controller and forward player events from another
//! task. The output thread must never wait for a control, query or listener.
//! Hosts supply registration checks, persistence, and display subscribers.
use crate::{
    session::{Advance, Listen, Outcome, Queue, QueueEntry, Refill, Repeat, Session, Step},
    Command, Event, Player, Snapshot, Track,
};
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use tokio::sync::oneshot;

#[derive(Clone, Debug, PartialEq)]
pub struct Checkpoint {
    pub id: String,
    pub active_queue_entry_id: Option<String>,
    pub position: f64,
    /// Present only for a structural write. In that case a null shuffled
    /// vector means the ordinary base order (shuffle is disabled).
    pub queue_entries: Option<Vec<QueueEntry>>,
    pub shuffled: Option<Vec<String>>,
    /// A position-only checkpoint never rewrites the queue or history.
    pub history: Option<Vec<String>>,
    pub volume: f32,
    pub shuffle: bool,
    pub repeat: Repeat,
}

/// The host only receives IDs and typed intents. Resolve is called on a
/// blocking worker, never on the device or UI thread. Writes must retain
/// their order through flush, including between consecutive controllers.
pub trait Storage: Clone + Send + Sync + 'static {
    fn resolve(&self, id: String) -> Result<Track, String>;
    fn start(&self, listen: &Listen) -> impl Future<Output = ()> + Send;
    fn finish(&self, listen: Listen, outcome: Outcome) -> impl Future<Output = ()> + Send;
    fn checkpoint(&self, value: Checkpoint) -> impl Future<Output = ()> + Send;
    fn flush(&self) -> impl Future<Output = bool> + Send;
}

#[derive(Clone, Serialize)]
pub struct Update {
    pub sequence: u64,
    pub key: String,
    pub id: String,
    #[serde(rename = "activeQueueEntryId")]
    pub active_queue_entry_id: Option<String>,
    pub revision: u64,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub volume: f32,
    pub rate: u32,
    pub underruns: u32,
    pub recoveries: u32,
    pub event: &'static str,
    pub managed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<Change>,
}

pub fn update(state: Snapshot, event: Event) -> Update {
    let event = match event {
        Event::Position | Event::Samples => "position",
        Event::Ended => "ended",
        Event::DeviceChanged => "device",
        Event::Error(_) => "error",
    };
    let Snapshot {
        key,
        id,
        revision,
        playing,
        position,
        duration,
        volume,
        rate,
        underruns,
        recoveries,
        ..
    } = state;
    Update {
        sequence: 0,
        key,
        id,
        active_queue_entry_id: None,
        revision,
        playing,
        position,
        duration,
        volume,
        rate,
        underruns,
        recoveries,
        event,
        managed: false,
        change: None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum Action {
    Play,
    Pause,
    Seek(f64),
    Volume(f32),
    Analyze(bool),
    Next,
    Previous,
    Restart,
    Configure(Program),
    Close,
}

pub async fn execute(
    player: &Player,
    key: String,
    command: Command,
) -> Result<Option<Snapshot>, String> {
    let (send, receive) = oneshot::channel();
    player
        .submit(key, command, move |result| {
            let _ = send.send(result);
        })
        .map_err(|_| "播放命令未提交")?;
    let snapshot = receive
        .await
        .map_err(|_| "播放已停止")?
        .map_err(|_| "无法执行播放命令")?;
    Ok(snapshot)
}

pub type Listener = Box<dyn Fn(Update) + Send + Sync>;
mod connection;
pub use connection::{Attachment, Background};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pub queue_entries: Vec<QueueEntry>,
    pub shuffled: Option<Vec<String>>,
    pub shuffle_enabled: bool,
    pub available_track_ids: Vec<String>,
    pub active_queue_entry_id: Option<String>,
    pub repeat: String,
    pub adaptive_previous: bool,
    pub history: Vec<String>,
    pub radio: Option<String>,
}

impl Program {
    fn parse(self) -> Result<(Queue, Vec<String>, Option<String>, Option<String>), String> {
        let repeat = match self.repeat.as_str() {
            "off" => Repeat::Off,
            "one" => Repeat::One,
            "all" => Repeat::All,
            _ => return Err("无效的循环模式".into()),
        };
        let queue = Queue::new(
            self.queue_entries,
            self.shuffled,
            self.shuffle_enabled,
            self.available_track_ids,
            repeat,
            self.adaptive_previous,
        )
        .ok_or("播放顺序与队列不符")?;
        Ok((queue, self.history, self.radio, self.active_queue_entry_id))
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub shuffle_enabled: bool,
    pub history: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shuffled: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuing: Option<Continuation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refill: Option<Recommendation>,
}

#[derive(Clone, Serialize)]
pub struct Recommendation {
    pub session: String,
    pub departed: Option<String>,
    pub skip: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Continuation {
    pub session_id: String,
    pub start_position: f64,
    pub max_progress: f64,
    pub duration_hint: f64,
    pub listened_ms: f64,
    pub source: &'static str,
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
    pub fn command(self) -> Result<Command, String> {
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
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

pub struct Controller<S: Storage> {
    player: Arc<Player>,

    writer: S,
    session: Session,
    state: Snapshot,
    current_entry: Option<String>,
    structure_dirty: bool,
    lease: String,
    listener: Option<Listener>,
    background: Option<connection::Publisher>,
    sequence: u64,
    reconnected: bool,
    radio: Option<String>,
    fallback: bool,
    closed: bool,
    checkpoint: Instant,
}

impl<S: Storage> Controller<S> {
    pub fn new(
        player: Arc<Player>,

        writer: S,
        state: Snapshot,
        program: Program,
        listener: Listener,
    ) -> Result<Self, String> {
        let (queue, history, radio, current_entry) = program.parse()?;
        if current_entry
            .as_deref()
            .is_some_and(|id| !queue.matches_track(id, &state.id))
        {
            return Err("Queue cursor does not match the loaded recording".into());
        }
        Ok(Self {
            player,
            writer,
            lease: state.key.clone(),
            state,
            current_entry,
            structure_dirty: true,
            session: Session::new(queue, history),
            radio,
            listener: Some(listener),
            background: None,
            sequence: 0,
            reconnected: false,
            fallback: false,
            closed: false,
            checkpoint: Instant::now(),
        })
    }

    pub fn status(&self, event: &'static str) -> Update {
        Update {
            managed: true,
            active_queue_entry_id: self.current_entry.clone(),
            event,
            ..update(self.state.clone(), Event::Position)
        }
    }

    fn change(&self, reshuffle: bool, refill: Option<Recommendation>) -> Change {
        Change {
            shuffle_enabled: self.session.queue.shuffle_enabled,
            refill,
            history: self.session.history().to_vec(),
            shuffled: if reshuffle {
                self.session.queue.shuffled().map(<[_]>::to_vec)
            } else {
                None
            },
            continuing: self.session.listen().map(Continuation::from),
        }
    }

    fn send(&mut self, mut message: Update) {
        if let Some(listener) = &self.listener {
            self.sequence += 1;
            message.sequence = self.sequence;
            listener(message);
        } else {
            self.publish_background(message.event != "position");
        }
    }

    fn current(&self) -> Option<Snapshot> {
        self.player.snapshot().filter(|s| s.key == self.state.key)
    }

    fn accepts(&self, key: &str, lease: Option<&str>) -> bool {
        !self.closed
            && self.listener.is_some()
            && self.state.key == key
            && lease.map_or(!self.reconnected, |l| l == self.lease)
    }

    async fn command(&self, command: Command) -> Result<Snapshot, String> {
        execute(&self.player, self.state.key.clone(), command)
            .await?
            .ok_or("未加载音乐".into())
    }

    async fn started(&mut self, restart: bool) {
        if self.session.started(&self.state, restart, next_id) {
            self.writer.start(self.session.listen().unwrap()).await;
        }
        self.checkpoint = Instant::now();
    }

    async fn finish(&mut self, outcome: Outcome) {
        if let Some(listen) = self.session.finish() {
            self.writer.finish(listen, outcome).await;
        }
    }

    /// First authorized control commits the program with its actual bookmark.
    /// The host may call this after the initial restore seek, if one is needed.
    pub async fn initialize(&mut self) {
        if self.structure_dirty {
            self.save(true, false).await;
        }
    }

    async fn save(&mut self, change: bool, structure: bool) {
        let queue = &self.session.queue;
        let structure = structure || self.structure_dirty;
        self.writer
            .checkpoint(Checkpoint {
                id: self.state.id.clone(),
                active_queue_entry_id: self.current_entry.clone(),
                position: self.state.position,
                queue_entries: structure.then(|| queue.entries().to_vec()),
                shuffled: if structure {
                    queue.shuffled().map(<[_]>::to_vec)
                } else {
                    None
                },
                history: (change || structure).then(|| self.session.history().to_vec()),
                volume: self.state.volume,
                shuffle: queue.shuffle_enabled,
                repeat: queue.repeat,
            })
            .await;
        self.structure_dirty = false;
        self.checkpoint = Instant::now();
    }

    pub async fn close(&mut self, key: &str, lease: Option<&str>) -> Result<(), String> {
        // A view that is switching to an explicit selection can retire its own
        // connection even if a natural transition reached it one event too late.
        if !self.accepts(key, lease) && !(self.listener.is_some() && lease == Some(&self.lease)) {
            return Err("播放请求已过期".into());
        }
        if let Some(s) = self.current() {
            self.session.observe(&s, false);
            self.state = s.clone();
            execute(&self.player, s.key, Command::Close).await?;
        }
        self.closed = true;
        self.listener = None;
        if !self.fallback {
            self.save(false, false).await;
            self.finish(Outcome::Replaced).await;
        }
        Ok(())
    }

    pub async fn request(
        &mut self,
        key: &str,
        lease: Option<&str>,
        action: Action,
    ) -> Result<Option<Update>, String> {
        if !self.accepts(key, lease) || self.fallback {
            return Err("播放请求已过期".into());
        }
        if let Action::Configure(program) = action {
            let (queue, _, radio, _) = program.parse()?;
            if !queue.preserves_entry_tracks(&self.session.queue) {
                return Err("A queue occurrence cannot change recording identity".into());
            }
            if queue.shuffle_enabled
                && queue.shuffled().is_none()
                && self.session.queue.shuffle_enabled
                && self.session.queue.shuffled().is_some()
            {
                return Err(
                    "A known shuffled order cannot be discarded while shuffle stays enabled".into(),
                );
            }
            if let Some(now) = self.current() {
                self.session.observe(&now, false);
                self.state = now;
            }
            // A configure request describes structure, not a selection. Its
            // captured cursor may already be stale after a native advance.
            let cursor_removed = self
                .current_entry
                .as_deref()
                .is_some_and(|id| !queue.matches_track(id, &self.state.id));
            if cursor_removed {
                self.current_entry = None;
            }
            let structure_changed = queue.entries() != self.session.queue.entries()
                || queue.shuffled() != self.session.queue.shuffled()
                || queue.shuffle_enabled != self.session.queue.shuffle_enabled;
            let policy_changed = queue.repeat != self.session.queue.repeat;
            self.session.queue = queue;
            self.radio = radio;
            if structure_changed || policy_changed || cursor_removed || self.structure_dirty {
                self.save(true, structure_changed).await;
            }
            if cursor_removed {
                self.send(Update {
                    change: Some(self.change(false, None)),
                    ..self.status("transport")
                });
            }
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
        let materialized = matches!(
            action,
            Action::Play | Action::Next | Action::Previous | Action::Restart
        ) && self
            .session
            .queue
            .materialize_shuffle(self.current_entry.as_deref());
        self.structure_dirty |= materialized;
        match action {
            Action::Next | Action::Previous => {
                let reason = if matches!(action, Action::Next) {
                    Advance::Next
                } else {
                    Advance::Previous
                };
                self.advance(reason, materialized).await;
            }
            Action::Restart => {
                self.switch(Step::Restart, materialized, Outcome::Replaced, None)
                    .await
            }
            action => {
                let seek = matches!(action, Action::Seek(_));
                let play = matches!(action, Action::Play);
                let pause = matches!(action, Action::Pause);
                let volume = matches!(action, Action::Volume(_));
                let result = self.command(action.command()?).await;
                let state = match result {
                    Ok(s) => s,
                    Err(_) if play || seek => {
                        self.failed(None).await;
                        return Ok(());
                    }
                    Err(error) => return Err(error),
                };
                self.session.observe(&state, seek);
                self.state = state;
                if play {
                    self.started(false).await;
                }
                if seek || pause || play || volume {
                    self.save(play || volume, false).await;
                }
                if materialized {
                    self.send(Update {
                        change: Some(self.change(true, None)),
                        ..self.status("transport")
                    });
                }
            }
        }
        Ok(())
    }

    pub async fn observe(&mut self, event: Event, state: Snapshot) {
        if self.closed
            || self.fallback
            || state.key != self.state.key
            || state.revision < self.state.revision
        {
            return;
        }
        let accepted = self.session.observe(&state, false);
        if !accepted && !matches!(event, Event::Error(_)) {
            return;
        }
        self.state = state;
        match event {
            Event::Ended => {
                self.finish(Outcome::Completed).await;
                self.advance(Advance::Ended, false).await;
            }
            Event::Error(_) => self.failed(None).await,
            Event::DeviceChanged | Event::Position => {
                if self.checkpoint.elapsed() >= Duration::from_secs(5) {
                    self.save(false, false).await;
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

    async fn advance(&mut self, reason: Advance, materialized: bool) {
        let queue = &mut self.session.queue;
        let reshuffle = materialized || queue.will_reshuffle(self.current_entry.as_deref(), reason);
        let step = queue.advance(self.current_entry.as_deref(), self.state.position, reason);
        let refill = self.radio.as_ref().and_then(|session| {
            let event = step.refill(&self.state.id, reason)?;
            Some(Recommendation {
                session: session.clone(),
                departed: match event {
                    Refill::UserSkip(id) | Refill::Completed(id) => Some(id.to_owned()),
                    Refill::Previous => None,
                },
                skip: matches!(event, Refill::UserSkip(_)),
            })
        });
        if matches!(step, Step::Empty | Step::Boundary) {
            if reason == Advance::Ended {
                self.save(false, reshuffle).await;
                self.send(Update {
                    change: Some(self.change(reshuffle, refill)),
                    ..self.status("stopped")
                });
            } else if refill.is_some() || materialized {
                if materialized {
                    self.save(true, true).await;
                }
                self.send(Update {
                    change: Some(self.change(materialized, refill)),
                    ..self.status("transport")
                });
            }
            return;
        }
        let outcome = match reason {
            Advance::Next => Outcome::Skipped,
            Advance::Previous => Outcome::Replaced,
            Advance::Ended => Outcome::Completed,
        };
        self.switch(step, reshuffle, outcome, refill).await;
    }

    async fn switch(
        &mut self,
        step: Step,
        reshuffle: bool,
        outcome: Outcome,
        refill: Option<Recommendation>,
    ) {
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
                self.save(true, reshuffle).await;
                self.send(Update {
                    change: Some(self.change(reshuffle, refill)),
                    ..self.status("track")
                });
            }
            Err(_) => {
                self.structure_dirty |= reshuffle;
                self.failed(refill).await;
            }
        }
    }

    async fn load_next(&mut self, entry_id: String) -> Result<Snapshot, String> {
        let id = self
            .session
            .queue
            .entry(&entry_id)
            .ok_or("Next queue occurrence no longer exists")?
            .track_id
            .clone();
        let catalog = self.writer.clone();
        let next = id.clone();
        let track = tokio::task::spawn_blocking(move || catalog.resolve(next))
            .await
            .map_err(|_| "无法读取曲目信息".to_string())?;
        if self.current().is_some() {
            execute(&self.player, self.state.key.clone(), Command::Close).await?;
        }
        self.state.key = next_id();
        self.state.id = id;
        self.current_entry = Some(entry_id);
        self.state.revision = 0;
        self.state.position = 0.;
        self.state.duration = 0.;
        self.state.playing = false;
        self.command(Command::Load {
            track: track?,
            volume: self.state.volume,
        })
        .await
    }

    async fn failed(&mut self, refill: Option<Recommendation>) {
        if let Some(s) = self.current() {
            self.state = s;
            if execute(&self.player, self.state.key.clone(), Command::Close)
                .await
                .is_err()
            {
                return;
            }
        }
        self.fallback = true;
        self.state.playing = false;
        self.save(true, false).await;
        self.send(Update {
            change: Some(self.change(true, refill)),
            ..self.status("fallback")
        });
    }
}
