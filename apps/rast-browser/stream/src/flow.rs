//! Flow control and the adaptive bitrate (`docs/BROWSER-DESIGN.md` §6).
//!
//! A port of the phase 0 spike's `abr=1` for W. Frames are held *before*
//! the encoder while too many are unacknowledged, so nothing encoded is
//! dropped and no key frame follows; the bitrate moves by AIMD from the ack
//! delay and the bytes the server still holds for the viewer (`queued`, from
//! each ack), which stand in for the spike's send queue.
//!
//! The state machine takes the time as seconds from any fixed origin, so the
//! tests drive it by hand.

use std::collections::VecDeque;

/// An unacknowledged frame this old counts as lost (the client held it)
/// only while the server holds no bytes for the viewer. On TCP a late ack
/// usually means a queue, not loss (spike: 3 s).
pub const ACK_TIMEOUT: f64 = 3.0;
/// Whatever `queued` says, a frame this old is lost: `queued` is as old as
/// the last ack, so it cannot hold the window shut for ever.
pub const ACK_HARD_TIMEOUT: f64 = 10.0;
/// The bitrate never goes below this (kbit/s).
pub const RATE_FLOOR: u32 = 500;
/// How far over the best ack delay the smoothed one may go before it counts
/// as rising and as late (seconds), for the measured ack jitter: 4 and 8
/// times the jitter, never under the steady path's 25 and 60 ms and never
/// over 150 and 300 ms. On a jittery path (Wi-Fi, the Tunnel) the smoothed
/// delay sits about 2.7 jitters over the best without any queue; a queue
/// that builds still crosses the margins within a second or so.
pub fn margins(jitter: f64) -> (f64, f64) {
    let jitter = if jitter.is_finite() {
        jitter.max(0.0)
    } else {
        0.0
    };
    (
        (4.0 * jitter).clamp(0.025, 0.15),
        (8.0 * jitter).clamp(0.060, 0.30),
    )
}
/// How often [`Flow::tick`] runs (seconds).
pub const TICK: f64 = 0.5;

/// AIMD: x0.7 (at most every 0.5 s, then a 2 s hold) on congestion, x1.06
/// per tick while the acks stay near the best.
#[derive(Debug)]
pub struct RateCtl {
    max: u32,
    kbps: u32,
    last_down: f64,
    hold_until: f64,
    pub downs: u32,
    pub ups: u32,
}

impl RateCtl {
    pub fn new(start_kbps: u32, max_kbps: u32) -> Self {
        let max = max_kbps.max(RATE_FLOOR);
        Self {
            max,
            kbps: start_kbps.clamp(RATE_FLOOR, max),
            last_down: f64::NEG_INFINITY,
            hold_until: 0.0,
            downs: 0,
            ups: 0,
        }
    }

    pub fn kbps(&self) -> u32 {
        self.kbps
    }

    /// Returns whether the bitrate changed.
    pub fn tick(&mut self, now: f64, congested: bool, clear: bool) -> bool {
        let old = self.kbps;
        if congested && now - self.last_down > 0.5 {
            self.kbps = (self.kbps / 10 * 7 + self.kbps % 10 * 7 / 10).max(RATE_FLOOR);
            self.last_down = now;
            self.hold_until = now + 2.0;
            self.downs += 1;
        } else if clear && !congested && now > self.hold_until {
            self.kbps = (self.kbps / 100 * 106 + self.kbps % 100 * 106 / 100 + 1).min(self.max);
            if self.kbps != old {
                self.ups += 1;
            }
        }
        self.kbps != old
    }
}

/// What to do with an access unit the encoder produced.
#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    Send,
    /// Dropped; `ask_key` asks the encoder for a key frame (at most every
    /// 0.5 s). Until one arrives, delta frames are dropped.
    Drop {
        ask_key: bool,
    },
}

