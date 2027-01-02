mod archive;
mod publisher_fonts;
mod publisher_layout;
mod publisher_styles;
pub use archive::repair_epub_images;
pub use archive::repair_publisher_styles;
pub use publisher_fonts::publisher_font;
mod epub_notes;
mod images;
pub use archive::{upgrade_epub, upgrade_epub_prioritized};
pub use images::glyph_mask;
mod md;
mod mobi;
mod plain;
mod restore;
pub use mobi::read_mobi_image;
pub use restore::same_spans as verify_mark_spans;
mod txt;
use anyhow::{Context, Result, bail, ensure};
use ps_db::Partition;
use ps_reader_host::MAX_IMAGE_DIMENSION;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{BufRead, BufReader, Cursor, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
pub use txt::reload_txt_encoding;

pub const MAX: u64 = 512 * 1024 * 1024;
pub const EPUB_CONTENT_VERSION: i64 = 5;
pub const EPUB_SEMANTIC_VERSION: i64 = 4;
pub const EPUB_CLASSIFIER_VERSION: i64 = images::CLASSIFIER_VERSION;

/// A missing original is recoverable. The previously published book stays readable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpubUpgrade {
    Current,
    SourceRequired,
    Upgraded,
}

const PART: u64 = 32 * 1024 * 1024;
const FILE_CHANGED: &str = "import_file_changed (file changed during import)";

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    Copy,
    Link,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ImportOptions {
    pub mode: Mode,
    /// Only explicit imports may put a removed book back on the shelf.
    pub explicit: bool,
    /// Queue search indexing in the same transaction as the new spine.
    pub defer_fts: bool,
}

fn has_visible_text(text: &str) -> bool {
    text.chars()
        .any(|c| !c.is_whitespace() && !matches!(c, '\u{200b}' | '\u{feff}' | '\u{2060}'))
}

#[derive(Default)]
struct Meta {
    title: String,
    author: String,
    description: String,
    publisher: String,
    language: String,
    isbn: String,
    cover: Option<image::DynamicImage>,
    fixed: bool,
}
struct Sink<'a> {
    db: &'a Connection,
    notes_only: bool,
    defer_fts: bool,
    compress: bool,
    id: &'a str,
    n: usize,
}

struct StagedFile {
    temp: NamedTempFile,
    relative_path: String,
}
impl<'a> Sink<'a> {
    fn new(db: &'a Connection, id: &'a str) -> Result<Self> {
        Self::new_with_fts(db, id, false)
    }

    fn new_with_fts(db: &'a Connection, id: &'a str, defer_fts: bool) -> Result<Self> {
        Ok(Self {
            db,
            notes_only: false,
            compress: db.query_row(
                "SELECT format IN ('TXT','MD','EPUB','FIXED_EPUB') FROM local_books WHERE id=?",
                [id],
                |r| r.get(0),
            )?,
            defer_fts,
            id,
            n: 0,
        })
    }

    fn chapter(
        &mut self,
        key: &str,
        title: &str,
        html: &str,
        lines: &[String],
        comic: bool,
    ) -> Result<()> {
        let clean = ps_reader_host::sanitize_images(html, |_| None);
        self.insert_clean(
            key,
            ps_db::title_metadata(title, self.n, "filename"),
            &clean,
            lines,
            comic,
        )
    }

    fn insert_clean(
        &mut self,
        key: &str,
        meta: serde_json::Value,
        clean: &str,
        lines: &[String],
        comic: bool,
    ) -> Result<()> {
        ensure!(self.n < 100000);
        let digest = format!("{:x}", Sha256::digest(clean));
        let spine = format!("{}-{}", self.id, self.n);
        let title = meta["navigationTitle"].as_str().context("chapter title")?;
        self.db
            .prepare_cached(
                "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,stable_chapter_key,
                 fts_rowid,html,paragraphs_json,content_digest,title_meta_json)
                 VALUES(?1,?2,?3,?4,?5,?6,?6,?3+1,?7,?8,?9,?10)",
            )?
            .execute(params![
                spine,
                self.id,
                self.n,
                if comic { "comic_page" } else { "chapter" },
                title,
                key,
                (!self.compress).then_some(clean),
                (!self.compress)
                    .then(|| serde_json::to_string(lines))
                    .transpose()?,
                digest,
                meta.to_string(),
            ])?;
        if self.compress {
            ps_db::content::write_chapter_content(self.db, &spine, lines, Some(clean))?;
        }
        if !self.defer_fts {
            // Empty comic pages have a spine entry but no searchable paragraphs.
            for (paragraph, line) in lines.iter().enumerate() {
                if comic && line.trim().is_empty() {
                    continue;
                }
                ps_db::index_line(self.db, self.id, self.n, paragraph, line)?;
            }
        }
        self.n += 1;
        Ok(())
    }
    fn plain_html(lines: &[String]) -> String {
        let mut html = String::new();
        for line in lines {
            html.push_str("<p>");
            html.push_str(
                &line
                    .replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;"),
            );
            html.push_str("</p>");
        }
        html
    }
    fn plain(&mut self, title: &str, lines: &[String]) -> Result<()> {
        if self.notes_only {
            self.n += 1;
            return Ok(());
        }
        let html = Self::plain_html(lines);
        self.insert_clean(
            &format!("ch-{}", self.n),
            plain::metadata(title, lines, self.n),
            &html,
            lines,
            false,
        )
    }
}
// Big5 and Shift-JIS byte pairs can also be legal GB18030. Prefer a clean
// decode, then use common prose, punctuation and kana to break ties. GB18030
// remains the default for ambiguous samples (and covers GBK).
fn prose_score(text: &str, reward_kana: bool) -> i32 {
    let mut score = 0;
    for c in text.chars().filter(|c| !c.is_ascii()) {
        score += match c {
            '\u{fffd}' => -100,
            '\u{e000}'..='\u{f8ff}' => -10,
            '\u{ff61}'..='\u{ff9f}' => -1,
            '。' | '，' | '、' | '！' | '？' | '「' | '」' | '《' | '》' | '：' | '　' => {
                5
            }
            'ぁ'..='ん' | 'ァ'..='ヶ' if reward_kana => 4,
            'ぁ'..='ん' | 'ァ'..='ヶ' => 1,
            '第' | '章' | '卷' | '回' | '節' | '节' | '幕' | '序' | '楔' | '尾' | '番' => {
                8
            }
            '一' | '二' | '三' | '十' | '的' | '是' | '了' | '在' | '我' | '你' | '他' | '她'
            | '有' | '不' | '人' | '这' | '這' | '個' | '个' | '就' | '也' | '好' | '和' | '来'
            | '來' | '到' | '說' | '说' | '中' | '文' | '日' | '本' | '語' | '天' | '大' | '小'
            | '时' | '時' | '子' | '上' | '下' | '然' | '看' | '着' | '裡' | '里' | '們' | '们'
            | '會' | '会' | '得' | '為' | '为' | '能' | '都' => 4,
            '\u{3400}'..='\u{9fff}' | '\u{20000}'..='\u{323af}' => 1,
            _ => 0,
        }
    }
    score
}

