//! Input events from the window, turned into XTest operations.
//!
//! `Translator` is pure: it clamps coordinates, maps DOM codes and buttons,
//! accumulates wheel pixels into clicks and tracks what is held, so `release`
//! can let go of everything. The X connection runs the [`Op`]s (`xconn.rs`).

use crate::keys;
use serde::Deserialize;
use std::collections::BTreeSet;

/// A wheel click scrolls Chrome by this many pixels on X11 (its
/// `kWheelScrollOffset`), so a pixel delta from the window becomes about the
/// same distance on the page.
pub const PIXELS_PER_CLICK: f64 = 53.0;
/// At most this many clicks per event.
pub const MAX_CLICKS: i64 = 40;
/// A pause this long (ms) forgets the part of a click not yet reached.
pub const WHEEL_IDLE_MS: f64 = 1000.0;

/// One input event, as the window sends it (`kind` picks the variant).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum InputEvent {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: u8,
        down: bool,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
    },
    Wheel {
        #[serde(default)]
        dx: f64,
        #[serde(default)]
        dy: f64,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
    },
    Key {
        code: String,
        down: bool,
    },
    Release,
}

impl InputEvent {
    /// Whether the page shows something for it soon: a press, a click or a
    /// wheel turn (the stats time how long that takes).
    pub fn shows(&self) -> bool {
        matches!(
            self,
            Self::Button { down: true, .. } | Self::Wheel { .. } | Self::Key { down: true, .. }
        )
    }
}

/// One XTest operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    Motion { x: i16, y: i16 },
    Button { detail: u8, press: bool },
    Key { keycode: u8, press: bool },
}

/// The window's button numbers (0 left, 1 middle, 2 right, 3 back, 4
/// forward) in X's.
pub fn x_button(button: u8) -> Option<u8> {
    match button {
        0 => Some(1),
        1 => Some(2),
        2 => Some(3),
        3 => Some(8),
        4 => Some(9),
        _ => None,
    }
}

/// Pixel deltas of one axis, kept until they make a click.
#[derive(Debug, Default)]
pub struct WheelAccum {
    acc: f64,
    last_ms: f64,
}

impl WheelAccum {
    /// Adds `delta` pixels; returns the clicks now due (negative: the other
    /// way). A residual under half a click waits for more.
    pub fn push(&mut self, delta: f64, now_ms: f64) -> i64 {
        if !delta.is_finite() {
            return 0;
        }
        if now_ms - self.last_ms > WHEEL_IDLE_MS {
            self.acc = 0.0;
        }
        self.last_ms = now_ms;
        self.acc += delta.clamp(-1e6, 1e6);
        let clicks = (self.acc / PIXELS_PER_CLICK).round() as i64;
        self.acc -= clicks as f64 * PIXELS_PER_CLICK;
        clicks.clamp(-MAX_CLICKS, MAX_CLICKS)
    }

    pub fn clear(&mut self) {
        self.acc = 0.0;
    }
}

pub struct Translator {
    width: u16,
    height: u16,
    keys: BTreeSet<u8>,
    buttons: BTreeSet<u8>,
    wheel_x: WheelAccum,
    wheel_y: WheelAccum,
}

impl Translator {
    pub fn new(width: u16, height: u16) -> Self {
        Self {
            width,
            height,
            keys: BTreeSet::new(),
            buttons: BTreeSet::new(),
            wheel_x: WheelAccum::default(),
            wheel_y: WheelAccum::default(),
        }
    }

    fn clamp(&self, x: f64, y: f64) -> Op {
        let cx = x.clamp(0.0, f64::from(self.width.saturating_sub(1))) as i16;
        let cy = y.clamp(0.0, f64::from(self.height.saturating_sub(1))) as i16;
        Op::Motion { x: cx, y: cy }
    }

    fn pointer(&self, x: Option<f64>, y: Option<f64>, ops: &mut Vec<Op>) {
        if let (Some(x), Some(y)) = (x, y) {
            ops.push(self.clamp(x, y));
        }
    }

