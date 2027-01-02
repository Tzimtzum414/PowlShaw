//! Textual EPUB note labels. DOM-only evidence (e.g. a bare digit in a
//! `<sup>` element or an ordered list) belongs to the caller.

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) enum MarkerFamily {
    Circled,
    Bracketed,
    Parenthesized,
    Superscript,
    Prefixed,
    Symbol,
    Letter,
    Named,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) enum MarkerNamespace {
    Plain,
    Translator,
    Original,
    Editor,
    Supplement,
    Author,
    Collator,
    Footnote,
    Endnote,
    Commentary,
}

/// The range is half-open and always indexes the unmodified UTF-8 input.
/// Match numbers within a namespace. Family is independent scoring evidence.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct ParsedMarker<'a> {
    pub raw: &'a str,
    pub number: Option<u32>,
    pub family: MarkerFamily,
    pub namespace: MarkerNamespace,
    pub start_byte: usize,
    pub end_byte: usize,
}

fn decimal(c: char) -> Option<u32> {
    match c {
        '０'..='９' => Some(c as u32 - '０' as u32),
        _ => c.to_digit(10),
    }
}

fn superscript(c: char) -> Option<u32> {
    match c {
        '⁰' => Some(0),
        '¹' => Some(1),
        '²' => Some(2),
        '³' => Some(3),
        '⁴'..='⁹' => Some(c as u32 - '⁴' as u32 + 4),
        _ => None,
    }
}

fn enclosed(c: char) -> Option<u32> {
    let (base, first) = match c {
        '⓪' | '⓿' => return Some(0),
        '①'..='⑳' => ('①', 1),
        '㉑'..='㉟' => ('㉑', 21),
        '㊱'..='㊿' => ('㊱', 36),
        '❶'..='❿' => ('❶', 1),
        '➀'..='➉' => ('➀', 1),
        '➊'..='➓' => ('➊', 1),
        '⓫'..='⓴' => ('⓫', 11),
        '⑴'..='⒇' => ('⑴', 1),
        _ => return None,
    };
    Some(first + (c as u32 - base as u32))
}

// Consume the entire run even on overflow. A rejected number must not leave
// a shorter, apparently valid superscript at the next cursor position.
fn digits(s: &str, digit: fn(char) -> Option<u32>) -> (Option<u32>, &str) {
    let mut value = Some(0_u32);
    for (i, c) in s.char_indices() {
        let Some(d) = digit(c) else {
            return (value, &s[i..]);
        };
        value = value.and_then(|n| n.checked_mul(10)?.checked_add(d));
    }
    (value, "")
}

fn prefix(s: &str) -> Option<(MarkerNamespace, &str)> {
    use MarkerNamespace::*;
    let c = s.chars().next()?;
    let rest = &s[c.len_utf8()..];
    let (ns, rest) = match c {
        '注' | '註' => return Some((Plain, rest)),
        '按' => return Some((Commentary, rest)),
        '译' | '譯' => (Translator, rest.strip_prefix('者').unwrap_or(rest)),
        '编' | '編' => (Editor, rest.strip_prefix('者').unwrap_or(rest)),
        '原' => (Original, rest),
        '补' | '補' => (Supplement, rest),
        '作' => (Author, rest.strip_prefix('者')?),
        '校' => (Collator, rest),
        '脚' | '腳' => (Footnote, rest),
        '尾' => (Endnote, rest),
        _ => return None,
    };
    Some((ns, rest.strip_prefix(['注', '註'])?))
}

fn closing(c: char) -> Option<char> {
    Some(match c {
        '[' => ']',
        '［' => '］',
        '【' => '】',
        '〔' => '〕',
        '(' => ')',
        '（' => '）',
        '{' => '}',
        '「' => '」',
        '〈' => '〉',
        '〖' => '〗',
        _ => return None,
    })
}

