//! MDict v2 public index framing (flag 2). No registration keys or protected records.
//! RIPEMD-128 of the fixed eight-byte checksum frame.
use anyhow::{Result, ensure};
fn checksum(frame: [u8; 8]) -> [u8; 16] {
    let mut x = [0u32; 16];
    x[0] = u32::from_le_bytes(frame[..4].try_into().unwrap());
    x[1] = u32::from_le_bytes(frame[4..].try_into().unwrap());
    x[2] = 128;
    x[14] = 64;
    let initial = [0x67452301u32, 0xefcdab89, 0x98badcfe, 0x10325476];
    let lane = |right: bool| {
        let order = if right {
            [
                [5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12],
                [6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2],
                [15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13],
                [8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14],
            ]
        } else {
            [
                [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
                [7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8],
                [3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12],
                [1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2],
            ]
        };
        let shift = if right {
            [
                [8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6],
                [9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11],
                [9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5],
                [15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8],
            ]
        } else {
            [
                [11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8],
                [7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12],
                [11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5],
                [11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12],
            ]
        };
        let k = if right {
            [0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0]
        } else {
            [0, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc]
        };
        let mut v = initial;
        for r in 0..4 {
            for i in 0..16 {
                let [a, b, c, d] = v;
                let f = match if right { 3 - r } else { r } {
                    0 => b ^ c ^ d,
                    1 => (b & c) | (!b & d),
                    2 => (b | !c) ^ d,
                    _ => (b & d) | (c & !d),
                };
                v = [
                    d,
                    a.wrapping_add(f)
                        .wrapping_add(x[order[r][i]])
                        .wrapping_add(k[r])
                        .rotate_left(shift[r][i]),
                    b,
                    c,
                ];
            }
        }
        v
    };
    let l = lane(false);
    let r = lane(true);
    let mut out = [0; 16];
    for i in 0..4 {
        let value = initial[(i + 1) % 4]
            .wrapping_add(l[(i + 2) % 4])
            .wrapping_add(r[(i + 3) % 4]);
        out[i * 4..i * 4 + 4].copy_from_slice(&value.to_le_bytes());
    }
    out
}
pub(super) fn restore(info: &mut [u8]) -> Result<()> {
    ensure!(info.len() >= 8, "bad_key_index");
    let mut frame = [0; 8];
    frame[..4].copy_from_slice(&info[4..8]);
    frame[4..].copy_from_slice(&0x3695u32.to_le_bytes());
    let mask = checksum(frame);
    let mut previous = 0x36;
    for (i, v) in info[8..].iter_mut().enumerate() {
        let original = *v;
        *v = original.rotate_left(4) ^ previous ^ (i as u8) ^ mask[i % 16];
        previous = original;
    }
    Ok(())
}
