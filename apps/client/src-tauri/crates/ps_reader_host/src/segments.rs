//! One coordinate system for indexed text, inline notes and the reader.
//! Ruby readings and inline pictures consume no text offsets. Standalone
//! pictures keep a paragraph per occurrence, including repeated assets.
use ego_tree::{NodeRef, iter::Edge};
use scraper::{Node, node::Element};

pub fn illustrated_lines(html: &str) -> Vec<(String, Option<usize>)> {
    classified_lines(html, |_, _| false).lines
}

#[derive(Debug)]
pub struct ImageSlot {
    /// Source order among valid reader images. A definition may leave a gap.
    pub occurrence: usize,
    pub image: usize,
    pub paragraph: usize,
    pub offset_utf16: Option<usize>,
}
pub struct Segments {
    pub lines: Vec<(String, Option<usize>)>,
    pub slots: Vec<ImageSlot>,
}
pub fn classified_lines(html: &str, mut inline: impl FnMut(usize, usize) -> bool) -> Segments {
    let fragment = scraper::Html::parse_fragment(html);
    let mut lines = Lines::default();
    let mut slots = Vec::new();
    let mut next_occurrence = 0;
    for edge in fragment.root_element().traverse() {
        match edge {
            Edge::Open(n) => match n.value() {
                Node::Text(t) => lines.text(t),
                Node::Element(e) => {
                    lines.open(e);
                    if e.name() == "img"
                        && lines.skip == 0
                        && let Some(i) = e.attr("src").and_then(super::image_index)
                    {
                        // Keep the classifier's source ordinal even when a note
                        // image has no reading paragraph or slot of its own.
                        let occurrence = next_occurrence;
                        next_occurrence += 1;
                        if lines.note_depth > 0 {
                            continue;
                        }
                        let offset_utf16 = if inline(occurrence, i) {
                            if lines.buf.trim().is_empty() {
                                lines.empty_inline = true;
                            }
                            Some(lines.buf.trim_start().encode_utf16().count())
                        } else {
                            lines.flush();
                            None
                        };
                        slots.push(ImageSlot {
                            occurrence,
                            image: i,
                            paragraph: lines.out.len(),
                            offset_utf16,
                        });
                        if offset_utf16.is_none() {
                            lines.out.push((String::new(), Some(i)));
                        }
                    }
                }
                _ => {}
            },
            Edge::Close(n) => {
                if let Some(e) = n.value().as_element() {
                    if lines.skip == 0
                        && lines.note_depth == 0
                        && e.name() == "p"
                        && continues_after_note(n)
                    {
                        continue;
                    }
                    lines.close(e.name())
                }
            }
        }
    }
    Segments {
        lines: lines.finish(),
        slots,
    }
}

fn is_block(tag: &str) -> bool {
    matches!(
        tag,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "body"
            | "caption"
            | "center"
            | "dd"
            | "details"
            | "div"
            | "dl"
            | "dt"
            | "fieldset"
            | "figcaption"
            | "figure"
            | "footer"
            | "form"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hgroup"
            | "hr"
            | "li"
            | "main"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "summary"
            | "table"
            | "tbody"
            | "td"
            | "tfoot"
            | "th"
            | "thead"
            | "tr"
            | "ul"
    )
}
fn is_skipped(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "template" | "rt" | "rp" | "rtc")
}

