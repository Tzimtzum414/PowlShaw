//! Resolve per-face font metadata while preserving exact names for CSS local().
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

#[cfg(any(desktop, test))]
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

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF |
        0xF900..=0xFAFF | 0x20000..=0x2A6DF)
}

pub(crate) fn has_cjk(s: &str) -> bool {
    s.chars().any(is_cjk)
}

const SEP: [char; 3] = [' ', '_', '-'];
const REGIONS: [&str; 10] = ["简繁", "简", "繁", "SC", "TC", "HK", "JP", "CN", "TW", "KR"];

fn valid_name(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 512
        && !s
            .chars()
            .any(|c| c.is_control() || "/\\:;{}<>\"".contains(c))
        && !s.trim_start().starts_with("PowlShawCustom_")
        && !s.trim_start().starts_with("PowlShawGroup_")
}

// One scalar in, one out. Only the matching view changes, never the family or CSS lookup.
fn fold_token(c: char) -> char {
    match c {
        '！'..='～' => char::from((c as u32 - 0xfee0) as u8),
        '極' => '极',
        '細' => '细',
        '體' => '体',
        '纖' => '纤',
        '規' => '规',
        '標' => '标',
        '準' => '准',
        '圓' => '圆',
        '書' => '书',
        '濃' => '浓',
        '簡' => '简',
        _ => c,
    }
}

#[derive(Clone, Copy, Default)]
struct Context {
    east: bool,
    dyna: bool,
    founder: bool,
    hy: bool,
}

fn source_han_or_noto(s: &str) -> bool {
    s.starts_with("Noto")
        || s.strip_prefix("Source")
            .is_some_and(|rest| rest.trim_start_matches(SEP).starts_with("Han"))
}

