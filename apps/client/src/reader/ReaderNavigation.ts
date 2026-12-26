import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent,
} from "react";
import { releaseVelocity, rubberband, settle, type MotionSample } from "../lib/motion";
import { readingPoint, readingPercent } from "./reading-progress";
import type { ReaderChapter } from "@/ports/types";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import { observeReadingVisibility } from "./readingClock";
import type { ReaderPosition } from "./readerAnchor";

export type { ReaderPosition } from "./readerAnchor";

export interface ReaderViewport {
  snapshot: () => Omit<ReaderPosition, "chapterIndex">;
  fraction: () => number;
  turn: (delta: -1 | 1) => boolean;
}

interface ReaderScope {
  ownerDialog?: { current: HTMLDialogElement | null };
  active?: boolean;
}

export function useReadingProgress(
  reader: UnifiedReaderViewProps,
  ordinal: number,
  {
    ownerDialog,
    active = true,
    viewport,
  }: ReaderScope & { viewport?: { current: ReaderViewport | null } } = {},
) {
  const start = useRef<number | null>(document.hidden || !active ? null : performance.now());
  const accrued = useRef(0);
  const pending = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => {
    window.clearTimeout(pending.current);
    pending.current = undefined;
  }, []);
  const commit = (
    next: number,
    completed?: ReaderChapter,
    target?: ReaderPosition,
    ready?: ReaderChapter,
  ) => {
    if (!active || (ownerDialog && !ownerDialog.current?.open)) return;
    cancel();
    const chapter = ready ?? reader.chapters[next];
    if (!chapter) return;
    const now = performance.now();
    if (start.current !== null) {
      accrued.current += Math.max(0, now - start.current);
      start.current = now;
    }
    const seconds = Math.floor(accrued.current / 1000);
    if (seconds >= 10) accrued.current -= seconds * 1000;
    const live = next === ordinal && !target ? viewport?.current : null;
    const position = target ?? live?.snapshot();
    const fraction = live?.fraction() ?? (target?.atEnd || !viewport?.current ? 1 : 0);
    const finished =
      !!completed &&
      completed.index === chapter.index &&
      next === reader.chapters.length - 1 &&
      reader.book.completedChapterKeys.length >= reader.chapters.length - 1;
    reader.onSaveProgress({
      chapterIndex: chapter.index,
      chapterKey: chapter.key,
      chapterTitle: chapter.title,
      ...readingPoint(chapter, position),
      progressPercent: readingPercent(
        next,
        reader.chapters.length,
        fraction,
        finished || reader.book.isFinished,
      ),
      ...(completed ? { completedChapterKey: completed.key } : {}),
      ...(seconds >= 10 ? { elapsedSeconds: seconds } : {}),
    });
  };
  const latest = useRef(() => commit(ordinal));
  useLayoutEffect(() => {
    latest.current = () => commit(ordinal);
  });
  // A long chapter can take much longer than the interval below. Save after
  // actual movement settles, with one write for a burst of turns or a fling.
  const checkpoint = useCallback(() => {
    cancel();
    pending.current = window.setTimeout(() => latest.current(), 1200);
  }, [cancel]);
  useLayoutEffect(() => cancel, [active, cancel]);
  useEffect(() => {
    const owner = ownerDialog?.current;
    function sync(visible: boolean) {
      if (!active || !visible || (ownerDialog && !owner?.open)) {
        if (start.current !== null) {
          accrued.current += Math.max(0, performance.now() - start.current);
          start.current = null;
          if (active) latest.current();
        }
      } else start.current ??= performance.now();
    }
    const onToggle = () => sync(!document.hidden);
    onToggle();
    if (!active) return;
    owner?.addEventListener("toggle", onToggle);
    const unsubscribe = observeReadingVisibility(sync);
    const timer = window.setInterval(() => {
      if (start.current !== null && !document.hidden) latest.current();
    }, 300000);
    return () => {
      clearInterval(timer);
      owner?.removeEventListener("toggle", onToggle);
      unsubscribe();
    };
  }, [active, ownerDialog]);
  return { commit, checkpoint };
}

interface InputOptions extends ReaderScope {
  rtl: boolean;
  blocked: boolean;
  swipe: boolean;
  volume: boolean;
  oneHand: boolean;
  turn: (delta: -1 | 1) => void;
  /** 前后都没有内容时，拖动改为带阻力。 */
  atEdge?: (delta: -1 | 1) => boolean;
  back: () => void;
  toggle: () => void;
  search: () => void;
  bookmark: () => void;
  dismissSelection: () => boolean;
}

const surfaces = ".ps-reader-paginated-track, .ps-work-leaf";
const offsetX = (surface: Element | null) =>
  surface ? new DOMMatrixReadOnly(getComputedStyle(surface).transform).m41 : 0;
const interactive =
  'button, a, input, select, textarea, [role=button], [data-reader-interactive], [contenteditable]:not([contenteditable="false"])';
const modal = 'dialog[open], [aria-modal="true"]';