/// What [`Flow::tick`] decided.
#[derive(Debug, PartialEq, Eq, Default)]
pub struct Tick {
    /// The new bitrate, when it moved.
    pub kbps: Option<u32>,
    /// A stuck window was reset: the caller asks for a key frame.
    pub reset: bool,
}

#[derive(Debug)]
pub struct Flow {
    fps: u32,
    rate: RateCtl,
    /// Frames sent: the next frame's `seq`.
    sent: u64,
    /// Frames acknowledged: every `seq` below this is done.
    acked: u64,
    /// `(seq, sent at, bytes)` of unacknowledged frames.
    in_flight: VecDeque<(u64, f64, usize)>,
    inflight_bytes: usize,
    /// Bytes the server still holds for the viewer, as of the last ack.
    queued: usize,
    dlv_bytes: usize,
    dlv_frames: usize,
    dlv_t: f64,
    /// Delivery rate (bytes/s) of the last ticks with traffic.
    dlv_hist: VecDeque<f64>,
    frame_avg: Option<f64>,
    ack_delays: Vec<(f64, f64)>,
    ack_ewma: Option<f64>,
    ack_min: Option<f64>,
    /// RFC 3550's interarrival jitter over consecutive ack delays: a queue
    /// that grows slowly moves it little, a noisy path a lot.
    jitter: f64,
    last_delay: Option<f64>,
    hold: bool,
    hold_bytes: bool,
    hold_n: u64,
    hold_b_n: u64,
    hold_tick: u64,
    hold_b_tick: u64,
    win_drops: u64,
    win_drop_tick: u64,
    q_drops: u64,
    q_drop_tick: u64,
    need_key: bool,
    key_req_ts: f64,
    pub resets: u32,
}

impl Flow {
    pub fn new(fps: u32, start_kbps: u32, max_kbps: u32, now: f64) -> Self {
        Self {
            fps,
            rate: RateCtl::new(start_kbps, max_kbps),
            sent: 0,
            acked: 0,
            in_flight: VecDeque::new(),
            inflight_bytes: 0,
            queued: 0,
            dlv_bytes: 0,
            dlv_frames: 0,
            dlv_t: now,
            dlv_hist: VecDeque::with_capacity(4),
            frame_avg: None,
            ack_delays: Vec::new(),
            ack_ewma: None,
            ack_min: None,
            jitter: 0.0,
            last_delay: None,
            hold: false,
            hold_bytes: false,
            hold_n: 0,
            hold_b_n: 0,
            hold_tick: 0,
            hold_b_tick: 0,
            win_drops: 0,
            win_drop_tick: 0,
            q_drops: 0,
            q_drop_tick: 0,
            need_key: false,
            key_req_ts: f64::NEG_INFINITY,
            resets: 0,
        }
    }

    pub fn kbps(&self) -> u32 {
        self.rate.kbps()
    }

    /// The ack delay's jitter (seconds).
    pub fn ack_jitter(&self) -> f64 {
        self.jitter
    }

    /// Whether frames wait before the encoder.
    pub fn holding(&self) -> bool {
        self.hold
    }

    /// Frames sent and not acknowledged.
    pub fn outstanding(&self) -> u64 {
        self.sent - self.acked
    }

    /// The window in frames (the session's best ack delay in frames + 2,
    /// 2 to 8) and the budget for bytes the server holds (~80 ms of video).
    fn limits(&self) -> (u64, usize) {
        let base = self.ack_min.unwrap_or(0.0);
        let max_out = ((base * f64::from(self.fps)) as u64 + 2).clamp(2, 8);
        let q_budget = ((f64::from(self.rate.kbps()) * 1000.0 / 8.0 * 0.08) as usize).max(48_000);
        (max_out, q_budget)
    }

    /// Bytes in flight: ~150 ms of the best recent delivery rate, never
    /// under two average frames.
    fn byte_cap(&self) -> Option<f64> {
        let best = self.dlv_hist.iter().copied().fold(f64::NAN, f64::max);
        let avg = self.frame_avg?;
        if self.dlv_hist.is_empty() {
            return None;
        }
        Some((2.0 * avg).max(best * 0.15))
    }

