//! EPUB references belong to the source spine. Resolve their destination documents
//! only after the final paragraph text (including any image slots) is known.
use super::{Sink, archive};
use anyhow::Result;
use percent_encoding::percent_decode_str;
use roxmltree::Node;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::ops::Range;
use zip::ZipArchive;

const OPS: &str = "http://www.idpf.org/2007/ops";
const MAX_REFERENCES: usize = 8192;
const MAX_BODY: usize = 16384;

fn tokens<'a>(node: Node<'a, '_>) -> impl Iterator<Item = &'a str> {
    [
        node.attribute((OPS, "type")),
        node.attribute("role"),
        node.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
}

mod markers;
use crate::publisher_styles::{heading_level, role};
use std::{collections::BTreeMap, rc::Rc};

pub(super) fn identifier<'a>(n: Node<'a, '_>) -> Option<&'a str> {
    n.attribute("id")
        .or_else(|| n.attribute(("http://www.w3.org/XML/1998/namespace", "id")))
        .or_else(|| n.attribute("name"))
}
fn kind(n: Node) -> Option<&'static str> {
    tokens(n).find_map(|s| {
        let word = s.to_ascii_lowercase();
        let token = word.trim_start_matches("doc-");
        let token = [
            "kindle", "duokan", "calibre", "ibooks", "kobo", "weread", "wechat", "ireader",
            "zhangyue", "pandoc", "mso",
        ]
        .into_iter()
        .find_map(|vendor| token.strip_prefix(vendor))
        .unwrap_or(token)
        .trim_start_matches(['-', '_']);
        Some(match token {
            "glossref" | "glossdef" | "glossary" => "glossary",
            "biblioref" | "biblioentry" | "bibliography" | "citation" => "citation",
            "annotation" | "annoref" => "annotation",
            "endnote" | "endnotes" | "rearnote" | "rearnotes" | "endnotereference"
            | "endnotetext" => "endnote",
            "footnote" | "footnotes" | "notes" | "noteref" | "zhushi" | "footnote-ref"
            | "footnote-link" | "footnote-item" | "footnote-content" | "note-link"
            | "footnotemark" | "footnotetext" | "footnotereference" | "fnref" | "note-ref"
            | "footnote-reference" | "footnote-anchor" => "footnote",
            _ => return None,
        })
    })
}
fn conventional(id: &str) -> Option<&'static str> {
    let lower = id.to_ascii_lowercase();
    let s = lower.trim_start_matches(['_', '-']);
    for prefix in [
        "fn",
        "ftn",
        "edn",
        "footnote",
        "footnotetext",
        "endnote",
        "note",
        "zhu",
        "bib",
        "cite",
        "gloss",
        "n",
    ] {
        if let Some(num) = s.strip_prefix(prefix) {
            let num = num.trim_start_matches(['-', '_', ':', '.']);
            if !num.is_empty()
                && num.starts_with(|c: char| c.is_ascii_digit())
                && num
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '-' | '_' | '.'))
            {
                return Some(match prefix {
                    "edn" | "endnote" => "endnote",
                    "bib" | "cite" => "citation",
                    "gloss" => "glossary",
                    _ => "footnote",
                });
            }
        }
    }
    None
}
fn reference_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    ["fnref", "ftnref", "ednref", "footnotemark"]
        .iter()
        .any(|s| {
            lower
                .trim_start_matches('_')
                .strip_prefix(s)
                .is_some_and(|v| {
                    v.trim_start_matches(['-', '_'])
                        .starts_with(|c: char| c.is_ascii_digit())
                })
        })
}
pub(super) fn noteref(n: Node) -> bool {
    kind(n).is_some()
        && (matches!(
            n.tag_name().name(),
            "a" | "span" | "sup" | "img" | "i" | "b"
        ))
        || identifier(n).is_some_and(reference_id)
}
fn navigation(n: Node) -> Option<&'static str> {
    tokens(n)
        .find_map(|t| {
            Some(match t.to_ascii_lowercase().trim_start_matches("doc-") {
                "toc" | "mulu" | "contents" | "table-of-contents" | "toc-item" | "tocentry"
                | "toc-list" => "toc",
                "page-list" | "pageref" | "pagebreak" | "page-reference" => "page_reference",
                "index" | "indexref" | "index-reference" => "index_reference",
                "landmarks" | "navigation" => "nav",
                "backlink" | "footnote-back" | "footnote-backref" => "backlink",
                _ => return None,
            })
        })
        .or_else(|| n.has_tag_name("nav").then_some("nav"))
}
fn backlink(s: &str) -> bool {
    matches!(
        s.trim(),
        "↑" | "↩" | "↩︎" | "返回" | "返回正文" | "回" | "返" | "return" | "back" | "↵"
    )
}
fn excluded(n: Node) -> bool {
    matches!(
        n.tag_name().name(),
        "head"
            | "script"
            | "style"
            | "iframe"
            | "object"
            | "template"
            | "svg"
            | "form"
            | "rt"
            | "rp"
            | "rtc"
            | "noscript"
    )
}

