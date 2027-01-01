import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { LibraryWorkContent, ReaderTypographyPrefs } from "@/ports/types";
import { createWheelTurnState, handleNormalizedWheelTurn } from "../../reader/wheelTurn";
import {
  captureReadingAnchor,
  findFullLineScrollTarget,
  measureColumnGeometry,
  normalizeCrossAxis,
  pageForOffset,
  placeReaderPosition,
  type ReadingAnchor,
  measureReaderSpread,
  readerColumns,
} from "../../reader/readerAnchor";
import {
  buildProgressSnapshot,
  layoutFingerprint,
  measureWorkPages,
  pageNumbers,
  scrollLeaves,
  type BookPages,
} from "../../reader/book-pages";
import { resolveFractionToBookTarget } from "@powlshaw/reader-core";
import { savePlace } from "./libraryHistory";
import { createPageMotion, turnSettled, type PageMotion } from "../../reader/pageMotion";

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function useLibraryPages(
  work: LibraryWorkContent | null,
  initialRatio: number,
  prefs: ReaderTypographyPrefs,
  font: string,
  onPositioned?: () => void,
) {
  const frame = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const motion = useRef<PageMotion | undefined>(undefined);
  const columnsRef = useRef({ stride: 0, spreadOrigins: [0] });
  const position = useRef(initialRatio);
  // Reflow rounds the visible page without changing the saved reading position.
  const pageRatio = useRef<number | null>(null);
  const getRatio = useCallback(() => pageRatio.current ?? position.current, []);
  const pendingPosition = useRef(false);
  const positioned = useEffectEvent(() => onPositioned?.());
  const restoredOffset = useRef<number | null>(null);
  const [ratio, setRatio] = useState(initialRatio);
  const [pages, setPages] = useState(1);
  const [measurement, setMeasurement] = useState<{ pages: BookPages; spread: boolean }>();
  const measurePages = useEffectEvent((viewport: HTMLElement, spread: boolean, leaves: number) => {
    if (work)
      setMeasurement({
        pages: measureWorkPages(
          work,
          layoutFingerprint(viewport, prefs, spread, 1, {
            width: article.current?.getBoundingClientRect().width ?? viewport.clientWidth,
            height: viewport.getBoundingClientRect().height,
          }),
          leaves,
        ),
        spread,
      });
  });
  const vertical = prefs.writingDirection === "vertical-rl";
  const paged = !vertical && prefs.pageTurnMode !== "scroll";
  const layout = { vertical, paged };
  const timer = useRef<number | undefined>(undefined);
  const columns = readerColumns(prefs);
  const signature = JSON.stringify(prefs.typographyV2);
  const anchor = useRef<ReadingAnchor | null>(null);
  const retain = useCallback(() => {
    const el = frame.current;
    if (el && work && !anchor.current) {
      if (motion.current?.isActive()) motion.current.reset();
      anchor.current = captureReadingAnchor(el, { chapterKey: work.slug, chapterIndex: 0 });
    }
  }, [work]);
  const gap = prefs.typographyV2?.layout?.columnGap ?? 56;

  useLayoutEffect(() => {
    if (!work) return;
    position.current = initialRatio;
    anchor.current = null;
    article.current
      ?.querySelectorAll<HTMLElement>(".ps-work-masthead, .ps-editorial-html > *")
      .forEach((node, index) => {
        node.dataset.paraIndex = String(index);
      });
    pageRatio.current = null;
    pendingPosition.current = true;
    setRatio(initialRatio);
    function flush() {
      window.clearTimeout(timer.current);
      if (work) savePlace(work, position.current);
    }
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flush);
      flush();
    };
  }, [work, initialRatio]);

  useLayoutEffect(() => {
    const viewport = frame.current,
      content = article.current;
    if (!viewport || !content || !work) return;
    let disposed = false;
    let total = 1;
    const axis = paged ? "paged" : vertical ? "vertical" : "scroll";
    const normalize = () => normalizeCrossAxis(viewport, axis);
    normalize();
    const turns = paged
      ? createPageMotion(content, prefs.pageTurnMode, () => ({
          page: Math.round(getRatio() * (total - 1)),
          total,
          stride: columnsRef.current.stride,
          origins: columnsRef.current.spreadOrigins,
        }))
      : undefined;
    motion.current = turns;
    let geometry = "";
    let pending: "resize" | "content" | undefined;
    let measureFrame = 0;
    function measure(reason: "resize" | "content") {
      if (disposed) return;
      if (!viewport || !content || !viewport.clientWidth || !viewport.clientHeight) return;
      normalize();
      if (turns?.isActive()) {
        if (!pending || reason === "content") pending = reason;
        return;
      }
      // The single-column max-width must not cap the width used to choose columns.
      const style = getComputedStyle(viewport);
      const available =
        viewport.parentElement!.getBoundingClientRect().width -
        parseFloat(style.left) -
        parseFloat(style.right);
      const fingerprint = () =>
        [
          available,
          viewport.clientWidth,
          viewport.clientHeight,
          content.getBoundingClientRect().width,
          content.scrollWidth,
          content.scrollHeight,
        ].join("/");
      if (reason === "resize" && geometry === fingerprint()) return;
      viewport.style.setProperty("--leaf-height", viewport.clientHeight + "px");
      const spread = measureReaderSpread(viewport, content, columns, paged, gap, available);
      const measured = paged ? measureColumnGeometry(viewport, content, spread, gap) : null;
      if (measured) columnsRef.current = measured;
      const count = measured?.total ?? 1;
      if (spread && count === 1) viewport.dataset.balanced = "true";
      geometry = fingerprint();
      total = count;
      content.dispatchEvent(new Event("ps-reader-layout"));
      setPages(count);
      const leaves = measured?.leaves ?? scrollLeaves(viewport, vertical);
      measurePages(viewport, spread, leaves);
      pageRatio.current = null;
      if (paged) {
        restoredOffset.current = null;
        const page = Math.max(
          0,
          Math.min(
            count - 1,
            anchor.current
              ? (placeReaderPosition(viewport, anchor.current, {
                  track: content,
                  stride: columnsRef.current.stride,
                  origins: columnsRef.current.spreadOrigins,
                }) ?? 0)
              : Math.round(position.current * (count - 1)),
          ),
        );
        turns?.place(page, columnsRef.current.stride, columnsRef.current.spreadOrigins);
        pageRatio.current = count > 1 ? page / (count - 1) : 0;
        setRatio(pageRatio.current);
      } else if (anchor.current) {
        placeReaderPosition(viewport, anchor.current);
        restoredOffset.current = vertical ? -viewport.scrollLeft : viewport.scrollTop;
        setRatio(position.current);
      } else if (vertical) {
        viewport.scrollLeft = -Math.round(
          position.current * (viewport.scrollWidth - viewport.clientWidth),
        );
        restoredOffset.current = -viewport.scrollLeft;
      } else {
        viewport.scrollTop = Math.round(
          position.current * (viewport.scrollHeight - viewport.clientHeight),
        );
        restoredOffset.current = viewport.scrollTop;
      }
      retain();
      // A zero-sized frame can defer the first placement until ResizeObserver runs.
      if (pendingPosition.current) {
        pendingPosition.current = false;
        positioned();
      }
    }
    const resize = () => measure("resize");
    const changed = () => measure("content");
    const fontChanged = changed;
    const afterTurn = () => {
      if (!pending || measureFrame) return;
      // Let the queue drain first. A second accepted turn may already own
      // the track by the next frame, in which case measure defers again.
      measureFrame = requestAnimationFrame(() => {
        measureFrame = 0;
        const reason = pending;
        pending = undefined;
        if (reason) measure(reason);
      });
    };
    changed();
    const observer = new ResizeObserver(resize);
    observer.observe(viewport);
    if (viewport.parentElement) observer.observe(viewport.parentElement);
    observer.observe(content);
    // The closing links share labels with HUD controls. Keep them out of the
    // tab order until their column is visible.
    const end = content.querySelector<HTMLElement>(".ps-work-finis");
    const endObserver =
      paged && end
        ? new IntersectionObserver(
            ([entry]) => {
              if (entry) end.inert = !entry.isIntersecting;
            },
            { root: viewport },
          )
        : null;
    if (end) endObserver?.observe(end);
    content.addEventListener(turnSettled, afterTurn);
    content.addEventListener("load", changed, true);
    content.addEventListener("toggle", changed, true);
    document.fonts?.addEventListener("loadingdone", fontChanged);
    document.fonts?.addEventListener("loadingerror", fontChanged);
    viewport.addEventListener("scrollend", normalize);
    window.addEventListener("resize", resize);
    return () => {
      disposed = true;
      content.removeEventListener(turnSettled, afterTurn);
      cancelAnimationFrame(measureFrame);
      turns?.dispose();
      motion.current = undefined;
      content.style.removeProperty("transform");
      observer.disconnect();
      endObserver?.disconnect();
      if (end) end.inert = false;
      content.removeEventListener("load", changed, true);
      content.removeEventListener("toggle", changed, true);
      document.fonts?.removeEventListener("loadingdone", fontChanged);
      document.fonts?.removeEventListener("loadingerror", fontChanged);
      viewport.removeEventListener("scrollend", normalize);
      window.removeEventListener("resize", resize);
    };
  }, [
    work,
    initialRatio,
    vertical,
    paged,
    columns,
    gap,
    signature,
    getRatio,
    prefs.pageTurnMode,
    retain,
    prefs.lineHeight,
    prefs.marginPreset,
    prefs.fontSizePx,
    prefs.usePublisherStyles,
    font,
  ]);

  function record(fraction: number) {
    anchor.current = null;
    position.current = clamp(fraction);
    pageRatio.current = paged ? position.current : null;
    setRatio(position.current);
    window.clearTimeout(timer.current);
    if (work) timer.current = window.setTimeout(() => savePlace(work, position.current), 300);
  }
  function onScroll() {
    const el = frame.current;
    if (!el || paged) return;
    normalizeCrossAxis(el, vertical ? "vertical" : "scroll");
    const max = vertical ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    const offset = vertical ? -el.scrollLeft : el.scrollTop;
    // A queued restore event may arrive after an image changes the range.
    // Keep the saved fraction until the viewport actually moves.
    if (restoredOffset.current === offset) return;
    restoredOffset.current = offset;
    if (max > 0) record(offset / max);
  }
  function seek(value: number) {
    const el = frame.current,
      content = article.current;
    if (!el || !content || !el.clientWidth || !el.clientHeight) return false;
    const fraction = clamp(value);
    if (paged) {
      const page = Math.round(fraction * (pages - 1));
      motion.current?.place(page, columnsRef.current.stride, columnsRef.current.spreadOrigins);
      record(pages === 1 ? 0 : page / (pages - 1));
    } else {
      if (vertical) el.scrollLeft = -fraction * (el.scrollWidth - el.clientWidth);
      else el.scrollTop = fraction * (el.scrollHeight - el.clientHeight);
      onScroll();
    }
    return true;
  }
  function step(delta: -1 | 1, hasNeighbor: boolean) {
    const el = frame.current;
    if (!el) return false;
    if (paged) {
      const next = Math.round(getRatio() * (pages - 1)) + delta;
      if (next < 0 || next >= pages) {
        if (hasNeighbor) motion.current?.reset();
        else motion.current?.turn(delta);
        return false;
      }
      const animation = motion.current?.turn(delta);
      record(next / (pages - 1));
      return animation ?? true;
    } else {
      const size = vertical ? el.clientWidth : el.clientHeight;
      const end = (vertical ? el.scrollWidth : el.scrollHeight) - size;
      const current = vertical ? -el.scrollLeft : el.scrollTop;
      if (end <= 0 || (delta > 0 ? current >= end - 1 : current <= 1)) return false;
      seek(findFullLineScrollTarget(el, delta) / end);
    }
    return true;
  }
  const wheel = useRef(createWheelTurnState());
  const onWheel = useCallback(
    (e: WheelEvent | React.WheelEvent, turn: (delta: -1 | 1) => void) => {
      if (!paged) return;
      handleNormalizedWheelTurn(
        wheel.current,
        e,
        frame.current?.clientHeight ?? window.innerHeight,
        {
          allowedFrameSelector: ".ps-work-frame",
          onTurn: (delta) => turn(delta),
        },
      );
    },
    [paged],
  );
  const currentOrdinal = work
    ? Math.max(
        0,
        work.toc.findIndex(
          (entry) =>
            entry.slug === (work.currentChapter?.slug ?? work.chapterSlug) || entry.isCurrent,
        ),
      )
    : 0;
  const snapshot = measurement
    ? buildProgressSnapshot(
        measurement.pages,
        currentOrdinal,
        Math.round(ratio * Math.max(0, pages - 1)),
        measurement.spread,
        paged ? undefined : ratio,
        false,
      )
    : null;
  const resolveWholeWork = (fraction: number) => {
    if (!work || !measurement) return null;
    const target = resolveFractionToBookTarget(measurement.pages.chapterPages, fraction);
    const tocEntry = work.toc[target.chapterOrdinal];
    if (!tocEntry) return null;
    return { slug: tocEntry.slug, chapterFraction: target.chapterFraction };
  };
  return {
    retain,
    motion,
    frame,
    article,
    ratio,
    getRatio,
    pages,
    snapshot,
    resolveWholeWork,
    folio:
      measurement &&
      pageNumbers(
        measurement.pages,
        Math.round(ratio * (pages - 1)),
        measurement.spread,
        paged ? undefined : ratio,
      ),
    layout,
    seek,
    jump(range: Range) {
      const el = frame.current,
        content = article.current;
      if (!el || !content || !content.contains(range.commonAncestorContainer)) return;
      motion.current?.reset();
      const hit = range.getBoundingClientRect();
      const origin = content.getBoundingClientRect();
      if (paged)
        seek(
          pageForOffset(
            columnsRef.current.spreadOrigins,
            hit.left - origin.left,
            columnsRef.current.stride,
          ) / Math.max(1, pages - 1),
        );
      else if (vertical)
        seek((origin.right - hit.right) / Math.max(1, el.scrollWidth - el.clientWidth));
      else seek((hit.top - origin.top) / Math.max(1, el.scrollHeight - el.clientHeight));
    },
    step,
    onScroll,
    onWheel,
    gap,
  };
}

