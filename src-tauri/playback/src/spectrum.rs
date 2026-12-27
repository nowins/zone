//! An on-demand equivalent of the music analysers. Only a short history of
//! submitted frames is retained; neither the FFT nor IPC runs on the audio thread.
use std::{
    f32::consts::TAU,
    sync::{Arc, Mutex},
};
use symphonia::core::dsp::{complex::Complex, fft::Fft};

const SIZE: usize = 4096;
const STEREO: usize = SIZE / 2;

pub struct Spectrum {
    pub rate: u32,
    pub position: f64,
    pub rms: [f32; 3],
    /// Empty for stereo-only requests. In that case rms[0] is unused.
    pub mono: Vec<u8>,
    pub left: Vec<u8>,
    pub right: Vec<u8>,
}

#[derive(Default)]
pub(crate) struct Monitor(Mutex<Option<History>>);

struct History {
    key: String,
    rate: u32,
    mix_rate: u32,
    samples: Vec<[f32; 2]>,
    head: usize,
    pending: usize,
    position: f64,
    analyzer: Arc<Mutex<Option<Analyzer>>>,
}

impl Monitor {
    pub fn start(&self, key: &str, rate: u32, mix_rate: u32, capacity: usize) {
        if let Ok(mut history) = self.0.lock() {
            let length = (SIZE * rate as usize).div_ceil(mix_rate as usize) + capacity + TAPS;
            *history = Some(History {
                key: key.into(),
                rate,
                mix_rate,
                samples: vec![[0.; 2]; length],
                head: 0,
                pending: 0,
                position: 0.,
                analyzer: Arc::default(),
            });
        }
    }

    pub fn clear(&self) {
        if let Ok(mut history) = self.0.lock() {
            *history = None;
        }
    }

    pub fn push(&self, frames: &[[f32; 2]], pending: usize, position: f64) {
        let Ok(mut history) = self.0.lock() else {
            return;
        };
        let Some(h) = history.as_mut() else {
            return;
        };
        let first = frames.len().min(h.samples.len() - h.head);
        h.samples[h.head..h.head + first].copy_from_slice(&frames[..first]);
        h.samples[..frames.len() - first].copy_from_slice(&frames[first..]);
        h.head = (h.head + frames.len()) % h.samples.len();
        h.pending = pending + frames.len();
        h.position = position;
    }

    pub fn read(&self, key: &str) -> Option<Spectrum> {
        self.read_channels(key, false)
    }

    pub fn read_stereo(&self, key: &str) -> Option<Spectrum> {
        self.read_channels(key, true)
    }

    fn read_channels(&self, key: &str, stereo_only: bool) -> Option<Spectrum> {
        let (analyzer, rate, mix_rate) = {
            let history = self.0.lock().ok()?;
            let h = history.as_ref().filter(|h| h.key == key)?;
            (h.analyzer.clone(), h.rate, h.mix_rate)
        };
        let mut slot = analyzer.lock().ok()?;
        // Analysis shape is stable for a subscription. A new consumer must
        // not inherit smoothing from another channel layout.
        if slot
            .as_ref()
            .is_some_and(|dsp| dsp.mono.is_none() != stereo_only)
        {
            *slot = None;
        }
        let dsp = slot.get_or_insert_with(|| Analyzer::new(rate, mix_rate, stereo_only));
        let position = {
            // Only copy the samples that have left the endpoint's pending buffer.
            let history = self.0.lock().ok()?;
            let h = history
                .as_ref()
                .filter(|h| Arc::ptr_eq(&h.analyzer, &analyzer))?;
            let len = h.samples.len();
            let n = dsp.input.len();
            let start = (h.head + len - h.pending - n) % len;
            let first = n.min(len - start);
            dsp.input[..first].copy_from_slice(&h.samples[start..start + first]);
            dsp.input[first..].copy_from_slice(&h.samples[..n - first]);
            h.position
        };
        Some(dsp.render(mix_rate, position))
    }
}

// Match the device sample rate for the visual bins. The playback samples never
// pass through this filter. Precompute a short windowed sinc for each phase.
const TAPS: usize = 16;
struct Analyzer {
    input: Vec<[f32; 2]>,
    offsets: Vec<(usize, [f32; TAPS])>,
    mixed: Vec<[f32; 2]>,
    mono: Option<BandAnalyzer>,
    stereo: BandAnalyzer,
    smoothed: [Vec<f32>; 3],
}

