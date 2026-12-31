//! The client package has no direct encoding_rs dependency.
use std::sync::LazyLock;
static GBK: LazyLock<Vec<char>> = LazyLock::new(|| include!("gbk_table.rs").chars().collect());
static BIG5: LazyLock<Vec<char>> = LazyLock::new(|| include!("big5_table.rs").chars().collect());
const RANGES: &[(u32, u32)] = include!("gb18030_ranges.rs");
pub(super) fn decode(mut data: &[u8], big5: bool) -> String {
    let mut text = String::new();
    while let Some((&first, rest)) = data.split_first() {
        data = rest;
        match first {
            0..=127 => text.push(first as char),
            128 if !big5 => text.push('€'),
            129..=254 => {
                if !big5 && let [b @ 48..=57, c @ 129..=254, d @ 48..=57, ..] = data {
                    let ptr = u32::from(first - 129) * 12600
                        + u32::from(b - 48) * 1260
                        + u32::from(c - 129) * 10
                        + u32::from(d - 48);
                    let (start, scalar) = RANGES[RANGES.partition_point(|&(p, _)| p <= ptr) - 1];
                    text.push(if (39420..189000).contains(&ptr) {
                        '�'
                    } else {
                        char::from_u32(scalar + ptr - start).unwrap_or('�')
                    });
                    data = &data[3..];
                } else if let Some(&second) = data.first()
                    && (64..=254).contains(&second)
                    && second != 127
                    && (!big5 || second <= 126 || second >= 161)
                {
                    let table = if big5 { &BIG5 } else { &GBK };
                    text.push(table[(first - 129) as usize * 191 + (second - 64) as usize]);
                    data = &data[1..];
                } else {
                    text.push('�');
                }
            }
            _ => text.push('�'),
        }
    }
    text
}
#[test]
fn chinese() {
    assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4], false), "中文");
    assert_eq!(decode(&[0xa4, 0xa4, 0xa4, 0xe5], true), "中文");
    assert_eq!(decode(&[0x90, 0x30, 0x81, 0x30, 0xff], false), "\u{10000}�");
}
