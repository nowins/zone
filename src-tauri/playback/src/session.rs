//! Local music policy shared by attached and headless players.
//! No platform, IPC, filesystem or database types cross this boundary.
use std::collections::{hash_map::RandomState, HashMap, HashSet};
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

/// A queue entry identifies one occurrence of a recording, not the recording
/// itself. Track IDs remain the catalog/decoder/listen identity.
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "transport",
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct QueueEntry {
    pub entry_id: String,
    pub track_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queue {
    entries: Vec<QueueEntry>,
    index: HashMap<String, usize>,
    available_tracks: HashSet<String>,
    shuffled: Option<Vec<String>>,
    pub shuffle_enabled: bool,
    pub repeat: Repeat,
    pub adaptive_previous: bool,
}

impl Queue {
    /// The actual shuffled permutation contains every durable entry including
    /// temporarily unavailable recordings. Availability is a transport view.
    pub fn new(
        entries: Vec<QueueEntry>,
        shuffled: Option<Vec<String>>,
        shuffle_enabled: bool,
        available_track_ids: Vec<String>,
        repeat: Repeat,
        adaptive_previous: bool,
    ) -> Option<Self> {
        let mut index = HashMap::with_capacity(entries.len());
        for (position, entry) in entries.iter().enumerate() {
            if entry.entry_id.is_empty()
                || entry.track_id.is_empty()
                || index.insert(entry.entry_id.clone(), position).is_some()
            {
                return None;
            }
        }
        if let Some(order) = &shuffled {
            if !shuffle_enabled || order.len() != entries.len() {
                return None;
            }
            let mut seen = HashSet::with_capacity(order.len());
            if !order
                .iter()
                .all(|id| index.contains_key(id) && seen.insert(id))
            {
                return None;
            }
        }
        Some(Self {
            entries,
            index,
            available_tracks: available_track_ids.into_iter().collect(),
            shuffled,
            shuffle_enabled,
            repeat,
            adaptive_previous,
        })
    }

    pub fn entries(&self) -> &[QueueEntry] {
        &self.entries
    }

    pub fn entry(&self, entry_id: &str) -> Option<&QueueEntry> {
        self.index.get(entry_id).map(|&i| &self.entries[i])
    }

    pub fn shuffled(&self) -> Option<&[String]> {
        self.shuffled.as_deref()
    }

    pub fn order(&self) -> Vec<&str> {
        if let Some(order) = &self.shuffled {
            order.iter().map(String::as_str).collect()
        } else {
            self.entries.iter().map(|e| e.entry_id.as_str()).collect()
        }
    }

    pub fn playable_order(&self) -> Vec<&str> {
        self.order()
            .into_iter()
            .filter(|id| {
                self.entry(id)
                    .is_some_and(|entry| self.available_tracks.contains(&entry.track_id))
            })
            .collect()
    }

    pub fn matches_track(&self, entry_id: &str, track_id: &str) -> bool {
        self.entry(entry_id).is_some_and(|e| e.track_id == track_id)
    }

    /// Structure changes may move/remove an entry, but never reassign an
    /// existing occurrence to a different recording.
    pub fn preserves_entry_tracks(&self, previous: &Self) -> bool {
        self.entries.iter().all(|entry| {
            previous
                .entry(&entry.entry_id)
                .map_or(true, |old| old.track_id == entry.track_id)
        })
    }

    pub fn available(&self, current: Option<&str>) -> (bool, bool) {
        let order = self.playable_order();
        if order.is_empty() {
            return (false, false);
        }
        let Some(index) = order.iter().position(|id| Some(*id) == current) else {
            // An old/removed/unavailable cursor is unbound to the playable
            // projection. An explicit Previous or Next may enter either edge.
            return (true, true);
        };
        if self.repeat == Repeat::All {
            return (order.len() > 1, order.len() > 1);
        }
        (index > 0, index + 1 < order.len())
    }

    /// Return the next predictable playable recording for background preflight,
    /// not an entry ID. A shuffle wrap isn't known until advance runs.
    pub fn upcoming(&self, current: Option<&str>) -> Option<&str> {
        if self.repeat == Repeat::One {
            return None;
        }
        let order = self.playable_order();
        let at = order
            .iter()
            .position(|id| Some(*id) == current)
            .map_or(0, |n| n + 1);
        let entry = order.get(at).or_else(|| {
            if self.repeat == Repeat::All && self.shuffled.is_none() {
                order.first()
            } else {
                None
            }
        })?;
        if Some(*entry) == current {
            return None;
        }
        self.entry(entry).map(|e| e.track_id.as_str())
    }

    /// An old database can retain shuffle intent without a recorded order.
    /// Only an explicit user playback/navigation action creates the order.
    pub fn materialize_shuffle(&mut self, current: Option<&str>) -> bool {
        let mut random = None;
        self.materialize_shuffle_with(current, |i| {
            let hash = random.get_or_insert_with(RandomState::new).hash_one(i);
            (hash >> 11) as f64 / (1u64 << 53) as f64
        })
    }

    pub fn materialize_shuffle_with(
        &mut self,
        current: Option<&str>,
        mut sample: impl FnMut(usize) -> f64,
    ) -> bool {
        if !self.shuffle_enabled || self.shuffled.is_some() {
            return false;
        }
        self.shuffle_all(current, &mut sample);
        true
    }

    fn shuffle_all(&mut self, current: Option<&str>, sample: &mut impl FnMut(usize) -> f64) {
        let mut order: Vec<String> = self.entries.iter().map(|e| e.entry_id.clone()).collect();
        let from = if let Some(at) = order.iter().position(|id| Some(id.as_str()) == current) {
            order[..=at].rotate_right(1);
            1
        } else {
            0
        };
        for i in ((from + 1)..order.len()).rev() {
            let count = i + 1 - from;
            let offset = (sample(i).clamp(0., 0.999999) * count as f64) as usize;
            order.swap(i, from + offset);
        }
        self.shuffled = Some(order);
    }

    pub fn will_reshuffle(&self, current: Option<&str>, reason: Advance) -> bool {
        if self.repeat != Repeat::All || reason == Advance::Previous || self.shuffled.is_none() {
            return false;
        }
        let playable = self.playable_order();
        playable.len() > 1 && playable.last().copied() == current
    }

    pub fn advance(&mut self, current: Option<&str>, position: f64, reason: Advance) -> Step {
        let mut random = None;
        self.advance_with(current, position, reason, |i| {
            let hash = random.get_or_insert_with(RandomState::new).hash_one(i);
            (hash >> 11) as f64 / (1u64 << 53) as f64
        })
    }

    pub fn advance_with(
        &mut self,
        current: Option<&str>,
        position: f64,
        reason: Advance,
        mut sample: impl FnMut(usize) -> f64,
    ) -> Step {
        if reason == Advance::Ended && self.repeat == Repeat::One {
            return Step::Restart;
        }
        let order = self.playable_order();
        let n = order.len();
        if n == 0 {
            return Step::Empty;
        }
        let previous = reason == Advance::Previous;
        let index = order.iter().position(|id| Some(*id) == current);
        if previous && self.adaptive_previous && position > 3.0 && index.is_some() {
            return Step::Restart;
        }
        let target = match (index, previous) {
            (None, true) => n - 1,
            (None, false) => 0,
            (Some(i), true) if i > 0 => i - 1,
            (Some(i), false) if i + 1 < n => i + 1,
            _ if self.repeat != Repeat::All => return Step::Boundary,
            (_, true) => n - 1,
            (_, false) if n > 1 && self.shuffled.is_some() => {
                // Fisher-Yates over all durable occurrences, including
                // unavailable ones. Pin the departing occurrence to the
                // head, then enter the next playable occurrence.
                self.shuffle_all(current, &mut sample);
                return Step::Move(self.playable_order()[1].to_owned());
            }
            _ => 0,
        };
        let id = order[target];
        if Some(id) == current {
            Step::Restart
        } else {
            Step::Move(id.to_owned())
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
    pub position: f64,
    pub duration: f64,
    pub seconds: f64,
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
        if let Some(listen) = self.listen.as_mut() {
            listen.position = state.position;
            listen.max_progress = listen.max_progress.max(state.position);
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
            position: state.position,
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
        listen.position = s.position;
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
