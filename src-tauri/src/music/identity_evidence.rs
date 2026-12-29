//! Narrow encoded-audio evidence from verified Symphonia subsets. A match is evidence about the
//! observed encoding only, not track identity, source authorization or playback
//! validity. Caller must use an authorized, stable file snapshot/open handle.
//! It deliberately never performs a path-based lookup or writes the database.

use std::{fs::File, io::{ErrorKind, Read, Seek, SeekFrom}};
use sha2::{Digest, Sha256};
use symphonia::core::{
  codecs::{self, CodecParameters, CodecType},
  errors::Error as SymError, formats::FormatOptions,
  io::MediaSourceStream, meta::MetadataOptions, probe::Hint,
};

/// Do not persist this as a final format until the supported containers and
/// canonical representation are independently reviewed and versioned.
pub(crate) const ALGORITHM: &str = "zone-audio-packet-evidence-experimental-v1/symphonia-0.5.5";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ObservationError { Unreadable, NoRevision, Changed, Cancelled }
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Unconfirmed {
  UnsupportedContainer, UnsupportedCodec, AmbiguousTrack, UncertainTimeline,
  IncompleteContainer, IncompleteStream, InvalidStream,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct EncodedStreamEvidence {
  pub(crate) digest: [u8; 32],
  pub(crate) context: [u8; 32],
  pub(crate) packets: u64,
  pub(crate) encoded_bytes: u64,
  pub(crate) frames: u64,
}
#[derive(Debug)]
pub(crate) struct AudioEvidence {
  pub(crate) whole_file: [u8; 32],
  pub(crate) file_bytes: u64,
  pub(crate) revision: [u8; 16],
  pub(crate) stream: Result<EncodedStreamEvidence, Unconfirmed>,
}

// Rehash before and after the demux pass on the same opened file. This is a
// deliberately conservative experiment: two complete encoded-file reads plus
// demux, only for a small set of selected files. It catches ordinary changes,
// including metadata-spoofed writes that persist; it does NOT prove against an
// actor changing then restoring bytes during both passes. In the real caller
// use an immutable snapshot or platform read handle that excludes writers.
pub(crate) fn inspect_audio_evidence(
  file: File,
  extension: &str,
  cancelled: &dyn Fn() -> bool,
) -> Result<AudioEvidence, ObservationError> {
  inspect_with_hook(file, extension, cancelled, || {})
}

fn inspect_with_hook(
  mut file: File,
  extension: &str,
  cancelled: &dyn Fn() -> bool,
  after_raw_read: impl FnOnce(),
) -> Result<AudioEvidence, ObservationError> {
  let metadata = file.metadata().map_err(|_| ObservationError::Unreadable)?;
  if !metadata.is_file() { return Err(ObservationError::Unreadable); }
  let file_bytes = metadata.len();
  let revision = crate::file_version::file_version(&file).ok_or(ObservationError::NoRevision)?;
  let mut guard = file.try_clone().map_err(|_| ObservationError::Unreadable)?;
  let whole = raw_digest(&mut file, file_bytes, cancelled)?;
  after_raw_read();
  if crate::file_version::file_version(&guard) != Some(revision) { return Err(ObservationError::Changed); }
  let extension = extension.to_ascii_lowercase();
  let envelope = check_envelope(&mut file, file_bytes, &extension, cancelled);
  let stream = match envelope {
    Ok(()) => {
      file.seek(SeekFrom::Start(0)).map_err(|_| ObservationError::Unreadable)?;
      demux(file, &extension, cancelled)
    }
    Err(reason) => Err(reason),
  };
  if cancelled() { return Err(ObservationError::Cancelled); }
  if crate::file_version::file_version(&guard) != Some(revision) { return Err(ObservationError::Changed); }
  // `try_clone` can share an underlying cursor; demux is gone before re-seek.
  let after = raw_digest(&mut guard, file_bytes, cancelled)?;
  if whole != after || crate::file_version::file_version(&guard) != Some(revision) {
    return Err(ObservationError::Changed);
  }
  Ok(AudioEvidence { whole_file: whole, file_bytes, revision, stream })
}

fn raw_digest(file: &mut File, expected: u64, cancelled: &dyn Fn() -> bool) -> Result<[u8; 32], ObservationError> {
  file.seek(SeekFrom::Start(0)).map_err(|_| ObservationError::Unreadable)?;
  let mut hash = Sha256::new();
  let mut read = 0u64;
  let mut buf = [0u8; 64 * 1024];
  loop {
    if cancelled() { return Err(ObservationError::Cancelled); }
    let n = file.read(&mut buf).map_err(|_| ObservationError::Unreadable)?;
    if n == 0 { break; }
    read = read.checked_add(n as u64).ok_or(ObservationError::Changed)?;
    if read > expected { return Err(ObservationError::Changed); }
    hash.update(&buf[..n]);
  }
  if read != expected { return Err(ObservationError::Changed); }
  Ok(hash.finalize().into())
}

fn check_envelope(file: &mut File, len: u64, extension: &str, cancelled: &dyn Fn() -> bool) -> Result<(), Unconfirmed> {
  file.seek(SeekFrom::Start(0)).map_err(|_| Unconfirmed::IncompleteContainer)?;
  match extension {
    "wav" => {
      let mut header = [0u8; 12];
      file.read_exact(&mut header).map_err(|_| Unconfirmed::IncompleteContainer)?;
      if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" { return Err(Unconfirmed::UnsupportedContainer); }
      let end = u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap())) + 8;
      // Strict simple RIFF subset only, not RF64, malformed chunk headers,
      // unbounded/trailing containers, or optimistic resynchronization.
      if end != len { return Err(Unconfirmed::IncompleteContainer); }
      let mut position = 12u64;
      let mut fmt = false;
      let mut data = false;
      while position < end {
        if cancelled() { return Err(Unconfirmed::IncompleteContainer); }
        let mut chunk = [0u8; 8];
        file.read_exact(&mut chunk).map_err(|_| Unconfirmed::IncompleteContainer)?;
        let size = u64::from(u32::from_le_bytes(chunk[4..].try_into().unwrap()));
        position = position.checked_add(8 + size + size % 2).ok_or(Unconfirmed::IncompleteContainer)?;
        if position > end { return Err(Unconfirmed::IncompleteContainer); }
        if &chunk[..4] == b"fmt " {
          if fmt || data { return Err(Unconfirmed::UnsupportedContainer); }
          fmt = true;
        }
        if &chunk[..4] == b"data" {
          if data || !fmt || size == 0 { return Err(Unconfirmed::UnsupportedContainer); }
          data = true;
        }
        file.seek(SeekFrom::Start(position)).map_err(|_| Unconfirmed::IncompleteContainer)?;
      }
      if !fmt || !data || position != end { return Err(Unconfirmed::IncompleteContainer); }
      Ok(())
    }
    "flac" => {
      let mut magic = [0u8; 4];
      file.read_exact(&mut magic).map_err(|_| Unconfirmed::IncompleteContainer)?;
      if &magic != b"fLaC" { return Err(Unconfirmed::UnsupportedContainer); }
      Ok(())
    }
    "mp3" => Ok(()), // demuxer + timeline gate below
    _ => Err(Unconfirmed::UnsupportedContainer),
  }
}

