use super::*;
use crate::Snapshot;

fn entries(ids: &[&str]) -> Vec<QueueEntry> {
    ids.iter()
        .map(|id| QueueEntry {
            entry_id: (*id).into(),
            track_id: (*id).into(),
        })
        .collect()
}
fn ids(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).into()).collect()
}
fn duplicate_entries() -> Vec<QueueEntry> {
    [("a1", "a"), ("b1", "b"), ("a2", "a"), ("c1", "c")]
        .into_iter()
        .map(|(entry, track)| QueueEntry {
            entry_id: entry.into(),
            track_id: track.into(),
        })
        .collect()
}

#[test]
fn radio_refill_bans_only_an_explicit_skip_and_never_an_adaptive_restart() {
    let mut q = Queue::new(
        entries(&["a", "b"]),
        None,
        false,
        ids(&["a", "b"]),
        Repeat::Off,
        true,
    )
    .unwrap();
    for (id, seconds, reason, expected) in [
        ("a", 2., Advance::Next, Some(Refill::UserSkip("a"))),
        ("a", 2., Advance::Ended, Some(Refill::Completed("a"))),
        ("b", 2., Advance::Ended, Some(Refill::Completed("b"))),
        ("b", 2., Advance::Previous, Some(Refill::Previous)),
        ("b", 3.1, Advance::Previous, None),
    ] {
        let step = q.advance(Some(id), seconds, reason);
        assert_eq!(step.refill(id, reason), expected);
    }
}

fn state(key: &str, revision: u64, position: f64) -> Snapshot {
    Snapshot {
        id: "song".into(),
        key: key.into(),
        revision,
        position,
        duration: 120.,
        playing: true,
        rate: 44100,
        volume: 0.5,
        underruns: 0,
        recoveries: 0,
        timing: Default::default(),
    }
}

