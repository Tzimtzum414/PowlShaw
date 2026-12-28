import type { ReaderTypographyPrefs } from "@/ports/types";
import { pageBlocks } from "./readerAnchor";
import { turnDistance, turnDuration, turnEase, turnMode, type TurnDirection } from "./pageTurn";

type Mode = ReaderTypographyPrefs["pageTurnMode"];
type Geometry = { page: number; total: number; stride: number };

export const turnSettled = "ps-turn-settled";
export const offset = (x: number) => `translate3d(${x}px, 0, 0)`;

const decoded = new WeakMap<HTMLImageElement, string>();
function imageReady(image: HTMLImageElement) {
  const src = image.currentSrc || image.src;
  if (!src || !image.complete || !image.naturalWidth) return false;
  if (!image.decode || decoded.get(image) === src) return true;
  void image.decode().then(
    () => {
      if ((image.currentSrc || image.src) === src) decoded.set(image, src);
    },
    () => {},
  );
  return false;
}
function ready(blocks: Element[]) {
  return blocks.every((block) => {
    if (block.getClientRects().length > 1) return false;
    const images = block instanceof HTMLImageElement ? [block] : block.getElementsByTagName("img");
    for (const image of images) if (!imageReady(image)) return false;
    return true;
  });
}

// Reproduce only this spread, starting at the first visible block's original
// column and line. A paragraph may have begun in the preceding column.
function coverSheet(track: HTMLElement, shift: number) {
  if (
    track.querySelector(".publisher-canvas") ||
    (track.classList.contains("ps-work-leaf") && globalThis.CSS?.highlights?.size)
  )
    return;
  const host = track.parentElement!;
  const box = host.getBoundingClientRect();
  const prose = track.classList.contains("ps-work-leaf")
    ? track.querySelector(":scope > .ps-editorial-html")
    : null;
  function spread(left: number) {
    const right = left + box.width;
    const blocks = pageBlocks(track, left, right);
    if (!prose || !blocks?.includes(prose)) return blocks;
    const body = pageBlocks(prose, left, right);
    if (!body) return null;
    blocks.splice(blocks.indexOf(prose), 1, ...body);
    return blocks;
  }
  const visible = spread(box.left);
  const adjacent = spread(box.left + shift);
  if (!visible?.length || !adjacent?.length || !ready(visible) || !ready(adjacent)) return;
  // A single long block can span the entire chapter. Never duplicate
  // the full text tree just because every block touches this spread.
  const source = prose ?? track;
  if (visible.filter((block) => block.parentElement === source).length === source.childElementCount)
    return;
  const first = visible[0]!.getClientRects()[0];
  if (!first || first.left < box.left - box.width * 2) return;
  let budget = 1024;
  let characters = 16384;
  for (const block of visible) {
    budget -= block.getElementsByTagName("*").length + 1;
    characters -= block.textContent?.length ?? 0;
    if (budget < 0 || characters < 0) return;
  }
  const sheet = document.createElement("div");
  sheet.className = "reader-turn-sheet";
  sheet.setAttribute("aria-hidden", "true");
  sheet.inert = true;
  const copy = track.cloneNode(false) as HTMLElement;
  copy.removeAttribute("data-turn-mode");
  copy.style.transform = offset(first.left - box.left);
  const body = prose?.cloneNode(false) as HTMLElement | undefined;
  const spacer = document.createElement("div");
  spacer.style.height = Math.max(0, first.top - box.top) + "px";
  copy.append(spacer);
  for (const node of visible) {
    if (body && node.parentElement === prose) {
      if (!body.parentNode) copy.append(body);
      body.append(node.cloneNode(true));
    } else copy.append(node.cloneNode(true));
  }
  sheet.append(copy);
  for (const node of sheet.querySelectorAll("[id],[data-ps-visible],[data-reader-image]")) {
    node.removeAttribute("id");
    node.removeAttribute("data-ps-visible");
    node.removeAttribute("data-reader-image");
  }
  host.append(sheet);
  return sheet;
}

export function createPageMotion(track: HTMLElement, mode: Mode, geometry: () => Geometry) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let disposed = false;
  let animation: Animation | undefined;
  let preview: ReturnType<typeof prepare> | undefined;
  const reset = () => {
    if (!preview) return;
    const { sheet, base } = preview;
    preview = undefined;
    const running = animation;
    animation = undefined;
    running?.cancel();
    sheet?.remove();
    track.style.transform = offset(base);
    delete track.dataset.turning;
    track.dispatchEvent(new Event(turnSettled, { bubbles: true }));
  };
  function prepare(delta: TurnDirection) {
    const { page, stride, total } = geometry();
    const boundary = page + delta < 0 || page + delta >= total;
    const base = -page * stride;
    const shift = stride * delta;
    const sheet = !boundary && mode === "cover" ? coverSheet(track, shift) : undefined;
    const effect = turnMode(mode, !!sheet);
    const speed = Number(getComputedStyle(track).getPropertyValue("--type-speed")) || 1;
    const duration = turnDuration(
      effect,
      matchMedia("(max-width: 639px), (pointer: coarse)").matches,
      speed,
      reduced.matches,
    );
    if (sheet) track.style.transform = offset(base - shift);
    track.dataset.turning = boundary ? "edge" : effect;
    return { delta, base, shift, sheet, duration, boundary, dx: 0 };
  }
  function start(delta: TurnDirection) {
    if (preview?.delta === delta && !animation) return preview;
    reset();
    if (disposed || reduced.matches || mode === "none" || mode === "scroll" || !track.animate)
      return;
    return (preview = prepare(delta));
  }
  function play(commit: boolean) {
    if (!preview) return;
    const { sheet, base, dx, shift, duration } = preview;
    const from = (sheet ? 0 : base) + dx;
    const to = (sheet ? 0 : base) - (commit ? shift : 0);
    if (commit) preview.base -= shift;
    if (Math.abs(to - from) < 0.5 || !duration) return reset();
    const time = duration * Math.max(0.35, Math.min(1, Math.abs(to - from) / Math.abs(shift)));
    const running = (sheet ?? track).animate(
      [{ transform: offset(from) }, { transform: offset(to) }],
      { duration: time, easing: turnEase, fill: "both" },
    );
    animation = running;
    const done = () => {
      if (animation === running) reset();
    };
    running.finished.then(done, done);
    return running;
  }
  function drag(delta: TurnDirection, dx: number) {
    const state = start(delta);
    if (!state) return;
    state.dx = turnDistance(dx, Math.abs(state.shift), state.boundary);
    (state.sheet ?? track).style.transform = offset((state.sheet ? 0 : state.base) + state.dx);
  }
  reduced.addEventListener("change", reset);
  window.addEventListener("pagehide", reset);
  return {
    drag,
    turn(delta: TurnDirection) {
      const { page, stride, total } = geometry();
      const valid = page + delta >= 0 && page + delta < total;
      const state = start(delta);
      if (!state) {
        if (valid) track.style.transform = offset(-(page + delta) * stride);
        return;
      }
      if (!valid && !state.dx) drag(delta, -delta * 64);
      return play(valid);
    },
    rollback() {
      if (!animation) play(false);
    },
    reset,
    dispose() {
      disposed = true;
      reduced.removeEventListener("change", reset);
      window.removeEventListener("pagehide", reset);
      reset();
      if (!track.closest('[data-mode="paged"]')) track.style.removeProperty("transform");
    },
  };
}
export type PageMotion = ReturnType<typeof createPageMotion>;