/// Recognize one candidate at a character boundary, before context checks.
/// A prefix can occur on either side of the opening bracket, never both.
fn candidate(text: &str, start: usize) -> Option<ParsedMarker<'_>> {
    use MarkerFamily::*;
    let input = &text[start..];
    let outer = prefix(input);
    let mut s = outer.map_or(input, |(_, rest)| rest);
    let open = s.chars().next()?;
    let close = closing(open);
    let mut label = outer;
    if close.is_some() {
        s = &s[open.len_utf8()..];
        if outer.is_none() {
            label = prefix(s);
            if let Some((_, rest)) = label {
                s = rest;
            }
        }
    }

    let c = s.chars().next()?;
    let after = &s[c.len_utf8()..];
    let (mut family, number, rest) = if Some(c) == close && label.is_some() {
        (Named, None, s)
    } else if decimal(c).is_some() && (label.is_some() || close.is_some()) {
        let (n, rest) = digits(s, decimal);
        (Prefixed, n, rest)
    } else if superscript(c).is_some() {
        let (n, rest) = digits(s, superscript);
        (Superscript, n, rest)
    } else if let Some(n) = enclosed(c) {
        let kind = if matches!(c, '⑴'..='⒇') {
            Parenthesized
        } else {
            Circled
        };
        (kind, Some(n), after)
    } else {
        match c {
            '*' => {
                let count = s.bytes().take(3).take_while(|&b| b == b'*').count();
                (Symbol, None, &s[count..])
            }
            '†' | '‡' | '§' | '¶' | '※' => (Symbol, None, after),
            'Ⅰ'..='ⅿ' | 'ⁱ' | 'ⁿ' | 'ᵃ'..='ᵥ' | 'ᴬ'..='ᵂ' => (Letter, None, after),
            _ => return None,
        }
    };
    let rest = if let Some(close) = close {
        if matches!(family, Prefixed | Superscript | Circled | Parenthesized) {
            family = if matches!(open, '(' | '（') {
                Parenthesized
            } else {
                Bracketed
            };
        }
        rest.strip_prefix(close)?
    } else {
        rest
    };
    let end = text.len() - rest.len();
    Some(ParsedMarker {
        raw: &text[start..end],
        number,
        family,
        namespace: label.map_or(MarkerNamespace::Plain, |(ns, _)| ns),
        start_byte: start,
        end_byte: end,
    })
}

/// Normalize a complete number or marker, without inferring that it is a
/// reference. In particular a bare decimal is valid input only at this layer.
pub(super) fn normalize_number(raw: &str) -> Option<u32> {
    let raw = raw.trim();
    if decimal(raw.chars().next()?).is_some() {
        let (value, rest) = digits(raw, decimal);
        return rest.is_empty().then_some(value)?;
    }
    let marker = candidate(raw, 0)?;
    (marker.end_byte == raw.len()).then_some(marker.number)?
}

fn operator(c: char) -> bool {
    matches!(
        c,
        '+' | '-'
            | '−'
            | '='
            | '^'
            | '*'
            | '/'
            | '×'
            | '÷'
            | '±'
            | '⁺'
            | '⁻'
            | '＋'
            | '＝'
            | '≤'
            | '≥'
    )
}

fn date_or_page(before: &str, after: &str) -> bool {
    // A date unit by itself is evidence, the first character of 日本 is not.
    if let Some(tail) = after.strip_prefix(['年', '月', '日', '页', '頁']) {
        return before.ends_with('第') || !tail.starts_with(char::is_alphabetic);
    }
    // Require a word boundary before p. so "step. [3]" remains a reference.
    before
        .strip_suffix('.')
        .and_then(|s| s.strip_suffix(['p', 'P']))
        .is_some_and(|s| s.is_empty() || s.ends_with(char::is_whitespace))
}

fn plausible(text: &str, marker: ParsedMarker<'_>) -> bool {
    use MarkerFamily::*;
    let left = &text[..marker.start_byte];
    let before = left.trim_end();
    let after = text[marker.end_byte..].trim_start();
    // Keep the importer's existing numeric ceiling. This also excludes years
    // in brackets and runs that overflowed during normalization.
    if !matches!(marker.family, Symbol | Letter | Named)
        && (!matches!(marker.number, Some(0..=999)) || date_or_page(before, after))
    {
        return false;
    }
    let operand =
        |c: char| c.is_ascii_alphanumeric() || matches!(c, '０'..='９' | 'Α'..='Ω' | 'α'..='ω');
    let by_operator = || before.ends_with(operator) || after.starts_with(operator);
    match marker.family {
        Superscript | Letter => {
            !left.ends_with(operand) && !left.ends_with([')', '）']) && !by_operator()
        }
        Parenthesized | Bracketed => {
            !by_operator() && !before.ends_with("公式") && !before.ends_with("方程式")
        }
        Symbol if marker.raw.starts_with('*') => {
            !(before.ends_with(operand) && after.starts_with(operand))
        }
        _ => true,
    }
}

/// Scan in source order without allocating or folding the input. Callers can
/// bound work with Iterator::take when collecting references from an EPUB.
pub(super) fn scan_markers(text: &str) -> impl Iterator<Item = ParsedMarker<'_>> {
    let mut cursor = 0;
    std::iter::from_fn(move || {
        loop {
            let c = text[cursor..].chars().next()?;
            if let Some(marker) = candidate(text, cursor) {
                cursor = marker.end_byte;
                if plausible(text, marker) {
                    return Some(marker);
                }
            } else {
                cursor += c.len_utf8();
            }
        }
    })
}

/// Inspect only the first non-whitespace position, retaining original offsets.
pub(super) fn leading_marker(text: &str) -> Option<ParsedMarker<'_>> {
    let start = text.len() - text.trim_start().len();
    candidate(text, start).filter(|&marker| plausible(text, marker))
}

