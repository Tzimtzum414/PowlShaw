//! Key blocks are consumed at import. Record blocks stay in the original file.
use super::*;
use flate2::read::ZlibDecoder;
use std::io::Cursor;
mod index_mask;
pub(super) fn number(r: &mut impl Read, wide: bool) -> Result<u64> {
    let mut b = [0; 8];
    r.read_exact(if wide { &mut b } else { &mut b[4..] })?;
    Ok(u64::from_be_bytes(b))
}
fn bytes(r: &mut impl Read, n: u64) -> Result<Vec<u8>> {
    ensure!(n <= MAX_BLOCK, "block_too_large");
    let mut v = vec![0; n as usize];
    r.read_exact(&mut v)?;
    Ok(v)
}
pub(super) fn adler(v: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &c in v {
        a = (a + c as u32) % 65521;
        b = (b + a) % 65521;
    }
    b << 16 | a
}
fn unpack(v: &[u8], size: u64) -> Result<Vec<u8>> {
    ensure!(v.len() >= 8 && size <= MAX_BLOCK, "invalid_mdict_block");
    let data = &v[8..];
    ensure!(v[0] & 0xf0 == 0, "unsupported_encrypted_records");
    let out = match &v[..4] {
        [0, 0, 0, 0] => data.to_owned(),
        [1, 0, 0, 0] => lzo::decode(data, size as usize)?,
        [2, 0, 0, 0] => {
            let mut out = Vec::new();
            ZlibDecoder::new(data)
                .take(size + 1)
                .read_to_end(&mut out)?;
            out
        }
        _ => bail!("unknown_mdict_codec"),
    };
    // 1.x/2.x checksum the raw block. 3.x checksums the compressed payload.
    let checksum_matches = |bytes: &[u8]| {
        let checksum = adler(bytes);
        checksum.to_be_bytes() == v[4..8] || checksum.to_le_bytes() == v[4..8]
    };
    ensure!(
        out.len() as u64 == size
            && (v[4..8] == [0; 4] || checksum_matches(&out) || checksum_matches(data)),
        "invalid_mdict_checksum"
    );
    Ok(out)
}
pub(super) fn text(v: &[u8], encoding: &str) -> Result<String> {
    let s = match encoding.trim().to_ascii_uppercase().as_str() {
        "UTF-16" | "UTF-16LE" => String::from_utf16_lossy(
            &v.as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect::<Vec<_>>(),
        ),
        "GBK" | "GB2312" | "GB18030" | "CP936" => super::gbk::decode(v, false),
        "BIG5" => super::gbk::decode(v, true),
        "UTF-8" | "UTF8" | "" => String::from_utf8_lossy(v).into_owned(),
        _ => bail!("unknown_encoding"),
    };
    Ok(s.trim_matches(['\0', '\u{feff}']).to_owned())
}
fn key_sizes(info: &[u8], count: u64, wide: bool, unit: usize) -> Result<Vec<(u64, u64)>> {
    let mut c = Cursor::new(info);
    let mut sizes = Vec::new();
    for _ in 0..count {
        number(&mut c, wide)?;
        for _ in 0..2 {
            let mut b = [0; 2];
            c.read_exact(if wide { &mut b } else { &mut b[1..] })?;
            let n = (u16::from_be_bytes(b) as usize + usize::from(wide)) * unit;
            c.set_position(c.position() + n as u64);
        }
        sizes.push((number(&mut c, wide)?, number(&mut c, wide)?));
    }
    ensure!(
        info.get(c.position() as usize..)
            .is_some_and(|tail| tail.iter().all(|&v| v == 0)),
        "bad_key_index"
    );
    Ok(sizes)
}
fn attribute<'a>(header: &'a str, key: &str) -> &'a str {
    let mut rest = header;
    while let Some((name, tail)) = rest.split_once('=') {
        let value = tail.trim_start();
        let Some(quote @ ('\'' | '"')) = value.chars().next() else {
            rest = tail;
            continue;
        };
        let Some((value, after)) = value[1..].split_once(quote) else {
            break;
        };
        if name
            .split_whitespace()
            .next_back()
            .is_some_and(|s| s.eq_ignore_ascii_case(key))
        {
            return value.trim();
        }
        rest = after;
    }
    ""
}
fn keys(
    db: &Connection,
    block: &[u8],
    wide: bool,
    encoding: &str,
    previous: &mut u64,
) -> Result<u64> {
    let unit = if encoding.starts_with("UTF-16") { 2 } else { 1 };
    let mut data = block;
    let mut put = db.prepare_cached("INSERT INTO raw_keys VALUES(?,?)")?;
    let mut seen = 0;
    while !data.is_empty() {
        if data.len() <= 8 && data.iter().all(|&b| b == 0) {
            break;
        }
        let pos = number(&mut data, wide)?;
        ensure!(pos >= *previous, "unsorted_offsets");
        *previous = pos;
        let end = data
            .chunks_exact(unit)
            .take(8192)
            .position(|b| b.iter().all(|&v| v == 0))
            .context("unterminated_key")?
            * unit;
        let word = text(&data[..end], encoding)?;
        data = &data[end + unit..];
        put.execute(params![word, pos])?;
        seen += 1;
    }
    Ok(seen)
}

