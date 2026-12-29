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

type ReopenSource = Box<dyn Fn() -> Result<(std::path::PathBuf,std::fs::File)> + Send>;
pub struct Track {
    pub id: String,
    pub path: std::path::PathBuf,
    pub source: std::fs::File,
    reopen: Option<ReopenSource>,
}

impl std::fmt::Debug for Track {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {
        f.debug_struct("Track").field("id",&self.id).field("path",&self.path).finish_non_exhaustive()
    }
}

impl Track {
    /// The host authorizes this exact file handle before passing it in.
    pub fn from_file(id: String, path: std::path::PathBuf, source: std::fs::File) -> Self {
        Self { id, path, source, reopen: None }
    }

    /// Optional host-owned authorization for an already loaded logical track.
    /// The audio engine never reopens a pathname by itself.
    pub fn with_reopen(mut self,reopen:impl Fn()->Result<(std::path::PathBuf,std::fs::File)> + Send + 'static)->Self {
        self.reopen=Some(Box::new(reopen));self
    }

    #[cfg(test)]
    fn open(id: String, path: std::path::PathBuf) -> Result<Self> {
        let source = std::fs::File::open(&path).map_err(|_| Failure::Io)?;
        Ok(Self::from_file(id, path, source))
    }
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
