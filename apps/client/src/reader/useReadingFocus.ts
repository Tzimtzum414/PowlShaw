import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { visibleParagraphs } from "./useReaderLayout";
import { turnSettled } from "./pageMotion";

export interface ReadingParagraphShape {
  readonly text?: string;
  readonly html?: string;
  readonly kind?: string;
  readonly blockType?: string;
  readonly type?: string;
  readonly isPoetry?: boolean;
  readonly poetry?: boolean;
}

export function hasExplicitLineBreaks(value: string | ReadingParagraphShape): boolean {
  const paragraph = typeof value === "string" ? { text: value } : value;
  const text = `${paragraph.text ?? ""}${paragraph.html ?? ""}`;
  return (
    paragraph.isPoetry === true ||
    paragraph.poetry === true ||
    /blockquote|poetry|stanza/i.test(
      `${paragraph.kind ?? ""} ${paragraph.blockType ?? ""} ${paragraph.type ?? ""}`,
    ) ||
    /<br\s*\/?>(?:\s*)/i.test(text) ||
    /\r?\n/.test(text)
  );
}

export const focusModes = ["off", "hint", "soft"] as const;
export type ReadingFocusMode = (typeof focusModes)[number];

type Fragment = { node: HTMLElement; rect: DOMRect };
export function guideFragment(
  fragments: Fragment[],
  box: DOMRect,
  vertical: boolean,
  column: number | null,
  previous: HTMLElement | null,
  line: number,
) {
  return bestFragment(fragments, box, vertical, column, previous, line);
}

function* visibleFragments(visible: ReadonlySet<HTMLElement>, library: boolean) {
  for (const node of visible) {
    const hasText = library
      ? node.textContent?.trim()
      : node.querySelector("[data-para-index]")?.hasChildNodes();
    if (!hasText) continue;
    for (const rect of node.getClientRects()) yield { node, rect };
  }
}

function bestFragment(
  fragments: Iterable<Fragment>,
  box: DOMRect,
  vertical: boolean,
  column: number | null,
  previous: HTMLElement | null,
  line: number,
) {
  const target = vertical ? box.right - box.width / 3 : box.top + box.height / 3;
  let best: Fragment | undefined;
  let score = Infinity;
  for (const fragment of fragments) {
    const { node, rect } = fragment;
    if (
      rect.right <= box.left ||
      rect.left >= box.right ||
      rect.bottom <= box.top ||
      rect.top >= box.bottom
    )
      continue;
    const distance = vertical
      ? Math.max(0, rect.left - target, target - rect.right)
      : Math.max(0, rect.top - target, target - rect.bottom);
    const fragmentColumn = Number((rect.left + rect.right) / 2 >= box.left + box.width / 2);
    const otherColumn = column !== null && column !== fragmentColumn;
    const value = (otherColumn ? box.height * 2 : 0) + distance - (node === previous ? line : 0);
    if (value < score) {
      score = value;
      best = fragment;
    }
  }
  return best;
}

