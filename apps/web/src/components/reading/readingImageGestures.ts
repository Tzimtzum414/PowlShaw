import type { ReadingImageProjectionDto } from "@powlshaw/contracts";

export const IMAGE_DOUBLE_TAP_MS = 280;
const TAP_SLOP = 10;
const DOUBLE_TAP_RADIUS = 32;
const SWIPE_DISTANCE = 44;

export type ImagePageDirection = "prev" | "next";
export interface ImagePoint {
  readonly x: number;
  readonly y: number;
}

export function imageDistance(a: ImagePoint, b: ImagePoint) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function imageSwipeDirection(start: ImagePoint, end: ImagePoint): ImagePageDirection | null {
  const dx = end.x - start.x;
  if (Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) < 1.5 * Math.abs(end.y - start.y)) {
    return null;
  }
  return dx < 0 ? "next" : "prev";
}

/** Keep the comic's left 32% for previous. A tap on the rest of the image advances. */
export function imageTapDirection(x: number, left: number, width: number): ImagePageDirection {
  return x < left + width * 0.32 ? "prev" : "next";
}

/** One arbiter per reader. Reserve the first tap on second down, even if up falls past 280 ms. */
export function createImageTapArbiter<T>(
  single: (image: T, point: ImagePoint) => void,
  double: (image: T, point: ImagePoint) => void,
) {
  let pending: { image: T; point: ImagePoint; timer: ReturnType<typeof setTimeout> } | null = null;
  let press: { image: T; point: ImagePoint; second: boolean; time: number } | null = null;

  function cancel() {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    press = null;
  }

  function start(image: T, point: ImagePoint) {
    const second =
      pending !== null &&
      pending.image === image &&
      imageDistance(pending.point, point) <= DOUBLE_TAP_RADIUS;
    cancel();
    press = { image, point, second, time: Date.now() };
  }

  function move(point: ImagePoint) {
    if (press && imageDistance(press.point, point) > TAP_SLOP) press = null;
  }

  function end(point: ImagePoint) {
    move(point);
    if (!press) return;
    const { image, second, time } = press;
    press = null;
    if (Date.now() - time > 500) return;
    if (second) {
      double(image, point);
      return;
    }
    const timer = setTimeout(() => {
      pending = null;
      single(image, point);
    }, IMAGE_DOUBLE_TAP_MS);
    pending = { image, point, timer };
  }

  return { start, move, end, cancel };
}

export interface ImageTransform extends ImagePoint {
  readonly scale: number;
}

export const FIT_IMAGE: ImageTransform = { x: 0, y: 0, scale: 1 };

/**
 * Points are relative to the centre of the fitted image. Keep the source point under
 * the fingers while pinching and allow panning only within the enlarged image.
 */
export function zoomImage(
  from: ImageTransform,
  scale: number,
  anchor: ImagePoint,
  focus: ImagePoint,
  bounds: { width: number; height: number },
  fitted = bounds,
): ImageTransform {
  const next = Math.min(6, Math.max(1, scale));
  if (next === 1) return FIT_IMAGE;
  const ratio = next / from.scale;
  const limit = (offset: number, size: number, visible: number) => {
    const max = (size * next - visible) / 2;
    return max <= 0 ? 0 : Math.max(-max, Math.min(max, offset));
  };
  return {
    scale: next,
    x: limit(focus.x - (anchor.x - from.x) * ratio, fitted.width, bounds.width),
    y: limit(focus.y - (anchor.y - from.y) * ratio, fitted.height, bounds.height),
  };
}

const NOTE_OR_CONTROL = [
  "a",
  "button",
  "[role='button']",
  "[role='link']",
  "[role='doc-noteref']",
  "[epub\\:type~='noteref']",
  "[data-bubble-ui]",
  ".ps-block-heimu",
  "[data-note-ref]",
  "[data-note-marker]",
  "[data-footnote-ref]",
].join(",");

