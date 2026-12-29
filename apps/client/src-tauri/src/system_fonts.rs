//! Only enumerate names. The WebView resolves a selected face with CSS local().
use anyhow::Result;
use serde_json::{Value, json};

pub fn list() -> Result<Value> {
    #[cfg(desktop)]
    {
        #[cfg(windows)]
        {
            let faces = windows_faces();
            if !faces.is_empty() {
                return Ok(Value::Array(faces));
            }
        }
        let mut names = Vec::new();
        platform::enumerate(&mut names)?;
        names.sort_unstable();
        names.dedup();
        Ok(Value::Array(names.into_iter().map(|(family, full, postscript, style, weight)| {
            json!({"family":family, "fullName":full, "postscriptName":postscript, "style":style, "weight":weight})
        }).collect()))
    }
    #[cfg(mobile)]
    Ok(json!([]))
}

#[cfg(any(desktop, test))]
type Names = Vec<(String, String, String, String, u16)>;

#[cfg(any(desktop, test))]
fn add(out: &mut Names, family: &str, full: &str, postscript: &str, style: &str, weight: i32) {
    let valid = |s: &str| {
        s.len() <= 384
            && s.encode_utf16().count() <= 128
            && !s.starts_with(['@', '.'])
            && !s
                .chars()
                .any(|c| c.is_control() || "/\\:;{}\"<>".contains(c))
    };
    if out.len() < 20000
        && !family.trim().is_empty()
        && valid(family)
        && valid(full)
        && valid(postscript)
        && valid(style)
        && (0..=1000).contains(&weight)
    {
        let full = if full.trim().is_empty() {
            family.trim()
        } else {
            full.trim()
        };
        // CSS local() accepts the exact full face name as well as the PS name.
        let ps = if postscript.trim().is_empty() {
            full
        } else {
            postscript.trim()
        };
        let style = if style.trim().is_empty() {
            "Regular"
        } else {
            style.trim()
        };
        let weight = if weight == 0 {
            style_weight(style)
        } else {
            weight as u16
        };
        out.push((
            family.trim().into(),
            full.into(),
            ps.into(),
            style.into(),
            weight,
        ));
    }
}

