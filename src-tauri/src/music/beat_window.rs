//! Bounded native decoding for the visualizer. Audio playback's Range protocol
//! stays independent; only a registered music track may be analyzed.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;
#[cfg(test)]
use crate::file_version::file_version;
use symphonia::core::{audio::SampleBuffer, codecs::DecoderOptions, errors::Error,
  formats::FormatOptions, io::MediaSourceStream, meta::MetadataOptions, probe::Hint};
use tauri::State;
use super::{MusicState, open_music_db};

static GENERATION: AtomicU64 = AtomicU64::new(0);
static DECODE_LOCK: Mutex<()> = Mutex::new(());
const SECONDS: usize = 30;
const MAX_RATE: u32 = 22050;

#[tauri::command]
pub(crate) fn music_cancel_beat_window() { GENERATION.fetch_add(1, Ordering::SeqCst); }

#[tauri::command]
pub(crate) async fn music_decode_beat_window(
  state: State<'_, MusicState>, track_id: String, known_version: Option<[u8; 16]>,
) -> Result<tauri::ipc::Response, String> {
  let state = state.inner().clone();
  let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
  tauri::async_runtime::spawn_blocking(move || {
    let _lock = DECODE_LOCK.lock().map_err(|_| "音频分析暂不可用".to_string())?;
    let cancelled = || GENERATION.load(Ordering::SeqCst) != generation;
    if cancelled() { return Err("音频分析已取消".to_string()); }
    let connection = open_music_db(&state)?;
    let source=super::media_source::open_registered_source(&connection,&track_id,&cancelled)?;
    let mut version=[0u8;16];
    for (i,byte) in version.iter_mut().enumerate() {
      *byte=u8::from_str_radix(&source.raw_digest[i*2..i*2+2],16).map_err(|_|"Invalid source digest")?;
    }
    let file=source.file.try_clone().map_err(|e|e.to_string())?;
    let result=decode_window_from_file(file,&source.path.to_string_lossy(),Some(version),known_version,&cancelled)?;
    if !source.still_current(&connection){return Err("Music source changed during analysis".into());}
    Ok(tauri::ipc::Response::new(result))
  }).await.map_err(|_| "音频分析异常终止".to_string())?
}

#[cfg(test)]
fn decode_window(path: &str, known_version: Option<[u8; 16]>, cancelled: impl Fn() -> bool) -> Result<Vec<u8>, String> {
  let file=std::fs::File::open(path).map_err(|e|e.to_string())?;
  let version=file_version(&file);
  decode_window_from_file(file,path,version,known_version,&cancelled)
}

