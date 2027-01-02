use anyhow::{Result, ensure};
use image::{ImageFormat, ImageReader};
use roxmltree::Node;
use sha2::{Digest, Sha256};
use std::io::Cursor;

pub const CLASSIFIER_VERSION: i64 = 3;

#[derive(Default)]
pub struct Raster {
    pub width: u32,
    pub height: u32,
    pub mime: String,
    pub digest: String,
    mono: bool,
}
fn decode(bytes: &[u8]) -> Result<image::DynamicImage> {
    let mut r = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(16 << 20);
    r.limits(limits);
    Ok(r.decode()?)
}
impl Raster {
    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn is_mono(&self) -> bool {
        self.mono
    }

    pub fn inspect(bytes: &[u8]) -> Result<Self> {
        let fmt = image::guess_format(bytes)?;
        let (width, height) =
            ImageReader::with_format(Cursor::new(bytes), fmt).into_dimensions()?;
        let mono = width.max(height) <= 320
            && u64::from(width) * 100 >= u64::from(height) * 55
            && u64::from(width) * 10 <= u64::from(height) * 18
            && monochrome(&decode(bytes)?.to_rgba8());
        Ok(Self {
            width,
            height,
            mono,
            mime: fmt.to_mime_type().into(),
            digest: format!("{:x}", Sha256::digest(bytes)),
        })
    }
}
fn light([r, g, b, _]: [u8; 4]) -> u32 {
    (299 * u32::from(r) + 587 * u32::from(g) + 114 * u32::from(b) + 500) / 1000
}

fn monochrome(pixels: &image::RgbaImage) -> bool {
    let (mut paper, mut ink, mut colored) = (0, 0, 0);
    for pixel in pixels.pixels() {
        let [r, g, b, a] = pixel.0;
        let lum = light(pixel.0);
        if a < 32 || lum >= 210 {
            paper += 1;
        }
        if a >= 96 && lum < 152 {
            ink += 1;
        }
        // Transparent padding can dwarf a colored foreground. Reject saturated
        // ink even when it occupies only a few pixels of a mostly empty icon.
        let chroma = r.max(g).max(b) - r.min(g).min(b);
        if a >= 32 && chroma > 80 {
            return false;
        }
        if a >= 32 && chroma > 45 {
            colored += 1;
        }
    }
    let n = pixels.width() * pixels.height();
    paper * 3 > n && ink * 200 > n && colored * 25 < n && colored * 10 < ink
}

pub fn glyph_mask(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut pixels = decode(bytes)?.to_rgba8();
    ensure!(monochrome(&pixels), "not a monochrome glyph");
    // Estimate the paper tone independently of transparent RGB. Keep partial edge coverage.
    let mut histogram = [0usize; 256];
    for p in pixels.pixels().filter(|p| p[3] >= 240) {
        histogram[light(p.0) as usize] += 1;
    }
    let paper = (210..=255).max_by_key(|&i| histogram[i]).unwrap_or(255) as u32;
    for p in pixels.pixels_mut() {
        let coverage = paper.saturating_sub(light(p.0)) * u32::from(p[3]) / paper;
        *p = image::Rgba([0, 0, 0, coverage as u8]);
    }
    let mut buf = Cursor::new(Vec::new());
    pixels.write_to(&mut buf, ImageFormat::Png)?;
    Ok(buf.into_inner())
}

#[derive(Default, Clone, Debug)]
pub struct DisplayHint {
    pub display: Option<String>,
    pub width_em: Option<f32>,
    pub height_em: Option<f32>,
    pub max_width_em: Option<f32>,
    pub max_height_em: Option<f32>,
    pub vertical_align: Option<String>,
    pub in_definition_zone: bool,
    pub in_reference_zone: bool,
    pub is_explicit_link: bool,
    pub is_figure_context: bool,
    pub in_prose: bool,
}

/// Presentation for one use of a resource. The segmenter assigns occurrence
/// after sanitization, then bind_image_refs resolves targetRefId for that slot.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Classification {
    pub kind: &'static str,
    pub semantic: &'static str,
    /// Printed number on this icon. Resource and occurrence ordinals are unrelated.
    pub trusted_marker: Option<u32>,
    pub placement: &'static str,
    pub action: &'static str,
    pub confidence: &'static str,
    pub size_source: &'static str,
    pub display_width_em: Option<f32>,
    pub display_height_em: Option<f32>,
    pub vertical_align: Option<&'static str>,
}

fn valid_em(value: f32) -> bool {
    value.is_finite() && value > 0.0
}

fn em(s: &str) -> Option<f32> {
    let value = s.trim().to_ascii_lowercase();
    value
        .strip_suffix("em")?
        .parse()
        .ok()
        .filter(|v| valid_em(*v))
}

fn dimension(size: Option<f32>, maximum: Option<f32>) -> Option<f32> {
    match (size, maximum) {
        (Some(s), Some(m)) => Some(s.min(m)),
        _ => size.or(maximum),
    }
}

fn align(value: &str) -> Option<&'static str> {
    [
        "baseline",
        "super",
        "sub",
        "middle",
        "top",
        "bottom",
        "text-top",
        "text-bottom",
    ]
    .into_iter()
    .find(|a| value.trim().eq_ignore_ascii_case(a))
}

// Legacy callers have no computed cascade. Only read declarations on the
// image and its inline wrappers, never arbitrary fragments of a style string.
fn markup_style(n: Node, style: &mut DisplayHint, math: &mut bool) {
    for declaration in n.attribute("style").unwrap_or("").rsplit(';') {
        let Some((key, value)) = declaration.split_once(':') else {
            continue;
        };
        let value = value.trim().to_ascii_lowercase();
        match key.trim().to_ascii_lowercase().as_str() {
            "display" if style.display.is_none() => style.display = Some(value),
            "vertical-align" if style.vertical_align.is_none() => {
                style.vertical_align = Some(value)
            }
            "width" if style.width_em.is_none() => style.width_em = em(&value),
            "height" if style.height_em.is_none() => style.height_em = em(&value),
            "max-width" if style.max_width_em.is_none() => style.max_width_em = em(&value),
            "max-height" if style.max_height_em.is_none() => style.max_height_em = em(&value),
            "math-style" if matches!(value.as_str(), "normal" | "compact") => *math = true,
            "font-family" if words(&value).any(|w| w == "math") => *math = true,
            _ => {}
        }
    }
    if matches!(n.tag_name().name(), "img" | "image" | "svg") {
        style.width_em = style.width_em.or_else(|| n.attribute("width").and_then(em));
        style.height_em = style
            .height_em
            .or_else(|| n.attribute("height").and_then(em));
    }
}

