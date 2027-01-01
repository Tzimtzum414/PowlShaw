//! Package-only font references. No family names or archive paths cross IPC.
use super::*;
use crate::archive::{Entries, read};
use std::collections::{HashMap, HashSet};
use zip::ZipArchive;

pub(super) const MAX_FONTS: usize = 128;
const LIMIT: usize = 24 << 20;
const DECODED: usize = 32 << 20;

fn word(b: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?) as usize)
}
fn short(b: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?) as usize)
}

// Validate the container and count decoded table bytes before the WebView's
// font sanitizer sees the stream. Never expand compressed font data in Rust.
fn inspect(b: &[u8]) -> Option<(&'static str, usize)> {
    if b.len() > LIMIT {
        return None;
    }
    let signature = b.get(..4)?;
    if matches!(signature, b"OTTO" | b"\0\x01\0\0" | b"true") {
        let face = ttf_parser::Face::parse(b, 0).ok()?;
        let tables = face.tables();
        if tables.cmap.is_none()
            || tables.hmtx.is_none()
            || (tables.glyf.is_none() && tables.cff.is_none() && tables.cff2.is_none())
        {
            return None;
        }
        let count = short(b, 4)?;
        if !(1..=256).contains(&count) {
            return None;
        }
        let mut total = 0usize;
        for i in 0..count {
            let at = 12 + 16 * i;
            let n = word(b, at + 12)?;
            b.get(word(b, at + 8)?..)?.get(..n)?;
            total = total.checked_add(n)?;
        }
        return (total <= DECODED).then_some((
            if signature == b"OTTO" {
                "font/otf"
            } else {
                "font/ttf"
            },
            total,
        ));
    }
    let w2 = signature == b"wOF2";
    if (!w2 && signature != b"wOFF")
        || !matches!(b.get(4..8)?, b"OTTO" | b"\0\x01\0\0")
        || word(b, 8)? != b.len()
        || short(b, 14)? != 0
    {
        return None;
    }
    let count = short(b, 12)?;
    let size = word(b, 16)?;
    if !(4..=256).contains(&count) || size > DECODED {
        return None;
    }
    let mut total = 12 + count * 16;
    if w2 {
        let mut at = 48;
        let mut expanded = 0usize;
        let mut tags = 0u64;
        for _ in 0..count {
            let flags = *b.get(at)?;
            at += 1;
            let index = flags & 63;
            if index == 63 {
                at += 4
            } else {
                tags |= 1 << index
            }
            let n = base128(b, &mut at)?;
            total += n.next_multiple_of(4);
            let transformed = if matches!(index, 10 | 11) {
                flags >> 6 == 0
            } else {
                flags >> 6 != 0
            };
            expanded += if transformed { base128(b, &mut at)? } else { n };
            if expanded > DECODED || total > size {
                return None;
            }
        }
        let compressed = word(b, 20)?;
        if tags & 0b11111 != 0b11111 || compressed == 0 || compressed > b.len().checked_sub(at)? {
            return None;
        }
    } else {
        let mut required = HashSet::new();
        for i in 0..count {
            let at = 44 + i * 20;
            let offset = word(b, at + 4)?;
            let zipped = word(b, at + 8)?;
            let n = word(b, at + 12)?;
            if offset < 44 + count * 20 || zipped > n || n > size {
                return None;
            }
            b.get(offset..)?.get(..zipped)?;
            required.insert(b.get(at..at + 4)?);
            total += n.next_multiple_of(4);
            if total > size {
                return None;
            }
        }
        if [b"cmap", b"head", b"hhea", b"maxp"]
            .iter()
            .any(|tag| !required.contains(tag.as_slice()))
        {
            return None;
        }
    }
    (total == size).then_some((if w2 { "font/woff2" } else { "font/woff" }, size))
}
fn base128(b: &[u8], at: &mut usize) -> Option<usize> {
    let mut n = 0usize;
    for _ in 0..5 {
        let v = *b.get(*at)?;
        *at += 1;
        n = n.checked_mul(128)?.checked_add(usize::from(v & 127))?;
        if n > DECODED {
            return None;
        }
        if v & 128 == 0 {
            return Some(n);
        }
    }
    None
}

pub fn publisher_font(bytes: Vec<u8>, digest: &str) -> Result<ps_reader_host::Resource> {
    ensure!(bytes.len() <= LIMIT && format!("{:x}", Sha256::digest(&bytes)) == digest);
    let (mime, _) = inspect(&bytes).context("invalid embedded font")?;
    Ok(ps_reader_host::Resource {
        bytes,
        mime: mime.into(),
    })
}

#[test]
fn compressed_font_directory_has_a_decoded_limit() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../web/public/fonts");
    let font = fs::read_dir(root)?
        .flatten()
        .find(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("JetBrainsMono-latin.")
        })
        .context("test font")?;
    let mut bytes = fs::read(font.path())?;
    assert_eq!(inspect(&bytes).map(|v| v.0), Some("font/woff2"));
    assert!(inspect(&bytes[..48]).is_none());
    bytes[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(inspect(&bytes).is_none());
    Ok(())
}

