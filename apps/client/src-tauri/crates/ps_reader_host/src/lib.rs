use anyhow::{Context, Result, ensure};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, RwLock},
};
use uuid::Uuid;

pub const MAX_IMAGE_DIMENSION: u32 = 16_384;
pub const MAX_IMAGE_PIXELS: u64 = 25_000_000;
pub const MAX_IMAGE_FRAMES: u32 = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageInfo {
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
    pub frames: u32,
}

pub fn image_pixels(width: u32, height: u32) -> Result<u64> {
    let count = u64::from(width) * u64::from(height);
    ensure!(
        (1..=MAX_IMAGE_PIXELS).contains(&count) && width.max(height) <= MAX_IMAGE_DIMENSION,
        "image dimensions"
    );
    Ok(count)
}

fn jpeg_size(mut bytes: &[u8]) -> Result<(u32, u32)> {
    let mut frame = None;
    while let Some((&0xff, rest)) = bytes.split_first() {
        bytes = rest;
        if bytes.first() == Some(&0xff) {
            continue;
        }
        let &[marker, hi, lo, ..] = bytes else {
            anyhow::bail!("jpeg segment")
        };
        ensure!(!matches!(marker, 0 | 0xd8 | 0xd9));
        let len = usize::from(u16::from_be_bytes([hi, lo]));
        ensure!(len >= 2 && len < bytes.len());
        if marker == 0xda {
            ensure!(len >= 8 && len == 6 + 2 * usize::from(bytes[3]));
            let scan = &bytes[1 + len..];
            ensure!(
                scan.len() >= 3
                    && (scan.ends_with(&[0xff, 0xd9])
                        || scan[1..].windows(2).any(|w| w == [0xff, 0xd9])),
                "jpeg scan"
            );
            return frame.context("missing jpeg frame");
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            ensure!(frame.is_none() && len >= 11 && len == 8 + 3 * usize::from(bytes[8]));
            frame = Some((
                u16::from_be_bytes(bytes[6..8].try_into()?).into(),
                u16::from_be_bytes(bytes[4..6].try_into()?).into(),
            ));
        }
        bytes = &bytes[1 + len..];
    }
    anyhow::bail!("missing jpeg frame")
}

fn gif_info(bytes: &[u8]) -> Result<ImageInfo> {
    let word = |s: &[u8]| u32::from(u16::from_le_bytes([s[0], s[1]]));
    let palette = |flags: u8| {
        if flags & 128 == 0 {
            0
        } else {
            6usize << (flags & 7)
        }
    };
    ensure!(bytes.len() >= 13);
    let (width, height) = (word(&bytes[6..]), word(&bytes[8..]));
    let area = image_pixels(width, height)?;
    let mut rest = bytes
        .get(13 + palette(bytes[10])..)
        .context("gif palette")?;
    let mut frames = 0;
    loop {
        match rest.first() {
            Some(0x3b) if frames > 0 => {
                return Ok(ImageInfo {
                    mime: "image/gif",
                    width,
                    height,
                    frames,
                });
            }
            Some(0x21) => rest = rest.get(2..).context("gif extension")?,
            Some(0x2c) if rest.len() >= 10 => {
                let (w, h) = (word(&rest[5..]), word(&rest[7..]));
                frames += 1;
                ensure!(
                    w > 0
                        && h > 0
                        && word(&rest[1..]) + w <= width
                        && word(&rest[3..]) + h <= height
                );
                ensure!(frames <= MAX_IMAGE_FRAMES && area * u64::from(frames) <= MAX_IMAGE_PIXELS);
                let data = rest.get(10 + palette(rest[9])..).context("gif data")?;
                ensure!(matches!(data, [2..=8, 1..=255, ..]), "gif image data");
                rest = &data[1..];
            }
            _ => anyhow::bail!("gif block"),
        }
        while let Some((&size, data)) = rest.split_first() {
            rest = data.get(usize::from(size)..).context("gif block size")?;
            if size == 0 {
                break;
            }
        }
    }
}