struct Layout {
    width: Option<f32>,
    height: Option<f32>,
    align: Option<&'static str>,
    source: &'static str,
    block: bool,
    inline: bool,
    math: bool,
}

impl Layout {
    fn new(h: &DisplayHint, m: &DisplayHint, r: &Raster) -> Self {
        let valid = |v: Option<f32>| v.filter(|f| valid_em(*f));
        let publisher = [h.width_em, h.height_em, h.max_width_em, h.max_height_em]
            .into_iter()
            .any(|v| valid(v).is_some());
        let width = dimension(
            valid(h.width_em).or(m.width_em),
            valid(h.max_width_em).or(m.max_width_em),
        );
        let height = dimension(
            valid(h.height_em).or(m.height_em),
            valid(h.max_height_em).or(m.max_height_em),
        );
        let display = h
            .display
            .as_deref()
            .or(m.display.as_deref())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        Self {
            width,
            height,
            align: h
                .vertical_align
                .as_deref()
                .and_then(align)
                .or_else(|| m.vertical_align.as_deref().and_then(align)),
            source: if publisher {
                "publisher"
            } else if width.is_some() || height.is_some() {
                "markup"
            } else if r.width() > 0 && r.height() > 0 {
                "intrinsic"
            } else {
                "fallback"
            },
            block: matches!(
                display.as_str(),
                "block" | "flow-root" | "flex" | "grid" | "table" | "block math"
            ),
            inline: matches!(
                display.as_str(),
                "inline" | "inline-block" | "inline-flex" | "inline math"
            ),
            math: matches!(display.as_str(), "math" | "inline math" | "block math"),
        }
    }

    fn result(
        &self,
        kind: &'static str,
        semantic: &'static str,
        placement: &'static str,
        action: &'static str,
        confidence: &'static str,
    ) -> Classification {
        Classification {
            kind,
            semantic,
            trusted_marker: None,
            placement,
            action,
            confidence,
            size_source: self.source,
            display_width_em: self.width,
            display_height_em: self.height,
            vertical_align: self.align,
        }
    }
}

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
}

fn href<'a>(n: Node<'a, '_>) -> Option<&'a str> {
    n.attribute("href")
        .or_else(|| n.attribute(("http://www.w3.org/1999/xlink", "href")))
}

fn numbered(value: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|prefix| {
        value
            .trim_start_matches('_')
            .strip_prefix(prefix)
            .is_some_and(|suffix| {
                let digits = suffix.trim_start_matches(['-', '_', ':', '.']);
                digits.starts_with(|c: char| c.is_ascii_digit())
                    && digits
                        .chars()
                        .all(|c| c.is_ascii_digit() || matches!(c, '-' | '_' | '.'))
            })
    })
}

fn han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x2ee5f
        | 0x2f800..=0x2fa1f | 0x30000..=0x3347f)
}

fn emoji(c: char) -> bool {
    matches!(c as u32, 0x1f000..=0x1faff | 0x2600..=0x27bf | 0xfe0f | 0x20e3)
}

fn circled_number(label: &str) -> bool {
    let mut chars = label.chars();
    matches!(
        chars.next(),
        Some('①'..='⑳' | '⓪'..='⓿' | '❶'..='➓' | '㉑'..='㉟' | '㊱'..='㊿')
    ) && chars.next().is_none()
}

fn marker_number(label: &str) -> Option<u32> {
    let label = label.trim();
    if circled_number(label) {
        let c = label.chars().next()? as u32;
        return Some(match c {
            0x24ea | 0x24ff => 0,
            0x2460..=0x2473 => c - 0x2460 + 1,
            0x24eb..=0x24f4 => c - 0x24eb + 11,
            0x24f5..=0x24fe => c - 0x24f5 + 1,
            0x2776..=0x277f => c - 0x2776 + 1,
            0x3251..=0x325f => c - 0x3251 + 21,
            0x32b1..=0x32bf => c - 0x32b1 + 36,
            _ => return None,
        });
    }
    let digits = [('[', ']'), ('［', '］'), ('【', '】')]
        .into_iter()
        .find_map(|(l, r)| label.strip_prefix(l)?.strip_suffix(r))
        .unwrap_or(label);
    if digits.is_empty() || digits.chars().take(7).count() > 6 {
        return None;
    }
    digits.chars().try_fold(0, |value, c| {
        let digit = match c {
            '０'..='９' => c as u32 - '０' as u32,
            _ => c.to_digit(10)?,
        };
        Some(value * 10 + digit)
    })
}

// Only local, human-readable labels can supply a number. In particular an
// href fragment, a filename and data-ps-note-icon are never printed labels.
fn trusted_marker(n: Node) -> Option<u32> {
    let mut number = None;
    for a in n.ancestors() {
        let tag = a.tag_name().name();
        if !matches!(tag, "img" | "image" | "svg" | "a") {
            if inline_container(tag) {
                continue;
            }
            break;
        }
        let title = if tag == "svg" {
            a.children()
                .find(|c| c.has_tag_name("title"))
                .and_then(|c| c.text())
        } else {
            None
        };
        for value in [
            a.attribute("alt"),
            a.attribute("aria-label"),
            a.attribute("title"),
            title,
        ]
        .into_iter()
        .flatten()
        .filter_map(marker_number)
        {
            if number.is_some_and(|prior| prior != value) {
                return None;
            }
            number = Some(value);
        }
    }
    number
}

fn cover_label(value: &str) -> bool {
    if value.len() > 64 {
        return false;
    }
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "cover"
            | "cover-image"
            | "cover_image"
            | "coverpage"
            | "cover-page"
            | "coverimage"
            | "doc-cover"
            | "front-cover"
            | "frontcover"
            | "book cover"
            | "封面"
    )
}