#[derive(Default)]
pub(super) struct Fonts<'a> {
    pub allowed: HashSet<&'a str>,
    pub descriptors: std::collections::BTreeMap<String, serde_json::Value>,
    cache: HashMap<&'a str, Option<String>>,
    pub resources: Vec<(&'a str, String)>,
    decoded: usize,
    bytes: usize,
}
impl<'a> Fonts<'a> {
    pub fn resolve(
        &mut self,
        z: &mut ZipArchive<&mut File>,
        entries: &Entries<'a>,
        base: &str,
        src: &str,
    ) -> Option<String> {
        if src.contains([':', '\\', '?', '#']) {
            return None;
        }
        let path = entries.resolve(base, src)?;
        if !self.allowed.contains(path) || path.contains(':') {
            return None;
        }
        if let Some(id) = self.cache.get(path) {
            return id.clone();
        }
        // Bound failed probes separately. A damaged entry cannot consume a font id.
        if self.resources.len() >= MAX_FONTS || self.cache.len() >= MAX_FONTS * 4 {
            return None;
        }
        self.cache.insert(path, None);
        let len = z.by_name(path).ok()?.size() as usize;
        if len > LIMIT || self.bytes + len > 64 << 20 {
            return None;
        }
        self.bytes += len;
        let data = read(z, path).ok()?;
        let (_, size) = inspect(&data)?;
        if self.decoded + size > 96 << 20 {
            return None;
        }
        self.decoded += size;
        let id = format!("f{}", self.resources.len());
        self.resources
            .push((path, format!("{:x}", Sha256::digest(&data))));
        self.cache.insert(path, Some(id.clone()));
        Some(id)
    }
}

// Keep the wire format compatible with fontRefs. Only validated CSS FontFace
// descriptors can cross IPC. Family names and source URLs stay in the importer.
fn weight_range(value: &str) -> Option<(u16, u16)> {
    let weight = |s: &str| match s {
        "normal" => Some(400),
        "bold" => Some(700),
        _ => s.parse::<u16>().ok().filter(|w| (1..=1000).contains(w)),
    };
    let mut parts = value.split_ascii_whitespace();
    let min = weight(parts.next()?)?;
    let max = match parts.next() {
        Some(end) => weight(end)?,
        None => min,
    };
    (min <= max && parts.next().is_none()).then_some((min, max))
}

fn stretch(value: &str) -> Option<String> {
    if matches!(
        value,
        "normal"
            | "ultra-condensed"
            | "extra-condensed"
            | "condensed"
            | "semi-condensed"
            | "semi-expanded"
            | "expanded"
            | "extra-expanded"
            | "ultra-expanded"
    ) {
        return Some(value.into());
    }
    let mut result = Vec::new();
    let mut min = 0.;
    for part in value.split_ascii_whitespace() {
        let width = part.strip_suffix('%')?.parse::<f64>().ok()?;
        if result.len() == 2 || !(1.0..=1000.0).contains(&width) || width < min {
            return None;
        }
        min = width;
        result.push(format!("{width}%"));
    }
    (!result.is_empty()).then(|| result.join(" "))
}

fn unicode_range(value: &str) -> Option<String> {
    fn point(s: &str) -> Option<u32> {
        if !(1..=6).contains(&s.len()) || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        u32::from_str_radix(s, 16).ok().filter(|n| *n <= 0x10ffff)
    }
    if value.len() > 1024 {
        return None;
    }
    let mut ranges = Vec::new();
    for part in value.split(',') {
        let upper = part.trim().to_ascii_uppercase();
        let range = upper.strip_prefix("U+")?;
        if ranges.len() >= 64 {
            return None;
        }
        if let Some((start, end)) = range.split_once('-') {
            if point(start)? > point(end)? {
                return None;
            }
        } else if range.ends_with('?') {
            let prefix = range.trim_end_matches('?');
            point(&format!(
                "{prefix}{}",
                "F".repeat(range.len() - prefix.len())
            ))?;
        } else {
            point(range)?;
        }
        ranges.push(upper);
    }
    Some(ranges.join(", "))
}

pub(super) fn descriptors(fields: &HashMap<String, String>) -> serde_json::Value {
    use serde_json::json;
    let mut out = json!({});
    if let Some((lo, hi)) = fields.get("font-weight").and_then(|v| weight_range(v)) {
        out["weight"] = json!(if lo == hi {
            lo.to_string()
        } else {
            format!("{lo} {hi}")
        });
    }
    if let Some(style) = fields.get("font-style").map(String::as_str)
        && matches!(style, "normal" | "italic" | "oblique")
    {
        out["style"] = json!(style);
    }
    if let Some(width) = fields.get("font-stretch").and_then(|v| stretch(v)) {
        out["stretch"] = json!(width);
    }
    if let Some(range) = fields.get("unicode-range").and_then(|v| unicode_range(v)) {
        out["unicodeRange"] = json!(range);
    }
    out
}

#[cfg(test)]
mod descriptor_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn variable_face_keeps_only_bounded_descriptors() {
        let mut fields = HashMap::from([
            ("font-weight".into(), "250 900".into()),
            ("font-style".into(), "italic".into()),
            ("font-stretch".into(), "75% 125%".into()),
            ("unicode-range".into(), "u+4e00-9fff, U+1F6??".into()),
            ("src".into(), "<REDACTED>".into()),
        ]);
        assert_eq!(
            descriptors(&fields),
            json!({
                "weight":"250 900","style":"italic","stretch":"75% 125%",
                "unicodeRange":"U+4E00-9FFF, U+1F6??"
            })
        );
        fields.insert("font-weight".into(), "900 200".into());
        fields.insert("unicode-range".into(), "U+FF-00, U+110000".into());
        fields.insert("font-stretch".into(), "NaN%".into());
        assert_eq!(descriptors(&fields), json!({"style":"italic"}));
    }

    #[test]
    fn invalid_ranges_do_not_admit_arbitrary_css() {
        for input in ["U+??1?", "U+FFFFFF", "U+20,", "U+41;src:url(x)", "U+1-2-3"] {
            assert!(unicode_range(input).is_none());
        }
        assert_eq!(weight_range("bold"), Some((700, 700)));
        assert_eq!(weight_range("0 1001"), None);
    }
}
