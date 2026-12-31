use anyhow::{Result, ensure};
use image::{ImageFormat, ImageReader};
use roxmltree::Node;
use sha2::{Digest, Sha256};
use std::io::Cursor;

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
    pub fn inspect(bytes: &[u8]) -> Result<Self> {
        let fmt = image::guess_format(bytes)?;
        let (width, height) =
            ImageReader::with_format(Cursor::new(bytes), fmt).into_dimensions()?;
        let mono = if width.max(height) <= 1024 && width.min(height) * 4 >= width.max(height) * 3 {
            let pixels = decode(bytes)?.to_rgba8();
            let (mut white, mut dark, mut colored) = (0, 0, 0);
            for p in pixels.pixels() {
                let [r, g, b, a] = p.0;
                if a < 16 || r.min(g).min(b) > 226 {
                    white += 1;
                }
                if a > 160 && r.max(g).max(b) < 112 {
                    dark += 1;
                }
                if a > 32 && r.max(g).max(b) - r.min(g).min(b) > 35 {
                    colored += 1;
                }
            }
            let n = width * height;
            white * 3 > n && dark * 100 > n && colored * 100 < n
        } else {
            false
        };
        Ok(Self {
            width,
            height,
            mono,
            mime: fmt.to_mime_type().into(),
            digest: format!("{:x}", Sha256::digest(bytes)),
        })
    }
}
pub fn glyph_mask(bytes: &[u8]) -> Result<Vec<u8>> {
    ensure!(Raster::inspect(bytes)?.mono, "not a monochrome glyph");
    let mut pixels = decode(bytes)?.to_rgba8();
    for p in pixels.pixels_mut() {
        let [r, g, b, a] = p.0;
        let light = (299 * u32::from(r) + 587 * u32::from(g) + 114 * u32::from(b) + 500) / 1000;
        *p = image::Rgba([0, 0, 0, ((255 - light) * u32::from(a) / 255) as u8]);
    }
    let mut buf = Cursor::new(Vec::new());
    pixels.write_to(&mut buf, ImageFormat::Png)?;
    Ok(buf.into_inner())
}
fn han(c: char) -> bool {
    matches!(c as u32,0x3400..=0x9fff|0xf900..=0xfaff|0x20000..=0x323af)
}
pub fn classify(n: Node, r: &Raster, fixed: bool) -> &'static str {
    if fixed {
        return "fixed-page";
    }
    let alt = n.attribute("alt").unwrap_or("").trim();
    let attrs = n
        .ancestors()
        .take(3)
        .flat_map(|a| {
            [
                a.attribute("class"),
                a.attribute("style"),
                a.attribute("role"),
                a.attribute("src"),
            ]
        })
        .flatten()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| attrs.contains(w));
    if has(&["formula", "math", "equation", "latex"]) || alt.contains('=') {
        return "formula";
    }
    if has(&["noteref", "footnote", "note-icon", "zhushi"])
        || n.ancestors().any(crate::epub_notes::noteref)
    {
        return "note-icon";
    }
    if n.ancestors().any(|a| a.has_tag_name("figure"))
        || has(&["cover", "illustration"])
        || r.width > r.height.saturating_mul(2)
    {
        return "illustration";
    }
    let Some(block) = n
        .ancestors()
        .find(|a| matches!(a.tag_name().name(), "p" | "div" | "li" | "td"))
    else {
        return "illustration";
    };
    let mut left = None;
    let mut right = None;
    for t in block.descendants().filter(|t| t.is_text()) {
        let text = t.text().unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        if t.range().start < n.range().start {
            left = text.chars().next_back()
        } else {
            right = text.chars().next();
            break;
        }
    }
    if left.is_none() && right.is_none() {
        return "illustration";
    }
    let css = has(&["1em", "baseline", "vertical-align", "text-bottom"])
        || ["height", "width"]
            .iter()
            .any(|key| n.attribute(*key) == Some("1em"));
    let class = has(&["gaiji", "glyph", "hanzi", "rare-char"]);
    let single = alt.chars().count() == 1 && alt.chars().all(han);
    let both = left.is_some_and(han) && right.is_some_and(han);
    let score = u8::from(both) * 2
        + u8::from(single) * 3
        + u8::from(class) * 3
        + u8::from(css) * 2
        + u8::from(r.width <= 96);
    if r.mono && score >= 3 && !has(&["emoji", "emoticon"]) {
        return "glyph";
    }
    if css
        || class
        || single
        || has(&["inline", "emoji"])
        || both && r.width <= 64 && r.height <= 64
    {
        return "inline";
    }
    "illustration"
}