/// A cover hint only applies to the sole artwork on a page. SVG metadata
/// and the HTML title do not count as body text.
pub(crate) fn is_cover_image(n: Node) -> bool {
    if !matches!(n.tag_name().name(), "img" | "image") {
        return false;
    }
    let root = n.document().root_element();
    let page = n
        .ancestors()
        .find(|a| a.has_tag_name("body"))
        .unwrap_or(root);
    let src = n.attribute("src").or_else(|| href(n)).unwrap_or("");
    let file = src
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("");
    let named = cover_label(file.rsplit_once('.').map_or(file, |(stem, _)| stem))
        || n.ancestors().filter(Node::is_element).any(|a| {
            (a.has_tag_name("svg")
                && a.children()
                    .any(|c| c.has_tag_name("title") && c.text().is_some_and(cover_label)))
                || ["alt", "title", "aria-label", "id"]
                    .into_iter()
                    .filter_map(|key| a.attribute(key))
                    .any(cover_label)
                || [
                    a.attribute(("http://www.idpf.org/2007/ops", "type")),
                    a.attribute("role"),
                    a.attribute("class"),
                ]
                .into_iter()
                .flatten()
                .flat_map(str::split_ascii_whitespace)
                .any(cover_label)
        })
        || root
            .first_element_child()
            .filter(|a| a.has_tag_name("head"))
            .is_some_and(|head| {
                head.children()
                    .any(|a| a.has_tag_name("title") && a.text().is_some_and(cover_label))
            });
    named
        && page.descendants().all(|a| {
            if matches!(a.tag_name().name(), "img" | "image") {
                return a == n;
            }
            !a.is_text()
                || a.text().is_none_or(|text| text.trim().is_empty())
                || a.ancestors()
                    .any(|p| matches!(p.tag_name().name(), "title" | "desc" | "style" | "script"))
        })
}

#[derive(Default)]
struct Evidence {
    reference: bool,
    definition: bool,
    note_label: bool,
    link: bool,
    note_target: bool,
    non_note_link: bool,
    superscript: bool,
    figure: bool,
    formula: bool,
    math_path: bool,
    glyph: bool,
    icon: bool,
    ornament: bool,
    inline: bool,
}

impl Evidence {
    fn anchor(&mut self, raw: &str) {
        let url = raw.trim().to_ascii_lowercase();
        let (file, fragment) = url.split_once('#').unwrap_or((&url, ""));
        let path = file.split_once('?').map_or(file, |(path, _)| path);
        if url.is_empty() || url == "#" || path.starts_with("//") || path.contains(':') {
            // A caller may only know that an href exists.
            self.link = false;
            self.non_note_link = true;
            return;
        }
        self.link = true;
        // Directory names and query parameters don't identify a notes document.
        let name = path.rsplit('/').next().unwrap_or_default();
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        self.note_target = numbered(
            fragment,
            &[
                "fn", "ftn", "edn", "n", "note", "footnote", "endnote", "zhu", "zhushi",
            ],
        ) || matches!(stem, "notes" | "footnotes" | "endnotes");
        self.non_note_link |= numbered(
            fragment,
            &["fnref", "ftnref", "ednref", "chapter", "page", "fig"],
        );
    }

    // Note names are whole tokens. In particular, "zhushi-content" and
    // "footnotes" describe destinations, not references to those destinations.
    fn token(&mut self, raw: &str, local: bool, semantic: bool) {
        let lower = raw.to_ascii_lowercase().replace('_', "-");
        let token = lower.strip_prefix("doc-").unwrap_or(&lower);
        let name = [
            "duokan-", "kindle-", "calibre-", "kobo-", "ibooks-", "weread-", "ireader-", "pandoc-",
        ]
        .iter()
        .find_map(|vendor| token.strip_prefix(vendor))
        .unwrap_or(token);
        match name {
            "footnotes" | "endnotes" | "rearnotes" | "notes" | "footnote-item" | "endnote-item"
            | "footnote-content" | "endnote-content" | "note-content" | "zhushi-content"
            | "zhushi-item" | "footnotetext" | "endnotetext" => self.definition = true,
            "footnote" | "endnote" | "rearnote" | "zhushi" if semantic || !local => {
                self.definition = true
            }
            "toc" | "index" | "index-entry" | "indexref" | "index-ref" | "index-reference"
            | "page-list" | "pageref" | "page-ref" | "page-reference" | "backlink" | "backref"
            | "footnote-back" | "footnote-backref" | "navigation" | "chapter-link"
            | "chapterref" | "chapter-ref" | "chapter-reference" | "chapter-nav" | "titleref"
            | "title-ref" | "title-link" | "xref" | "crossref" | "cross-ref"
            | "cross-reference" | "glossref" | "glossary-ref" | "biblioref" | "citation"
            | "cite" => self.non_note_link = true,
            "cover" | "cover-image" | "illustration" | "figure" | "figcaption" | "caption"
            | "pic-note" => self.figure = true,
            "noteref" | "note-ref" | "fnref" | "ftnref" | "footnote-ref" | "endnote-ref"
            | "endnoteref" | "endnote-reference" | "endnote-link" | "ednref" | "rearnoteref"
            | "footnote-reference" | "footnotereference" | "endnotereference" | "footnotemark"
            | "footnote-link" | "note-link" | "footnote-anchor" | "zhushi-ref" | "zhushi-link"
            | "note-icon" | "note-marker" | "footnote-icon" | "endnote-icon"
            | "footnote-marker" | "endnote-marker"
                if local =>
            {
                self.reference = true
            }
            "note" | "footnote" | "endnote" | "zhushi" | "rearnote" if local => {
                self.note_label = true
            }
            "gaiji" | "glyph" | "hanzi" | "rare-char" | "rarechar" => self.glyph = true,
            "furigana" if local => self.glyph = true,
            "inline" | "inline-image" => self.inline = true,
            _ => {}
        }
        for word in words(name) {
            match word {
                "math" | "mathml" | "formula" | "equation" | "latex" | "tex" => self.formula = true,
                "emoji" | "emoticon" | "icon" | "smiley" => self.icon = true,
                "ornament" | "seal" | "stamp" | "logo" | "signature" | "script" | "decoration"
                | "decorative" | "divider" => self.ornament = true,
                _ => {}
            }
        }
    }