export function readerKeyBlocked(event: KeyboardEvent, ownerDialog: ReaderScope["ownerDialog"]) {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    (typeof HTMLElement.prototype.showPopover === "function" &&
      document.querySelector(".inline-note-popover:popover-open"))
  )
    return true;
  const target = event.target instanceof Element ? event.target : null;
  if (!ownerDialog) return !!(target?.closest(modal) || document.querySelector(modal));
  const owner = ownerDialog.current;
  if (!owner?.open || document.activeElement?.closest(modal) !== owner) return true;
  if (target && target.closest(modal) !== owner) return true;
  // A native modal beneath the reader (e.g. the Salon drawer) cannot take focus.
  // A modal above it moves focus out of the owner, even when rendered in a portal.
  return Array.from(document.querySelectorAll(modal)).some(
    (layer) => !layer.contains(owner) && (owner.contains(layer) || !layer.matches("dialog:modal")),
  );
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
    atEdge,
    back,
    toggle,
    search,
    bookmark,
    dismissSelection,
  } = options;
  const pointer = useRef<{
    x: number;
    y: number;
    id: number;
    locked: boolean;
    /** 锁定方向时手指的位置，以及页面当时离静止位置还有多远。 */
    from: number;
    held: number;
    offset: number;
    edges: { back: boolean; ahead: boolean };
    samples: MotionSample[];
  } | null>(null);
  const suppressClick = useRef(0);
  const settling = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    const keyDown = (e: KeyboardEvent) => {
      if (readerKeyBlocked(e, ownerDialog)) return;
      if (e.key === "Escape") {
        back();
        return;
      }
      if (
        blocked ||
        document.activeElement?.closest(interactive) ||
        (e.target instanceof Element && e.target.closest(interactive))
      )
        return;
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "f") {
          e.preventDefault();
          search();
        }
        if (e.key.toLowerCase() === "d") {
          e.preventDefault();
          bookmark();
        }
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
      if (blocked) return;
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
  }, [active, back, blocked, bookmark, ownerDialog, rtl, search, turn, volume]);
  function end(e: ReactPointerEvent<HTMLDivElement>, cancel: boolean) {
    const drag = pointer.current;
    if (!drag || e.pointerId !== drag.id) return;
    pointer.current = null;
    const root = e.currentTarget;
    const velocity = drag.locked ? releaseVelocity(drag.samples, performance.now()) : 0;
    // 按松手时的速度预估会停在哪里；往回拨就不翻。
    const dx = e.clientX - drag.x;
    const landing = dx + velocity * 180;
    const delta = dx > 0 === rtl ? 1 : -1;
    const turning =
      active &&
      drag.locked &&
      !cancel &&
      landing > 0 === dx > 0 &&
      Math.abs(landing) > Math.min(84, window.innerWidth * 0.2) &&
      !drag.edges[delta > 0 ? "ahead" : "back"];
    if (drag.locked) {
      const rest = turning ? Math.sign(dx) * root.clientWidth : 0;
      const { ms, ease } = settle(
        Math.abs(rest - drag.offset),
        velocity * Math.sign(rest - drag.offset),
      );
      root.style.setProperty("--turn-ms", `${ms}ms`);
      root.style.setProperty("--turn-ease", ease);
      clearTimeout(settling.current);
      settling.current = window.setTimeout(() => {
        root.style.removeProperty("--turn-ms");
        root.style.removeProperty("--turn-ease");
      }, ms);
    }
    root.style.removeProperty("--reader-drag");
    root.removeAttribute("data-dragging");
    if (!active || !drag.locked || cancel) return;
    suppressClick.current = performance.now() + 150;
    if (turning) turn(delta);
  }
  return {
    onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
      if (
        !active ||
        !swipe ||
        blocked ||
        e.button !== 0 ||
        !e.isPrimary ||
        e.pointerType === "mouse" ||
        (e.target as Element).closest(interactive) ||
        window.getSelection()?.toString()
      )
        return;
      pointer.current = {
        x: e.clientX,
        y: e.clientY,
        id: e.pointerId,
        locked: false,
        from: e.clientX,
        held: 0,
        offset: 0,
        edges: { back: false, ahead: false },
        samples: [],
      };
    },
    onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
      const drag = pointer.current;
      if (!active || !drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!drag.locked) {
        if (
          (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) ||
          window.getSelection()?.toString()
        ) {
          pointer.current = null;
          return;
        }
        if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
        drag.locked = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        // 翻页动画还没停就按住：从页面此刻的位置接着拖，不先跳到终点。
        const surface = e.currentTarget.querySelector(surfaces);
        const live = offsetX(surface);
        e.currentTarget.dataset.dragging = "true";
        drag.held = live - offsetX(surface);
        drag.from = e.clientX;
        drag.edges = { back: !!atEdge?.(-1), ahead: !!atEdge?.(1) };
      }
      const moved = e.clientX - drag.from + drag.held;
      drag.offset = drag.edges[moved > 0 === rtl ? "ahead" : "back"]
        ? rubberband(moved, window.innerWidth)
        : moved;
      drag.samples = [...drag.samples.slice(-11), { at: performance.now(), pos: e.clientX }];
      e.currentTarget.style.setProperty("--reader-drag", `${drag.offset}px`);
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => end(e, true),
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => end(e, false),
    onClick(e: MouseEvent<HTMLDivElement>) {
      if (!active) return;
      if (performance.now() < suppressClick.current || (e.target as Element).closest(interactive))
        return;
      if (dismissSelection() || window.getSelection()?.toString() || blocked) return;
      const ratio = e.clientX / Math.max(1, window.innerWidth);
      if (ratio < 0.28 || ratio > 0.72) turn(oneHand || ratio < 0.28 === rtl ? 1 : -1);
      else toggle();
    },
  };
}