fn webp_size(bytes: &[u8]) -> Result<(u32, u32)> {
    let int = |s: &[u8]| u32::from_le_bytes([s[0], s[1], s[2], s[3]]);
    let dim = |s: &[u8]| u32::from_le_bytes([s[0], s[1], s[2], 0]) + 1;
    ensure!(int(&bytes[4..]) as usize == bytes.len() - 8);
    let mut rest = &bytes[12..];
    let mut canvas = None;
    let mut frame = None;
    while rest.len() >= 8 {
        let len = int(&rest[4..]) as usize;
        ensure!(len <= rest.len() - 8);
        let data = &rest[8..8 + len];
        let size = match &rest[..4] {
            b"VP8X" => {
                ensure!(len == 10 && canvas.is_none() && frame.is_none() && data[0] & 2 == 0);
                let (w, h) = (dim(&data[4..]), dim(&data[7..]));
                image_pixels(w, h)?;
                canvas = Some((w, h));
                None
            }
            b"ANIM" | b"ANMF" => anyhow::bail!("animated webp"),
            b"VP8L" => {
                ensure!(len > 5 && data[0] == 0x2f && data[4] & 0xe0 == 0);
                let bits = int(&data[1..]);
                Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
            }
            b"VP8 " => {
                ensure!(len > 10 && data[0] & 1 == 0 && data[3..6] == [0x9d, 1, 0x2a]);
                let bits = int(&data[6..]);
                Some((bits & 0x3fff, (bits >> 16) & 0x3fff))
            }
            _ => None,
        };
        if let Some((w, h)) = size {
            ensure!(canvas.is_none_or(|c| c == (w, h)));
            ensure!(frame.is_none(), "multiple webp frames");
            frame = Some((w, h));
        }
        rest = rest.get(8 + len + (len % 2)..).context("webp chunk")?;
    }
    ensure!(rest.is_empty(), "webp chunk");
    frame.context("missing webp frame")
}

fn png_size(bytes: &[u8]) -> Result<(u32, u32)> {
    ensure!(
        bytes.len() >= 33 && bytes[26..28] == [0, 0] && bytes[28] <= 1,
        "png header"
    );
    ensure!(
        matches!(
            (bytes[25], bytes[24]),
            (0, 1 | 2 | 4 | 8 | 16) | (3, 1 | 2 | 4 | 8) | (2 | 4 | 6, 8 | 16)
        ),
        "png color type"
    );
    let mut chunks = &bytes[33..];
    let mut has_data = false;
    loop {
        ensure!(chunks.len() >= 12, "png chunk");
        let len = u32::from_be_bytes(chunks[..4].try_into()?) as usize;
        ensure!(len <= chunks.len() - 12, "png chunk length");
        match &chunks[4..8] {
            b"acTL" | b"fcTL" | b"fdAT" => anyhow::bail!("animated png"),
            b"IHDR" => anyhow::bail!("duplicate png header"),
            b"IDAT" => has_data |= len > 0,
            b"IEND" => {
                ensure!(has_data && len == 0, "incomplete png");
                break;
            }
            _ => {}
        }
        chunks = &chunks[len + 12..];
    }
    Ok((
        u32::from_be_bytes(bytes[16..20].try_into()?),
        u32::from_be_bytes(bytes[20..24].try_into()?),
    ))
}

/// Check container structure and frame budgets without allocating pixel buffers.
/// GIF is the only supported animation and pays the full canvas cost per frame.
pub fn validate_image(bytes: &[u8]) -> Result<ImageInfo> {
    let (mime, (width, height)) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        ("image/png", png_size(bytes)?)
    } else if bytes.starts_with(&[0xff, 0xd8]) {
        ("image/jpeg", jpeg_size(&bytes[2..])?)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return gif_info(bytes);
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", webp_size(bytes)?)
    } else {
        anyhow::bail!("unsupported image")
    };
    image_pixels(width, height)?;
    Ok(ImageInfo {
        mime,
        width,
        height,
        frames: 1,
    })
}