fn detect_encoding(b: &[u8], complete: bool) -> &'static encoding_rs::Encoding {
    // Archive markup can contain long runs of tags. Keep its original probe.
    if let Some((enc, _)) = encoding_rs::Encoding::for_bom(b) {
        return enc;
    }
    if let Some(enc) = nul_encoding(b) {
        return enc;
    }
    if valid_utf8(b, complete) {
        return encoding_rs::UTF_8;
    }
    legacy_encoding(b, complete).0
}

fn nul_encoding(b: &[u8]) -> Option<&'static encoding_rs::Encoding> {
    use encoding_rs::{UTF_16BE, UTF_16LE};
    for (offset, enc) in [(0, UTF_16BE), (1, UTF_16LE)] {
        if b.iter()
            .skip(offset)
            .step_by(2)
            .filter(|&&v| v == 0)
            .count()
            > b.len() / 6
        {
            return Some(enc);
        }
    }
    None
}

fn valid_utf8(b: &[u8], complete: bool) -> bool {
    !std::str::from_utf8(b).is_err_and(|e| complete || e.error_len().is_some())
}

fn legacy_encoding(b: &[u8], complete: bool) -> (&'static encoding_rs::Encoding, i32, bool) {
    use encoding_rs::{BIG5, GB18030, SHIFT_JIS};
    let mut best = GB18030;
    let mut best_score = (false, i32::MIN);
    let mut confidence = 0;
    let mut clean = false;
    let mut sample = String::with_capacity(b.len() * 4 + 16);
    for enc in [GB18030, BIG5, SHIFT_JIS] {
        sample.clear();
        let mut decoder = enc.new_decoder_without_bom_handling();
        // Do not count a multibyte character cut by the sample boundary as a
        // decoding error. The full file is decoded separately from byte zero.
        let (_, _, errors) = decoder.decode_to_string(b, &mut sample, complete);
        let score = (!errors, prose_score(&sample, true));
        if score > best_score {
            best = enc;
            best_score = score;
            confidence = score.1;
            clean = !errors && !sample.chars().any(txt::invalid_text_char);
            if clean {
                // A pair of arbitrary bytes can score as one Han character.
                // Protect that baseline and give predominantly ASCII text
                // extra weight only when comparing against UTF-16.
                let pairs = b.len() / 2;
                let ascii = sample.bytes().filter(u8::is_ascii).count();
                let credit = if ascii * 3 >= b.len() * 2 {
                    ascii
                } else {
                    ascii / 2
                };
                confidence = confidence.max(pairs as i32) + credit as i32;
            }
        }
    }
    (best, confidence, clean)
}

fn text_reader<'a>(
    file: &'a mut File,
    encoding: Option<&'static encoding_rs::Encoding>,
) -> Result<impl BufRead + 'a> {
    let mut buf = [0; 65536];
    let mut remaining = file.metadata()?.len();
    let enc = loop {
        if let Some(forced) = encoding {
            break forced;
        }
        let n = remaining.min(buf.len() as u64) as usize;
        let sample = &mut buf[..n];
        file.read_exact(sample)?;
        if n as u64 == remaining || !sample.is_ascii() || sample.contains(&0) {
            break txt::detect_encoding(sample, remaining);
        }
        remaining -= n as u64;
    };
    file.rewind()?;
    let decoder = encoding_rs_io::DecodeReaderBytesBuilder::new()
        .encoding(Some(enc))
        .strip_bom(true)
        .build(file);
    Ok(BufReader::new(decoder))
}

fn text(
    file: &mut File,
    sink: &mut Sink,
    encoding: Option<&'static encoding_rs::Encoding>,
    layout: Option<&[(usize, usize, String)]>,
    md: bool,
) -> Result<Meta> {
    let mut reader = text_reader(file, encoding)?;
    if let Some(layout) = layout {
        let mut chapters = plain::TxtChapters::new(reader);
        for (index, (ordinal, count, key)) in layout.iter().enumerate() {
            ensure!(*ordinal == index && *count > 0, "invalid TXT layout");
            let (title, lines) = chapters.chapter(*count)?;
            let html = Sink::plain_html(&lines);
            sink.insert_clean(
                key,
                plain::metadata(&title, &lines, sink.n),
                &html,
                &lines,
                false,
            )?;
        }
        chapters.finish()?;
        return Ok(Meta::default());
    }
    plain::parse(&mut reader, sink, md)
}

// Decode before committing to a candidate. A bad optional picture must not
// discard the book, and a plausible file signature alone isn't enough.
fn decode_raster(bytes: Vec<u8>) -> Result<image::DynamicImage> {
    decode_raster_as(bytes, None)
}

fn decode_raster_as(
    bytes: Vec<u8>,
    declared: Option<image::ImageFormat>,
) -> Result<image::DynamicImage> {
    use image::ImageDecoder;
    let info = ps_reader_host::validate_image(&bytes)?;
    let format =
        image::ImageFormat::from_mime_type(info.mime).context("unsupported image codec")?;
    ensure!(
        declared.is_none_or(|expected| expected == format),
        "image MIME mismatch"
    );
    let mut r = image::ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(128 << 20);
    r.limits(limits.clone());
    let mut decoder = r.into_decoder()?;
    ensure!(
        decoder.dimensions() == (info.width, info.height),
        "image dimensions"
    );
    limits.reserve(decoder.total_bytes())?;
    decoder.set_limits(limits)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(decoder)?;
    img.apply_orientation(orientation);
    Ok(img)
}

