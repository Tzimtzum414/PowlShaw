import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import {
  gestureStart,
  horizontalDrag,
  imageDoubleTapMs,
  isImageDoubleTap,
  moveGesture,
  tapTurn,
  withinTapSlop,
  type ImageTap,
  type ReaderGesture,
} from "./readerGestures";
import { readerImageTarget } from "./inlineHitTest";
import { readingPoint, readingPercent } from "./reading-progress";
import { readerTitleContextAt } from "./ReaderHud";
import { resolveReaderTitle } from "./readerTitles";
import type { ReaderChapter, ReadingInterval } from "@/ports/types";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import { observeReadingVisibility } from "./readingClock";
import { ReadingSessionTracker, loadReadingIdleMinutes } from "./readingTracker";
import type { ReaderLocation, ReaderPosition } from "./readerAnchor";
import { commitDrag, createTurnQueue, type TurnDirection, type TurnResult } from "./pageTurn";
import type { PageMotion } from "./pageMotion";

export type { ReaderPosition, ReaderSectionTarget } from "./readerAnchor";

export type ReaderSettlement = {
  chapterKey: string;
  generation: string | undefined;
  command: number;
  revision: number;
  mode: "paged" | "scroll" | "vertical";
  page: number;
  total: number;
  position: ReaderPosition | null;
  exact: boolean;
  targetVisible: boolean;
};

export interface ReaderViewport {
  readonly placed?: boolean;
  readonly chapterKey?: string;
  readonly settled?: ReaderSettlement | null;
  dismissCue?: () => void;
  snapshot: () => Omit<ReaderPosition, "chapterIndex">;
  fraction: () => number;
  turn: (delta: -1 | 1, hasNeighbor: boolean) => boolean | Animation;
  motion?: Pick<PageMotion, "drag" | "rollback" | "reset"> | undefined;
}

export function useTurnQueue(
  perform: (delta: TurnDirection) => TurnResult,
  chapter: unknown,
  blocked: boolean,
  mode: "auto" | "explicit" = "auto",
) {
  const latest = useRef(perform);
  const [queue] = useState(() => createTurnQueue((delta) => latest.current(delta)));
  useLayoutEffect(() => {
    latest.current = perform;
  });
  useLayoutEffect(() => {
    if (blocked) return queue.reset();
    if (mode === "explicit") return;
    // Let a newly mounted chapter finish its layout-effect measurement before
    // draining a burst, especially when landing at the previous chapter's end.
    const frame = requestAnimationFrame(queue.mounted);
    return () => cancelAnimationFrame(frame);
  }, [queue, chapter, blocked, mode]);
  useLayoutEffect(() => {
    const reset = () => queue.reset();
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      reset();
    };
  }, [queue]);
  return queue;
}

export type ReaderSyncNotice = { kind: "error" | "conflict"; text: string };