#[test]
fn only_confirmed_play_and_consumed_frames_can_count() {
    let queue = Queue::new(
        entries(&["song"]),
        None,
        false,
        ids(&["song"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    let mut s = Session::new(queue, (0..24).map(|i| i.to_string()).collect());
    let mut v = state("a", 1, 2.);
    v.playing = false;
    assert!(!s.started(&v, false, || panic!()));
    assert_eq!(s.history()[0], "0");
    v.playing = true;
    assert!(s.started(&v, false, || "first".into()));
    assert_eq!(s.history().len(), 24);
    assert!(!s.observe(&state("other", 9, 120.), false));
    assert!(s.observe(&state("a", 1, 4.), false));
    v = state("a", 2, 5.);
    v.playing = false;
    assert!(s.observe(&v, false));
    v = state("a", 3, 30.);
    v.playing = false;
    assert!(s.observe(&v, true));
    assert!(!s.started(&state("a", 4, 30.), false, || panic!()));
    assert!(s.observe(&state("a", 4, 35.), false));
    assert!(s.observe(&state("a", 5, 1.), true));
    assert!(!s.observe(&state("a", 4, 120.), false));
    assert!(!s.observe(&state("a", 5, 0.), false));
    let heard = s.finish().unwrap();
    assert_eq!((heard.seconds, heard.max_progress), (8., 35.));
    assert_eq!(heard.position, 1.);
    assert!(s.finish().is_none());
    assert!(!s.observe(&state("a", 5, 120.), false));
    assert!(s.started(&state("a", 6, 0.), true, || "second".into()));
    assert_eq!(s.history().iter().filter(|t| *t == "song").count(), 1);
    assert_eq!(s.listen().unwrap().id, "second");
}

#[test]
fn invalid_permutations_cannot_inject_tracks_or_duplicate_items() {
    let entries = entries(&["a", "b"]);
    let tracks = ids(&["a", "b"]);
    for order in [vec!["a"], vec!["a", "a"], vec!["b", "c"]] {
        assert!(Queue::new(
            entries.clone(),
            Some(order.into_iter().map(String::from).collect()),
            true,
            tracks.clone(),
            Repeat::All,
            true
        )
        .is_none());
    }
    let mut queue = Queue::new(
        entries.clone(),
        Some(tracks.clone()),
        true,
        tracks,
        Repeat::All,
        true,
    )
    .unwrap();
    assert_eq!(
        queue.advance(Some("b"), 5., Advance::Previous),
        Step::Restart
    );
    assert_eq!(
        queue.advance(Some("b"), 3., Advance::Previous),
        Step::Move("a".into())
    );
    assert_eq!(
        queue.advance(Some("b"), 5., Advance::Next),
        Step::Move("a".into())
    );
    assert_eq!(queue.order(), ["b", "a"]);
    assert_eq!(queue.entries(), entries);
}

#[test]
fn forward_and_backward_seek_preserve_consumed_and_terminal_clocks() {
    let q = Queue::new(
        entries(&["song"]),
        None,
        false,
        ids(&["song"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    let mut s = Session::new(q, vec![]);
    assert!(s.started(&state("a", 1, 0.), false, || "seek".into()));
    assert!(s.observe(&state("a", 1, 3.), false));
    assert!(s.observe(&state("a", 2, 114.), true));
    assert!(s.observe(&state("a", 2, 114.5), false));
    assert!(s.observe(&state("a", 3, 10.), true));
    let heard = s.finish().unwrap();
    assert_eq!(
        (heard.seconds, heard.max_progress, heard.position),
        (3.5, 114.5, 10.)
    );
    assert!(s.finish().is_none());
}

#[test]
fn distinct_occurrences_traverse_and_repeat_without_track_identity_aliases() {
    let mut queue = Queue::new(
        duplicate_entries(),
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        true,
    )
    .unwrap();
    assert_eq!(
        queue.advance(Some("a1"), 0., Advance::Next),
        Step::Move("b1".into())
    );
    assert_eq!(
        queue.advance(Some("b1"), 0., Advance::Next),
        Step::Move("a2".into())
    );
    assert_eq!(
        queue.advance(Some("a2"), 0., Advance::Next),
        Step::Move("c1".into())
    );
    assert_eq!(queue.advance(Some("c1"), 0., Advance::Next), Step::Boundary);
    assert_eq!(
        queue.advance(Some("a2"), 0., Advance::Previous),
        Step::Move("b1".into())
    );
    assert_eq!(
        queue.advance(Some("a2"), 4., Advance::Previous),
        Step::Restart
    );
    queue.repeat = Repeat::One;
    assert_eq!(
        queue.advance(Some("a2"), 120., Advance::Ended),
        Step::Restart
    );
    queue.repeat = Repeat::All;
    assert_eq!(
        queue.advance(Some("c1"), 0., Advance::Next),
        Step::Move("a1".into())
    );
    assert_eq!(
        queue.advance(Some("a1"), 0., Advance::Previous),
        Step::Move("c1".into())
    );
    assert_eq!(queue.available(None), (true, true));
    assert_eq!(
        queue.advance(None, 10., Advance::Previous),
        Step::Move("c1".into())
    );
    assert_eq!(
        queue.advance(None, 10., Advance::Next),
        Step::Move("a1".into())
    );
    let mut adjacent = duplicate_entries();
    adjacent.swap(1, 2);
    let mut queue = Queue::new(
        adjacent,
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    assert_eq!(
        queue.advance(Some("a1"), 0., Advance::Next),
        Step::Move("a2".into())
    );
    assert_eq!(
        queue.upcoming(Some("a1")),
        Some("a"),
        "preflight is recording-scoped, not occurrence-scoped"
    );
    assert_eq!(
        queue.advance(Some("a2"), 0., Advance::Next),
        Step::Move("b1".into())
    );
}

#[test]
fn full_permutation_survives_availability_changes_and_reshuffle() {
    let entries = duplicate_entries();
    let shuffled = ids(&["c1", "a2", "b1", "a1"]);
    let tracks = ids(&["a", "c"]);
    let mut queue = Queue::new(
        entries.clone(),
        Some(shuffled.clone()),
        true,
        tracks,
        Repeat::All,
        true,
    )
    .unwrap();
    assert_eq!(queue.order(), ["c1", "a2", "b1", "a1"]);
    assert_eq!(queue.playable_order(), ["c1", "a2", "a1"]);
    assert_eq!(
        queue.advance(Some("a2"), 0., Advance::Next),
        Step::Move("a1".into())
    );
    assert!(queue.will_reshuffle(Some("a1"), Advance::Next));
    let next = queue.advance_with(Some("a1"), 0., Advance::Next, |_| 0.);
    assert_ne!(next, Step::Move("a1".into()));
    assert_ne!(next, Step::Move("b1".into()));
    let saved = queue.shuffled().unwrap().to_vec();
    assert_eq!(saved.len(), 4);
    assert!(saved.contains(&"b1".into()));
    let reopened = Queue::new(
        entries.clone(),
        Some(saved.clone()),
        true,
        ids(&["a", "b", "c"]),
        Repeat::All,
        true,
    )
    .unwrap();
    assert_eq!(
        reopened.order(),
        saved.iter().map(String::as_str).collect::<Vec<_>>()
    );
    assert!(reopened.playable_order().contains(&"b1"));
    let unshuffled = Queue::new(
        entries,
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::All,
        true,
    )
    .unwrap();
    assert_eq!(unshuffled.order(), ["a1", "b1", "a2", "c1"]);
}

#[test]
fn duplicate_recordings_are_valid_but_entry_reuse_or_counted_permutation_is_not() {
    let entries = duplicate_entries();
    let original = Queue::new(
        entries.clone(),
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    let mut changed = entries.clone();
    changed[2].track_id = "b".into();
    let changed = Queue::new(
        changed,
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    assert!(!changed.preserves_entry_tracks(&original));
    let mut reused = entries.clone();
    reused[2].entry_id = "a1".into();
    assert!(Queue::new(
        reused,
        None,
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false
    )
    .is_none());
    assert!(Queue::new(
        entries,
        Some(ids(&["a1", "a1", "b1", "c1"])),
        true,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false
    )
    .is_none());
}

#[test]
fn old_shuffle_intent_stays_unknown_until_explicit_user_materialization() {
    let entries = duplicate_entries();
    let mut queue = Queue::new(
        entries.clone(),
        None,
        true,
        ids(&["a", "c"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    assert!(queue.shuffle_enabled);
    assert_eq!(queue.shuffled(), None);
    assert_eq!(queue.order(), ["a1", "b1", "a2", "c1"]);
    assert_eq!(queue.playable_order(), ["a1", "a2", "c1"]);
    assert!(queue.materialize_shuffle_with(Some("a2"), |_| 0.));
    let saved = queue.shuffled().unwrap().to_vec();
    assert_eq!(saved.first().unwrap(), "a2");
    assert_eq!(saved.len(), 4);
    assert!(
        saved.contains(&"b1".into()),
        "disabled recording remains in actual permutation"
    );
    assert!(
        !queue.materialize_shuffle_with(Some("a1"), |_| panic!("must not reshuffle known order"))
    );
    assert_eq!(queue.shuffled().unwrap(), saved);
    let restored = Queue::new(
        entries.clone(),
        Some(saved.clone()),
        true,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false,
    )
    .unwrap();
    assert_eq!(restored.shuffled().unwrap(), saved);
    assert!(Queue::new(
        entries,
        Some(saved),
        false,
        ids(&["a", "b", "c"]),
        Repeat::Off,
        false
    )
    .is_none());
}
