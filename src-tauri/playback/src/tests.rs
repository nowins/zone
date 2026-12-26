use super::*;
#[cfg(all(windows, feature = "transport"))]
mod transport;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn wave(channels: u16, frames: usize) -> Fixture {
    let path = std::env::temp_dir().join(format!(
        "zone-player-{}-{}.wav",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let samples = frames as u32 * channels as u32;
    let mut data = b"RIFF".to_vec();
    data.extend((36 + samples * 2).to_le_bytes());
    data.extend(b"WAVEfmt ");
    data.extend(16u32.to_le_bytes());
    data.extend(1u16.to_le_bytes());
    data.extend(channels.to_le_bytes());
    data.extend(44100u32.to_le_bytes());
    data.extend((88200u32 * channels as u32).to_le_bytes());
    data.extend((2 * channels).to_le_bytes());
    data.extend(16u16.to_le_bytes());
    data.extend(b"data");
    data.extend((samples * 2).to_le_bytes());
    for i in 0..samples {
        data.extend((i.wrapping_mul(239) as i16).to_le_bytes());
    }
    fs::write(&path, data).unwrap();
    Fixture(path)
}

fn all_samples(stream: &mut Stream) -> Vec<[f32; 2]> {
    let mut result = Vec::new();
    let mut block = [[0.0; 2]; 531];
    loop {
        let n = stream.read(&mut block).unwrap();
        if n == 0 {
            break;
        }
        result.extend_from_slice(&block[..n]);
    }
    result
}

#[test]
fn mono_upmix_and_stereo_are_exact_across_packets_and_seeks() {
    for channels in [1, 2] {
        let file = wave(channels, 48001);
        let mut stream = Stream::open(&file.0).unwrap();
        assert_eq!(stream.rate(), 44100);
        let samples = all_samples(&mut stream);
        assert_eq!(samples.len(), 48001);
        for (i, frame) in samples.iter().enumerate() {
            let left = i * channels as usize;
            let value = |n: usize| (n * 239) as i16 as f32 / 32768.0;
            assert_eq!(*frame, [value(left), value(left + channels as usize - 1)]);
        }
        assert_eq!(stream.seek(f64::NAN), Err(Failure::Invalid));
        for n in [30001, 0, 47992, 37] {
            stream.seek(n as f64 / 44100.0).unwrap();
            let mut buf = [[1.0; 2]; 83];
            let count = stream.read(&mut buf).unwrap();
            assert_eq!(&buf[..count], &samples[n..n + count]);
            assert_eq!(count, 83.min(samples.len() - n));
            assert!(buf[count..].iter().all(|v| *v == [1.0; 2]));
        }
    }
}

#[test]
fn invalid_files_and_layouts_are_never_silently_downmixed() {
    let file = wave(6, 128);
    assert!(matches!(Stream::open(&file.0), Err(Failure::Unsupported)));
    fs::write(&file.0, b"bad").unwrap();
    assert!(Stream::open(&file.0).is_err());
}

#[test]
#[ignore = "Requires the high resolution and edited movie fixtures"]
fn high_resolution_and_edited_movies_preserve_the_presentation() {
    let dir = PathBuf::from(std::env::var_os("ZONE_AUDIO_FIXTURES").unwrap());
    for rate in [96000, 192000] {
        let mut movie = Stream::open(&dir.join(format!("wide-{rate}.m4a"))).unwrap();
        let mut raw = Stream::open(&dir.join(format!("wide-{rate}.wav"))).unwrap();
        assert_eq!(movie.rate(), rate);
        assert_eq!(movie.duration(), Some(2.));
        assert_eq!(all_samples(&mut movie), all_samples(&mut raw));
        movie.seek(1.25).unwrap();
        raw.seek(1.25).unwrap();
        assert_eq!(all_samples(&mut movie), all_samples(&mut raw));
    }
    let mut movie = Stream::open(&dir.join("edit.m4a")).unwrap();
    assert_eq!(movie.position(), 0);
    assert_eq!(movie.duration(), Some(4.));
    assert_eq!(all_samples(&mut movie).len(), 4 * 44100);
    movie.seek(1.75).unwrap();
    let mut actual = vec![[0.; 2]; 22050];
    assert_eq!(movie.read(&mut actual).unwrap(), actual.len());
    let expected = std::fs::read(dir.join("seek.f32")).unwrap();
    assert_eq!(expected.len(), actual.len() * 8);
    let error = expected
        .as_chunks::<4>()
        .0
        .iter()
        .zip(actual.iter().flatten())
        .map(|(bytes, sample)| (f32::from_le_bytes(*bytes) - sample).abs())
        .fold(0f32, f32::max);
    assert!(
        error < 0.0001,
        "edited AAC seek changed the signal: {error}"
    );
}

#[test]
#[ignore = "Requires the seven generated ZONE_AUDIO_FIXTURES files"]
fn formats_match_pcm_and_seek_to_the_same_signal() {
    let dir = PathBuf::from(std::env::var_os("ZONE_AUDIO_FIXTURES").unwrap());
    let reference = all_samples(&mut Stream::open(&dir.join("sample.wav")).unwrap());
    for name in [
        "sample.wav",
        "sample.flac",
        "alac.m4a",
        "sample.mp3",
        "sample.m4a",
        "sample.ogg",
        "sample.aac",
    ] {
        let mut stream = Stream::open(&dir.join(name)).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let pcm = all_samples(&mut stream);
        let rate = stream.rate() as usize;
        let expected = reference.len() as f64 / 44100.;
        eprintln!(
            "{name} {} Hz, {} frames, metadata {:?}",
            rate,
            pcm.len(),
            stream.duration()
        );
        assert!(
            (pcm.len() as f64 / rate as f64 - expected).abs() < 0.1,
            "{name}"
        );
        if name == "sample.m4a" {
            assert_eq!(pcm.len(), reference.len(), "AAC priming and padding");
            assert_eq!(stream.duration(), Some(expected));
        }
        let lossless = matches!(name, "sample.wav" | "sample.flac" | "alac.m4a");
        if lossless {
            assert_eq!(pcm.len(), reference.len());
            assert!(
                pcm.iter().zip(&reference).all(|(a, b)| a == b),
                "{name}: changed PCM"
            );
        }
        for frame in [rate * 3 / 4 + 29, 0, rate * 11 + 117, rate / 4 + 3] {
            stream
                .seek(frame as f64 / rate as f64)
                .unwrap_or_else(|e| panic!("{name} seek: {e:?}"));
            let mut portion = [[0.0; 2]; 3072];
            assert_eq!(stream.read(&mut portion).unwrap(), portion.len());
            let error = pcm[frame..]
                .iter()
                .zip(portion)
                .flat_map(|(a, b)| [(a[0] - b[0]).abs(), (a[1] - b[1]).abs()])
                .fold(0f32, f32::max);
            eprintln!("{name} max seek deviation {error}");
            assert!(
                error <= if lossless { 0.0 } else { 0.0001 },
                "{name} seek mismatch at {frame}"
            );
        }
    }
}

#[test]
#[ignore = "requires generated audio fixtures"]
fn variable_bitrate_seek_uses_decoded_frames() {
    let dir = PathBuf::from(std::env::var_os("ZONE_AUDIO_FIXTURES").unwrap());
    let mut stream = Stream::open(&dir.join("variable.aac")).unwrap();
    let rate = stream.rate() as usize;
    let start = 24 * rate;
    let estimated = stream.duration().unwrap();
    stream.seek(24.).unwrap();
    assert_eq!(stream.position(), start as u64);
    let tail = all_samples(&mut stream);
    let length = stream.duration().unwrap();
    let complete = all_samples(&mut Stream::open(&dir.join("variable.aac")).unwrap());
    eprintln!(
        "ADTS start estimate={estimated}, actual={length}, tail={}",
        tail.len()
    );
    assert_eq!(complete.len(), start + tail.len());
    assert_eq!(length, complete.len() as f64 / rate as f64);
    assert!((25.0..25.1).contains(&length));
}

#[cfg(windows)]
#[test]
#[ignore = "Initializes and tears down Windows device notifications without opening an output"]
fn device_notifications_survive_recreating_the_last_player() {
    use crate::windows::{Apartment, Wake};
    use std::{sync::mpsc, time::Duration};
    let file = wave(2, 44100);
    for cycle in 0..100 {
        // A permanently unavailable subscription must not count as a fix.
        let notification = Apartment::new(std::sync::Arc::new(Wake::new().unwrap())).unwrap();
        assert!(
            notification.subscribed(),
            "missing subscription on cycle {cycle}"
        );
        drop(notification);
        let player = Player::new(|_, _| {}).unwrap();
        let (send, response) = mpsc::channel();
        player
            .submit(
                cycle.to_string(),
                Command::Load {
                    track: Track {
                        id: "one".into(),
                        path: file.0.clone(),
                    },
                    volume: 0.,
                },
                move |state| send.send(state).unwrap(),
            )
            .unwrap();
        let state = response
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(!state.playing && state.key == cycle.to_string());
        drop(player);
    }
}

#[cfg(windows)]
#[test]
#[ignore = "Uses the default audio output at low gain and the generated ZONE_AUDIO_FIXTURES files"]
fn output_tracks_the_device_clock_and_owns_only_one_stream() {
    use std::{sync::mpsc, thread, time::Duration};
    let dir = PathBuf::from(std::env::var_os("ZONE_AUDIO_FIXTURES").unwrap());
    let (events, rx) = mpsc::channel();
    let player = Player::new(move |event, state| {
        let _ = events.send((event, state.clone()));
    })
    .unwrap();
    let request = |key: &str, command| {
        let (tx, rx) = mpsc::channel();
        player
            .submit(key.into(), command, move |r| {
                let _ = tx.send(r);
            })
            .unwrap();
        rx.recv_timeout(Duration::from_secs(4)).unwrap()
    };
    let delay = |ms| thread::sleep(Duration::from_millis(ms));
    for name in [
        "sample.wav",
        "sample.flac",
        "alac.m4a",
        "sample.mp3",
        "sample.m4a",
        "sample.ogg",
        "sample.aac",
    ] {
        let send = |command| {
            request(name, command)
                .unwrap_or_else(|e| panic!("{name}: {e:?}"))
                .unwrap()
        };
        let init = send(Command::Load {
            track: Track {
                id: name.into(),
                path: dir.join(name),
            },
            volume: 0.02,
        });
        assert_eq!(init.position, 0.);
        assert!(!init.playing);
        let playing = send(Command::Play);
        assert!(playing.playing);
        assert!(player.spectrum(name).is_none());
        assert_eq!(send(Command::Analyze(true)).revision, playing.revision);
        delay(330);
        let signal = player.spectrum(name).unwrap();
        assert!(
            signal.rms[1] > 0. && signal.rms[2] > 0.,
            "{name} missing PCM"
        );
        let live = player.snapshot().unwrap();
        assert!((0.18..0.65).contains(&live.position), "{name} {:?}", live);
        assert!((live.position - signal.position).abs() < 0.12);
        assert_eq!(request("old", Command::Pause).unwrap_err(), Failure::Stale);
        assert_eq!(send(Command::Volume(0.)).revision, live.revision);
        delay(250);
        assert_eq!(player.spectrum(name).unwrap().rms, [0.; 3], "{name} mute");
        send(Command::Analyze(false));
        assert!(player.spectrum(name).is_none());
        let paused = send(Command::Pause);
        assert!(!paused.playing);
        assert!(paused.revision > live.revision);
        delay(50);
        assert_eq!(player.snapshot().unwrap().position, paused.position);
        assert_eq!(send(Command::Seek(11.125)).position, 11.125);
        send(Command::Volume(0.02));
        let resumed = send(Command::Play);
        assert!((resumed.position - 11.125).abs() <= 1. / 44100.);
        delay(100);
        assert!(player.snapshot().unwrap().position > 11.16);
        if name == "sample.wav" {
            send(Command::ResetDevice);
            delay(250);
            let after = player.snapshot().unwrap();
            assert!(
                after.playing && after.position > 11.25 && after.recoveries == 1,
                "{after:?}"
            );
            assert!(rx.try_iter().any(|(e, _)| e == Event::DeviceChanged));
        }
        let skipped = send(Command::Seek(0.62));
        assert!(skipped.playing && (skipped.position - 0.62).abs() < 0.001);
        delay(100);
        let state = player.snapshot().unwrap();
        eprintln!(
            "{name} WASAPI rate={} clock={:.3} mix={} underruns={} recoveries={}",
            state.rate, state.position, signal.rate, state.underruns, state.recoveries
        );
        assert!(state.position > 0.665 && state.position < 1.1);
        assert!(state.timing.writes > 0);
        assert!(state.timing.capacity_frames > 0);
        assert!(state.timing.minimum_padding_frames.is_some_and(|n| n > 0));
        assert!(state.timing.max_gap_us > 0 && state.timing.max_start_us > 0);
        eprintln!("device timings: {:?}", state.timing);
        assert_eq!(state.underruns, 0);
    }
    let key = "vbr";
    let vbr = |command| request(key, command).unwrap().unwrap();
    vbr(Command::Load {
        track: Track {
            id: key.into(),
            path: dir.join("variable.aac"),
        },
        volume: 0.02,
    });
    assert_eq!(vbr(Command::Seek(24.)).position, 24.);
    let playing = vbr(Command::Play);
    assert!(playing.playing && playing.position >= 24.);
    delay(180);
    let paused = vbr(Command::Pause);
    assert!(!paused.timing.scheduled);
    assert!(paused.position > 24. && paused.position < paused.duration);
    let resumed = vbr(Command::Play);
    assert!((resumed.position - paused.position).abs() < 1. / 44100.);
    loop {
        let (event, state) = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(!matches!(event, Event::Error(_)));
        if event == Event::Ended {
            assert_eq!(state.key, key);
            assert_eq!(state.position, state.duration);
            assert!((25.0..25.1).contains(&state.duration));
            assert_eq!(state.underruns, 0);
            break;
        }
    }
    let file = wave(1, 9000);
    let load = Command::Load {
        track: Track {
            id: "end".into(),
            path: file.0.clone(),
        },
        volume: 0.001,
    };
    request("end", load).unwrap();
    request("end", Command::Play).unwrap();
    loop {
        let (event, state) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(!matches!(event, Event::Error(_)));
        if event == Event::Ended {
            assert_eq!(state.id, "end");
            assert_eq!(state.position, 9000. / 44100.);
            assert!(!state.playing);
            break;
        }
    }
    assert!(request("end", Command::Play).unwrap().unwrap().playing);
    assert!(request("end", Command::Close).unwrap().is_none());
    assert!(player.snapshot().is_none());
    assert!(player.spectrum("end").is_none());

    // A stalled refill starts with positive padding. A counter sampled
    // exclusively before decoding used to miss the resulting starvation.
    let file = wave(2, 44100 * 2);
    request(
        "late",
        Command::Load {
            track: Track {
                id: "late".into(),
                path: file.0.clone(),
            },
            volume: 0.,
        },
    )
    .unwrap();
    request("late", Command::Play).unwrap();
    request("late", Command::DelayRefill).unwrap();
    let state = loop {
        let (event, state) = rx.recv_timeout(Duration::from_secs(3)).unwrap();
        if state.key != "late" {
            continue;
        }
        assert!(state.playing, "no delayed refill: {:?}", state.timing);
        if event == Event::Position && state.timing.late_fills > 0 {
            break state;
        }
    };
    assert_eq!(state.timing.late_fills, 1);
    assert_eq!(state.underruns, 1);
    assert_eq!(state.timing.minimum_padding_frames, Some(0));
    request("late", Command::Close).unwrap();
}
