//! The stream socket's framing and the W frame header (`PROTOCOL.md`,
//! "Stream socket" and "Video and input (W)").
//!
//! One message: `u32` big-endian length of the kind byte plus the payload,
//! the kind, the payload. A message is at most [`MESSAGE_CAP`] long.

use std::io;

/// The longest message (the kind byte and the payload).
pub const MESSAGE_CAP: usize = 8 * 1024 * 1024;
/// Kind 0: a JSON object (UTF-8).
pub const KIND_JSON: u8 = 0;
/// Kind 1: a video frame, exactly as the window gets it.
pub const KIND_VIDEO: u8 = 1;
/// Kind 2: an audio frame (one Opus packet), exactly as the window gets it.
pub const KIND_AUDIO: u8 = 2;
/// The W frame types: the header's first byte.
pub const TYPE_VIDEO: u8 = 1;
pub const TYPE_AUDIO: u8 = 3;
/// The frame header: `u8 type`, `u8 flags`, `u32 seq`, `f64 serverMs`.
pub const FRAME_HEADER: usize = 14;

/// A message the framing refuses; the connection ends.
#[derive(Debug, PartialEq, Eq)]
pub struct Oversize(pub usize);

impl std::fmt::Display for Oversize {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "a message of an odd size ({} bytes)", self.0)
    }
}

impl From<Oversize> for io::Error {
    fn from(error: Oversize) -> Self {
        io::Error::new(io::ErrorKind::InvalidData, error.to_string())
    }
}

/// Collects bytes from the socket and hands out whole messages.
#[derive(Debug, Default)]
pub struct Framer {
    buf: Vec<u8>,
}

impl Framer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next whole message as `(kind, payload)`, `Ok(None)` while more
    /// bytes are due. A length of 0 or over [`MESSAGE_CAP`] is an error,
    /// found as soon as the four length bytes are in.
    pub fn next(&mut self) -> Result<Option<(u8, Vec<u8>)>, Oversize> {
        if self.buf.len() < 4 {
            return Ok(None);
        }
        let size =
            u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) as usize;
        if size == 0 || size > MESSAGE_CAP {
            return Err(Oversize(size));
        }
        if self.buf.len() < 4 + size {
            return Ok(None);
        }
        let kind = self.buf[4];
        let payload = self.buf[5..4 + size].to_vec();
        self.buf.drain(..4 + size);
        Ok(Some((kind, payload)))
    }
}

/// A whole message ready to write. `None` when it would pass the cap.
pub fn encode(kind: u8, payload: &[u8]) -> Option<Vec<u8>> {
    let size = payload.len() + 1;
    if size > MESSAGE_CAP {
        return None;
    }
    let mut out = Vec::with_capacity(4 + size);
    out.extend_from_slice(&(size as u32).to_be_bytes());
    out.push(kind);
    out.extend_from_slice(payload);
    Some(out)
}

/// The 14 header bytes of a video frame.
pub fn video_header(key: bool, seq: u32, server_ms: f64) -> [u8; FRAME_HEADER] {
    header(TYPE_VIDEO, u8::from(key), seq, server_ms)
}

fn header(kind: u8, flags: u8, seq: u32, server_ms: f64) -> [u8; FRAME_HEADER] {
    let mut header = [0u8; FRAME_HEADER];
    header[0] = kind;
    header[1] = flags;
    header[2..6].copy_from_slice(&seq.to_be_bytes());
    header[6..14].copy_from_slice(&server_ms.to_be_bytes());
    header
}

/// A whole kind-1 message: length, kind, header, access unit. `None` when
/// the access unit is too long for the cap.
pub fn video_message(key: bool, seq: u32, server_ms: f64, data: &[u8]) -> Option<Vec<u8>> {
    message(KIND_VIDEO, &video_header(key, seq, server_ms), data)
}

/// A whole kind-2 message: length, kind, header (type 3, no flags), one Opus
/// packet.
pub fn audio_message(seq: u32, server_ms: f64, packet: &[u8]) -> Option<Vec<u8>> {
    message(KIND_AUDIO, &header(TYPE_AUDIO, 0, seq, server_ms), packet)
}