    /// What the server still holds, as far as it can be known: nothing when
    /// no frame is out (the number is only as new as the last ack).
    fn queued_now(&self) -> usize {
        if self.outstanding() == 0 {
            0
        } else {
            self.queued
        }
    }

    fn update_hold(&mut self) {
        let (max_out, q_budget) = self.limits();
        let cap = self.byte_cap();
        self.hold_bytes =
            self.queued_now() > q_budget || cap.is_some_and(|c| self.inflight_bytes as f64 >= c);
        self.hold = self.outstanding() >= max_out || self.hold_bytes;
    }

    /// The capture would have taken a frame but the window is full.
    pub fn note_held(&mut self) {
        self.hold_n += 1;
        if self.hold_bytes {
            self.hold_b_n += 1;
        }
    }

    fn reset_window(&mut self) {
        self.acked = self.sent;
        self.in_flight.clear();
        self.inflight_bytes = 0;
        self.queued = 0;
        self.hold = false;
        self.hold_bytes = false;
    }

    /// A viewer starts again (resume): nothing counts as in flight, the
    /// next access unit to go out is a key frame. The bitrate stays.
    pub fn restart(&mut self) {
        self.reset_window();
        // The next viewer may be on another path: its first delay is no step.
        self.last_delay = None;
        self.need_key = false;
    }

    fn drop_for_key(&mut self, now: f64) -> Admit {
        self.need_key = true;
        let ask_key = now - self.key_req_ts > 0.5;
        if ask_key {
            self.key_req_ts = now;
        }
        Admit::Drop { ask_key }
    }

    fn oldest_age(&self, now: f64) -> Option<f64> {
        self.in_flight.front().map(|f| now - f.1)
    }

    /// An access unit came out of the encoder: send it or drop it.
    pub fn admit(&mut self, now: f64, key: bool) -> Admit {
        let (soft_out, soft_q) = self.limits();
        // The hold stops new frames at the soft limit; frames already inside
        // the encoder still arrive, so the hard limit sits a few frames and
        // ~4x the queue budget higher.
        let (max_out, q_budget) = (soft_out + 4, soft_q * 4);
        if self.queued_now() > q_budget {
            self.q_drops += 1;
            return self.drop_for_key(now);
        }
        let mut out = self.outstanding();
        if out > max_out
            && self.oldest_age(now).is_some_and(|a| a > ACK_TIMEOUT)
            && self.queued_now() == 0
        {
            self.reset_window();
            self.resets += 1;
            self.need_key = true;
            self.key_req_ts = f64::NEG_INFINITY;
            out = 0;
        }
        if out > max_out {
            self.win_drops += 1;
            return self.drop_for_key(now);
        }
        if self.need_key {
            if key {
                self.need_key = false;
            } else {
                return self.drop_for_key(now);
            }
        }
        Admit::Send
    }

    /// A frame of `bytes` went out: returns its `seq`.
    pub fn sent(&mut self, now: f64, bytes: usize) -> u32 {
        let seq = self.sent;
        self.sent += 1;
        self.in_flight.push_back((seq, now, bytes));
        self.inflight_bytes += bytes;
        self.frame_avg = Some(match self.frame_avg {
            None => bytes as f64,
            Some(avg) => 0.9 * avg + 0.1 * bytes as f64,
        });
        self.update_hold();
        seq as u32
    }

