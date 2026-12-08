//! DOM `KeyboardEvent.code` to X keycode for a US keyboard.
//!
//! Xvfb's default keymap uses the evdev keycodes plus 8, so a key's X keycode
//! is its Linux input event code (`linux/input-event-codes.h`) plus 8.
//! Codes not in the table are dropped.

/// Offset between evdev codes and X keycodes.
const EVDEV_OFFSET: u8 = 8;

/// The evdev code of a DOM `code`, `None` when the table lacks it.
fn evdev(code: &str) -> Option<u8> {
    let n = match code {
        "Escape" => 1,
        "Digit1" => 2,
        "Digit2" => 3,
        "Digit3" => 4,
        "Digit4" => 5,
        "Digit5" => 6,
        "Digit6" => 7,
        "Digit7" => 8,
        "Digit8" => 9,
        "Digit9" => 10,
        "Digit0" => 11,
        "Minus" => 12,
        "Equal" => 13,
        "Backspace" => 14,
        "Tab" => 15,
        "KeyQ" => 16,
        "KeyW" => 17,
        "KeyE" => 18,
        "KeyR" => 19,
        "KeyT" => 20,
        "KeyY" => 21,
        "KeyU" => 22,
        "KeyI" => 23,
        "KeyO" => 24,
        "KeyP" => 25,
        "BracketLeft" => 26,
        "BracketRight" => 27,
        "Enter" => 28,
        "ControlLeft" => 29,
        "KeyA" => 30,
        "KeyS" => 31,
        "KeyD" => 32,
        "KeyF" => 33,
        "KeyG" => 34,
        "KeyH" => 35,
        "KeyJ" => 36,
        "KeyK" => 37,
        "KeyL" => 38,
        "Semicolon" => 39,
        "Quote" => 40,
        "Backquote" => 41,
        "ShiftLeft" => 42,
        "Backslash" => 43,
        "KeyZ" => 44,
        "KeyX" => 45,
        "KeyC" => 46,
        "KeyV" => 47,
        "KeyB" => 48,
        "KeyN" => 49,
        "KeyM" => 50,
        "Comma" => 51,
        "Period" => 52,
        "Slash" => 53,
        "ShiftRight" => 54,
        "NumpadMultiply" => 55,
        "AltLeft" => 56,
        "Space" => 57,
        "CapsLock" => 58,
        "F1" => 59,
        "F2" => 60,
        "F3" => 61,
        "F4" => 62,
        "F5" => 63,
        "F6" => 64,
        "F7" => 65,
        "F8" => 66,
        "F9" => 67,
        "F10" => 68,
        "NumLock" => 69,
        "ScrollLock" => 70,
        "Numpad7" => 71,
        "Numpad8" => 72,
        "Numpad9" => 73,
        "NumpadSubtract" => 74,
        "Numpad4" => 75,
        "Numpad5" => 76,
        "Numpad6" => 77,
        "NumpadAdd" => 78,
        "Numpad1" => 79,
        "Numpad2" => 80,
        "Numpad3" => 81,
        "Numpad0" => 82,
        "NumpadDecimal" => 83,
        "IntlBackslash" => 86,
        "F11" => 87,
        "F12" => 88,
        "IntlRo" => 89,
        "NumpadEnter" => 96,
        "ControlRight" => 97,
        "NumpadDivide" => 98,
        "PrintScreen" => 99,
        "AltRight" => 100,
        "Home" => 102,
        "ArrowUp" => 103,
        "PageUp" => 104,
        "ArrowLeft" => 105,
        "ArrowRight" => 106,
        "End" => 107,
        "ArrowDown" => 108,
        "PageDown" => 109,
        "Insert" => 110,
        "Delete" => 111,
        "NumpadEqual" => 117,
        "Pause" => 119,
        "IntlYen" => 124,
        "MetaLeft" | "OSLeft" => 125,
        "MetaRight" | "OSRight" => 126,
        "ContextMenu" => 127,
        "F13" => 183,
        "F14" => 184,
        "F15" => 185,
        "F16" => 186,
        "F17" => 187,
        "F18" => 188,
        "F19" => 189,
        "F20" => 190,
        "F21" => 191,
        "F22" => 192,
        "F23" => 193,
        "F24" => 194,
        _ => return None,
    };
    Some(n)
}

