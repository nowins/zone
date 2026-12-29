use crate::{timing::micros, Failure, Result};
use std::time::Instant;
use std::{fs::File, io::{ErrorKind, Seek, SeekFrom}, path::Path};
use symphonia::core::{
    audio::SampleBuffer,
    codecs::{Decoder, CODEC_TYPE_AAC, CODEC_TYPE_ALAC},
    errors::Error,
    formats::{FormatOptions, FormatReader, SeekMode, SeekTo},
    io::MediaSourceStream,
    probe::Hint,
    units::TimeBase,
};

/// Bounded, interleaved stereo source. A mono channel is copied to both speakers.
/// Other speaker layouts are left to the host's compatible multichannel player.
pub struct Stream {
    reader: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track: u32,
    time_base: TimeBase,
    rate: u32,
    channels: usize,
    duration: Option<f64>,
    pcm: Option<SampleBuffer<f32>>,
    offset: usize,
    position: u64,
    presentation: std::ops::Range<u64>,
    eof: bool,
    sync_vorbis: bool,
    pub(crate) max_packet_us: u64,
    pub(crate) max_decode_us: u64,
}

impl Stream {
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).map_err(|_| Failure::Io)?;
        Self::open_file(file, path)
    }

    /// Consume the already selected file; never reopen a mutable pathname.
    pub fn open_file(mut file: File, path: &Path) -> Result<Self> {
        file.seek(SeekFrom::Start(0)).map_err(|_| Failure::Io)?;
        let metadata = file.metadata().map_err(|_| Failure::Io)?;
        if !metadata.is_file() {
            return Err(Failure::Invalid);
        }
        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|v| v.to_str()) {
            hint.with_extension(ext);
            if ext.eq_ignore_ascii_case("m4a") && metadata.len() > 512 * 1024 * 1024 {
                return Err(Failure::Unsupported);
            }
        }
        let mut edits = if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("m4a")) {
            Some(file.try_clone().map_err(|_| Failure::Io)?)
        } else { None };
        let reader = symphonia::default::get_probe()
            .format(
                &hint,
                MediaSourceStream::new(Box::new(file), Default::default()),
                &FormatOptions {
                    enable_gapless: true,
                    ..Default::default()
                },
                &Default::default(),
            )
            .map_err(|_| Failure::Unsupported)?
            .format;
        let track = reader.default_track().ok_or(Failure::Unsupported)?;
        let params = &track.codec_params;
        let channels = params.channels.map(|v| v.count()).unwrap_or(0);
        if channels > 2 {
            return Err(Failure::Unsupported);
        }
        if params.codec == CODEC_TYPE_ALAC
            && params
                .n_frames
                .is_some_and(|n| n.saturating_mul(4 * channels.max(1) as u64) > 1024 * 1024 * 1024)
        {
            return Err(Failure::Unsupported);
        }
        let decoder = symphonia::default::get_codecs()
            .make(params, &Default::default())
            .map_err(|_| Failure::Unsupported)?;
        // The M4A sample entry's 16.16 rate cannot represent high-rate ALAC.
        // Use the decoder's own configuration, as the legacy PCM writer does.
        let rate = if params.codec == CODEC_TYPE_ALAC {
            Some(decoder.last_decoded().spec().rate)
        } else {
            params.sample_rate
        }
        .filter(|r| (8_000..=192_000).contains(r))
        .ok_or(Failure::Unsupported)?;
        let time_base = params.time_base.unwrap_or(TimeBase::new(1, rate));
        if time_base.numer == 0 || time_base.denom == 0 {
            return Err(Failure::Corrupt);
        }
        let mut duration = params
            .n_frames
            .filter(|v| *v != 0)
            .map(|n| n as f64 * time_base.numer as f64 / time_base.denom as f64);
        let mut presentation = 0..u64::MAX;
        if params.codec == CODEC_TYPE_AAC
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("m4a"))
        {
            if reader.tracks().len() != 1 || time_base.numer != 1 || time_base.denom != rate {
                return Err(Failure::Unsupported);
            }
            // The duplicated handle may share a file offset with the demuxer.
            // Save and restore its physical cursor around the edit-list read.
            let edit_file = edits.as_mut().ok_or(Failure::Io)?;
            let position = edit_file.stream_position().map_err(|_| Failure::Io)?;
            let timeline = crate::mp4edit::presentation(
                edit_file, metadata.len(), rate,
                params.n_frames.ok_or(Failure::Unsupported)?,
            );
            edit_file.seek(SeekFrom::Start(position)).map_err(|_| Failure::Io)?;
            presentation = timeline?;
            duration = Some((presentation.end - presentation.start) as f64 / rate as f64);
        }
        let mut stream = Self {
            track: track.id,
            reader,
            decoder,
            rate,
            time_base,
            channels,
            duration,
            pcm: None,
            position: 0,
            presentation,
            offset: 0,
            eof: false,
            sync_vorbis: false,
            max_packet_us: 0,
            max_decode_us: 0,
        };
        if !stream.refill()? {
            return Err(Failure::Corrupt);
        }
        stream.skip_to(stream.presentation.start)?;
        Ok(stream)
    }

    pub fn rate(&self) -> u32 {
        self.rate
    }
    /// Some elementary streams only advertise a bitrate estimate until EOF.
    pub fn duration(&self) -> Option<f64> {
        self.duration
    }
    pub fn position(&self) -> u64 {
        self.position.saturating_sub(self.presentation.start)
    }

    fn raw_aac(&self) -> bool {
        self.decoder.codec_params().codec == CODEC_TYPE_AAC && self.presentation.end == u64::MAX
    }

    // A VBR estimate cannot be a hard stop. Use the decoded lower bound until
    // EOF establishes the exact length, without scanning the file on load.
    fn observe_length(&mut self, buffered: usize) {
        let seconds = (self.position() + buffered as u64) as f64 / self.rate as f64;
        if self.eof || self.duration.is_some_and(|old| seconds > old) {
            self.duration = Some(seconds);
        }
    }

    #[cfg(windows)]
    pub(crate) fn seek_limit(&mut self, seconds: f64, duration: f64) -> f64 {
        if seconds > duration && self.raw_aac() {
            // A paused seek beyond an estimate needs proof of a real frame.
            // Prime at the requested position so Play will reuse the same PCM.
            if self.seek(seconds).is_ok() {
                return self.duration.unwrap_or(duration);
            }
            // A seek beyond EOF still clamps to the end. The reader may have
            // moved even on failure, so a subsequent replay must rewind it.
            self.eof = true;
        }
        duration
    }

    fn refill(&mut self) -> Result<bool> {
        if self.eof {
            return Ok(false);
        }
        loop {
            let started = Instant::now();
            let packet = match self.reader.next_packet() {
                Ok(p) => p,
                Err(Error::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => {
                    self.eof = true;
                    return Ok(false);
                }
                Err(_) => return Err(Failure::Corrupt),
            };
            self.max_packet_us = self.max_packet_us.max(micros(started.elapsed()));
            if packet.track_id() != self.track {
                continue;
            }
            let started = Instant::now();
            let signal = self.decoder.decode(&packet).map_err(|_| Failure::Corrupt)?;
            self.max_decode_us = self.max_decode_us.max(micros(started.elapsed()));
            let spec = *signal.spec();
            if self.channels == 0 {
                self.channels = spec.channels.count();
            }
            if !(1..=2).contains(&self.channels)
                || spec.channels.count() != self.channels
                || spec.rate != self.rate
            {
                return Err(Failure::Unsupported);
            }
            if signal.frames() == 0 {
                continue;
            }
            if self.sync_vorbis {
                // A Vorbis decoder primes overlap on the first packet after a reset.
                // Use the timestamp of the first packet that actually yielded samples.
                self.position =
                    (packet.ts() as f64 * self.time_base.numer as f64 * self.rate as f64
                        / self.time_base.denom as f64)
                        .round() as u64;
                self.sync_vorbis = false;
            }
            if signal.capacity() > 1_048_576 {
                return Err(Failure::Corrupt);
            }
            if self
                .pcm
                .as_ref()
                .is_none_or(|b| b.capacity() < signal.capacity() * self.channels)
            {
                self.pcm = Some(SampleBuffer::new(signal.capacity() as u64, spec));
            }
            let buffer = self.pcm.as_mut().unwrap();
            buffer.copy_interleaved_ref(signal);
            if !buffer.samples().iter().all(|s| s.is_finite()) {
                return Err(Failure::Corrupt);
            }
            self.offset = 0;
            return Ok(true);
        }
    }

    fn available(&mut self) -> Result<usize> {
        if self.pcm.as_ref().is_none_or(|b| self.offset >= b.len()) && !self.refill()? {
            return Ok(0);
        }
        Ok((self.pcm.as_ref().unwrap().len() - self.offset) / self.channels)
    }

    /// Returns frames, never samples. The tail of the destination is untouched at EOF.
    pub fn read(&mut self, dst: &mut [[f32; 2]]) -> Result<usize> {
        let mut used = 0;
        let limit = self
            .presentation
            .end
            .saturating_sub(self.position)
            .min(dst.len() as u64) as usize;
        while used < limit {
            let n = self.available()?.min(limit - used);
            if n == 0 {
                break;
            }
            let end = self.offset + self.channels * n;
            let samples = &self.pcm.as_ref().unwrap().samples()[self.offset..end];
            for (out, input) in dst[used..used + n]
                .iter_mut()
                .zip(samples.chunks_exact(self.channels))
            {
                *out = [input[0], input[self.channels - 1]];
            }
            self.offset = end;
            self.position += n as u64;
            used += n;
        }
        self.observe_length(0);
        Ok(used)
    }

    /// Seek before the target and warm codec history (MP3 reservoir, overlap-add).
    /// Discard only decoded frames, preserving the exact requested sample boundary.
    pub fn seek(&mut self, seconds: f64) -> Result<()> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err(Failure::Invalid);
        }
        let rate = self.rate as f64;
        let beyond_estimate = self.duration.is_some_and(|end| seconds > end) && self.raw_aac();
        let seconds = if beyond_estimate {
            seconds
        } else {
            seconds.min(self.duration.unwrap_or(f64::MAX))
        };
        let logical = (seconds * rate).round() as u64;
        let target = logical
            .saturating_add(self.presentation.start)
            .min(self.presentation.end);
        if target == self.position && !self.eof {
            return Ok(());
        }
        let preroll = target.saturating_sub(self.rate as u64 / 4);
        let ts = (preroll as f64 * self.time_base.denom as f64
            / (rate * self.time_base.numer as f64))
            .floor() as u64;
        let at = self
            .reader
            .seek(
                SeekMode::Accurate,
                SeekTo::TimeStamp {
                    ts,
                    track_id: self.track,
                },
            )
            .map_err(|_| Failure::Seek)?;
        // Recreate AAC as reset() does not restore its noise generator and overlap history.
        if self.decoder.codec_params().codec == CODEC_TYPE_AAC {
            self.decoder = symphonia::default::get_codecs()
                .make(self.decoder.codec_params(), &Default::default())
                .map_err(|_| Failure::Unsupported)?;
        } else {
            self.decoder.reset();
        }
        self.pcm = None;
        self.offset = 0;
        self.eof = false;
        self.position = (at.actual_ts as f64 * self.time_base.numer as f64 * rate
            / self.time_base.denom as f64)
            .round() as u64;
        self.sync_vorbis =
            self.decoder.codec_params().codec == symphonia::core::codecs::CODEC_TYPE_VORBIS;
        if self.sync_vorbis {
            self.refill()?;
        }
        self.skip_to(target)?;
        if beyond_estimate {
            let buffered = self.available()?;
            self.observe_length(buffered);
        }
        Ok(())
    }

    fn skip_to(&mut self, target: u64) -> Result<()> {
        if self.position > target {
            return Err(Failure::Seek);
        }
        while self.position < target {
            let skip = (self.available()? as u64).min(target - self.position);
            if skip == 0 {
                return Err(Failure::Seek);
            }
            self.position += skip;
            self.offset += skip as usize * self.channels;
        }
        Ok(())
    }
}