fn destination<'z>(
    doc: &'z str,
    href: &str,
    entries: &archive::Entries<'z>,
) -> Option<(&'z str, String)> {
    let href = href.trim();
    if href.is_empty() {
        return None;
    }
    let (path, fragment) = href.split_once('#').unwrap_or((href, ""));
    let fragment = percent_decode_str(fragment).decode_utf8().ok()?;
    if fragment.contains('#') || fragment.chars().any(char::is_control) {
        return None;
    }
    let target = if path.is_empty() {
        doc
    } else {
        let decoded = percent_decode_str(path).decode_utf8().ok()?;
        if decoded.contains(['?', '#', '\\', ':'])
            || decoded.chars().any(char::is_control)
            || (decoded != path
                && decoded.split('/').filter(|part| *part == "..").count()
                    > path.split('/').filter(|part| *part == "..").count())
        {
            return None;
        }
        // The archive resolver normalizes relative paths, including legitimate
        // sibling directories, and rejects absolute paths and escapes above root.
        entries.resolve(doc, path)?
    };
    Some((target, fragment.into_owned()))
}

mod resolve;
pub(super) use resolve::{Notes, Resolved, references};
// Compare non-space characters in document order. Only the stored paragraphs
// define real offsets, including image slots and legacy ruby readings.
fn walk_text(
    body: Node,
    lines: &[String],
    skip_ruby: bool,
    mut visit: impl FnMut(Node, usize, usize, usize, usize),
) -> bool {
    let mut output = lines
        .iter()
        .enumerate()
        .flat_map(|(p, line)| {
            let mut utf16 = 0;
            line.char_indices().filter_map(move |(byte, c)| {
                let offset = utf16;
                utf16 += c.len_utf16();
                (!c.is_whitespace()).then_some((p, byte, offset, c))
            })
        })
        .peekable();
    let mut last = None;
    for node in archive::text_nodes(body) {
        if skip_ruby
            && node
                .ancestors()
                .any(|n| matches!(n.tag_name().name(), "rt" | "rp" | "rtc" | "template"))
        {
            continue;
        }
        for c in node
            .text()
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_whitespace())
        {
            // An older book stored the icon as an image or dropped it entirely.
            // Render its button outside the text rather than consuming a glyph.
            if c == '※'
                && node
                    .parent_element()
                    .is_some_and(|n| n.has_attribute("data-ps-note-icon"))
                && output.peek().is_none_or(|v| v.3 != c)
            {
                if let Some(p) = last.or_else(|| output.peek().map(|v| v.0)) {
                    visit(node, p, 0, 0, 0);
                }
                continue;
            }
            let Some((p, byte, offset, actual)) = output.next() else {
                return false;
            };
            if c != actual {
                return false;
            }
            visit(node, p, byte, offset, c.len_utf8());
            last = Some(p);
        }
    }
    output.next().is_none()
}

