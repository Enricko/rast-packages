//! H.264 SPS rewrite: adds the VUI `bitstream_restriction` with
//! `max_num_reorder_frames = 0` when an encoder leaves it out
//! (`docs/BROWSER-DESIGN.md` §2.5).
//!
//! Without it, hardware decoders (VideoToolbox on macOS) hold up to
//! `max_dpb_frames` frames before the first output. NVENC writes no
//! `bitstream_restriction`; x264 does. Only baseline, main and extended
//! profiles are rewritten (the profiles the stream program asks for); any
//! SPS the parser does not understand is left as it is.

struct Bits<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Bits<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn u(&mut self, n: usize) -> Option<u64> {
        let mut value = 0u64;
        for _ in 0..n {
            let byte = *self.bytes.get(self.pos >> 3)?;
            value = (value << 1) | u64::from((byte >> (7 - (self.pos & 7))) & 1);
            self.pos += 1;
        }
        Some(value)
    }

    fn ue(&mut self) -> Option<u64> {
        let mut zeros = 0usize;
        while self.u(1)? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u64 << zeros) - 1 + self.u(zeros)?)
    }

    fn se(&mut self) -> Option<i64> {
        let k = self.ue()? as i64;
        Some(if k & 1 == 1 { (k + 1) / 2 } else { -(k / 2) })
    }
}

#[derive(Default)]
struct Writer {
    bits: Vec<bool>,
}

impl Writer {
    fn copy_from(&mut self, bytes: &[u8], count: usize) {
        for i in 0..count {
            self.bits.push((bytes[i >> 3] >> (7 - (i & 7))) & 1 == 1);
        }
    }

    fn bit(&mut self, value: bool) {
        self.bits.push(value);
    }

    fn ue(&mut self, value: u64) {
        let v = value + 1;
        let n = 64 - v.leading_zeros() as usize;
        for _ in 0..n - 1 {
            self.bits.push(false);
        }
        for i in (0..n).rev() {
            self.bits.push((v >> i) & 1 == 1);
        }
    }

    fn finish(mut self) -> Vec<u8> {
        while !self.bits.len().is_multiple_of(8) {
            self.bits.push(false);
        }
        self.bits
            .chunks(8)
            .map(|c| c.iter().fold(0u8, |acc, b| (acc << 1) | u8::from(*b)))
            .collect()
    }
}

/// Removes emulation prevention bytes (`00 00 03` becomes `00 00`).
pub fn unescape(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &x in nal {
        if zeros >= 2 && x == 3 {
            zeros = 0;
            continue;
        }
        out.push(x);
        zeros = if x == 0 { zeros + 1 } else { 0 };
    }
    out
}

/// Adds emulation prevention bytes.
pub fn escape(rbsp: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rbsp.len() + 4);
    let mut zeros = 0;
    for &x in rbsp {
        if zeros >= 2 && x <= 3 {
            out.push(3);
            zeros = 0;
        }
        out.push(x);
        zeros = if x == 0 { zeros + 1 } else { 0 };
    }
    out
}

/// What the parser found in an SPS.
#[derive(Debug, PartialEq, Eq)]
pub struct Found {
    /// Bit position of `bitstream_restriction_flag` in the RBSP.
    pub flag_pos: usize,
    pub has_restriction: bool,
    pub num_ref_frames: u64,
    /// `max_num_reorder_frames` when the restriction is there.
    pub reorder: Option<u64>,
}

/// Reads an RBSP (the SPS after its NAL header byte, unescaped) up to the
/// restriction flag. `None` for an SPS without VUI, another profile or
/// anything cut short.
pub fn parse(rbsp: &[u8]) -> Option<Found> {
    let mut r = Bits::new(rbsp);
    let profile = r.u(8)?;
    r.u(16)?;
    r.ue()?;
    if !matches!(profile, 66 | 77 | 88) {
        return None;
    }
    r.ue()?; // log2_max_frame_num_minus4
    match r.ue()? {
        0 => {
            r.ue()?;
        }
        1 => {
            r.u(1)?;
            r.se()?;
            r.se()?;
            for _ in 0..r.ue()?.min(255) {
                r.se()?;
            }
        }
        _ => {}
    }
    let num_ref_frames = r.ue()?;
    r.u(1)?; // gaps_in_frame_num_value_allowed_flag
    r.ue()?;
    r.ue()?;
    if r.u(1)? == 0 {
        r.u(1)?; // mb_adaptive_frame_field_flag
    }
    r.u(1)?; // direct_8x8_inference_flag
    if r.u(1)? == 1 {
        for _ in 0..4 {
            r.ue()?;
        }
    }
    if r.u(1)? == 0 {
        return None; // no VUI
    }
    if r.u(1)? == 1 && r.u(8)? == 255 {
        r.u(32)?; // aspect_ratio_idc = Extended_SAR
    }
    if r.u(1)? == 1 {
        r.u(1)?;
    }
    if r.u(1)? == 1 {
        r.u(4)?;
        if r.u(1)? == 1 {
            r.u(24)?;
        }
    }
    if r.u(1)? == 1 {
        r.ue()?;
        r.ue()?;
    }
    if r.u(1)? == 1 {
        r.u(65)?; // timing info: 32 + 32 + 1 bits
    }
    let hrd = |r: &mut Bits| -> Option<()> {
        let count = r.ue()? + 1;
        if count > 32 {
            return None;
        }
        r.u(8)?;
        for _ in 0..count {
            r.ue()?;
            r.ue()?;
            r.u(1)?;
        }
        r.u(20)?;
        Some(())
    };
    let nal_hrd = r.u(1)? == 1;
    if nal_hrd {
        hrd(&mut r)?;
    }
    let vcl_hrd = r.u(1)? == 1;
    if vcl_hrd {
        hrd(&mut r)?;
    }
    if nal_hrd || vcl_hrd {
        r.u(1)?; // low_delay_hrd_flag
    }
    r.u(1)?; // pic_struct_present_flag
    let flag_pos = r.pos;
    if r.u(1)? == 0 {
        return Some(Found {
            flag_pos,
            has_restriction: false,
            num_ref_frames,
            reorder: None,
        });
    }
    r.u(1)?;
    r.ue()?;
    r.ue()?;
    r.ue()?;
    r.ue()?;
    let reorder = r.ue()?;
    Some(Found {
        flag_pos,
        has_restriction: true,
        num_ref_frames,
        reorder: Some(reorder),
    })
}

