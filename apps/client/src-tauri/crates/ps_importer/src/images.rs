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
        if a >= 64 && r.max(g).max(b) - r.min(g).min(b) > 45 {
            colored += 1;
        }
    }
    let n = pixels.width() * pixels.height();
    paper * 3 > n && ink * 200 > n && colored * 25 < n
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
        .or_else(|| n.ancestors().find(|a| a.has_tag_name("span")))
    else {
        return "illustration";
    };
    let mut left = None;
    let mut right = None;
    for t in block.descendants().filter(|t| {
        t.is_text()
            && !t.ancestors().take_while(|a| *a != block).any(|a| {
                matches!(
                    a.tag_name().name(),
                    "p" | "div" | "li" | "td" | "figure" | "figcaption" | "rt"
                )
            })
    }) {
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
    if r.mono && !has(&["emoji", "emoticon"]) {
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
