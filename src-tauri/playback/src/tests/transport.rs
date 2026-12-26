//! A real output device, no desktop SDK, WebView, database or app process.
use super::wave;
use crate::{
    session::{Listen, Outcome},
    transport::{execute, Action, Checkpoint, Controller, Program, Storage, Update},
    Command, Event, Player, Track,
};
use std::{
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

#[derive(Default)]
struct Log {
    starts: Vec<Listen>,
    ends: Vec<(Listen, Outcome)>,
    saved: Vec<Checkpoint>,
    writable: bool,
}

#[derive(Clone)]
struct Memory {
    path: PathBuf,
    log: Arc<Mutex<Log>>,
}

impl Storage for Memory {
    fn resolve(&self, id: String) -> Result<Track, String> {
        if !matches!(id.as_str(), "one" | "two") {
            return Err("Not a registered track".into());
        }
        Ok(Track {
            id,
            path: self.path.clone(),
        })
    }

    async fn start(&self, listen: &Listen) {
        self.log.lock().unwrap().starts.push(listen.clone());
    }

    async fn finish(&self, listen: Listen, outcome: Outcome) {
        self.log.lock().unwrap().ends.push((listen, outcome));
    }

    async fn checkpoint(&self, value: Checkpoint) {
        self.log.lock().unwrap().saved.push(value);
    }

    async fn flush(&self) -> bool {
        self.log.lock().unwrap().writable
    }
}

#[test]
#[ignore = "Uses the default WASAPI output at zero volume"]
fn standalone_transport_survives_unsubscribe_device_reset_and_late_events() {
    let file = wave(2, 44100 * 20);
    let log = Arc::new(Mutex::new(Log::default()));
    let catalog = Memory {
        path: file.0.clone(),
        log: log.clone(),
    };
    let (send, events) = mpsc::channel();
    let player = Arc::new(
        Player::new(move |event, state| {
            if matches!(event, Event::Ended | Event::DeviceChanged | Event::Error(_)) {
                let _ = send.send((event, state.clone()));
            }
        })
        .unwrap(),
    );
    let program = Program {
        queue: vec!["one".into(), "two".into()],
        shuffled: None,
        history: vec![],
        repeat: "off".into(),
        adaptive_previous: false,
        radio: None,
    };
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(async {
            let key = "standalone";
            let state = execute(
                &player,
                key.into(),
                Command::Load {
                    track: catalog.resolve("one".into()).unwrap(),
                    volume: 0.,
                },
            )
            .await
            .unwrap()
            .unwrap();
            let (tx, old) = mpsc::channel::<Update>();
            let mut session = Controller::new(
                player.clone(),
                catalog,
                state,
                program,
                Box::new(move |s| {
                    let _ = tx.send(s);
                }),
            )
            .unwrap();
            let started = session
                .request(key, Some(key), Action::Play)
                .await
                .unwrap()
                .unwrap();
            assert!(started.playing);
            // Failure at either commit point must leave the old connection usable.
            assert!(session
                .detach(key, key, started.revision, || panic!("dirty store"))
                .await
                .is_err());
            log.lock().unwrap().writable = true;
            assert!(session
                .detach(key, key, started.revision, || Err("shown again".into()))
                .await
                .is_err());
            session
                .request(key, Some(key), Action::Analyze(false))
                .await
                .unwrap();
            let background = session
                .detach(key, key, started.revision, || Ok(()))
                .await
                .unwrap();
            assert!(matches!(
                old.try_recv(),
                Err(mpsc::TryRecvError::Disconnected)
            ));
            assert!(session
                .request(key, Some(key), Action::Pause)
                .await
                .is_err());
            assert_eq!(
                background.borrow().as_ref().unwrap().upcoming.as_deref(),
                Some("two")
            );
            execute(&player, key.into(), Command::ResetDevice)
                .await
                .unwrap();
            let receive = || events.recv_timeout(Duration::from_secs(5)).unwrap();
            let (event, reset) = receive();
            assert_eq!(event, Event::DeviceChanged);
            assert!(reset.playing && reset.recoveries == 1 && reset.underruns == 0);
            session.observe(event, reset).await;
            assert!(session.transport("pause", None).await);
            assert!(session.transport("seek", Some(7.)).await);
            assert_eq!(background.borrow().as_ref().unwrap().state.position, 7.);
            assert!(session.transport("play", None).await);
            assert!(session.transport("seek", Some(20.)).await);
            let (event, end) = receive();
            assert_eq!(event, Event::Ended);
            session.observe(event, end.clone()).await;
            let (tx, rx) = mpsc::channel();
            let back = session
                .attach(Box::new(move |s| {
                    let _ = tx.send(s);
                }))
                .unwrap();
            assert!(background.has_changed().is_err());
            assert_eq!(back.state.id, "two");
            assert!(back.state.playing);
            assert_ne!(key, back.lease);
            session.observe(event, end).await;
            assert!(session.close(key, Some(key)).await.is_err());
            assert!(session.transport("pause", None).await);
            let paused = rx.try_recv().unwrap();
            assert_eq!(paused.id, "two");
            assert!(!paused.playing && paused.sequence > back.state.sequence);
            assert!(session.shutdown().await);
            assert!(session.shutdown().await);
            assert!(player.snapshot().is_none());
        });
    let log = log.lock().unwrap();
    assert_eq!((log.starts.len(), log.ends.len()), (2, 2));
    for (i, (listen, _)) in log.ends.iter().enumerate() {
        assert_eq!(listen.id, log.starts[i].id);
        assert_eq!(listen.track, ["one", "two"][i]);
    }
    assert_eq!(log.ends[0].1, Outcome::Completed);
    assert!(
        log.ends[0].0.seconds < 5.,
        "seeking must not add listening time"
    );
    assert_eq!(log.ends[1].1, Outcome::Stopped);
    assert_eq!(log.saved.last().unwrap().id, "two");
    assert!(log
        .saved
        .iter()
        .any(|s| s.history.as_deref() == Some(&["two".into(), "one".into()])));
}