/// One SPS NAL unit without its start code. Returns the NAL with the
/// restriction added, or `None` when it needs no change or is not understood.
pub fn add_restriction(nal: &[u8]) -> Option<Vec<u8>> {
    let header = *nal.first()?;
    if header & 0x1F != 7 {
        return None;
    }
    let rbsp = unescape(&nal[1..]);
    let found = parse(&rbsp)?;
    if found.has_restriction {
        return None;
    }
    let mut w = Writer::default();
    w.copy_from(&rbsp, found.flag_pos);
    w.bit(true); // bitstream_restriction_flag
    w.bit(true); // motion_vectors_over_pic_boundaries_flag
    w.ue(2); // max_bytes_per_pic_denom
    w.ue(1); // max_bits_per_mb_denom
    w.ue(16); // log2_max_mv_length_horizontal
    w.ue(16); // log2_max_mv_length_vertical
    w.ue(0); // max_num_reorder_frames
    w.ue(found.num_ref_frames.max(1)); // max_dec_frame_buffering
    w.bit(true); // rbsp_stop_one_bit
    let mut out = vec![header];
    out.extend(escape(&w.finish()));
    Some(out)
}

/// An Annex-B access unit: when an SPS sits in its first 512 bytes, it is
/// rewritten with [`add_restriction`]; the PPS and the slices stay as they are.
pub fn fix_access_unit(data: Vec<u8>) -> Vec<u8> {
    let head = &data[..data.len().min(512)];
    let mut from = 0;
    while let Some(i) = find_start(head, from) {
        let start = i + 3;
        if start < head.len() && head[start] & 0x1F == 7 {
            let mut end = find_start(&data, start).unwrap_or(data.len());
            // A 4-byte start code's leading zero belongs to the next NAL.
            while end > start && data[end - 1] == 0 {
                end -= 1;
            }
            return match add_restriction(&data[start..end]) {
                Some(new) => {
                    let mut out = Vec::with_capacity(data.len() + 8);
                    out.extend_from_slice(&data[..start]);
                    out.extend_from_slice(&new);
                    out.extend_from_slice(&data[end..]);
                    out
                }
                None => data,
            };
        }
        from = start;
    }
    data
}