export function useReadingFocus(
  frame: RefObject<HTMLElement | null>,
  mode: ReadingFocusMode,
  frozen: boolean,
  paged: boolean,
  vertical: boolean,
  chapter: object | null,
) {
  const paused = useEffectEvent(() => frozen || window.getSelection()?.isCollapsed === false);
  const resume = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    if (mode === "off") return;
    const viewport = frame.current;
    const canvas = viewport?.closest<HTMLElement>(".reader-canvas, .ps-work-canvas");
    const track = viewport?.querySelector<HTMLElement>(".reader-track, .ps-work-leaf");
    const library = track?.classList.contains("ps-work-leaf");
    const selector = library ? ".ps-editorial-html p" : ".reader-paragraph";
    const measure = library ? viewport : viewport?.querySelector<HTMLElement>(".reader-measure");
    if (!viewport || !canvas || !track || !measure) return;
    let current: HTMLElement | null = null;
    let column = 0;
    let picked: HTMLElement | null = null;
    let clientX: number | null = null;
    let timer: number | null = null;
    let disposed = false;
    const axis = vertical ? "vertical" : "horizontal";
    let lastX: number | undefined;
    let lastY: number | undefined;
    let lastLength: number | undefined;
    const hideGuide = () => {
      if (canvas.dataset.guideAxis !== undefined) delete canvas.dataset.guideAxis;
    };
    function clear() {
      current?.removeAttribute("data-focused");
      current = null;
      hideGuide();
    }
    const locate = () => {
      timer = null;
      if (disposed || paused() || track.dataset.turning) return;
      const box = (paged ? measure : viewport).getBoundingClientRect();
      const spread = viewport.hasAttribute("data-spread");
      if (clientX !== null) {
        column = Number(clientX > box.left + box.width / 2);
        clientX = null;
      }
      const line =
        parseFloat(getComputedStyle(current?.querySelector(".ps-prose") ?? track).lineHeight) || 24;
      const hit = bestFragment(
        visibleFragments(paragraphs.visible, !!library),
        box,
        vertical,
        spread ? column : null,
        picked ?? current,
        picked ? box.height : line,
      );
      picked = null;
      if (!hit) return clear();
      const { node, rect } = hit;
      const origin = canvas.getBoundingClientRect();
      const height =
        parseFloat(getComputedStyle(node.querySelector(".ps-prose") ?? node).lineHeight) || line;
      const start = vertical ? Math.min(box.right, rect.right) : Math.max(box.top, rect.top);
      const length = Math.min(
        1.6 * height,
        vertical
          ? start - Math.max(box.left, rect.left)
          : Math.min(box.bottom, rect.bottom) - start,
      );
      const x = Math.max(0, (vertical ? start - length : rect.left - 6) - origin.left);
      const y = Math.max(0, (vertical ? rect.top - 6 : start) - origin.top);
      const changeAxis = canvas.dataset.guideAxis !== axis;
      if (lastX !== x) canvas.style.setProperty("--guide-x", x + "px");
      if (lastY !== y) canvas.style.setProperty("--guide-y", y + "px");
      if (lastLength !== length) canvas.style.setProperty("--guide-length", length + "px");
      lastX = x;
      lastY = y;
      lastLength = length;
      if (changeAxis) canvas.dataset.guideAxis = axis;
      if (current !== node) {
        current?.removeAttribute("data-focused");
        current = node;
        node.dataset.focused = "true";
      }
    };
    const queue = () => {
      if (disposed || timer !== null) return;
      timer = requestAnimationFrame(locate);
    };
    const move = () => {
      if (track.dataset.turning && !paused()) hideGuide();
      picked = null;
      queue();
    };
    const choose = (e: PointerEvent) => {
      if (
        paused() ||
        !(e.target instanceof Element) ||
        e.target.closest("[data-reader-interactive],button")
      )
        return;
      clientX = e.clientX;
      picked = e.target.closest<HTMLElement>(selector);
      queue();
    };
    resume.current = queue;
    const paragraphs = visibleParagraphs(viewport, queue, undefined, selector);
    const resize = new ResizeObserver(queue);
    resize.observe(measure);
    const changes = new MutationObserver(move);
    changes.observe(track, { attributes: true, attributeFilter: ["style", "data-turning"] });
    viewport.addEventListener("scroll", move, { passive: true });
    track.addEventListener("pointerdown", choose);
    track.addEventListener("ps-reader-layout", queue);
    track.addEventListener(turnSettled, queue);
    document.addEventListener("selectionchange", queue);
    queue();
    return () => {
      disposed = true;
      if (timer !== null) cancelAnimationFrame(timer);
      track.removeEventListener("ps-reader-layout", queue);
      resume.current = () => {};
      paragraphs.disconnect();
      resize.disconnect();
      changes.disconnect();
      viewport.removeEventListener("scroll", move);
      track.removeEventListener("pointerdown", choose);
      track.removeEventListener(turnSettled, queue);
      document.removeEventListener("selectionchange", queue);
      clear();
    };
  }, [frame, mode, paged, vertical, chapter]);
  useLayoutEffect(() => {
    if (!frozen) resume.current();
  }, [frozen]);
}
