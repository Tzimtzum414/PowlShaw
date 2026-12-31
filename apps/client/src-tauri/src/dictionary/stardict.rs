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
    let meta = String::from_utf8_lossy(&fs::read(ifo)?).into_owned();
    let field = |name: &str| {
        meta.lines()
            .filter_map(|line| line.split_once('='))
            .find(|(k, _)| {
                k.trim_start_matches('\u{feff}')
                    .trim()
                    .eq_ignore_ascii_case(name)
            })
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
    let input: Box<dyn Read> = if let Some(path) = associated("idx") {
        Box::new(File::open(path)?)
    } else {
        Box::new(flate2::read::MultiGzDecoder::new(File::open(
            associated("idx.gz").context("missing_idx")?,
        )?))
    };
    let mut idx = BufReader::new(input.take(MAX_FILE + 1));
    let mut count = 0;
    loop {
        let mut buf = vec![];
        if (&mut idx).take(8192).read_until(0, &mut buf)? == 0 {
            break;
        }
        ensure!(buf.pop() == Some(0), "invalid_idx");
        let word = String::from_utf8_lossy(&buf);
        let word = word.trim_start_matches('\u{feff}');
        let offset = mdict::number(&mut idx, wide)?;
        let len = mdict::number(&mut idx, false)?;
        ensure!(
            offset <= size && len <= size - offset && len <= MAX_BLOCK,
            "invalid_idx"
        );
        insert(db, word, offset, len, None)?;
        count += 1;
    }
    // Treat wordcount as advisory. Every entry has already passed its bounds check.
    ensure!(count > 0, "empty_dictionary");
    ensure!(idx.get_ref().limit() > 0, "dictionary_too_large");
    if let Some(path) = associated("syn") {
        let mut syn = BufReader::new(File::open(path)?);
        let mut alias=db.prepare("INSERT INTO words(word,word_fold,offset,size,resource) SELECT ?1,?2,offset,size,0 FROM words WHERE rowid=?3")?;
        loop {
            let mut name = Vec::new();
            if (&mut syn).take(8192).read_until(0, &mut name)? == 0 {
                break;
            }
            ensure!(name.pop() == Some(0), "invalid_syn");
            let at = mdict::number(&mut syn, false)?;
            let name = String::from_utf8_lossy(&name);
            let name = name.trim_start_matches('\u{feff}').trim();
            if at < count && !name.is_empty() {
                alias.execute(params![name, name.to_lowercase(), at + 1])?;
            }
        }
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
            let decoded = String::from_utf8_lossy(field);
            let text = decoded.trim_end_matches('\0');
            html.push_str("<p>");
            if matches!(kind, b'h' | b'x' | b'g' | b'k') {
                html.push_str(text)
            } else {
                if matches!(kind, b't' | b'y') {
                    html.push_str("<i>");
                }
                html.push_str(&escape(text));
                if matches!(kind, b't' | b'y') {
                    html.push_str("</i>");
                }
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