fn style_weight(style: &str) -> u16 {
    let s = style.to_lowercase().replace([' ', '-', '_'], "");
    [
        ("thin", 100),
        ("extralight", 200),
        ("ultralight", 200),
        ("light", 300),
        ("medium", 500),
        ("semibold", 600),
        ("demibold", 600),
        ("extrabold", 800),
        ("ultrabold", 800),
        ("bold", 700),
        ("black", 900),
        ("heavy", 900),
    ]
    .into_iter()
    .find_map(|(name, weight)| s.contains(name).then_some(weight))
    .unwrap_or(400)
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use windows_sys::Win32::Graphics::Gdi::*;
    fn text(s: &[u16]) -> String {
        String::from_utf16_lossy(&s[..s.iter().position(|&c| c == 0).unwrap_or(s.len())])
    }
    // Read only OpenType's bounded name table, never the font file or path.
    fn postscript_name(face: &LOGFONTW) -> Option<String> {
        let bytes = unsafe {
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            if dc.is_null() {
                return None;
            }
            let font = CreateFontIndirectW(face);
            let mut bytes = Vec::new();
            if !font.is_null() {
                let old = SelectObject(dc, font);
                if !old.is_null() {
                    let table = u32::from_le_bytes(*b"name");
                    let size = GetFontData(dc, table, 0, std::ptr::null_mut(), 0);
                    if (6..=262144).contains(&size) {
                        bytes.resize(size as usize, 0u8);
                        if GetFontData(dc, table, 0, bytes.as_mut_ptr().cast(), size) != size {
                            bytes.clear()
                        }
                    }
                    SelectObject(dc, old);
                }
                DeleteObject(font);
            }
            DeleteDC(dc);
            bytes
        };
        let word = |i: usize| -> Option<usize> {
            Some(u16::from_be_bytes(bytes.get(i..i + 2)?.try_into().ok()?) as usize)
        };
        let base = word(4)?;
        for i in 0..word(2)? {
            let r = 6 + 12 * i;
            if word(r + 6)? != 6 || !matches!(word(r)?, 0 | 3) {
                continue;
            }
            let start = base + word(r + 10)?;
            let raw = bytes.get(start..start + word(r + 8)?)?;
            let (units, remainder) = raw.as_chunks::<2>();
            if !units.is_empty()
                && raw.len() <= 126
                && remainder.is_empty()
                && units.iter().all(|c| c[0] == 0 && c[1].is_ascii_graphic())
            {
                return Some(units.iter().map(|c| char::from(c[1])).collect());
            }
        }
        None
    }
    unsafe extern "system" fn collect(
        ptr: *const LOGFONTW,
        _: *const TEXTMETRICW,
        _: u32,
        data: isize,
    ) -> i32 {
        // EnumFontFamiliesExW invokes this synchronously with an ENUMLOGFONTEXW.
        let item = unsafe { &*ptr.cast::<ENUMLOGFONTEXW>() };
        let (out, detail) = unsafe { &mut *(data as *mut (&mut Names, bool)) };
        let ps = if *detail {
            postscript_name(&item.elfLogFont).unwrap_or_default()
        } else {
            String::new()
        };
        add(
            out,
            &text(&item.elfLogFont.lfFaceName),
            &text(&item.elfFullName),
            &ps,
            &text(&item.elfStyle),
            item.elfLogFont.lfWeight,
        );
        i32::from(out.len() < 20000)
    }
    pub(super) fn enumerate(out: &mut Names) -> Result<()> {
        let mut filter = LOGFONTW {
            lfCharSet: DEFAULT_CHARSET,
            ..Default::default()
        };
        // An empty face name returns families. Repeat with each family to get its styles.
        unsafe {
            let dc = GetDC(std::ptr::null_mut());
            anyhow::ensure!(!dc.is_null(), "display unavailable");
            let mut families = Names::new();
            EnumFontFamiliesExW(
                dc,
                &filter,
                Some(collect),
                std::ptr::from_mut(&mut (&mut families, false)) as isize,
                0,
            );
            families.sort_unstable();
            families.dedup_by(|a, b| a.0 == b.0);
            for (family, ..) in families {
                filter.lfFaceName.fill(0);
                for (dest, src) in filter.lfFaceName.iter_mut().zip(family.encode_utf16()) {
                    *dest = src;
                }
                EnumFontFamiliesExW(
                    dc,
                    &filter,
                    Some(collect),
                    std::ptr::from_mut(&mut (&mut *out, true)) as isize,
                    0,
                );
                if out.len() >= 20000 {
                    break;
                }
            }
            ReleaseDC(std::ptr::null_mut(), dc);
        }
        Ok(())
    }
}

