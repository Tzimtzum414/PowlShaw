use super::*;
use std::sync::OnceLock;
const CHUNK_SPLIT_BYTES: usize = 1024 * 1024;
fn heading_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)^(?:第\s*[零〇两兩一二三四五六七八九十百千万萬0-9０-９]+\s*[部卷章节節回篇幕]|#{1,6}\s+\S|卷[零〇两一二三四五六七八九十百千万0-9]+(?:$|[\s:：·\-—、.])|(?:序章|序言|楔子|前言|引言|后记|尾声|番外篇?|终章)(?:$|[\s:：·\-—0-9零〇两一二三四五六七八九十])|chapter\s+(?:\d+|[ivxlcdm]+)(?:$|[\s:：.\-—])|(?:prologue|epilogue)(?:$|\s*[:：\-—]|\s+(?:\d+|[ivxlcdm]+)(?:$|[\s:：.\-—])))",
        )
        .expect("valid heading regex")
    })
}

// Only use text from a recognized heading, never a sample of a paragraph.
fn heading_title(s: &str) -> String {
    if s.contains("[黑幕]") {
        String::new()
    } else {
        s.chars().take(100).collect()
    }
}

fn is_page_label(s: &str) -> bool {
    matches!(
        s,
        "封面" | "扉页" | "版权页" | "版权声明" | "声明" | "献词" | "题献" | "题记" | "目录"
    )
}

fn is_txt_heading(s: &str) -> bool {
    let char_count = s.chars().count();
    if char_count == 0 || char_count > 80 {
        return false;
    }
    if s.ends_with(['。', '，', ',', '；', ';', '”', '’', '」', '』']) {
        return false;
    }
    if s.contains(['。', '“', '”', '「', '」', '『', '』']) {
        return false;
    }
    heading_regex().is_match(s)
}

pub(super) fn metadata(title: &str, lines: &[String], index: usize) -> serde_json::Value {
    if title.is_empty() || ps_db::hidden_opening(lines) {
        return ps_db::title_metadata("", index, "generated");
    }
    let first = lines.first().map(|s| s.trim()).unwrap_or_default();
    if is_page_label(title) && first.lines().next() == Some(title) {
        return ps_db::title_metadata(title, index, "page_role");
    }
    if (is_txt_heading(first) && first.trim_start_matches('#').trim() == title)
        || parse_md_chapter_heading(first).as_deref() == Some(title)
    {
        let level = first.bytes().take_while(|&c| c == b'#').count().clamp(1, 6);
        return heading(title, index, level);
    }
    ps_db::title_metadata(title, index, "generated")
}
pub(super) fn heading(title: &str, index: usize, level: usize) -> serde_json::Value {
    let mut meta = ps_db::title_metadata(title, index, "heading");
    if meta["source"] == "heading" {
        meta["display"] = serde_json::json!("existing_heading");
        meta["headingParagraphIndex"] = serde_json::json!(0);
        meta["headingLevel"] = serde_json::json!(level);
    }
    meta
}

fn parse_md_chapter_heading(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start_matches(' ');
    if raw.len() - trimmed.len() > 3 {
        return None;
    }
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=3).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.starts_with([' ', '\t']) {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some(heading_title(title))
}

fn parse_fence_open(raw: &str) -> Option<(u8, usize)> {
    let trimmed = raw.trim_start_matches(' ');
    if raw.len() - trimmed.len() > 3 {
        return None;
    }
    let first = *trimmed.as_bytes().first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let count = trimmed.bytes().take_while(|&b| b == first).count();
    if count < 3 {
        return None;
    }
    let info = &trimmed[count..];
    if first == b'`' && info.as_bytes().contains(&b'`') {
        return None;
    }
    Some((first, count))
}

fn is_fence_close(raw: &str, fence_char: u8, fence_len: usize) -> bool {
    let trimmed = raw.trim_start_matches(' ');
    if raw.len() - trimmed.len() > 3 {
        return false;
    }
    let count = trimmed.bytes().take_while(|&b| b == fence_char).count();
    count >= fence_len && trimmed[count..].trim().is_empty()
}

fn is_md_block_start(s: &str) -> bool {
    if s.starts_with("####") || s.starts_with("> ") || s == ">" {
        return true;
    }
    if s.starts_with("- ") || s.starts_with("* ") || s.starts_with("+ ") {
        return true;
    }
    let digits = s.bytes().take_while(|b| b.is_ascii_digit()).count();
    digits > 0 && s[digits..].starts_with(". ")
}