// Definitions share vocabulary with inline links and icons. Only structural
// containers may own a definition; ordinary sidebars and lists are prose.
fn is_note_definition(e: &Element) -> bool {
    if !matches!(
        e.name(),
        "aside" | "li" | "div" | "p" | "section" | "ol" | "ul" | "dl" | "dd" | "footer"
    ) {
        return false;
    }
    let mut definition = false;
    for word in ["epub:type", "ops:type", "role", "class"]
        .into_iter()
        .filter_map(|name| e.attr(name))
        .flat_map(str::split_ascii_whitespace)
    {
        let lower = word.to_ascii_lowercase();
        let token = lower.strip_prefix("doc-").unwrap_or(&lower);
        let token = token.strip_prefix("duokan-").unwrap_or(token);
        match token {
            "noteref" | "endnoteref" | "footnote-ref" | "endnote-ref" | "note-ref"
            | "note-icon" | "fnref" => return false,
            "footnote" | "footnotes" | "endnote" | "endnotes" | "rearnote" | "rearnotes"
            | "footnote-item" | "endnote-item" | "footnote-content" | "endnote-content"
            | "footnotetext" | "endnotetext" | "footnote-text" | "endnote-text" | "note-text"
            | "zhushi" | "zhushi-content" | "notes" => definition = true,
            _ => {}
        }
    }
    definition
        || e.attr("id")
            .or_else(|| e.attr("xml:id"))
            .is_some_and(note_id)
}

fn note_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    let id = lower.trim_start_matches(['_', '-']);
    ["fn", "ftn", "edn", "footnote", "endnote", "note", "zhu"]
        .iter()
        .any(|prefix| {
            let Some(suffix) = id.strip_prefix(prefix) else {
                return false;
            };
            let number = suffix.trim_start_matches(['-', '_', ':', '.']);
            number.starts_with(|c: char| c.is_ascii_digit())
                && number
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
        })
}

// HTML5 closes <p> before a nested block, then inserts an empty <p> at the
// unmatched </p>. Keep the buffer only for that repaired inline continuation.
fn continues_after_note(p: NodeRef<'_, Node>) -> bool {
    let mut saw_note = false;
    for sibling in p.next_siblings() {
        if let Some(e) = sibling.value().as_element() {
            if is_note_definition(e) {
                saw_note = true;
            } else if is_block(e.name()) {
                return saw_note && e.name() == "p" && sibling.first_child().is_none();
            } else if !saw_note {
                return false;
            }
        } else if !saw_note
            && sibling
                .value()
                .as_text()
                .is_some_and(|t| !t.trim().is_empty())
        {
            return false;
        }
    }
    false
}
fn is_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c')
}
/// 源文件在汉字、假名之间折行时，折行处不应多出空格。
fn is_wide(c: char) -> bool {
    matches!(c as u32,
        0x2014 | 0x2018..=0x201D | 0x2026 | 0x2E80..=0xA4CF | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x3FFFF)
}