// Both readers reserve the same 24px header. A warning may borrow its title
// only while the full line fits above the live frame and no other layer owns it.
export function useRunningNotice(
  notice: ReaderSyncNotice | null | undefined,
  frame: { current: HTMLElement | null },
  free: boolean,
  ownerDialog?: { current: HTMLDialogElement | null },
) {
  const title = useRef<HTMLDivElement>(null);
  const [clear, setClear] = useState(false);
  useLayoutEffect(() => {
    const line = title.current;
    const body = frame.current;
    if (!notice || !free || !line || !body) {
      setClear(false);
      return;
    }
    const check = () => {
      const covered = Array.from(document.querySelectorAll(modal)).some(
        (el) => el !== ownerDialog?.current,
      );
      const bounds = line.getBoundingClientRect();
      setClear(
        !document.hidden &&
          !covered &&
          window.getSelection()?.isCollapsed !== false &&
          bounds.height >= 22 &&
          bounds.width >= notice.text.length * 12 &&
          bounds.top >= 0 &&
          bounds.top + 22 <= body.getBoundingClientRect().top,
      );
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(body);
    observer.observe(line);
    document.addEventListener("selectionchange", check);
    document.addEventListener("visibilitychange", check);
    document.addEventListener("toggle", check, true);
    document.addEventListener("close", check, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("selectionchange", check);
      document.removeEventListener("visibilitychange", check);
      document.removeEventListener("toggle", check, true);
      document.removeEventListener("close", check, true);
    };
  }, [notice, free, frame, ownerDialog]);
  return { title, warning: free && clear ? notice : null };
}

interface ReaderScope {
  ownerDialog?: { current: HTMLDialogElement | null };
  active?: boolean;
}

function placedViewport(
  live: ReaderViewport | null | undefined,
  chapter: ReaderChapter | undefined,
): live is ReaderViewport {
  return !!(
    live &&
    live.placed !== false &&
    chapter &&
    !chapter.deferred &&
    !chapter.windowInvalidated?.aborted &&
    (!live.chapterKey || live.chapterKey === chapter.key)
  );
}

export function useReadingProgress(
  reader: UnifiedReaderViewProps,
  ordinal: number,
  {
    ownerDialog,
    active = true,
    paused = false,
    viewport,
  }: ReaderScope & { paused?: boolean; viewport?: { current: ReaderViewport | null } } = {},
) {
  const tracker = useRef<ReadingSessionTracker | null>(null);
  if (!tracker.current) tracker.current = new ReadingSessionTracker(loadReadingIdleMinutes());
  const pending = useRef<number | undefined>(undefined);
  const awaitingPosition = useRef<ReadingInterval[]>([]);
  const cancel = useCallback(() => {
    window.clearTimeout(pending.current);
    pending.current = undefined;
  }, []);
  const last = useRef<{
    chapter: ReaderChapter;
    ordinal: number;
    position: Partial<ReaderPosition>;
    fraction: number;
  } | null>(null);
  function progressTitle(chapter: ReaderChapter, position?: Partial<ReaderPosition>) {
    return resolveReaderTitle({
      chapter,
      ...readerTitleContextAt(
        reader.logicalToc,
        chapter,
        position?.paragraphIndex,
        position?.startUtf16,
      ),
      surface: "navigation",
    });
  }
  const commit = (
    next: number,
    completed?: ReaderChapter,
    target?: ReaderPosition,
    ready?: ReaderChapter,
    final = false,
  ) => {
    if (!active || (ownerDialog && !ownerDialog.current?.open)) return;
    let chapter = ready ?? reader.chapters[next];
    if (!chapter) return;
    const live = next === ordinal && !target ? viewport?.current : null;
    let position: Partial<ReaderPosition> | undefined = target;
    let fraction = 1;
    if (target) {
      // The navigation owner loads and validates the physical window first.
      // A late request must never write its coordinates against a different body.
      if (
        chapter.deferred ||
        chapter.windowInvalidated?.aborted ||
        (target.chapterKey
          ? target.chapterKey !== chapter.key
          : target.chapterIndex !== chapter.index)
      )
        return;
      const value = target.chapterFraction;
      fraction =
        target.landing === "chapter-end" || target.atEnd
          ? 1
          : value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
            ? value
            : 0;
    } else if (viewport) {
      if (!placedViewport(live, chapter)) {
        // A missing handle during hydration is not the end of the chapter.
        const point = last.current;
        if (!final || !point || point.chapter.windowInvalidated?.aborted) return;
        ({ chapter, ordinal: next, position, fraction } = point);
      } else {
        position = live.snapshot();
        fraction = live.fraction();
        if (!Number.isFinite(fraction)) return;
      }
    }
    if (position) last.current = { chapter, ordinal: next, position, fraction };
    cancel();
    const intervals = awaitingPosition.current.concat(
      final ? tracker.current!.pause() : tracker.current!.drain(false),
    );
    awaitingPosition.current = [];
    const totalSeconds = intervals.reduce((sum, item) => sum + item.creditedSeconds, 0);
    const finished =
      !!completed &&
      completed.index === chapter.index &&
      next === reader.chapters.length - 1 &&
      reader.book.completedChapterKeys.length >= reader.chapters.length - 1;
    reader.onSaveProgress({
      chapterIndex: chapter.index,
      chapterKey: chapter.key,
      chapterTitle: progressTitle(chapter, position),
      ...readingPoint(chapter, position),
      progressPercent: readingPercent(
        next,
        reader.chapters.length,
        fraction,
        finished || reader.book.isFinished,
      ),
      ...(completed ? { completedChapterKey: completed.key } : {}),
      ...(intervals.length > 0 ? { intervals, elapsedSeconds: totalSeconds } : {}),
    });
  };
  const latest = useRef(() => commit(ordinal));
  const flushPaused = (drained: readonly ReadingInterval[]) => {
    const live = viewport?.current;
    const chapter = reader.chapters[ordinal];
    // During a window swap, retain the last physical coordinate as a unit.
    // Mixing the new chapter with an old fraction would save a false opening.
    const point =
      chapter && placedViewport(live, chapter)
        ? { chapter, ordinal, position: live.snapshot(), fraction: live.fraction() }
        : last.current;
    const intervals = awaitingPosition.current.concat(drained);
    if (!point || point.chapter.windowInvalidated?.aborted || !Number.isFinite(point.fraction)) {
      awaitingPosition.current = intervals;
      return;
    }
    awaitingPosition.current = [];
    last.current = point;
    const totalSeconds = intervals.reduce((sum, item) => sum + item.creditedSeconds, 0);
    reader.onSaveProgress({
      chapterIndex: point.chapter.index,
      chapterKey: point.chapter.key,
      chapterTitle: progressTitle(point.chapter, point.position),
      ...readingPoint(point.chapter, point.position),
      progressPercent: readingPercent(
        point.ordinal,
        reader.chapters.length,
        point.fraction,
        reader.book.isFinished,
      ),
      intervals,
      elapsedSeconds: totalSeconds,
    });
  };
  const latestFlushPaused = useRef(flushPaused);
  useLayoutEffect(() => {
    latest.current = () => commit(ordinal);
    latestFlushPaused.current = flushPaused;
  });
  const touchActivity = useCallback((readChars = 0) => {
    tracker.current?.setIdleMinutes(loadReadingIdleMinutes());
    tracker.current?.touchActivity(readChars);
  }, []);
  // Save after actual movement settles, with one write for a burst of turns or a fling.
  const checkpoint = useCallback(
    (readChars = 0) => {
      touchActivity(readChars);
      cancel();
      pending.current = window.setTimeout(() => latest.current(), 1200);
    },
    [cancel, touchActivity],
  );
  useLayoutEffect(() => cancel, [active, cancel]);
  useEffect(() => {
    const owner = ownerDialog?.current;
    const isVisible = () =>
      active && !paused && !document.hidden && (!ownerDialog || !!owner?.open);
    function sync(visible: boolean) {
      tracker.current?.setIdleMinutes(loadReadingIdleMinutes());
      if (!active || paused || !visible || (ownerDialog && !owner?.open)) {
        const drained = tracker.current?.pause() ?? [];
        if (drained.length > 0 && active) latestFlushPaused.current(drained);
      } else {
        tracker.current?.resume();
      }
    }
    const onToggle = () => sync(!document.hidden);
    onToggle();
    if (!active) return;
    owner?.addEventListener("toggle", onToggle);
    const unsubscribe = observeReadingVisibility(sync);
    // Lightweight 30-second local checkpoint so abrupt kills never lose minutes of reading.
    const timer = window.setInterval(() => {
      if (isVisible()) latest.current();
    }, 30_000);
    return () => {
      clearInterval(timer);
      owner?.removeEventListener("toggle", onToggle);
      unsubscribe();
    };
  }, [active, paused, ownerDialog]);
  return {
    commit,
    checkpoint,
    touchActivity,
    liveSeconds: () => tracker.current?.liveSeconds() ?? 0,
    flush: () => commit(ordinal, undefined, undefined, undefined, true),
  };
}

/** Shared by note jumps and history entries. Older books only specify a paragraph. */
export function noteJumpLocation(
  chapterIndex: number,
  paragraphIndex: number,
  startUtf16 = 0,
  chapterKey?: string,
): ReaderLocation {
  return {
    chapterIndex,
    ...(chapterKey && { chapterKey }),
    paragraphIndex,
    startUtf16: Number.isSafeInteger(startUtf16) && startUtf16 >= 0 ? startUtf16 : 0,
    status: "attached",
  };
}

interface InputOptions extends ReaderScope {
  ownerKey?: string | number;
  canTurn?: () => boolean;
  rtl: boolean;
  blocked: boolean;
  swipe: boolean;
  volume: boolean;
  oneHand: boolean;
  zone?: "narrow" | "normal" | "wide";
  turn: (delta: -1 | 1) => boolean | void;
  onInlineHit?: (x: number, y: number, coarse: boolean) => boolean;
  queue: ReturnType<typeof useTurnQueue>;
  motion: () => ReaderViewport["motion"];
  back: () => void;
  toggle: () => void;
  zoomImage: (src: string, alt: string, gesture?: ImagePinch) => void;
  search?: () => void;
  bookmark?: () => void;
  dismissSelection: () => boolean;
}

const interactive =
  'button, a, input, select, textarea, [role=button], [data-reader-interactive], [contenteditable]:not([contenteditable="false"])';
const modal = 'dialog[open], [aria-modal="true"], .inline-note-popover, .annotation-modal';
const turnKeys = new Set(["ArrowLeft", "ArrowRight", "PageUp", "PageDown", " "]);
const readerBoundary =
  ".reader-frame, .reader-stage, .ps-work-frame, .ps-work-canvas, .ps-reader-root";

function ownsScroll(target: Element | null) {
  if (
    target?.closest(
      ".reader-pinned-pane, .reader-pane-scroll, .inline-note-host, .inline-note-popover",
    )
  )
    return true;
  // A nested scroller keeps its keys even at the beginning or end of its range.
  for (let el = target; el && el !== document.body; el = el.parentElement) {
    if (el.matches(readerBoundary)) break;
    const { overflowX, overflowY } = getComputedStyle(el);
    if (
      ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) ||
      ((overflowX === "auto" || overflowX === "scroll") && el.scrollWidth > el.clientWidth)
    )
      return true;
  }
  return false;
}