#[cfg(any(target_os = "linux", test))]
fn bounded_output(
    command: &mut std::process::Command,
    limit: u64,
    timeout: std::time::Duration,
) -> Result<Vec<u8>> {
    use std::{
        io::Read,
        process::Stdio,
        time::{Duration, Instant},
    };
    let mut child = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let result = (|| -> Result<Vec<u8>> {
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing stdout"))?;
        let reader = std::thread::Builder::new().spawn(move || {
            let mut bytes = Vec::new();
            stdout.take(limit + 1).read_to_end(&mut bytes)?;
            Ok::<_, std::io::Error>(bytes)
        })?;
        let start = Instant::now();
        loop {
            if reader.is_finished()
                && let Some(status) = child.try_wait()?
            {
                anyhow::ensure!(status.success(), "fontconfig unavailable");
                let bytes = reader
                    .join()
                    .map_err(|_| anyhow::anyhow!("font list read failed"))??;
                anyhow::ensure!(bytes.len() as u64 <= limit, "font list too large");
                return Ok(bytes);
            }
            anyhow::ensure!(start.elapsed() < timeout, "fontconfig timeout");
            std::thread::sleep(Duration::from_millis(20));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    pub(super) fn enumerate(out: &mut Names) -> Result<()> {
        // Fontconfig's format string deliberately has no file field.
        let run = |bin: &str| {
            bounded_output(
            std::process::Command::new(bin).args([
                "--format",
                "%{family[0]}\t%{fullname[0]}\t%{postscriptname[0]}\t%{style[0]}\t%{weight[0]}\n",
            ]),
            8 * 1024 * 1024,
            std::time::Duration::from_secs(5),
        )
        };
        let bytes = match run("fc-list") {
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() == std::io::ErrorKind::NotFound) =>
            {
                run("/usr/bin/fc-list")?
            }
            result => result?,
        };
        parse_fontconfig(out, &bytes);
        Ok(())
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_fontconfig(out: &mut Names, bytes: &[u8]) {
    for row in String::from_utf8_lossy(bytes).lines().take(20000) {
        if let [family, full, ps, style, weight] = row.split('\t').collect::<Vec<_>>().as_slice() {
            let css = match weight.parse::<i32>() {
                Ok(..=10) => 100,
                Ok(..=40) => 200,
                Ok(..=55) => 300,
                Ok(..=90) => 400,
                Ok(..=120) => 500,
                Ok(..=190) => 600,
                Ok(..=202) => 700,
                Ok(..=207) => 800,
                Ok(_) => 900,
                Err(_) => 0,
            };
            add(out, family, full, ps, style, css);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    type Obj = *const std::ffi::c_void;
    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailablePostScriptNames() -> Obj;
        fn CTFontCreateWithName(name: Obj, size: f64, matrix: Obj) -> Obj;
        fn CTFontCopyFamilyName(font: Obj) -> Obj;
        fn CTFontCopyFullName(font: Obj) -> Obj;
        static kCTFontStyleNameKey: Obj;
        fn CTFontCopyName(font: Obj, key: Obj) -> Obj;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: Obj) -> isize;
        fn CFArrayGetValueAtIndex(array: Obj, index: isize) -> Obj;
        fn CFStringGetCString(s: Obj, buf: *mut i8, size: isize, encoding: u32) -> u8;
        fn CFRelease(o: Obj);
    }
    unsafe fn text(s: Obj) -> String {
        let mut buf = [0i8; 385];
        if !s.is_null() && unsafe { CFStringGetCString(s, buf.as_mut_ptr(), 385, 0x08000100) } != 0
        {
            return unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }
                .to_string_lossy()
                .into_owned();
        }
        String::new()
    }
    pub(super) fn enumerate(out: &mut Names) -> Result<()> {
        // Array entries are borrowed. Only release Copy/Create results.
        unsafe {
            let names = CTFontManagerCopyAvailablePostScriptNames();
            anyhow::ensure!(!names.is_null(), "CoreText unavailable");
            for i in 0..CFArrayGetCount(names).min(20000) {
                let ps = CFArrayGetValueAtIndex(names, i);
                let font = CTFontCreateWithName(ps, 0.0, std::ptr::null());
                if font.is_null() {
                    continue;
                }
                let family = CTFontCopyFamilyName(font);
                let full = CTFontCopyFullName(font);
                let style = CTFontCopyName(font, kCTFontStyleNameKey);
                add(out, &text(family), &text(full), &text(ps), &text(style), 0);
                for obj in [family, full, style, font] {
                    if !obj.is_null() {
                        CFRelease(obj);
                    }
                }
            }
            CFRelease(names);
        }
        Ok(())
    }
}

fn language_rank(lang_id: u16) -> u8 {
    match lang_id {
        0x0804 => 0,                   // zh-CN
        0x1004 => 1,                   // zh-SG
        0x0404 | 0x0C04 | 0x1404 => 2, // zh-TW / zh-HK / zh-MO
        0x0409 => 3,                   // en-US
        l if (l & 0x00FF) == 0x09 => 4,
        _ => 5,
    }
}

pub(crate) fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2A6DF
        )
    })
}

fn strip_version_tail(s: &str) -> &str {
    let trimmed = s.trim();
    if let Some(pos) = trimmed.rfind([' ', '-', '_']) {
        let tail = &trimmed[pos + 1..];
        let tail_lower = tail.to_ascii_lowercase();
        if let Some(rest) = tail_lower.strip_prefix('v')
            && !rest.is_empty()
            && rest.chars().all(|c| c.is_ascii_digit() || c == '.')
        {
            return trimmed[..pos].trim();
        }
    }
    trimmed
}

