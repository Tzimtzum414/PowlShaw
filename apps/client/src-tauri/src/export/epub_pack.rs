use super::*;
use rusqlite::{OptionalExtension, params};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{Read, Write},
};
use tempfile::TempPath;
use time::{OffsetDateTime, macros::format_description};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};
#[derive(Clone, Copy)]
pub enum Format {
    Epub,
    Txt,
}
fn guard(db: &Connection, id: &str) -> Result<()> {
    let (denied, ready): (bool, bool) = db
        .query_row(
            "SELECT status='taken_down' OR EXISTS(SELECT 1 FROM denied_local_books WHERE id=?1),
        availability='ready' AND ((source_kind='reading_book' AND enrolled=1)
        OR (source_kind IN ('local','personal_cloud') AND local_file_released=0))
        FROM local_books WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("book_not_offline")?;
    ensure!(!denied, "book_taken_down");
    ensure!(ready, "book_not_offline");
    Ok(())
}
fn xml(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            matches!(c, '\t' | '\r' | '\n') || (c >= ' ' && c != '\u{fffe}' && c != '\u{ffff}')
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
type Archive<'a> = ZipWriter<&'a mut File>;
fn put(zip: &mut Archive<'_>, path: &str, text: &str) -> Result<()> {
    zip.start_file(
        path,
        SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
    )?;
    zip.write_all(text.as_bytes())?;
    Ok(())
}
fn image(
    source: impl Read,
    id: &str,
    zip: &mut Option<Archive<'_>>,
    manifest: &mut String,
) -> Result<String> {
    let mut data = Vec::new();
    source.take((32 << 20) + 1).read_to_end(&mut data)?;
    ensure!(data.len() <= 32 << 20, "book_not_offline");
    let mime = ps_reader_host::image_mime(&data).context("book_not_offline")?;
    let ext = mime.strip_prefix("image/").context("invalid_image")?;
    let name = format!("images/{id}.{ext}");
    if let Some(z) = zip {
        z.start_file(
            format!("OEBPS/{name}"),
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )?;
        z.write_all(&data)?;
        let props = if id == "cover" {
            r#" properties="cover-image""#
        } else {
            ""
        };
        manifest.push_str(&format!(
            r#"<item id="{id}" href="{name}" media-type="{mime}"{props}/>"#
        ));
    }
    Ok(name)
}
fn page(title: &str, body: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>{title}</title></head><body>{body}</body></html>"#
    )
}
pub fn pack(db: &Connection, root: &Path, id: &str, format: Format) -> Result<TempPath> {
    guard(db, id)?;
    let local: bool = db.query_row(
        "SELECT source_kind!='reading_book' FROM local_books WHERE id=?",
        [id],
        |r| r.get(0),
    )?;
    let mut original = None;
    let (title,author,lang):(String,String,String)=db.query_row(
        "SELECT title,coalesce(author,''),coalesce(nullif(language,''),'zh') FROM local_books WHERE id=?",[id],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let mut file = temporary(
        root,
        match format {
            Format::Epub => ".epub",
            Format::Txt => ".txt",
        },
    )?;
    let mut manifest = String::new();
    let mut spine = String::new();
    let mut nav = String::new();
    let mut txt = None;
    let mut zip = match format {
        Format::Epub => {
            let mut z = ZipWriter::new(file.as_file_mut());
            z.start_file(
                "mimetype",
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )?;
            z.write_all(b"application/epub+zip")?;
            put(
                &mut z,
                "META-INF/container.xml",
                r#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            )?;
            Some(z)
        }
        Format::Txt => {
            writeln!(file, "{title}\n{author}")?;
            txt = Some(file.as_file_mut());
            None
        }
    };
    let cover:Option<String>=db.query_row("SELECT relative_path FROM assets WHERE book_id=? AND kind='cover' AND state='ready' LIMIT 1",[id],|r|r.get(0)).optional()?;
    let cover=match cover{
        Some(c)=>Some(c),
        None=>db.query_row("SELECT relative_path FROM cover_variants WHERE book_id=? ORDER BY width DESC LIMIT 1",[id],|r|r.get(0)).optional()?
    };
    if let Some(path) = cover
        && zip.is_some()
    {
        image(
            File::open(confined(root, &path)?)?,
            "cover",
            &mut zip,
            &mut manifest,
        )?;
    }
    let ids = db
        .prepare("SELECT id,ordinal FROM spine_items WHERE book_id=? ORDER BY ordinal")?
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, usize>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    ensure!(!ids.is_empty(), "book_not_offline");
    let mut any_text = false;
    for (i, (key, ordinal)) in ids.iter().enumerate() {
        guard(db, id)?;
        ensure!(*ordinal == i, "book_not_offline");
        let (heading, kind, href): (Option<String>, String, Option<String>) = db.query_row(
            "SELECT title,kind,href FROM spine_items WHERE id=? AND book_id=?",
            params![key, id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let heading = heading
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("第 {} 章", i + 1));
        let chapter = ps_db::content::read_chapter_content(db, key).context("book_not_offline")?;
        let html = chapter.html.unwrap_or_default();
        let mut paths = BTreeMap::new();
        if local && kind == "comic_page" {
            paths.insert(0, href.context("book_not_offline")?);
        }
        if zip.is_some() {
            let mut q = db.prepare("SELECT ordinal,href FROM spine_images WHERE spine_id=?")?;
            for row in q.query_map([key], |r| {
                Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))
            })? {
                let (n, path) = row?;
                paths.insert(n, path);
            }
            let mut q=db.prepare("SELECT CAST(origin AS INTEGER),relative_path,state FROM assets WHERE book_id=? AND (canonical_chapter_slug=?2 OR id=(SELECT asset_id FROM spine_items WHERE id=?2)) AND kind='illustration' ORDER BY origin")?;
            let mut rows = q.query(params![id, key])?;
            while let Some(row) = rows.next()? {
                ensure!(row.get::<_, String>(2)? == "ready", "book_not_offline");
                paths.insert(
                    row.get::<_, Option<usize>>(0)?.unwrap_or(paths.len()),
                    row.get(1)?,
                );
            }
        }
        let mut images = BTreeMap::new();
        for (n, path) in paths {
            guard(db, id)?;
            let image_id = format!("img{i}_{n}");
            let name = if local {
                // Personal EPUB/CBZ image hrefs refer to ZIP entries, never filesystem paths.
                if original.is_none() {
                    let source = resolver::OriginalFileResolver { db, root }.prepare(id)?;
                    let archive =
                        zip::ZipArchive::new(std::io::BufReader::new(File::open(&source)?))?;
                    original = Some((archive, source));
                }
                let (archive, _) = original.as_mut().context("original_missing")?;
                image(archive.by_name(&path)?, &image_id, &mut zip, &mut manifest)?
            } else {
                image(
                    File::open(confined(root, &path)?)?,
                    &image_id,
                    &mut zip,
                    &mut manifest,
                )?
            };
            images.insert(n, name);
        }
        let mut lines = ps_reader_host::illustrated_lines(&html);
        if zip.is_none() && kind == "comic_page" {
            continue;
        }
        if lines
            .iter()
            .all(|(s, n)| s.trim().is_empty() && (zip.is_none() || n.is_none()))
            && !chapter.paragraphs.is_empty()
        {
            lines = chapter.paragraphs.into_iter().map(|s| (s, None)).collect();
        }
        ensure!(
            zip.is_none()
                || !images.is_empty()
                || (kind != "comic_page" && lines.iter().any(|(s, _)| !s.trim().is_empty())),
            "book_not_offline"
        );
        let mut body = format!("<h1>{}</h1>", xml(&heading));
        let mut seen = HashSet::new();
        if let Some(f) = &mut txt {
            writeln!(f, "\n{heading}")?;
        }
        for (line, n) in lines {
            if let Some(n) = n
                && zip.is_some()
            {
                let name = images.get(&n).context("book_not_offline")?;
                seen.insert(n);
                body.push_str(&format!(r#"<p><img src="{name}" alt=""/></p>"#));
            }
            if !line.is_empty() {
                any_text = true;
                if let Some(f) = &mut txt {
                    writeln!(f, "{line}")?;
                }
                body.push_str(&format!("<p>{}</p>", xml(&line)));
            }
        }
        for (n, name) in images {
            if !seen.contains(&n) {
                body.push_str(&format!(r#"<p><img src="{name}" alt=""/></p>"#));
            }
        }
        if let Some(z) = &mut zip {
            let heading = xml(&heading);
            let name = format!("chapter{i}.xhtml");
            put(z, &format!("OEBPS/{name}"), &page(&heading, &body))?;
            nav.push_str(&format!(r#"<li><a href="{name}">{heading}</a></li>"#));
            manifest.push_str(&format!(
                r#"<item id="c{i}" href="{name}" media-type="application/xhtml+xml"/>"#
            ));
            spine.push_str(&format!(r#"<itemref idref="c{i}"/>"#));
        }
    }
    if let Some(mut z) = zip.take() {
        let uid = uuid::Uuid::new_v4();
        let modified = OffsetDateTime::now_utc().format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second]Z"
        ))?;
        let opf = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:{uid}</dc:identifier><dc:title>{}</dc:title><dc:creator>{}</dc:creator><dc:language>{}</dc:language><meta property="dcterms:modified">{modified}</meta></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>{manifest}</manifest><spine>{spine}</spine></package>"#,
            xml(&title),
            xml(&author),
            xml(&lang)
        );
        put(&mut z, "OEBPS/content.opf", &opf)?;
        put(
            &mut z,
            "OEBPS/nav.xhtml",
            &page(
                "目录",
                &format!(r#"<nav epub:type="toc"><h1>目录</h1><ol>{nav}</ol></nav>"#),
            ),
        )?;
        z.finish()?;
    } else {
        ensure!(any_text, "book_no_text");
    }
    drop(zip);
    file.as_file().sync_all()?;
    guard(db, id)?;
    Ok(file.into_temp_path())
}
#[cfg(test)]
mod tests;
