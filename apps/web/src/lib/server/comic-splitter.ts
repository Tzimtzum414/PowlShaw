import { crc32, inflateRawSync } from "node:zlib";
import type { ZipEntry } from "../../server/uploads/validation";
import type { EpubChapter } from "./epub-splitter";
import {
  assertZipSafe,
  detectMime,
  inspectZip,
  isComicPath,
  UploadValidationError,
} from "../../server/uploads/validation";

const order = new Intl.Collator("zh-Hans-u-kn-true", { numeric: true, sensitivity: "base" });
export function splitComic(bytes: Uint8Array) {
  const entries: ZipEntry[] = [];
  const info = inspectZip(bytes, entries);
  assertZipSafe(info);
  if (info.uncompressedBytes > 160 * 1024 * 1024)
    throw new UploadValidationError("zip_bomb", "Comic archive expands beyond size cap");
  const pages = entries
    .filter((e) => isComicPath(e.name))
    .sort((a, b) => order.compare(a.name, b.name));
  if (pages.length > 600) throw new UploadValidationError("page_limit", "Comic exceeds 600 pages");
  const chapters: EpubChapter[] = [];
  for (const { name: href, method, payload, originalSize, checksum } of pages) {
    if (!originalSize) continue;
    if (originalSize > 32 * 1024 * 1024 || payload.length > 32 * 1024 * 1024)
      throw new UploadValidationError("zip_bomb", "Oversized comic page");
    // Stored raster pages share the original buffer. Never allocate an archive-sized copy.
    const data =
      method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: originalSize });
    if (data.length !== originalSize || crc32(data) !== checksum)
      throw new UploadValidationError("zip_corrupt", "Invalid comic page checksum");
    const mimeType = detectMime(data);
    if (!mimeType?.startsWith("image/")) continue;
    const index = chapters.length + 1;
    const src = "page-" + index;
    const title = "第 " + index + " 页";
    chapters.push({
      index,
      title,
      html: `<figure class="ps-comic-page"><img src="${src}" alt="${title}" /></figure>`,
      images: [{ href, src, bytes: data, mimeType }],
    });
  }
  if (!chapters.length)
    throw new UploadValidationError("empty_comic", "Comic archive has no raster pages");
  return { chapters, cover: chapters[0]!.images[0]!.bytes };
}