    /// The operations for `event`; `now_ms` is a monotonic clock.
    pub fn translate(&mut self, event: &InputEvent, now_ms: f64) -> Vec<Op> {
        let mut ops = Vec::new();
        match event {
            InputEvent::Move { x, y } => ops.push(self.clamp(*x, *y)),
            InputEvent::Button { button, down, x, y } => {
                if let Some(detail) = x_button(*button) {
                    self.pointer(*x, *y, &mut ops);
                    if *down {
                        self.buttons.insert(detail);
                    } else {
                        self.buttons.remove(&detail);
                    }
                    ops.push(Op::Button {
                        detail,
                        press: *down,
                    });
                }
            }
            InputEvent::Wheel { dx, dy, x, y } => {
                self.pointer(*x, *y, &mut ops);
                // Down is button 5, up 4; right is 7, left 6.
                for (clicks, minus, plus) in [
                    (self.wheel_y.push(*dy, now_ms), 4u8, 5u8),
                    (self.wheel_x.push(*dx, now_ms), 6, 7),
                ] {
                    let detail = if clicks > 0 { plus } else { minus };
                    for _ in 0..clicks.unsigned_abs() {
                        ops.push(Op::Button {
                            detail,
                            press: true,
                        });
                        ops.push(Op::Button {
                            detail,
                            press: false,
                        });
                    }
                }
            }
            InputEvent::Key { code, down } => {
                if let Some(keycode) = keys::keycode(code) {
                    if *down {
                        self.keys.insert(keycode);
                    } else {
                        self.keys.remove(&keycode);
                    }
                    ops.push(Op::Key {
                        keycode,
                        press: *down,
                    });
                }
            }
            InputEvent::Release => ops.extend(self.release_all()),
        }
        ops
    }

    /// Ctrl+V for a paste. Control is pressed and let go here unless a
    /// Control key is already held (a PC's Ctrl+V; a Mac's Cmd+V sends no
    /// key). Other held keys stay: Shift gives Ctrl+Shift+V.
    pub fn paste(&mut self, now_ms: f64) -> Vec<Op> {
        let held = ["ControlLeft", "ControlRight"]
            .iter()
            .filter_map(|code| keys::keycode(code))
            .any(|keycode| self.keys.contains(&keycode));
        let key = |code: &str, down: bool| InputEvent::Key {
            code: code.to_string(),
            down,
        };
        let mut events = Vec::new();
        if !held {
            events.push(key("ControlLeft", true));
        }
        events.push(key("KeyV", true));
        events.push(key("KeyV", false));
        if !held {
            events.push(key("ControlLeft", false));
        }
        events
            .iter()
            .flat_map(|event| self.translate(event, now_ms))
            .collect()
    }

    /// Lets go of every key and button held.
    pub fn release_all(&mut self) -> Vec<Op> {
        self.wheel_x.clear();
        self.wheel_y.clear();
        let keys = std::mem::take(&mut self.keys);
        let buttons = std::mem::take(&mut self.buttons);
        keys.into_iter()
            .map(|keycode| Op::Key {
                keycode,
                press: false,
            })
            .chain(buttons.into_iter().map(|detail| Op::Button {
                detail,
                press: false,
            }))
            .collect()
    }

    #[cfg(test)]
    pub fn held(&self) -> (usize, usize) {
        (self.keys.len(), self.buttons.len())
    }
}