fn find_start(data: &[u8], from: usize) -> Option<usize> {
    data.get(from..)?
        .windows(3)
        .position(|w| w == [0, 0, 1])
        .map(|p| p + from)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A baseline SPS (1280x720) with a VUI; `restriction` decides whether
    /// it carries a bitstream_restriction (reorder 0, dpb 1).
    fn sample_sps(restriction: bool) -> Vec<u8> {
        let mut w = Writer::default();
        for bits in [66u64, 0xC0, 31] {
            for i in (0..8).rev() {
                w.bit((bits >> i) & 1 == 1);
            }
        }
        w.ue(0); // sps id
        w.ue(0); // log2_max_frame_num_minus4
        w.ue(2); // pic_order_cnt_type
        w.ue(1); // max_num_ref_frames
        w.bit(false); // gaps
        w.ue(79); // width in MBs - 1
        w.ue(44); // height in map units - 1
        w.bit(true); // frame_mbs_only
        w.bit(true); // direct_8x8
        w.bit(false); // no cropping
        w.bit(true); // VUI present
        w.bit(false); // aspect ratio
        w.bit(false); // overscan
        w.bit(false); // video signal type
        w.bit(false); // chroma loc
        w.bit(true); // timing info present
        for i in (0..32).rev() {
            w.bit((1000u64 >> i) & 1 == 1);
        }
        for i in (0..32).rev() {
            w.bit((60u64 >> i) & 1 == 1);
        }
        w.bit(true); // fixed frame rate
        w.bit(false); // nal hrd
        w.bit(false); // vcl hrd
        w.bit(false); // pic_struct_present
        if restriction {
            w.bit(true);
            w.bit(true);
            w.ue(2);
            w.ue(1);
            w.ue(16);
            w.ue(16);
            w.ue(0);
            w.ue(1);
        } else {
            w.bit(false);
        }
        w.bit(true); // stop bit
        let mut nal = vec![0x67];
        nal.extend(escape(&w.finish()));
        nal
    }

    #[test]
    fn an_sps_without_restriction_gains_it() {
        let nal = sample_sps(false);
        let rbsp = unescape(&nal[1..]);
        let before = parse(&rbsp).unwrap();
        assert!(!before.has_restriction);
        let new = add_restriction(&nal).expect("rewritten");
        assert_eq!(new[0], 0x67);
        let after = parse(&unescape(&new[1..])).unwrap();
        assert!(after.has_restriction);
        assert_eq!(after.reorder, Some(0));
        assert_eq!(after.num_ref_frames, 1);
        // Everything before the flag is the same bits.
        assert_eq!(
            &rbsp[..before.flag_pos / 8],
            &unescape(&new[1..])[..before.flag_pos / 8]
        );
    }

    #[test]
    fn an_sps_with_restriction_is_unchanged() {
        let nal = sample_sps(true);
        let found = parse(&unescape(&nal[1..])).unwrap();
        assert!(found.has_restriction);
        assert_eq!(found.reorder, Some(0));
        assert_eq!(add_restriction(&nal), None);
    }

    #[test]
    fn emulation_prevention_bytes_round_trip() {
        assert_eq!(unescape(&[0, 0, 3, 1, 5]), [0, 0, 1, 5]);
        assert_eq!(escape(&[0, 0, 1, 5]), [0, 0, 3, 1, 5]);
        assert_eq!(escape(&[0, 0, 0, 0]), [0, 0, 3, 0, 0]);
        assert_eq!(
            unescape(&escape(&[0, 0, 0, 0, 2, 0, 0, 3])),
            [0, 0, 0, 0, 2, 0, 0, 3]
        );
        // A rewritten SPS never holds 00 00 0x with x <= 3 unescaped.
        let new = add_restriction(&sample_sps(false)).unwrap();
        assert!(!new.windows(3).any(|w| w[0] == 0 && w[1] == 0 && w[2] <= 2));
    }

    #[test]
    fn an_escaped_sps_is_read_through_its_escapes() {
        // A tiny picture size makes zero runs in the SPS bytes.
        let mut nal = sample_sps(false);
        let rbsp = unescape(&nal[1..]);
        nal = [vec![0x67], escape(&rbsp)].concat();
        assert!(add_restriction(&nal).is_some());
    }

    #[test]
    fn an_access_unit_changes_only_in_its_sps() {
        let sps = sample_sps(false);
        let pps = [0x68, 0xCE, 0x3C, 0x80];
        let idr = [0x65, 0x88, 0x84, 0x00, 0x10, 0xFF];
        let mut au = vec![0, 0, 0, 1];
        au.extend(&sps);
        au.extend([0, 0, 0, 1]);
        au.extend(pps);
        au.extend([0, 0, 1]);
        au.extend(idr);
        let fixed = fix_access_unit(au.clone());
        assert_ne!(fixed, au);
        let new_sps = add_restriction(&sps).unwrap();
        let mut want = vec![0, 0, 0, 1];
        want.extend(&new_sps);
        want.extend([0, 0, 0, 1]);
        want.extend(pps);
        want.extend([0, 0, 1]);
        want.extend(idr);
        assert_eq!(fixed, want);
        // A fixed access unit stays as it is.
        assert_eq!(fix_access_unit(fixed.clone()), fixed);
    }

    #[test]
    fn units_without_an_sps_and_odd_data_pass_through() {
        let p = vec![0, 0, 0, 1, 0x41, 1, 2, 3];
        assert_eq!(fix_access_unit(p.clone()), p);
        assert_eq!(fix_access_unit(Vec::new()), Vec::<u8>::new());
        let junk = vec![0, 0, 1, 0x67, 0xFF];
        assert_eq!(fix_access_unit(junk.clone()), junk);
        assert_eq!(add_restriction(&[0x68, 1]), None);
        assert_eq!(add_restriction(&[]), None);
    }

    #[test]
    fn exp_golomb_writes_what_it_reads() {
        for v in [0u64, 1, 2, 3, 7, 16, 255, 100_000] {
            let mut w = Writer::default();
            w.ue(v);
            w.bit(true);
            let bytes = w.finish();
            assert_eq!(Bits::new(&bytes).ue(), Some(v));
        }
        assert_eq!(Bits::new(&[0, 0, 0, 0, 0]).ue(), None);
    }
}