fn codec_allowed(extension: &str, codec: CodecType) -> bool {
  use codecs::*;
  match extension {
    "wav" => matches!(codec,CODEC_TYPE_PCM_S16LE|CODEC_TYPE_PCM_S24LE|CODEC_TYPE_PCM_S32LE|CODEC_TYPE_PCM_U8|CODEC_TYPE_PCM_F32LE|CODEC_TYPE_PCM_F64LE),
    "flac" => codec == CODEC_TYPE_FLAC,
    "mp3" => codec == CODEC_TYPE_MP3,
    _ => false,
  }
}

fn add_u64(hash: &mut Sha256, n: u64) { hash.update(n.to_le_bytes()); }
fn add_optional(hash: &mut Sha256, n: Option<u64>) {
  hash.update([u8::from(n.is_some())]);
  if let Some(n) = n { add_u64(hash,n); }
}
fn add_bytes(hash: &mut Sha256, bytes: &[u8]) { add_u64(hash, bytes.len() as u64); hash.update(bytes); }
fn add_codec(hash: &mut Sha256, params: &CodecParameters) -> Result<(), Unconfirmed> {
  add_bytes(hash, params.codec.to_string().as_bytes());
  let sample_rate = params.sample_rate.filter(|n| *n > 0).ok_or(Unconfirmed::UncertainTimeline)?;
  add_u64(hash, sample_rate as u64);
  let channels = params.channels.filter(|n| n.count() > 0).ok_or(Unconfirmed::UnsupportedCodec)?;
  add_u64(hash, u64::from(channels.bits()));
  let timebase = params.time_base.ok_or(Unconfirmed::UncertainTimeline)?;
  add_u64(hash,u64::from(timebase.numer)); add_u64(hash,u64::from(timebase.denom));
  add_optional(hash,params.n_frames);
  add_u64(hash,params.start_ts);
  add_optional(hash,params.bits_per_sample.map(u64::from));
  add_optional(hash,params.bits_per_coded_sample.map(u64::from));
  add_optional(hash,params.delay.map(u64::from));
  add_optional(hash,params.padding.map(u64::from));
  add_optional(hash,params.frames_per_block);
  if let Some(extra) = params.extra_data.as_deref() { hash.update([1]); add_bytes(hash,extra); } else { hash.update([0]); }
  Ok(())
}