    /// The window decoded frame `seq`; the server still holds `queued` bytes.
    /// Returns how long after its sending the frame was decoded.
    pub fn ack(&mut self, now: f64, seq: u32, queued: usize) -> Option<f64> {
        self.queued = queued;
        let mut delay_of_seq = None;
        let upto = (u64::from(seq) + 1).min(self.sent);
        if upto > self.acked {
            self.acked = upto;
        }
        while let Some(&(s, t, bytes)) = self.in_flight.front() {
            if s >= self.acked {
                break;
            }
            self.in_flight.pop_front();
            self.inflight_bytes -= bytes;
            self.dlv_bytes += bytes;
            self.dlv_frames += 1;
            if s == u64::from(seq) {
                let delay = now - t;
                delay_of_seq = Some(delay);
                self.ack_delays.push((now, delay));
                self.ack_ewma = Some(match self.ack_ewma {
                    None => delay,
                    Some(e) => 0.8 * e + 0.2 * delay,
                });
                self.ack_min = Some(self.ack_min.map_or(delay, |m| m.min(delay)));
                if let Some(last) = self.last_delay {
                    self.jitter += ((delay - last).abs() - self.jitter) / 16.0;
                }
                self.last_delay = Some(delay);
            }
        }
        self.update_hold();
        delay_of_seq
    }

    /// Frames that waited for the window (of those for bytes) and access
    /// units dropped, since the start.
    pub fn counters(&self) -> crate::stats::Counters {
        crate::stats::Counters {
            held: self.hold_n,
            held_bytes: self.hold_b_n,
            dropped: self.win_drops + self.q_drops,
        }
    }

    /// Every [`TICK`] seconds: the bitrate by the ack delay and the holds,
    /// and a reset of a window the client holds shut.
    pub fn tick(&mut self, now: f64) -> Tick {
        let elapsed = now - self.dlv_t;
        let held_b = self.hold_b_n - self.hold_b_tick;
        self.hold_b_tick = self.hold_b_n;
        if self.dlv_frames >= 3 && elapsed > 0.0 {
            let rate = self.dlv_bytes as f64 / elapsed;
            let best = self.dlv_hist.iter().copied().fold(0.0, f64::max);
            // App-limited ticks (nothing held by the byte cap) only raise the estimate.
            if held_b > 0 || self.dlv_hist.is_empty() || rate > best {
                if self.dlv_hist.len() == 4 {
                    self.dlv_hist.pop_front();
                }
                self.dlv_hist.push_back(rate);
            }
        }
        self.dlv_bytes = 0;
        self.dlv_frames = 0;
        self.dlv_t = now;
        // The best ack delay of the last 30 s (queueing inflates the recent ones).
        self.ack_delays.retain(|&(t, _)| now - t < 30.0);
        let base = self
            .ack_delays
            .iter()
            .map(|&(_, d)| d)
            .fold(None, |m: Option<f64>, d| Some(m.map_or(d, |x| x.min(d))));
        let drops = self.q_drops - self.q_drop_tick;
        self.q_drop_tick = self.q_drops;
        let wdrops = self.win_drops - self.win_drop_tick;
        self.win_drop_tick = self.win_drops;
        let _held = self.hold_n - self.hold_tick;
        self.hold_tick = self.hold_n;
        let (rising, late) = match (base, self.ack_ewma) {
            (Some(b), Some(e)) => {
                let (rising, late) = margins(self.ack_jitter());
                (e > b + rising, e > b + late)
            }
            _ => (false, false),
        };
        // More than 10 % of the tick's frames waited for the network while
        // acks come later than the best seen: a queue is building. (Holds
        // alone are no proof: while typing, the delivery estimate is small.)
        let many = (wdrops + held_b) as f64 > f64::from(self.fps) * TICK * 0.1 && rising;
        let congested = drops > 0 || many || late;
        let clear = drops == 0 && wdrops == 0 && !rising;
        let mut out = Tick::default();
        // Held and stuck: the client holds frames it never acks.
        if let Some(age) = self.oldest_age(now) {
            let stuck = self.hold && age > ACK_TIMEOUT && self.queued_now() == 0;
            if stuck || age > ACK_HARD_TIMEOUT {
                self.reset_window();
                self.resets += 1;
                self.need_key = true;
                self.key_req_ts = now;
                out.reset = true;
            }
        }
        if self.rate.tick(now, congested, clear) {
            out.kbps = Some(self.rate.kbps());
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flow() -> Flow {
        Flow::new(30, 3000, 8000, 0.0)
    }

    #[test]
    fn seq_counts_up_from_zero() {
        let mut f = flow();
        assert_eq!(f.sent(0.0, 1000), 0);
        assert_eq!(f.sent(0.0, 1000), 1);
        assert_eq!(f.outstanding(), 2);
    }

    #[test]
    fn the_window_holds_frames_before_the_encoder_and_opens_on_acks() {
        let mut f = flow();
        f.sent(0.0, 1000);
        assert!(!f.holding());
        f.sent(0.01, 1000);
        assert!(f.holding(), "2 frames out is the smallest window");
        f.ack(0.03, 0, 0);
        assert!(!f.holding());
        assert_eq!(f.outstanding(), 1);
    }

    #[test]
    fn the_window_grows_with_the_best_ack_delay() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.ack(0.2, 0, 0); // 200 ms best delay = 6 frames at 30 fps, +2
        for i in 0..7 {
            f.sent(1.0 + f64::from(i) * 0.01, 1000);
            assert!(!f.holding(), "frame {i}");
        }
        f.sent(1.1, 1000);
        assert!(f.holding(), "8 out is the top");
    }

    #[test]
    fn bytes_the_server_holds_close_the_window() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        f.ack(0.02, 0, 500_000);
        assert!(f.holding(), "500 kB queued is far over ~80 ms of video");
        f.ack(0.04, 1, 0);
        assert!(!f.holding());
    }

