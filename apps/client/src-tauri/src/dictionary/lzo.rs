//! Bounded LZO1X block decoder. Back references may overlap their output.
use anyhow::{Context, Result, ensure};
struct Input<'a>(&'a [u8]);
impl Input<'_> {
    fn byte(&mut self) -> Result<usize> {
        let (&v, rest) = self.0.split_first().context("truncated_lzo")?;
        self.0 = rest;
        Ok(v as usize)
    }
    fn length(&mut self, n: usize, mask: usize) -> Result<usize> {
        if n != 0 {
            return Ok(n);
        }
        let mut len = mask;
        loop {
            let b = self.byte()?;
            if b != 0 {
                return Ok(len + b);
            }
            len += 255;
            ensure!(len <= 64 * 1024 * 1024, "invalid_lzo");
        }
    }
    fn literals(&mut self, out: &mut Vec<u8>, n: usize, size: usize) -> Result<()> {
        ensure!(n <= size - out.len() && n <= self.0.len(), "invalid_lzo");
        out.extend_from_slice(&self.0[..n]);
        self.0 = &self.0[n..];
        Ok(())
    }
}
pub(super) fn decode(input: &[u8], size: usize) -> Result<Vec<u8>> {
    ensure!(size <= 64 * 1024 * 1024, "invalid_lzo");
    let mut src = Input(input);
    let mut out = Vec::with_capacity(size);
    let mut token = src.byte()?;
    let mut state = 0;
    if token > 17 {
        state = token - 17;
        src.literals(&mut out, state, size)?;
        token = src.byte()?;
    }
    loop {
        let (distance, n, tail) = match token {
            0..=15 if state == 0 => {
                state = src.length(token, 15)? + 3;
                src.literals(&mut out, state, size)?;
                token = src.byte()?;
                continue;
            }
            0..=15 => {
                let base = if state >= 4 { 2049 } else { 1 };
                (
                    base + (token >> 2) + (src.byte()? << 2),
                    if state >= 4 { 3 } else { 2 },
                    token & 3,
                )
            }
            16..=63 => {
                let long = token < 32;
                let mask = if long { 7 } else { 31 };
                let n = src.length(token & mask, mask)? + 2;
                let lo = src.byte()?;
                let d = (lo >> 2) + (src.byte()? << 6);
                if long && token & 8 == 0 && d == 0 {
                    ensure!(
                        n == 3 && out.len() == size && src.0.is_empty(),
                        "invalid_lzo_eof"
                    );
                    return Ok(out);
                }
                (
                    if long {
                        16384 + ((token & 8) << 11) + d
                    } else {
                        1 + d
                    },
                    n,
                    lo & 3,
                )
            }
            _ => (
                1 + ((token >> 2) & 7) + (src.byte()? << 3),
                (token >> 5) + 1,
                token & 3,
            ),
        };
        ensure!(
            distance <= out.len() && n <= size - out.len(),
            "invalid_lzo_match"
        );
        for _ in 0..n {
            out.push(out[out.len() - distance]);
        }
        src.literals(&mut out, tail, size)?;
        state = tail;
        token = src.byte()?;
    }
}
#[test]
fn overlapping_match_and_bounds() {
    let stream = [20, b'a', b'b', b'c', 72, 0, 17, 0, 0];
    assert_eq!(decode(&stream, 6).unwrap(), b"abcabc");
    assert!(decode(&stream, 5).is_err());
    assert!(decode(&stream[4..], 6).is_err());
    assert!(decode(&stream[..7], 6).is_err());
}
