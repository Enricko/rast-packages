//! A line in the log every [`EVERY`] seconds while a window watches: where
//! the time of a picture goes (grab, encode, the trip to the window and its
//! decoder), how often frames waited for the window, and how long a key,
//! click or wheel took to show. Numbers only: no address, no text.

use std::collections::VecDeque;

/// Seconds between lines.
pub const EVERY: f64 = 10.0;
/// An input that showed nothing after this long is forgotten (ms).
const INPUT_WAIT_MS: f64 = 1000.0;
/// Push times kept to pair with access units.
const PUSHED: usize = 16;

/// A running sum with its count, smallest and largest value.
#[derive(Debug, Default, Clone, Copy)]
struct Sum {
    n: u32,
    total: f64,
    min: f64,
    max: f64,
}

impl Sum {
    fn add(&mut self, value: f64) {
        if self.n == 0 {
            self.min = value;
            self.max = value;
        } else {
            self.min = self.min.min(value);
            self.max = self.max.max(value);
        }
        self.n += 1;
        self.total += value;
    }

    fn avg(&self) -> f64 {
        if self.n == 0 {
            0.0
        } else {
            self.total / f64::from(self.n)
        }
    }
}

/// What the flow counted so far: frames that waited for the window, of
/// those for bytes, and access units dropped.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Counters {
    pub held: u64,
    pub held_bytes: u64,
    pub dropped: u64,
}

#[derive(Debug)]
pub struct Stats {
    since: f64,
    frames: u32,
    keys: u32,
    bytes: u64,
    ack: Sum,
    grab: Sum,
    encode: Sum,
    input: Sum,
    /// When each frame still in the encoder was pushed (ms).
    pushed: VecDeque<f64>,
    /// The oldest input not seen on the screen yet (ms).
    input_at: Option<f64>,
    counted: Counters,
}

impl Stats {
    pub fn new(now: f64) -> Self {
        Self {
            since: now,
            frames: 0,
            keys: 0,
            bytes: 0,
            ack: Sum::default(),
            grab: Sum::default(),
            encode: Sum::default(),
            input: Sum::default(),
            pushed: VecDeque::with_capacity(PUSHED),
            input_at: None,
            counted: Counters::default(),
        }
    }

    /// A grab took `ms` and its frame went to the encoder at `at_ms`.
    pub fn pushed(&mut self, at_ms: f64, ms: f64) {
        self.grab.add(ms);
        if self.pushed.len() == PUSHED {
            self.pushed.pop_front();
        }
        self.pushed.push_back(at_ms);
    }

    /// An access unit came out of the encoder at `at_ms`; `sent` when it
    /// went to the window (`bytes` long).
    pub fn encoded(&mut self, at_ms: f64, sent: Option<(usize, bool)>) {
        let pushed = self.pushed.pop_front();
        if let Some(pushed) = pushed {
            self.encode.add(at_ms - pushed);
        }
        let Some((bytes, key)) = sent else {
            return;
        };
        self.frames += 1;
        self.keys += u32::from(key);
        self.bytes += bytes as u64;
        if let (Some(input), Some(pushed)) = (self.input_at, pushed) {
            if at_ms - input > INPUT_WAIT_MS {
                self.input_at = None;
            } else if pushed >= input {
                self.input.add(at_ms - input);
                self.input_at = None;
            }
        }
    }

    /// The window decoded a frame `seconds` after it was sent.
    pub fn acked(&mut self, seconds: f64) {
        self.ack.add(seconds * 1000.0);
    }

    /// A key, button or wheel event reached X at `at_ms`.
    pub fn input(&mut self, at_ms: f64) {
        match self.input_at {
            Some(at) if at_ms - at <= INPUT_WAIT_MS => {}
            _ => self.input_at = Some(at_ms),
        }
    }

    /// Every [`EVERY`] seconds with frames sent: the line, and the counts
    /// start again. `now` in seconds.
    pub fn line(&mut self, now: f64, kbps: u32, counters: Counters) -> Option<String> {
        let span = now - self.since;
        if span < EVERY {
            return None;
        }
        let held = counters.held.saturating_sub(self.counted.held);
        let held_bytes = counters.held_bytes.saturating_sub(self.counted.held_bytes);
        let dropped = counters.dropped.saturating_sub(self.counted.dropped);
        let line = (self.frames > 0).then(|| {
            let ms = |sum: &Sum| {
                if sum.n == 0 {
                    "-".to_string()
                } else {
                    format!("{:.0}/{:.0}/{:.0}", sum.min, sum.avg(), sum.max)
                }
            };
            format!(
                "stats: {span:.0} s, {} frames ({:.0}/s, {} key), {:.2} Mbit/s (target {:.1}), \
                 ack {} ms, grab {:.1} ms, encode {:.1} ms, input to frame {} ms ({}), \
                 waited {held} (bytes {held_bytes}), dropped {dropped}",
                self.frames,
                f64::from(self.frames) / span,
                self.keys,
                self.bytes as f64 * 8.0 / span / 1e6,
                f64::from(kbps) / 1000.0,
                ms(&self.ack),
                self.grab.avg(),
                self.encode.avg(),
                ms(&self.input),
                self.input.n,
            )
        });
        let pushed = std::mem::take(&mut self.pushed);
        let input_at = self.input_at;
        *self = Self::new(now);
        self.pushed = pushed;
        self.input_at = input_at;
        self.counted = counters;
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_every_ten_seconds_with_frames() {
        let mut stats = Stats::new(0.0);
        stats.pushed(100.0, 2.0);
        stats.encoded(104.0, Some((50_000, true)));
        stats.acked(0.030);
        stats.acked(0.050);
        assert!(stats.line(5.0, 8000, Counters::default()).is_none());
        let counters = Counters {
            held: 4,
            held_bytes: 1,
            dropped: 0,
        };
        let line = stats.line(10.0, 8000, counters).unwrap();
        assert!(line.contains("1 frames"), "{line}");
        assert!(line.contains("1 key"), "{line}");
        assert!(line.contains("ack 30/40/50 ms"), "{line}");
        assert!(line.contains("encode 4.0 ms"), "{line}");
        assert!(line.contains("waited 4 (bytes 1)"), "{line}");
        // Counts start again; nothing sent: no line.
        assert!(stats.line(20.0, 8000, counters).is_none());
    }

    #[test]
    fn input_to_frame_counts_from_the_input_to_a_frame_grabbed_after_it() {
        let mut stats = Stats::new(0.0);
        stats.pushed(90.0, 1.0);
        stats.input(100.0);
        stats.input(110.0); // a second input before anything showed
        // Grabbed before the input: it does not count.
        stats.encoded(103.0, Some((1000, false)));
        stats.pushed(130.0, 1.0);
        stats.encoded(135.0, Some((1000, false)));
        let line = stats.line(10.0, 3000, Counters::default()).unwrap();
        assert!(line.contains("input to frame 35/35/35 ms (1)"), "{line}");
    }

    #[test]
    fn an_input_that_showed_nothing_is_forgotten() {
        let mut stats = Stats::new(0.0);
        stats.input(100.0);
        stats.pushed(1500.0, 1.0);
        stats.encoded(1504.0, Some((1000, false)));
        let line = stats.line(10.0, 3000, Counters::default()).unwrap();
        assert!(line.contains("input to frame - ms (0)"), "{line}");
    }
}