fn decode_cover(bytes: Vec<u8>) -> Result<image::DynamicImage> {
    check_cover(decode_raster(bytes)?)
}

fn check_cover(img: image::DynamicImage) -> Result<image::DynamicImage> {
    ensure!(thumbnail_height(&img, 480) <= 8192);
    Ok(img)
}

fn thumbnail_height(img: &image::DynamicImage, width: u32) -> u32 {
    // Round the source aspect ratio independently for each variant.
    ((width * img.height() + img.width() / 2) / img.width()).max(1)
}

fn cover(
    img: image::DynamicImage,
    dir: &Path,
    id: &str,
    restore_suffix: Option<&str>,
) -> Result<Vec<(StagedFile, u32, u32)>> {
    let mut staged = Vec::with_capacity(2);
    for w in [240u32, 480] {
        let h = thumbnail_height(&img, w);
        let name = restore_suffix.map_or_else(
            || format!("covers/{id}-{w}.png"),
            |suffix| format!("covers/{id}-{w}-{suffix}.png"),
        );
        let mut tmp = NamedTempFile::new_in(dir.join("covers"))?;
        img.resize_exact(w, h, image::imageops::FilterType::Triangle)
            .write_to(&mut tmp, image::ImageFormat::Png)?;
        staged.push((
            StagedFile {
                temp: tmp,
                relative_path: name,
            },
            w,
            h,
        ));
    }
    Ok(staged)
}