pub fn image_mime(bytes: &[u8]) -> Result<&'static str> {
    Ok(validate_image(bytes)?.mime)
}

pub const MAX_EXPORT_COVER_BYTES: usize = 8 << 20;

pub fn validate_export_cover(bytes: &[u8], declared: Option<&str>) -> Result<ImageInfo> {
    ensure!(bytes.len() <= MAX_EXPORT_COVER_BYTES);
    let image = validate_image(bytes)?;
    ensure!(matches!(
        image.mime,
        "image/png" | "image/jpeg" | "image/webp"
    ));
    ensure!(declared.is_none_or(|mime| mime == image.mime));
    Ok(image)
}

#[test]
fn export_cover_requires_bounded_matching_raster_data() -> Result<()> {
    let webp = b"RIFF\x12\0\0\0WEBPVP8L\x06\0\0\0\x2f\0\0\0\0\0";
    assert_eq!(validate_export_cover(webp, None)?.mime, "image/webp");
    assert!(validate_export_cover(webp, Some("image/jpeg")).is_err());
    assert!(validate_export_cover(b"<svg/>", None).is_err());
    assert!(validate_export_cover(b"\x89PNG\r\n\x1a\n", None).is_err());
    let gif =
        b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0;";
    assert_eq!(validate_image(gif)?.mime, "image/gif");
    assert!(validate_export_cover(gif, None).is_err());
    let mut jpeg = b"\xff\xd8\xff\xc0\0\x0b\x08\0\x01\0\x01\x01\x01\x11\0\xff\xda\0\x08\x01\x01\0\0\x3f\0\0\xff\xd9".to_vec();
    jpeg.resize(MAX_EXPORT_COVER_BYTES, 0);
    assert_eq!(validate_export_cover(&jpeg, Some("image/jpeg"))?.width, 1);
    jpeg.push(0);
    assert!(validate_export_cover(&jpeg, None).is_err());
    Ok(())
}

pub const CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self'; font-src 'self'; style-src 'self' 'unsafe-inline'; sandbox allow-same-origin";
fn parse_url(url: &str) -> Option<(&str, &str)> {
    [
        "psreader://localhost/v3/",
        "http://psreader.localhost/v3/",
        "https://psreader.localhost/v3/",
    ]
    .iter()
    .find_map(|prefix| url.strip_prefix(prefix))?
    .split_once('/')
}

