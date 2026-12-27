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
        Ok(Value::Array(names.into_iter().map(|(family, full, style, weight)| {
            json!({"family":family, "fullName":full, "style":style, "weight":weight})
        }).collect()))
    }
    #[cfg(mobile)]
    Ok(json!([]))
}

#[cfg(any(desktop, test))]
type Names = Vec<(String, String, String, u16)>;

#[cfg(any(desktop, test))]
fn add(out: &mut Names, family: &str, full: &str, style: &str, weight: i32) {
    let valid = |s: &str| {
        s.len() <= 384
            && !s.starts_with(['@', '.'])
            && !s
                .chars()
                .any(|c| c.is_control() || "/\\:;{}\"<>".contains(c))
    };
    if out.len() < 20000
        && !family.trim().is_empty()
        && valid(family)
        && valid(full)
        && valid(style)
        && (0..=1000).contains(&weight)
    {
        out.push((
            family.trim().into(),
            if full.trim().is_empty() { family } else { full }
                .trim()
                .into(),
            style.trim().into(),
            weight as u16,
        ));
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use windows_sys::Win32::Graphics::Gdi::*;
    fn text(s: &[u16]) -> String {
        String::from_utf16_lossy(&s[..s.iter().position(|&c| c == 0).unwrap_or(s.len())])
    }
    unsafe extern "system" fn collect(
        ptr: *const LOGFONTW,
        _: *const TEXTMETRICW,
        _: u32,
        data: isize,
    ) -> i32 {
        // EnumFontFamiliesExW invokes this synchronously with an ENUMLOGFONTEXW.
        let item = unsafe { &*ptr.cast::<ENUMLOGFONTEXW>() };
        let out = unsafe { &mut *(data as *mut Names) };
        add(
            out,
            &text(&item.elfLogFont.lfFaceName),
            &text(&item.elfFullName),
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
                &mut families as *mut Names as isize,
                0,
            );
            families.sort_unstable();
            families.dedup_by(|a, b| a.0 == b.0);
            for (family, ..) in families {
                filter.lfFaceName.fill(0);
                for (dest, src) in filter.lfFaceName.iter_mut().zip(family.encode_utf16()) {
                    *dest = src;
                }
                EnumFontFamiliesExW(dc, &filter, Some(collect), out as *mut Names as isize, 0);
                if out.len() >= 20000 {
                    break;
                }
            }
            ReleaseDC(std::ptr::null_mut(), dc);
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    pub(super) fn enumerate(out: &mut Names) -> Result<()> {
        // Fontconfig's format string deliberately has no file field.
        let result = std::process::Command::new("/usr/bin/fc-list")
            .args([
                "--format",
                "%{family[0]}\t%{fullname[0]}\t%{style[0]}\t%{weight}\n",
            ])
            .output()?;
        anyhow::ensure!(result.status.success(), "fontconfig unavailable");
        for row in String::from_utf8_lossy(&result.stdout).lines().take(20000) {
            if let [family, full, style, weight] = row.split('\t').collect::<Vec<_>>().as_slice() {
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
                add(out, family, full, style, css);
            }
        }
        Ok(())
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
                add(out, &text(family), &text(full), &text(ps), 0);
                for obj in [family, full, font] {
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
            add(&mut names, s, s, "Regular", 400);
        }
        add(&mut names, "宋体", "SimSun", "Regular", 400);
        assert_eq!(names.len(), 1);
    }
    #[cfg(target_os = "windows")]
    #[test]
    fn gdi_returns_only_metadata() -> Result<()> {
        let result = list()?;
        let faces = result.as_array().unwrap();
        assert!(!faces.is_empty());
        assert!(
            faces
                .iter()
                .all(|f| f.as_object().unwrap().len() == 4 && f["family"].is_string())
        );
        Ok(())
    }
}
