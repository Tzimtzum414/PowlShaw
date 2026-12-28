//! Optional transfer optimization. Never change the original book on disk.
use anyhow::{Result, ensure};
use image::{ImageFormat, ImageReader};
use std::io::{Cursor, Read, Write};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

pub(super) fn optimize(original: Vec<u8>, mime: &str) -> Vec<u8> {
    if original.len() > 6 << 20
        && matches!(mime, "application/zip" | "application/vnd.comicbook+zip")
        && let Ok(smaller) = repack(&original)
    {
        return smaller;
    }
    original
}

fn repack(original: &[u8]) -> Result<Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(original))?;
    ensure!((1..=1200).contains(&archive.len()));
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut expanded = 0;
    let mut written = 0;
    let mut count = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let path = entry
            .enclosed_name()
            .ok_or_else(|| anyhow::anyhow!("unsafe path"))?;
        if entry.is_dir()
            || path.components().any(|p| {
                let name = p.as_os_str().to_string_lossy();
                name.starts_with('.') || name.eq_ignore_ascii_case("__MACOSX")
            })
        {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "png" | "bmp" | "gif" | "webp"
        ) {
            continue;
        }
        count += 1;
        ensure!(count <= 600 && (1..=32 << 20).contains(&entry.size()));
        expanded += entry.size();
        ensure!(expanded <= 160 << 20);
        let mut bytes = Vec::new();
        let size = entry.size();
        entry.by_ref().take(size + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 == size);
        let mut name = entry.name().to_owned();
        let reader = ImageReader::new(Cursor::new(&bytes)).with_guessed_format()?;
        let format = reader.format();
        let (w, h) = reader.into_dimensions()?;
        ensure!(w > 0 && h > 0 && w.max(h) <= 16384 && u64::from(w) * u64::from(h) <= 12_000_000);
        let raster = matches!(format, Some(ImageFormat::Png | ImageFormat::Bmp));
        if raster || (format == Some(ImageFormat::Jpeg) && w.max(h) > 1600) {
            let mut page = image::load_from_memory(&bytes)?;
            if w.max(h) > 1600 {
                page = page.thumbnail(1600, 1600);
            }
            let mut small = Vec::new();
            let suffix =
                if page.color().has_alpha() && page.to_rgba8().pixels().any(|p| p[3] != 255) {
                    page.write_to(&mut Cursor::new(&mut small), ImageFormat::WebP)?;
                    "webp"
                } else {
                    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut small, 86)
                        .encode_image(&page.into_rgb8())?;
                    "jpg"
                };
            if small.len() < bytes.len() || ext == "bmp" {
                name.truncate(name.len() - ext.len());
                name.push_str(suffix);
                bytes = small;
            }
        } else {
            ensure!(matches!(
                format,
                Some(ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif)
            ));
        }
        written += bytes.len();
        ensure!(written < original.len() && written <= 48 << 20 && bytes.len() <= 32 << 20);
        out.start_file(name, options)?;
        out.write_all(&bytes)?;
    }
    let packed = out.finish()?.into_inner();
    ensure!(
        count > 0
            && packed.len() < original.len()
            && ZipArchive::new(Cursor::new(&packed))?.len() == count
    );
    Ok(packed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_smaller_readable_archives_replace_the_source() -> Result<()> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(
            "1.bmp",
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
        )?;
        let mut bmp = Cursor::new(Vec::new());
        image::RgbImage::new(1800, 1300).write_to(&mut bmp, ImageFormat::Bmp)?;
        zip.write_all(&bmp.into_inner())?;
        let original = zip.finish()?.into_inner();
        let size = original.len();
        let packed = optimize(original, "application/zip");
        assert!(packed.len() < size);
        let mut archive = ZipArchive::new(Cursor::new(packed))?;
        let mut bytes = Vec::new();
        archive.by_name("1.jpg")?.read_to_end(&mut bytes)?;
        assert_eq!(image::load_from_memory(&bytes)?.width(), 1600);
        let broken = vec![1; 7 << 20];
        assert_eq!(optimize(broken.clone(), "application/zip"), broken);
        Ok(())
    }
}
