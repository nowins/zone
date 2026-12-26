//! A connection can be exchanged without starting, seeking or closing the device.
use super::*;
use tokio::sync::watch;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub lease: String,
    pub state: Update,
    pub queue: Vec<String>,
    pub repeat: &'static str,
    pub adaptive_previous: bool,
}

#[derive(Clone)]
pub struct Background {
    pub state: Snapshot,
    pub available: (bool, bool),
    pub fallback: bool,
    pub upcoming: Option<String>,
}

pub(super) struct Publisher {
    send: watch::Sender<Option<Background>>,
    published: Instant,
    available: (bool, bool),
    upcoming: Option<String>,
}

impl<S: Storage> Controller<S> {
    pub async fn detach(
        &mut self,
        key: &str,
        lease: &str,
        revision: u64,
        commit: impl FnOnce() -> Result<(), String>,
    ) -> Result<watch::Receiver<Option<Background>>, String> {
        if !self.accepts(key, Some(lease))
            || self.fallback
            || self.radio.is_some()
            || self.session.listen().is_none()
        {
            return Err("当前音乐仍需要界面".into());
        }
        let valid = |s: &Snapshot| s.playing && s.revision == revision;
        self.state = self.current().filter(valid).ok_or("播放状态已变更")?;
        self.session.observe(&self.state, false);
        self.save(false).await;
        if !self.writer.flush().await {
            return Err("音乐保存未完成".into());
        }
        self.state = self.command(Command::Analyze(false)).await?;
        if !valid(&self.state) {
            return Err("播放状态已变更".into());
        }
        commit()?;
        let (send, receive) = watch::channel(None);
        self.background = Some(Publisher {
            send,
            published: Instant::now(),
            available: (false, false),
            upcoming: None,
        });
        self.listener = None;
        self.publish_background(true);
        Ok(receive)
    }

    pub(super) fn publish_background(&mut self, immediate: bool) {
        let Some(publisher) = &mut self.background else {
            return;
        };
        if immediate {
            let queue = &self.session.queue;
            publisher.available = queue.available(&self.state.id);
            let order = queue.order();
            publisher.upcoming = if queue.repeat == Repeat::One {
                None
            } else {
                let at = order
                    .iter()
                    .position(|id| id == &self.state.id)
                    .map_or(0, |n| n + 1);
                order
                    .get(at)
                    .or_else(|| {
                        if queue.repeat == Repeat::All && queue.shuffled().is_none() {
                            order.first()
                        } else {
                            None
                        }
                    })
                    .filter(|s| *s != &self.state.id)
                    .cloned()
            };
        } else if publisher.published.elapsed() < Duration::from_secs(1) {
            return;
        }
        publisher.published = Instant::now();
        publisher.send.send_replace(Some(Background {
            state: self.state.clone(),
            available: publisher.available,
            fallback: self.fallback,
            upcoming: publisher.upcoming.clone(),
        }));
    }

    pub fn attach(&mut self, listener: Listener) -> Option<Attachment> {
        if self.closed || self.background.is_none() || self.listener.is_some() {
            return None;
        }
        if let Some(state) = self.current() {
            // Do not consume the end here. The queued event owns the transition.
            if self.session.observe(&state, false) || self.session.listen().is_none() {
                self.state = state;
            }
        } else if !self.fallback {
            return None;
        }
        self.background = None;
        self.listener = Some(listener);
        self.lease = next_id();
        self.reconnected = true;
        let queue = &self.session.queue;
        Some(Attachment {
            lease: self.lease.clone(),
            state: Update {
                sequence: self.sequence,
                change: Some(self.change(true, None)),
                ..self.status(if self.fallback { "fallback" } else { "track" })
            },
            queue: queue.ids().to_vec(),
            repeat: match queue.repeat {
                Repeat::One => "one",
                Repeat::All => "all",
                Repeat::Off => "off",
            },
            adaptive_previous: queue.adaptive_previous,
        })
    }

    // Called under the same lock as a view request. Return false only when
    // the view owns this command (compatibility audio or podcasts).
    pub async fn transport(&mut self, name: &str, position: Option<f64>) -> bool {
        if self.closed || self.fallback {
            return false;
        }
        let action = match name {
            "toggle" if self.state.playing => Action::Pause,
            "toggle" | "play" => Action::Play,
            "pause" => Action::Pause,
            "next" => Action::Next,
            "previous" => Action::Previous,
            "seek" if position.is_some_and(f64::is_finite) => Action::Seek(position.unwrap()),
            _ => return false,
        };
        let switching = matches!(action, Action::Next | Action::Previous);
        if self.control(action).await.is_ok() && !self.fallback && !switching {
            self.send(Update {
                change: Some(self.change(false, None)),
                ..self.status("transport")
            });
        }
        true
    }

    pub async fn shutdown(&mut self) -> bool {
        if !self.closed && !self.fallback {
            if let Some(state) = self.current() {
                self.session.observe(&state, false);
                self.state = state;
                let _ = execute(&self.player, self.state.key.clone(), Command::Close).await;
                if self.session.listen().is_some() {
                    // A natural transition may have beaten the view's last write.
                    self.save(true).await;
                }
            }
            self.finish(Some(Outcome::Stopped)).await;
        }
        self.closed = true;
        self.listener = None;
        self.background = None;
        self.writer.flush().await
    }
}
