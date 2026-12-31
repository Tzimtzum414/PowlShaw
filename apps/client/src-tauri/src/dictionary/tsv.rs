use super::*;
use serde::de::{Deserializer, Error, MapAccess, SeqAccess, Visitor};
use std::io::{BufRead, BufReader, Write};
struct Glossary<'a> {
    db: &'a Connection,
    data: File,
    offset: u64,
}
impl Glossary<'_> {
    fn add(&mut self, word: &str, text: &str) -> Result<()> {
        ensure!(text.len() as u64 <= MAX_BLOCK, "entry_too_large");
        insert(self.db, word, self.offset, text.len() as u64, None)?;
        self.data.write_all(text.as_bytes())?;
        self.offset += text.len() as u64;
        Ok(())
    }
    fn entry(&mut self, v: Value) -> Result<()> {
        self.add(
            v["word"]
                .as_str()
                .or_else(|| v[0].as_str())
                .context("missing_word")?,
            v["definition"]
                .as_str()
                .or_else(|| v[1].as_str())
                .context("missing_definition")?,
        )
    }
}
impl<'de> Visitor<'de> for &mut Glossary<'_> {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("word map or array")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while let Some((k, v)) = map.next_entry::<String, String>()? {
            self.add(&k, &v).map_err(A::Error::custom)?
        }
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while let Some(v) = seq.next_element()? {
            self.entry(v).map_err(A::Error::custom)?
        }
        Ok(())
    }
}
pub(super) fn build(db: &Connection, dir: &Path, path: &Path) -> Result<()> {
    let mut g = Glossary {
        db,
        data: File::create(dir.join("data"))?,
        offset: 0,
    };
    let mut reader = BufReader::new(File::open(path)?);
    if reader.fill_buf()?.starts_with(&[239, 187, 191]) {
        reader.consume(3)
    }
    let kind = ext(path);
    if kind == "json" {
        let mut de = serde_json::Deserializer::from_reader(reader);
        (&mut de).deserialize_any(&mut g)?;
        de.end()?;
    } else {
        loop {
            let mut line = String::new();
            if (&mut reader).take(MAX_BLOCK + 1).read_line(&mut line)? == 0 {
                break;
            }
            ensure!(line.len() as u64 <= MAX_BLOCK, "entry_too_large");
            if line.trim().is_empty() {
                continue;
            }
            if kind == "jsonl" {
                g.entry(serde_json::from_str(&line)?)?
            } else {
                let (word, text) = line.trim_end().split_once('\t').context("invalid_tsv")?;
                g.add(word, text)?;
            }
        }
    }
    Ok(())
}