fn parse_trailing_variant(raw: &str) -> (String, Option<(String, String, u16)>) {
    let mut base = strip_version_tail(raw).to_owned();
    let mut variant: Option<(String, String, u16)> = None;

    // Strip common GB encoding tags at the very end without consuming regional family names (SC/TC/CN).
    for tag in ["GB18030", "GB2312", "GBK", "GB"] {
        let upper = base.to_ascii_uppercase();
        for sep in ['-', '_', ' '] {
            let pat = format!("{sep}{tag}");
            if upper.ends_with(&pat) && base.len() > pat.len() + 2 {
                base.truncate(base.len() - pat.len());
                base = base.trim_end_matches([' ', '-', '_']).to_owned();
            }
        }
    }

    // Match trailing W01..W09 / W1..W9 weight codes (e.g. "苍耳今楷01-W04", "冬青黑体 W3").
    if let Some(pos) = base.rfind([' ', '-', '_']) {
        let tail = base[pos + 1..].trim();
        let upper = tail.to_ascii_uppercase();
        if let Some(num_str) = upper.strip_prefix('W')
            && let Ok(n) = num_str.parse::<u16>()
            && (1..=9).contains(&n)
            && pos >= 2
        {
            let w = (n * 100).clamp(100, 900);
            let zh = weight_zh_label(w);
            variant = Some((upper.clone(), format!("{upper} · {zh}"), w));
            base.truncate(pos);
            base = base.trim_end_matches([' ', '-', '_']).to_owned();
        }
    }

    if variant.is_none()
        && let Some(pos) = base.rfind([' ', '-', '_'])
    {
        let tail = base[pos + 1..].trim();
        let lower = tail.to_ascii_lowercase();
        let short: Option<(&str, &str, u16)> = match lower.as_str() {
            "t" | "thin" | "ultralight" => Some(("T", "T · 极细", 100)),
            "el" | "ul" | "extralight" => Some(("EL", "EL · 特细", 200)),
            "l" | "light" => Some(("L", "L · 细体", 300)),
            "r" | "regular" | "normal" | "roman" | "book" => Some(("R", "R · 常规", 400)),
            "m" | "medium" => Some(("M", "M · 中等", 500)),
            "sb" | "db" | "semibold" | "demibold" | "demi" => Some(("SB", "SB · 半粗", 600)),
            "b" | "bold" => Some(("B", "B · 粗体", 700)),
            "eb" | "ub" | "extrabold" | "ultrabold" => Some(("EB", "EB · 特粗", 800)),
            "h" | "heavy" | "black" => Some(("H", "H · 极粗", 900)),
            _ => None,
        };
        if let Some((code, label, w)) = short
            && pos >= 2
        {
            variant = Some((code.into(), label.into(), w));
            base.truncate(pos);
            base = base.trim_end_matches([' ', '-', '_']).to_owned();
        }
    }

    // Match Chinese weight suffixes when at least 2 characters remain as family name.
    if variant.is_none() {
        const ZH_SUFFIXES: &[(&str, &str, &str, u16)] = &[
            ("极细体", "T", "T · 极细", 100),
            ("极细", "T", "T · 极细", 100),
            ("特细体", "EL", "EL · 特细", 200),
            ("特细", "EL", "EL · 特细", 200),
            ("纤细体", "EL", "EL · 特细", 200),
            ("纤细", "EL", "EL · 特细", 200),
            ("细体", "L", "L · 细体", 300),
            ("常规体", "R", "R · 常规", 400),
            ("常规", "R", "R · 常规", 400),
            ("标准体", "R", "R · 常规", 400),
            ("标准", "R", "R · 常规", 400),
            ("准圆", "R", "R · 常规", 400),
            ("正体", "R", "R · 常规", 400),
            ("书体", "R", "R · 常规", 400),
            ("中等体", "M", "M · 中等", 500),
            ("中等", "M", "M · 中等", 500),
            ("中黑", "M", "M · 中等", 500),
            ("中粗", "SB", "SB · 半粗", 600),
            ("半粗体", "SB", "SB · 半粗", 600),
            ("半粗", "SB", "SB · 半粗", 600),
            ("粗体", "B", "B · 粗体", 700),
            ("特粗体", "EB", "EB · 特粗", 800),
            ("特粗", "EB", "EB · 特粗", 800),
            ("极粗体", "H", "H · 极粗", 900),
            ("极粗", "H", "H · 极粗", 900),
            ("浓黑", "H", "H · 极粗", 900),
            ("重黑", "H", "H · 极粗", 900),
        ];
        for &(suffix, code, label, w) in ZH_SUFFIXES {
            if let Some(prefix) = base.strip_suffix(suffix) {
                let cleaned = prefix.trim_end_matches([' ', '-', '_']);
                if cleaned.chars().count() >= 2 {
                    variant = Some((code.into(), label.into(), w));
                    base = cleaned.to_owned();
                    break;
                }
            }
        }
    }

    (
        if base.is_empty() {
            raw.trim().to_owned()
        } else {
            base
        },
        variant,
    )
}