fn mark_continuation(title: &mut String, parent_index: usize) {
    if title.is_empty() {
        *title = ps_db::safe_chapter_title("", parent_index);
    }
    if !title.ends_with("（续）") {
        title.push_str("（续）");
    }
}

// Fresh imports discover boundaries. Restore and re-decode replay the stored
// paragraph counts, even if the new encoding changes heading recognition.
pub(super) struct TxtChapters<R> {
    lines: txt::TextLines<R>,
    pending: Option<txt::TextLine>,
    title: String,
    chapter_count: usize,
    size: usize,
}

impl<R: BufRead> TxtChapters<R> {
    pub fn new(reader: R) -> Self {
        Self {
            lines: txt::TextLines::new(reader),
            pending: None,
            title: String::new(),
            chapter_count: 0,
            size: 0,
        }
    }

    fn next_line(&mut self) -> Result<Option<txt::TextLine>> {
        if let Some(line) = self.pending.take() {
            return Ok(Some(line));
        }
        let mut indent_bytes = 0;
        while let Some(mut line) = self.lines.next()? {
            ensure!(!line.text.contains('\0'), "invalid TXT encoding");
            // A discarded prefix of whitespace doesn't turn the first visible
            // text into a continuation. Keep counting its bytes for part splits.
            if indent_bytes != 0 {
                line.continuation = false;
                line.len += indent_bytes;
            }
            if !line.trimmed().is_empty() {
                return Ok(Some(line));
            }
            indent_bytes = if line.more { line.len } else { 0 };
        }
        Ok(None)
    }

    fn read(&mut self, count: Option<usize>) -> Result<Option<(String, Vec<String>)>> {
        let mut lines = Vec::new();
        while let Some(line) = self.next_line()? {
            let s = line.trimmed();
            let heading = !line.continuation && !line.more && is_txt_heading(s);
            if lines.is_empty() {
                if self.chapter_count == 0
                    || heading
                    || (!line.continuation && self.size < CHUNK_SPLIT_BYTES)
                {
                    self.title = if heading || (!line.more && is_page_label(s)) {
                        heading_title(s.trim_start_matches('#').trim())
                    } else {
                        ps_db::safe_chapter_title("", self.chapter_count)
                    };
                    self.chapter_count += 1;
                } else {
                    mark_continuation(&mut self.title, self.chapter_count - 1);
                }
                self.size = 0;
            } else if count.is_none() && (heading || self.size >= CHUNK_SPLIT_BYTES) {
                self.pending = Some(line);
                break;
            }
            self.size += line.len;
            lines.push(s.to_owned());
            if count == Some(lines.len()) {
                break;
            }
        }
        ensure!(count.is_none_or(|n| n == lines.len()), "TXT layout changed");
        Ok((!lines.is_empty()).then(|| (self.title.clone(), lines)))
    }

    pub fn chapter(&mut self, count: usize) -> Result<(String, Vec<String>)> {
        self.read(Some(count))?.context("TXT layout changed")
    }

    pub fn finish(mut self) -> Result<()> {
        ensure!(self.next_line()?.is_none(), "TXT layout changed");
        Ok(())
    }
}

