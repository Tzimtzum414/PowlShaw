//! Resolve Markdown notes against the final stored paragraphs, without moving marks.
use super::Sink;
use anyhow::Result;
use rusqlite::params;
use std::collections::{HashMap, HashSet, hash_map::Entry};

#[derive(Default)]
pub(super) struct Definitions {
    pub code: HashSet<(usize, usize)>,
    // Fenced blocks bypass line(). Their count bounds an active definition.
    current: Option<(String, usize)>,
    bodies: HashMap<String, String>,
    blank: bool,
    // plain removes indentation. Preserve it only for lines with possible marks,
    // in the same non-fenced order used by both passes over stored paragraphs.
    indented_marks: Vec<bool>,
}

impl Definitions {
    pub fn line(&mut self, line: &str) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if self.blank {
                self.current = None;
            }
            self.blank = true;
            return;
        }
        let indented = line.starts_with("    ") || line.trim_start_matches(' ').starts_with('\t');
        if line.contains("[^") {
            self.indented_marks.push(indented);
        }
        let blank = std::mem::take(&mut self.blank);
        if !indented && let Some((id, body)) = definition(trimmed) {
            self.current = None;
            if self.bodies.len() < 16384
                && let Entry::Vacant(entry) = self.bodies.entry(id.to_owned())
            {
                entry.insert(body.trim().chars().take(16384).collect());
                self.current = Some((id.to_owned(), self.code.len()));
            }
        } else if let Some((key, fences)) = &self.current
            && *fences == self.code.len()
            && let Some(text) = continuation(line)
            && let Some(body) = self.bodies.get_mut(key)
        {
            if body.len() < 16384 {
                if !body.is_empty() {
                    body.push_str(if blank { "\n\n" } else { "\n" });
                }
                body.extend(text.chars().take(16384));
            }
        } else {
            self.current = None;
        }
    }
}

// Only a Markdown footnote continuation can extend the current definition.
// A new block inside the indent ends the note instead of swallowing the block.
fn continuation(line: &str) -> Option<&str> {
    let rest = line
        .strip_prefix("    ")
        .or_else(|| line.strip_prefix('\t'))?;
    let text = rest.trim();
    let after_digits = text.trim_start_matches(|c: char| c.is_ascii_digit());
    let list_marker = if after_digits.len() < text.len() {
        after_digits.strip_prefix(['.', ')'])
    } else {
        text.strip_prefix(['-', '*', '+'])
    };
    if rest.starts_with("    ")
        || rest.starts_with('\t')
        || text.starts_with(['#', '>'])
        || text.starts_with("[^")
        || text.starts_with("```")
        || text.starts_with("~~~")
        || list_marker.is_some_and(|s| s.is_empty() || s.starts_with(char::is_whitespace))
    {
        return None;
    }
    Some(text)
}

// Backtick runs delimit a code span only when their lengths match.
fn inside_code(mut prefix: &str) -> bool {
    let mut delimiter = 0;
    while let Some((_, rest)) = prefix.split_once('`') {
        prefix = rest.trim_start_matches('`');
        let width = rest.len() - prefix.len() + 1;
        if delimiter == 0 {
            delimiter = width;
        } else if delimiter == width {
            delimiter = 0;
        }
    }
    delimiter != 0
}

fn definition(line: &str) -> Option<(&str, &str)> {
    line.strip_prefix("[^")?.split_once("]:").filter(|(id, _)| {
        !id.is_empty()
            && id.len() <= 256
            && !id.contains(['[', ']'])
            && !id.contains(char::is_whitespace)
    })
}