fn demux(file: File, extension: &str, cancelled: &dyn Fn() -> bool) -> Result<EncodedStreamEvidence, Unconfirmed> {
  let mut hint = Hint::new(); hint.with_extension(extension);
  let mut format = symphonia::default::get_probe().format(
    &hint, MediaSourceStream::new(Box::new(file), Default::default()),
    &FormatOptions { enable_gapless: true, ..Default::default() }, &MetadataOptions::default(),
  ).map_err(|_| Unconfirmed::InvalidStream)?.format;
  let [track] = format.tracks() else { return Err(Unconfirmed::AmbiguousTrack); };
  let id = track.id;
  let params = track.codec_params.clone();
  if !codec_allowed(extension,params.codec) { return Err(Unconfirmed::UnsupportedCodec); }
  let expected = params.n_frames.filter(|n| *n > 0).ok_or(Unconfirmed::UncertainTimeline)?;
  // MP3 n_frames is also populated by a bitrate estimate. The exposed gapless
  // fields are required for this conservative first subset; no guessed length.
  if extension == "mp3" && (params.delay.is_none() || params.padding.is_none()) {
    return Err(Unconfirmed::UncertainTimeline);
  }
  let mut hash = Sha256::new(); add_bytes(&mut hash,ALGORITHM.as_bytes());
  add_codec(&mut hash,&params)?;
  let context = hash.clone().finalize().into();
  let mut packets = 0u64; let mut encoded_bytes = 0u64; let mut frames = 0u64;
  let mut next_ts = params.start_ts;
  loop {
    if cancelled() { return Err(Unconfirmed::IncompleteStream); }
    let packet = match format.next_packet() {
      Ok(packet) => packet,
      Err(SymError::IoError(error)) if error.kind() == ErrorKind::UnexpectedEof => break,
      Err(_) => return Err(Unconfirmed::InvalidStream),
    };
    if packet.track_id() != id || packet.buf().is_empty() { return Err(Unconfirmed::AmbiguousTrack); }
    if packet.ts() != next_ts { return Err(Unconfirmed::UncertainTimeline); }
    next_ts = next_ts.checked_add(packet.dur()).ok_or(Unconfirmed::UncertainTimeline)?;
    frames = frames.checked_add(packet.dur()).ok_or(Unconfirmed::UncertainTimeline)?;
    packets = packets.checked_add(1).ok_or(Unconfirmed::UncertainTimeline)?;
    encoded_bytes = encoded_bytes.checked_add(packet.buf().len() as u64).ok_or(Unconfirmed::UncertainTimeline)?;
    hash.update([1]); add_u64(&mut hash,packet.ts()); add_u64(&mut hash,packet.dur());
    add_u64(&mut hash,u64::from(packet.trim_start())); add_u64(&mut hash,u64::from(packet.trim_end()));
    add_bytes(&mut hash,packet.buf());
  }
  if packets == 0 || frames != expected { return Err(Unconfirmed::IncompleteStream); }
  hash.update([0]); add_u64(&mut hash,packets); add_u64(&mut hash,frames);
  Ok(EncodedStreamEvidence { digest: hash.finalize().into(), context, packets, encoded_bytes, frames })
}