    fn collect(n: Node, h: &DisplayHint, markup: &mut DisplayHint) -> Self {
        let mut e = Self {
            reference: h.in_reference_zone,
            definition: h.in_definition_zone,
            link: h.is_explicit_link,
            figure: h.is_figure_context,
            ..Self::default()
        };
        let mut local = true;
        for a in n.ancestors().filter(|a| a.is_element()) {
            let tag = a.tag_name().name();
            local &= matches!(tag, "img" | "image") || inline_container(tag);
            e.figure |= matches!(tag, "figure" | "figcaption" | "caption");
            e.non_note_link |= tag == "nav";
            e.formula |= tag == "math";
            if local {
                markup_style(a, markup, &mut e.formula);
                e.superscript |= tag == "sup";
                if tag == "a"
                    && let Some(link) = href(a)
                {
                    e.anchor(link);
                }
                e.reference |= a.has_attribute("data-ps-note-icon")
                    || crate::epub_notes::identifier(a).is_some_and(|id| {
                        numbered(
                            &id.to_ascii_lowercase(),
                            &["fnref", "ftnref", "ednref", "footnotemark"],
                        )
                    });
            }
            for (attr, semantic) in [
                (a.attribute("class"), false),
                (a.attribute("role"), true),
                (a.attribute(("http://www.idpf.org/2007/ops", "type")), true),
            ] {
                for token in attr.unwrap_or("").split_ascii_whitespace() {
                    if tag == "a"
                        && (token.eq_ignore_ascii_case("chapter")
                            || token.eq_ignore_ascii_case("title"))
                    {
                        e.non_note_link = true;
                    }
                    e.token(token, local, semantic);
                }
            }
        }
        // File names can guard against recoloring artwork, but never authorize a note.
        let src = n.attribute("src").or_else(|| href(n)).unwrap_or("");
        let path = src
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        for word in words(&path) {
            match word {
                "math" | "formula" | "equation" | "latex" => e.math_path = true,
                "emoji" | "emoticon" | "smiley" | "icon" => e.icon = true,
                "seal" | "stamp" | "logo" | "ornament" | "signature" | "script" | "decoration"
                | "decorative" | "divider" => e.ornament = true,
                _ => {}
            }
        }
        e
    }
}

// Look just across adjacent inline content. Skip runs of image slots and
// punctuation, but never borrow text from the next paragraph or ruby reading.
#[derive(Default)]
struct Context {
    prose: bool,
    han: bool,
    letter_sides: u8,
}

fn inline_container(tag: &str) -> bool {
    matches!(
        tag,
        "a" | "sup"
            | "sub"
            | "span"
            | "b"
            | "i"
            | "em"
            | "strong"
            | "small"
            | "ruby"
            | "rb"
            | "u"
            | "s"
            | "font"
            | "mark"
            | "picture"
            | "svg"
            | "g"
    )
}

fn context(n: Node) -> Context {
    let mut result = Context::default();
    for left in [true, false] {
        let mut cursor = n;
        // Bound work on long runs of adjacent images and deeply nested spans.
        for _ in 0..32 {
            let sibling = if left {
                cursor.prev_sibling()
            } else {
                cursor.next_sibling()
            };
            let Some(mut next) = sibling else {
                let Some(parent) = cursor.parent() else { break };
                if !inline_container(parent.tag_name().name()) {
                    break;
                }
                cursor = parent;
                continue;
            };
            while inline_container(next.tag_name().name()) {
                let child = if left {
                    next.last_child()
                } else {
                    next.first_child()
                };
                let Some(child) = child else { break };
                next = child;
            }
            cursor = next;
            if next.is_text() {
                let text = next.text().unwrap_or("").trim();
                if text.is_empty() {
                    continue;
                }
                result.prose = true;
                let content = text.trim_matches(|c: char| {
                    c.is_whitespace()
                        || c.is_ascii_punctuation()
                        || matches!(c as u32, 0x2000..=0x206f | 0x3000..=0x303f | 0xff01..=0xff65)
                });
                let edge = if left {
                    content.chars().next_back()
                } else {
                    content.chars().next()
                };
                if let Some(c) = edge {
                    result.han |= han(c);
                    result.letter_sides += u8::from(c.is_alphabetic());
                    break;
                }
            } else if next.is_element()
                && !inline_container(next.tag_name().name())
                && !matches!(
                    next.tag_name().name(),
                    "img" | "image" | "rt" | "rp" | "script" | "style"
                )
            {
                break;
            }
        }
    }
    result
}

pub fn classify(n: Node, r: &Raster, fixed: bool) -> &'static str {
    classify_detailed(n, r, fixed, &DisplayHint::default()).kind
}