fn sections_v3(
    db: &Connection,
    file: &mut File,
    resource: bool,
    base: u64,
    first: u64,
) -> Result<(u64, u64)> {
    let end = file.metadata()?.len();
    let mut previous = 0;
    let mut blocks = 0;
    let mut pos = 0;
    while file.stream_position()? < end {
        let kind = number(file, false)?;
        let length = number(file, true)?;
        let next = file
            .stream_position()?
            .checked_add(length)
            .filter(|v| *v <= end)
            .context("invalid_mdict_block")?;
        match kind {
            0x01000000 | 0x03000000 => {
                let count = number(file, false)?;
                ensure!(count <= 1_000_000, "bad_record_count");
                number(file, true)?;
                for _ in 0..count {
                    let raw = number(file, false)?;
                    let packed = number(file, false)?;
                    let offset = file.stream_position()?;
                    ensure!(
                        (8..=MAX_BLOCK).contains(&packed)
                            && raw <= MAX_BLOCK
                            && offset + packed <= next,
                        "invalid_mdict_block"
                    );
                    if kind == 0x03000000 {
                        let block = unpack(&bytes(file, packed)?, raw)?;
                        keys(db, &block, true, "UTF-8", &mut previous)?;
                    } else {
                        db.execute(
                            "INSERT INTO blocks VALUES(?,?,?,?,?,?)",
                            params![resource, first + blocks, pos, base + offset, packed, raw],
                        )?;
                        blocks += 1;
                        pos += raw;
                        file.seek(SeekFrom::Start(offset + packed))?;
                    }
                }
            }
            0x02000000 | 0x04000000 => {}
            _ => bail!("invalid_mdict_block"),
        }
        file.seek(SeekFrom::Start(next))?;
    }
    ensure!(blocks > 0 && previous <= pos, "invalid_offsets");
    Ok((blocks, pos))
}
pub(super) fn build(db: &Connection, dir: &Path, path: &Path, resource: bool) -> Result<String> {
    let mut file = File::open(path)?;
    // Append each resource shard once. Block offsets refer to the joined file.
    let mut dest = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(if resource {
            "resources.mdd"
        } else {
            "data.mdx"
        }))?;
    let base = dest.metadata()?.len();
    ensure!(
        base + file.metadata()?.len() <= MAX_FILE,
        "dictionary_too_large"
    );
    std::io::copy(&mut file, &mut dest)?;
    file.rewind()?;
    let first: u64 = db.query_row(
        "SELECT coalesce(max(idx)+1,0) FROM blocks WHERE resource=?",
        [resource],
        |r| r.get(0),
    )?;
    let len = number(&mut file, false)?;
    ensure!(len <= 1024 * 1024, "invalid_mdict_header");
    let raw = bytes(&mut file, len)?;
    let header = text(
        &raw,
        if raw.starts_with(b"<") && raw.get(1) != Some(&0) {
            "UTF-8"
        } else {
            "UTF-16LE"
        },
    )?;
    number(&mut file, false)?;
    let version = attribute(&header, "GeneratedByEngineVersion")
        .parse::<f32>()
        .context("unsupported_mdict_version")?;
    ensure!((1.0..4.0).contains(&version), "unsupported_mdict_version");
    let wide = version >= 2.0;
    let encoding = if version >= 3.0 {
        "UTF-8".to_string()
    } else if resource {
        "UTF-16LE".to_string()
    } else {
        attribute(&header, "Encoding").to_ascii_uppercase()
    };
    let unit = if encoding.starts_with("UTF-16") { 2 } else { 1 };
    let masked = match attribute(&header, "Encrypted")
        .to_ascii_lowercase()
        .as_str()
    {
        "" | "no" | "0" => false,
        "2" if wide => true,
        _ => bail!("unsupported_encrypted_records"),
    };
    db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS raw_keys(word TEXT NOT NULL,pos INTEGER NOT NULL);DELETE FROM raw_keys;")?;
    let (blocks, pos) = if version >= 3.0 {
        sections_v3(db, &mut file, resource, base, first)?
    } else {
        let count = number(&mut file, wide)?;
        let entries = number(&mut file, wide)?;
        let raw_len = if wide { number(&mut file, true)? } else { 0 };
        let info_len = number(&mut file, wide)?;
        let keys_len = number(&mut file, wide)?;
        if wide {
            number(&mut file, false)?;
        }
        let mut info = bytes(&mut file, info_len)?;
        if masked {
            index_mask::restore(&mut info)?;
        }
        if wide {
            info = unpack(&info, raw_len)?;
        }
        ensure!(count <= 1_000_000, "bad_key_index");
        let sizes = key_sizes(&info, count, wide, unit)?;
        let start = file.stream_position()?;
        let mut seen = 0;
        let mut previous = 0;
        for (packed, raw) in sizes {
            let block = unpack(&bytes(&mut file, packed)?, raw)?;
            seen += keys(db, &block, wide, &encoding, &mut previous)?;
        }
        ensure!(
            seen == entries && file.stream_position()? - start == keys_len,
            "bad_key_count"
        );
        let blocks = number(&mut file, wide)?;
        ensure!(
            number(&mut file, wide)? == entries && blocks <= 1_000_000,
            "bad_record_count"
        );
        let index_size = number(&mut file, wide)?;
        ensure!(
            index_size == blocks * if wide { 16 } else { 8 },
            "bad_record_index"
        );
        let data_size = number(&mut file, wide)?;
        let data_start = file.stream_position()? + index_size;
        ensure!(
            data_start
                .checked_add(data_size)
                .is_some_and(|n| n <= file.metadata().map_or(0, |m| m.len())),
            "truncated_record"
        );
        let mut offset = data_start;
        let mut pos = 0u64;
        for i in 0..blocks {
            let packed = number(&mut file, wide)?;
            let raw = number(&mut file, wide)?;
            ensure!(
                (8..=MAX_BLOCK).contains(&packed) && raw > 0 && raw <= MAX_BLOCK,
                "invalid_record_block"
            );
            db.execute(
                "INSERT INTO blocks(resource,idx,pos,offset,packed,raw) VALUES(?,?,?,?,?,?)",
                params![resource, first + i, pos, base + offset, packed, raw],
            )?;
            pos += raw;
            offset += packed;
        }
        ensure!(
            offset - data_start == data_size && previous <= pos,
            "invalid_offsets"
        );
        (blocks, pos)
    };
    // Walk backwards so aliases sharing one offset also share the following boundary.
    let mut query = db.prepare("SELECT word,pos FROM raw_keys ORDER BY rowid DESC")?;
    let mut rows = query.query([])?;
    let mut end = pos;
    let mut last = pos;
    let mut block = first + blocks;
    let mut base = pos;
    while let Some(r) = rows.next()? {
        let word: String = r.get(0)?;
        let at: u64 = r.get(1)?;
        if at < last {
            end = last;
            last = at;
        }
        while base > at {
            ensure!(block > first, "bad_record_index");
            block = block.checked_sub(1).context("bad_record_index")?;
            base = db.query_row(
                "SELECT pos FROM blocks WHERE resource=? AND idx=?",
                params![resource, block],
                |r| r.get(0),
            )?;
        }
        if at < end {
            ensure!(end - at <= MAX_BLOCK, "record_too_large");
            insert(db, &word, at - base, end - at, Some((block, resource)))?;
        }
    }
    db.execute_batch("DELETE FROM raw_keys;")?;
    Ok(encoding)
}
pub(super) fn read(
    db: &Connection,
    dir: &Path,
    resource: bool,
    mut idx: u64,
    mut at: u64,
    size: u64,
) -> Result<Vec<u8>> {
    let mut f = File::open(dir.join(if resource {
        "resources.mdd"
    } else {
        "data.mdx"
    }))?;
    let mut result = Vec::new();
    while result.len() < size as usize {
        let (offset, packed, raw): (u64, u64, u64) = db.query_row(
            "SELECT offset,packed,raw FROM blocks WHERE resource=? AND idx=?",
            params![resource, idx],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        f.seek(SeekFrom::Start(offset))?;
        let data = unpack(&bytes(&mut f, packed)?, raw)?;
        ensure!(at < raw, "invalid_record_offset");
        let n = (size as usize - result.len()).min(data.len() - at as usize);
        result.extend_from_slice(&data[at as usize..at as usize + n]);
        idx += 1;
        at = 0;
    }
    Ok(result)
}
