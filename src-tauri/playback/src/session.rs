//! Local music policy shared by attached and headless players.
//! No platform, IPC, filesystem or database types cross this boundary.
use std::collections::{hash_map::RandomState, HashMap};
use std::hash::BuildHasher;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Repeat {
    Off,
    One,
    All,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Advance {
    Previous,
    Next,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    Empty,
    Boundary,
    Restart,
    Move(String),
}

/// A recommendation provider owns ranking. Only the session that advanced
/// the cursor can classify a departure as a skip or a natural completion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refill<'a> {
    UserSkip(&'a str),
    Completed(&'a str),
    Previous,
}

impl Step {
    pub fn refill<'a>(&self, current: &'a str, reason: Advance) -> Option<Refill<'a>> {
        if matches!(self, Step::Restart) {
            return None;
        }
        Some(match reason {
            Advance::Next => Refill::UserSkip(current),
            Advance::Ended => Refill::Completed(current),
            Advance::Previous => Refill::Previous,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queue {
    ids: Vec<String>,
    shuffled: Option<Vec<String>>,
    pub repeat: Repeat,
    pub adaptive_previous: bool,
}

impl Queue {
    /// The actual shuffled permutation is part of a live session. Never roll
    /// it again on attach, including when the current song isn't the first.
    pub fn new(
        ids: Vec<String>,
        shuffled: Option<Vec<String>>,
        repeat: Repeat,
        adaptive_previous: bool,
    ) -> Option<Self> {
        if ids.iter().any(String::is_empty) {
            return None;
        }
        if let Some(order) = &shuffled {
            if ids.len() != order.len() {
                return None;
            }
            let mut counts = HashMap::<&str, usize>::with_capacity(ids.len());
            for id in &ids {
                *counts.entry(id).or_default() += 1;
            }
            for id in order {
                let count = counts.get_mut(id.as_str())?;
                *count = count.checked_sub(1)?;
            }
        }
        Some(Self {
            ids,
            shuffled,
            repeat,
            adaptive_previous,
        })
    }

    pub fn ids(&self) -> &[String] {
        &self.ids
    }

    pub fn shuffled(&self) -> Option<&[String]> {
        self.shuffled.as_deref()
    }

    pub fn order(&self) -> &[String] {
        self.shuffled().unwrap_or(&self.ids)
    }

    pub fn available(&self, current: &str) -> (bool, bool) {
        let order = self.order();
        if self.repeat == Repeat::All {
            return (order.len() > 1, order.len() > 1);
        }
        order
            .iter()
            .position(|id| id == current)
            .map(|i| (i > 0, i + 1 < order.len()))
            .unwrap_or_default()
    }

    pub fn advance(&mut self, current: &str, position: f64, reason: Advance) -> Step {
        let mut random = None;
        self.advance_with(current, position, reason, |i| {
            let hash = random.get_or_insert_with(RandomState::new).hash_one(i);
            (hash >> 11) as f64 / (1u64 << 53) as f64
        })
    }

    pub fn advance_with(
        &mut self,
        current: &str,
        position: f64,
        reason: Advance,
        mut sample: impl FnMut(usize) -> f64,
    ) -> Step {
        if reason == Advance::Ended && self.repeat == Repeat::One {
            return Step::Restart;
        }
        let n = self.ids.len();
        if n == 0 {
            return Step::Empty;
        }
        let previous = reason == Advance::Previous;
        if previous && self.adaptive_previous && position > 3.0 {
            return Step::Restart;
        }
        let index = self.order().iter().position(|id| id == current);
        let target = match (index, previous) {
            (None, true) => n - 1,
            (None, false) => 0,
            (Some(i), true) if i > 0 => i - 1,
            (Some(i), false) if i + 1 < n => i + 1,
            _ if self.repeat != Repeat::All => return Step::Boundary,
            (_, true) => n - 1,
            (_, false) if n > 1 && self.shuffled.is_some() => {
                let mut order = self.ids.clone();
                // Fisher-Yates over the other songs, with the current one
                // pinned to the head so wrapping cannot repeat it immediately.
                let at = order.iter().position(|id| id == current).unwrap();
                order[..=at].rotate_right(1);
                for i in (2..n).rev() {
                    let offset = (sample(i).clamp(0., 0.999999) * i as f64) as usize;
                    order.swap(i, 1 + offset);
                }
                self.shuffled = Some(order);
                1
            }
            _ => 0,
        };
        let id = &self.order()[target];
        if id == current {
            Step::Restart
        } else {
            Step::Move(id.clone())
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Replaced,
    Skipped,
    Stopped,
    Error,
}

/// One listen can outlive any number of pause/resume and display cycles.
/// Accumulate consumed media time, never time spent paused or skipped by a seek.
#[derive(Clone, Debug, PartialEq)]
pub struct Listen {
    pub id: String,
    pub track: String,
    pub restart: bool,
    pub start: f64,
    pub max_progress: f64,
    pub duration: f64,
    pub seconds: f64,
}

impl Listen {
    pub fn replacement(&self) -> Outcome {
        if self.max_progress < 3.0
            || (self.duration > 0.0 && self.max_progress >= self.duration * 0.5)
        {
            Outcome::Replaced
        } else {
            Outcome::Skipped
        }
    }
}

/// Single-writer session state. Each source has a unique key; revisions
/// distinguish discontinuities within a source from delayed device events.
#[derive(Debug)]
pub struct Session {
    pub queue: Queue,
    history: Vec<String>,
    listen: Option<Listen>,
    key: String,
    revision: u64,
    ended: bool,
    playing: bool,
    position: f64,
}

impl Session {
    pub fn new(queue: Queue, history: Vec<String>) -> Self {
        Self {
            queue,
            history,
            listen: None,
            key: String::new(),
            revision: 0,
            ended: false,
            playing: false,
            position: 0.,
        }
    }

    pub fn history(&self) -> &[String] {
        &self.history
    }
    pub fn listen(&self) -> Option<&Listen> {
        self.listen.as_ref()
    }

    /// Only a confirmed start is allowed to change history or open a listen.
    pub fn started(
        &mut self,
        state: &crate::Snapshot,
        restart: bool,
        next_id: impl FnOnce() -> String,
    ) -> bool {
        if !state.playing
            || self
                .listen
                .as_ref()
                .is_some_and(|l| l.track != state.id || self.key != state.key)
        {
            return false;
        }
        self.key.clone_from(&state.key);
        self.revision = state.revision;
        self.ended = false;
        self.position = state.position;
        self.playing = true;
        if self.listen.is_some() {
            return false;
        }
        if self.history.first() != Some(&state.id) {
            self.history.retain(|s| s != &state.id);
            self.history.insert(0, state.id.clone());
            self.history.truncate(24);
        }
        self.listen = Some(Listen {
            id: next_id(),
            track: state.id.clone(),
            restart,
            start: state.position,
            max_progress: state.position,
            duration: state.duration,
            seconds: 0.,
        });
        true
    }

    /// A seek establishes a new clock baseline. A late event cannot settle
    /// a newer timeline or move the position backwards within a revision.
    pub fn observe(&mut self, s: &crate::Snapshot, seek: bool) -> bool {
        if self.key != s.key
            || self.ended
            || self.revision > s.revision
            || (self.revision == s.revision && s.position < self.position)
        {
            return false;
        }
        let Some(listen) = self.listen.as_mut().filter(|l| l.track == s.id) else {
            return false;
        };
        if self.playing && !seek {
            listen.seconds += (s.position - self.position).max(0.);
        }
        self.revision = s.revision;
        self.position = s.position;
        self.playing = s.playing;
        listen.max_progress = listen.max_progress.max(s.position);
        listen.duration = s.duration;
        true
    }

    pub fn finish(&mut self) -> Option<Listen> {
        self.playing = false;
        self.ended = true;
        self.listen.take()
    }
}

#[cfg(test)]
mod tests;
