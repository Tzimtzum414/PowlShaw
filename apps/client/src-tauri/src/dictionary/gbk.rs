//! The client package has no direct encoding_rs dependency.
use anyhow::{Context, Result, ensure};
use std::sync::LazyLock;
static TABLE: LazyLock<Vec<char>> = LazyLock::new(|| include!("gbk_table.rs").chars().collect());
pub(super) fn decode(data: &[u8]) -> Result<String> {
    let mut bytes = data.iter().copied();
    let mut text = String::new();
    while let Some(first) = bytes.next() {
        match first {
            0..=127 => text.push(first as char),
            128 => text.push('€'),
            129..=254 => {
                let second = bytes.next().context("invalid_gbk")?;
                ensure!((64..=254).contains(&second) && second != 127, "invalid_gbk");
                let ch = TABLE[(first - 129) as usize * 191 + (second - 64) as usize];
                ensure!(ch != '\u{fffd}', "invalid_gbk");
                text.push(ch);
            }
            _ => anyhow::bail!("invalid_gbk"),
        }
    }
    Ok(text)
}
#[test]
fn chinese() {
    assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4]).unwrap(), "中文");
}