    #[test]
    fn a_stale_queue_number_holds_nothing_once_every_frame_is_acked() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.ack(0.02, 0, 900_000);
        assert_eq!(f.outstanding(), 0);
        assert!(!f.holding());
    }

    #[test]
    fn held_frames_are_counted_by_their_reason() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        f.note_held();
        assert_eq!((f.hold_n, f.hold_b_n), (1, 0));
        f.ack(0.01, 0, 400_000);
        f.note_held();
        assert_eq!((f.hold_n, f.hold_b_n), (2, 1));
    }

    #[test]
    fn a_frame_inside_the_encoder_still_goes_out_past_the_soft_limit() {
        let mut f = flow();
        for i in 0..5 {
            assert_eq!(f.admit(0.0, false), Admit::Send);
            f.sent(0.001 * f64::from(i), 1000);
        }
        // 2 + 4 = 6 is the hard limit.
        assert_eq!(f.admit(0.01, false), Admit::Send);
        f.sent(0.01, 1000);
        assert_eq!(f.outstanding(), 6);
        assert_eq!(f.admit(0.02, false), Admit::Send);
        f.sent(0.02, 1000);
        assert_eq!(f.admit(0.03, false), Admit::Drop { ask_key: true });
    }

    #[test]
    fn after_a_drop_only_a_key_frame_goes_out() {
        let mut f = flow();
        for i in 0..8 {
            f.sent(0.001 * f64::from(i), 1000);
        }
        assert_eq!(f.admit(0.1, false), Admit::Drop { ask_key: true });
        f.ack(0.2, 7, 0);
        assert_eq!(
            f.admit(0.3, false),
            Admit::Drop { ask_key: false },
            "asked 0.2 s ago"
        );
        assert_eq!(
            f.admit(0.7, false),
            Admit::Drop { ask_key: true },
            "asked again after 0.5 s"
        );
        assert_eq!(f.admit(0.8, true), Admit::Send);
        assert_eq!(
            f.admit(0.9, false),
            Admit::Send,
            "deltas follow a key frame"
        );
    }

    #[test]
    fn an_ack_timeout_with_bytes_still_queued_is_not_a_loss() {
        let mut f = flow();
        for i in 0..8 {
            f.sent(0.001 * f64::from(i), 1000);
        }
        f.ack(0.01, 0, 200_000); // frame 0 acked, the server holds lots
        let out = f.outstanding();
        assert_eq!(f.admit(5.0, true), Admit::Drop { ask_key: true });
        assert_eq!(f.outstanding(), out, "the window was not reset");
        assert_eq!(f.resets, 0);
        let t = f.tick(5.0);
        assert!(!t.reset);
    }

    #[test]
    fn an_ack_timeout_with_an_empty_queue_resets_and_wants_a_key_frame() {
        let mut f = flow();
        for i in 0..8 {
            f.sent(0.001 * f64::from(i), 1000);
        }
        f.ack(0.01, 0, 0);
        assert!(f.outstanding() > 6);
        // A delta frame after 3 s: the window starts over, then it needs a key frame.
        assert_eq!(f.admit(4.0, false), Admit::Drop { ask_key: true });
        assert_eq!((f.outstanding(), f.resets), (0, 1));
        assert_eq!(f.admit(4.1, true), Admit::Send);
        assert_eq!(f.admit(4.2, false), Admit::Send);
    }

    #[test]
    fn a_held_and_stuck_window_is_reset_by_the_tick() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        assert!(f.holding());
        assert!(!f.tick(1.0).reset, "1 s is not long enough");
        let t = f.tick(3.5);
        assert!(t.reset);
        assert!(!f.holding());
        assert_eq!(f.outstanding(), 0);
        // The caller asks for the key frame itself; delta frames wait for it.
        assert_eq!(f.admit(3.6, false), Admit::Drop { ask_key: false });
        assert_eq!(f.admit(3.7, true), Admit::Send);
    }

    #[test]
    fn the_tick_waits_while_the_server_still_holds_bytes() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        f.ack(0.0, 0, 300_000); // frame 1 still out, the server queues
        assert!(!f.tick(5.0).reset);
        assert!(f.tick(10.5).reset, "the hard limit ends it all the same");
    }

    #[test]
    fn restart_forgets_frames_in_flight_but_keeps_the_bitrate() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        f.restart();
        assert_eq!((f.outstanding(), f.resets, f.kbps()), (0, 0, 3000));
        assert_eq!(f.admit(1.0, false), Admit::Send);
        f.ack(1.1, 0, 0); // a late ack of an old frame is ignored
        assert_eq!(f.outstanding(), 0);
    }

    #[test]
    fn aimd_steps_down_by_30_percent_then_holds_for_two_seconds() {
        let mut r = RateCtl::new(3000, 8000);
        assert!(r.tick(1.0, true, false));
        assert_eq!(r.kbps(), 2100);
        assert!(!r.tick(1.2, true, false), "not twice within 0.5 s");
        assert!(!r.tick(2.0, false, true), "no step up during the hold");
        assert!(r.tick(3.1, false, true));
        assert_eq!(r.kbps(), 2227);
        assert_eq!((r.downs, r.ups), (1, 1));
    }

    #[test]
    fn aimd_stops_at_the_floor_and_at_the_cap() {
        let mut r = RateCtl::new(600, 8000);
        r.tick(1.0, true, false);
        assert_eq!(r.kbps(), RATE_FLOOR);
        r.tick(2.0, true, false);
        assert_eq!(r.kbps(), RATE_FLOOR);
        let mut r = RateCtl::new(7990, 8000);
        for i in 0..5 {
            r.tick(f64::from(i), false, true);
        }
        assert_eq!(r.kbps(), 8000);
        assert!(!r.tick(9.0, false, true));
        assert_eq!(RateCtl::new(100, 8000).kbps(), RATE_FLOOR);
        assert_eq!(RateCtl::new(9000, 8000).kbps(), 8000);
    }

    #[test]
    fn a_late_ack_delay_steps_the_bitrate_down_and_calm_acks_step_it_up() {
        let mut f = flow();
        // Good acks first: a 10 ms best delay.
        let mut t = 0.0;
        for _ in 0..10 {
            let seq = f.sent(t, 5000);
            f.ack(t + 0.01, seq, 0);
            t += 0.05;
        }
        let up = f.tick(t);
        assert_eq!(up.kbps, Some(3181), "calm: x1.06 + 1");
        // Then acks 100 ms late (more than 60 ms over the best).
        for _ in 0..8 {
            let seq = f.sent(t, 5000);
            f.ack(t + 0.1, seq, 0);
            t += 0.05;
        }
        let down = f.tick(t + 0.5);
        assert!(down.kbps.is_some_and(|k| k < 3181), "{down:?}");
    }

    #[test]
    fn a_queue_over_budget_is_congestion_and_window_drops_stop_a_step_up() {
        let mut f = flow();
        f.sent(0.0, 1000);
        f.sent(0.0, 1000);
        f.ack(0.1, 0, 1_000_000);
        assert!(matches!(f.admit(0.2, false), Admit::Drop { .. }));
        assert_eq!(f.tick(0.6).kbps, Some(2100));

        let mut f = flow();
        for i in 0..8 {
            f.sent(0.001 * f64::from(i), 1000);
        }
        assert!(matches!(f.admit(0.1, false), Admit::Drop { .. }));
        assert_eq!(
            f.tick(0.6).kbps,
            None,
            "a window drop alone is no proof of congestion"
        );
        assert_eq!(f.kbps(), 3000);
    }

    /// 30 frames a second for `secs` seconds, each acknowledged `delay(t)`
    /// after it went out, with nothing queued at the server; the tick runs
    /// every 0.5 s. Returns the flow.
    fn run(secs: f64, delay: impl Fn(f64, u32) -> f64) -> Flow {
        let mut f = flow();
        let mut acks: Vec<(f64, u32)> = Vec::new();
        let mut n = 0u32;
        let mut next_tick = TICK;
        let step = 1.0 / 30.0;
        let mut t = 0.0;
        while t < secs {
            acks.sort_by(|a, b| b.0.total_cmp(&a.0));
            while acks.last().is_some_and(|a| a.0 <= t) {
                let (_, seq) = acks.pop().unwrap();
                f.ack(t, seq, 0);
            }
            if t >= next_tick {
                f.tick(t);
                next_tick += TICK;
            }
            if f.holding() {
                f.note_held();
            } else if f.admit(t, n == 0) == Admit::Send {
                let seq = f.sent(t, 8000);
                acks.push((t + delay(t, n), seq));
            }
            n += 1;
            t += step;
        }
        f
    }

    /// Spread evenly over [0, 1): a small fixed sequence for the tests.
    fn noise(n: u32) -> f64 {
        f64::from(n.wrapping_mul(2_654_435_761) >> 8) / f64::from(1u32 << 24)
    }

    #[test]
    fn jittery_acks_without_a_queue_keep_the_bitrate() {
        // Wi-Fi through a tunnel: 30 ms at best, up to 150 ms, no queue.
        let f = run(20.0, |_, n| 0.03 + 0.12 * noise(n));
        assert_eq!(f.rate.downs, 0, "jitter alone is no congestion");
        assert!(f.kbps() > 3000, "calm acks step it up: {}", f.kbps());
    }

    #[test]
    fn a_queue_that_builds_on_a_jittery_path_still_steps_down() {
        // The same path, then a queue that grows by 100 ms a second.
        let f = run(16.0, |t, n| {
            0.03 + 0.12 * noise(n) + (t - 10.0).max(0.0) * 0.1
        });
        assert!(f.rate.downs > 0, "a growing queue is congestion");
    }

    #[test]
    fn the_thresholds_follow_the_jitter_between_a_floor_and_a_cap() {
        assert_eq!(margins(0.0), (0.025, 0.060), "a steady path: as before");
        let (rising, late) = margins(0.03);
        assert!((rising - 0.12).abs() < 1e-9 && (late - 0.24).abs() < 1e-9);
        assert_eq!(margins(1.0), (0.15, 0.30), "never looser than this");
        // Steady acks measure no jitter.
        let f = run(5.0, |_, _| 0.01);
        assert!(f.ack_jitter() < 1e-9, "{}", f.ack_jitter());
    }
}