fn weight_zh_label(weight: u16) -> &'static str {
    match weight {
        0..=149 => "极细",
        150..=249 => "特细",
        250..=349 => "细体",
        350..=449 => "常规",
        450..=549 => "中等",
        550..=649 => "半粗",
        650..=749 => "粗体",
        750..=849 => "特粗",
        _ => "极粗",
    }
}

fn weight_code(weight: u16) -> &'static str {
    match weight {
        0..=149 => "T",
        150..=249 => "EL",
        250..=349 => "L",
        350..=449 => "R",
        450..=549 => "M",
        550..=649 => "SB",
        650..=749 => "B",
        750..=849 => "EB",
        _ => "H",
    }
}

pub(crate) struct NormalizedFontIdentity {
    pub family_group: String,
    pub original_family: Option<String>,
    pub variant_code: String,
    pub variant_label: String,
    pub weight: u16,
    pub italic: bool,
}

pub(crate) fn normalize_font_identity(
    ot_family: &str,
    filename_stem: Option<&str>,
    style: &str,
    os2_weight: u16,
    italic: bool,
) -> NormalizedFontIdentity {
    let (ot_base, ot_var) = parse_trailing_variant(ot_family);
    let file_parsed = filename_stem.map(parse_trailing_variant);
    let (_, style_var) = parse_trailing_variant(&format!("F {style}"));

    let (family_group, original_family) = if has_cjk(&ot_base) {
        (ot_base.clone(), None)
    } else if let Some((ref f_base, _)) = file_parsed
        && has_cjk(f_base)
    {
        let orig = (!ot_base.is_empty() && ot_base != *f_base).then_some(ot_base.clone());
        (f_base.clone(), orig)
    } else if !ot_base.is_empty() {
        (ot_base.clone(), None)
    } else if let Some((ref f_base, _)) = file_parsed
        && !f_base.is_empty()
    {
        (f_base.clone(), None)
    } else {
        (ot_family.trim().to_owned(), None)
    };

    let explicit_var = file_parsed.and_then(|(_, v)| v).or(ot_var).or(style_var);

    // Many CJK font releases leave OS/2 usWeightClass at 400 across R/M/B files.
    // Honor an explicit variant suffix when OS/2 weight is missing or defaulted to 400.
    let weight = if let Some((_, _, v_w)) = explicit_var {
        if os2_weight == 0 || (os2_weight == 400 && v_w != 400) {
            v_w
        } else {
            os2_weight.clamp(100, 900)
        }
    } else if os2_weight > 0 {
        os2_weight.clamp(100, 900)
    } else {
        style_weight(style)
    };

    let (variant_code, mut variant_label) = match explicit_var {
        Some((code, label, _)) => (code, label),
        None => {
            let code = weight_code(weight);
            let zh = weight_zh_label(weight);
            (code.to_owned(), format!("{code} · {zh}"))
        }
    };
    if italic && !variant_label.contains("斜体") {
        variant_label.push_str(" · 斜体");
    }

    NormalizedFontIdentity {
        family_group,
        original_family,
        variant_code,
        variant_label,
        weight,
        italic,
    }
}