type Passage = { canMark: boolean; text: string; anchor: { range: Range; backward: boolean } };

export function usePassage(frame: React.RefObject<HTMLElement | null>, blocked: boolean) {
  const [passage, setPassage] = useState<Passage | null>(null);
  useEffect(() => {
    if (blocked) return;
    const update = () => {
      const selection = window.getSelection();
      const text = selection?.toString().trim();
      const el = frame.current;
      if (
        !text ||
        !selection?.rangeCount ||
        !el ||
        !el.contains(selection.anchorNode) ||
        !el.contains(selection.focusNode)
      ) {
        setPassage(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const backward =
        selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
      setPassage({
        canMark: !!el.querySelector(".ps-editorial-html")?.contains(range.commonAncestorContainer),
        text,
        anchor: { range: range.cloneRange(), backward },
      });
    };
    document.addEventListener("selectionchange", update);
    return () => {
      document.removeEventListener("selectionchange", update);
    };
  }, [frame, blocked]);
  function dismiss() {
    if (!passage) return false;
    window.getSelection()?.removeAllRanges();
    setPassage(null);
    return true;
  }
  return { passage, dismiss };
}

export const excludedExcerptContent = [
  "button",
  "rt",
  "footer",
  ".ps-work-finis",
  "[hidden]",
  '[aria-hidden="true"]',
  '.ps-heimu:not([data-revealed="true"])',
  '[role="button"]:not(.ps-heimu[data-revealed="true"])',
].join(",");

// A text node may span several columns or pages. Test line fragments, then subdivide
// only ranges crossing a viewport edge. This also works with vertical writing.
export function visibleExcerpt(frame: HTMLElement | null) {
  const root = frame?.querySelector(".ps-editorial-html");
  if (!frame || !root) return "";
  const bounds = frame.getBoundingClientRect();
  const viewport = window.visualViewport;
  const left = Math.max(bounds.left, viewport?.offsetLeft ?? 0);
  const top = Math.max(bounds.top, viewport?.offsetTop ?? 0);
  const right = Math.min(
    bounds.right,
    viewport ? viewport.offsetLeft + viewport.width : window.innerWidth,
  );
  const bottom = Math.min(
    bounds.bottom,
    viewport ? viewport.offsetTop + viewport.height : window.innerHeight,
  );
  if (right <= left || bottom <= top) return "";

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const limit = 180;
  const quote: string[] = [];
  function append(node: Text, start: number, end: number) {
    if (quote.length >= limit || end <= start) return;
    range.setStart(node, start);
    range.setEnd(node, end);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (!rects.some((r) => r.bottom > top && r.top < bottom && r.right > left && r.left < right))
      return;
    const inside = rects.every(
      (r) => r.top >= top && r.bottom <= bottom && r.left >= left && r.right <= right,
    );
    if (!inside && end - start > 1) {
      let mid = (start + end) >>> 1;
      // Do not split a UTF-16 surrogate pair.
      if (/[\uDC00-\uDFFF]/.test(node.data[mid]!)) mid++;
      if (mid < end) {
        append(node, start, mid);
        append(node, mid, end);
        return;
      }
    }
    for (const char of node.data.slice(start, end)) {
      if (quote.length === limit) break;
      quote.push(char);
    }
  }

  while (quote.length < limit && walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (!parent || !node.data.trim() || parent.closest(excludedExcerptContent)) continue;
    if (getComputedStyle(parent).visibility !== "visible") continue;
    const before = quote.length;
    append(node, 0, node.length);
    if (before && quote.length > before && !node.previousSibling) quote.splice(before, 0, "\n");
  }
  return quote.slice(0, limit).join("").trim();
}
