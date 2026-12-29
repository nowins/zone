use crate::{
    spectrum::Monitor,
    timing::micros,
    windows::{Apartment, AudioTask, Output, Wake},
    Command, Event, Failure, ReopenSource, Result, Snapshot, Spectrum, Stream,
};
use std::{
    sync::{
        mpsc::{self, Receiver, SyncSender, TryRecvError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

type Reply = Box<dyn FnOnce(Result<Option<Snapshot>>) + Send>;
type Notify = Box<dyn Fn(Event, &Snapshot) + Send>;

#[cfg(not(test))]
const SOURCE_IDLE:Duration=Duration::from_secs(30);
#[cfg(test)]
const SOURCE_IDLE:Duration=Duration::from_millis(200);

struct Request {
    key: String,
    command: Command,
    reply: Reply,
}

struct Shared {
    status: Mutex<Option<Snapshot>>,
    monitor: Monitor,
    wake: Arc<Wake>,
}

/// Only the engine thread touches the decoder and endpoint. Hosts submit commands
/// in order, discard events from retired keys, and never block the audio thread.
pub struct Player {
    sender: Option<SyncSender<Request>>,
    shared: Arc<Shared>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Player {
    pub fn new(notify: impl Fn(Event, &Snapshot) + Send + 'static) -> Result<Self> {
        let shared = Arc::new(Shared {
            status: Mutex::new(None),
            monitor: Monitor::default(),
            wake: Arc::new(Wake::new()?),
        });
        let (sender, receiver) = mpsc::sync_channel(32);
        let state = shared.clone();
        let worker = thread::Builder::new()
            .name("zone playback".into())
            .spawn(move || {
                let Ok(apartment) = Apartment::new(state.wake.clone()) else {
                    return;
                };
                Engine {
                    shared: state,
                    notify: Box::new(notify),
                    session: None,
                    standby: None,
                }
                .run(receiver, apartment);
            })
            .map_err(|_| Failure::Device)?;
        Ok(Self {
            sender: Some(sender),
            shared,
            worker: Some(worker),
        })
    }

    pub fn submit(
        &self,
        key: String,
        command: Command,
        reply: impl FnOnce(Result<Option<Snapshot>>) + Send + 'static,
    ) -> Result<()> {
        self.sender
            .as_ref()
            .ok_or(Failure::Closed)?
            .try_send(Request {
                key,
                command,
                reply: Box::new(reply),
            })
            .map_err(|_| Failure::Closed)?;
        self.shared.wake.signal();
        Ok(())
    }

    pub fn snapshot(&self) -> Option<Snapshot> {
        self.shared.status.lock().ok()?.clone()
    }

    pub fn spectrum(&self, key: &str) -> Option<Spectrum> {
        self.shared.monitor.read(key)
    }

    /// Use for a display that consumes only the left and right spectra.
    /// Keep one layout for the subscription so smoothing stays continuous.
    pub fn stereo_spectrum(&self, key: &str) -> Option<Spectrum> {
        self.shared.monitor.read_stereo(key)
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.sender.take();
        self.shared.wake.signal();
        if let Some(thread) = self.worker.take() {
            if thread.thread().id() != thread::current().id() {
                let _ = thread.join();
            }
        }
    }
}

struct Engine {
    shared: Arc<Shared>,
    notify: Notify,
    session: Option<Session>,
    // Reuse a stopped, reset endpoint only during a same-rate handoff.
    standby: Option<(Instant, u32, Output)>,
}

struct Session {
    state: Snapshot,
    stream: Option<Stream>,
    reopen: Option<ReopenSource>,
    paused_at: Option<Instant>,
    output: Option<Output>,
    audio_task: Option<AudioTask>,
    buffer: Vec<[f32; 2]>,
    eof: bool,
    analyze: bool,
    progress: Instant,
    last_write: Instant,
    last_wait: Duration,
    last_recovery: Option<Instant>,
    #[cfg(test)]
    reset_device: bool,
    #[cfg(test)]
    delay_refill: bool,
}

impl Engine {
    fn run(mut self, receiver: Receiver<Request>, apartment: Apartment) {
        let mut device_failed = false;
        loop {
            let playing = self.session.as_ref().is_some_and(|s| s.state.playing);
            let deadline = self.standby.as_ref().map(|(until,_,_)|*until).into_iter()
                .chain(self.session.as_ref().and_then(|s|s.idle_deadline())).min();
            let request = if playing {
                match receiver.try_recv() {
                    Ok(value) => Some(value),
                    Err(TryRecvError::Empty) => None,
                    Err(TryRecvError::Disconnected) => break,
                }
            } else if let Some(until) = deadline {
                match receiver.recv_timeout(until.saturating_duration_since(Instant::now())) {
                    Ok(value) => Some(value),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        let now=Instant::now();
                        if self.standby.as_ref().is_some_and(|(until,_,_)|*until<=now){self.standby=None;}
                        if let Some(session)=self.session.as_mut(){session.release_idle(now);}
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            } else {
                match receiver.recv() {
                    Ok(value) => Some(value),
                    Err(_) => break,
                }
            };
            let changed = apartment.device_changed();
            if changed {
                self.standby = None;
            }
            let changed = changed && playing;
            let had_request = request.is_some();
            if let Some(req) = request {
                let result = self.execute(req.key, req.command);
                self.publish();
                (req.reply)(result.map(|_| self.session.as_ref().map(|s| s.state.clone())));
            }
            let Some(s) = self.session.as_mut().filter(|s| s.state.playing) else {
                device_failed = false;
                continue;
            };
            #[cfg(test)]
            let changed = changed || std::mem::take(&mut s.reset_device);
            let monitor = &self.shared.monitor;
            let needs_reopen = changed
                && s.last_recovery
                    .is_none_or(|at| at.elapsed() > Duration::from_millis(200));
            let position = s.state.position;
            let tick = if needs_reopen || device_failed {
                Err(Failure::Device)
            } else {
                s.pump(monitor)
            };
            device_failed = false;
            let event = match tick {
                Ok(false) => {
                    s.state.duration = s.state.position;
                    self.standby = s.standby();
                    s.stop(monitor);
                    Some(Event::Ended)
                }
                Ok(true) if s.progress.elapsed() >= Duration::from_millis(240) => {
                    s.progress = Instant::now();
                    Some(Event::Position)
                }
                Ok(true) => None,
                Err(Failure::Device) => match s.recover(monitor) {
                    Ok(()) => Some(Event::DeviceChanged),
                    Err(error) => {
                        s.stop(monitor);
                        Some(Event::Error(error))
                    }
                },
                Err(error) => {
                    s.stop(monitor);
                    Some(Event::Error(error))
                }
            };
            if let Ok(mut shared) = self.shared.status.lock() {
                if let Some(state) = shared.as_mut() {
                    state.position = s.state.position;
                    state.duration = s.state.duration;
                    state.playing = s.state.playing;
                    state.underruns = s.state.underruns;
                    state.recoveries = s.state.recoveries;
                    state.timing = s.state.timing;
                }
            }
            if s.analyze && s.state.playing && s.state.position > position {
                (self.notify)(Event::Samples, &s.state);
            }
            if let Some(event) = event {
                (self.notify)(event, &s.state);
            }
            s.last_wait = Duration::ZERO;
            if had_request {
                continue;
            }
            if let Some(output) = s.output.as_ref() {
                let before = Instant::now();
                device_failed = self.shared.wake.wait(output).is_err();
                s.last_wait = before.elapsed();
            }
        }
        self.session = None;
        self.standby = None;
    }

    fn publish(&self) {
        if let Ok(mut latest) = self.shared.status.lock() {
            *latest = self.session.as_ref().map(|s| s.state.clone());
        }
    }

    fn execute(&mut self, key: String, command: Command) -> Result<()> {
        let monitor = &self.shared.monitor;
        if let Command::Load { track, volume } = command {
            if key.is_empty() || !(0.0..=1.0).contains(&volume) {
                return Err(Failure::Invalid);
            }
            if let Some(session) = &mut self.session {
                if session.output.is_some() {
                    self.standby = session.standby();
                }
            }
            self.session = None;
            monitor.clear();
            let stream = Stream::open_file(track.source, &track.path)?;
            let state = Snapshot {
                key,
                id: track.id,
                revision: 0,
                playing: false,
                position: 0.0,
                duration: stream.duration().ok_or(Failure::Unsupported)?,
                volume,
                rate: stream.rate(),
                underruns: 0,
                recoveries: 0,
                timing: Default::default(),
            };
            self.session = Some(Session {
                state,
                stream:Some(stream),
                reopen:track.reopen,
                paused_at:Some(Instant::now()),
                output: None,
                audio_task: None,
                buffer: vec![],
                eof: false,
                analyze: false,
                progress: Instant::now(),
                last_write: Instant::now(),
                last_wait: Duration::ZERO,
                last_recovery: None,
                #[cfg(test)]
                reset_device: false,
                #[cfg(test)]
                delay_refill: false,
            });
            return Ok(());
        }
        let s = self
            .session
            .as_mut()
            .filter(|s| s.state.key == key)
            .ok_or(Failure::Stale)?;
        if let Some(output) = &s.output {
            if let Ok(pending) = output.pending() {
                s.clock(pending);
            }
        }
        match command {
            Command::Load { .. } => unreachable!(),
            Command::Play if !s.state.playing => {
                s.ensure_stream()?;
                if s.state.position >= s.state.duration {
                    s.state.position = 0.0;
                }
                let standby = self.standby.take().and_then(|(until, rate, output)| {
                    (Instant::now() < until && rate == s.state.rate).then_some(output)
                });
                s.start(monitor, standby)?;
            }
            Command::Play => {}
            Command::Pause => s.stop(monitor),
            Command::Seek(value) => {
                if !value.is_finite() {
                    return Err(Failure::Invalid);
                }
                let resume = s.state.playing;
                let output = s.reset_output();
                s.stop(monitor);
                if let Some(stream)=s.stream.as_mut(){s.state.duration=stream.seek_limit(value,s.state.duration);}
                s.state.position = value.clamp(0., s.state.duration);
                if resume && s.state.position >= s.state.duration {
                    s.state.revision += 1;
                    (self.notify)(Event::Ended, &s.state);
                    return Ok(());
                }
                if resume {
                    s.start(monitor, output)?;
                }
            }
            Command::Volume(value) => {
                if !(0.0..=1.0).contains(&value) {
                    return Err(Failure::Invalid);
                }
                s.state.volume = value;
                return Ok(());
            }
            Command::Analyze(enabled) => {
                if s.analyze != enabled {
                    s.analyze = enabled;
                    s.sync_monitor(monitor);
                }
                return Ok(());
            }
            #[cfg(test)]
            Command::ResetDevice => s.reset_device = true,
            #[cfg(test)]
            Command::DelayRefill => s.delay_refill = true,
            Command::Close => {
                if s.output.is_some() {
                    self.standby = s.standby();
                }
                self.session = None;
                monitor.clear();
                return Ok(());
            }
        }
        s.state.revision += 1;
        Ok(())
    }
}

impl Session {
    fn idle_deadline(&self)->Option<Instant>{
        if self.stream.is_some() && self.reopen.is_some() && !self.state.playing {self.paused_at.map(|at|at+SOURCE_IDLE)}else{None}
    }
    fn release_idle(&mut self,now:Instant){
        if self.idle_deadline().is_some_and(|at|at<=now){self.stream=None;}
    }
    fn ensure_stream(&mut self)->Result<()>{
        if self.stream.is_none(){
            let (path,file)=self.reopen.as_ref().ok_or(Failure::Closed)?()?;
            let stream=Stream::open_file(file,&path)?;
            self.state.duration=stream.duration().ok_or(Failure::Unsupported)?;
            self.state.rate=stream.rate();
            self.state.position=self.state.position.clamp(0.,self.state.duration);
            self.stream=Some(stream);
        }
        Ok(())
    }
    fn sync_monitor(&self, monitor: &Monitor) {
        if let Some(out) = self.output.as_ref().filter(|_| self.analyze) {
            monitor.start(
                &self.state.key,
                self.state.rate,
                out.mix_rate(),
                out.capacity(),
            );
        } else {
            monitor.clear();
        }
    }

    fn stop(&mut self, monitor: &Monitor) {
        self.output = None;
        self.audio_task = None;
        self.state.timing.scheduled = false;
        self.state.playing = false;
        self.paused_at.get_or_insert_with(Instant::now);
        monitor.clear();
    }

    fn reset_output(&mut self) -> Option<Output> {
        self.output.take().filter(|o| o.reset().is_ok())
    }

    fn standby(&mut self) -> Option<(Instant, u32, Output)> {
        self.reset_output().map(|o| {
            (
                Instant::now() + Duration::from_millis(250),
                self.state.rate,
                o,
            )
        })
    }

    fn start(&mut self, monitor: &Monitor, reuse: Option<Output>) -> Result<()> {
        let at = Instant::now();
        let result = self.open(monitor, reuse);
        self.state.timing.max_start_us = self.state.timing.max_start_us.max(micros(at.elapsed()));
        result
    }

    fn open(&mut self, monitor: &Monitor, reuse: Option<Output>) -> Result<()> {
        let position = self.state.position;
        if let Some(output) = reuse {
            match self.prime(monitor, output) {
                Err(Failure::Device) => self.state.position = position,
                other => return other,
            }
        }
        self.prime(monitor, Output::new(self.state.rate)?)
    }

    fn prime(&mut self, monitor: &Monitor, output: Output) -> Result<()> {
        self.stream.as_mut().ok_or(Failure::Closed)?.seek(self.state.position)?;
        self.eof = false;
        self.buffer.resize(output.capacity(), [0.; 2]);
        self.state.timing.capacity_frames = output.capacity() as u32;
        self.output = Some(output);
        self.sync_monitor(monitor);
        let result = self.pump(monitor).and_then(|has_samples| {
            if !has_samples {
                return Err(Failure::Seek);
            }
            self.audio_task = AudioTask::register();
            self.state.timing.scheduled = self.audio_task.is_some();
            self.output.as_ref().ok_or(Failure::Device)?.start()
        });
        if let Err(error) = result {
            self.stop(monitor);
            return Err(error);
        }
        self.state.playing = true;
        self.paused_at=None;
        self.progress = Instant::now();
        self.last_write = self.progress;
        self.last_wait = Duration::ZERO;
        Ok(())
    }

    fn recover(&mut self, monitor: &Monitor) -> Result<()> {
        if self
            .last_recovery
            .is_some_and(|at| at.elapsed() < Duration::from_millis(200))
        {
            return Err(Failure::Device);
        }
        self.last_recovery = Some(Instant::now());
        self.stop(monitor);
        self.start(monitor, None)?;
        self.state.recoveries += 1;
        Ok(())
    }

    fn clock(&mut self, pending: usize) {
        let Some(stream)=self.stream.as_ref()else{return;};
        let played = stream.position().saturating_sub(pending as u64);
        self.state.position = played as f64 / self.state.rate as f64;
        self.state.duration = self.state.duration.max(self.state.position);
    }

    fn pump(&mut self, monitor: &Monitor) -> Result<bool> {
        let at = Instant::now();
        let pending = self.output.as_ref().ok_or(Failure::Device)?.pending()?;
        self.clock(pending);
        let output = self.output.as_ref().ok_or(Failure::Device)?;
        let need = output
            .capacity()
            .checked_sub(pending)
            .ok_or(Failure::Device)?;
        if self.eof {
            if self.analyze {
                monitor.push(&[], pending, self.state.position);
            }
            return Ok(pending > 0);
        }
        if need == 0 {
            return Ok(true);
        }
        let stream=self.stream.as_mut().ok_or(Failure::Closed)?;
        let count = stream.read(&mut self.buffer[..need])?;
        self.state.duration = stream.duration().unwrap_or(self.state.duration);
        self.eof = count < need;
        if count == 0 {
            return Ok(pending > 0);
        }
        let frames = &mut self.buffer[..count];
        if self.state.volume != 1.0 {
            for frame in &mut *frames {
                frame[0] *= self.state.volume;
                frame[1] *= self.state.volume;
            }
        }
        #[cfg(test)]
        if pending > 0 && std::mem::take(&mut self.delay_refill) {
            let capacity = output.capacity() as f64 / self.state.rate as f64;
            thread::sleep(Duration::from_secs_f64(capacity + 0.05));
        }
        // The endpoint can drain during I/O or a deschedule. Re-sample before
        // submitting if a refill consumed a significant part of the budget.
        let before_write = if pending > 0
            && at.elapsed().as_secs_f64() * self.state.rate as f64 >= pending as f64 * 0.5
        {
            output.pending()?
        } else {
            pending
        };
        if before_write == 0 && self.state.playing {
            self.state.underruns += 1;
            self.state.timing.late_fills += u32::from(pending > 0);
        }
        output.write(frames)?;
        if before_write != pending {
            let submitted = stream.position().saturating_sub(count as u64);
            self.state.position =
                submitted.saturating_sub(before_write as u64) as f64 / self.state.rate as f64;
        }
        let stats = &mut self.state.timing;
        stats.max_packet_us = stream.max_packet_us;
        stats.max_decode_us = stream.max_decode_us;
        if self.state.playing {
            stats.refill(
                before_write as u32,
                at.duration_since(self.last_write),
                self.last_wait,
                at.elapsed(),
            );
        }
        self.last_write = at;
        if self.analyze {
            monitor.push(frames, before_write, self.state.position);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod idle_source_tests {
    use super::*;
    use std::{fs,os::windows::fs::OpenOptionsExt,path::{Path,PathBuf},sync::atomic::{AtomicBool,Ordering}};

    fn checked(path:&Path)->std::fs::File {
        fs::OpenOptions::new().read(true).share_mode(0x1|0x4).open(path).unwrap()
    }

    #[test]
    fn paused_source_releases_only_decoder_and_reopens_current_authorized_id() {
        let base=std::env::temp_dir().join(format!("zone-idle-source-{}-{:?}.wav",std::process::id(),thread::current().id()));
        let moved=base.with_extension("moved.wav");
        struct Cleanup(PathBuf,PathBuf);impl Drop for Cleanup{fn drop(&mut self){let _=fs::remove_file(&self.0);let _=fs::remove_file(&self.1);}}
        let _cleanup=Cleanup(base.clone(),moved.clone());
        let frames=48000u32;let mut bytes=b"RIFF".to_vec();bytes.extend((36+frames*2).to_le_bytes());
        bytes.extend(b"WAVEfmt ");bytes.extend(16u32.to_le_bytes());bytes.extend(1u16.to_le_bytes());bytes.extend(1u16.to_le_bytes());bytes.extend(8000u32.to_le_bytes());bytes.extend(16000u32.to_le_bytes());bytes.extend(2u16.to_le_bytes());bytes.extend(16u16.to_le_bytes());bytes.extend(b"data");bytes.extend((frames*2).to_le_bytes());
        for i in 0..frames{bytes.extend((i.wrapping_mul(9) as i16).to_le_bytes());}
        fs::write(&base,&bytes).unwrap();
        let legacy=fs::File::open(&base).unwrap();assert!(fs::OpenOptions::new().write(true).open(&base).is_ok());drop(legacy);
        let current=Arc::new(Mutex::new(base.clone()));let authorized=Arc::new(AtomicBool::new(true));
        let source=current.clone();let enabled=authorized.clone();
        let track=crate::Track::from_file("stable-id".into(),base.clone(),checked(&base)).with_reopen(move||{
            if !enabled.load(Ordering::Acquire){return Err(Failure::Stale);}
            let path=source.lock().unwrap().clone();let file=checked(&path);Ok((path,file))
        });
        let shared=Arc::new(Shared{status:Mutex::new(None),monitor:Monitor::default(),wake:Arc::new(Wake::new().unwrap())});
        let mut engine=Engine{shared,notify:Box::new(|_,_|{}),session:None,standby:None};
        engine.execute("key".into(),Command::Load{track,volume:0.5}).unwrap();
        engine.execute("key".into(),Command::Seek(3.0)).unwrap();
        let session=engine.session.as_mut().unwrap();
        assert!(fs::OpenOptions::new().write(true).open(&base).is_err());
        let deadline=session.idle_deadline().unwrap();session.release_idle(deadline-Duration::from_millis(1));assert!(session.stream.is_some());
        let position=session.state.position;let key=session.state.key.clone();
        session.release_idle(deadline);assert!(session.stream.is_none());
        assert!(fs::OpenOptions::new().write(true).open(&base).is_ok());
        assert_eq!(session.state.position,position);assert_eq!(session.state.key,key);assert_eq!(session.state.id,"stable-id");assert!(!session.state.playing);
        fs::rename(&base,&moved).unwrap();fs::write(&base,b"different invalid source").unwrap();*current.lock().unwrap()=moved.clone();
        session.ensure_stream().unwrap();assert_eq!(session.state.position,position);assert_eq!(session.state.key,key);
        let stream=session.stream.as_mut().unwrap();stream.seek(position).unwrap();let mut pcm=[[0f32;2];1];assert_eq!(stream.read(&mut pcm).unwrap(),1);
        let expected=(24000u32.wrapping_mul(9) as i16) as f32/32768.0;assert_eq!(pcm[0],[expected,expected]);
        session.release_idle(deadline);authorized.store(false,Ordering::Release);
        assert_eq!(engine.execute("key".into(),Command::Play).unwrap_err(),Failure::Stale);
        let session=engine.session.as_ref().unwrap();assert!(!session.state.playing);assert_eq!(session.state.position,position);assert_eq!(session.state.id,"stable-id");
        assert!(fs::OpenOptions::new().write(true).open(&moved).is_ok());
    }
}