#[derive(Default)]
struct Lines {
    out: Vec<(String, Option<usize>)>,
    buf: String,
    gap: Option<bool>,
    pre: usize,
    skip: usize,
    note_depth: usize,
    empty_inline: bool,
}
impl Lines {
    fn open(&mut self, element: &Element) {
        let tag = element.name();
        if self.skip > 0 || is_skipped(tag) {
            self.skip += 1;
        } else if self.note_depth > 0 || is_note_definition(element) {
            self.note_depth += 1;
        } else if tag == "br" {
            self.line_break();
        } else if is_block(tag) {
            self.flush();
            self.pre += usize::from(tag == "pre");
        }
    }
    fn close(&mut self, tag: &str) {
        if self.skip > 0 {
            self.skip -= 1;
        } else if self.note_depth > 0 {
            self.note_depth -= 1;
        } else if is_block(tag) {
            self.flush();
            if tag == "pre" {
                self.pre = self.pre.saturating_sub(1);
            }
        }
    }
    fn line_break(&mut self) {
        self.gap = None;
        if self.pre == 0 && self.buf.ends_with('\n') {
            self.flush();
        } else {
            self.buf.push('\n');
        }
    }
    fn text(&mut self, s: &str) {
        if self.skip > 0 || self.note_depth > 0 {
            return;
        }
        if self.pre > 0 {
            self.buf.push_str(s);
            return;
        }
        for c in s.chars() {
            if is_space(c) {
                let newline = self.gap.unwrap_or(false) || c == '\n';
                self.gap = Some(newline);
                continue;
            }
            if let Some(newline) = self.gap.take()
                && let Some(last) = self.buf.chars().next_back()
                && last != '\n'
                && !(newline && is_wide(last) && is_wide(c))
            {
                self.buf.push(' ');
            }
            self.buf.push(c);
        }
    }
    fn flush(&mut self) {
        self.gap = None;
        let line = if self.pre > 0 {
            self.buf.trim_matches(['\n', '\r']).trim_end()
        } else {
            self.buf.trim()
        };
        if !line.trim().is_empty() {
            self.out.push((line.to_owned(), None));
        } else if self.empty_inline {
            self.out.push((String::new(), None));
        }
        self.empty_inline = false;
        self.buf.clear();
    }
    fn finish(mut self) -> Vec<(String, Option<usize>)> {
        self.flush();
        self.out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hidden_picture_does_not_reclassify_later_uses_of_the_same_asset() {
        let html = r##"<p>𠮷<ruby>甲<rt><img src="psimg:8"></rt></ruby><img src="psimg:5">乙</p>
            <div role="doc-footnote"><img src="psimg:5"><p>注</p></div>
            <figure><img src="psimg:5"></figure>
            <p><a href="#fn2" class="duokan-footnote"><img src="psimg:5"></a>丙</p>"##;
        let segments = classified_lines(html, |occurrence, _| matches!(occurrence, 0 | 3));
        assert_eq!(
            segments.lines,
            [
                ("𠮷甲乙".into(), None),
                ("".into(), Some(5)),
                ("丙".into(), None)
            ]
        );
        let slots: Vec<_> = segments
            .slots
            .iter()
            .map(|s| (s.occurrence, s.image, s.paragraph, s.offset_utf16))
            .collect();
        assert_eq!(
            slots,
            [(0, 5, 0, Some(3)), (2, 5, 1, None), (3, 5, 2, Some(0))]
        );
    }

    #[test]
    fn inline_aside_keeps_one_selection_across_the_reference() {
        let html = r##"<p>𠮷<a role="doc-noteref" href="#fn1"><img src="psimg:7"></a><aside id="fn1"><p>解释</p></aside>甲<ruby>乙<rt>yǐ</rt></ruby><img src="psimg:7">丙</p>
            <aside id="ftn-2">段后注</aside><p>丁</p>"##;
        let segments = classified_lines(html, |_, _| true);
        assert_eq!(
            segments.lines,
            [("𠮷甲乙丙".into(), None), ("丁".into(), None)]
        );
        let offsets: Vec<_> = segments
            .slots
            .iter()
            .map(|s| (s.paragraph, s.offset_utf16))
            .collect();
        assert_eq!(offsets, [(0, Some(2)), (0, Some(4))]);
    }

    #[test]
    fn keep_real_lists_sidebars_and_reference_labels() {
        let html = r#"<aside>旁白</aside><li id="fnref2">条目</li>
            <div class="notes-in-text"><p id="fnFalse">文<sup class="footnote">1</sup></p></div>
            <p role="doc-noteref" class="footnote">注号</p>
            <div id="edn_3">尾注</div><p>后文</p>"#;
        assert_eq!(
            illustrated_lines(html),
            [
                ("旁白".into(), None),
                ("条目".into(), None),
                ("文1".into(), None),
                ("注号".into(), None),
                ("后文".into(), None),
            ]
        );
    }

    #[test]
    fn nested_definitions_do_not_add_paragraphs_or_swallow_following_prose() {
        let raw = r#"<p>甲</p><aside epub:type="footnote" id="fn1">
            <p>第一行<br>续</p><div><p>第二行</p></div></aside><p>乙</p>
            <ol><li role="listitem doc-endnote"><p>尾注</p><pre>续行</pre></li>
            <li>正文列表</li></ol><div class="x duokan-footnote-item">注释</div>
            <div>丙</div><section epub:type="backmatter rearnotes">
            <h2>注释</h2><ol><li>另一条</li></ol></section><p>丁</p>"#;
        assert_eq!(
            illustrated_lines(raw),
            [
                ("甲".into(), None),
                ("乙".into(), None),
                ("正文列表".into(), None),
                ("丙".into(), None),
                ("丁".into(), None),
            ]
        );
    }
}