fn decode_window_from_file(file:std::fs::File,path:&str,version:Option<[u8;16]>,known_version:Option<[u8;16]>,cancelled:&dyn Fn()->bool)->Result<Vec<u8>,String>{
  if cancelled() { return Err("音频分析已取消".into()); }
  // Version 2: format, sample rate (zero on hit), opaque source revision.
  // No PCM is reused when a reliable file revision is unavailable.
  let mut bytes = Vec::with_capacity(24);
  bytes.extend(2u32.to_le_bytes());
  bytes.extend(0u32.to_le_bytes());
  bytes.extend(version.unwrap_or_default());
  if version.is_some() && version == known_version { return Ok(bytes); }
  let mut hint = Hint::new();
  if let Some(extension) = std::path::Path::new(path).extension().and_then(|value| value.to_str()) {
    hint.with_extension(extension);
  }
  let probed = symphonia::default::get_probe().format(&hint,
    MediaSourceStream::new(Box::new(file), Default::default()),
    &FormatOptions::default(), &MetadataOptions::default(),
  ).map_err(|_| "音频格式暂不支持节拍分析".to_string())?;
  let mut format = probed.format;
  let track = format.default_track().ok_or("没有可分析的音轨")?;
  let id = track.id;
  let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())
    .map_err(|_| "音频解码器不可用".to_string())?;
  let mut rate = 0u32;
  let mut phase = 0u32;
  let mut samples = Vec::<f32>::new();
  let started = Instant::now();
  loop {
    if cancelled() { return Err("音频分析已取消".into()); }
    if started.elapsed().as_secs() >= 8 { return Err("音频分析超时".into()); }
    let packet = match format.next_packet() {
      Ok(value) => value,
      Err(Error::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
      Err(_) => return Err("音频数据无法分析".into()),
    };
    if packet.track_id() != id { continue; }
    let decoded = match decoder.decode(&packet) {
      Ok(value) => value,
      Err(Error::DecodeError(_)) => continue,
      Err(_) => return Err("音频数据无法解码".into()),
    };
    let spec = *decoded.spec();
    if spec.rate == 0 || spec.rate > 384000 { return Err("音频采样率不支持分析".into()); }
    let output_rate = spec.rate.min(MAX_RATE);
    if rate != 0 && rate != output_rate { return Err("音频采样率发生变化".into()); }
    rate = output_rate;
    let channels = spec.channels.count();
    if channels == 0 || channels > 32 { return Err("音频声道数不支持分析".into()); }
    let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
    buffer.copy_interleaved_ref(decoded);
    for frame in buffer.samples().chunks_exact(channels) {
      phase += rate;
      if phase < spec.rate { continue; }
      phase -= spec.rate;
      let sample = frame.iter().copied().sum::<f32>() / channels as f32;
      samples.push(if sample.is_finite() { sample } else { 0.0 });
      if samples.len() >= rate as usize * SECONDS { break; }
    }
    if samples.len() >= rate as usize * SECONDS { break; }
  }
  if samples.len() < rate as usize || rate == 0 { return Err("音频片段过短，使用实时分析".into()); }
  bytes[4..8].copy_from_slice(&rate.to_le_bytes());
  bytes.reserve_exact(samples.len() * 4);
  for sample in samples { bytes.extend(sample.to_le_bytes()); }
  Ok(bytes)
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  #[ignore = "Requires generated audio fixtures in ZONE_AUDIO_FIXTURES"]
  fn supported_audio_format_windows() {
    let dir = std::path::PathBuf::from(std::env::var("ZONE_AUDIO_FIXTURES").expect("fixture directory"));
    for name in ["sample.mp3", "sample.flac", "sample.m4a", "sample.aac", "sample.wav", "sample.ogg", "alac.m4a"] {
      let bytes = decode_window(dir.join(name).to_str().unwrap(), None, || false)
        .unwrap_or_else(|error| panic!("{name}: {error}"));
      assert!(bytes.len() <= 24 + MAX_RATE as usize * SECONDS * 4);
      assert!(bytes[24..].chunks_exact(4).any(|sample| f32::from_le_bytes(sample.try_into().unwrap()).abs() > 0.01), "{name} decoded silence");
      eprintln!("{name}: {} bytes", bytes.len());
    }
  }
  #[test]
  fn wav_window_is_bounded_and_cancellable() {
    let dir = crate::podcast::test_support::test_directory("beat-window");
    let path = dir.join("sample.wav");
    let rate = 44100u32;
    let length = rate * 32 * 2;
    let mut bytes = Vec::new();
    bytes.extend(b"RIFF"); bytes.extend((36 + length).to_le_bytes()); bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes()); bytes.extend(1u16.to_le_bytes()); bytes.extend(1u16.to_le_bytes());
    bytes.extend(rate.to_le_bytes()); bytes.extend((rate * 2).to_le_bytes());
    bytes.extend(2u16.to_le_bytes()); bytes.extend(16u16.to_le_bytes()); bytes.extend(b"data");
    bytes.extend(length.to_le_bytes()); bytes.resize(44 + length as usize, 0);
    std::fs::write(&path, bytes).unwrap();
    let result = decode_window(path.to_str().unwrap(), None, || false).unwrap();
    assert_eq!(u32::from_le_bytes(result[4..8].try_into().unwrap()), MAX_RATE);
    assert_eq!(result.len(), 24 + MAX_RATE as usize * SECONDS * 4);
    let start = Instant::now();
    let version = Some(result[8..24].try_into().unwrap());
    let cached = decode_window(path.to_str().unwrap(), version, || false).unwrap();
    eprintln!("repeat decode: {} bytes, {:?}", cached.len(), start.elapsed());
    assert_eq!(cached.len(), 24);
    assert_eq!(&cached[8..], &result[8..24]);
    assert!(decode_window(path.to_str().unwrap(), version, || true).unwrap_err().contains("取消"));

    let modified = path.metadata().unwrap().modified().unwrap();
    let mut replacement = std::fs::read(&path).unwrap();
    replacement[46..48].copy_from_slice(&32000i16.to_le_bytes());
    let other = dir.join("replacement.wav");
    std::fs::write(&other, replacement).unwrap();
    std::fs::File::options().write(true).open(&other).unwrap().set_modified(modified).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::rename(other, &path).unwrap();
    let changed = decode_window(path.to_str().unwrap(), version, || false).unwrap();
    assert_ne!(&changed[8..24], &result[8..24]);
    assert_ne!(&changed[24..28], &result[24..28]);
  }
}
