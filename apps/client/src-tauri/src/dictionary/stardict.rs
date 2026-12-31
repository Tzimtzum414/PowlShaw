use super::*;
use std::io::{BufRead, BufReader};
pub(super) fn build(db: &Connection, dir: &Path, files: &[PathBuf], ifo: &Path) -> Result<String> {
    let associated = |suffix: &str| {
        files.iter().find(|file| {
            file.file_name().is_some_and(|n| {
                n.to_string_lossy().eq_ignore_ascii_case(
                    &ifo.with_extension(suffix)
                        .file_name()
                        .unwrap()
                        .to_string_lossy(),
                )
            })
        })
    };
    ensure!(ifo.metadata()?.len() <= 65536, "invalid_ifo");
    let meta = fs::read_to_string(ifo)?;
    let field = |name: &str| {
        meta.lines()
            .filter_map(|line| line.split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.trim())
    };
    let wide = match field("idxoffsetbits").unwrap_or("32") {
        "64" => true,
        "32" => false,
        _ => bail!("invalid_idxoffsetbits"),
    };
    let data = dir.join("data");
    let size = if let Some(path) = associated("dict") {
        fs::copy(path, &data)?
    } else {
        let compressed = File::open(associated("dict.dz").context("missing_dict")?)?;
        let n = std::io::copy(
            &mut flate2::read::MultiGzDecoder::new(compressed).take(MAX_FILE + 1),
            &mut File::create(&data)?,
        )?;
        ensure!(n <= MAX_FILE, "dictionary_too_large");
        n
    };
    let mut idx = BufReader::new(File::open(associated("idx").context("missing_idx")?)?);
    let mut count = 0;
    loop {
        let mut buf = vec![];
        if (&mut idx).take(8192).read_until(0, &mut buf)? == 0 {
            break;
        }
        ensure!(buf.pop() == Some(0), "invalid_idx");
        let word = std::str::from_utf8(&buf)?;
        let offset = mdict::number(&mut idx, wide)?;
        let len = mdict::number(&mut idx, false)?;
        ensure!(
            offset <= size && len <= size - offset && len <= MAX_BLOCK,
            "invalid_idx"
        );
        insert(db, word, offset, len, None)?;
        count += 1;
    }
    if let Some(expected) = field("wordcount") {
        ensure!(count == expected.parse::<usize>()?, "invalid_wordcount")
    }
    Ok(field("sametypesequence").unwrap_or("").to_owned())
}
pub(super) fn definition(data: &[u8], sequence: &str) -> Result<String> {
    let mut rest = data;
    let mut types = sequence.bytes().peekable();
    let mut html = String::new();
    while !rest.is_empty() {
        let kind = if sequence.is_empty() {
            let k = rest[0];
            rest = &rest[1..];
            k
        } else {
            types.next().context("invalid_field")?
        };
        let len = if !sequence.is_empty() && types.peek().is_none() {
            rest.len()
        } else if kind.is_ascii_uppercase() {
            mdict::number(&mut rest, false)? as usize
        } else {
            rest.iter().position(|b| *b == 0).unwrap_or(rest.len())
        };
        let field = rest.get(..len).context("invalid_field")?;
        if kind.is_ascii_lowercase() {
            let text = std::str::from_utf8(field)?.trim_end_matches('\0');
            html.push_str("<p>");
            if matches!(kind, b'h' | b'x' | b'g') {
                html.push_str(text)
            } else {
                html.push_str(&escape(text))
            }
            html.push_str("</p>");
        }
        rest = &rest[len..];
        if kind.is_ascii_lowercase() && rest.first() == Some(&0) {
            rest = &rest[1..]
        }
    }
    Ok(html)
}
