"use client";

import type { ReadingImageProjectionDto } from "@powlshaw/contracts";
import { useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { bindReadingImageGestures, type ImagePageDirection } from "./readingImageGestures";

export interface ReadingImageViewerProps {
  readonly proseRef: RefObject<HTMLElement | null>;
  /** Change when replacing the chapter HTML, including a reparse of the same chapter. */
  readonly chapterKey: string | number;
  readonly images?: readonly ReadingImageProjectionDto[] | undefined;
  readonly onPageTurn: (direction: ImagePageDirection) => void;
  readonly labels: {
    title: string;
    close: string;
    zoomIn: string;
    zoomOut: string;
    reset: string;
  };
}

const control =
  "inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center px-2 hover:underline disabled:cursor-default disabled:text-[var(--ink-muted)]";

/** Mount beside the comic stage or chapter prose, inside the reading paper surface. */
export function ReadingImageViewer({
  proseRef,
  chapterKey,
  images,
  onPageTurn,
  labels,
}: ReadingImageViewerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLImageElement>(null);
  const gestures = useRef<ReturnType<typeof bindReadingImageGestures> | null>(null);
  const [scale, setScale] = useState(1);
  const turn = useEffectEvent(onPageTurn);

  useLayoutEffect(() => {
    const prose = proseRef.current;
    const dialog = dialogRef.current;
    const viewport = viewportRef.current;
    const preview = previewRef.current;
    if (!prose || !dialog || !viewport || !preview) return;
    const binding = bindReadingImageGestures({
      prose,
      images,
      dialog,
      viewport,
      preview,
      onPageTurn: (direction) => turn(direction),
      onScale: setScale,
    });
    gestures.current = binding;
    return () => {
      gestures.current = null;
      binding.dispose();
    };
  }, [proseRef, chapterKey, images]);

  return (
    <dialog
      ref={dialogRef}
      aria-label={labels.title}
      onKeyDown={(event) => event.stopPropagation()}
      className="ps-modal-dialog fixed inset-0 m-auto h-dvh max-h-none w-screen max-w-none overflow-hidden overscroll-contain border-0 bg-[var(--bg-book-page)] p-0 text-[var(--ink-primary)]"
    >
      <div className="flex h-full flex-col pt-[var(--safe-area-top)] pb-[var(--safe-area-bottom)]">
        <div ref={viewportRef} className="min-h-0 flex-1 touch-none overflow-hidden select-none">
          {/* Reuse the authenticated chapter resource at its original aspect ratio. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={previewRef}
            alt=""
            draggable={false}
            className={`block size-full object-contain ${scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"}`}
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-center gap-1 border-t border-[var(--border-hair)] px-2 py-1 font-[family-name:var(--font-ui)] text-sm font-medium">
          <button
            type="button"
            className={control}
            aria-label={labels.zoomOut}
            disabled={scale <= 1}
            onClick={() => gestures.current?.zoomBy(0.5)}
          >
            −
          </button>
          <button
            type="button"
            className={`${control} tabular-nums`}
            aria-label={labels.reset}
            onClick={() => gestures.current?.zoomBy(0)}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            className={control}
            aria-label={labels.zoomIn}
            disabled={scale >= 6}
            onClick={() => gestures.current?.zoomBy(2)}
          >
            +
          </button>
          <button type="button" className={control} onClick={() => dialogRef.current?.close()}>
            {labels.close}
          </button>
        </div>
      </div>
    </dialog>
  );
}