/// The X keycode of a DOM `code`.
pub fn keycode(code: &str) -> Option<u8> {
    evdev(code).map(|n| n + EVDEV_OFFSET)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_digits_and_punctuation_map_to_evdev_plus_8() {
        assert_eq!(keycode("KeyA"), Some(38));
        assert_eq!(keycode("KeyQ"), Some(24));
        assert_eq!(keycode("KeyM"), Some(58));
        assert_eq!(keycode("Digit1"), Some(10));
        assert_eq!(keycode("Digit0"), Some(19));
        for (code, x) in [
            ("Minus", 20),
            ("Equal", 21),
            ("BracketLeft", 34),
            ("BracketRight", 35),
            ("Backslash", 51),
            ("Semicolon", 47),
            ("Quote", 48),
            ("Backquote", 49),
            ("Comma", 59),
            ("Period", 60),
            ("Slash", 61),
            ("Space", 65),
        ] {
            assert_eq!(keycode(code), Some(x), "{code}");
        }
    }

    #[test]
    fn every_listed_code_maps() {
        let letters = ('A'..='Z').map(|c| format!("Key{c}"));
        let digits = (0..=9).map(|d| format!("Digit{d}"));
        let numpad = (0..=9).map(|d| format!("Numpad{d}"));
        let fkeys = (1..=24).map(|n| format!("F{n}"));
        let named = [
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "Insert",
            "Delete",
            "Enter",
            "Tab",
            "Backspace",
            "Escape",
            "Space",
            "ShiftLeft",
            "ShiftRight",
            "ControlLeft",
            "ControlRight",
            "AltLeft",
            "AltRight",
            "MetaLeft",
            "MetaRight",
            "CapsLock",
            "NumLock",
            "ScrollLock",
            "NumpadAdd",
            "NumpadSubtract",
            "NumpadMultiply",
            "NumpadDivide",
            "NumpadDecimal",
            "NumpadEnter",
            "ContextMenu",
            "PrintScreen",
            "Pause",
            "IntlBackslash",
            "Minus",
            "Equal",
            "BracketLeft",
            "BracketRight",
            "Backslash",
            "Semicolon",
            "Quote",
            "Backquote",
            "Comma",
            "Period",
            "Slash",
        ]
        .map(String::from);
        let mut seen = std::collections::HashSet::new();
        for code in letters
            .chain(digits)
            .chain(numpad)
            .chain(fkeys)
            .chain(named)
        {
            let x = keycode(&code).unwrap_or_else(|| panic!("{code} maps"));
            assert!((9..=255).contains(&x), "{code}");
            // Two codes never share a keycode (the aliases for Meta aside).
            assert!(seen.insert(x), "{code} repeats {x}");
        }
    }

    #[test]
    fn modifiers_arrows_and_the_numpad_have_their_evdev_places() {
        assert_eq!(keycode("ShiftLeft"), Some(50));
        assert_eq!(keycode("ShiftRight"), Some(62));
        assert_eq!(keycode("ControlLeft"), Some(37));
        assert_eq!(keycode("ControlRight"), Some(105));
        assert_eq!(keycode("AltLeft"), Some(64));
        assert_eq!(keycode("AltRight"), Some(108));
        assert_eq!(keycode("Enter"), Some(36));
        assert_eq!(keycode("Escape"), Some(9));
        assert_eq!(keycode("Backspace"), Some(22));
        assert_eq!(keycode("Tab"), Some(23));
        assert_eq!(keycode("ArrowLeft"), Some(113));
        assert_eq!(keycode("ArrowRight"), Some(114));
        assert_eq!(keycode("ArrowUp"), Some(111));
        assert_eq!(keycode("ArrowDown"), Some(116));
        assert_eq!(keycode("Delete"), Some(119));
        assert_eq!(keycode("F1"), Some(67));
        assert_eq!(keycode("F12"), Some(96));
        assert_eq!(keycode("Numpad5"), Some(84));
        assert_eq!(keycode("ContextMenu"), Some(135));
        assert_eq!(keycode("MetaLeft"), keycode("OSLeft"));
    }

    #[test]
    fn unknown_codes_drop() {
        for code in [
            "",
            "Unidentified",
            "KeyÄ",
            "Lang1",
            "BrowserBack",
            "keya",
            "Key",
            "F25",
        ] {
            assert_eq!(keycode(code), None, "{code}");
        }
    }
}
