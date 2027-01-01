import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { EmptyPlate } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type { BookImageItem, ReaderChapter } from "@/ports/types";
import { galleryBlockResource, localGalleryResource } from "./rich-text";

export interface BookImageGalleryProps {
  readonly bookId: string;
  readonly chapters: readonly ReaderChapter[];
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

function isGalleryBlock(paragraph: ReaderChapter["paragraphs"][number]) {
  return !paragraph.hasHeimu && isGalleryKind(paragraph.imageKind) && !!paragraph.imageUrl?.trim();
}

function galleryItems(items: readonly BookImageItem[], chapters: readonly ReaderChapter[]) {
  // Older native rows carry a locator but no kind. Only a loaded block can
  // verify those rows. Never infer an illustration from a URL or its size.
  const loaded = new Map<number, Set<number>>();
  const directory = new Map(chapters.map((chapter) => [chapter.index, chapter]));
  for (const chapter of chapters) {
    if (chapter.deferred || chapter.windowInvalidated?.aborted) continue;
    const blocks = new Set<number>();
    for (const paragraph of chapter.paragraphs) {
      if (isGalleryBlock(paragraph)) blocks.add(paragraph.index);
    }
    loaded.set(chapter.index, blocks);
  }
  return items.filter((item) => {
    if (typeof item.url !== "string" || !galleryResource(item.url, item.id)) return false;
    const imageKind = "imageKind" in item ? item.imageKind : undefined;
    const kind = "kind" in item ? item.kind : undefined;
    if (imageKind !== undefined && !isGalleryKind(imageKind)) return false;
    if (kind !== undefined && !isGalleryKind(kind)) return false;
    const chapter = directory.get(item.chapterIndex);
    if (!chapter || chapter.key !== item.chapterKey || chapter.windowInvalidated?.aborted)
      return false;
    if ("hasHeimu" in item && item.hasHeimu) return false;
    const blocks = loaded.get(item.chapterIndex);
    return blocks ? blocks.has(item.paragraphIndex) : isGalleryKind(imageKind ?? kind);
  });
}

export function BookImageGallery(props: BookImageGalleryProps) {
  // Remount before paint so a late list, save, or image event can only update
  // the previous book's state, including when the user reopens it later.
  return <GallerySession key={props.bookId} {...props} />;
}

function GallerySession({
  bookId,
  chapters,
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

  const nativeGallery = useMemo(
    () => (nativeImages?.length ? galleryItems(nativeImages, chapters) : []),
    [nativeImages, chapters, revision],
  );
  const shouldScanFallback = !nativeGallery.length;
  const fallbackImages = useMemo<BookImageItem[]>(() => {
    if (!shouldScanFallback) return [];
    const out: BookImageItem[] = [];
    for (const ch of chapters) {
      if (ch.deferred || ch.windowInvalidated?.aborted) continue;
      for (const para of ch.paragraphs) {
        if (!para.imageUrl || !galleryBlockResource(ch, para)) continue;
        out.push({
          id: `${ch.key}-${para.index}`,
          chapterIndex: ch.index,
          chapterKey: ch.key,
          chapterTitle: ch.title,
          paragraphIndex: para.index,
          imageOrdinal: out.length,
          url: para.imageUrl,
          width: para.imageWidth ?? null,
          height: para.imageHeight ?? null,
          alt: para.imageAlt ?? "",
        });
      }
    }
    return out;
  }, [chapters, shouldScanFallback, revision]);

  const images = shouldScanFallback ? fallbackImages : nativeGallery;
  const visibleImages = useMemo(() => images.slice(0, visibleCount), [images, visibleCount]);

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
        {visibleImages.map((item) => (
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
                const owner = chapters.find(
                  (chapter) =>
                    chapter.index === item.chapterIndex && chapter.key === item.chapterKey,
                );
                if (!owner || owner.windowInvalidated?.aborted) return;
                if (
                  shouldScanFallback &&
                  !owner.paragraphs.some(
                    (paragraph) =>
                      paragraph.index === item.paragraphIndex &&
                      paragraph.imageUrl === item.url &&
                      galleryBlockResource(owner, paragraph),
                  )
                )
                  return;
                onPreviewImage?.(item.url, item.alt || item.chapterTitle);
              }}
            >
              {broken.has(item.url) ? (
                "插图不可用"
              ) : (
                <img
                  onError={() => setBroken((prev) => new Set(prev).add(item.url))}
                  src={item.url}
                  referrerPolicy="no-referrer"
                  alt={item.alt || item.chapterTitle}
                  loading="lazy"
                  decoding="async"
                  className="max-h-full max-w-full object-contain"
                />
              )}
            </button>
            <button
              type="button"
              className="ps-ui-label min-h-[44px] truncate border-0 border-t border-[var(--border-hair)] bg-transparent px-2 py-1.5 text-left text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
              title={`前往 ${item.chapterTitle}`}
              onClick={() => onJumpToImage(item.chapterIndex, item.paragraphIndex)}
            >
              前往 {item.chapterTitle || `第 ${item.chapterIndex + 1} 章`}
            </button>
            {!!nativeGallery.length && port.saveReaderImage && (
              <button
                className="ps-choice min-h-[44px]"
                type="button"
                disabled={!!saving}
                onClick={async () => {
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