export type ImagePinch = { subscribe: (setScale: (value: number) => void) => () => void };
// Capture on the window during the hand-off. Both pointers still belong to
// the original page, even if the lazy lightbox mounts several frames later.
export function beginImagePinch(
  first: { id: number; x: number; y: number },
  second: ReactPointerEvent,
): ImagePinch {
  const points = new Map([
    [first.id, { x: first.x, y: first.y }],
    [second.pointerId, { x: second.clientX, y: second.clientY }],
  ]);
  const distance = () => {
    const [a, b] = points.values();
    return Math.hypot(a!.x - b!.x, a!.y - b!.y);
  };
  const start = Math.max(1, distance());
  let scale = 1;
  let publish: ((value: number) => void) | undefined;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const stop = () => controller.abort();
  const end = (e: PointerEvent) => {
    if (points.has(e.pointerId)) stop();
  };
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!points.has(event.pointerId)) return;
      points.set(event.pointerId, { x: event.clientX, y: event.clientY });
      scale = Math.max(1, Math.min(5, distance() / start));
      publish?.(scale);
    },
    options,
  );
  window.addEventListener("pointerup", end, options);
  window.addEventListener("pointercancel", end, options);
  window.addEventListener("blur", stop, { signal: controller.signal });
  window.addEventListener("pagehide", stop, options);
  return {
    subscribe(listener) {
      publish = listener;
      listener(scale);
      return () => {
        publish = undefined;
      };
    },
  };
}
function turnBlocked(target: Element | null) {
  return (
    window.getSelection()?.isCollapsed === false ||
    !!target?.closest(interactive) ||
    ownsScroll(target)
  );
}

