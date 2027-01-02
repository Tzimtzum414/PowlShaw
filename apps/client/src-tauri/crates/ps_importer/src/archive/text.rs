use anyhow::{Context, Result, ensure};
use ps_reader_host::ImageSlot;
use std::borrow::Cow;

/// Match the classifications passed to `ps_reader_host::classified_lines`.
/// Dimensions and alt text do not override a resolved inline classification.
pub(super) fn inline_kind(kind: &str) -> bool {
    matches!(kind, "glyph" | "inline" | "formula" | "note-icon")
}

/// Validate in source order. A skipped image may leave an occurrence gap,
/// and adjacent images can share one UTF-16 position, even for the same raster.
pub(super) fn validate_inline_slots<'a>(
    lines: &[String],
    slots: impl IntoIterator<Item = (&'a ImageSlot, &'a str)>,
) -> Result<()> {
    let mut previous = None;
    let mut current = None;
    let mut chars = "".chars();
    let mut position = 0usize;
    for (slot, kind) in slots {
        let occurrence = slot.occurrence;
        ensure!(
            previous.is_none_or(|id| id < occurrence),
            "duplicate or reversed image occurrence {occurrence}"
        );
        previous = Some(occurrence);
        if !inline_kind(kind) {
            continue;
        }
        let paragraph = slot.paragraph;
        let offset = slot
            .offset_utf16
            .with_context(|| format!("missing inline offset at occurrence {occurrence}"))?;
        if current != Some(paragraph) {
            ensure!(
                current.is_none_or(|previous| previous < paragraph),
                "out-of-order inline paragraph at occurrence {occurrence}"
            );
            chars = lines
                .get(paragraph)
                .with_context(|| format!("missing inline paragraph at occurrence {occurrence}"))?
                .chars();
            current = Some(paragraph);
            position = 0;
        }
        // Equal offsets consume no text. Crossing a surrogate pair overshoots
        // only if the requested offset lies between its two code units.
        while position < offset {
            let ch = chars.next().with_context(|| {
                format!("inline offset past paragraph at occurrence {occurrence}")
            })?;
            position += ch.len_utf16();
        }
        ensure!(
            position == offset,
            "invalid UTF-16 boundary or reversed offset at occurrence {occurrence}"
        );
    }
    Ok(())
}

/// Punctuation, bare numbers and circled/superscript note numbers cannot
/// establish that the adjacent picture occupies a position within a word.
pub(super) fn prose_word(s: &str) -> bool {
    s.chars().any(|c| c.is_alphabetic() && !c.is_numeric())
}