impl Analyzer {
    fn new(rate: u32, mix_rate: u32, stereo_only: bool) -> Self {
        // Both windows end at the consumed endpoint. With no mono reader,
        // neither copy nor resample the older half of the history.
        let size = if stereo_only { STEREO } else { SIZE };
        let ratio = rate as f64 / mix_rate as f64;
        let length = (size as f64 * ratio).ceil() as usize + TAPS;
        let offsets = if rate == mix_rate {
            vec![]
        } else {
            let cutoff = 1.0 / ratio.max(1.0) as f32;
            (0..size)
                .map(|i| {
                    let at = length as f64 - TAPS as f64 - (size - i) as f64 * ratio;
                    let mut taps: [f32; TAPS] = std::array::from_fn(|k| {
                        let x = k as f32 - (TAPS / 2 - 1) as f32 - at.fract() as f32;
                        let y = std::f32::consts::PI * x;
                        let sinc = if y == 0. {
                            cutoff
                        } else {
                            (cutoff * y).sin() / y
                        };
                        sinc * (0.5 + 0.5 * (y / (TAPS / 2) as f32).cos())
                    });
                    let sum = taps.iter().sum::<f32>();
                    for tap in &mut taps {
                        *tap /= sum;
                    }
                    (at as usize, taps)
                })
                .collect()
        };
        Self {
            input: vec![[0.; 2]; length],
            offsets,
            mixed: vec![[0.; 2]; size],
            mono: (!stereo_only).then(|| BandAnalyzer::new(SIZE)),
            stereo: BandAnalyzer::new(STEREO),
            smoothed: [
                if stereo_only {
                    Vec::new()
                } else {
                    vec![0.; SIZE / 2]
                },
                vec![0.; STEREO / 2],
                vec![0.; STEREO / 2],
            ],
        }
    }

    fn render(&mut self, rate: u32, position: f64) -> Spectrum {
        let frames = if self.offsets.is_empty() {
            &self.input[TAPS..]
        } else {
            for (out, (offset, taps)) in self.mixed.iter_mut().zip(&self.offsets) {
                *out = [0.; 2];
                for (frame, weight) in self.input[*offset..].iter().zip(taps) {
                    out[0] += frame[0] * weight;
                    out[1] += frame[1] * weight;
                }
            }
            &self.mixed[..]
        };
        let (a, mono) = match &mut self.mono {
            Some(analyzer) => analyzer.analyze(
                frames.iter().map(|p| (p[0] + p[1]) * 0.5),
                &mut self.smoothed[0],
            ),
            None => (0., Vec::new()),
        };
        let stereo = &frames[frames.len() - STEREO..];
        let (b, left) = self
            .stereo
            .analyze(stereo.iter().map(|p| p[0]), &mut self.smoothed[1]);
        let (c, right) = self
            .stereo
            .analyze(stereo.iter().map(|p| p[1]), &mut self.smoothed[2]);
        Spectrum {
            rate,
            position,
            mono,
            left,
            right,
            rms: [a, b, c],
        }
    }
}

struct BandAnalyzer {
    window: Vec<f32>,
    fft: Fft,
    data: Vec<Complex>,
}

impl BandAnalyzer {
    fn new(n: usize) -> Self {
        let window = (0..n)
            .map(|i| {
                let x = i as f32 * TAU / n as f32;
                0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos()
            })
            .collect();
        Self {
            window,
            fft: Fft::new(n),
            data: vec![Complex::new(0., 0.); n],
        }
    }