/// An `input` message's event; `None` for anything the window should not
/// send (an odd kind, a button out of range, a missing field).
pub fn parse(value: &serde_json::Value) -> Option<InputEvent> {
    serde_json::from_value(value.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn translator() -> Translator {
        Translator::new(1280, 720)
    }

    #[test]
    fn a_paste_presses_control_only_when_none_is_held() {
        let (ctrl, v) = (
            keys::keycode("ControlLeft").unwrap(),
            keys::keycode("KeyV").unwrap(),
        );
        let key = |keycode, press| Op::Key { keycode, press };
        let mut t = translator();
        assert_eq!(
            t.paste(0.0),
            vec![
                key(ctrl, true),
                key(v, true),
                key(v, false),
                key(ctrl, false)
            ]
        );
        assert_eq!(t.held(), (0, 0));
        // A PC's Ctrl+V: Control is already down and stays down.
        t.translate(
            &InputEvent::Key {
                code: "ControlLeft".into(),
                down: true,
            },
            0.0,
        );
        assert_eq!(t.paste(0.0), vec![key(v, true), key(v, false)]);
        assert_eq!(t.held(), (1, 0));
    }

    fn ev(value: serde_json::Value) -> InputEvent {
        parse(&value).unwrap_or_else(|| panic!("parses: {value}"))
    }

    #[test]
    fn moves_are_clamped_to_the_screen() {
        let mut t = translator();
        let m = |t: &mut Translator, x: f64, y: f64| {
            t.translate(&ev(json!({"type":"input","kind":"move","x":x,"y":y})), 0.0)
        };
        assert_eq!(m(&mut t, 10.4, 20.0), [Op::Motion { x: 10, y: 20 }]);
        assert_eq!(m(&mut t, -5.0, 9999.0), [Op::Motion { x: 0, y: 719 }]);
        assert_eq!(m(&mut t, 5000.0, -1e12), [Op::Motion { x: 1279, y: 0 }]);
        assert_eq!(
            m(&mut t, f64::MAX, f64::MIN),
            [Op::Motion { x: 1279, y: 0 }]
        );
    }

    #[test]
    fn buttons_map_to_x_numbers_and_move_first() {
        let mut t = translator();
        for (button, detail) in [(0, 1), (1, 2), (2, 3), (3, 8), (4, 9)] {
            let ops = t.translate(
                &ev(json!({"kind":"button","button":button,"down":true,"x":5,"y":6})),
                0.0,
            );
            assert_eq!(
                ops,
                [
                    Op::Motion { x: 5, y: 6 },
                    Op::Button {
                        detail,
                        press: true
                    }
                ]
            );
            let ops = t.translate(
                &ev(json!({"kind":"button","button":button,"down":false})),
                0.0,
            );
            assert_eq!(
                ops,
                [Op::Button {
                    detail,
                    press: false
                }]
            );
        }
        assert!(parse(&json!({"kind":"button","button":7,"down":true})).is_some());
        assert!(
            t.translate(&ev(json!({"kind":"button","button":7,"down":true})), 0.0)
                .is_empty()
        );
        assert_eq!(t.held(), (0, 0));
    }

    #[test]
    fn keys_go_by_code_and_unknown_codes_drop() {
        let mut t = translator();
        assert_eq!(
            t.translate(&ev(json!({"kind":"key","code":"KeyA","down":true})), 0.0),
            [Op::Key {
                keycode: 38,
                press: true
            }]
        );
        assert_eq!(t.held(), (1, 0));
        assert_eq!(
            t.translate(&ev(json!({"kind":"key","code":"KeyA","down":false})), 0.0),
            [Op::Key {
                keycode: 38,
                press: false
            }]
        );
        assert_eq!(t.held(), (0, 0));
        assert!(
            t.translate(&ev(json!({"kind":"key","code":"Lang5","down":true})), 0.0)
                .is_empty()
        );
        assert_eq!(t.held(), (0, 0));
    }

    #[test]
    fn release_lets_go_of_every_key_and_button() {
        let mut t = translator();
        for code in ["ControlLeft", "KeyC", "ShiftRight"] {
            t.translate(&ev(json!({"kind":"key","code":code,"down":true})), 0.0);
        }
        t.translate(&ev(json!({"kind":"button","button":0,"down":true})), 0.0);
        t.translate(&ev(json!({"kind":"button","button":2,"down":true})), 0.0);
        t.translate(&ev(json!({"kind":"key","code":"KeyC","down":false})), 0.0);
        assert_eq!(t.held(), (2, 2));
        let ops = t.translate(&ev(json!({"kind":"release"})), 0.0);
        assert_eq!(ops.len(), 4);
        assert!(ops.contains(&Op::Key {
            keycode: 37,
            press: false
        }));
        assert!(ops.contains(&Op::Key {
            keycode: 62,
            press: false
        }));
        assert!(ops.contains(&Op::Button {
            detail: 1,
            press: false
        }));
        assert!(ops.contains(&Op::Button {
            detail: 3,
            press: false
        }));
        assert!(ops.iter().all(|op| matches!(
            op,
            Op::Key { press: false, .. } | Op::Button { press: false, .. }
        )));
        assert_eq!(t.held(), (0, 0));
        assert!(t.translate(&ev(json!({"kind":"release"})), 0.0).is_empty());
    }

    #[test]
    fn a_mouse_notch_makes_one_click_and_a_trackpad_adds_up() {
        let mut w = WheelAccum::default();
        assert_eq!(w.push(100.0, 10.0), 2, "100 px is ~2 clicks of 53");
        let mut w = WheelAccum::default();
        assert_eq!(w.push(53.0, 10.0), 1);
        let mut w = WheelAccum::default();
        let mut total = 0;
        for i in 0..60 {
            total += w.push(3.0, 10.0 + f64::from(i));
        }
        assert_eq!(total, 3, "180 px is 3 clicks");
        assert_eq!(
            WheelAccum::default().push(10.0, 1.0),
            0,
            "a small start waits for more"
        );
    }

    #[test]
    fn wheel_direction_reversal_cancels_and_idle_forgets() {
        let mut w = WheelAccum::default();
        assert_eq!(w.push(30.0, 10.0), 1, "30 px rounds up to a click");
        let mut w = WheelAccum::default();
        assert_eq!(w.push(20.0, 10.0), 0);
        assert_eq!(w.push(-20.0, 20.0), 0, "back to nothing");
        assert_eq!(w.push(20.0, 30.0), 0);
        assert_eq!(
            w.push(20.0, 5000.0),
            0,
            "a second later the 20 px before are forgotten"
        );
        assert_eq!(w.push(f64::NAN, 5001.0), 0);
        assert_eq!(WheelAccum::default().push(-200.0, 1.0), -4);
    }

    #[test]
    fn the_wheel_clicks_buttons_4_to_7() {
        let mut t = translator();
        let ops = t.translate(
            &ev(json!({"kind":"wheel","dx":0,"dy":106,"x":3,"y":4})),
            10.0,
        );
        assert_eq!(
            ops,
            [
                Op::Motion { x: 3, y: 4 },
                Op::Button {
                    detail: 5,
                    press: true
                },
                Op::Button {
                    detail: 5,
                    press: false
                },
                Op::Button {
                    detail: 5,
                    press: true
                },
                Op::Button {
                    detail: 5,
                    press: false
                },
            ]
        );
        let ops = t.translate(&ev(json!({"kind":"wheel","dy":-53})), 20.0);
        assert_eq!(
            ops,
            [
                Op::Button {
                    detail: 4,
                    press: true
                },
                Op::Button {
                    detail: 4,
                    press: false
                }
            ]
        );
        let ops = t.translate(&ev(json!({"kind":"wheel","dx":53,"dy":0})), 30.0);
        assert_eq!(
            ops,
            [
                Op::Button {
                    detail: 7,
                    press: true
                },
                Op::Button {
                    detail: 7,
                    press: false
                }
            ]
        );
        let ops = t.translate(&ev(json!({"kind":"wheel","dx":-53})), 40.0);
        assert_eq!(
            ops,
            [
                Op::Button {
                    detail: 6,
                    press: true
                },
                Op::Button {
                    detail: 6,
                    press: false
                }
            ]
        );
        // A huge delta is capped.
        let ops = t.translate(&ev(json!({"kind":"wheel","dy":1e9})), 50.0);
        assert_eq!(ops.len(), 2 * MAX_CLICKS as usize);
    }

    #[test]
    fn odd_input_is_refused() {
        for bad in [
            json!({"kind":"move","x":"a","y":1}),
            json!({"kind":"move","x":1}),
            json!({"kind":"teleport"}),
            json!({"kind":"key","code":5,"down":true}),
            json!({"kind":"button","button":300,"down":true}),
            json!({"kind":"button","button":-1,"down":true}),
            json!({"x":1,"y":2}),
            json!(5),
        ] {
            assert_eq!(parse(&bad), None, "{bad}");
        }
    }
}
