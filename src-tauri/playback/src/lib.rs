//! One stream, one device clock. This crate has no UI, application storage or IPC dependencies.
mod decode;
mod timing;
pub use timing::RenderTiming;
mod mp4edit;
pub mod session;
#[cfg(all(windows, feature = "transport"))]
pub mod transport;
pub use decode::Stream;

pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Io,
    Unsupported,
    Corrupt,
    Seek,
    Device,
    Invalid,
    Stale,
    Closed,
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Failure {}

#[cfg(test)]
mod tests;

#[cfg(windows)]
mod windows;

mod spectrum;
pub use spectrum::Spectrum;

#[cfg(windows)]
mod player;
#[cfg(windows)]
pub use player::Player;

#[derive(Debug, Clone)]
pub struct Track {
    pub id: String,
    pub path: std::path::PathBuf,
}

#[derive(Debug)]
pub enum Command {
    Load {
        track: Track,
        volume: f32,
    },
    Play,
    Pause,
    Seek(f64),
    Volume(f32),
    Analyze(bool),
    #[cfg(test)]
    ResetDevice,
    #[cfg(test)]
    DelayRefill,
    Close,
}

#[derive(Clone, Debug)]
pub struct Snapshot {
    pub key: String,
    pub id: String,
    /// Changes with transport discontinuities. A display or volume update
    /// must not invalidate an end/error already in flight for this timeline.
    pub revision: u64,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub volume: f32,
    pub rate: u32,
    pub underruns: u32,
    pub recoveries: u32,
    pub timing: RenderTiming,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// A new display window can be read on another thread. Coalescing is safe.
    Samples,
    Position,
    Ended,
    DeviceChanged,
    Error(Failure),
}