    fn analyze(
        &mut self,
        samples: impl Iterator<Item = f32>,
        smooth: &mut [f32],
    ) -> (f32, Vec<u8>) {
        let n = self.data.len() as f32;
        let mut energy = 0.;
        for ((v, w), dest) in samples.zip(&self.window).zip(&mut self.data) {
            let byte = (128.0 + v * 128.0) as u8;
            let centered = (byte as f32 - 128.0) / 128.0;
            energy += centered * centered;
            *dest = Complex::new(w * v, 0.);
        }
        self.fft.fft_inplace(&mut self.data);
        let bins = smooth
            .iter_mut()
            .zip(&self.data)
            .map(|(previous, c)| {
                let magnitude = (c.re * c.re + c.im * c.im).sqrt() / n;
                *previous = 0.35 * *previous + 0.65 * magnitude;
                ((20.0 * previous.log10() + 100.0) * (255.0 / 88.0)) as u8
            })
            .collect();
        ((energy / n).sqrt(), bins)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn visual_signal_tracks_consumed_frames_and_separate_channels() {
        for (rate, mix) in [
            (44100, 48000),
            (48000, 48000),
            (192000, 44100),
            (8000, 44100),
        ] {
            let m = Monitor::default();
            let tone = (0..rate / 5)
                .map(|i| {
                    let t = TAU * i as f32 / rate as f32;
                    [(t * 440.).sin() * 0.5, (t * 990.).sin() * 0.25]
                })
                .collect::<Vec<_>>();
            m.start("music", rate, mix, tone.len());
            m.push(&tone, 0, 0.);
            assert_eq!(m.read("music").unwrap().rms, [0.; 3], "unplayed frames");
            m.push(&vec![[0.; 2]; tone.len()], 0, 0.2);
            let s = m.read("music").unwrap();
            assert!(
                (s.rms[1] - 0.354).abs() < 0.01 && (s.rms[2] - 0.177).abs() < 0.01,
                "{:?}",
                s.rms
            );
            for (bins, freq) in [(&s.mono, 440.), (&s.left, 440.), (&s.right, 990.)] {
                let peak = bins.iter().enumerate().max_by_key(|(_, v)| *v).unwrap().0;
                let resolution = mix as f32 / (2 * bins.len()) as f32;
                assert!((peak as f32 * resolution - freq).abs() < resolution);
            }
            m.push(&[[0.; 2]; 16], 0, 0.4);
            assert_eq!(
                m.read("music").unwrap().rms,
                [0.; 3],
                "no smoothed tail in PCM gate"
            );
            assert!(m.read("stale").is_none());
            m.clear();
            assert!(m.read("music").is_none());
        }
    }

    #[test]
    fn stereo_subscription_skips_mono_and_matches_full_analysis() {
        for (rate, mix) in [
            (22050, 48000),
            (44100, 48000),
            (48000, 48000),
            (96000, 44100),
            (192000, 44100),
            (8000, 44100),
        ] {
            let full = Monitor::default();
            let stereo = Monitor::default();
            let block = (rate as usize / 100).max(1);
            let mut seed = 17u32;
            for m in [&full, &stereo] {
                m.start("a", rate, mix, block * 4);
            }
            for i in 0..32 {
                let frames = (0..block)
                    .map(|_| {
                        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                        let x = seed as i32 as f32 / i32::MAX as f32;
                        match i / 8 {
                            0 => [x * 0.75, -x * 0.75],
                            1 => [x * 0.01, 0.],
                            2 => [0., x],
                            _ => [0.; 2],
                        }
                    })
                    .collect::<Vec<_>>();
                for m in [&full, &stereo] {
                    m.push(&frames, block * (i % 3), i as f64 * 0.01);
                }
                let reference = full.read("a").unwrap();
                let actual = stereo.read_stereo("a").unwrap();
                assert!(actual.mono.is_empty());
                assert_eq!(actual.rate, reference.rate);
                assert_eq!(actual.position, reference.position);
                assert_eq!(actual.rms[1..], reference.rms[1..]);
                assert_eq!(actual.left, reference.left);
                assert_eq!(actual.right, reference.right);
            }
            assert!(stereo.read_stereo("stale").is_none());
            assert_eq!(stereo.read("a").unwrap().mono.len(), SIZE / 2);
            assert!(stereo.read_stereo("a").unwrap().mono.is_empty());
            stereo.clear();
            assert!(stereo.read_stereo("a").is_none());
        }
    }

    #[test]
    fn stereo_is_not_reconstructed_from_summed_mono() {
        let m = Monitor::default();
        m.start("a", 44100, 44100, SIZE);
        m.push(&[[0.25, -0.25]; SIZE], 0, 0.);
        m.push(&[[0.; 2]; 32], 0, 1.);
        let s = m.read("a").unwrap();
        assert_eq!(s.rms, [0., 0.25, 0.25]);
        assert!(s.mono.iter().all(|b| *b == 0));
        // DC through the Blackman window, smoothing, and [-100, -12] byte scale.
        assert_eq!(s.left[0], 222);
        assert_eq!(s.right, s.left);
    }
}