export function readerKeyBlocked(event: KeyboardEvent, ownerDialog: ReaderScope["ownerDialog"]) {
  if (event.defaultPrevented || event.isComposing) return true;
  const target = event.target instanceof Element ? event.target : null;
  if (
    turnKeys.has(event.key) &&
    (event.altKey ||
      turnBlocked(target) ||
      (target !== document.activeElement && ownsScroll(document.activeElement)))
  )
    return true;
  return readerLayerBlocked(ownerDialog, target);
}

function readerLayerBlocked(ownerDialog: ReaderScope["ownerDialog"], target: Element | null) {
  if (!ownerDialog) return !!(target?.closest(modal) || document.querySelector?.(modal));
  const owner = ownerDialog.current;
  if (!owner?.open || document.activeElement?.closest(modal) !== owner) return true;
  if (target && target.closest(modal) !== owner) return true;
  // A native modal beneath the reader (e.g. the Salon drawer) cannot take focus.
  // A modal above it moves focus out of the owner, even when rendered in a portal.
  return Array.from(document.querySelectorAll(modal)).some(
    (layer) => !layer.contains(owner) && (owner.contains(layer) || !layer.matches("dialog:modal")),
  );
}

function coarsePointer(type: string) {
  return type
    ? type === "touch" || type === "pen"
    : !!window.matchMedia?.("(pointer: coarse)").matches;
}

function imageTapAt(image: HTMLElement, event: MouseEvent, pointerType: string): ImageTap {
  return { image, x: event.clientX, y: event.clientY, pointerType, time: performance.now() };
}