fn message(kind: u8, header: &[u8; FRAME_HEADER], data: &[u8]) -> Option<Vec<u8>> {
    let size = 1 + FRAME_HEADER + data.len();
    if size > MESSAGE_CAP {
        return None;
    }
    let mut out = Vec::with_capacity(4 + size);
    out.extend_from_slice(&(size as u32).to_be_bytes());
    out.push(kind);
    out.extend_from_slice(header);
    out.extend_from_slice(data);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_has_its_length_kind_and_payload() {
        let bytes = encode(KIND_JSON, b"{}").unwrap();
        assert_eq!(bytes, [0, 0, 0, 3, 0, b'{', b'}']);
        let mut framer = Framer::new();
        framer.push(&bytes);
        assert_eq!(framer.next().unwrap(), Some((KIND_JSON, b"{}".to_vec())));
        assert_eq!(framer.next().unwrap(), None);
    }

    #[test]
    fn partial_reads_wait_for_the_rest() {
        let bytes = encode(KIND_JSON, b"hello world").unwrap();
        let mut framer = Framer::new();
        for byte in &bytes[..bytes.len() - 1] {
            framer.push(&[*byte]);
            assert_eq!(framer.next().unwrap(), None);
        }
        framer.push(&bytes[bytes.len() - 1..]);
        assert_eq!(framer.next().unwrap().unwrap().1, b"hello world");
    }

    #[test]
    fn two_messages_in_one_read_come_out_in_order() {
        let mut bytes = encode(KIND_JSON, b"a").unwrap();
        bytes.extend(encode(KIND_VIDEO, b"bc").unwrap());
        let mut framer = Framer::new();
        framer.push(&bytes);
        assert_eq!(framer.next().unwrap(), Some((KIND_JSON, b"a".to_vec())));
        assert_eq!(framer.next().unwrap(), Some((KIND_VIDEO, b"bc".to_vec())));
        assert_eq!(framer.next().unwrap(), None);
    }

    #[test]
    fn the_cap_is_8_mib_and_zero_is_refused() {
        let mut framer = Framer::new();
        framer.push(&(MESSAGE_CAP as u32 + 1).to_be_bytes());
        assert_eq!(framer.next(), Err(Oversize(MESSAGE_CAP + 1)));
        let mut framer = Framer::new();
        framer.push(&0u32.to_be_bytes());
        assert_eq!(framer.next(), Err(Oversize(0)));
        // Exactly the cap is fine (checked once the bytes are in).
        let mut framer = Framer::new();
        framer.push(&(MESSAGE_CAP as u32).to_be_bytes());
        assert_eq!(framer.next(), Ok(None));
        assert!(encode(KIND_JSON, &vec![0; MESSAGE_CAP]).is_none());
        assert!(encode(KIND_JSON, &vec![0; MESSAGE_CAP - 1]).is_some());
    }

    #[test]
    fn the_frame_header_is_14_big_endian_bytes() {
        let header = video_header(true, 0x0102_0304, 1234.5);
        assert_eq!(header.len(), 14);
        assert_eq!(&header[..6], [1, 1, 1, 2, 3, 4]);
        assert_eq!(f64::from_be_bytes(header[6..].try_into().unwrap()), 1234.5);
        assert_eq!(video_header(false, 0, 0.0)[1], 0);
    }

    #[test]
    fn a_video_message_carries_header_and_data() {
        let message = video_message(false, 7, 2.0, &[9, 9, 9]).unwrap();
        assert_eq!(
            u32::from_be_bytes(message[..4].try_into().unwrap()) as usize,
            1 + 14 + 3
        );
        assert_eq!(message[4], KIND_VIDEO);
        assert_eq!(&message[5..7], [1, 0]);
        assert_eq!(&message[message.len() - 3..], [9, 9, 9]);
        assert!(video_message(true, 0, 0.0, &vec![0; MESSAGE_CAP]).is_none());
    }

    #[test]
    fn an_audio_message_is_kind_2_with_a_type_3_header() {
        let message = audio_message(5, 3.5, &[7, 7]).unwrap();
        assert_eq!(
            u32::from_be_bytes(message[..4].try_into().unwrap()) as usize,
            1 + 14 + 2
        );
        assert_eq!(message[4], KIND_AUDIO);
        assert_eq!(&message[5..11], [3, 0, 0, 0, 0, 5]);
        assert_eq!(f64::from_be_bytes(message[11..19].try_into().unwrap()), 3.5);
        assert_eq!(&message[19..], [7, 7]);
    }
}