fn managed_paths(tx: &Connection, dir: &Path, id: &str) -> Result<Vec<String>> {
    let mut paths = tx
        .prepare(
            "SELECT relative_path FROM pending_unlinks
             WHERE book_id=? AND (relative_path LIKE 'originals/%' OR relative_path LIKE 'covers/%')
             UNION SELECT relative_path FROM assets
             WHERE book_id=? AND relative_path LIKE 'originals/%'
             UNION SELECT relative_path FROM cover_variants WHERE book_id=?",
        )?
        .query_map(params![id, id, id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (directory, prefix, suffix) in [
        ("covers", format!("{id}-"), ".png"),
        ("originals", format!("{id}."), ""),
    ] {
        let folder = dir.join(directory);
        if !folder.is_dir() {
            continue;
        }
        for entry in fs::read_dir(&folder)? {
            let path = entry?.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if path.is_file() && name.starts_with(&prefix) && name.ends_with(suffix) {
                let relative = format!("{directory}/{name}");
                if !paths.contains(&relative) {
                    paths.push(relative);
                }
            }
        }
    }
    Ok(paths)
}

fn persist_staged_files(dir: &Path, staged: Vec<StagedFile>) -> Result<Vec<PathBuf>> {
    let mut persisted = Vec::with_capacity(staged.len());
    for StagedFile {
        temp,
        relative_path,
    } in staged
    {
        let path = dir.join(relative_path);
        match temp.persist(&path) {
            Ok(_) => persisted.push(path),
            Err(error) => {
                for path in &persisted {
                    let _ = fs::remove_file(path);
                }
                return Err(error.error.into());
            }
        }
    }
    Ok(persisted)
}

fn remove_persisted_files(paths: &[PathBuf]) {
    for path in paths {
        let _ = fs::remove_file(path);
    }
}

fn unlink_superseded_files(
    dir: &Path,
    superseded: &[String],
    retained: Option<&Path>,
) -> Result<()> {
    for relative in superseded {
        let path = dir.join(relative);
        let keep = retained.is_some_and(|input| {
            path == input || path.canonicalize().is_ok_and(|resolved| resolved == input)
        });
        if keep {
            continue;
        }
        if path.try_exists()? {
            ensure!(path.is_file(), "generated asset is not a file");
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

pub fn import(p: &mut Partition, path: &Path, mode: Mode) -> Result<String> {
    import_with_options(
        p,
        path,
        ImportOptions {
            mode,
            explicit: true,
            defer_fts: false,
        },
    )?
    .context("not imported")
}

/// Directory watchers, backups and cloud downloads are not user requests
/// to put a previously removed title back on the shelf.
pub fn import_background(p: &mut Partition, path: &Path, mode: Mode) -> Result<Option<String>> {
    import_with_options(
        p,
        path,
        ImportOptions {
            mode,
            explicit: false,
            defer_fts: false,
        },
    )
}

pub fn import_with_options(
    p: &mut Partition,
    path: &Path,
    options: ImportOptions,
) -> Result<Option<String>> {
    let ImportOptions {
        mode,
        explicit,
        defer_fts,
    } = options;
    ensure!(p.scope == "device" && !path.is_symlink() && path.is_file());
    let path = path.canonicalize()?;
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_uppercase();
    let mut input = File::open(&path)?;
    let metadata = input.metadata()?;
    let file_size = metadata.len();
    let before = modified_ns(&metadata)?;
    ensure!(file_size > 0, "import_empty_file");
    ensure!(file_size <= MAX, "import_file_too_large");
    let format = sniff_format(&mut input, &extension)?;
    input.rewind()?;
    let mut copy = if mode == Mode::Copy {
        Some(NamedTempFile::new_in(p.dir.join("originals"))?)
    } else {
        None
    };
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ensure!(size <= file_size, FILE_CHANGED);
        hash.update(&buf[..n]);
        if let Some(f) = &mut copy {
            f.write_all(&buf[..n])?;
        }
    }
    ensure!(size == file_size, FILE_CHANGED);
    check_source(&path, size, before)?;
    let mut id = format!("{:x}", hash.finalize());
    let identity = format!("sha256:{id}:{size}");

    // Purges may remove rows. Flush both the content ID and any older local
    // ID before taking the transaction's snapshot of the book.
    p.flush_purge_for_book(&id)?;
    let alternate =
        p.db.query_row(
            "SELECT id FROM local_books WHERE stable_identity=? AND id<>?",
            params![identity, id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(found) = alternate {
        p.flush_purge_for_book(&found)?;
    }
    let lookup = |db: &Connection| {
        db.query_row(
            "SELECT id,availability,local_file_released FROM local_books WHERE stable_identity=?",
            [&identity],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()
    };
    let existing = lookup(&p.db)?;
    let prepared = if format == "EPUB" {
        let ready = existing
            .as_ref()
            .is_some_and(|(_, status, released)| status == "ready" && !released);
        let file = copy.as_mut().map_or(&mut input, |tmp| tmp.as_file_mut());
        // Re-extract the source layout. Passing the old sink here would replace
        // the parsed paragraphs with their legacy counterparts before reflow.
        Some(archive::prepare(file, !ready, None)?)
    } else {
        None
    };
    let tx = p.db.transaction()?;
    ensure!(lookup(&tx)? == existing, "import state changed");
    let book = existing.as_ref().map(|(key, _, _)| key).unwrap_or(&id);
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=?)",
        [book],
        |r| r.get::<_, bool>(0),
    )? {
        if !explicit {
            return Ok(None);
        }
        tx.execute(
            "UPDATE preferences SET value_json='false',revision=revision+1 WHERE scope_key='device'
            AND target_kind='book' AND target_id=? AND key='shelf.removed'",
            [book],
        )?;
    }
    let restoring = existing.is_some();
    let restore_suffix = restoring.then(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("restore-{}-{nanos}", std::process::id())
    });
    let mut superseded = Vec::new();
    let retained = (mode == Mode::Link).then_some(path.clone());
    let mut restore_layout = None;
    let mut prior_marks = Vec::new();
    if let Some((found, status, released)) = existing {
        if status != "missing" && !released {
            if status == "ready" && format == "EPUB" {
                // A matching source can still have stale semantics or a missing catalog.
                // Let the shared plan decide what to refresh without forcing reflow.
                prepared
                    .context("missing EPUB")?
                    .publish_upgrade(&tx, &found, None, false)?;
                check_source(&path, size, before)?;
            } else if status == "ready" && format == "MD" {
                let file = copy.as_mut().map_or(&mut input, |tmp| tmp.as_file_mut());
                file.rewind()?;
                let mut sink = Sink::new(&tx, &found)?;
                sink.notes_only = true;
                tx.execute("DELETE FROM epub_notes WHERE book_id=?", [&found])?;
                text(file, &mut sink, None, None, true)?;
            }
            tx.commit()?;
            return Ok(Some(found));
        }
        ensure!(ps_db::safe_key(&found));
        id = found;
        superseded = managed_paths(&tx, &p.dir, &id)?;
        if matches!(format.as_str(), "EPUB" | "MOBI" | "AZW3" | "MD") {
            prior_marks = restore::before_rebuild(&tx, &id)?;
        }
        if format == "TXT" {
            let layout = txt::chapter_layout(&tx, &id)?;
            if !layout.is_empty() {
                restore_layout = Some(layout);
            }
        }
        tx.execute("DELETE FROM cover_variants WHERE book_id=?", [&id])?;
        // The spine FK cascades through fts_map into the contentless index.
        ps_db::clear_epub_semantics(&tx, &id)?;
        tx.execute("DELETE FROM spine_items WHERE book_id=?", [&id])?;
        // A missing book may still have its previous binding and source row.
        // Rebuild those in the same transaction without touching reader data.
        tx.execute("DELETE FROM file_bindings WHERE book_id=?", [&id])?;
        tx.execute(
            "DELETE FROM assets WHERE id=?1 AND book_id=?1 AND kind='source_book'",
            [&id],
        )?;
        tx.execute(
            "UPDATE local_books SET availability='ready',local_file_released=0,
             storage_mode=?,file_size_bytes=? WHERE id=?",
            params![if mode == Mode::Copy { "copy" } else { "link" }, size, id],
        )?;
    }
    let file = if let Some(ref mut tmp) = copy {
        tmp.as_file_mut()
    } else {
        &mut input
    };
    file.rewind()?;
    let stem = path.file_stem().context("filename")?.to_string_lossy();
    if !restoring {
        tx.execute("INSERT INTO local_books(id,source_kind,stable_identity,title,format,storage_mode,file_size_bytes,created_at,imported_at) VALUES(?,'local',?,?,?,?,?,unixepoch()*1000,unixepoch()*1000)",params![id,identity,stem,format,if mode==Mode::Copy{"copy"}else{"link"},size])?;
    }
    let mut sink = Sink::new_with_fts(&tx, &id, defer_fts)?;
    let mut meta = match format.as_str() {
        "TXT" if restoring => {
            let saved: Option<String> = tx.query_row(
                "SELECT txt_encoding FROM local_books WHERE id=?",
                [&id],
                |row| row.get(0),
            )?;
            text(
                file,
                &mut sink,
                txt::encoding(saved.as_deref().unwrap_or("auto"))?,
                restore_layout.as_deref(),
                false,
            )?
        }
        "TXT" | "MD" => text(file, &mut sink, None, None, format == "MD")?,
        "MOBI" | "AZW3" => mobi::parse(file, &mut sink)?,
        "EPUB" => prepared
            .context("missing EPUB")?
            .insert_versioned(&mut sink)?,
        _ => archive::pages(file, &mut sink)?,
    };
    ensure!(sink.n > 0, "import_no_readable_content (no chapters)");
    restore::reanchor(&tx, &id, prior_marks)?;
    ps_db::reattach_reading_data(&tx, &id)?;
    if meta.cover.is_none() {
        for ext in ["jpg", "jpeg", "png", "webp", "gif"] {
            let candidate = path.with_extension(ext);
            if candidate.is_file() && !candidate.is_symlink() && candidate.metadata()?.len() <= PART
            {
                meta.cover = fs::read(candidate).ok().and_then(|b| decode_cover(b).ok());
                if meta.cover.is_some() {
                    break;
                }
            }
        }
    }
    let has_cover = meta.cover.is_some();
    let mut staged = Vec::new();
    if let Some(img) = meta.cover {
        for (file, width, height) in cover(img, &p.dir, &id, restore_suffix.as_deref())? {
            tx.execute(
                "INSERT INTO cover_variants VALUES(?,?,?,?)",
                params![id, width, height, file.relative_path],
            )?;
            staged.push(file);
        }
    }
    if !restoring {
        tx.execute("UPDATE local_books SET title=coalesce(nullif(?,''),title),author=?,description=?,publisher=?,language=?,isbn=?,cover_asset_id=CASE WHEN ? THEN id END,format=CASE WHEN ? THEN 'FIXED_EPUB' ELSE format END WHERE id=?",params![meta.title,meta.author,meta.description,meta.publisher,meta.language,meta.isbn,has_cover,meta.fixed,id])?;
    }
    check_source(&path, size, before)?;
    let uri = if let Some(tmp) = copy {
        let rel = restore_suffix.as_ref().map_or_else(
            || format!("originals/{id}.{format}"),
            |suffix| format!("originals/{id}.{suffix}.{format}"),
        );
        staged.push(StagedFile {
            temp: tmp,
            relative_path: rel.clone(),
        });
        tx.execute("INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state) VALUES(?1,?1,'source_book',?2,?3,?4,'application/octet-stream','ready')",params![id,rel,size,identity])?;
        rel
    } else {
        path.to_str().context("path encoding")?.to_owned()
    };
    tx.execute(
        "INSERT INTO file_bindings(book_id,uri,fingerprint,modified_ns) VALUES(?,?,?,?)",
        params![id, uri, identity, before],
    )?;
    if defer_fts {
        tx.execute(
            "INSERT OR REPLACE INTO pending_fts_index(book_id,queued_at,next_ordinal)
             VALUES(?1,unixepoch()*1000,0)",
            [&id],
        )?;
    } else if restoring {
        // An inline rebuild supersedes any incomplete background pass.
        tx.execute("DELETE FROM pending_fts_index WHERE book_id=?", [&id])?;
    }
    drop(input);
    let persisted = persist_staged_files(&p.dir, staged)?;
    if let Err(error) = tx.commit() {
        remove_persisted_files(&persisted);
        return Err(error.into());
    }
    unlink_superseded_files(&p.dir, &superseded, retained.as_deref())?;
    Ok(Some(id))
}

fn modified_ns(metadata: &fs::Metadata) -> Result<i64> {
    Ok(metadata
        .modified()?
        .duration_since(UNIX_EPOCH)?
        .as_nanos()
        .try_into()?)
}

fn check_source(path: &Path, size: u64, before: i64) -> Result<()> {
    let current = path.metadata().context(FILE_CHANGED)?;
    ensure!(
        current.len() == size && modified_ns(&current)? == before,
        FILE_CHANGED
    );
    Ok(())
}

fn text_sniff(bytes: &[u8], size: u64) -> bool {
    let complete = bytes.len() as u64 == size;
    let enc = txt::detect_encoding(bytes, size);
    if bytes.is_empty()
        || bytes.contains(&0) && enc != encoding_rs::UTF_16LE && enc != encoding_rs::UTF_16BE
    {
        return false;
    }
    let mut decoded = String::with_capacity(bytes.len() * 4 + 16);
    let (_, _, errors) = enc
        .new_decoder()
        .decode_to_string(bytes, &mut decoded, complete);
    if errors {
        return false;
    }
    let total = decoded.chars().count().max(1);
    let controls = decoded
        .chars()
        .filter(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{feff}'))
        .count();
    controls * 20 < total
}

fn sniff_format(file: &mut File, extension: &str) -> Result<String> {
    file.rewind()?;
    let size = file.metadata()?.len();
    let mut bytes = vec![0; size.min(1024 * 1024) as usize];
    file.read_exact(&mut bytes)?;
    ensure!(!bytes.is_empty(), "import_empty_file");
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        file.rewind()?;
        let mut archive = zip::ZipArchive::new(file).context("import_corrupt_archive")?;
        ensure!(archive.len() <= archive::MAX_ENTRIES);
        let mut has_images = false;
        let mut has_package = false;
        let mut mimetype = None;
        for key in archive.file_names() {
            let name = archive::strip_prefix(key)
                .replace('\\', "/")
                .to_ascii_lowercase();
            if name == "meta-inf/container.xml" || archive::root_opf(&name) {
                has_package = true;
                break;
            }
            if name == "mimetype" {
                mimetype = Some(key.to_owned());
            }
            if archive::raster(&name) {
                has_images = true;
            }
        }
        let mut mime = Vec::new();
        if !has_package && let Some(key) = mimetype {
            archive.by_name(&key)?.take(128).read_to_end(&mut mime)?;
        }
        return Ok(
            if has_package || mime.trim_ascii() == b"application/epub+zip" {
                "EPUB"
            } else if has_images && extension != "ZIP" {
                "CBZ"
            } else {
                "ZIP"
            }
            .into(),
        );
    }
    if bytes.len() >= 68 && &bytes[60..68] == b"BOOKMOBI" {
        return Ok(if extension == "AZW3" { "AZW3" } else { "MOBI" }.into());
    }
    // Check both binary formats before trusting a text extension. A damaged
    // byte in a labelled text file can still be corrected on manual reload.
    ensure!(
        matches!(extension, "TXT" | "MD" | "MARKDOWN") || text_sniff(&bytes, size),
        "import_unsupported_format"
    );
    Ok(if matches!(extension, "MD" | "MARKDOWN") {
        "MD"
    } else {
        "TXT"
    }
    .into())
}

pub const MAX_SCAN_DEPTH: usize = 16;
pub const MAX_SCAN_FILES: usize = 5_000;

#[derive(Debug, Clone)]
pub struct DiscoveredBookFile {
    pub path: PathBuf,
    pub name: String,
    /// Relative to the originating folder, with '/' separators, or the basename of a direct drop.
    pub relative_path: String,
    pub top_subfolder: Option<String>,
    pub size_bytes: u64,
    pub modified_ns: i64,
    pub already_imported: bool,
}

#[derive(Debug, Default)]
pub struct FolderDiscovery {
    pub root: PathBuf,
    pub files: Vec<DiscoveredBookFile>,
    pub skipped_count: usize,
    pub truncated: bool,
    pub already_imported_count: usize,
}

pub fn is_supported_ebook_extension(ext: &str) -> bool {
    [
        "epub", "txt", "md", "markdown", "cbz", "zip", "mobi", "azw3",
    ]
    .iter()
    .any(|candidate| ext.eq_ignore_ascii_case(candidate))
}

pub fn is_ignored_dir_name(name: &str) -> bool {
    name.starts_with('.')
        || [
            "node_modules",
            "__macosx",
            "$recycle.bin",
            "system volume information",
            "lost+found",
        ]
        .iter()
        .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

fn check_cancelled(cancel: Option<&AtomicBool>) -> Result<()> {
    ensure!(
        !cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)),
        "import_cancelled"
    );
    Ok(())
}

// Compare stored URIs in the same form as canonicalize(), even when the
// file has disappeared and can no longer be resolved on disk.
#[cfg(windows)]
fn binding_uri(uri: &str) -> String {
    let path = uri.replace('/', r"\");
    if path.starts_with(r"\\?\") || path.starts_with(r"\\.\") || !Path::new(&path).is_absolute() {
        return path;
    }
    if let Some(share) = path.strip_prefix(r"\\") {
        format!(r"\\?\UNC\{share}")
    } else {
        format!(r"\\?\{path}")
    }
}

#[cfg(not(windows))]
fn binding_uri(uri: &str) -> String {
    uri.to_owned()
}

fn ready_bindings(p: &Partition, cancel: Option<&AtomicBool>) -> Result<HashSet<(String, i64)>> {
    ensure!(p.scope == "device");
    check_cancelled(cancel)?;
    let mut ready = HashSet::new();
    let mut bindings = p.db.prepare(
        "SELECT uri,modified_ns FROM file_bindings WHERE status='ready' AND modified_ns IS NOT NULL",
    )?;
    let mut rows = bindings.query([])?;
    while let Some(row) = rows.next()? {
        check_cancelled(cancel)?;
        ready.insert((binding_uri(row.get_ref(0)?.as_str()?), row.get(1)?));
    }
    Ok(ready)
}

pub fn discover_folder(
    p: &Partition,
    root: &Path,
    cancel: Option<&AtomicBool>,
    on_progress: impl FnMut(usize, usize),
) -> Result<FolderDiscovery> {
    let mut scan = Discovery::new(ready_bindings(p, cancel)?, cancel, on_progress);
    let input = root.symlink_metadata()?;
    ensure!(input.is_dir() && !input.is_symlink(), "invalid scan root");
    let root = root.canonicalize()?;
    scan.walk_folder(&root)?;
    scan.result.root = root;
    scan.finish()
}

/// Expand in drop order. The first occurrence of a file supplies its relative
/// path. A mixed drop has no single root, so its root is empty. Directly
/// dropped files keep their basename and go through the picker's format sniff.
pub fn expand_dropped_paths(
    p: &Partition,
    paths: &[PathBuf],
    cancel: Option<&AtomicBool>,
    on_progress: impl FnMut(usize, usize),
) -> Result<FolderDiscovery> {
    let mut scan = Discovery::new(ready_bindings(p, cancel)?, cancel, on_progress);
    for input in paths {
        check_cancelled(cancel)?;
        let Ok(metadata) = input.symlink_metadata() else {
            scan.result.skipped_count += 1;
            continue;
        };
        if metadata.is_symlink() || !(metadata.is_dir() || metadata.is_file()) {
            scan.result.skipped_count += 1;
            continue;
        }
        let Ok(path) = input.canonicalize() else {
            scan.result.skipped_count += 1;
            continue;
        };
        if metadata.is_dir() {
            if path
                .file_name()
                .is_some_and(|name| is_ignored_dir_name(&name.to_string_lossy()))
            {
                continue;
            }
            scan.walk_folder(&path)?;
            if paths.len() == 1 {
                scan.result.root = path;
            }
        } else {
            scan.add_file(path, &metadata, None)?;
        }
        if scan.result.truncated {
            break;
        }
    }
    scan.finish()
}

struct Discovery<'a, F> {
    result: FolderDiscovery,
    ready: HashSet<(String, i64)>,
    seen_files: HashSet<PathBuf>,
    visited_dirs: HashMap<PathBuf, usize>,
    cancel: Option<&'a AtomicBool>,
    on_progress: F,
    last_progress: Option<(usize, usize)>,
}

impl<'a, F: FnMut(usize, usize)> Discovery<'a, F> {
    fn new(ready: HashSet<(String, i64)>, cancel: Option<&'a AtomicBool>, on_progress: F) -> Self {
        Self {
            result: FolderDiscovery::default(),
            ready,
            seen_files: HashSet::new(),
            visited_dirs: HashMap::new(),
            cancel,
            on_progress,
            last_progress: None,
        }
    }

    fn add_file(
        &mut self,
        path: PathBuf,
        metadata: &fs::Metadata,
        root: Option<&Path>,
    ) -> Result<()> {
        let result = &mut self.result;
        let (Some(uri), Ok(stamp)) = (path.to_str(), modified_ns(metadata)) else {
            result.skipped_count += 1;
            return Ok(());
        };
        if !metadata.is_file() || metadata.len() == 0 {
            result.skipped_count += 1;
            return Ok(());
        }
        if !self.seen_files.insert(path.clone()) {
            return Ok(());
        }
        if result.files.len() >= MAX_SCAN_FILES {
            result.truncated = true;
            return Ok(());
        }
        let already_imported = self.ready.contains(&(binding_uri(uri), stamp));
        let name = path
            .file_name()
            .context("filename")?
            .to_string_lossy()
            .into_owned();
        let relative_path = if let Some(root) = root {
            let relative = path.strip_prefix(root)?.to_string_lossy();
            if cfg!(windows) {
                relative.replace('\\', "/")
            } else {
                relative.into_owned()
            }
        } else {
            name.clone()
        };
        let top_subfolder = relative_path
            .split_once('/')
            .map(|(first, _)| first.to_owned());
        result.already_imported_count += usize::from(already_imported);
        result.files.push(DiscoveredBookFile {
            path,
            name,
            relative_path,
            top_subfolder,
            size_bytes: metadata.len(),
            modified_ns: stamp,
            already_imported,
        });
        if result.files.len().is_multiple_of(16) {
            (self.on_progress)(result.files.len(), result.skipped_count);
            self.last_progress = Some((result.files.len(), result.skipped_count));
        }
        Ok(())
    }

    fn walk_folder(&mut self, root: &Path) -> Result<()> {
        let mut queue = VecDeque::from([(root.to_owned(), 0usize)]);
        while let Some((dir, depth)) = queue.pop_front() {
            check_cancelled(self.cancel)?;
            // A later drop of a nested directory can reach deeper than the
            // earlier walk. Revisit only if the remaining depth increased.
            if self
                .visited_dirs
                .get(&dir)
                .is_some_and(|&seen| seen <= depth)
            {
                continue;
            }
            self.visited_dirs.insert(dir.clone(), depth);
            let Ok(children) = fs::read_dir(&dir) else {
                self.result.skipped_count += 1;
                continue;
            };
            let mut entries = Vec::new();
            for child in children {
                check_cancelled(self.cancel)?;
                match child {
                    Ok(entry) => entries.push(entry),
                    Err(_) => self.result.skipped_count += 1,
                }
            }
            entries.sort_by_cached_key(|entry| {
                let name = entry.file_name();
                (name.to_string_lossy().to_lowercase(), name)
            });
            for entry in entries {
                check_cancelled(self.cancel)?;
                let Ok(ft) = entry.file_type() else {
                    self.result.skipped_count += 1;
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                if ft.is_dir() {
                    if depth >= MAX_SCAN_DEPTH
                        || is_ignored_dir_name(&entry.file_name().to_string_lossy())
                    {
                        continue;
                    }
                    let Ok(child) = entry.path().canonicalize() else {
                        self.result.skipped_count += 1;
                        continue;
                    };
                    if child.starts_with(root) {
                        queue.push_back((child, depth + 1));
                    }
                    continue;
                }
                // Directory entries already have a canonical parent.
                let path = entry.path();
                if !ft.is_file()
                    || !path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(is_supported_ebook_extension)
                {
                    continue;
                }
                let Ok(metadata) = entry.metadata() else {
                    self.result.skipped_count += 1;
                    continue;
                };
                self.add_file(path, &metadata, Some(root))?;
                if self.result.truncated {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<FolderDiscovery> {
        check_cancelled(self.cancel)?;
        let result = self.result;
        if self.last_progress != Some((result.files.len(), result.skipped_count)) {
            (self.on_progress)(result.files.len(), result.skipped_count);
            check_cancelled(self.cancel)?;
        }
        Ok(result)
    }
}

pub fn scan(p: &mut Partition, root: &Path) -> Result<Vec<String>> {
    let result = scan_report(p, root, true)?;
    if result.imported.is_empty()
        && let Some((_, e)) = result.failures.into_iter().next()
    {
        return Err(e);
    }
    Ok(result.imported)
}

#[derive(Default)]
pub struct ScanReport {
    pub imported: Vec<String>,
    pub failures: Vec<(String, anyhow::Error)>,
    pub changed: bool,
}

/// Only explicit watch requests register a root.
pub fn scan_report(p: &mut Partition, root: &Path, watch: bool) -> Result<ScanReport> {
    let FolderDiscovery { root, files, .. } = discover_folder(p, root, None, |_, _| {})?;
    let mut report = ScanReport::default();
    let mut seen = HashMap::with_capacity(files.len());
    for file in &files {
        seen.insert(file.path.as_path(), None);
        if file.already_imported {
            continue;
        }
        let id = match import_with_options(
            p,
            &file.path,
            ImportOptions {
                mode: Mode::Link,
                explicit: false,
                defer_fts: false,
            },
        ) {
            Ok(Some(id)) => id,
            Ok(None) => continue,
            Err(error) => {
                report.failures.push((file.name.clone(), error));
                continue;
            }
        };
        seen.insert(file.path.as_path(), Some((id.clone(), file.modified_ns)));
        report.imported.push(id);
        report.changed = true;
    }

    // Match canonical paths, but update the exact URI stored by older clients.
    // A skipped or truncated branch alone is not evidence of deletion.
    let root_metadata = root.metadata().ok();
    let online = root_metadata.as_ref().is_some_and(fs::Metadata::is_dir);
    let unchanged: HashMap<_, _> = files
        .iter()
        .filter(|file| file.already_imported)
        .map(|file| (file.path.as_path(), file))
        .collect();
    let links =
        p.db.prepare(
            "SELECT uri,b.id,b.source_kind='local' AND b.format IN ('EPUB','FIXED_EPUB')
                    AND b.status!='taken_down' AND b.availability='ready' AND b.local_file_released=0
                    AND f.status='ready' AND f.fingerprint=b.stable_identity
             FROM file_bindings f JOIN local_books b ON b.id=f.book_id
         WHERE b.storage_mode='link' AND (f.status='ready' OR ?1)",
        )?
        .query_map([!report.imported.is_empty()], |r| Ok((r.get::<_, String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (uri, book, epub) in links {
        let normalized = binding_uri(&uri);
        let path = Path::new(&normalized);
        if !path.starts_with(&root) {
            continue;
        }
        match seen.get(path) {
            // Match normalized legacy URIs too. A timestamp certifies the file,
            // not its parser. Do not retry a failed import as an upgrade.
            Some(None) if epub && unchanged.contains_key(path) => {
                let file = unchanged[path];
                let result = (|| -> Result<EpubUpgrade> {
                    if !EpubUpgrade::needed(&p.db, &book)? {
                        return Ok(EpubUpgrade::Current);
                    }
                    let mut original = File::open(&file.path).ok();
                    EpubUpgrade::run(p, &book, original.as_mut(), None, |_| {})
                })();
                match result {
                    Ok(EpubUpgrade::Current) => {}
                    Ok(_) => report.changed = true,
                    Err(error) => report.failures.push((file.name.clone(), error)),
                }
            }
            Some(Some((id, stamp))) => {
                p.db.prepare_cached(
                    "UPDATE file_bindings SET status=CASE WHEN book_id=?1 THEN 'ready' ELSE 'changed' END,
                     modified_ns=?2 WHERE uri=?3 AND book_id=?4",
                )?.execute(params![id, stamp, uri, book])?;
            }
            None if online && matches!(path.try_exists(), Ok(false)) => {
                if epub {
                    EpubUpgrade::run(p, &book, None, None, |_| {})?;
                }
                report.changed |= p.db.execute(
                    "UPDATE file_bindings SET status='missing' WHERE book_id=? AND uri=? AND status='ready'",
                    params![book,uri],
                )? > 0;
            }
            _ => {}
        }
    }
    if watch {
        let stamp = root_metadata.as_ref().and_then(|m| modified_ns(m).ok());
        p.db.execute(
            "INSERT OR REPLACE INTO watch_roots VALUES(?,?,unixepoch()*1000)",
            params![root.to_str(), stamp.map(|ns| ns.to_string())],
        )?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_epub_refreshes_stale_semantics_or_catalog_without_reflow() -> Result<()> {
        use zip::{ZipWriter, write::SimpleFileOptions};

        let root = tempfile::tempdir()?;
        let mut p = Partition::open(root.path(), "device")?;
        let path = root.path().join("book.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        zip.start_file("book.opf", SimpleFileOptions::default())?;
        zip.write_all(
            b"<package><manifest><item id='a' href='chapter.xhtml'/></manifest>\
              <spine><itemref idref='a'/></spine></package>",
        )?;
        zip.start_file("chapter.xhtml", SimpleFileOptions::default())?;
        zip.write_all(b"<html><body><p>text</p></body></html>")?;
        zip.finish()?;

        let id = import(&mut p, &path, Mode::Link)?;
        assert!(!EpubUpgrade::needed(&p.db, &id)?);
        let generation: i64 = p.db.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=?",
            [&id],
            |r| r.get(0),
        )?;
        p.db.execute(
            "UPDATE local_books SET semantic_version=3 WHERE id=?",
            [&id],
        )?;
        assert!(EpubUpgrade::needed(&p.db, &id)?);
        ps_db::delete_reader_catalog(&p.db, &id)?;
        let locator = r#"{"chapterIndex":0,"paragraphIndex":0,"startUtf16":0,"endUtf16":4}"#;
        p.db.execute(
            "INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at)
             VALUES('mark',?,'highlight',?,'text','keep',17)",
            params![id, locator],
        )?;
        p.db.execute_batch(
            "CREATE TEMP TRIGGER no_reflow BEFORE UPDATE OF html,paragraphs_json ON spine_items
             BEGIN SELECT RAISE(ABORT,'unexpected chapter rewrite'); END;",
        )?;

        let reimport = |p: &mut Partition, expected_generation: i64| -> Result<i64> {
            assert_eq!(import(p, &path, Mode::Link)?, id);
            let state: (i64, i64, String, i64) = p.db.query_row(
                "SELECT b.semantic_version,b.semantic_generation,m.note,m.updated_at
                 FROM local_books b JOIN marks m ON m.book_id=b.id
                 WHERE b.id=? AND m.id='mark' AND m.locator_json=? AND m.quote='text'",
                params![id, locator],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            assert_eq!(
                state,
                (
                    EPUB_SEMANTIC_VERSION,
                    expected_generation,
                    "keep".to_owned(),
                    17
                )
            );
            let catalog = ps_db::read_reader_catalog(&p.db, &id)?.context("missing catalog")?;
            assert_eq!(catalog.version, 1);
            assert!(catalog.generation > 0);
            assert!(!EpubUpgrade::needed(&p.db, &id)?);
            Ok(catalog.generation)
        };
        let catalog_generation = reimport(&mut p, generation + 1)?;
        assert_eq!(reimport(&mut p, generation + 1)?, catalog_generation);

        // Recreate just the missing catalog. The existing annotation IDs stay valid.
        ps_db::delete_reader_catalog(&p.db, &id)?;
        assert!(EpubUpgrade::needed(&p.db, &id)?);
        let restored = reimport(&mut p, generation + 1)?;
        assert_eq!(reimport(&mut p, generation + 1)?, restored);
        Ok(())
    }

    #[test]
    fn comic_pages_keep_spine_positions_without_indexing_blank_text() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(root.path(), "device")?;
        p.db.execute(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('comic','local','comic','comic','CBZ',0)",
            [],
        )?;
        let mut sink = Sink::new(&p.db, "comic")?;
        sink.chapter("a", "a", "", &[], true)?;
        sink.chapter("b", "b", "", &["  ".into(), "caption".into()], true)?;
        assert_eq!(sink.n, 2);
        let indexed: (usize, usize, usize) = p.db.query_row(
            "SELECT count(*),min(ordinal),min(paragraph) FROM fts_map m JOIN spine_items s ON s.id=m.spine_id WHERE book_id='comic'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(indexed, (1, 1, 1));
        Ok(())
    }

    #[test]
    fn full_import_replaces_only_the_missing_books_index() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = Partition::open(root.path(), "device")?;
        let source = root.path().join("book.txt");
        fs::write(
            &source,
            "Chapter 1\nfirst paragraph\nChapter 2\nlast paragraph",
        )?;
        let id = import(&mut p, &source, Mode::Copy)?;
        let index = |p: &Partition| -> Result<Vec<(usize, usize, String)>> {
            let mut rows = p.db.prepare(
                "SELECT ordinal,paragraph,json_extract(coalesce(s.paragraphs_json,ps_inflate(s.paragraphs_blob)),'$['||m.paragraph||']') FROM fts_map m JOIN spine_items s ON s.id=m.spine_id WHERE book_id=? ORDER BY ordinal,paragraph",
            )?;
            Ok(rows
                .query_map([&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?)
        };
        let first = index(&p)?;
        assert_eq!(first.len(), 4);
        assert_eq!(first[3], (1, 1, "last paragraph".into()));
        p.db.execute_batch("INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at) VALUES('other','local','other','other','TXT',0);
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('other','other',0,'chapter','0',1)")?;
        ps_db::index_chapter(&p.db, "other", 0, &["keep".into()])?;
        ps_db::index_line(&p.db, &id, 0, 99, "stale")?;
        p.db.execute(
            "UPDATE local_books SET availability='missing' WHERE id=?",
            [&id],
        )?;
        assert_eq!(import(&mut p, &source, Mode::Copy)?, id);
        assert_eq!(index(&p)?, first);
        let other: String = p.db.query_row(
            "SELECT json_extract(coalesce(s.paragraphs_json,ps_inflate(s.paragraphs_blob)),'$['||m.paragraph||']') FROM fts_map m JOIN spine_items s ON s.id=m.spine_id WHERE book_id='other'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(other, "keep");
        Ok(())
    }
}