/// The only source URLs retained are those returned by the caller's
/// chapter-specific allowlist. No publisher links or styles survive.
pub fn sanitize_images(
    html: &str,
    resolve: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
) -> String {
    ammonia::Builder::default()
        .url_schemes(HashSet::from(["psreader", "http", "https", "psimg"]))
        .url_relative(ammonia::UrlRelative::PassThrough)
        .rm_generic_attributes(&["style"])
        .add_generic_attributes(&["class", "epub:type"])
        .attribute_filter(move |tag, attr, value| match (tag, attr) {
            (_, "class") => {
                let classes = value
                    .split_ascii_whitespace()
                    .filter(|v| {
                        matches!(
                            *v,
                            "quote"
                                | "blockquote"
                                | "citation"
                                | "epigraph"
                                | "caption"
                                | "img-caption"
                                | "duokan-image-des"
                                | "pic-note"
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                (!classes.is_empty()).then_some(std::borrow::Cow::Owned(classes))
            }
            (_, "epub:type") => value
                .split_ascii_whitespace()
                .any(|v| v == "epigraph")
                .then_some(std::borrow::Cow::Borrowed("epigraph")),
            ("img", "src") => resolve(value).map(std::borrow::Cow::Owned),
            (
                _,
                "src" | "href" | "srcset" | "cite" | "action" | "poster" | "background"
                | "longdesc",
            ) => None,
            _ => Some(std::borrow::Cow::Borrowed(value)),
        })
        .clean(html)
        .to_string()
}

pub fn image_index(src: &str) -> Option<usize> {
    src.strip_prefix("psimg:")?.parse().ok()
}

mod segments;
pub use segments::{ImageSlot, Segments, classified_lines, illustrated_lines};
pub fn sanitize(html: &str) -> String {
    ammonia::Builder::default()
        .url_schemes(HashSet::new())
        .url_relative(ammonia::UrlRelative::Deny)
        .rm_generic_attributes(&["style"])
        .clean(html)
        .to_string()
}
#[derive(Clone)]
pub struct Resource {
    pub mime: String,
    pub bytes: Vec<u8>,
}
pub struct Response {
    pub body: Resource,
    pub headers: [(&'static str, &'static str); 3],
}
/// Image loaders validate source bytes with `image_mime` before returning
/// a resource. The host need only check the returned media type on dispatch.
pub type Loader = Box<dyn Fn() -> Result<Resource> + Send + Sync>;
struct Session {
    lazy: HashMap<String, Loader>,
    book: String,
    resources: HashMap<String, Resource>,
}
#[derive(Default)]
struct State {
    sessions: HashMap<String, Arc<Session>>,
    denied: HashSet<String>,
}
#[derive(Default)]
pub struct ReaderHost(RwLock<State>);
fn is_font(mime: &str) -> bool {
    matches!(
        mime,
        "font/ttf" | "font/otf" | "font/woff" | "font/woff2" | "font/collection"
    )
}

fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
}
impl ReaderHost {
    pub fn open(&self, book: &str, resources: HashMap<String, Resource>) -> Result<String> {
        self.open_chapters(book, resources, None)
    }
    pub fn open_chapters(
        &self,
        book: &str,
        mut resources: HashMap<String, Resource>,
        images: Option<&str>,
    ) -> Result<String> {
        ensure!(!resources.is_empty() && !book.is_empty());
        for (key, r) in &mut resources {
            ensure!(valid(key));
            match r.mime.as_str() {
                "text/html" | "application/xhtml+xml" => {
                    let html = std::str::from_utf8(&r.bytes)?;
                    r.bytes = if let Some(token) = images {
                        let token = token.to_owned();
                        sanitize_images(html, move |src| {
                            let (t, key) = parse_url(src)?;
                            (t == token && valid(key)).then(|| src.to_string())
                        })
                    } else {
                        sanitize(html)
                    }
                    .into_bytes();
                    r.mime = "text/html".into();
                }
                mime if is_font(mime) => {}
                mime if mime.starts_with("image/") => {
                    ensure!(image_mime(&r.bytes)? == mime, "image MIME mismatch");
                }
                _ => anyhow::bail!("unsupported media"),
            }
        }
        let mut state = self.0.write().unwrap();
        ensure!(!state.denied.contains(book));
        let token = Uuid::new_v4().simple().to_string();
        state.sessions.insert(
            token.clone(),
            Arc::new(Session {
                lazy: HashMap::new(),
                book: book.into(),
                resources,
            }),
        );
        Ok(token)
    }
    pub fn open_pages(&self, book: &str, lazy: HashMap<String, Loader>) -> Result<String> {
        ensure!(!book.is_empty() && !lazy.is_empty() && lazy.keys().all(|s| valid(s)));
        let mut state = self.0.write().unwrap();
        ensure!(!state.denied.contains(book));
        let token = Uuid::new_v4().simple().to_string();
        state.sessions.insert(
            token.clone(),
            Arc::new(Session {
                book: book.into(),
                lazy,
                resources: HashMap::new(),
            }),
        );
        Ok(token)
    }
    pub fn handle(&self, url: &str) -> Result<Response> {
        let (token, key) = parse_url(url).context("invalid request")?;
        ensure!(valid(token) && valid(key));
        // Clone only the session handle. Never pin the registry lock across I/O.
        let session = self
            .0
            .read()
            .unwrap()
            .sessions
            .get(token)
            .cloned()
            .context("session unavailable")?;
        let body = if let Some(load) = session.lazy.get(key) {
            let r = load()?;
            ensure!(
                is_font(&r.mime)
                    || matches!(
                        r.mime.as_str(),
                        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
                    )
            );
            r
        } else {
            session
                .resources
                .get(key)
                .context("resource unavailable")?
                .clone()
        };
        ensure!(
            self.0
                .read()
                .unwrap()
                .sessions
                .get(token)
                .is_some_and(|current| Arc::ptr_eq(current, &session)),
            "revoked"
        );
        // The Tauri protocol adapter adds Access-Control-Allow-Origin: * once
        // for font/* responses. Duplicate CORS headers fail in WebViews.
        Ok(Response {
            body,
            headers: [
                ("Content-Security-Policy", CSP),
                ("Cache-Control", "no-store"),
                ("X-Content-Type-Options", "nosniff"),
            ],
        })
    }
    pub fn session_count(&self) -> usize {
        self.0.read().unwrap().sessions.len()
    }
    pub fn has_session(&self, token: &str) -> bool {
        self.0.read().unwrap().sessions.contains_key(token)
    }
    pub fn close(&self, token: &str) {
        self.close_many([token]);
    }
    pub fn close_many<'a>(&self, tokens: impl IntoIterator<Item = &'a str>) {
        let mut state = self.0.write().unwrap();
        let retired: Vec<_> = tokens
            .into_iter()
            .filter_map(|token| state.sessions.remove(token))
            .collect();
        // Dropping the last loader can close an archive or file.
        drop(state);
        drop(retired);
    }
    pub fn revoke_book_immediately(&self, book: &str) {
        let mut state = self.0.write().unwrap();
        state.denied.insert(book.into());
        state.sessions.retain(|_, s| s.book != book);
    }
    /// The caller must verify access under the reconciliation lock. Only new
    /// sessions are allowed through, never sessions removed during revocation.
    pub fn authorize_after_reconciliation(&self, book: &str) {
        self.0.write().unwrap().denied.remove(book);
    }
}
#[test]
fn font_cache_policy_covers_inline_and_lazy_resources() -> Result<()> {
    let host = ReaderHost::default();
    for mime in [
        "font/ttf",
        "font/otf",
        "font/woff",
        "font/woff2",
        "font/collection",
    ] {
        let body = Resource {
            mime: mime.into(),
            bytes: vec![0; 12],
        };
        let inline = host.open("font", HashMap::from([("font".into(), body.clone())]))?;
        let load: Loader = Box::new(move || Ok(body.clone()));
        let lazy = host.open_pages("font", HashMap::from([("font".into(), load)]))?;
        for token in [inline, lazy] {
            let url = format!("http://psreader.localhost/v3/{token}/font");
            let response = host.handle(&url)?;
            assert_eq!(response.body.mime, mime);
            assert_eq!(
                response
                    .headers
                    .iter()
                    .filter(|(name, _)| *name == "Cache-Control")
                    .copied()
                    .collect::<Vec<_>>(),
                [("Cache-Control", "no-store")]
            );
            host.close(&token);
            assert!(host.handle(&url).is_err());
        }
    }
    Ok(())
}

#[test]
fn close_many_revokes_exact_tokens_including_an_in_flight_font() -> Result<()> {
    let host = Arc::new(ReaderHost::default());
    let (entered, wait) = std::sync::mpsc::channel();
    let (release, resume) = std::sync::mpsc::channel();
    let resume = std::sync::Mutex::new(resume);
    let load: Loader = Box::new(move || {
        entered.send(())?;
        resume
            .lock()
            .unwrap()
            .recv_timeout(std::time::Duration::from_secs(5))?;
        Ok(Resource {
            mime: "font/ttf".into(),
            bytes: vec![0; 12],
        })
    });
    let a = host.open_pages("a", HashMap::from([("font".into(), load)]))?;
    let resources = HashMap::from([(
        "publisher_font".into(),
        Resource {
            mime: "font/ttf".into(),
            bytes: vec![0; 12],
        },
    )]);
    let b = host.open("b", resources.clone())?;
    let c = host.open("c", resources)?;
    let url = format!("psreader://localhost/v3/{a}/font");
    let reader = host.clone();
    let worker = std::thread::spawn(move || reader.handle(&url));
    wait.recv_timeout(std::time::Duration::from_secs(5))?;
    host.close_many([a.as_str(), b.as_str()]);
    assert!(!host.has_session(&a) && !host.has_session(&b));
    let live = host.handle(&format!("psreader://localhost/v3/{c}/publisher_font"))?;
    assert!(live.headers.contains(&("Cache-Control", "no-store")));
    release.send(())?;
    assert!(worker.join().unwrap().is_err());
    Ok(())
}

#[test]
fn protocol() {
    let host = ReaderHost::default();
    let res = |mime: &str| {
        HashMap::from([(
            "page".into(),
            Resource {
                mime: mime.into(),
                bytes: b"<script>evil()</script><p onclick='bad()'>safe</p>".to_vec(),
            },
        )])
    };
    for mime in ["image/svg+xml", "text/javascript", "text/html\r\nX: a"] {
        assert!(host.open("a", res(mime)).is_err());
    }
    let t = host.open("a", res("text/html")).unwrap();
    let url = format!("psreader://localhost/v3/{t}/page");
    assert!(host.handle(&url.replace(&t, "bad")).is_err());
    assert!(host.handle(&format!("{url}/..")).is_err());
    let resp = host.handle(&url).unwrap();
    assert!(resp.headers.contains(&("Cache-Control", "no-store")));
    assert_eq!(resp.body.bytes, b"<p>safe</p>");
    assert!(resp.headers[0].1.contains("script-src 'none'"));
    host.revoke_book_immediately("a");
    assert!(host.handle(&url).is_err());
    assert!(host.open("a", res("text/html")).is_err());
    host.authorize_after_reconciliation("a");
    assert!(host.open("a", res("text/html")).is_ok());
    assert!(host.handle(&url).is_err());
}

#[test]
fn revoke_while_read_is_in_flight_discards_response() -> Result<()> {
    let host = Arc::new(ReaderHost::default());
    let (send, recv) = std::sync::mpsc::channel();
    let (finish, wait) = std::sync::mpsc::channel();
    let wait = std::sync::Mutex::new(wait);
    let load: Loader = Box::new(move || {
        send.send(())?;
        wait.lock()
            .unwrap()
            .recv_timeout(std::time::Duration::from_secs(3))?;
        Ok(Resource {
            mime: "image/png".into(),
            bytes: vec![1],
        })
    });
    let token = host.open_pages("book", HashMap::from([("a".into(), load)]))?;
    let reader = host.clone();
    let worker =
        std::thread::spawn(move || reader.handle(&format!("psreader://localhost/v3/{token}/a")));
    recv.recv_timeout(std::time::Duration::from_secs(3))?;
    host.revoke_book_immediately("book");
    finish.send(())?;
    assert!(worker.join().unwrap().is_err());
    Ok(())
}

#[test]
fn repeated_inline_images_keep_their_exact_positions() {
    let html = sanitize_images(
        r#"<p>left<img src="a.png" onerror="bad()">right</p><img src="https://invalid/"><img src="a.png"><p>end</p>"#,
        |s| (s == "a.png").then(|| "psimg:0".into()),
    );
    assert!(!html.contains("onerror") && !html.contains("https:"));
    assert_eq!(
        illustrated_lines(&html),
        [
            ("left".into(), None),
            ("".into(), Some(0)),
            ("right".into(), None),
            ("".into(), Some(0)),
            ("end".into(), None)
        ]
    );
}
