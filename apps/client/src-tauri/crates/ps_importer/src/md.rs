//! Resolve Markdown notes against the final stored paragraphs, without moving marks.
use super::Sink;
use anyhow::Result;
use rusqlite::params;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Definitions {
    pub code: HashSet<(usize, usize)>,
    current: Option<String>,
    bodies: HashMap<String, String>,
    blank: bool,
}

impl Definitions {
    pub fn line(&mut self, line: &str) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            self.blank = true;
            return;
        }
        if let Some((id, body)) = definition(trimmed) {
            if self.bodies.len() >= 16384 {
                self.current = None;
                return;
            }
            self.current = Some(id.to_owned());
            self.bodies
                .entry(id.to_owned())
                .or_insert_with(|| body.trim().chars().take(16384).collect());
        } else if let Some(body) = self
            .current
            .as_ref()
            .and_then(|key| self.bodies.get_mut(key))
            && (line.starts_with("  ") || line.starts_with('\t'))
        {
            if body.len() < 16384 {
                if !body.is_empty() {
                    body.push_str(if self.blank { "\n\n" } else { "\n" });
                }
                body.extend(trimmed.chars().take(16384));
            }
        } else {
            self.current = None;
        }
        self.blank = false;
    }
}

fn definition(line: &str) -> Option<(&str, &str)> {
    line.strip_prefix("[^")?
        .split_once("]:")
        .filter(|(id, _)| !id.is_empty() && id.len() <= 256 && !id.contains(']'))
}

pub(super) fn extract(sink: &Sink, raw: &Definitions) -> Result<()> {
    let re = regex::Regex::new(r"\[\^([^\]\s]{1,256})\]")?;
    let mut chapters = sink.db.prepare(
        "SELECT ordinal,coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items WHERE book_id=? ORDER BY ordinal",
    )?;
    let mut defs = HashMap::new();
    for pass in 0..2 {
        let mut rows = chapters.query([sink.id])?;
        while let Some(row) = rows.next()? {
            let chapter: usize = row.get(0)?;
            let lines: Vec<String> = serde_json::from_str(&row.get::<_, String>(1)?)?;
            let mut ordinal = 0;
            for (paragraph, text) in lines.iter().enumerate() {
                if raw.code.contains(&(chapter, paragraph)) {
                    continue;
                }
                let mut offset = 0;
                for line in text.split('\n') {
                    if pass == 0 {
                        if let Some((id, body)) = definition(line)
                            && defs.len() < 16384
                        {
                            let body = raw
                                .bodies
                                .get(id)
                                .map(String::as_str)
                                .unwrap_or(body)
                                .trim();
                            if !body.is_empty() {
                                defs.entry(id.to_owned()).or_insert_with(|| {
                                    (
                                        chapter,
                                        paragraph,
                                        body.chars().take(16384).collect::<String>(),
                                    )
                                });
                            }
                        }
                    } else if definition(line).is_none() {
                        for cap in re.captures_iter(line) {
                            if ordinal >= 1024 {
                                break;
                            }
                            let Some((target, p, body)) = defs.get(&cap[1]) else {
                                continue;
                            };
                            let m = cap.get(0).unwrap();
                            let prefix = &line[..m.start()];
                            if prefix.ends_with('\\') || prefix.matches('`').count() % 2 == 1 {
                                continue;
                            }
                            let start = offset + prefix.encode_utf16().count();
                            sink.db.execute("INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16,kind,target_chapter,target_paragraph)
                                SELECT id,book_id,ordinal,?3,?4,?5,?6,?7,?8,'footnote',?9,?10 FROM spine_items WHERE book_id=?1 AND ordinal=?2",
                                params![sink.id,chapter,paragraph,ordinal,m.as_str(),body,start,start+m.as_str().encode_utf16().count(),target,p])?;
                            ordinal += 1;
                        }
                    }
                    offset += line.encode_utf16().count() + 1;
                }
            }
        }
        if defs.is_empty() {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multiline_definition_in_next_chapter() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("notes.md");
        std::fs::write(
            &file,
            "# 开篇\n𠮷[^书]。\n\n# 附录\n[^书]: 一行\n    下一行\n\n    另一段\n\n~~~\n[^书]\n~~~",
        )?;
        let mut p = crate::Partition::open(dir.path(), "device")?;
        crate::import(&mut p, &file, crate::Mode::Link)?;
        assert_eq!(p.db.execute("DELETE FROM epub_notes", [])?, 1);
        crate::import(&mut p, &file, crate::Mode::Link)?;
        let value:(String,usize,usize,usize)=p.db.query_row("SELECT body_text,start_utf16,target_chapter,(SELECT count(*) FROM epub_notes) FROM epub_notes",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        assert_eq!(value, ("一行\n下一行\n\n另一段".into(), 2, 1, 1));
        Ok(())
    }
}