pub(super) fn is_note_start_line(text: &str) -> bool {
    leading_marker(text).is_some()
}

/// Require exactly one marker, apart from surrounding whitespace.
pub(super) fn parse_marker(text: &str) -> Option<ParsedMarker<'_>> {
    leading_marker(text).filter(|m| text[m.end_byte..].trim().is_empty())
}

pub(super) fn is_pure_note_marker(text: &str) -> bool {
    parse_marker(text).is_some()
}

/// Compare the complete heading, so a table of contents mentioning notes
/// cannot turn the chapter into a note section.
pub(super) fn is_notes_heading(text: &str) -> bool {
    let title: String = text
        .chars()
        .filter(|c| c.is_alphanumeric())
        .map(|c| match c {
            '註' => '注',
            '釋' => '释',
            '譯' => '译',
            '編' => '编',
            '補' => '补',
            '腳' => '脚',
            '書' => '书',
            '記' => '记',
            _ => c.to_ascii_lowercase(),
        })
        .collect();
    matches!(
        title.as_str(),
        "注" | "注文"
            | "注释"
            | "注解"
            | "注记"
            | "尾注"
            | "章末注"
            | "全书注释"
            | "脚注"
            | "译注"
            | "译者注"
            | "原注"
            | "作者注"
            | "编注"
            | "编者注"
            | "校注"
            | "补注"
            | "按"
            | "notes"
            | "endnotes"
            | "footnotes"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_and_both_boundary_checks_share_the_same_grammar() {
        use MarkerFamily::*;
        for (raw, number, family) in [
            ("〔3〕", 3, Bracketed),
            ("（3）", 3, Parenthesized),
            ("³", 3, Superscript),
            ("㉑", 21, Circled),
            ("❸", 3, Circled),
            ("注3", 3, Prefixed),
            ("[3]", 3, Bracketed),
            ("［３］", 3, Bracketed),
            ("【３2】", 32, Bracketed),
            ("(03)", 3, Parenthesized),
            ("⑶", 3, Parenthesized),
            ("⁰¹²", 12, Superscript),
            ("➂", 3, Circled),
            ("➌", 3, Circled),
            ("{1}", 1, Bracketed),
            ("「1」", 1, Bracketed),
            ("〈1〉", 1, Bracketed),
            ("〖1〗", 1, Bracketed),
        ] {
            let line = format!("　 {raw}正文");
            let marker = leading_marker(&line).unwrap();
            assert_eq!(marker.raw, raw);
            assert_eq!(marker.family, family, "{raw}");
            assert_eq!(marker.number, Some(number), "{raw}");
            assert_eq!(marker.number, normalize_number(raw));
            assert_eq!(scan_markers(&line).collect::<Vec<_>>(), [marker]);
            assert!(is_note_start_line(&line), "{line}");
            assert!(!is_pure_note_marker(&line), "{line}");
            assert!(is_pure_note_marker(&format!(" \t{raw}　")), "{raw}");
        }
    }

    #[test]
    fn every_enclosed_number_is_one_token_even_when_adjacent() {
        for (range, first) in [
            ('①'..='⑳', 1),
            ('㉑'..='㉟', 21),
            ('㊱'..='㊿', 36),
            ('⑴'..='⒇', 1),
            ('❶'..='❿', 1),
            ('➀'..='➉', 1),
            ('➊'..='➓', 1),
            ('⓫'..='⓴', 11),
        ] {
            let text: String = range.collect();
            let found: Vec<_> = scan_markers(&text).collect();
            assert_eq!(found.len(), text.chars().count());
            for (i, m) in found.iter().enumerate() {
                assert_eq!(m.number, Some(first + i as u32), "{}", m.raw);
            }
        }
        assert_eq!(normalize_number("⓪"), Some(0));
        assert_eq!(normalize_number("⓿"), Some(0));
        assert_eq!(normalize_number("③④⑤"), None);
        assert!(!is_pure_note_marker("③④⑤"));
    }

    #[test]
    fn normalizes_complete_runs_without_wrapping_or_matching_a_suffix() {
        for (i, c) in "⁰¹²³⁴⁵⁶⁷⁸⁹".chars().enumerate() {
            assert_eq!(normalize_number(&c.to_string()), Some(i as u32));
        }
        assert_eq!(normalize_number("　０42 "), Some(42));
        assert_eq!(normalize_number("¹²³"), Some(123));
        assert_eq!(normalize_number("译注[４２]"), Some(42));
        assert_eq!(normalize_number("4294967295"), Some(u32::MAX));
        for invalid in ["", "3a", "3²", "[3）", "注", "4294967296", "[4294967296]"] {
            assert_eq!(normalize_number(invalid), None, "{invalid}");
        }
        let text = "⁴²⁹⁴⁹⁶⁷²⁹⁶注4294967296[4294967296]⑦";
        assert_eq!(scan_markers(text).map(|m| m.raw).collect::<Vec<_>>(), ["⑦"]);
    }

    #[test]
    fn aliases_fold_only_within_their_namespace() {
        use MarkerNamespace::*;
        for (raw, ns) in [
            ("注3", Plain),
            ("註３", Plain),
            ("译注3", Translator),
            ("譯者註３", Translator),
            ("〔譯註3〕", Translator),
            ("原注3", Original),
            ("原註③", Original),
            ("编者注3", Editor),
            ("編注3", Editor),
            ("編者註（３）", Editor),
            ("补注3", Supplement),
            ("補註³", Supplement),
            ("作者注3", Author),
            ("校註3", Collator),
            ("腳註3", Footnote),
            ("尾注3", Endnote),
            ("按3", Commentary),
        ] {
            let m = parse_marker(raw).unwrap();
            assert_eq!((m.raw, m.number, m.namespace), (raw, Some(3), ns));
        }
        let keys: std::collections::HashSet<_> = scan_markers("注3译注3原注3編注3补注3")
            .map(|m| (m.namespace, m.number))
            .collect();
        assert_eq!(keys.len(), 5);
    }

    #[test]
    fn excludes_prose_dates_page_locators_list_items_and_exponents() {
        for text in [
            "",
            "　",
            "1984",
            "2026年1月2日",
            "２０２６／１／２",
            "[1984]",
            "（２０１９）",
            "注2026",
            "²⁰²⁶",
            "[3]月",
            "第（3）页",
            "p. [3]",
            "1. 项目",
            "（一）标题",
            "3",
            "１２３",
            "1,234.56",
            "x²",
            "10³",
            "１２³",
            "m²",
            "π²",
            "(x+y)²",
            "x⁻²",
            "a²+b²=c²",
            "y=(3)+[4]",
            "y = (3) + [4]",
            "3*4",
            "3 * 4",
            "注意事项",
            "[３）",
            "【3]",
            "（3",
        ] {
            assert!(scan_markers(text).next().is_none(), "{text}");
            assert!(!is_note_start_line(text), "{text}");
            assert!(!is_pure_note_marker(text), "{text}");
        }
        assert!(!is_note_start_line("正文〔3〕"));
        assert!(is_note_start_line("〔3〕日本文学"));
        assert_eq!(scan_markers("step. [3]").next().unwrap().raw, "[3]");
        assert_eq!(scan_markers("x² 10³ m²，正文³").next().unwrap().raw, "³");
    }

    #[test]
    fn byte_ranges_refer_to_the_input_even_after_a_supplementary_character() {
        let text = "𠮷文③④⑤[5]⁴，譯註１２。";
        let found: Vec<_> = scan_markers(text).collect();
        assert_eq!(found.len(), 6);
        for (marker, (raw, start, end)) in found.iter().zip([
            ("③", 7, 10),
            ("④", 10, 13),
            ("⑤", 13, 16),
            ("[5]", 16, 19),
            ("⁴", 19, 22),
            ("譯註１２", 25, 37),
        ]) {
            assert_eq!(
                (marker.raw, marker.start_byte, marker.end_byte),
                (raw, start, end)
            );
            assert_eq!(&text[marker.start_byte..marker.end_byte], raw);
        }
        let m = parse_marker("　 ³ \n").unwrap();
        assert_eq!((m.start_byte, m.end_byte), (4, 6));
    }

    #[test]
    fn existing_non_numeric_badges_do_not_acquire_numbers() {
        for raw in [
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
            "【译注】",
        ] {
            let marker = parse_marker(raw).unwrap();
            assert_eq!(marker.number, None, "{raw}");
            assert_eq!(normalize_number(raw), None);
        }
        assert_eq!(
            parse_marker("【译注】").unwrap().namespace,
            MarkerNamespace::Translator
        );
    }

    #[test]
    fn heading_dictionary_matches_only_whole_titles() {
        for title in [
            "注文",
            "註文",
            "　【註 文】 ",
            "注释",
            "註釋",
            "注釋",
            "尾注",
            "章末註",
            "脚注",
            "腳註",
            "译注",
            "原注",
            "作者註",
            "全書註釋",
            "注記",
            "編者註",
            "校注",
            "補注",
            "按",
            "Notes",
            "ENDNOTES",
            " Foot-notes: ",
            "End Notes",
        ] {
            assert!(is_notes_heading(title), "{title}");
        }
        for title in [
            "",
            "目录",
            "目錄",
            "目次",
            "Contents",
            "注文目录",
            "目录（注释）",
            "参考文献",
            "Notes on Chapter 1",
            "请注意正文",
        ] {
            assert!(!is_notes_heading(title), "{title}");
        }
    }
}