/** Legacy illustrations have no classification. Never infer a note from its dimensions. */
export function isReadingContentImage(target: EventTarget | null): target is HTMLImageElement {
  if (!(target instanceof HTMLImageElement) || target.closest(NOTE_OR_CONTROL)) return false;
  const { imageSemantic, imageKind, imageRole, imageAction } = target.dataset;
  const semantic = imageSemantic ?? imageKind ?? imageRole;
  return (
    semantic !== "glyph" &&
    semantic !== "note-marker" &&
    semantic !== "note-icon" &&
    (semantic !== "ornament" || imageAction === "preview" || imageAction === "zoom") &&
    imageAction !== "annotation" &&
    imageAction !== "none"
  );
}

/** Raise only actual targets above the 32% links. The gutters and keyboard links stay live. */
function prepareImages(
  prose: HTMLElement,
  comic: boolean,
  occurrences: readonly ReadingImageProjectionDto[],
) {
  const undo: (() => void)[] = [];
  const interactive = new WeakSet<HTMLImageElement>();
  const slots = new Map(occurrences.map((slot) => [slot.occurrence, slot]));
  function add(element: HTMLElement, ...classes: string[]) {
    const added = classes.filter((name) => !element.classList.contains(name));
    element.classList.add(...added);
    undo.push(() => element.classList.remove(...added));
  }
  if (comic) {
    // useReadingNotes may install its text buttons after this child layout effect.
    add(
      prose,
      "[&_:is(img,a,button,[data-note-ref])]:relative",
      "[&_:is(img,a,button,[data-note-ref])]:z-[1]",
    );
  }
  for (const [index, image] of prose.querySelectorAll("img").entries()) {
    const slot = slots.get(index);
    if (
      !isReadingContentImage(image) ||
      slot?.hasHeimu ||
      slot?.action === "none" ||
      slot?.semantic === "note-marker"
    )
      continue;
    interactive.add(image);
    add(image, "touch-pan-y", "select-none", "cursor-zoom-in");
    if (!image.hasAttribute("tabindex")) {
      image.tabIndex = 0;
      undo.push(() => image.removeAttribute("tabindex"));
    }
  }
  return {
    accepts: (target: EventTarget | null): target is HTMLImageElement =>
      isReadingContentImage(target) && interactive.has(target),
    restore: () => undo.forEach((restore) => restore()),
  };
}

interface ImageGestureOptions {
  prose: HTMLElement;
  images?: readonly ReadingImageProjectionDto[] | undefined;
  dialog: HTMLDialogElement;
  viewport: HTMLElement;
  preview: HTMLImageElement;
  onPageTurn: (direction: ImagePageDirection) => void;
  onScale: (scale: number) => void;
}