pub(super) fn extract(sink: &Sink, raw: &Definitions) -> Result<()> {
    if raw.bodies.is_empty() {
        return Ok(());
    }
    let re = regex::Regex::new(r"\[\^([^\[\]\s]{1,256})\]")?;
    let mut chapters = sink.db.prepare(
        "SELECT ordinal,coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items WHERE book_id=? ORDER BY ordinal",
    )?;
    let mut defs = HashMap::new();
    for pass in 0..2 {
        let mut indented = raw.indented_marks.iter();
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
                    let line_start = offset;
                    offset += line.encode_utf16().count() + 1;
                    if !line.contains("[^") || indented.next() != Some(&false) {
                        continue;
                    }
                    if pass == 0 {
                        if let Some((id, _)) = definition(line)
                            && let Some(body) = raw.bodies.get(id)
                            && !body.is_empty()
                        {
                            defs.entry(id.to_owned()).or_insert_with(|| {
                                (
                                    chapter,
                                    paragraph,
                                    body.chars().take(16384).collect::<String>(),
                                )
                            });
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
                            if prefix.ends_with('\\') || inside_code(prefix) {
                                continue;
                            }
                            let start = line_start + prefix.encode_utf16().count();
                            sink.db.execute("INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16,kind,target_chapter,target_paragraph)
                                SELECT id,book_id,ordinal,?3,?4,?5,?6,?7,?8,'footnote',?9,?10 FROM spine_items WHERE book_id=?1 AND ordinal=?2",
                                params![sink.id,chapter,paragraph,ordinal,m.as_str(),body,start,start+m.as_str().encode_utf16().count(),target,p])?;
                            ordinal += 1;
                        }
                    }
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
    fn markdown_titles_ignore_prose_lists_years_and_code() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = crate::Partition::open(dir.path(), "device")?;
        for (index, (opening, expected)) in [
            ("只是一段正文。", "未命名章节 1"),
            ("2024 年\n\n1. 列表\n2. 列表", "未命名章节 1"),
            ("```rust\nfirst_line()\n# 代码里的标题\n```", "未命名章节 1"),
            ("~~~\n# 看似标题\n~~~", "未命名章节 1"),
            ("版权页\n\n正文。", "版权页"),
        ]
        .into_iter()
        .enumerate()
        {
            let file = dir.path().join(format!("{index}.md"));
            std::fs::write(&file, format!("{opening}\n\n# 渡口\n正文。"))?;
            let book = crate::import(&mut p, &file, crate::Mode::Link)?;
            let titles: Vec<String> =
                p.db.prepare("SELECT title FROM spine_items WHERE book_id=? ORDER BY ordinal")?
                    .query_map([book], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
            assert_eq!(titles, [expected, "渡口"]);
        }
        Ok(())
    }

    #[test]
    fn only_explicit_continuations_belong_to_one_definition() {
        for boundary in [
            "下一段正文。",
            "  两个空格的正文。",
            "    - 普通列表",
            "    1. 普通列表",
            "    2024. 年份",
            "        indented_code()",
            "    [^2]: 另一条",
            "    # 标题",
            "[^1]: 重复定义",
        ] {
            let mut notes = Definitions::default();
            for line in ["[^1]: 原注", "\t续行", "", boundary, "    不再续写"] {
                notes.line(line);
            }
            assert_eq!(notes.bodies["1"], "原注\n续行", "{boundary}");
        }
    }

    #[test]
    fn code_and_unmarked_numbers_do_not_create_notes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("blocks.md");
        std::fs::write(
            &file,
            concat!(
                "正文[^1]、[^2]、[^3]、[^4]。\n\n",
                "1. 普通列表\n[2024]: 年份\n\n",
                "    [^1]: 代码中的同名定义\n    [^1]\n    [^3]: 代码\n\n",
                "[^1]: 第一条\n~~~\n[^4]: 代码\n[^1]\n~~~\n",
                "    围栏外另起一段\n\n",
                "[^2]: 第二条\n\n  普通正文。\n\n`[^2]` 与 ``[^1]``",
            ),
        )?;
        let mut p = crate::Partition::open(dir.path(), "device")?;
        crate::import(&mut p, &file, crate::Mode::Link)?;
        let notes: Vec<String> =
            p.db.prepare("SELECT body_text FROM epub_notes ORDER BY ordinal")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
        assert_eq!(notes, ["第一条", "第二条"]);
        Ok(())
    }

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
