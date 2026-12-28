import { randomUUID } from "node:crypto";
import type { EpubChapter, EpubImage } from "../../lib/server/epub-splitter";
import { splitEpubWithCover } from "../../lib/server/epub-splitter";
import { splitTextBook } from "../../lib/server/text-book-splitter";
import { splitComic } from "../../lib/server/comic-splitter";
import { splitMobi } from "../../lib/server/mobi-splitter";
import { MAX_READING_COVER_BYTES, prepareReadingCover } from "../reading/covers";
import type { ReadingBookMeta } from "../reading/meta";
import type { StorageProvider } from "../storage/types";
import { randomMediaFileName } from "../storage/types";
import { packKey, cleanupReadingStage } from "./reading-chunks";
import { processImage } from "./image";
import type { UploadJobRow } from "./lease";
import { UploadValidationError } from "./validation";

const imageBudget = 18;
type PageAsset = {
  id: string;
  fileName: string;
  storageKey: string;
  byteSize: number;
  sha256: string;
  chapterIndex: number;
  isBright: number;
  width: number;
  height: number;
};
type Cover = { storageKey: string; sha256: string; mimeType: "image/webp" };
type Source = { chapterIndex: number; srcs: string[]; length: number };
type Manifest = {
  meta: ReadingBookMeta;
  chapters: EpubChapter[];
  sources: Source[];
  packs: number[];
};
type Progress = {
  ready: number;
  processedCount: number;
  totalCount: number;
  assets: (PageAsset | null)[];
  cover: Cover | null;
  packCount: number;
};
export function ingestion(progress: string | null): Progress | undefined {
  return progress ? JSON.parse(progress)?.ingest : undefined;
}
export async function discardReadingUpload(
  storage: StorageProvider,
  job: Pick<UploadJobRow, "stagingKey" | "declaredBytes" | "progressJson">,
  strict = false,
) {
  const saved = ingestion(job.progressJson);
  await cleanupReadingStage(storage, job, saved?.packCount, strict);
  const objects = [...(saved?.assets ?? []), saved?.cover];
  for (let i = 0; i < objects.length; i += 10) {
    const results = await Promise.allSettled(
      objects.slice(i, i + 10).map((item) => {
        if (
          !item ||
          !/^(?:cas\/reading_book\/\d+|reading-covers\/[^/]+)\/[\da-f-]+\.webp$/iu.test(
            item.storageKey,
          )
        )
          return;
        return storage.deleteObject("media", item.storageKey);
      }),
    );
    if (strict) for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}

async function split(
  bytes: Uint8Array,
  mime: string,
): Promise<{ meta: ReadingBookMeta; chapters: EpubChapter[]; cover: Uint8Array | null }> {
  if (mime === "application/epub+zip") {
    const book = await splitEpubWithCover(bytes);
    return {
      ...book,
      meta: book.isFixedLayout
        ? { sourceFormat: "FIXED_EPUB", presentation: "fixed" }
        : { sourceFormat: "EPUB", presentation: "prose" },
    };
  }
  if (mime === "application/zip" || mime === "application/vnd.comicbook+zip")
    return {
      ...splitComic(bytes),
      meta: { sourceFormat: mime === "application/zip" ? "ZIP" : "CBZ", presentation: "comic" },
    };
  if (mime === "application/x-mobipocket-ebook" || mime === "application/vnd.amazon.ebook")
    return {
      ...splitMobi(bytes),
      meta: {
        sourceFormat: mime === "application/vnd.amazon.ebook" ? "AZW3" : "MOBI",
        presentation: "prose",
      },
    };
  const isMarkdown = mime === "text/markdown";
  return {
    chapters: splitTextBook(bytes, { isMarkdown }),
    cover: null,
    meta: { sourceFormat: isMarkdown ? "MD" : "TXT", presentation: "prose" },
  };
}

async function extract(
  storage: StorageProvider,
  job: UploadJobRow,
  bytes: Uint8Array,
  mime: string,
  written: string[],
) {
  const { chapters, cover, meta } = await split(bytes, mime);
  const images: EpubImage[] = [];
  const manifest: Manifest = { chapters, meta, sources: [], packs: [] };
  let size = 0;
  for (const chapter of chapters) {
    const seen = new Map<string, Source>();
    for (const image of chapter.images) {
      const prior = seen.get(image.href);
      if (prior) {
        prior.srcs.push(image.src);
        continue;
      }
      const source = { chapterIndex: chapter.index, srcs: [image.src], length: image.bytes.length };
      seen.set(image.href, source);
      manifest.sources.push(source);
      images.push(image);
      size += source.length;
      if (images.length > 2000 || size > 192 * 1024 * 1024)
        throw new UploadValidationError("too_large", "Too many embedded illustrations");
    }
    chapter.images = [];
  }
  const state: Progress = {
    ready: 0,
    processedCount: 0,
    totalCount: images.length,
    assets: [],
    cover: null,
    packCount: 0,
  };
  if (cover) {
    try {
      const encoded = await prepareReadingCover(
        cover.length > MAX_READING_COVER_BYTES ? (await processImage(cover, true)).bytes : cover,
      );
      const storageKey = `reading-covers/${job.targetEntityId}/${randomUUID()}.webp`;
      const stored = await storage.putObject("media", storageKey, encoded, {
        contentType: "image/webp",
        contentLength: encoded.length,
        cacheControl: "private, no-store",
      });
      written.push(storageKey);
      state.cover = { storageKey, sha256: stored.sha256, mimeType: "image/webp" };
    } catch {
      console.warn("Reading cover processing skipped");
    }
  }
  // Store only the remaining image data in bounded groups. Later invocations
  // load one group and the sanitized chapter manifest, never the entire book.
  if (images.length > imageBudget) {
    for (let i = imageBudget; i < images.length;) {
      let bytes = 0;
      const start = i;
      while (
        i < images.length &&
        i - start < imageBudget &&
        (i === start || bytes + images[i]!.bytes.length <= 8 * 1024 * 1024)
      )
        bytes += images[i++]!.bytes.length;
      manifest.packs.push(i);
    }
    state.packCount = manifest.packs.length;
    try {
      for (let i = 0; i < state.packCount; i += 3) {
        const results = await Promise.allSettled(
          manifest.packs.slice(i, i + 3).map(async (end, j) => {
            const index = i + j;
            const batch = images.slice(manifest.packs[index - 1] ?? imageBudget, end);
            const data = Buffer.concat(batch.map((image) => image.bytes));
            await storage.putObject("staging", packKey(job.stagingKey, index), data, {
              contentType: "application/octet-stream",
              contentLength: data.length,
            });
          }),
        );
        for (const result of results) if (result.status === "rejected") throw result.reason;
      }
      const json = Buffer.from(JSON.stringify(manifest));
      await storage.putObject("staging", job.stagingKey + ".manifest.json", json, {
        contentType: "application/json",
        contentLength: json.length,
      });
    } catch (error) {
      await cleanupReadingStage(storage, job, state.packCount);
      throw error;
    }
  }
  return { manifest, state, batch: images.slice(0, imageBudget).map((item) => item.bytes) };
}

async function resume(storage: StorageProvider, job: UploadJobRow, state: Progress) {
  const raw = await storage.getObject("staging", job.stagingKey + ".manifest.json");
  if (!raw) throw new Error("Missing reading manifest");
  const manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
  const index = manifest.packs.findIndex((end) => end > state.processedCount);
  const bytes = await storage.getObject("staging", packKey(job.stagingKey, index));
  if (!bytes || index < 0) throw new Error("Missing image group");
  let offset = 0;
  const batch = manifest.sources
    .slice(state.processedCount, manifest.packs[index])
    .map((source) => {
      const start = offset;
      offset += source.length;
      return bytes.subarray(start, offset);
    });
  if (offset !== bytes.length) throw new Error("Incomplete image group");
  return { manifest, state, batch };
}

export async function prepareReadingStep(
  storage: StorageProvider,
  job: UploadJobRow,
  fence: number,
  bytes: Uint8Array | null,
  mime: string,
  written: string[],
) {
  const prior = ingestion(job.progressJson);
  const { manifest, state, batch } = prior
    ? await resume(storage, job, prior)
    : await extract(storage, job, bytes!, mime, written);
  try {
    for (const data of batch) {
      const source = manifest.sources[state.processedCount++]!;
      let image;
      try {
        image = await processImage(data, manifest.meta.presentation !== "prose");
      } catch (error) {
        if (manifest.meta.presentation !== "prose") throw error;
        state.assets.push(null);
        continue;
      }
      const fileName = randomMediaFileName("webp");
      const storageKey = `cas/reading_book/${fence}/${fileName}`;
      const stored = await storage.putObject("media", storageKey, image.bytes, {
        contentType: image.mime,
      });
      written.push(storageKey);
      state.assets.push({
        id: randomUUID(),
        fileName,
        storageKey,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        chapterIndex: source.chapterIndex,
        isBright: image.isBright ? 1 : 0,
        width: image.width,
        height: image.height,
      });
    }
    return { manifest, state };
  } catch (error) {
    if (!prior && state.packCount) await cleanupReadingStage(storage, job, state.packCount);
    throw error;
  }
}