const pointOf = (event: MouseEvent) => ({ x: event.clientX, y: event.clientY });
const centreOf = (a: ImagePoint, b: ImagePoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Bind to the sanitized prose, without replacing its nodes or the reader's paragraph anchors. */
export function bindReadingImageGestures({
  prose,
  images = [],
  dialog,
  viewport,
  preview,
  onPageTurn,
  onScale,
}: ImageGestureOptions) {
  const stage = prose.closest<HTMLElement>(".ps-comic-stage");
  const { accepts, restore } = prepareImages(prose, !!stage, images);
  const controller = new AbortController();
  const { signal } = controller;
  const pointers = new Map<number, ImagePoint>();
  let origin: ImagePoint | null = null;
  let source: HTMLImageElement | null = null;
  let multi = false;
  let transform = FIT_IMAGE;

  function setTransform(next: ImageTransform) {
    transform = next;
    preview.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
    onScale(next.scale);
  }

  function zoom(scale: number, start?: ImagePoint, end = start) {
    const rect = viewport.getBoundingClientRect();
    // object-contain can leave wide gutters. Clamp to the painted pixels, not the img box.
    const { naturalWidth, naturalHeight } = source ?? preview;
    const fit = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
    const fitted =
      naturalWidth && naturalHeight
        ? { width: naturalWidth * fit, height: naturalHeight * fit }
        : rect;
    const relative = (p?: ImagePoint) =>
      p
        ? { x: p.x - rect.left - rect.width / 2, y: p.y - rect.top - rect.height / 2 }
        : { x: 0, y: 0 };
    setTransform(zoomImage(transform, scale, relative(start), relative(end), rect, fitted));
  }

  function open(image: HTMLImageElement) {
    if (!prose.contains(image) || !accepts(image) || !image.getAttribute("src")) return;
    image.focus({ preventScroll: true });
    preview.src = image.currentSrc || image.src;
    preview.alt = image.alt;
    dialog.showModal();
  }

  const taps = createImageTapArbiter<HTMLImageElement>(
    (image, point) => {
      if (dialog.open || !prose.contains(image) || !accepts(image)) return;
      const rect = (stage ?? image).getBoundingClientRect();
      onPageTurn(imageTapDirection(point.x, rect.left, rect.width));
    },
    (image, point) => {
      if (!dialog.open) open(image);
      if (dialog.open) zoom(transform.scale > 1 ? 1 : 2, point);
    },
  );

  function cancel() {
    taps.cancel();
    pointers.clear();
    origin = null;
    source = null;
    multi = false;
  }

  function reset() {
    cancel();
    setTransform(FIT_IMAGE);
    preview.removeAttribute("src");
    preview.alt = "";
  }

  function down(event: PointerEvent) {
    const image = event.currentTarget === viewport ? preview : event.target;
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !(image instanceof HTMLImageElement) ||
      (image !== preview && !accepts(image)) ||
      (source && source !== image)
    ) {
      cancel();
      return;
    }
    const point = pointOf(event);
    if (pointers.size === 0) {
      source = image;
      origin = point;
      taps.start(image, point);
    } else {
      multi = true;
      taps.cancel();
    }
    pointers.set(event.pointerId, point);
    if (event.isTrusted) image.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent) {
    const previous = pointers.get(event.pointerId);
    if (!previous || !source) return;
    const point = pointOf(event);
    pointers.set(event.pointerId, point);
    taps.move(point);
    if (pointers.size === 2) {
      const other = Array.from(pointers.entries()).find(([id]) => id !== event.pointerId)?.[1];
      if (!other) return;
      const before = imageDistance(previous, other);
      const after = imageDistance(point, other);
      if (before < 1) return;
      if (!dialog.open && after > before) open(source);
      if (dialog.open) {
        zoom(transform.scale * (after / before), centreOf(previous, other), centreOf(point, other));
      }
    } else if (pointers.size === 1 && dialog.open && transform.scale > 1) {
      zoom(transform.scale, previous, point);
    }
  }

  function up(event: PointerEvent) {
    if (!pointers.delete(event.pointerId) || pointers.size || !origin) return;
    const point = pointOf(event);
    if (!multi) {
      const direction = imageSwipeDirection(origin, point);
      if (direction && !dialog.open && accepts(source) && prose.contains(source)) {
        taps.cancel();
        onPageTurn(direction);
      } else {
        taps.end(point);
      }
    }
    origin = null;
    source = null;
    multi = false;
  }

  function interrupt(event: PointerEvent) {
    // Normal implicit capture release follows pointerup and must not cancel its queued tap.
    if (pointers.has(event.pointerId)) cancel();
  }

  function consume(event: MouseEvent) {
    if (event.currentTarget !== viewport && !accepts(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  for (const area of [prose, viewport]) {
    area.addEventListener("pointerdown", down, { signal });
    area.addEventListener("pointermove", move, { signal });
    area.addEventListener("pointerup", up, { signal });
    area.addEventListener("pointercancel", interrupt, { signal });
    area.addEventListener("lostpointercapture", interrupt, { signal });
    area.addEventListener("click", consume, { signal });
    area.addEventListener("dblclick", consume, { signal });
    area.addEventListener("dragstart", consume, { signal });
  }
  prose.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || event.repeat || !accepts(event.target)) return;
      event.preventDefault();
      cancel();
      open(event.target);
    },
    { signal },
  );
  dialog.addEventListener("close", reset, { signal });
  window.addEventListener(
    "resize",
    () => {
      if (dialog.open) zoom(transform.scale);
    },
    { signal },
  );
  window.addEventListener("blur", cancel, { signal });
  return {
    zoomBy: (factor: number) => zoom(factor === 0 ? 1 : transform.scale * factor),
    dispose() {
      controller.abort();
      if (dialog.open) dialog.close();
      reset();
      restore();
    },
  };
}
