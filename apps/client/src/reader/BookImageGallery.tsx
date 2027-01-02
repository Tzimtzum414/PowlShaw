import { isGraphemeBoundary } from "@powlshaw/reader-core";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { EmptyPlate } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type { BookImageItem, ReaderCatalog, ReaderChapter, ReaderParagraph } from "@/ports/types";
import { isStandaloneImage } from "./readerAnchor";
import { readerTitleContextAt } from "./ReaderHud";
import { resolveReaderTitle } from "./readerTitles";
import { galleryBlockResource, localGalleryResource } from "./rich-text";

export interface BookImageGalleryProps {
  readonly bookId: string;
  readonly chapters: readonly ReaderChapter[];
  readonly logicalToc?: ReaderCatalog | undefined;
  readonly onJumpToImage: (chapterIndex: number, paragraphIndex: number) => void;
  readonly onPreviewImage?: (src: string, alt: string) => void;
}

function isGalleryKind(kind: unknown) {
  return kind === "illustration" || kind === "fixed-page";
}

// The gallery owns a separate native window. Its manifest maps each row ID
// to that exact key, independently of chapter image occurrences.
function galleryResource(url: string, id: string) {
  const native =
    /^(?:http:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/[A-Za-z0-9_-]+\/(gallery_[0-9]+)$/.exec(
      url,
    );
  return native ? native[1] === id : localGalleryResource(url);
}

// Older port types omit the classifier fields carried by the native manifest
// and chapter slots. An explicit note/glyph signal wins over legacy imageKind.
type ImageDetails = {
  kind?: string;
  imageKind?: string;
  semantic?: string;
  imageSemantic?: string;
  action?: string;
  occurrence?: number;
  ordinal?: number;
  paragraph?: number;
  alt?: string;
  needsRepair?: boolean;
  hasHeimu?: boolean;
};

function excluded(image: ImageDetails) {
  return (
    image.hasHeimu ||
    image.needsRepair ||
    image.action === "none" ||
    image.action === "annotation" ||
    [image.kind, image.imageKind, image.semantic, image.imageSemantic].some(
      (role) => role != null && role !== "inline" && role !== "block" && !isGalleryKind(role),
    )
  );
}

type NativeImage = BookImageItem & ImageDetails;
type GalleryEntry = {
  item: Omit<BookImageItem, "chapterTitle">;
  chapter: ReaderChapter;
  native: boolean;
  offsetUtf16?: number;
};

function chapterImages(paragraph: ReaderParagraph) {
  const block = paragraph as ReaderParagraph &
    ImageDetails & {
      imageMetadata?: ImageDetails;
      imageOccurrence?: number;
    };
  const meta = block.imageMetadata;
  const slots = [];
  if (
    block.imageUrl?.trim() &&
    !excluded(block) &&
    !excluded(meta ?? {}) &&
    (block.imageOccurrence == null ||
      meta?.occurrence == null ||
      block.imageOccurrence === meta.occurrence)
  ) {
    slots.push({
      ...meta,
      kind: block.imageKind ?? meta?.kind ?? meta?.semantic ?? block.imageSemantic,
      url: block.imageUrl,
      occurrence: block.imageOccurrence ?? meta?.occurrence,
      alt: block.imageAlt || meta?.alt,
      width: block.imageWidth,
      height: block.imageHeight,
      offsetUtf16: -1,
    });
  }
  for (const slot of paragraph.inlineImages ?? []) {
    if (!excluded(slot) && isGraphemeBoundary(paragraph.text, slot.offsetUtf16)) slots.push(slot);
  }
  return slots
    .filter((slot) => {
      const details = slot as ImageDetails;
      if (
        (!isGalleryKind(slot.kind) && slot.kind !== "inline") ||
        !slot.url ||
        (details.paragraph != null && details.paragraph !== paragraph.index)
      )
        return false;
      if (
        slot.occurrence != null &&
        paragraph.inlineRefs?.some(
          ({ channel, anchor }) =>
            channel === "annotation" &&
            anchor.type === "image" &&
            anchor.occurrence === slot.occurrence,
        )
      )
        return false;
      return true;
    })
    .sort((a, b) =>
      a.occurrence != null && b.occurrence != null
        ? a.occurrence - b.occurrence
        : a.offsetUtf16 - b.offsetUtf16,
    );
}

function galleryParagraphs(chapter: ReaderChapter): readonly ReaderParagraph[] {
  if (chapter.paragraphs.length || !chapter.imageUrl) return chapter.paragraphs;
  // Comic pages can reach the gallery without the canvas's synthetic image paragraph.
  const image = chapter as ReaderChapter & ImageDetails & { imageMetadata?: ImageDetails };
  if (excluded(image) || excluded(image.imageMetadata ?? {})) return [];
  const kind = image.imageKind ?? image.imageMetadata?.kind ?? "fixed-page";
  if (!isGalleryKind(kind)) return [];
  return [
    {
      index: 0,
      id: `${chapter.key}-image`,
      text: "",
      imageUrl: chapter.imageUrl,
      imageKind: kind,
    },
  ];
}

function galleryItems(items: readonly NativeImage[], chapters: readonly ReaderChapter[]) {
  const rows = new Map<number, Map<number, NativeImage[]>>();
  for (const item of items) {
    if (
      typeof item.url !== "string" ||
      !galleryResource(item.url, item.id) ||
      excluded(item) ||
      (item.imageKind !== undefined && !isGalleryKind(item.imageKind)) ||
      (item.kind !== undefined && !isGalleryKind(item.kind))
    )
      continue;
    const chapter = rows.get(item.chapterIndex) ?? new Map<number, NativeImage[]>();
    const group = chapter.get(item.paragraphIndex) ?? [];
    group.push(item);
    chapter.set(item.paragraphIndex, group);
    rows.set(item.chapterIndex, chapter);
  }

  const result: GalleryEntry[] = [];
  for (const chapter of chapters) {
    if (chapter.windowInvalidated?.aborted) continue;
    const groups = rows.get(chapter.index);
    // A newer manifest may carry source order even before a chapter is loaded.
    for (const group of groups?.values() ?? []) {
      if (group.length > 1 && group.every((row) => Number.isSafeInteger(row.occurrence)))
        group.sort((a, b) => a.occurrence! - b.occurrence!);
    }
    if (chapter.deferred) {
      if (!groups) continue;
      for (const [, group] of [...groups].sort(([a], [b]) => a - b)) {
        for (const item of group) {
          if (item.chapterKey === chapter.key && isGalleryKind(item.imageKind ?? item.kind))
            result.push({ item, chapter, native: true });
        }
      }
      continue;
    }
    for (const paragraph of galleryParagraphs(chapter)) {
      if (paragraph.hasHeimu || (!paragraph.imageUrl && !paragraph.inlineImages?.length)) continue;
      const native =
        groups?.get(paragraph.index)?.filter((item) => item.chapterKey === chapter.key) ?? [];
      const slots = chapterImages(paragraph);
      // Older chapter views expose just the last block of a multi-image
      // paragraph. Keep the classified manifest rows in their supplied order.
      if (
        native.length > 1 &&
        !paragraph.inlineImages?.length &&
        slots.length === 1 &&
        slots[0]?.kind === "illustration" &&
        native.every((row) => (row.imageKind ?? row.kind) === "illustration")
      ) {
        for (const item of native) result.push({ item, chapter, native: true });
        continue;
      }
      for (const [index, slot] of slots.entries()) {
        const { ordinal } = slot as ImageDetails;
        const offsetUtf16 = Math.max(0, slot.offsetUtf16);
        // Ordinals identify assets, not their position. Consume one row per
        // occurrence so a repeated image keeps both locations and save IDs.
        const match = native.findIndex((row) => {
          const kind = row.imageKind ?? row.kind;
          if (kind ? kind !== slot.kind : !isGalleryKind(slot.kind)) return false;
          if (row.occurrence != null && row.occurrence !== slot.occurrence) return false;
          return ordinal != null
            ? ordinal === row.imageOrdinal
            : native.length === 1 || row.url === slot.url;
        });
        if (match >= 0) {
          result.push({ item: native.splice(match, 1)[0]!, chapter, native: true, offsetUtf16 });
          continue;
        }
        // Flattened inline and SVG occurrences use the same chapter-bound
        // resource checks as a standalone illustration. Never load EPUB markup.
        const resource: ReaderParagraph & { imageMetadata: ImageDetails } = {
          ...paragraph,
          imageKind: slot.kind === "fixed-page" ? "fixed-page" : "illustration",
          imageUrl: slot.url,
          imageMetadata: slot as ImageDetails,
        };
        if (!galleryBlockResource(chapter, resource)) continue;
        result.push({
          chapter,
          native: false,
          offsetUtf16,
          item: {
            id: `chapter:${chapter.index}:${paragraph.index}:${slot.occurrence ?? index}:${index}`,
            chapterIndex: chapter.index,
            chapterKey: chapter.key,
            paragraphIndex: paragraph.index,
            imageOrdinal: ordinal ?? index,
            url: slot.url,
            width: slot.width ?? null,
            height: slot.height ?? null,
            alt: slot.alt ?? "",
          },
        });
      }
    }
  }
  return result;
}

export function BookImageGallery(props: BookImageGalleryProps) {
  // Remount before paint so a late list, save, or image event can only update
  // the previous book's state, including when the user reopens it later.
  return <GallerySession key={props.bookId} {...props} />;
}

function GallerySession({
  bookId,
  chapters,
  logicalToc,
  onJumpToImage,
  onPreviewImage,
}: BookImageGalleryProps) {
  const port = getClientPort();
  const hasNativeGallery = Boolean(port.listBookImages);
  const [nativeImages, setNativeImages] = useState<readonly BookImageItem[] | null>(null);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState("");
  const [notice, setNotice] = useState("");
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(hasNativeGallery);
  const [visibleCount, setVisibleCount] = useState(30);
  const [revision, setRevision] = useState(0);
  useLayoutEffect(() => {
    const invalidate = () => setRevision((value) => value + 1);
    const signals = new Set(chapters.map((chapter) => chapter.windowInvalidated));
    for (const signal of signals) signal?.addEventListener("abort", invalidate);
    return () => {
      for (const signal of signals) signal?.removeEventListener("abort", invalidate);
    };
  }, [chapters]);

  useEffect(() => {
    setVisibleCount(30);
    setNativeImages(null);
    setBroken(new Set());
    setNotice("");
    setFailed(false);
    if (!port.listBookImages) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void port
      .listBookImages(bookId)
      .then((list) => {
        if (active) setNativeImages(list);
      })
      .catch(() => {
        if (active) setFailed(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [bookId, port, retry]);

  const images = useMemo(
    () => galleryItems(nativeImages ?? [], chapters),
    [nativeImages, chapters, revision],
  );
  const visibleImages = useMemo(
    () =>
      images.slice(0, visibleCount).map((entry) => {
        const { chapter, item, offsetUtf16 } = entry;
        const context = readerTitleContextAt(logicalToc, chapter, item.paragraphIndex, offsetUtf16);
        // The reader resolves -1 as a chapter jump without looking for a text range.
        const imageOnly = chapter.deferred
          ? context.node?.role === "cover" && context.node.target?.paragraphIndex == null
          : isStandaloneImage(chapter) || (!chapter.paragraphs.length && !!chapter.imageUrl);
        return {
          ...entry,
          jumpParagraph: imageOnly ? -1 : item.paragraphIndex,
          chapterTitle: resolveReaderTitle({ chapter, ...context, surface: "navigation" }),
        };
      }),
    [images, visibleCount, logicalToc],
  );

  if (loading && images.length === 0) {
    return (
      <p
        className="ps-ui-label py-6 text-center text-[13px] text-[var(--ink-secondary)]"
        role="status"
      >
        正在整理全书插图…
      </p>
    );
  }

  const retryButton = (
    <button type="button" className="ps-choice min-h-[44px]" onClick={() => setRetry((r) => r + 1)}>
      重试
    </button>
  );
  if (failed && !images.length)
    return <div role="status">插图加载失败，请检查原书是否可用。{retryButton}</div>;
  if (images.length === 0) {
    return <EmptyPlate title="本书没有插图" description="当前书目中未检测到可浏览的插图。" />;
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {failed && <div role="status">全书插图加载失败，暂时显示已打开章节的插图。{retryButton}</div>}
      {notice && <p role="status">{notice}</p>}
      {broken.size > 0 && <div role="status">部分插图加载失败。{retryButton}</div>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {visibleImages.map(({ item, chapter, native, chapterTitle, jumpParagraph }) => (
          <figure
            key={bookId + ":" + retry + ":" + item.id}
            className="m-0 flex flex-col overflow-hidden rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-page)]"
          >
            <button
              type="button"
              className="flex aspect-[4/3] min-h-[44px] min-w-[44px] w-full cursor-pointer items-center justify-center overflow-hidden border-0 bg-[var(--bg-whisper)] p-1"
              disabled={!onPreviewImage || broken.has(item.url)}
              onClick={(event) => {
                event.stopPropagation();
                if (chapter.windowInvalidated?.aborted) return;
                event.currentTarget.focus({ preventScroll: true });
                onPreviewImage?.(item.url, item.alt || chapterTitle);
              }}
            >
              {broken.has(item.url) ? (
                "插图不可用"
              ) : (
                <img
                  onError={() => setBroken((prev) => new Set(prev).add(item.url))}
                  src={item.url}
                  referrerPolicy="no-referrer"
                  alt={item.alt || chapterTitle}
                  loading="lazy"
                  decoding="async"
                  className="max-h-full max-w-full object-contain"
                />
              )}
            </button>
            <button
              type="button"
              className="ps-ui-label min-h-[44px] truncate border-0 border-t border-[var(--border-hair)] bg-transparent px-2 py-1.5 text-left text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
              title={`前往 ${chapterTitle}`}
              onClick={(event) => {
                event.stopPropagation();
                if (chapter.windowInvalidated?.aborted) return;
                onJumpToImage(item.chapterIndex, jumpParagraph);
              }}
            >
              前往 {chapterTitle}
            </button>
            {native && port.saveReaderImage && (
              <button
                className="ps-choice min-h-[44px]"
                type="button"
                disabled={!!saving}
                onClick={async () => {
                  if (chapter.windowInvalidated?.aborted) return;
                  setSaving(item.id);
                  setNotice("");
                  try {
                    const result = await port.saveReaderImage!(bookId, item.id);
                    setNotice(result.saved ? "原图已保存" : "原图未保存");
                  } catch {
                    setNotice("保存失败，请检查原书是否可用。");
                  } finally {
                    setSaving("");
                  }
                }}
              >
                {saving === item.id ? "正在保存…" : "保存原图"}
              </button>
            )}
          </figure>
        ))}
      </div>
      {visibleCount < images.length && (
        <button
          type="button"
          className="ps-choice mx-auto min-h-[44px]"
          data-local="true"
          onClick={() => setVisibleCount((c) => c + 36)}
        >
          加载更多插图（剩余 {images.length - visibleCount} 张）
        </button>
      )}
    </div>
  );
}