/// 去掉不带内部子集的 DOCTYPE，并把 HTML 具名实体换成字符，使严格的 XML 解析器可以读取。
/// 自定义实体（内部子集）一律拒绝，不展开、不访问外部 DTD。
pub(crate) fn xml(bytes: Vec<u8>) -> Result<String> {
    let raw = decode(bytes)?;
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw.trim_start_matches('\u{feff}');
    while let Some(at) = rest.find(['<', '&']) {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let verbatim = if rest.starts_with("<!--") {
            Some("-->")
        } else if rest.starts_with("<![CDATA[") {
            Some("]]>")
        } else {
            None
        };
        if let Some(end) = verbatim {
            let len = rest.find(end).context("unterminated markup")? + end.len();
            out.push_str(&rest[..len]);
            rest = &rest[len..];
        } else if rest
            .get(..9)
            .is_some_and(|s| s.eq_ignore_ascii_case("<!DOCTYPE"))
        {
            let len = rest.find('>').context("unterminated doctype")? + 1;
            ensure!(
                !rest[..len].contains('['),
                "custom entities are not allowed"
            );
            rest = &rest[len..];
        } else if rest.starts_with('<') {
            out.push('<');
            rest = &rest[1..];
        } else {
            let (text, len) = reference(rest);
            out.push_str(&text);
            rest = &rest[len..];
        }
    }
    out.push_str(rest);
    Ok(out)
}
fn decode(bytes: Vec<u8>) -> Result<String> {
    if let Some((enc, _)) = encoding_rs::Encoding::for_bom(&bytes) {
        let (text, _, bad) = enc.decode(&bytes);
        ensure!(!bad, "invalid text encoding");
        // 声明里的 UTF-16 已不再成立，但解析器只接受字符串，不会据此重新解码。
        return Ok(text.into_owned());
    }
    Ok(String::from_utf8(bytes)?)
}
fn reference(s: &str) -> (Cow<'static, str>, usize) {
    let name = s[1..]
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '#'))
        .next()
        .unwrap_or("");
    let len = name.len() + 2;
    if name.is_empty() || name.len() > 32 || s.as_bytes().get(len - 1) != Some(&b';') {
        return ("&amp;".into(), 1);
    }
    let whole = &s[..len];
    if name.starts_with('#') || matches!(name, "amp" | "lt" | "gt" | "quot" | "apos") {
        return (whole.to_owned().into(), len);
    }
    if name == "nbsp" {
        return ("\u{a0}".into(), len);
    }
    // 净化器内置完整的 HTML 具名字符表；不认识的名字会原样转义成普通文字。
    (ps_reader_host::sanitize(whole).into(), len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::chapter;
    use roxmltree::Document;

    #[test]
    fn opening_never_promotes_prose_to_a_title() {
        for len in [24, 50] {
            let prose = "文".repeat(len);
            let xml = format!("<body><p>{prose}</p></body>");
            let doc = Document::parse(&xml).unwrap();
            let meta = chapter::metadata(
                doc.root_element(),
                &[prose],
                None,
                None,
                "page.xhtml",
                0,
                false,
            );
            assert_eq!(meta["navigationTitle"], "未命名章节 1");
            assert_eq!(meta["source"], "generated");
            assert_eq!(meta["display"], "none");
        }
    }

    fn adjacent_slots() -> (ImageSlot, ImageSlot) {
        let mut slots = ps_reader_host::classified_lines(
            r#"<p>𠀀<img src="psimg:0"/><img src="psimg:0"/>文</p>"#,
            |_, _| true,
        )
        .slots
        .into_iter();
        let pair = (slots.next().unwrap(), slots.next().unwrap());
        assert!(slots.next().is_none());
        assert_eq!(
            (pair.0.offset_utf16, pair.1.offset_utf16),
            (Some(2), Some(2))
        );
        pair
    }

    #[test]
    fn shared_offset_requires_distinct_increasing_occurrences_but_allows_gaps() {
        let lines = ["𠀀文".into()];
        let (first, mut second) = adjacent_slots();
        let check = |a: &ImageSlot, b: &ImageSlot| {
            validate_inline_slots(&lines, [(a, "glyph"), (b, "note-icon")])
        };
        check(&first, &second).unwrap();
        assert!(check(&second, &first).is_err());
        assert!(check(&first, &first).is_err());
        second.occurrence += 1;
        check(&first, &second).unwrap();
    }

    #[test]
    fn paragraph_end_and_empty_paragraph_start_are_valid_boundaries() {
        let lines = ["𠀀文".into(), String::new()];
        let (mut first, mut second) = adjacent_slots();
        first.offset_utf16 = Some(3);
        second.paragraph = 1;
        second.offset_utf16 = Some(0);
        validate_inline_slots(&lines, [(&first, "formula"), (&second, "note-icon")]).unwrap();
        second.offset_utf16 = None;
        validate_inline_slots(&lines, [(&first, "formula"), (&second, "illustration")]).unwrap();
        first.paragraph = 1;
        first.offset_utf16 = Some(0);
        second.paragraph = 0;
        second.offset_utf16 = Some(2);
        assert!(validate_inline_slots(&lines, [(&first, "glyph"), (&second, "inline")]).is_err());
    }

    #[test]
    fn rejects_unanchored_reversed_and_split_surrogate_slots() {
        let lines = ["𠀀文".into()];
        let (first, mut second) = adjacent_slots();
        for kind in ["glyph", "inline", "formula", "note-icon"] {
            for (paragraph, offset) in [(0, None), (1, Some(0)), (0, Some(1)), (0, Some(4))] {
                second.paragraph = paragraph;
                second.offset_utf16 = offset;
                assert!(validate_inline_slots(&lines, [(&second, kind)]).is_err());
            }
            second.paragraph = 0;
            second.offset_utf16 = Some(0);
            assert!(validate_inline_slots(&lines, [(&first, kind), (&second, kind)]).is_err());
        }
    }

    fn assert_paragraph(html: &str, hints: &[(usize, &str, usize)], expected: &str) {
        let segments = ps_reader_host::classified_lines(html, |occurrence, image| {
            let (ordinal, kind, _) = hints[occurrence];
            assert_eq!(image, ordinal);
            inline_kind(kind)
        });
        let lines: Vec<_> = segments.lines.into_iter().map(|line| line.0).collect();
        assert_eq!(lines, [expected]);
        assert_eq!(segments.slots.len(), hints.len());
        for (i, slot) in segments.slots.iter().enumerate() {
            let (image, _, offset) = hints[i];
            assert_eq!((slot.occurrence, slot.image), (i, image));
            assert_eq!((slot.paragraph, slot.offset_utf16), (0, Some(offset)));
        }
        let slots = segments
            .slots
            .iter()
            .zip(hints)
            .map(|(s, hint)| (s, hint.1));
        validate_inline_slots(&lines, slots).unwrap();
    }

    #[test]
    fn glyph_stays_between_chinese_punctuation_after_supplementary_hanzi() {
        assert_paragraph(
            r#"<p>「𠀀，<img src="psimg:0" alt="𠮷"/>。」</p>"#,
            &[(0, "glyph", 4)],
            "「𠀀，。」",
        );
    }

    #[test]
    fn wide_formula_remains_in_the_sentence() {
        assert_paragraph(
            r#"<p>若<img src="psimg:0" width="1200" height="32" alt="x+y"/>则成立。</p>"#,
            &[(0, "formula", 1)],
            "若则成立。",
        );
    }

    #[test]
    fn adjacent_reused_rasters_keep_source_occurrence_order() {
        assert_paragraph(
            r#"<p>甲<img src="psimg:1"/><img src="psimg:1"/><img src="psimg:0"/>乙</p>"#,
            &[(1, "inline", 1), (1, "glyph", 1), (0, "formula", 1)],
            "甲乙",
        );
    }

    #[test]
    fn empty_notes_do_not_add_or_remove_real_reference_marks() {
        assert_paragraph(
            r##"<p>※𠀀<a href="#n"><img src="psimg:0" alt="※"/></a><a href="#p"></a>※文</p>"##,
            &[(0, "note-icon", 3)],
            "※𠀀※文",
        );
    }

    #[test]
    fn normalized_note_next_to_glyph_keeps_marks_and_sparse_image_ids() {
        use super::super::{image_markup, normalize_image_wrappers};

        let raw = r##"<p>𠀀※<img src="a"/><img src="missing"/><a href="#n"><img src="a"/><span data-ps-note-icon="1">※</span></a>※<img src="b"/>乙</p>"##;
        let doc = Document::parse(raw).unwrap();
        let normalized = normalize_image_wrappers(raw, doc.root_element());
        // The sanitizer drops the unresolved source, leaving the original
        // source IDs sparse while the surviving occurrences remain ordered.
        let html = image_markup(&normalized, vec![Some(0), None, Some(2), Some(3)]);
        assert_paragraph(
            &html,
            &[(0, "glyph", 3), (2, "note-icon", 3), (3, "formula", 4)],
            "𠀀※※乙",
        );
    }

    #[test]
    fn real_reference_marks_survive_xml_decoding_next_to_empty_anchors() {
        let raw = r##"<p>※𠀀<a href="#n"><img src="icon" alt="※"/></a>&#x203B;<a href="#p"/>&#8251;</p>"##;
        let xml = xml(raw.as_bytes().to_vec()).unwrap();
        let doc = Document::parse(&xml).unwrap();
        let body: String = super::super::text_nodes(doc.root_element())
            .filter_map(|n| n.text())
            .collect();
        assert_eq!(body, "※𠀀※※");
        assert_eq!(body.encode_utf16().count(), 5);
    }
}