pub fn classify_detailed(n: Node, r: &Raster, fixed: bool, hint: &DisplayHint) -> Classification {
    let mut markup = DisplayHint::default();
    let e = Evidence::collect(n, hint, &mut markup);
    let layout = Layout::new(hint, &markup, r);
    if fixed {
        return layout.result("fixed-page", "fixed-page", "fixed", "zoom", "explicit");
    }
    if is_cover_image(n) {
        return layout.result("illustration", "cover", "block", "zoom", "explicit");
    }

    let alt = n.attribute("alt").unwrap_or("").trim();
    let single_han = alt.chars().next().is_some_and(han) && alt.chars().count() == 1;
    // Circled dingbat digits overlap the pictograph range. Only a compact
    // marker with its own label can use this evidence, never a sibling's text.
    let circled = circled_number(alt);
    let pictograph = !circled && (alt.chars().any(emoji) || alt.eq_ignore_ascii_case("emoji"));
    let icon = e.icon || pictograph;
    let ornament = e.ornament
        || matches!(
            alt.to_ascii_lowercase().as_str(),
            "seal" | "logo" | "stamp" | "signature" | "印章" | "印鉴" | "签名" | "徽标"
        );
    let formula = e.formula || layout.math;
    let superscript = e.superscript || layout.align == Some("super");
    let relative = layout.height.or(layout.width);
    let small = r.width().min(r.height()) > 0 && r.width().max(r.height()) <= 64;
    let wide = r.width() > r.height().saturating_mul(2);
    let marker_size = match (layout.width, layout.height) {
        (Some(w), Some(h)) => w <= 1.5 && h <= 1.25,
        (Some(v), None) | (None, Some(v)) => v <= 1.25 && !wide,
        (None, None) => small && !wide,
    };
    let number = !alt.is_empty()
        && alt.chars().count() <= 4
        && alt
            .chars()
            .all(|c| c.is_numeric() || matches!(c, '*' | '†' | '‡'));

    // A reference is specific to this occurrence. Weak evidence cannot turn
    // illustrations in definition lists or ordinary navigation into markers.
    let linked_note = e.link && (e.note_target || e.note_label) && (!wide || marker_size);
    let tiny_reference = marker_size
        && !layout.block
        && !e.glyph
        && !pictograph
        && (e.link
            || (circled && !e.figure)
            || (e.note_label && (superscript || relative.is_some() || number))
            || (superscript && (number || relative.is_some()) && !single_han && !icon));
    let marker = !formula && !ornament && (linked_note || tiny_reference);
    if (e.reference || marker)
        && !e.definition
        && !e.non_note_link
        && !n.ancestors().any(crate::publisher_styles::is_toc_region)
    {
        let mut result = layout.result(
            "note-icon",
            "note-icon",
            "inline",
            "annotation",
            if e.reference {
                "explicit"
            } else {
                "corroborated"
            },
        );
        result.trusted_marker = trusted_marker(n);
        return result;
    }

    let block = layout.block || e.figure;
    let inline = layout.inline || e.inline;
    let equation = alt.split_once('=').is_some_and(|(lhs, rhs)| {
        lhs.chars().any(char::is_alphanumeric) && rhs.chars().any(char::is_alphanumeric)
    });
    let line_size = relative.is_some_and(|v| v <= 2.5);
    if formula
        || (!block
            && !icon
            && !ornament
            && !e.glyph
            && (e.math_path && (inline || line_size || equation)
                || equation && (inline || line_size)))
    {
        return layout.result(
            "formula",
            "formula",
            if layout.block || (e.figure && !inline) {
                "block"
            } else {
                "inline"
            },
            "preview",
            if formula { "explicit" } else { "corroborated" },
        );
    }
    if block {
        return layout.result(
            "illustration",
            if ornament { "ornament" } else { "illustration" },
            "block",
            "zoom",
            "explicit",
        );
    }

    let nearby = context(n);
    // Inline dimensions establish the line box before intrinsic proportions.
    // Preserve explicit gaiji semantics when the raster can safely be masked.
    let publisher_inline = inline && relative.is_some();
    let glyph = r.is_mono()
        && !icon
        && !ornament
        && !wide
        && !e.link
        && relative.is_none_or(|v| v <= 2.0)
        && (e.glyph
            || (!publisher_inline
                && !e.math_path
                && nearby.prose
                && (single_han || (nearby.han && alt.is_empty()))));
    if glyph {
        return layout.result(
            "glyph",
            "glyph",
            "inline",
            "none",
            if e.glyph { "explicit" } else { "corroborated" },
        );
    }
    // A paragraph can contain a caption, [1], or text beyond a line break.
    // Only use its prose hint between adjacent letters, within the same run.
    let between_letters = hint.in_prose && nearby.letter_sides == 2;
    if inline
        || line_size
        || e.glyph
        || pictograph
        || (icon && relative.is_none() && small)
        || (relative.is_none()
            && !wide
            && nearby.prose
            && (between_letters
                || small
                || single_han
                || layout.align.is_some()
                || superscript
                || ornament))
    {
        return layout.result(
            "inline",
            if ornament { "ornament" } else { "icon" },
            "inline",
            if e.link { "preview" } else { "none" },
            if inline || line_size {
                "explicit"
            } else {
                "inferred"
            },
        );
    }
    layout.result(
        "illustration",
        if ornament { "ornament" } else { "illustration" },
        "block",
        "zoom",
        if wide || ornament {
            "inferred"
        } else {
            "unknown"
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use roxmltree::Document;

    fn raster(width: u32, height: u32, mono: bool) -> Raster {
        Raster {
            width,
            height,
            mono,
            mime: "image/png".into(),
            digest: String::new(),
        }
    }

    fn classify_one(xml: &str, r: &Raster, hint: &DisplayHint) -> Classification {
        let doc = Document::parse(xml).unwrap();
        let n = doc
            .descendants()
            .find(|n| matches!(n.tag_name().name(), "img" | "image"))
            .unwrap();
        classify_detailed(n, r, false, hint)
    }

    #[test]
    fn image_only_covers_outrank_badges_and_decorations() {
        let r = raster(32, 32, true);
        for xml in [
            "<body id='cover'><a href='book.xhtml'><img class='ornament' alt='①'/></a></body>",
            "<body xmlns:e='http://www.idpf.org/2007/ops' e:type='cover'><svg><title>封面</title><image href='stamp.jpg'/></svg></body>",
            "<html><head><title>Cover</title></head><body><p class='note'><img class='note-icon' alt='1'/></p></body></html>",
            "<body><img src='../Images/Cover.jpg?size=1' alt='logo'/></body>",
        ] {
            let c = classify_one(xml, &r, &DisplayHint::default());
            assert_eq!(
                (c.kind, c.semantic, c.placement, c.action, c.trusted_marker),
                ("illustration", "cover", "block", "zoom", None),
                "{xml}"
            );
        }
        let doc = Document::parse("<body class='cover'><img/></body>").unwrap();
        let img = doc.root_element().first_element_child().unwrap();
        assert_eq!(classify(img, &r, true), "fixed-page");
        for xml in [
            "<body><p>正文<img src='cover.png'/></p></body>",
            "<body class='cover'><img/><img/></body>",
            "<body><img src='covers/ornament.png'/></body>",
        ] {
            assert_ne!(
                classify_one(xml, &r, &DisplayHint::default()).semantic,
                "cover"
            );
        }
    }

    #[test]
    fn only_printed_image_numbers_are_trusted() {
        let r = raster(24, 24, true);
        for (markup, number) in [
            ("<img/>", None),
            ("<img src='note-9.png' data-ps-note-icon='1'/>", None),
            ("<img alt='note 9'/>", None),
            ("<img alt='1' title='2'/>", None),
            ("<img alt='※'/>", None),
            ("<img alt='⑮'/>", Some(15)),
            ("<img alt='【２３】'/>", Some(23)),
            ("<img aria-label='[7]'/>", Some(7)),
            (
                "<svg><title>❷</title><image href='icon.png'/></svg>",
                Some(2),
            ),
        ] {
            let xml =
                format!("<ol start='9'><li><a id='fnref8' href='#fn6'>{markup}</a></li></ol>");
            let c = classify_one(&xml, &r, &DisplayHint::default());
            assert_eq!((c.kind, c.trusted_marker), ("note-icon", number), "{xml}");
        }
        for xml in [
            "<nav><a class='noteref' href='#fn1'><img alt='1'/></a></nav>",
            "<aside role='doc-footnote'><img class='note-marker' alt='①'/></aside>",
            "<div class='toc-list'><a href='#fn1'><img alt='1'/></a></div>",
            "<body><h1>Table of Contents</h1><blockquote><a href='#fn1'><img alt='1'/></a></blockquote></body>",
        ] {
            let c = classify_one(xml, &r, &DisplayHint::default());
            assert_ne!(c.kind, "note-icon", "{xml}");
            assert_eq!(c.trusted_marker, None);
        }
    }

    #[test]
    fn prose_and_adjacent_markers_do_not_shrink_plates() {
        let plate = raster(1200, 180, false);
        let hint = DisplayHint {
            in_prose: true,
            ..Default::default()
        };
        for xml in [
            "<p><img/>[1]</p>",
            "<p><sup><a href='#fn1'>①</a></sup><img/></p>",
            "<p>甲<img alt='①'/>乙</p>",
            "<p>图题<br/><img/><br/>正文</p>",
        ] {
            let result = classify_one(xml, &plate, &hint);
            assert_eq!(
                (
                    result.kind,
                    result.semantic,
                    result.placement,
                    result.action
                ),
                ("illustration", "illustration", "block", "zoom"),
                "{xml}"
            );
        }
        let formula = classify_one("<p>甲<img class='inline-math'/>乙</p>", &plate, &hint);
        assert_eq!((formula.kind, formula.placement), ("formula", "inline"));
    }

    #[test]
    fn note_badges_share_the_reader_contract_without_claiming_ordinary_icons() {
        let r = raster(32, 32, true);
        let hint = DisplayHint {
            in_prose: true,
            ..Default::default()
        };
        for xml in [
            "<p>文<img class='note-marker'/>字</p>",
            "<p>文<img alt='①'/>字</p>",
            "<p>文<sup><img alt='❶'/></sup>字</p>",
            "<p>文<a href='#fn1'><img class='note-icon'/></a>字</p>",
        ] {
            let result = classify_one(xml, &r, &hint);
            assert_eq!(
                (
                    result.kind,
                    result.semantic,
                    result.placement,
                    result.action
                ),
                ("note-icon", "note-icon", "inline", "annotation"),
                "{xml}"
            );
        }
        for xml in [
            "<p>文<img class='icon' alt='1'/>字</p>",
            "<p>文<img class='ornament' alt='①'/>字</p>",
            "<p>文<img class='formula' alt='①'/>字</p>",
            "<p>文<img class='note-marker-extra'/>字</p>",
            "<nav><img alt='①'/></nav>",
        ] {
            assert_ne!(classify_one(xml, &r, &hint).kind, "note-icon", "{xml}");
        }
    }

    #[test]
    fn furigana_requires_maskable_ink_and_decorations_stay_distinct() {
        let hint = DisplayHint::default();
        let xml = "<span class='furigana'><img alt='かな' style='height:1em'/></span>";
        assert_eq!(
            classify_one(xml, &raster(32, 32, true), &hint).kind,
            "glyph"
        );
        assert_ne!(
            classify_one(xml, &raster(32, 32, false), &hint).kind,
            "glyph"
        );
        let result = classify_one(
            "<p>甲<img class='decorative'/>乙</p>",
            &raster(32, 32, true),
            &hint,
        );
        assert_eq!((result.kind, result.semantic), ("inline", "ornament"));
    }

    #[test]
    fn definition_zones_and_filename_fragments_are_not_references() {
        let page = raster(512, 512, false);
        for xml in [
            "<div class='zhushi-content'><img src='zhushi.png'/></div>",
            "<aside class='footnotes'><img src='my-footnote.jpg'/></aside>",
            "<p><img class='aftermath' src='mathilda.png' alt='a=b'/></p>",
            "<span class='duokan-footnote-item'><img alt='=' style='background:url(zhushi)'/></span>",
        ] {
            assert_eq!(
                classify_one(xml, &page, &DisplayHint::default()).kind,
                "illustration",
                "{xml}"
            );
        }
        for class in ["zhushi", "note", "icon", "footnote", "noteref-extra"] {
            let xml = format!("<p>甲<img class='{class}' src='zhushi.png' alt='字'/>乙</p>");
            assert_ne!(
                classify_one(&xml, &raster(16, 16, true), &DisplayHint::default()).kind,
                "note-icon"
            );
        }
        let hint = DisplayHint {
            is_explicit_link: true,
            in_definition_zone: true,
            ..Default::default()
        };
        assert_ne!(
            classify_one("<img/>", &raster(16, 16, true), &hint).kind,
            "note-icon"
        );
    }

    #[test]
    fn publisher_size_identifies_high_resolution_duokan_reference_in_figure() {
        let hint = DisplayHint {
            display: Some("inline-block".into()),
            height_em: Some(0.8),
            vertical_align: Some("super".into()),
            is_figure_context: true,
            ..Default::default()
        };
        let r = raster(512, 512, false);
        let result = classify_one(
            "<figure><a class='duokan-footnote' href='#a'><span><img/></span></a></figure>",
            &r,
            &hint,
        );
        assert_eq!(
            (result.kind, result.semantic, result.action),
            ("note-icon", "note-icon", "annotation")
        );
        assert_eq!(
            (
                result.display_height_em,
                result.vertical_align,
                result.size_source
            ),
            (Some(0.8), Some("super"), "publisher")
        );
        let plain = "<a href='text.xhtml#x'><img/></a>";
        assert_eq!(classify_one(plain, &r, &hint).kind, "note-icon");
        assert_eq!(
            classify_one(plain, &r, &DisplayHint::default()).kind,
            "illustration"
        );
    }

    #[test]
    fn svg_wrappers_and_bare_links_keep_reference_semantics() {
        let r = raster(32, 32, true);
        for xml in [
            "<a href='#a'><img/></a>",
            "<a class='kindle-footnote' href='#ftn2'><sup><img/></sup></a>",
            "<span role='doc-noteref'><svg><g><image href='i.png'/></g></svg></span>",
            "<sup xmlns:e='http://www.idpf.org/2007/ops' e:type='noteref'><img class='math'/></sup>",
            "<figure><svg xmlns:x='http://www.w3.org/1999/xlink'><a x:href='#fn1'><image x:href='i.png'/></a></svg></figure>",
        ] {
            assert_eq!(
                classify_one(xml, &r, &DisplayHint::default()).kind,
                "note-icon",
                "{xml}"
            );
        }
        for xml in [
            "<a href='//example.invalid/#fn1'><img/></a>",
            "<nav><a href='#x'><img/></a></nav>",
            "<a href='#fnref1'><img/></a>",
        ] {
            assert_ne!(
                classify_one(xml, &r, &DisplayHint::default()).kind,
                "note-icon"
            );
        }
    }

    #[test]
    fn note_tokens_do_not_leak_from_paths_or_other_reference_types() {
        let hint = DisplayHint {
            is_explicit_link: true,
            ..Default::default()
        };
        let page = raster(512, 512, false);
        for target in [
            "notes/gallery.xhtml#x",
            "release-notes.xhtml#x",
            "gallery.xhtml?notes",
        ] {
            let xml = format!("<a href='{target}'><img src='footnote.png'/></a>");
            assert_eq!(
                classify_one(&xml, &page, &hint).kind,
                "illustration",
                "{target}"
            );
        }
        let small = raster(24, 24, false);
        for xml in [
            "<a href='//example.invalid/#fn2'><img/></a>",
            "<a class='chapter' href='#x'><img/></a>",
            "<a role='doc-chapter-ref' href='#x'><img/></a>",
            "<a class='index-reference' href='#x'><img/></a>",
            "<a class='page-ref' href='#x'><img/></a>",
            "<div class='zhushi-content'><a href='#x'><img/></a></div>",
        ] {
            assert_ne!(classify_one(xml, &small, &hint).kind, "note-icon", "{xml}");
        }
        assert_eq!(
            classify_one("<a href='../notes.xhtml#x'><img/></a>", &page, &hint).kind,
            "note-icon"
        );
        assert_eq!(
            classify_one("<a href='#fn:2'><img/></a>", &page, &hint).kind,
            "note-icon"
        );
    }

    #[test]
    fn legacy_and_detailed_classifiers_agree_on_figure_svg_boundaries() {
        let r = raster(512, 512, false);
        for (role, expected) in [
            ("doc-endnoteref", "note-icon"),
            ("doc-endnoteref-extra", "illustration"),
            ("doc-footnote", "illustration"),
        ] {
            let xml = format!(
                "<figure><span role='{role}'><svg><image href='zhushi.png'/></svg></span></figure>"
            );
            let doc = Document::parse(&xml).unwrap();
            let n = doc.descendants().find(|n| n.has_tag_name("image")).unwrap();
            for fixed in [false, true] {
                let legacy = classify(n, &r, fixed);
                assert_eq!(
                    legacy,
                    if fixed { "fixed-page" } else { expected },
                    "{role}"
                );
                assert_eq!(
                    legacy,
                    classify_detailed(n, &r, fixed, &DisplayHint::default()).kind
                );
            }
        }
    }

    #[test]
    fn invalid_publisher_dimensions_cannot_shrink_a_linked_illustration() {
        let r = raster(512, 512, false);
        for value in [0.0, -0.0, -1.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let hint = DisplayHint {
                display: None,
                width_em: Some(value),
                height_em: Some(value),
                max_width_em: Some(value),
                max_height_em: Some(value),
                vertical_align: Some("baseline".into()),
                in_definition_zone: false,
                in_reference_zone: false,
                is_explicit_link: true,
                is_figure_context: false,
                in_prose: false,
            };
            let result = classify_one("<a href='#x'><img/></a>", &r, &hint);
            assert_eq!(
                (result.kind, result.size_source),
                ("illustration", "intrinsic")
            );
            assert_eq!(
                (result.display_width_em, result.display_height_em),
                (None, None)
            );
        }
    }

    #[test]
    fn wide_formula_respects_publisher_placement_and_class_boundaries() {
        let r = raster(600, 100, false);
        let mut hint = DisplayHint {
            display: Some("inline".into()),
            width_em: Some(6.0),
            height_em: Some(1.0),
            ..Default::default()
        };
        let xml = "<p><img class='inline-math' alt='diagram'/></p>";
        let result = classify_one(xml, &r, &hint);
        assert_eq!(
            (result.kind, result.placement, result.display_width_em),
            ("formula", "inline", Some(6.0))
        );
        assert_eq!(
            classify_one("<img src='math-1.png'/>", &r, &hint).kind,
            "formula"
        );
        assert_eq!(
            classify_one("<img src='aftermath.png'/>", &r, &hint).kind,
            "inline"
        );
        hint.display = Some("block".into());
        assert_eq!(classify_one(xml, &r, &hint).placement, "block");
        assert_eq!(
            classify_one("<img style='math-style:compact'/>", &r, &hint).kind,
            "formula"
        );
        assert_eq!(
            classify_one("<img alt='x=y'/>", &r, &hint).kind,
            "illustration"
        );
    }

    #[test]
    fn color_and_emoji_never_receive_glyph_masks() -> Result<()> {
        let mut pixels = image::RgbaImage::from_pixel(32, 32, image::Rgba([255, 0, 0, 0]));
        for y in 0..32 {
            pixels.put_pixel(8, y, image::Rgba([0, 0, 0, 255]));
        }
        assert!(monochrome(&pixels));
        pixels.put_pixel(9, 9, image::Rgba([255, 32, 0, 255]));
        let mut png = Cursor::new(Vec::new());
        pixels.write_to(&mut png, ImageFormat::Png)?;
        let color = Raster::inspect(png.get_ref())?;
        assert_eq!(
            (color.width(), color.height(), color.is_mono()),
            (32, 32, false)
        );
        assert!(glyph_mask(png.get_ref()).is_err());
        let hint = DisplayHint::default();
        let xml = "<p>甲<img class='gaiji' alt='𠮷'/>乙</p>";
        assert_eq!(classify_one(xml, &color, &hint).kind, "inline");
        let mono = raster(32, 32, true);
        assert_eq!(classify_one(xml, &mono, &hint).kind, "glyph");
        for xml in [
            "<p>甲<img alt='🙂'/>乙</p>",
            "<p>甲<img class='emoji'/>乙</p>",
            "<p>甲<img src='emoji-1.png'/>乙</p>",
        ] {
            assert_eq!(classify_one(xml, &mono, &hint).kind, "inline");
        }
        for class in ["logo", "seal", "script"] {
            let xml = format!("<p>甲<img class='{class}'/>乙</p>");
            assert_eq!(classify_one(&xml, &mono, &hint).semantic, "ornament");
        }
        Ok(())
    }

    #[test]
    fn repeated_bitmap_keeps_distinct_slots_even_at_the_same_offset() {
        let xml = "<body><p>甲<img class='glyph' src='psimg:0'/>\
            <a href='#fn1'><img class='note-marker' src='psimg:0'/></a>\
            <a href='#fn2'><img class='note-icon' src='psimg:0'/></a>乙</p>\
            <figure><img src='psimg:0'/></figure></body>";
        let doc = Document::parse(xml).unwrap();
        let r = raster(32, 32, true);
        let details: Vec<_> = doc
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .map(|n| classify_detailed(n, &r, false, &DisplayHint::default()))
            .collect();
        let segments = ps_reader_host::classified_lines(xml, |occurrence, _| {
            details[occurrence].placement == "inline"
        });
        let slots: Vec<_> = segments
            .slots
            .iter()
            .map(|s| {
                (
                    s.image,
                    s.occurrence,
                    s.offset_utf16,
                    details[s.occurrence].kind,
                )
            })
            .collect();
        assert_eq!(
            slots,
            [
                (0, 0, Some(1), "glyph"),
                (0, 1, Some(1), "note-icon"),
                (0, 2, Some(1), "note-icon"),
                (0, 3, None, "illustration"),
            ]
        );
    }

    #[test]
    fn repeated_resource_uses_local_context_including_punctuation_and_runs() {
        let doc = Document::parse(
            "<body><p>𠮷大笑，<img src='g.png'/>下驴来</p>
            <p>流得<img src='g.png'/><span><img src='g.png'/></span>的响</p>
            <p><img src='g.png'/>。句首</p><p><img src='g.png'/></p><p>图后</p>
            <figure><img src='g.png'/></figure><a href='#fn1'><img src='g.png'/></a></body>",
        )
        .unwrap();
        let r = raster(192, 160, true);
        let kinds: Vec<_> = doc
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .map(|n| classify(n, &r, false))
            .collect();
        assert_eq!(
            kinds,
            [
                "glyph",
                "glyph",
                "glyph",
                "glyph",
                "illustration",
                "illustration",
                "note-icon"
            ]
        );
        let last = doc.descendants().rfind(|n| n.has_tag_name("img")).unwrap();
        assert_eq!(classify(last, &r, true), "fixed-page");
    }

    #[test]
    fn explicit_sizes_override_intrinsic_dimensions_in_both_directions() {
        let r = raster(32, 32, true);
        let hint = DisplayHint {
            width_em: Some(8.0),
            height_em: Some(8.0),
            ..Default::default()
        };
        assert_eq!(
            classify_one("<p>甲<a href='#x'><img/></a>乙</p>", &r, &hint).kind,
            "illustration"
        );
        let hint = DisplayHint {
            height_em: Some(0.8),
            vertical_align: Some("super".into()),
            ..Default::default()
        };
        assert_eq!(
            classify_one("<span><img/></span>", &raster(512, 512, false), &hint).kind,
            "note-icon"
        );
        assert_ne!(
            classify_one("<a href='#x'><img/></a>", &raster(600, 100, false), &hint).kind,
            "note-icon"
        );
        let hint = DisplayHint {
            display: Some("inline".into()),
            height_em: Some(1.0),
            ..Default::default()
        };
        assert_eq!(classify_one("<p>甲<img/>乙</p>", &r, &hint).kind, "inline");
        assert_eq!(
            classify_one("<p>甲<img class='gaiji'/>乙</p>", &r, &hint).kind,
            "glyph"
        );
    }

    #[test]
    fn invalid_hints_fall_back_to_markup_and_respect_size_caps() {
        let hint = DisplayHint {
            height_em: Some(f32::NAN),
            width_em: Some(-1.0),
            max_width_em: Some(f32::INFINITY),
            max_height_em: Some(0.0),
            vertical_align: Some("invalid".into()),
            ..Default::default()
        };
        let r = raster(512, 512, false);
        let result = classify_one(
            "<span><img width='1em' style='height:2em;max-height:.9em;vertical-align:baseline'/></span>",
            &r,
            &hint,
        );
        assert_eq!(
            (
                result.size_source,
                result.display_width_em,
                result.display_height_em,
                result.vertical_align
            ),
            ("markup", Some(1.0), Some(0.9), Some("baseline"))
        );
        assert_eq!(result.kind, "inline");
        assert_eq!(
            classify_one("<img style='width:11em'/>", &r, &hint).kind,
            "illustration"
        );
        let hint = DisplayHint {
            max_height_em: Some(1.1),
            is_explicit_link: true,
            ..Default::default()
        };
        assert_eq!(classify_one("<img/>", &r, &hint).kind, "note-icon");
    }
}
