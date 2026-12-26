//! Per-source high water marks, with no logging, allocation or extra locks on the device thread.
use std::time::Duration;

#[derive(Clone, Copy, Debug, Default)]
pub struct RenderTiming {
    pub scheduled: bool,
    pub capacity_frames: u32,
    pub minimum_padding_frames: Option<u32>,
    pub writes: u64,
    pub max_wait_us: u64,
    pub max_gap_us: u64,
    pub max_packet_us: u64,
    pub max_decode_us: u64,
    pub max_fill_us: u64,
    pub max_start_us: u64,
    pub last_empty_gap_us: u64,
    pub last_empty_wait_us: u64,
    pub late_fills: u32,
}

pub(crate) fn micros(value: Duration) -> u64 {
    value.as_micros().min(u64::MAX as u128) as u64
}

#[cfg(any(windows, test))]
impl RenderTiming {
    // Only count refills of a live endpoint. Priming, draining and time spent
    // paused must not look like starvation.
    pub(crate) fn refill(&mut self, pending: u32, gap: Duration, wait: Duration, fill: Duration) {
        self.writes += 1;
        self.minimum_padding_frames =
            Some(self.minimum_padding_frames.unwrap_or(pending).min(pending));
        self.max_wait_us = self.max_wait_us.max(micros(wait));
        self.max_gap_us = self.max_gap_us.max(micros(gap));
        self.max_fill_us = self.max_fill_us.max(micros(fill));
        if pending == 0 {
            self.last_empty_gap_us = micros(gap);
            self.last_empty_wait_us = micros(wait);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn later_ticks_do_not_erase_the_cause_of_an_empty_endpoint() {
        let mut stats = RenderTiming::default();
        let ms = Duration::from_millis;
        stats.refill(48, ms(10), ms(9), ms(1));
        stats.refill(0, ms(89), ms(5), ms(2));
        stats.refill(480, ms(12), ms(11), ms(1));
        assert_eq!(stats.writes, 3);
        assert_eq!(stats.minimum_padding_frames, Some(0));
        assert_eq!(
            (stats.max_wait_us, stats.max_gap_us, stats.max_fill_us),
            (11000, 89000, 2000)
        );
        assert_eq!(
            (stats.last_empty_gap_us, stats.last_empty_wait_us),
            (89000, 5000)
        );
    }
}
