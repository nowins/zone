use super::*;
use crate::Snapshot;

#[test]
fn radio_refill_bans_only_an_explicit_skip_and_never_an_adaptive_restart() {
    let mut q = Queue::new(vec!["a".into(), "b".into()], None, Repeat::Off, true).unwrap();
    for (id, seconds, reason, expected) in [
        ("a", 2., Advance::Next, Some(Refill::UserSkip("a"))),
        ("a", 2., Advance::Ended, Some(Refill::Completed("a"))),
        ("b", 2., Advance::Ended, Some(Refill::Completed("b"))),
        ("b", 2., Advance::Previous, Some(Refill::Previous)),
        ("b", 3.1, Advance::Previous, None),
    ] {
        let step = q.advance(id, seconds, reason);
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
    let queue = Queue::new(vec!["song".into()], None, Repeat::Off, false).unwrap();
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
    let ids = vec!["a".to_owned(), "b".to_owned()];
    for order in [vec!["a"], vec!["a", "a"], vec!["b", "c"]] {
        assert!(Queue::new(
            ids.clone(),
            Some(order.into_iter().map(String::from).collect()),
            Repeat::All,
            true
        )
        .is_none());
    }
    let mut queue = Queue::new(ids.clone(), Some(ids.clone()), Repeat::All, true).unwrap();
    assert_eq!(queue.advance("b", 5., Advance::Previous), Step::Restart);
    assert_eq!(
        queue.advance("b", 3., Advance::Previous),
        Step::Move("a".into())
    );
    assert_eq!(
        queue.advance("b", 5., Advance::Next),
        Step::Move("a".into())
    );
    assert_eq!(queue.order(), ["b", "a"]);
    assert_eq!(queue.ids(), ids);
}

#[test]
fn forward_and_backward_seek_preserve_consumed_and_terminal_clocks() {
    let q = Queue::new(vec!["song".into()], None, Repeat::Off, false).unwrap();
    let mut s = Session::new(q, vec![]);
    assert!(s.started(&state("a", 1, 0.), false, || "seek".into()));
    assert!(s.observe(&state("a", 1, 3.), false));
    assert!(s.observe(&state("a", 2, 114.), true));
    assert!(s.observe(&state("a", 2, 114.5), false));
    assert!(s.observe(&state("a", 3, 10.), true));
    let heard = s.finish().unwrap();
    assert_eq!((heard.seconds, heard.max_progress, heard.position), (3.5, 114.5, 10.));
    assert!(s.finish().is_none());
}