impl Context {
    fn include(&mut self, s: &str) {
        self.dyna |= ["华康", "華康", "DynaFont", "DFSong", "DFPSong"]
            .iter()
            .any(|p| s.starts_with(p));
        self.founder |= s.starts_with("方正FW") || s.starts_with("FZFW");
        self.hy |= ["HY", "汉仪", "漢儀"].iter().any(|p| s.starts_with(p));
        self.east |= has_cjk(s)
            || self.dyna
            || self.founder
            || self.hy
            || source_han_or_noto(s)
            || ["DF", "FZ", "FW", "Hira"].iter().any(|p| s.starts_with(p));
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Weight {
    code: &'static str,
    nominal: u16,
    weak: bool,
}

#[derive(Default)]
struct ParsedName {
    base: String,
    region: Option<&'static str>,
    weight: Option<Weight>,
    proportional: bool,
    edition: Option<&'static str>,
    set: Option<&'static str>,
    encoding: Option<&'static str>,
    hy_w: bool,
    italic: bool,
    width: Option<&'static str>,
}

enum Token {
    Weight(Weight),
    DynaProportional(Weight),
    Proportional,
    Edition(&'static str),
    Set(&'static str),
    Encoding(&'static str),
    HyW,
    Region(&'static str),
    Italic,
    Width(&'static str),
}

impl ParsedName {
    fn accept(&mut self, token: Token) -> bool {
        fn assign(field: &mut Option<&'static str>, value: &'static str) -> bool {
            *field.get_or_insert(value) == value
        }
        match token {
            Token::Weight(w) | Token::DynaProportional(w) => {
                if self
                    .weight
                    .is_some_and(|prev| !prev.weak && prev.code != w.code)
                {
                    return false;
                }
                self.weight = Some(w);
                self.proportional |= matches!(token, Token::DynaProportional(_));
            }
            Token::Proportional => self.proportional = true,
            Token::Edition(v) => return assign(&mut self.edition, v),
            Token::Set(v) => return assign(&mut self.set, v),
            Token::Encoding(v) => return assign(&mut self.encoding, v),
            Token::HyW => self.hy_w = true,
            Token::Region(v) => return assign(&mut self.region, v),
            Token::Italic => self.italic = true,
            Token::Width(v) => return assign(&mut self.width, v),
        }
        true
    }

    fn family(&self, region: Option<&str>) -> String {
        match region {
            Some(r) => format!("{} {r}", self.base),
            None => self.base.clone(),
        }
    }
}

fn strip_alias<'a>(s: &'a str, token: &str) -> Option<&'a str> {
    let (base, suffix) = s.split_at_checked(s.len().checked_sub(token.len())?)?;
    suffix.eq_ignore_ascii_case(token).then_some(base)
}

fn proportional_base(s: &str) -> Option<&str> {
    let end = s.strip_suffix(')')?.trim_end_matches(' ');
    strip_alias(end, "P")?
        .trim_end_matches(' ')
        .strip_suffix('(')
}

fn w_suffix(s: &str, context: Context, style: bool) -> Option<(&str, Weight)> {
    const SHORT: [&str; 9] = ["W1", "W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9"];
    const PADDED: [&str; 9] = [
        "W01", "W02", "W03", "W04", "W05", "W06", "W07", "W08", "W09",
    ];
    let (base, token) = s.split_at(s.rfind(['W', 'w'])?);
    if !token.starts_with('W')
        && !(context.east || base.ends_with(SEP) || (style && base.is_empty()))
    {
        return None;
    }
    let (code, nominal) = match &token.as_bytes()[1..] {
        [d @ b'1'..=b'9'] | [b'0', d @ b'1'..=b'9'] => {
            let codes = if token.len() == 2 { &SHORT } else { &PADDED };
            (codes[usize::from(d - b'1')], 100 * u16::from(d - b'0'))
        }
        [b'1', d @ b'0'..=b'2'] if context.east => {
            (["W10", "W11", "W12"][usize::from(d - b'0')], 900)
        }
        _ => return None,
    };
    Some((
        base,
        Weight {
            code,
            nominal,
            weak: false,
        },
    ))
}

fn joined_short(base: &str, context: Context) -> bool {
    let lower_or_digit = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    base.ends_with(is_cjk)
        || (context.east && base.ends_with(lower_or_digit))
        || (base.starts_with("FZ")
            && base
                .strip_suffix('K')
                .is_some_and(|b| b.ends_with(lower_or_digit)))
        || (source_han_or_noto(base) && REGIONS.iter().any(|r| strip_alias(base, r).is_some()))
}

// Multiword aliases are checked before their last word, and short codes last.
fn weight_suffix(s: &str, context: Context, style: bool) -> Option<(&str, Token)> {
    const ALIASES: &[(&str, u16)] = &[
        ("Extra Light", 200),
        ("Ultra Light", 200),
        ("Semi Bold", 600),
        ("Demi Bold", 600),
        ("Extra Bold", 800),
        ("Ultra Bold", 800),
        ("Thin", 100),
        ("Light", 300),
        ("Regular", 400),
        ("Normal", 400),
        ("Roman", 400),
        ("Book", 400),
        ("Medium", 500),
        ("Demi", 600),
        ("Bold", 700),
        ("Black", 900),
        ("Heavy", 900),
        ("极细体", 100),
        ("特细体", 200),
        ("纤细体", 200),
        ("常规体", 400),
        ("标准体", 400),
        ("中等体", 500),
        ("半粗体", 600),
        ("特粗体", 800),
        ("极粗体", 900),
        ("极细", 100),
        ("特细", 200),
        ("纤细", 200),
        ("细体", 300),
        ("常规", 400),
        ("标准", 400),
        ("准圆", 400),
        ("正体", 400),
        ("书体", 400),
        ("中等", 500),
        ("中黑", 500),
        ("中粗", 600),
        ("半粗", 600),
        ("粗体", 700),
        ("特粗", 800),
        ("极粗", 900),
        ("浓黑", 900),
        ("重黑", 900),
        ("EL", 200),
        ("UL", 200),
        ("SB", 600),
        ("DB", 600),
        ("EB", 800),
        ("UB", 800),
        ("T", 100),
        ("L", 300),
        ("R", 400),
        ("M", 500),
        ("B", 700),
        ("H", 900),
    ];
    for &(alias, nominal) in ALIASES {
        let prefix = match alias.split_once(' ') {
            Some((first, last)) => {
                strip_alias(s, last).and_then(|b| strip_alias(b.trim_end_matches(SEP), first))
            }
            None => strip_alias(s, alias),
        };
        let Some(base) = prefix else { continue };
        let separated = base.ends_with(SEP) || (style && base.is_empty());
        let joined = if !alias.is_ascii() {
            !matches!(
                alias,
                "准圆" | "正体" | "书体" | "中黑" | "中粗" | "浓黑" | "重黑"
            )
        } else if alias.len() <= 2 {
            s.ends_with(alias) && joined_short(base, context)
        } else {
            context.east && s.as_bytes()[base.len()].is_ascii_uppercase()
        };
        if separated || joined {
            let weak = matches!(alias, "Regular" | "Normal" | "常规" | "常规体");
            return Some((
                base,
                Token::Weight(Weight {
                    code: weight_code(nominal),
                    nominal,
                    weak,
                }),
            ));
        }
    }
    None
}

fn next_suffix(s: &str, context: Context, style: bool) -> Option<(&str, Token)> {
    let boundary = |b: &str| b.ends_with(SEP) || (style && b.is_empty());
    let has_w = |b: &str| w_suffix(b.trim_end_matches(SEP), context, style).is_some();
    // Reserve the entire tail even if the vendor guard fails. In particular GB5 is never B5.
    if s.ends_with("GB5") || strip_alias(s, "-GB5").is_some() {
        return s
            .strip_suffix("-GB5")
            .filter(|_| context.dyna)
            .map(|b| (b, Token::Encoding("GB5")));
    }
    if let Some(b) = s.strip_suffix("LB") {
        return (context.founder && boundary(b)).then_some((
            b,
            Token::Weight(Weight {
                code: "LB",
                nominal: 450,
                weak: false,
            }),
        ));
    }
    if context.dyna
        && let Some(w) = s.strip_suffix('P')
        && let Some((b, weight)) = w_suffix(w, context, style)
        && w[b.len()..].starts_with('W')
    {
        return Some((b, Token::DynaProportional(weight)));
    }
    if let Some(b) = proportional_base(s)
        && (context.east
            || has_w(b)
            || ["-A", "-B"]
                .iter()
                .any(|t| strip_alias(b, t).is_some_and(has_w)))
    {
        return Some((b, Token::Proportional));
    }
    for (suffix, tag) in [("-A", "A"), ("-B", "B")] {
        if let Some(b) = strip_alias(s, suffix)
            && (has_w(b) || proportional_base(b).is_some_and(has_w))
        {
            return Some((b, Token::Edition(tag)));
        }
    }
    for tag in ["Pr6N", "ProN", "StdN", "Pro", "Std"] {
        if let Some(b) = strip_alias(s, tag)
            && context.east
            && (boundary(b) || b.ends_with(is_cjk) || s.as_bytes()[b.len()].is_ascii_uppercase())
        {
            return Some((b, Token::Set(tag)));
        }
    }
    for tag in ["GB18030", "GB2312", "GBK", "GB", "B5"] {
        if let Some(b) = strip_alias(s, tag)
            && ((boundary(b) && tag != "B5") || (context.east && (boundary(b) || s.ends_with(tag))))
        {
            return Some((b, Token::Encoding(tag)));
        }
    }
    if context.hy {
        if let Some(b) = s.strip_suffix('W') {
            return Some((b, Token::HyW));
        }
        for code in ["55J", "55S", "65J", "65S"] {
            if let Some(b) = strip_alias(s, code) {
                let nominal = if code.starts_with('5') { 400 } else { 500 };
                return Some((
                    b,
                    Token::Weight(Weight {
                        code,
                        nominal,
                        weak: false,
                    }),
                ));
            }
        }
    }
    for region in REGIONS {
        if let Some(b) = strip_alias(s, region) {
            let eligible = if region.is_ascii() {
                boundary(b) || b.ends_with(is_cjk) || source_han_or_noto(b)
            } else {
                let mut prefix = Context::default();
                prefix.include(b);
                prefix.east || (style && context.east)
            };
            if eligible {
                return Some((b, Token::Region(region)));
            }
        }
    }
    for (alias, token) in [
        ("Italic", Token::Italic),
        ("Oblique", Token::Italic),
        ("斜体", Token::Italic),
        ("Condensed", Token::Width("窄体")),
        ("Narrow", Token::Width("窄体")),
        ("窄", Token::Width("窄体")),
        ("Expanded", Token::Width("宽体")),
        ("Extended", Token::Width("宽体")),
        ("Wide", Token::Width("宽体")),
        ("宽", Token::Width("宽体")),
    ] {
        if let Some(b) = strip_alias(s, alias)
            && (boundary(b)
                || (!alias.is_ascii() && b.ends_with(is_cjk))
                || (context.east && s.as_bytes()[b.len()].is_ascii_uppercase()))
        {
            return Some((b, token));
        }
    }
    if let Some((b, w)) = w_suffix(s, context, style) {
        return Some((b, Token::Weight(w)));
    }
    weight_suffix(s, context, style)
}

fn canonical_base(s: &str) -> &str {
    for family in [
        "Source Han Sans",
        "Source Han Serif",
        "Source Han Mono",
        "Noto Sans",
        "Noto Serif",
        "Noto Sans CJK",
        "Noto Serif CJK",
    ] {
        let mut rest = Some(s);
        for word in family.split(' ').rev() {
            rest = rest.and_then(|b| strip_alias(b.trim_end_matches(SEP), word));
        }
        if rest == Some("") {
            return family;
        }
    }
    s
}

#[derive(Clone, Copy)]
enum Source {
    Name,
    PostScript,
    Filename,
    Style(Context),
}

fn parse_trailing_variant(raw: &str, source: Source) -> ParsedName {
    let original = raw
        .split([' ', '\u{a0}', '\u{3000}'])
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let folded = original.chars().map(fold_token).collect::<String>();
    let mut end = folded.as_str();
    if let Some((stem, ext)) = end.rsplit_once('.')
        && matches!(
            ext.to_ascii_lowercase().as_str(),
            "ttf" | "otf" | "ttc" | "otc" | "woff" | "woff2"
        )
    {
        end = stem.trim_end_matches(' ');
    }
    if let Some(i) = end.rfind(SEP)
        && let Some(version) = end[i + 1..].strip_prefix(['v', 'V'])
        && version
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        end = end[..i].trim_end_matches(SEP);
    }
    if matches!(source, Source::Filename | Source::PostScript)
        && end.starts_with("FZFW")
        && let Some(base) = end.strip_suffix("--GB1-0")
    {
        end = base;
    }
    let inherited = match source {
        Source::Style(c) => c,
        _ => Context::default(),
    };
    let style = matches!(source, Source::Style(_));
    let clean = end;
    let mut parsed = ParsedName::default();
    // Probe once after cut 16. A conflicting signal or an overlong chain rolls back as a unit.
    for cuts in 0..=16 {
        // A consumed CJK style suffix must not authorize an extended W code on a Latin base.
        let mut context = inherited;
        context.include(end);
        let Some((prefix, token)) = next_suffix(end, context, style) else {
            break;
        };
        let prefix = prefix.trim_end_matches(SEP);
        if !(style && prefix.is_empty())
            && prefix.chars().filter(|c| !SEP.contains(c)).nth(1).is_none()
        {
            break;
        }
        if cuts == 16 || !parsed.accept(token) {
            parsed = ParsedName::default();
            end = clean;
            break;
        }
        end = prefix;
    }
    let original_end = original
        .char_indices()
        .nth(end.chars().count())
        .map_or(original.len(), |(i, _)| i);
    parsed.base = canonical_base(&original[..original_end]).to_owned();
    parsed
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

#[derive(Clone, Default, serde::Serialize)]
pub struct NameCandidates {
    pub cjk: Option<String>,
    pub latin: Option<String>,
    #[serde(skip)]
    ranks: [u8; 2],
}

impl NameCandidates {
    fn consider(&mut self, name: String, language: u16) {
        if !valid_name(&name) {
            return;
        }
        let (slot, rank) = if has_cjk(&name) {
            (&mut self.cjk, &mut self.ranks[0])
        } else {
            (&mut self.latin, &mut self.ranks[1])
        };
        let next = language_rank(language);
        if slot.is_none() || next < *rank {
            *slot = Some(name);
            *rank = next;
        }
    }

    fn values(&self) -> impl Iterator<Item = &str> {
        let mut pair = [self.cjk.as_deref(), self.latin.as_deref()];
        if self.ranks[1] < self.ranks[0] {
            pair.reverse();
        }
        pair.into_iter().flatten()
    }

    fn parse(&self, source: Source) -> Vec<ParsedName> {
        self.values()
            .map(|s| parse_trailing_variant(s, source))
            .filter(|p| !p.base.is_empty() || matches!(source, Source::Style(_)))
            .collect()
    }
}

#[derive(Clone, Default, serde::Serialize)]
pub struct FaceNames {
    pub name16: NameCandidates,
    pub name1: NameCandidates,
    pub name17: NameCandidates,
    pub name2: NameCandidates,
    pub name4: NameCandidates,
    pub name6: NameCandidates,
}

/// Raw lookup names and metrics stay separate from the resolved display fields.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontFaceInfo {
    #[serde(flatten)]
    pub names: FaceNames,
    pub face_index: u32,
    pub raw_weight: Option<u16>,
    pub family: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family_en: Option<String>,
    pub full_name: String,
    pub postscript_name: String,
    pub subfamily: String,
    pub style: &'static str,
    pub width: u16,
    pub stretch: f64,
    pub is_variable: bool,
    pub weight_min: u16,
    pub weight_max: u16,
    pub family_group: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_family: Option<String>,
    pub variant_code: String,
    pub variant_label: String,
    pub weight: u16,
    pub italic: bool,
    pub tags: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflicting_code: Option<&'static str>,
}

#[derive(Default)]
struct Metrics {
    face_index: u32,
    raw_weight: Option<u16>,
    italic: Option<bool>,
    oblique: bool,
    width: Option<u16>,
    is_variable: bool,
    axis: Option<(u16, u16)>,
}

fn resolve_face(names: FaceNames, display_leaf: Option<&str>, metrics: Metrics) -> FontFaceInfo {
    let mut families = names.name16.parse(Source::Name);
    families.extend(names.name1.parse(Source::Name));
    let file = display_leaf
        .filter(|s| valid_name(s))
        .map(|s| parse_trailing_variant(s, Source::Filename))
        .filter(|p| !p.base.is_empty());
    let full = names.name4.parse(Source::Name);
    let ps = names.name6.parse(Source::PostScript);

    // Protect the first region from 16, 1, filename, 4 or 6 before preferring Chinese titles.
    let mut titles = families.iter().chain(&file).chain(&full).chain(&ps);
    let region = titles.clone().find_map(|p| p.region);
    let compatible = |p: &&ParsedName| p.region.is_none() || p.region == region;
    let title = families
        .iter()
        .chain(&file)
        .filter(compatible)
        .find(|p| has_cjk(&p.base))
        .or_else(|| titles.find(compatible));
    let family_group = title.map(|p| p.family(region)).unwrap_or_default();
    let original_family = title.filter(|p| has_cjk(&p.base)).and_then(|_| {
        families
            .iter()
            .filter(compatible)
            .find(|p| !has_cjk(&p.base))
            .map(|p| p.family(p.region))
    });

    // Only this face's own family IDs can authorize a vendor-specific standalone style.
    let mut context = Context::default();
    for p in families.iter().filter(compatible) {
        context.include(&p.base.chars().map(fold_token).collect::<String>());
    }
    let preferred_style = names.name17.parse(Source::Style(context));
    let legacy_style = names.name2.parse(Source::Style(context));
    let evidence = preferred_style
        .iter()
        .chain(&file)
        .chain(&families)
        .chain(&full)
        .chain(&legacy_style)
        .chain(&ps)
        .filter(compatible);
    let fixed = metrics
        .raw_weight
        .filter(|v| (1..=1000).contains(v) && *v != 400);
    let mut strong = evidence
        .clone()
        .filter_map(|p| p.weight)
        .filter(|w| !w.weak);
    let first = strong.clone().next();
    let matched = strong.find(|w| fixed.is_none_or(|v| v == w.nominal));
    let weight = fixed.or_else(|| matched.map(|w| w.nominal)).unwrap_or(400);
    let code = matched.map_or_else(|| weight_code(weight), |w| w.code);
    let conflicting_code = first.filter(|w| w.nominal != weight).map(|w| w.code);
    let qualified = evidence.filter(|p| p.weight.is_none_or(|w| w.weak || w.nominal == weight));
    let pair = qualified
        .clone()
        .find(|p| p.proportional || p.edition.is_some());
    let encoding = qualified
        .clone()
        .filter(|p| {
            p.base.is_empty() || title.is_some_and(|t| t.base.eq_ignore_ascii_case(&p.base))
        })
        .find_map(|p| p.encoding);
    let tags = [
        pair.filter(|p| p.proportional).map(|_| "P"),
        pair.and_then(|p| p.edition),
        qualified.clone().find_map(|p| p.set),
        encoding,
        qualified.clone().any(|p| p.hy_w).then_some("W"),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    let italic = metrics
        .italic
        .unwrap_or_else(|| qualified.clone().any(|p| p.italic));
    let width_hint = qualified.clone().find_map(|p| p.width);
    let width = metrics.width.unwrap_or(match width_hint {
        Some("窄体") => 3,
        Some("宽体") => 7,
        _ => 5,
    });
    let stretch = [50.0, 62.5, 75.0, 87.5, 100.0, 112.5, 125.0, 150.0, 200.0]
        [usize::from(width.clamp(1, 9) - 1)];
    let (weight_min, weight_max) = metrics.axis.unwrap_or((weight, weight));
    let label = if code == "LB" {
        "450"
    } else {
        weight_zh_label(weight)
    };
    let mut variant_label = format!("{code} · {label}");
    if !tags.is_empty() {
        variant_label.push_str(&format!(" ({})", tags.join(" · ")));
    }
    if italic {
        variant_label.push_str(" · 斜体");
    }
    if let Some(hint) = width_hint {
        variant_label.push_str(" · ");
        variant_label.push_str(hint);
    }

    let family = names
        .name16
        .values()
        .chain(names.name1.values())
        .chain(names.name4.values())
        .chain(names.name6.values())
        .next()
        .unwrap_or(&family_group)
        .to_owned();
    let family_en = names
        .name16
        .latin
        .as_ref()
        .or(names.name1.latin.as_ref())
        .filter(|en| **en != family)
        .cloned();
    let subfamily = names
        .name17
        .values()
        .chain(names.name2.values())
        .next()
        .unwrap_or("Regular")
        .to_owned();
    let full_name = names
        .name4
        .values()
        .next()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{family} {subfamily}"));
    let postscript_name = names.name6.values().next().unwrap_or(&full_name).to_owned();
    FontFaceInfo {
        names,
        face_index: metrics.face_index,
        raw_weight: metrics.raw_weight,
        family,
        family_en,
        full_name,
        postscript_name,
        subfamily,
        style: if metrics.oblique {
            "oblique"
        } else if italic {
            "italic"
        } else {
            "normal"
        },
        width,
        stretch,
        is_variable: metrics.is_variable,
        weight_min,
        weight_max,
        family_group,
        original_family,
        variant_code: code.to_owned(),
        variant_label,
        weight,
        italic,
        tags,
        conflicting_code,
    }
}

/// Resolve an unreadable font's original basename without manufacturing OS/2 evidence.
pub fn normalize_hint_face(display_leaf: &str) -> Option<FontFaceInfo> {
    let face = resolve_face(FaceNames::default(), Some(display_leaf), Metrics::default());
    (!face.family_group.is_empty()).then_some(face)
}

// Compatibility entry point for media's existing single-family projection.
pub(crate) type NormalizedFontIdentity = FontFaceInfo;

pub(crate) fn normalize_font_identity(
    ot_family: &str,
    filename_stem: Option<&str>,
    style: &str,
    os2_weight: u16,
    italic: bool,
) -> NormalizedFontIdentity {
    if !valid_name(ot_family)
        && os2_weight == 0
        && !italic
        && style == "Regular"
        && let Some(fallback) = filename_stem.and_then(normalize_hint_face)
    {
        return fallback;
    }
    let mut names = FaceNames::default();
    names.name1.consider(ot_family.to_owned(), 0);
    names.name2.consider(style.to_owned(), 0);
    resolve_face(
        names,
        filename_stem,
        Metrics {
            raw_weight: (os2_weight != 0).then_some(os2_weight),
            italic: Some(italic),
            ..Default::default()
        },
    )
}

fn face_info(
    face: &ttf_parser::Face<'_>,
    face_index: u32,
    display_leaf: Option<&str>,
) -> Option<FontFaceInfo> {
    let mut names = FaceNames::default();
    for record in face.names() {
        let slot = match record.name_id {
            16 => &mut names.name16,
            1 => &mut names.name1,
            17 => &mut names.name17,
            2 => &mut names.name2,
            4 => &mut names.name4,
            6 => &mut names.name6,
            _ => continue,
        };
        if let Some(value) = record.to_string() {
            slot.consider(value, record.language_id);
        }
    }
    let raw_weight = face.tables().os2.as_ref().map(|t| t.weight().to_number());
    let axis = face
        .variation_axes()
        .into_iter()
        .find(|a| a.tag == ttf_parser::Tag::from_bytes(b"wght"))
        .map(|a| {
            (
                (a.min_value as u16).clamp(1, 1000),
                (a.max_value as u16).clamp(1, 1000),
            )
        });
    let metrics = Metrics {
        face_index,
        raw_weight,
        italic: Some(face.is_italic() || face.is_oblique()),
        oblique: face.is_oblique(),
        width: face.tables().os2.as_ref().map(|_| face.width().to_number()),
        is_variable: face.is_variable(),
        axis,
    };
    let info = resolve_face(names, display_leaf, metrics);
    (!info.family_group.is_empty()).then_some(info)
}

/// A display leaf belongs to a single font only, never to the individual faces of a collection.
pub fn faces_with_hint(bytes: &[u8], display_leaf: Option<&str>) -> Vec<FontFaceInfo> {
    if bytes.starts_with(b"wOFF") || bytes.starts_with(b"wOF2") {
        return webfont(bytes, display_leaf).into_iter().collect();
    }
    let collection = ttf_parser::fonts_in_collection(bytes);
    let hint = display_leaf.filter(|_| collection.is_none());
    (0..collection.unwrap_or(1).min(512))
        .filter_map(|i| face_info(&ttf_parser::Face::parse(bytes, i).ok()?, i, hint))
        .collect()
}

#[cfg(any(windows, test))]
pub(crate) fn faces(bytes: &[u8]) -> Vec<Value> {
    faces_with_hint(bytes, None)
        .into_iter()
        .map(|face| json!(face))
        .collect()
}

// Only name, metrics and axes are needed. Skip transformed glyph tables.
fn webfont(data: &[u8], display_leaf: Option<&str>) -> Option<FontFaceInfo> {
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
        0,
        display_leaf,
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
                            face["faceIndex"].as_u64(),
                            face["fullName"].to_string(),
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
    type Tables = Vec<([u8; 4], Vec<u8>)>;

    // Minimal synthetic OpenType records. No installed fonts or external fixtures required.
    fn tables(records: &[(u16, u16, &str)], raw_weight: Option<u16>) -> Tables {
        let mut head = vec![0; 54];
        head[18..20].copy_from_slice(&1000u16.to_be_bytes());
        let mut tables = vec![
            (*b"head", head),
            (*b"hhea", vec![0; 36]),
            (*b"maxp", vec![0, 0, 0x50, 0, 0, 1]),
        ];
        if !records.is_empty() {
            let count = records.len() as u16;
            let mut name = Vec::new();
            let mut strings = Vec::new();
            for n in [0, count, 6 + 12 * count] {
                name.extend(n.to_be_bytes());
            }
            for &(id, lang, value) in records {
                let bytes = value
                    .encode_utf16()
                    .flat_map(u16::to_be_bytes)
                    .collect::<Vec<_>>();
                for n in [3, 1, lang, id, bytes.len() as u16, strings.len() as u16] {
                    name.extend(n.to_be_bytes());
                }
                strings.extend(bytes);
            }
            name.extend(strings);
            tables.push((*b"name", name));
        }
        if let Some(weight) = raw_weight {
            let mut os2 = vec![0; 78];
            os2[4..6].copy_from_slice(&weight.to_be_bytes());
            os2[6..8].copy_from_slice(&5u16.to_be_bytes());
            tables.push((*b"OS/2", os2));
        }
        tables.sort_by_key(|t| t.0);
        tables
    }

    fn sfnt(tables: Tables, offset: usize) -> Vec<u8> {
        let mut result = vec![0; 12 + 16 * tables.len()];
        result[1] = 1;
        result[4..6].copy_from_slice(&(tables.len() as u16).to_be_bytes());
        for (i, (tag, bytes)) in tables.into_iter().enumerate() {
            let pos = 12 + 16 * i;
            let start = (offset + result.len()) as u32;
            result[pos..pos + 4].copy_from_slice(&tag);
            result[pos + 8..pos + 12].copy_from_slice(&start.to_be_bytes());
            result[pos + 12..pos + 16].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
            result.extend(bytes);
        }
        result
    }

    fn collection(entries: Vec<Tables>) -> Vec<u8> {
        let mut bytes = b"ttcf\0\x01\0\0".to_vec();
        bytes.extend((entries.len() as u32).to_be_bytes());
        bytes.resize(12 + entries.len() * 4, 0);
        for (i, tables) in entries.into_iter().enumerate() {
            let offset = bytes.len();
            bytes[12 + 4 * i..16 + 4 * i].copy_from_slice(&(offset as u32).to_be_bytes());
            bytes.extend(sfnt(tables, offset));
        }
        bytes
    }

    fn check(face: &FontFaceInfo, family: &str, weight: u16, label: &str) {
        assert_eq!(face.family_group, family);
        assert_eq!(face.weight, weight, "{family}");
        assert_eq!(face.variant_label, label, "{family}");
    }

    #[test]
    fn six_song_faces_keep_distinct_labels_with_homogeneous_metadata() {
        let bytes = sfnt(
            tables(&[(1, 0x409, "DFSongW5"), (2, 0x409, "Regular")], Some(400)),
            0,
        );
        let mut labels = std::collections::BTreeSet::new();
        for (suffix, weight, label) in [
            ("W3(P)", 300, "W3 · 细体 (P)"),
            ("W3-A", 300, "W3 · 细体 (A)"),
            ("W5", 500, "W5 · 中等"),
            ("W5(P)", 500, "W5 · 中等 (P)"),
            ("W7(P)", 700, "W7 · 粗体 (P)"),
            ("W7", 700, "W7 · 粗体"),
        ] {
            let mut spellings = vec![suffix.to_owned()];
            if suffix.ends_with("(P)") {
                spellings.push(suffix.replace("(P)", "（P）"));
            }
            for spelling in spellings {
                for gap in ["", " "] {
                    let name = format!("华康宋体{gap}{spelling}");
                    let leaf = format!("{name}.otf");
                    let hint = normalize_hint_face(&name).unwrap();
                    assert_eq!(hint.raw_weight, None);
                    check(&hint, "华康宋体", weight, label);
                    // Same arguments as media::Metadata::descriptor for an unreadable file.
                    let fallback = normalize_font_identity("", Some(&leaf), "Regular", 0, false);
                    assert_eq!(json!(fallback), json!(hint));
                    let result = faces_with_hint(&bytes, Some(&leaf));
                    let face = &result[0];
                    check(face, "华康宋体", weight, label);
                    assert_eq!(face.original_family.as_deref(), Some("DFSong"));
                    assert_eq!(face.raw_weight, Some(400));
                    assert_eq!((face.weight_min, face.weight_max), (weight, weight));
                    labels.insert(face.variant_label.clone());
                }
            }
        }
        assert_eq!(labels.len(), 6);
        let json = &faces(&bytes)[0];
        assert_eq!(json["family"], "DFSongW5");
        assert_eq!(json["rawWeight"], 400);
        assert_eq!(json["weight"], 500);
        assert_eq!(json["faceIndex"], 0);
    }

    #[test]
    fn dyna_collection_never_uses_container_weight_or_tags() {
        let song = |name, ps| {
            tables(
                &[(1, 0x404, name), (2, 0x409, "Regular"), (6, 0x409, ps)],
                Some(400),
            )
        };
        let bytes = collection(vec![
            song("華康宋體W3-GB5", "DFSongW3-GB5"),
            song("華康宋體W3P-GB5", "DFPSongW3-GB5"),
        ]);
        let result = faces_with_hint(&bytes, Some("DFPSongW3-GB5.ttc"));
        assert_eq!(result.len(), 2);
        for (i, f) in result.iter().enumerate() {
            assert_eq!(f.face_index, i as u32);
            assert_eq!(f.raw_weight, Some(400));
        }
        check(&result[0], "華康宋體", 300, "W3 · 细体 (GB5)");
        check(&result[1], "華康宋體", 300, "W3 · 细体 (P · GB5)");
        assert_eq!(
            faces(&bytes),
            faces_with_hint(&bytes, Some("华康宋体W7P-GB5.ttc"))
                .iter()
                .map(|f| json!(f))
                .collect::<Vec<_>>()
        );
        let bytes = collection(vec![vec![], song("華康宋體", "DFPSong")]);
        let result = faces_with_hint(&bytes, Some("DFSongW3P-GB5.ttc"));
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].face_index, 1);
        check(&result[0], "華康宋體", 400, "R · 常规");
    }

    #[test]
    fn cjk_family_one_survives_latin_sixteen_and_keeps_lookup_names() {
        for id16 in [None, Some("DFSong")] {
            let mut records = vec![(1, 0x804, "华康宋体W3(P)"), (2, 0x409, "Regular")];
            if let Some(name) = id16 {
                records.push((16, 0x409, name));
            }
            let result = faces_with_hint(&sfnt(tables(&records, Some(400)), 0), None);
            check(&result[0], "华康宋体", 300, "W3 · 细体 (P)");
            assert_eq!(result[0].original_family.as_deref(), id16);
        }

        let mut records = vec![];
        for id in [16, 1, 17, 2, 4, 6] {
            records.extend([
                (id, 0x404, "繁體"),
                (id, 0x809, "UK"),
                (id, 0x804, "中文"),
                (id, 0x804, "第二"),
                (id, 0x409, "English"),
                (id, 0x804, "bad/path"),
            ]);
        }
        let face = &faces(&sfnt(tables(&records, None), 0))[0];
        for id in [16, 1, 17, 2, 4, 6] {
            assert_eq!(face[format!("name{id}")]["cjk"], "中文");
            assert_eq!(face[format!("name{id}")]["latin"], "English");
        }
        assert_eq!(face["familyEn"], "English");
        assert_eq!(face["fullName"], "中文");
        assert_eq!(face["postscriptName"], "中文");
        assert!(face["rawWeight"].is_null());
    }

    #[test]
    fn founder_styles_and_scoped_postscript_tail() {
        for (family, style, raw, weight, label) in [
            ("方正FW筑紫黑 简", "R", 400, 400, "R · 常规"),
            ("方正FW筑紫黑 简", "B", 400, 700, "B · 粗体"),
            ("方正FW筑紫明朝 简", "LB", 450, 450, "LB · 450"),
            ("方正FW筑紫明朝 简", "LB", 400, 450, "LB · 450"),
        ] {
            let bytes = sfnt(
                tables(
                    &[
                        (16, 0x804, family),
                        (17, 0x409, style),
                        (2, 0x409, "Regular"),
                    ],
                    Some(raw),
                ),
                0,
            );
            check(
                &faces_with_hint(&bytes, Some("Model-W7.ttf"))[0],
                family,
                weight,
                label,
            );
        }
        let bytes = sfnt(
            tables(&[(1, 0x804, "方正FW筑紫老式黑体 简 B")], Some(400)),
            0,
        );
        check(
            &faces_with_hint(&bytes, None)[0],
            "方正FW筑紫老式黑体 简",
            700,
            "B · 粗体",
        );
        check(
            &normalize_hint_face("FZFW ZhuZi MinchoS LB.ttf").unwrap(),
            "FZFW ZhuZi MinchoS",
            450,
            "LB · 450",
        );
        let ps = "FZFW-ZhuZiMinchoS-LB--GB1-0";
        check(
            &normalize_hint_face(ps).unwrap(),
            "FZFW-ZhuZiMinchoS",
            450,
            "LB · 450",
        );
        let bytes = sfnt(tables(&[(6, 0x409, ps)], None), 0);
        let parsed = faces_with_hint(&bytes, None);
        check(&parsed[0], "FZFW-ZhuZiMinchoS", 450, "LB · 450");
        assert_eq!(parsed[0].postscript_name, ps);
        assert_eq!(
            normalize_font_identity(ps, None, "Regular", 400, false).family_group,
            ps
        );
        check(
            &normalize_font_identity("Sample", None, "Regular", 450, false),
            "Sample",
            450,
            "M · 中等",
        );
    }

    #[test]
    fn unrelated_names_and_invalid_suffixes_survive() {
        for raw in [
            "StudioW10",
            "StudioW3P",
            "StudioW3P-GB5",
            "Source Han Sans GB5",
            "StudioW3Piano",
            "Model-LB",
            "SHELB",
            "CLUB",
            "GB5",
            "LB",
            "W0",
            "W003",
            "W123",
            "W13P",
            "DFSongW13P",
            "华康宋体W003",
            "华康宋体W123",
            "DFSongw3P",
            "DFSongW3p",
            "DFSong-gb5",
            "DFSong-gB5",
            "DFSongGB5",
            "Model-LB--GB1-0",
            "FZFW-Name-LB--GB1-1",
            "FZFW-Name-lb",
            "DFSongW3-Bold",
            "Noto Sans SC TC",
            "DFSongW3-W5",
            "DFSongPro-Std",
            "𠀀-W3",
            "Sample-W3-v1..0",
        ] {
            check(&normalize_hint_face(raw).unwrap(), raw, 400, "R · 常规");
        }
        check(
            &normalize_hint_face("StudioW10 常规体").unwrap(),
            "StudioW10",
            400,
            "R · 常规",
        );
    }

    #[test]
    fn display_hint_validation_and_cut_limit() {
        for raw in [
            "",
            ".ttf",
            "bad/path.ttf",
            "bad\\path.ttf",
            "\nSample",
            "PowlShawCustom_x",
            "PowlShawGroup_y",
            &"a".repeat(513),
        ] {
            assert!(normalize_hint_face(raw).is_none(), "{raw:?}");
        }
        let long = "字".repeat(80);
        check(
            &normalize_hint_face(&format!("{long} Ｗ０４（Ｐ）.woff2")).unwrap(),
            &long,
            400,
            "W04 · 常规 (P)",
        );
        let name = format!("华康宋体W3{}", "(P)".repeat(15));
        check(
            &normalize_hint_face(&name).unwrap(),
            "华康宋体",
            300,
            "W3 · 细体 (P)",
        );
        let extra = format!("{name}(P)");
        check(
            &normalize_hint_face(&extra).unwrap(),
            &extra,
            400,
            "R · 常规",
        );
    }

    // W08 single-name vectors N007–N150. N001–N006 also run through a real name table above.
    #[test]
    fn single_name_vectors() {
        for name in [
            "方正FW筑紫老式黑体 简",
            "方正FW筑紫明朝体 简",
            "宋体",
            "黑体",
            "方正准圆",
            "Source Code Pro",
            "Myriad Pro",
            "Arial",
            "Calibri",
            "MODEL",
            "BOOK",
            "IBM",
            "B5",
            "Model55J",
            "New3",
            "W3",
            "A-W5",
            "字体W0",
            "字体W00",
            "字体W003",
            "字体W13",
            "字体W123",
            "字体W3X",
            "字体W3(PS)",
            "字体W3(P",
            "字体W3-C",
            "字体W3-A2",
            "字体W3-Bold",
            "字体W5-W7",
            "字体Pro-Std",
            "Noto Sans SC TC",
            "Twilight",
            "Work Sans",
            "DFSongW3(2)",
            "GBK",
            "FZLTTHK",
            "方正FW",
            "思源黑体2",
            "Hiragino Kaku Gothic",
            "Letter-B5",
            "Sample-W3-v1..0",
            "Noto Sans CJK SC",
            "方正中黑",
        ] {
            check(&normalize_hint_face(name).unwrap(), name, 400, "R · 常规");
        }

        // Input | preserved family | effective weight | exact label
        let cases = "
華康宋體Ｗ０３（Ｐ）.OTF|華康宋體|300|W03 · 细体 (P)
DFSongW3-B|DFSong|300|W3 · 细体 (B)
DFSongW3（P）-A|DFSong|300|W3 · 细体 (P · A)
DFSongW03-A(P)-GB|DFSong|300|W03 · 细体 (P · A · GB)
DFSong-B|DFSong|700|B · 粗体
DFSongB5-W5|DFSong|500|W5 · 中等 (B5)
DFSong-W09GBK|DFSong|900|W09 · 极粗 (GBK)
DFSongW10|DFSong|900|W10 · 极粗
DFSongW11(P)|DFSong|900|W11 · 极粗 (P)
DFSongProW12-B|DFSong|900|W12 · 极粗 (B · Pro)
DFSongStd-W1|DFSong|100|W1 · 极细 (Std)
SampleW2|Sample|200|W2 · 特细
华康宋体　w08（ p ）_v2.1.OTC|华康宋体|800|W08 · 特粗 (P)
苍耳今楷01-W04.ttf|苍耳今楷01|400|W04 · 常规
京華老宋体_v2.0.ttf|京華老宋体|400|R · 常规
方正FW筑紫老式黑体简EL|方正FW筑紫老式黑体 简|200|EL · 特细
方正FW筑紫老式黑体-L-简|方正FW筑紫老式黑体 简|300|L · 细体
方正FW筑紫老式黑体R简|方正FW筑紫老式黑体 简|400|R · 常规
方正FW筑紫老式黑体 简 M|方正FW筑紫老式黑体 简|500|M · 中等
方正FW筑紫老式黑体简-B|方正FW筑紫老式黑体 简|700|B · 粗体
方正FW筑紫老式黑体H-GB18030-简|方正FW筑紫老式黑体 简|900|H · 极粗 (GB18030)
方正FW筑紫老式黑体繁H|方正FW筑紫老式黑体 繁|900|H · 极粗
FZPingXianYaSongS-R-GB|FZPingXianYaSongS|400|R · 常规 (GB)
FZShuSongK-M-GBK|FZShuSongK|500|M · 中等 (GBK)
FZShuSongK-B|FZShuSongK|700|B · 粗体
FZLanTingHeiEL|FZLanTingHei|200|EL · 特细
FWTsukushiGothicB|FWTsukushiGothic|700|B · 粗体
方正屏显雅宋-M.ttf|方正屏显雅宋|500|M · 中等
方正屏显雅宋B_GB2312|方正屏显雅宋|700|B · 粗体 (GB2312)
汉仪旗黑55J|汉仪旗黑|400|55J · 常规
汉仪旗黑-65S|汉仪旗黑|500|65S · 中等
HYQiHei65J|HYQiHei|500|65J · 中等
汉仪旗黑简55S|汉仪旗黑 简|400|55S · 常规
汉仪旗黑W|汉仪旗黑|400|R · 常规 (W)
汉仪旗黑W6简|汉仪旗黑 简|600|W6 · 半粗
汉仪旗黑W-简|汉仪旗黑 简|400|R · 常规 (W)
Hiragino Kaku Gothic ProN W3|Hiragino Kaku Gothic|300|W3 · 细体 (ProN)
Hiragino Kaku Gothic W6 StdN|Hiragino Kaku Gothic|600|W6 · 半粗 (StdN)
HiraKakuProN-W3|HiraKaku|300|W3 · 细体 (ProN)
ヒラギノ角ゴシックPr6NW6|ヒラギノ角ゴシック|600|W6 · 半粗 (Pr6N)
ヒラギノ角ゴ Std|ヒラギノ角ゴ|400|R · 常规 (Std)
冬青黑体 W3 Pro|冬青黑体|300|W3 · 细体 (Pro)
Source Han Serif SC Light|Source Han Serif SC|300|L · 细体
Source Han Serif TC Bold|Source Han Serif TC|700|B · 粗体
SourceHanSerifSC-SemiBold|Source Han Serif SC|600|SB · 半粗
Source Han Serif-Bold-SC|Source Han Serif SC|700|B · 粗体
Source Han Sans CN Extra Light|Source Han Sans CN|200|EL · 特细
SourceHanSansHK-Heavy|Source Han Sans HK|900|H · 极粗
NotoSansCJKsc-Medium.otf|Noto Sans CJK SC|500|M · 中等
Noto Sans CJK TC Regular|Noto Sans CJK TC|400|R · 常规
Noto Sans CJK JP-Bold|Noto Sans CJK JP|700|B · 粗体
NotoSerifHKLight|Noto Serif HK|300|L · 细体
Noto Serif CN-Black|Noto Serif CN|900|H · 极粗
Noto Serif TW-W7|Noto Serif TW|700|W7 · 粗体
Noto Sans KR Demi Bold|Noto Sans KR|600|SB · 半粗
思源黑体 特粗体|思源黑体|800|EB · 特粗
思源黑体极粗体|思源黑体|900|H · 极粗
思源宋体半粗体|思源宋体|600|SB · 半粗
思源宋體極細體|思源宋體|100|T · 极细
思源黑体常规体|思源黑体|400|R · 常规
思源宋体纤细体|思源宋体|200|EL · 特细
思源宋体中等|思源宋体|500|M · 中等
思源黑体 窄 粗体|思源黑体|700|B · 粗体 · 窄体
Sample-UltraLight|Sample|200|EL · 特细
Sample Ultra Bold Italic|Sample|800|EB · 特粗 · 斜体
Sample-Semi-Bold_Oblique|Sample|600|SB · 半粗 · 斜体
Sample W5(P) Italic|Sample|500|W5 · 中等 (P) · 斜体
𠀀楷W4|𠀀楷|400|W4 · 常规
华康宋体W3(P)（P）|华康宋体|300|W3 · 细体 (P)
方正中黑简|方正中黑 简|400|R · 常规
DFSongW3 Regular|DFSong|300|W3 · 细体
方正FW筑紫老式黑体-簡-B|方正FW筑紫老式黑体 简|700|B · 粗体
NotoSansCJKjp-DemiBold|Noto Sans CJK JP|600|SB · 半粗
Source Han Serif TC UltraLight|Source Han Serif TC|200|EL · 特细
DFSongW3-B(P)-StdN-B5|DFSong|300|W3 · 细体 (P · B · StdN · B5)
DFSongW3ProN|DFSong|300|W3 · 细体 (ProN)
冬青黑体＿Ｗ６|冬青黑体|600|W6 · 半粗
华康宋体w2|华康宋体|200|W2 · 特细
Model-R|Model|400|R · 常规
Source Han Sans SC SemiBold Italic|Source Han Sans SC|600|SB · 半粗 · 斜体
FZShuSongB|FZShuSong|700|B · 粗体
DFSongB|DFSong|700|B · 粗体
FZShuSongKEL|FZShuSongK|200|EL · 特细
SourceHanSerifSCR|Source Han Serif SC|400|R · 常规
DFSongGB|DFSong|400|R · 常规 (GB)
华康宋体（P）W03|华康宋体|300|W03 · 细体 (P)
NotoSansSCBold|Noto Sans SC|700|B · 粗体
Hiragino Sans W6|Hiragino Sans|600|W6 · 半粗
方正FW筑紫老式黑体 简-EL|方正FW筑紫老式黑体 简|200|EL · 特细
方正FW筑紫老式黑体 简B|方正FW筑紫老式黑体 简|700|B · 粗体
华康宋体W3(P)-B|华康宋体|300|W3 · 细体 (P · B)
Sample Extra Light|Sample|200|EL · 特细
Sample Semi Bold|Sample|600|SB · 半粗
DFSong W3(P)-A-StdN-GB18030|DFSong|300|W3 · 细体 (P · A · StdN · GB18030)
FZSongR|FZSong|400|R · 常规
FZSongM|FZSong|500|M · 中等
FZSongH|FZSong|900|H · 极粗
SampleW3-B（P）|Sample|300|W3 · 细体 (P · B)
SampleW3-A(P)|Sample|300|W3 · 细体 (P · A)
SampleW3(P)-A|Sample|300|W3 · 细体 (P · A)
Sample Expanded Bold|Sample|700|B · 粗体 · 宽体
";
        for line in cases.trim().lines() {
            let mut fields = line.split('|');
            let name = fields.next().unwrap();
            let family = fields.next().unwrap();
            let weight = fields.next().unwrap().parse().unwrap();
            let label = fields.next().unwrap();
            let face = normalize_hint_face(name).unwrap();
            assert_eq!(
                (
                    face.family_group.as_str(),
                    face.weight,
                    face.variant_label.as_str()
                ),
                (family, weight, label),
                "{name}"
            );
        }
    }

    #[test]
    fn region_survives_an_unmarked_hint_and_vetoes_a_conflicting_one() {
        for region in REGIONS {
            let family = format!("思源宋体 {region}");
            let result =
                normalize_font_identity(&family, Some("思源宋体W3"), "Regular", 400, false);
            check(&result, &family, 300, "W3 · 细体");
        }
        for region in ["SC", "TC", "CN", "HK", "TW", "JP", "KR"] {
            let family = format!("Noto Sans {region}");
            let result = normalize_font_identity(&family, Some("共同字体.ttf"), "Bold", 700, false);
            check(&result, &format!("共同字体 {region}"), 700, "B · 粗体");
        }
        check(
            &normalize_font_identity(
                "Noto Serif SC",
                Some("思源宋体 TC-W3(P)"),
                "Regular",
                400,
                false,
            ),
            "Noto Serif SC",
            400,
            "R · 常规",
        );
        check(
            &normalize_font_identity(
                "FZPingXianYaSongS-M-GB",
                Some("方正屏显雅宋-M.ttf"),
                "Regular",
                400,
                false,
            ),
            "方正屏显雅宋",
            500,
            "M · 中等",
        );
    }

    #[test]
    fn explicit_styles_and_nondefault_weight_choose_compatible_evidence() {
        for (raw, weight, label) in [
            (None, 300, "W3 · 细体 (P)"),
            (Some(0), 300, "W3 · 细体 (P)"),
            (Some(400), 300, "W3 · 细体 (P)"),
            (Some(500), 500, "W5 · 中等 (A)"),
            (Some(575), 575, "SB · 半粗"),
            (Some(700), 700, "B · 粗体"),
        ] {
            let records = [
                (1, 0x409, "DFSongW5-A"),
                (17, 0x409, "W3"),
                (2, 0x409, "Bold"),
            ];
            let bytes = sfnt(tables(&records, raw), 0);
            let result = faces_with_hint(&bytes, Some("华康宋体W3(P).ttf"));
            check(&result[0], "华康宋体", weight, label);
            assert_eq!(result[0].raw_weight, raw);
            assert_eq!(result[0].conflicting_code, (weight != 300).then_some("W3"));
        }
        for (family, style, weight, label) in [
            ("華康宋體", "W3P-GB5", 300, "W3 · 细体 (P · GB5)"),
            ("DFSong", "W12", 900, "W12 · 极粗"),
            ("Studio", "W12", 400, "R · 常规"),
            ("Studio", "W3P-GB5", 400, "R · 常规"),
            ("Studio", "LB", 400, "R · 常规"),
        ] {
            check(
                &normalize_font_identity(family, None, style, 400, false),
                family,
                weight,
                label,
            );
        }
        check(
            &normalize_hint_face("DFSongW3P").unwrap(),
            "DFSong",
            300,
            "W3 · 细体 (P)",
        );
        check(
            &normalize_hint_face("方正FW筑紫黑简繁 LB").unwrap(),
            "方正FW筑紫黑 简繁",
            450,
            "LB · 450",
        );
    }

    #[test]
    fn variable_bounds_width_and_slant_belong_to_one_face() {
        let mut first = tables(&[(1, 0x409, "Variable")], Some(400));
        let os2 = &mut first.iter_mut().find(|(tag, _)| tag == b"OS/2").unwrap().1;
        os2[7] = 3;
        os2[63] = 1;
        let mut fvar = vec![0, 1, 0, 0, 0, 16, 0, 2, 0, 1, 0, 20, 0, 0, 0, 8];
        fvar.extend(b"wght");
        for weight in [200u32, 400, 900] {
            fvar.extend((weight << 16).to_be_bytes());
        }
        fvar.extend([0, 0, 1, 0]);
        first.insert(0, (*b"fvar", fvar));
        let bytes = collection(vec![first, tables(&[(1, 0x409, "Static")], Some(575))]);
        let result = faces_with_hint(&bytes, None);
        let a = &result[0];
        assert!(a.is_variable && a.italic);
        assert_eq!(
            (a.weight_min, a.weight_max, a.width, a.stretch),
            (200, 900, 3, 75.0)
        );
        let b = &result[1];
        assert!(!b.is_variable && !b.italic);
        assert_eq!(
            (b.weight_min, b.weight_max, b.width, b.stretch),
            (575, 575, 5, 100.0)
        );
    }

    #[test]
    fn readable_woff_and_nameless_sfnt_use_the_original_hint() {
        let hint = Some("华康宋体 W3（P）.woff");
        let tables = tables(&[(1, 0x409, "DFSongW5")], Some(400));
        let mut woff = vec![0; 44 + 20 * tables.len()];
        woff[0..4].copy_from_slice(b"wOFF");
        woff[12..14].copy_from_slice(&(tables.len() as u16).to_be_bytes());
        for (i, (tag, bytes)) in tables.into_iter().enumerate() {
            let pos = 44 + 20 * i;
            let start = woff.len() as u32;
            woff[pos..pos + 4].copy_from_slice(&tag);
            woff[pos + 4..pos + 8].copy_from_slice(&start.to_be_bytes());
            for offset in [8, 12] {
                woff[pos + offset..pos + offset + 4]
                    .copy_from_slice(&(bytes.len() as u32).to_be_bytes());
            }
            woff.extend(bytes);
        }
        let result = faces_with_hint(&woff, hint);
        check(&result[0], "华康宋体", 300, "W3 · 细体 (P)");
        assert_eq!(result[0].raw_weight, Some(400));
        let nameless = sfnt(self::tables(&[], None), 0);
        assert!(faces(&nameless).is_empty());
        check(
            &faces_with_hint(&nameless, hint)[0],
            "华康宋体",
            300,
            "W3 · 细体 (P)",
        );
        assert!(faces_with_hint(b"wOF2", hint).is_empty());
    }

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
