//! Only enumerate names. The WebView resolves a selected face with CSS local().
use anyhow::Result;
use serde_json::{Value, json};

pub fn list() -> Result<Value> {
    #[cfg(desktop)]
    {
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
    #[cfg(target_os = "windows")]
    #[test]
    fn gdi_returns_only_metadata() -> Result<()> {
        let result = list()?;
        let faces = result.as_array().unwrap();
        assert!(!faces.is_empty());
        assert!(faces.iter().all(|f| f.as_object().unwrap().len() == 5
            && f["family"].is_string()
            && f["postscriptName"].as_str().is_some_and(|s| !s.is_empty())));
        Ok(())
    }
}