fn note_text(
    node: Node,
    path: &str,
    entries: &archive::Entries,
    origins: &HashSet<(&str, String)>,
) -> Option<String> {
    let mut body = String::new();
    let mut space = false;
    let mut paragraph = false;
    let mut skip_until = 0;
    let mut remaining = MAX_BODY + 1;
    for n in node.descendants() {
        if n.range().start < skip_until {
            continue;
        }
        if excluded(n) {
            skip_until = n.range().end;
            continue;
        }
        if n.has_tag_name("a") {
            let label: String = n
                .descendants()
                .filter(|n| n.is_text())
                .filter_map(|n| n.text())
                .collect();
            if tokens(n).any(|s| matches!(s, "backlink" | "doc-backlink"))
                || backlink(&label)
                || n.attribute("href")
                    .and_then(|h| destination(path, h, entries))
                    .is_some_and(|d| origins.contains(&d))
            {
                skip_until = n.range().end;
                continue;
            }
        }
        if matches!(
            n.tag_name().name(),
            "p" | "li" | "div" | "br" | "dd" | "blockquote"
        ) {
            paragraph = true;
        }
        if !n.is_text() {
            continue;
        }
        for c in n.text().unwrap_or_default().chars() {
            if c.is_whitespace() {
                space = true;
                continue;
            }
            if (space || paragraph) && !body.is_empty() {
                let sep = if paragraph { "\n\n" } else { " " };
                if remaining <= sep.len() {
                    body.push_str(&sep[..remaining]);
                    return Some(body);
                }
                body.push_str(sep);
                remaining -= sep.len();
            }
            paragraph = false;
            space = false;
            body.push(c);
            remaining -= 1;
            if remaining == 0 {
                return Some(body);
            }
        }
    }
    (!body.is_empty()).then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Mode, Partition, import};
    use std::{
        io::Write,
        path::{Path, PathBuf},
    };
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn fixture(root: &Path, body: &str, notes: &str) -> Result<PathBuf> {
        fixture_spine(root, body, notes, false)
    }
    fn fixture_spine(root: &Path, body: &str, notes: &str, linear: bool) -> Result<PathBuf> {
        let path = root.join("notes.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let page = format!(r#"<html xmlns:epub="{OPS}"><body>{body}</body></html>"#);
        for (name, text) in [
            (
                "META-INF/container.xml",
                r#"<container><rootfile full-path="book.opf"/></container>"#,
            ),
            (
                "book.opf",
                r#"<package><manifest>
                <item id="text" href="text/page.xhtml" media-type="application/xhtml+xml"/>
                <item id="end" href="end%20notes.xhtml" media-type="application/xhtml+xml"/>
                <item id="slot" href="slot.png" media-type="image/png"/>
                </manifest><spine><itemref idref="text"/></spine></package>"#,
            ),
            ("text/page.xhtml", page.as_str()),
            ("end notes.xhtml", notes),
            ("slot.png", ""),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            if linear && name == "book.opf" {
                zip.write_all(
                    text.replace("</spine>", r#"<itemref idref="end"/></spine>"#)
                        .as_bytes(),
                )?;
            } else {
                zip.write_all(text.as_bytes())?;
            }
        }
        zip.finish()?;
        Ok(path)
    }

    #[test]
    fn copyright_and_toc_links_override_numeric_note_ids() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        for title in ["版权页", "目錄", "Contents"] {
            let body = format!(
                r#"<h1>{title}</h1><p><a href="../end%20notes.xhtml#fn1">1</a><a href="../end%20notes.xhtml#fn1">标题</a></p><p>甲①</p><p>① 乙</p>"#
            );
            let path = fixture(
                dir.path(),
                &body,
                r#"<body><aside id="fn1">不应提取</aside></body>"#,
            )?;
            let id = import(&mut p, &path, Mode::Link)?;
            assert!(p.db.query_row("SELECT count(*)=2 AND min(channel='navigation')=1 AND NOT EXISTS(SELECT 1 FROM epub_definitions) FROM epub_links WHERE book_id=?",[id],|r|r.get::<_,bool>(0))?);
        }
        Ok(())
    }
    #[test]
    fn marker_families_and_negative_evidence() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let mut labels: Vec<String> = [
            "[5]",
            "⁴",
            "(2)",
            "（3）",
            "【1】",
            "〔1〕",
            "［1］",
            "{1}",
            "「1」",
            "〈1〉",
            "注1",
            "译注1",
            "编注1",
            "校注1",
            "原注1",
            "作者注1",
            "按1",
            "脚注1",
            "尾注1",
            "*",
            "**",
            "***",
            "†",
            "‡",
            "§",
            "¶",
            "※",
            "Ⅲ",
            "ᵃ",
            "<sup>iv</sup>",
            "<sup>b</sup>",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        labels.extend(
            "⁰¹²³⁵⁶⁷⁸⁹"
                .chars()
                .chain('①'..='⑳')
                .chain('㉑'..='㉟')
                .chain('㊱'..='㊿')
                .chain('❶'..='❿')
                .chain('⑴'..='⒇')
                .map(|c| c.to_string()),
        );
        let mut body = format!("<p>𠮷[5]⁴、{}</p>", labels[2..].join("、"));
        body.push_str("<p>x² 10³ m² x<sup>2</sup> 2026年1月2日 [2025] 1.项目</p><pre>甲[5]</pre><p><code>代码①</code></p><ol><li>普通项①</li></ol><h2>注释</h2>");
        for (i, label) in labels.iter().enumerate() {
            let def = label
                .replace("译注", "譯註")
                .replace("编注", "編註")
                .replace("脚注", "腳註");
            body.push_str(&format!("<p>{def} 正文{i}</p>"));
        }
        let file = fixture(dir.path(), &body, "<body/>")?;
        import(&mut p, &file, Mode::Link)?;
        let rows=p.db.prepare("SELECT label,body_text,start_utf16 FROM epub_links JOIN epub_definitions USING(book_id,generation,definition_id) ORDER BY ordinal")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (i, label) in labels.iter().enumerate() {
            let plain = label.replace("<sup>", "").replace("</sup>", "");
            assert_eq!(
                rows.get(i).map(|r| (&r.0, &r.1)),
                Some((&plain, &format!("正文{i}"))),
                "marker {label}"
            );
        }
        assert_eq!(rows.len(), labels.len());
        assert_eq!((rows[0].2, rows[1].2), (2, 5));
        Ok(())
    }
    #[test]
    fn endnotes_scope_and_whole_document_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture_spine(
            dir.path(),
            r#"<h1>第一章</h1><p>正文[1]和①以及译注1</p><p><a href="../end%20notes.xhtml">注释页</a></p>"#,
            "<body><h1>尾注</h1><h2>第一章</h2><p>[1] 甲</p><p>① 乙</p><p>譯註1 丙</p><h2>第二章</h2><p>[1] 丁</p></body>",
            true,
        )?;
        import(&mut p, &file, Mode::Link)?;
        assert!(p.db.query_row("SELECT count(*)=3 AND count(DISTINCT series_key)=3 AND min(target_chapter)=1 AND max(target_chapter)=1 AND max(body_text='丁')=0 FROM epub_definitions",[],|r|r.get::<_,bool>(0))?);
        assert!(p.db.query_row("SELECT count(*)=1 FROM epub_links WHERE channel='navigation' AND target_chapter=1 AND target_paragraph IS NULL",[],|r|r.get::<_,bool>(0))?);
        let file = fixture(
            dir.path(),
            r#"<p>书<a epub:type="noteref" href="../end%20notes.xhtml">①</a></p>"#,
            "<body><aside>独立注释</aside></body>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        assert!(p.db.query_row("SELECT count(*)=1 FROM epub_definitions WHERE fragment IS NULL AND target_chapter IS NULL AND body_text='独立注释'",[],|r|r.get::<_,bool>(0))?);
        Ok(())
    }

    #[test]
    fn illustrated_repeated_labels_use_final_utf16_offsets_and_distinct_documents() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>序</p><img src="../slot.png"/><p>𠮷1 &amp; <a epub:type="noteref" href="#fn1"><sup>1</sup></a>、<a role="doc-noteref" href="../end%20notes.xhtml#fn1">②</a>再<a href="#fn1">1</a>[黑幕]</p>
            <aside id="fn1"><p>同<em>页</em></p><a href="#back">返</a><script>bad()</script><p>注</p></aside>"##,
            r#"<body><li id="fn1" role="doc-endnote">跨文件</li></body>"#,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        let json: String = p.db.query_row(
            "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items WHERE book_id=?",
            [&book],
            |r| r.get(0),
        )?;
        let lines: Vec<String> = serde_json::from_str(&json)?;
        assert_eq!(&lines[..3], ["序", "", "𠮷1 & 1、②再1[黑幕]"]);
        let mut st = p.db.prepare(
            "SELECT paragraph_index,label,body_text,start_utf16,end_utf16 FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
             WHERE book_id=? ORDER BY ordinal",
        )?;
        let rows = st
            .query_map([&book], |r| {
                Ok((
                    r.get::<_, usize>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, usize>(3)?,
                    r.get::<_, usize>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            [
                (2, "1".into(), "同页\n\n注".into(), 6, 7),
                (2, "②".into(), "跨文件".into(), 8, 9),
                (2, "1".into(), "同页\n\n注".into(), 10, 11),
            ]
        );
        Ok(())
    }

    #[test]
    fn plain_text_uses_existing_paragraphs_and_reimport_only_rebuilds_notes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>甲<sup><a href="../end%20notes.xhtml#n"> 𠮷 </a></sup>乙</p>"##,
            r#"<body><aside id="n">尾注</aside></body>"#,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        let note = |db: &rusqlite::Connection| -> rusqlite::Result<(String, usize, usize, usize)> {
            db.query_row(
                "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)),paragraph_index,start_utf16,end_utf16
                 FROM spine_items JOIN epub_links l ON spine_items.id=l.spine_id JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation AND d.definition_id=l.definition_id
                 WHERE spine_items.book_id=? AND title='kept' AND label='𠮷' AND body_text='尾注'",
                [&book],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        };
        p.db.execute(
            "UPDATE spine_items SET title='kept' WHERE book_id=?",
            [&book],
        )?;
        let current = (r#"["甲 𠮷 乙"]"#.to_owned(), 0, 2, 4);
        assert_eq!(note(&p.db)?, current);
        assert_eq!(p.db.execute("DELETE FROM epub_links", [])?, 1);
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, current);
        // A pre-upgrade book keeps the original split layout and offsets.
        assert_eq!(p.db.execute("DELETE FROM epub_links", [])?, 1);
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=? WHERE book_id=?",
            params![serde_json::to_string(&["甲", "𠮷", "乙"])?, book],
        )?;
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, (r#"["甲","𠮷","乙"]"#.to_owned(), 1, 0, 2));
        p.db.execute("DELETE FROM spine_items WHERE book_id=?", [&book])?;
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)", [], |r| r
                .get::<_, usize>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn rejects_external_traversal_scripts_cycles_and_unverified_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<a href="https://example.invalid/#fn">a</a><a href="//host/#fn">b</a>
            <a href="javascript:bad()#fn">c</a><a href="../../text/page.xhtml#fn">d</a>
            <a href="%2e%2e/text/page.xhtml#fn">e</a><a href="#fnMissing">f</a>
            <sup><a href="#ordinary">g</a></sup><a href="#fnFalse">h</a>
            <a role="doc-noteref" href="#loop">i</a><a id="loop" role="doc-noteref" href="#loop">j</a>
            <a role="doc-noteref" href="#onlyScript">k</a><script id="onlyScript">bad()</script>
            <aside id="fn">hidden</aside><p id="ordinary">chapter</p><p id="fnFalse">text</p>
            <p id="fnSelf">self<a href="#fnSelf">self</a></p>
            <sup><a id="r" href="#ok">yes</a></sup><p id="ok">verified<a href="#r">return</a></p>"##,
            "<body/>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        let labels: String = p.db.query_row(
            "SELECT group_concat(label || body_text) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(labels, "yesverified");
        Ok(())
    }

    #[test]
    fn semantics_icons_backlinks_and_book_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>甲<a class="duokan-footnote" href="#ftn1"><img src="icon.png"/></a><a role="doc-biblioref" href="#bib3">文献3</a><a epub:type="glossref" href="#word">词</a><a epub:type="annoref" href="#entry">批</a><a id="a1" href="#other">另见</a><a href="#n4">⑳</a></p>
        <aside class="duokan-footnote-item" id="ftn1"><p>上</p><p>下</p></aside>
        <li role="doc-biblioentry" id="bib3">见<a href="book">书名</a><a role="doc-backlink" href="#r">回</a></li>
        <dd id="word">释义</dd><p id="entry">批语</p><p id="other">正文<a href="#a1">返回</a></p><p id="n4">注</p>"##,
            "<body/>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        let rows=p.db.prepare("SELECT l.kind,body_text,l.target_paragraph FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id) WHERE l.target_chapter=0 ORDER BY ordinal")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0], ("footnote".into(), "上\n\n下".into(), 1));
        assert_eq!(rows[1], ("citation".into(), "见书名".into(), 3));
        assert_eq!(rows[2].0, "glossary");
        assert_eq!(rows[3].0, "annotation");
        assert_eq!(rows[4].0, "footnote");
        assert_eq!(
            p.db.query_row(
                "SELECT kind FROM epub_links WHERE label='另见'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "internal_link"
        );
        Ok(())
    }
    #[test]
    fn resolves_spine_backlinks_and_legacy_icons_without_changing_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture_spine(
            dir.path(),
            r#"<p>甲<a class="duokan-footnote" href="../end%20notes.xhtml#ftn2"><img src="icon.png"/></a>乙<a id="here" href="../end%20notes.xhtml#there">参照</a></p>"#,
            r#"<body><p>序</p><p id="ftn2">注释</p><p id="there">卷二<a href="text/page.xhtml#here">回</a></p></body>"#,
            true,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=? WHERE book_id=? AND ordinal=0",
            params![r#"["甲乙参照"]"#, book],
        )?;
        import(&mut p, &file, Mode::Link)?;
        let count:usize=p.db.query_row("SELECT count(*) FROM epub_links WHERE target_chapter=1 AND ((source_kind='point' AND target_paragraph=1) OR (kind='internal_link' AND target_paragraph=2 AND start_utf16=2))",[],|r|r.get(0))?;
        assert_eq!(count, 2);
        Ok(())
    }
    #[test]
    fn limits_references_and_unicode_body_without_truncating_source() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let body = format!(
            r#"<p>{}</p><aside id="fn">{}</aside>"#,
            r##"<a role="doc-noteref" href="#fn">1</a>"##.repeat(4097),
            "𠮷".repeat(16400)
        );
        let file = fixture(dir.path(), &body, "<body/>")?;
        import(&mut p, &file, Mode::Link)?;
        let counts: (usize, usize, usize) = p.db.query_row(
            "SELECT count(*),min(length(body_text)),json_array_length(coalesce(paragraphs_json,ps_inflate(paragraphs_blob)))
             FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id) JOIN spine_items ON spine_id=spine_items.id",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(counts, (4097, 16384, 2));
        assert!(p.db.query_row(
            "SELECT count(*)=1 AND min(truncated)=1 FROM epub_definitions",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        let text: String = p.db.query_row(
            "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&text)?,
            ["1".repeat(4097), "𠮷".repeat(16400)]
        );
        Ok(())
    }
}