fn face_info(face: &ttf_parser::Face<'_>) -> Option<Value> {
    let pick_name = |id: u16, english_only: bool| {
        face.names()
            .into_iter()
            .filter(|n| n.name_id == id)
            .filter(|n| !english_only || (n.language_id & 0x00FF) == 0x09)
            .filter_map(|n| Some((language_rank(n.language_id), n.to_string()?)))
            .filter(|(_, n)| {
                !n.trim().is_empty()
                    && n.len() <= 512
                    && !n
                        .chars()
                        .any(|c| c.is_control() || "/\\:;{}<>\"".contains(c))
            })
            .min_by_key(|(rank, _)| *rank)
            .map(|(_, n)| n)
    };
    let name = |id| pick_name(id, false);
    let family = name(16).or_else(|| name(1))?;
    let family_en = pick_name(16, true).or_else(|| pick_name(1, true));
    let style = name(17)
        .or_else(|| name(2))
        .unwrap_or_else(|| "Regular".into());
    let full = name(4).unwrap_or_else(|| format!("{family} {style}"));
    let ps = name(6).unwrap_or_else(|| full.clone());
    let weight = face.weight().to_number().clamp(1, 1000);
    let width = face.width().to_number();
    let stretch = [50.0, 62.5, 75.0, 87.5, 100.0, 112.5, 125.0, 150.0, 200.0]
        [usize::from(width.clamp(1, 9) - 1)];
    let italic = face.is_italic() || face.is_oblique();
    let axis = face
        .variation_axes()
        .into_iter()
        .find(|a| a.tag == ttf_parser::Tag::from_bytes(b"wght"));
    let (min, max) = axis
        .map(|a| {
            (
                (a.min_value as u16).clamp(1, 1000),
                (a.max_value as u16).clamp(1, 1000),
            )
        })
        .unwrap_or((weight, weight));
    let norm = normalize_font_identity(&family, None, &style, weight, italic);
    let mut obj = json!({
        "family": family,
        "familyGroup": norm.family_group,
        "variantCode": norm.variant_code,
        "variantLabel": norm.variant_label,
        "fullName": full,
        "postscriptName": ps,
        "style": if italic { "italic" } else { "normal" },
        "subfamily": style,
        "weight": norm.weight,
        "width": width,
        "stretch": stretch,
        "italic": italic,
        "isVariable": face.is_variable(),
        "weightMin": min,
        "weightMax": max
    });
    if let Some(en) = family_en
        && en != family
    {
        obj["familyEn"] = json!(en);
    }
    Some(obj)
}

pub(crate) fn faces(bytes: &[u8]) -> Vec<Value> {
    if bytes.starts_with(b"wOFF") || bytes.starts_with(b"wOF2") {
        return webfont(bytes).into_iter().collect();
    }
    (0..ttf_parser::fonts_in_collection(bytes).unwrap_or(1).min(512))
        .filter_map(|i| {
            let mut info = face_info(&ttf_parser::Face::parse(bytes, i).ok()?)?;
            info["faceIndex"] = json!(i);
            Some(info)
        })
        .collect()
}