pub(super) fn parse(reader: &mut impl BufRead, sink: &mut Sink, md: bool) -> Result<Meta> {
    if !md {
        let mut chapters = TxtChapters::new(reader);
        while let Some((title, lines)) = chapters.read(None)? {
            sink.plain(&title, &lines)?;
        }
    } else {
        let mut definitions = md::Definitions::default();
        let mut reader = txt::TextLines::new(reader);
        // An empty title lets the sink number an untitled preface. In particular,
        // a code block can start with what looks like a heading.
        let mut title = String::new();
        let mut chapter_index = 0;
        let mut lines = Vec::new();
        let mut size = 0usize;
        let mut fence_bytes = 0;
        let mut fence: Option<(u8, usize)> = None;
        let mut code_lines: Vec<String> = Vec::new();
        let mut para_buf = String::new();

        let flush_para = |para_buf: &mut String, lines: &mut Vec<String>, size: &mut usize| {
            if !para_buf.is_empty() {
                *size += para_buf.len();
                lines.push(std::mem::take(para_buf));
            }
        };

        while let Some(line) = reader.next()? {
            let len = line.len;
            let line_str = line.text.as_str();

            if let Some((fch, flen)) = fence {
                if !line.continuation && is_fence_close(line_str, fch, flen) {
                    fence = None;
                    let block = code_lines.join("\n");
                    code_lines.clear();
                    fence_bytes = 0;
                    if !block.is_empty() {
                        size += block.len();
                        definitions.code.insert((sink.n, lines.len()));
                        lines.push(block);
                    }
                } else {
                    fence_bytes += len;
                    if fence_bytes > CHUNK_SPLIT_BYTES && !code_lines.is_empty() {
                        let block = code_lines.join("\n");
                        definitions.code.insert((sink.n, lines.len()));
                        lines.push(block);
                        code_lines.clear();
                        sink.plain(&title, &lines)?;
                        lines.clear();
                        mark_continuation(&mut title, chapter_index);
                        size = 0;
                        fence_bytes = len;
                    }
                    code_lines.push(line_str.to_owned());
                }
                continue;
            }

            if !line.continuation
                && let Some(open) = parse_fence_open(line_str)
            {
                flush_para(&mut para_buf, &mut lines, &mut size);
                if size >= CHUNK_SPLIT_BYTES && !lines.is_empty() {
                    sink.plain(&title, &lines)?;
                    lines.clear();
                    size = 0;
                    mark_continuation(&mut title, chapter_index);
                }
                fence = Some(open);
                continue;
            }

            definitions.line(line_str);
            let s = line.trimmed();
            if s.is_empty() {
                flush_para(&mut para_buf, &mut lines, &mut size);
                continue;
            }

            let md_heading = if line.continuation {
                None
            } else {
                parse_md_chapter_heading(line_str)
            };
            let txt_heading = !line.continuation
                && md_heading.is_none()
                && !s.starts_with('#')
                && is_txt_heading(s);
            let is_heading = md_heading.is_some() || txt_heading;

            if is_heading {
                flush_para(&mut para_buf, &mut lines, &mut size);
                if !lines.is_empty() {
                    sink.plain(&title, &lines)?;
                    lines.clear();
                    size = 0;
                }
                if sink.n > 0 {
                    chapter_index += 1;
                }
                title = md_heading.unwrap_or_else(|| heading_title(s));
                lines.push(s.to_owned());
                size += len;
                continue;
            }

            if (!line.continuation && is_md_block_start(s)) || para_buf.len() >= CHUNK_SPLIT_BYTES {
                flush_para(&mut para_buf, &mut lines, &mut size);
            }

            if para_buf.is_empty() && size >= CHUNK_SPLIT_BYTES && !lines.is_empty() {
                sink.plain(&title, &lines)?;
                lines.clear();
                size = 0;
                mark_continuation(&mut title, chapter_index);
            }

            if title.is_empty()
                && lines.is_empty()
                && para_buf.is_empty()
                && !line.continuation
                && !line.more
                && is_page_label(s)
            {
                title = s.to_owned();
            }

            if !line.continuation && !para_buf.is_empty() {
                para_buf.push('\n');
            }
            para_buf.push_str(s);
        }

        if fence.is_some() && !code_lines.is_empty() {
            let block = code_lines.join("\n");
            size += block.len();
            definitions.code.insert((sink.n, lines.len()));
            lines.push(block);
        }
        flush_para(&mut para_buf, &mut lines, &mut size);
        if !lines.is_empty() {
            sink.plain(&title, &lines)?;
        }
        md::extract(sink, &definitions)?;
    }
    Ok(Meta::default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn txt_preface_keeps_all_prose_out_of_the_title() -> Result<()> {
        for len in [24, 50] {
            let prose = "文".repeat(len);
            let input = format!("\n{prose}\n下一段\n第一章 正文\n内容");
            let mut chapters = TxtChapters::new(input.as_bytes());
            let (title, lines) = chapters.read(None)?.unwrap();
            assert_eq!(title, "未命名章节 1");
            assert_eq!(lines, [prose.as_str(), "下一段"]);
            assert_eq!(metadata(&title, &lines, 0)["source"], "generated");
            let (title, lines) = chapters.read(None)?.unwrap();
            assert_eq!(title, "第一章 正文");
            assert_eq!(metadata(&title, &lines, 1)["display"], "existing_heading");
            chapters.finish()?;
        }
        Ok(())
    }

    #[test]
    fn txt_only_uses_exact_page_labels() -> Result<()> {
        for label in ["封面", "献词", "声明"] {
            let mut chapters = TxtChapters::new(label.as_bytes());
            let (title, lines) = chapters.chapter(1)?;
            assert_eq!(title, label);
            assert_eq!(metadata(&title, &lines, 0)["source"], "page_role");
        }
        let mut chapters = TxtChapters::new("献词写给每一位读者。\n下一段".as_bytes());
        assert_eq!(chapters.chapter(1)?.0, "未命名章节 1");
        assert_eq!(chapters.chapter(1)?.0, "未命名章节 2");
        chapters.finish()
    }

    #[test]
    fn txt_continuations_share_a_parent_across_replayed_boundaries() -> Result<()> {
        let body = "x".repeat(CHUNK_SPLIT_BYTES);
        let input = format!("第一章\n{body}\n{body}\n末段\n第二章");
        let mut fresh = TxtChapters::new(input.as_bytes());
        let mut replay = TxtChapters::new(input.as_bytes());
        for expected in ["第一章", "第一章（续）", "第一章（续）", "第二章"] {
            let (title, lines) = fresh.read(None)?.unwrap();
            assert_eq!(title, expected);
            assert_eq!(replay.chapter(lines.len())?, (title, lines));
        }
        fresh.finish()?;
        replay.finish()
    }

    fn markdown(source: &str) -> Result<Vec<(serde_json::Value, Vec<String>)>> {
        let root = tempfile::tempdir()?;
        let mut p = Partition::open(&root.path().join("personal"), "device")?;
        let path = root.path().join("book.md");
        std::fs::write(&path, source)?;
        let id = import(&mut p, &path, Mode::Copy)?;
        let mut stmt = p.db.prepare(
            "SELECT title_meta_json,coalesce(paragraphs_json,ps_inflate(paragraphs_blob))
             FROM spine_items WHERE book_id=? ORDER BY ordinal",
        )?;
        let mut rows = stmt.query([id])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            result.push((
                serde_json::from_str(&row.get::<_, String>(0)?)?,
                serde_json::from_str(&row.get::<_, String>(1)?)?,
            ));
        }
        Ok(result)
    }

    #[test]
    fn markdown_numbers_a_preface_and_preserves_real_headings() -> Result<()> {
        let preface = "文".repeat(50);
        let pages = markdown(&format!(
            "{preface}\n下一行\n# 真标题\n正文\n## 次标题 ##\n尾段"
        ))?;
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0].0["navigationTitle"], "未命名章节 1");
        assert_eq!(pages[0].0["source"], "generated");
        assert_eq!(pages[0].1, [format!("{preface}\n下一行")]);
        assert_eq!(pages[1].0["navigationTitle"], "真标题");
        assert_eq!(pages[1].0["headingLevel"], 1);
        assert_eq!(pages[2].0["navigationTitle"], "次标题");
        assert_eq!(pages[2].0["headingLevel"], 2);
        Ok(())
    }

    #[test]
    fn markdown_never_uses_code_as_a_heading_even_at_eof() -> Result<()> {
        for source in ["```text\n# 代码首行\n```", "~~~\n# 代码首行"] {
            let pages = markdown(source)?;
            assert_eq!(pages.len(), 1);
            assert_eq!(pages[0].0["navigationTitle"], "未命名章节 1");
            assert_eq!(pages[0].0["source"], "generated");
            assert_eq!(pages[0].0["display"], "none");
            assert_eq!(pages[0].1, ["# 代码首行"]);
        }
        Ok(())
    }

    #[test]
    fn split_code_keeps_its_parent_until_the_next_real_heading() -> Result<()> {
        let code = "x".repeat(CHUNK_SPLIT_BYTES);
        let pages = markdown(&format!("# 示例\n~~~\n{code}\n# 仍是代码\n~~~\n# 下一章"))?;
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0].0["navigationTitle"], "示例");
        assert_eq!(pages[1].0["navigationTitle"], "示例（续）");
        assert_eq!(pages[1].0["display"], "none");
        assert_eq!(pages[1].1, ["# 仍是代码"]);
        assert_eq!(pages[2].0["navigationTitle"], "下一章");
        Ok(())
    }
}