export function useReaderInputs(options: InputOptions) {
  const {
    ownerDialog,
    active = true,
    rtl,
    swipe,
    blocked,
    volume,
    oneHand,
    turn,
    dismissSelection,
  } = options;
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const pointer = useRef<{
    width: number;
    x: number;
    y: number;
    id: number;
    lastX: number;
    lastY: number;
    state: ReaderGesture;
    image: HTMLElement | null;
    secondTap: boolean;
    direction: 1 | -1;
    preview?: ReaderViewport["motion"];
    started: number;
  } | null>(null);
  const suppressClick = useRef(0);
  const suppressNextClick = useCallback(() => {
    suppressClick.current = performance.now() + 500;
  }, []);
  const pointerType = useRef("");
  const pendingTap = useRef<(ImageTap & { timer: number }) | null>(null);
  const cancelTap = useCallback(() => {
    if (pendingTap.current) window.clearTimeout(pendingTap.current.timer);
    pendingTap.current = null;
  }, []);
  const resetPointer = useCallback(() => {
    const drag = pointer.current;
    if (!drag) return;
    drag.preview?.reset();
    pointer.current = null;
    suppressNextClick();
  }, [suppressNextClick]);
  useLayoutEffect(() => {
    const clear = () => {
      cancelTap();
      resetPointer();
    };
    window.addEventListener("resize", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.removeEventListener("resize", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", clear);
      clear();
    };
  }, [active, blocked, swipe, rtl, cancelTap, resetPointer, options.ownerKey]);
  function zoom(image: HTMLElement, gesture?: ImagePinch) {
    const img = image instanceof HTMLImageElement ? image : image.querySelector("img");
    if (img && img.isConnected) options.zoomImage(img.currentSrc || img.src, img.alt, gesture);
  }
  function inOverlay(target: Element) {
    const layer = target.closest(modal);
    return layer && layer !== ownerDialog?.current;
  }
  function tapImage(tap: ImageTap, stage: HTMLElement, secondTap = false) {
    const { image, x, y } = tap;
    const previous = pendingTap.current;
    cancelTap();
    if (options.onInlineHit?.(x, y, coarsePointer(tap.pointerType))) return;
    if (secondTap || isImageDoubleTap(previous, tap)) {
      zoom(image);
      return;
    }
    // Only text taps toggle the HUD. The center of an image advances one page.
    const delta = tapTurn(x, stage.getBoundingClientRect(), rtl, oneHand, options.zone) || 1;
    const timer = window.setTimeout(() => {
      if (pendingTap.current?.timer !== timer) return;
      pendingTap.current = null;
      const current = latest.current;
      if (
        !image.isConnected ||
        current.active === false ||
        readerLayerBlocked(current.ownerDialog, image) ||
        window.getSelection()?.isCollapsed === false ||
        current.blocked ||
        current.canTurn?.() === false
      )
        return;
      current.turn(delta);
    }, imageDoubleTapMs);
    pendingTap.current = { ...tap, timer };
  }
  useEffect(() => {
    if (!active) return;
    const keyDown = (e: KeyboardEvent) => {
      const { back, blocked, bookmark, search, turn, toggle, rtl } = latest.current;
      cancelTap();
      if (readerKeyBlocked(e, ownerDialog)) return;
      if (e.key === "Escape") {
        if (!e.repeat) back();
        return;
      }
      if (
        blocked ||
        document.activeElement?.closest(interactive) ||
        (e.target instanceof Element && e.target.closest(interactive))
      )
        return;
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "f" && search) {
          e.preventDefault();
          search();
        }
        if (e.key.toLowerCase() === "d" && bookmark) {
          e.preventDefault();
          bookmark();
        }
        return;
      }
      if (
        e.key === "Enter" &&
        !e.altKey &&
        !turnBlocked(e.target instanceof Element ? e.target : null)
      ) {
        e.preventDefault();
        toggle();
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLButtonElement>(
              ".reader-top button, .ps-work-hud[data-visible=true] .ps-work-top button",
            )
            ?.focus({ preventScroll: true }),
        );
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        turn((e.key === "ArrowLeft") === rtl ? 1 : -1);
      } else if (e.key === "PageDown" || e.key === "PageUp" || e.key === " ") {
        e.preventDefault();
        turn(e.key === "PageUp" || (e.key === " " && e.shiftKey) ? -1 : 1);
      }
    };
    const volumeKey = (event: Event) => {
      const { blocked, turn } = latest.current;
      cancelTap();
      if (
        blocked ||
        readerLayerBlocked(ownerDialog, document.activeElement) ||
        turnBlocked(document.activeElement)
      )
        return;
      const detail = (event as CustomEvent).detail;
      const key = detail?.direction ?? detail?.key ?? detail;
      if (key === "up" || key === "volumeUp" || key === "previous" || key === -1) turn(-1);
      if (key === "down" || key === "volumeDown" || key === "next" || key === 1) turn(1);
    };
    window.addEventListener("keydown", keyDown);
    if (volume) window.addEventListener("ps-native-volume-key", volumeKey);
    return () => {
      window.removeEventListener("keydown", keyDown);
      if (volume) window.removeEventListener("ps-native-volume-key", volumeKey);
    };
  }, [active, ownerDialog, volume, cancelTap]);
  function end(e: ReactPointerEvent<HTMLDivElement>, cancel: boolean) {
    const drag = pointer.current;
    if (!drag || e.pointerId !== drag.id) return;
    if (cancel || !active || blocked || readerLayerBlocked(ownerDialog, e.target as Element)) {
      cancelTap();
      resetPointer();
      return;
    }
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    // A fast swipe can go straight from down to up on a busy WebView.
    const movedOnRelease = drag.state === "TapCandidate" && !withinTapSlop(dx, dy);
    if (movedOnRelease) drag.state = "Undecided";
    pointer.current = null;
    // On touch, the browser can omit click for a tap immediately after a
    // swipe. Resolve the illustration on release and consume any later click.
    if (drag.state === "TapCandidate" && drag.image) {
      suppressNextClick();
      if (
        e.altKey ||
        options.canTurn?.() === false ||
        window.getSelection()?.isCollapsed === false ||
        dismissSelection()
      )
        return;
      tapImage(imageTapAt(drag.image, e, e.pointerType), e.currentTarget, drag.secondTap);
      return;
    }
    if (drag.state !== "TapCandidate") suppressNextClick();
    const rightward = dx > 0;
    const direction = rightward === rtl ? 1 : -1;
    if (
      swipe &&
      (drag.state === "PageDrag" || (movedOnRelease && e.timeStamp - drag.started <= 450)) &&
      options.canTurn?.() !== false &&
      !e.altKey &&
      window.getSelection()?.isCollapsed !== false &&
      horizontalDrag(dx, dy) &&
      commitDrag(Math.abs(dx), drag.width, !!drag.image) &&
      (movedOnRelease ? options.queue.interrupt() : direction === drag.direction) &&
      turn(direction) !== false
    )
      return;
    drag.preview?.rollback();
  }
  return {
    onWheelCapture(e: WheelEvent<HTMLDivElement>) {
      cancelTap();
      const target = e.target as Element;
      // Dialog portals bubble through React. Keep their own zoom and scroll handlers live.
      if (inOverlay(target)) return;
      // Keep the frame's wheel-to-page handler out of nested scroll gestures.
      // Leave the browser's native scrolling and zooming intact.
      if (
        !active ||
        blocked ||
        readerLayerBlocked(ownerDialog, target) ||
        e.altKey ||
        turnBlocked(target)
      )
        e.stopPropagation();
    },
    onPointerDownCapture(e: ReactPointerEvent<HTMLDivElement>) {
      // A reference may stop propagation before the stage's pointerdown.
      const target = e.target as Element;
      if (inOverlay(target) || (target.closest(interactive) && !readerImageTarget(target))) {
        cancelTap();
        resetPointer();
        suppressNextClick();
      }
    },
    onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
      const previous = pendingTap.current;
      cancelTap();
      if (e.isPrimary) {
        resetPointer();
        pointerType.current = e.pointerType;
        suppressClick.current = 0;
      }
      const target = e.target as Element;
      if (!active || blocked || readerLayerBlocked(ownerDialog, target)) {
        resetPointer();
        suppressNextClick();
        return;
      }
      const image = readerImageTarget(target);
      if (!e.isPrimary) {
        suppressNextClick();
        const drag = pointer.current;
        if (drag) {
          if (drag.state === "TextSelection" || drag.state === "ImageZoom") return;
          drag.state = "ImageZoom";
          drag.preview?.reset();
          delete drag.preview;
          const subject = drag.image ?? image;
          if (subject && window.getSelection()?.isCollapsed !== false) {
            zoom(subject, beginImagePinch({ id: drag.id, x: drag.lastX, y: drag.lastY }, e));
          }
        }
        return;
      }
      if (e.button !== 0 || e.altKey || options.canTurn?.() === false) return;
      if (!image && (!swipe || e.pointerType === "mouse")) return;
      const control = target.closest(interactive);
      const state = gestureStart(
        window.getSelection()?.isCollapsed === false,
        (!!control && control !== image) || (!image && ownsScroll(target)),
        false,
      );
      if (state === "InteractiveControl") return;
      pointer.current = {
        width: e.currentTarget.clientWidth,
        x: e.clientX,
        y: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        id: e.pointerId,
        state,
        image,
        secondTap: !!image && isImageDoubleTap(previous, imageTapAt(image, e, e.pointerType)),
        direction: 1,
        started: e.timeStamp,
      };
      if (image && state === "TapCandidate") image.setPointerCapture?.(e.pointerId);
    },
    onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
      const drag = pointer.current;
      if (!drag || e.pointerId !== drag.id) return;
      if (!active || blocked || inOverlay(e.target as Element)) {
        resetPointer();
        return;
      }
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      const previous = drag.state;
      if (previous === "TapCandidate" && !drag.image && e.timeStamp - drag.started > 450) {
        drag.state = "TextSelection";
        return;
      }
      drag.state = moveGesture(
        previous === "TapCandidate" && !withinTapSlop(dx, dy) ? "Undecided" : previous,
        dx,
        dy,
        window.getSelection()?.isCollapsed === false,
      );
      if (!swipe && drag.state === "PageDrag") drag.state = "NativeScroll";
      if (drag.state !== "TapCandidate") cancelTap();
      if (drag.state !== "PageDrag") {
        if (previous === "PageDrag") {
          drag.preview?.reset();
          delete drag.preview;
        }
        return;
      }
      if (previous !== "PageDrag") {
        if (options.canTurn?.() === false || !options.queue.interrupt()) {
          drag.state = "NativeScroll";
          return;
        }
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.preview = options.motion();
      }
      const rightward = dx > 0;
      drag.direction = rightward === rtl ? 1 : -1;
      drag.preview?.drag(drag.direction, dx);
    },
    onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => {
      // Ignore the child's implicit capture loss during transfer to the stage.
      if (e.target === e.currentTarget || !e.currentTarget.hasPointerCapture?.(e.pointerId))
        end(e, true);
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => end(e, true),
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => end(e, false),
    // Capture before a child button can open its lightbox. A fresh pointerdown
    // clears suppression, so even rapid consecutive turns remain independent.
    onClickCapture(e: MouseEvent<HTMLDivElement>) {
      const target = e.target as Element;
      if (inOverlay(target)) return cancelTap();
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (readerLayerBlocked(ownerDialog, target)) {
        cancelTap();
        return consume();
      }
      if (e.detail === 0) return cancelTap();
      const image = readerImageTarget(target);
      const control = target.closest(interactive);
      if (control && control !== image) return cancelTap();
      if (performance.now() < suppressClick.current) {
        suppressClick.current = 0;
        consume();
        return;
      }
      // A compatibility click may target the stage rather than the captured image.
      if (!image) return cancelTap();
      if (
        !active ||
        blocked ||
        options.canTurn?.() === false ||
        e.altKey ||
        window.getSelection()?.isCollapsed === false ||
        dismissSelection()
      ) {
        consume();
        return;
      }
      consume();
      const type = (e.nativeEvent as PointerEvent | undefined)?.pointerType || pointerType.current;
      tapImage(imageTapAt(image, e, type), e.currentTarget);
    },
    onClick(e: MouseEvent<HTMLDivElement>) {
      const target = e.target as Element;
      if (
        !active ||
        e.defaultPrevented ||
        e.altKey ||
        target.closest(interactive) ||
        readerLayerBlocked(ownerDialog, target)
      )
        return;
      if (dismissSelection() || blocked || turnBlocked(target)) return;
      const type = (e.nativeEvent as PointerEvent | undefined)?.pointerType || pointerType.current;
      const coarse = coarsePointer(type);
      if (e.detail !== 0 && options.onInlineHit?.(e.clientX, e.clientY, coarse)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const delta = tapTurn(
        e.clientX,
        e.currentTarget.getBoundingClientRect(),
        rtl,
        oneHand,
        options.zone,
      );
      if (delta) turn(delta);
      else options.toggle();
    },
  };
}
