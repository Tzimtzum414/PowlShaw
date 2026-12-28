import { useSyncExternalStore, useEffect } from "react";
import { preserveReadingScrollPosition } from "./reading-fonts";

const key = "ps_book_layout_v1";
const listeners = new Set<() => void>();
let snapshot: string | undefined;
const server = () => "{}";
function read() {
  if (snapshot !== undefined) return snapshot;
  try {
    return localStorage.getItem(key) ?? server();
  } catch {
    return server();
  }
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  const sync = (e: StorageEvent) => {
    if (e.key === key || e.key === null) {
      snapshot = undefined;
      fn();
    }
  };
  window.addEventListener("storage", sync);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", sync);
  };
}
export function parseBookLayout(raw: string) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return defaults;
  }
  const number = (value: unknown, min: number, max: number) =>
    typeof value === "number" && value >= min && value <= max ? value : null;
  return {
    width: number(data?.width, 360, 720),
    gutter: number(data?.gutter, 8, 64),
    gap: number(data?.gap, 0, 3),
    leading: number(data?.leading, 1.2, 3),
    guide: data?.guide === true,
    turn: data?.turn === true,
  };
}
const defaults = { width: null, gutter: null, gap: null, leading: null, guide: false, turn: false };
export function useBookLayout() {
  return parseBookLayout(useSyncExternalStore(subscribe, read, server));
}
export function setBookLayout(patch: Partial<ReturnType<typeof parseBookLayout>>) {
  preserveReadingScrollPosition(() => {
    snapshot = JSON.stringify({ ...parseBookLayout(read()), ...patch });
    try {
      localStorage.setItem(key, snapshot);
    } catch {
      /* tab only */
    }
    listeners.forEach((fn) => fn());
  });
}

export function useBookGestures(turn: boolean, guide: boolean, path: string) {
  useEffect(() => {
    if (!turn && !guide) return;
    let current: HTMLElement | null = null;
    let timer = 0;
    const prose = ".ps-reading-chapter-prose, .ps-work-body";
    const imageFlow = prose + ", .ps-long-gallery-flow";
    let pendingTap = 0;
    const cancelTap = () => window.clearTimeout(pendingTap);
    const busy = () =>
      !!document.querySelector(
        'dialog[open], [aria-modal="true"]:not([hidden]), [data-selection-float-bar][data-open="true"]',
      ) ||
      window.getSelection()?.isCollapsed === false ||
      (CSS.supports("selector(:popover-open)") && !!document.querySelector(":popover-open"));
    function locate() {
      if (busy()) return;
      const root = document.querySelector(prose);
      const rect = root?.getBoundingClientRect();
      // Sample on both sides of the reading line when it falls in a paragraph gap.
      let hit: HTMLElement | null = null;
      if (rect)
        for (const dy of [0, 12, -12, 24, -24, 36, -36]) {
          hit =
            document
              .elementFromPoint(rect.left + rect.width / 2, innerHeight / 3 + dy)
              ?.closest("p") ?? null;
          if (hit?.closest(prose)) break;
        }
      current?.removeAttribute("data-reading-current");
      current = hit?.closest(prose) ? hit : null;
      current?.setAttribute("data-reading-current", "true");
    }
    const schedule = () => {
      if (guide) {
        clearTimeout(timer);
        timer = window.setTimeout(locate, 180);
      }
    };
    function page(dir: number) {
      window.scrollBy({
        top: dir * Math.max(100, innerHeight - 130),
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    }
    function keyboard(e: KeyboardEvent) {
      if (
        !turn ||
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        !["ArrowLeft", "ArrowRight"].includes(e.key) ||
        busy() ||
        !(e.target instanceof Element) ||
        e.target.closest(
          'input,textarea,select,button,a,[contenteditable],[role="button"],[role="slider"]',
        )
      )
        return;
      e.preventDefault();
      page(e.key === "ArrowRight" ? 1 : -1);
    }
    function tapImage(e: MouseEvent) {
      cancelTap();
      const image = e.target;
      if (
        !turn ||
        e.defaultPrevented ||
        e.button !== 0 ||
        e.detail > 1 ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        !(image instanceof HTMLImageElement) ||
        !image.closest(imageFlow) ||
        image.closest(
          'a,button,label,input,select,textarea,summary,[role="button"],[role="link"],[contenteditable],.ps-block-heimu,.ps-heimu',
        ) ||
        busy()
      )
        return;
      const rect = image.getBoundingClientRect();
      if (rect.width < 88) return;
      const x = (e.clientX - rect.left) / rect.width;
      if (x >= 0.28 && x <= 0.72) return;
      pendingTap = window.setTimeout(() => {
        if (image.isConnected && !busy()) page(x < 0.28 ? -1 : 1);
      }, 220);
    }
    let start: Touch | null = null;
    function begin(e: TouchEvent) {
      start =
        turn &&
        e.touches.length === 1 &&
        e.target instanceof Element &&
        e.target.closest(prose) &&
        !e.target.closest(
          'button,a,[role="button"],pre,table,input,textarea,select,[contenteditable]',
        ) &&
        !busy()
          ? (e.touches[0] ?? null)
          : null;
    }
    function end(e: TouchEvent) {
      const from = start,
        to = e.changedTouches[0];
      start = null;
      if (!from || !to || to.identifier !== from.identifier || e.defaultPrevented || busy()) return;
      const dx = to.clientX - from.clientX;
      if (Math.abs(dx) > Math.max(48, Math.abs(to.clientY - from.clientY) * 1.5))
        page(dx < 0 ? 1 : -1);
    }
    window.addEventListener("pointerdown", cancelTap, true);
    window.addEventListener("click", tapImage);
    window.addEventListener("keydown", keyboard);
    window.addEventListener("touchstart", begin, { passive: true });
    window.addEventListener("touchend", end, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    document.addEventListener("toggle", schedule, true);
    document.addEventListener("selectionchange", schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      current?.removeAttribute("data-reading-current");
      cancelTap();
      window.removeEventListener("pointerdown", cancelTap, true);
      window.removeEventListener("click", tapImage);
      window.removeEventListener("keydown", keyboard);
      window.removeEventListener("touchstart", begin);
      window.removeEventListener("touchend", end);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("toggle", schedule, true);
      document.removeEventListener("selectionchange", schedule);
    };
  }, [turn, guide, path]);
}