// Only name, metrics and axes are needed. Skip transformed glyph tables.
fn webfont(data: &[u8]) -> Option<Value> {
    use std::io::Read;
    let word = |i| Some(u32::from_be_bytes(data.get(i..i + 4)?.try_into().ok()?) as usize);
    let count = u16::from_be_bytes(data.get(12..14)?.try_into().ok()?) as usize;
    if count > 128 || word(16)? > 64 << 20 {
        return None;
    }
    let mut tables = std::collections::HashMap::<[u8; 4], Vec<u8>>::new();
    let wanted = |tag: &[u8; 4]| {
        matches!(
            tag,
            b"head" | b"hhea" | b"maxp" | b"name" | b"OS/2" | b"fvar" | b"post"
        )
    };
    if data.starts_with(b"wOFF") {
        for i in (44..).step_by(20).take(count) {
            let tag = data.get(i..i + 4)?.try_into().ok()?;
            if !wanted(&tag) {
                continue;
            }
            let (start, len, size) = (word(i + 4)?, word(i + 8)?, word(i + 12)?);
            if size > 4 << 20 || len > size || tables.contains_key(&tag) {
                return None;
            }
            let raw = data.get(start..start.checked_add(len)?)?;
            let mut bytes = Vec::new();
            if len == size {
                bytes.extend_from_slice(raw)
            } else {
                flate2::read::ZlibDecoder::new(raw)
                    .take(size as u64 + 1)
                    .read_to_end(&mut bytes)
                    .ok()?;
            }
            if bytes.len() != size {
                return None;
            }
            tables.insert(tag, bytes);
        }
    } else {
        fn length(input: &mut &[u8]) -> Option<usize> {
            let mut value = 0usize;
            for _ in 0..5 {
                let (&b, rest) = input.split_first()?;
                *input = rest;
                value = value.checked_mul(128)?.checked_add(usize::from(b & 127))?;
                if b < 128 {
                    return Some(value);
                }
            }
            None
        }
        let mut input = data.get(48..)?;
        let mut offsets = Vec::new();
        let mut total = 0usize;
        for _ in 0..count {
            let (&flags, rest) = input.split_first()?;
            input = rest;
            let tag = match flags & 63 {
                1 => *b"head",
                2 => *b"hhea",
                3 => *b"hmtx",
                4 => *b"maxp",
                5 => *b"name",
                6 => *b"OS/2",
                7 => *b"post",
                10 => *b"glyf",
                11 => *b"loca",
                47 => *b"fvar",
                63 => {
                    let t = input.get(..4)?.try_into().ok()?;
                    input = &input[4..];
                    t
                }
                _ => *b"----",
            };
            let mut len = length(&mut input)?;
            if matches!(&tag, b"glyf" | b"loca") == (flags >> 6 == 0) {
                len = length(&mut input)?;
            }
            let end = total.checked_add(len)?;
            if end > 64 << 20 {
                return None;
            }
            if wanted(&tag) {
                offsets.push((tag, total..end));
            }
            total = end;
        }
        let mut decoded = Vec::new();
        brotli::Decompressor::new(input.get(..word(20)?)?, 4096)
            .take(total as u64 + 1)
            .read_to_end(&mut decoded)
            .ok()?;
        if decoded.len() != total {
            return None;
        }
        for (tag, range) in offsets {
            tables.insert(tag, decoded[range].to_vec());
        }
    }
    let get = |tag: &[u8; 4]| tables.get(tag).map(Vec::as_slice);
    face_info(
        &ttf_parser::Face::from_raw_tables(ttf_parser::RawFaceTables {
            head: get(b"head")?,
            hhea: get(b"hhea")?,
            maxp: get(b"maxp")?,
            name: get(b"name"),
            os2: get(b"OS/2"),
            fvar: get(b"fvar"),
            post: get(b"post"),
            ..Default::default()
        })
        .ok()?,
    )
}
#[cfg(windows)]
fn windows_faces() -> Vec<Value> {
    use std::{env, fs, path::PathBuf};
    let mut faces_by_name = std::collections::BTreeMap::new();
    for (base, folder) in [
        ("WINDIR", "Fonts"),
        ("LOCALAPPDATA", "Microsoft/Windows/Fonts"),
    ] {
        let Some(root) = env::var_os(base) else {
            continue;
        };
        let Ok(entries) = fs::read_dir(PathBuf::from(root).join(folder)) else {
            continue;
        };
        for entry in entries.flatten() {
            if faces_by_name.len() >= 20000 {
                break;
            }
            let path = entry.path();
            if !path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
                matches!(
                    s.to_ascii_lowercase().as_str(),
                    "otf" | "ttf" | "ttc" | "otc"
                )
            }) || !path
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() <= 128 << 20)
            {
                continue;
            }
            if let Ok(bytes) = fs::read(path) {
                for face in faces(&bytes) {
                    faces_by_name.insert(
                        (
                            face["family"].to_string(),
                            face["postscriptName"].to_string(),
                        ),
                        face,
                    );
                }
            }
        }
    }
    faces_by_name.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_font_process_output() -> Result<()> {
        use std::{process::Command, time::Duration};
        let mut command = Command::new(std::env::current_exe()?);
        command.arg("--list");
        assert!(bounded_output(&mut command, 8, Duration::from_secs(5)).is_err());
        assert!(!bounded_output(&mut command, 1024 * 1024, Duration::from_secs(5))?.is_empty());
        Ok(())
    }
    #[test]
    fn metadata_excludes_paths_and_controls() {
        let mut names = Names::new();
        for s in [
            "C:\\Fonts\\secret.ttf",
            "/tmp/test",
            "bad\nname",
            "@SimSun",
            "",
            "a\";",
        ] {
            add(&mut names, s, s, "", "Regular", 400);
        }
        add(&mut names, "宋体", "SimSun", "", "Regular", 400);
        assert_eq!(names.len(), 1);
        assert_eq!(names[0].2, "SimSun");
    }
    #[test]
    fn fontconfig_names_are_separate_from_style() {
        let mut names = Names::new();
        parse_fontconfig(&mut names,b"Family\tFamily Bold\tFamily-Bold\tBold\t200\nFoo\tFoo SemiBold\t\tSemiBold\t\nFoo\tFoo\t/tmp/path\tRegular\t80");
        assert_eq!(names.len(), 2);
        assert_eq!(
            names[0],
            (
                "Family".into(),
                "Family Bold".into(),
                "Family-Bold".into(),
                "Bold".into(),
                700
            )
        );
        assert_eq!(names[1].2, "Foo SemiBold");
        assert_eq!(names[1].4, 600);
    }
    #[test]
    fn language_ranking_prefers_chinese_over_english() {
        assert!(language_rank(0x0804) < language_rank(0x1004));
        assert!(language_rank(0x1004) < language_rank(0x0404));
        assert!(language_rank(0x0404) == language_rank(0x0C04));
        assert!(language_rank(0x0404) < language_rank(0x0409));
        assert!(language_rank(0x0409) < language_rank(0x0411));
    }
    #[test]
    fn normalizes_rmb_and_chinese_filename_variants() {
        let r = normalize_font_identity(
            "FZPingXianYaSongS-R-GB",
            Some("方正屏显雅宋-R"),
            "Regular",
            400,
            false,
        );
        let m = normalize_font_identity(
            "FZPingXianYaSongS-M-GB",
            Some("方正屏显雅宋-M"),
            "Regular",
            400,
            false,
        );
        let b = normalize_font_identity(
            "FZPingXianYaSongS-B-GB",
            Some("方正屏显雅宋-B"),
            "Bold",
            700,
            false,
        );
        assert_eq!(r.family_group, "方正屏显雅宋");
        assert_eq!(m.family_group, "方正屏显雅宋");
        assert_eq!(b.family_group, "方正屏显雅宋");
        assert_eq!(r.original_family.as_deref(), Some("FZPingXianYaSongS"));
        assert_eq!((r.variant_code.as_str(), r.weight), ("R", 400));
        assert_eq!((m.variant_code.as_str(), m.weight), ("M", 500));
        assert_eq!((b.variant_code.as_str(), b.weight), ("B", 700));

        let w4 = normalize_font_identity(
            "TsangerJinKai01-W04",
            Some("苍耳今楷01-W04"),
            "Regular",
            400,
            false,
        );
        assert_eq!(w4.family_group, "苍耳今楷01");
        assert_eq!(w4.variant_code, "W04");
        assert_eq!(w4.weight, 400);
    }
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_returns_only_metadata() -> Result<()> {
        let result = list()?;
        let faces = result.as_array().unwrap();
        assert!(!faces.is_empty());
        assert!(faces.iter().all(|f| f.get("path").is_none()
            && f["weight"].is_number()
            && f["family"].is_string()
            && f["postscriptName"].as_str().is_some_and(|s| !s.is_empty())));
        Ok(())
    }
}
