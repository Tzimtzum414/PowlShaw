import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ensureOptionalReadingFontsLoaded } from "@/lib/v3-tokens";
import type { EmbeddedFace as PublisherFace } from "./publisherStyles";

// Older resolvers supply only the generated family and book-scoped URL.
export type EmbeddedFace = PublisherFace;

const resource =
  /^(?:https?:\/\/psreader\.localhost|psreader:\/\/localhost)\/v3\/[a-f0-9]{32}\/publisher_(f\d{1,3})$/;
const fontRef = /^f(?:0|[1-9]\d?|1[01]\d|12[0-7])$/;
const stretchKeyword = /^(?:normal|(?:ultra-|extra-|semi-)?(?:condensed|expanded))$/;

function numericRange(value: string, percent: boolean) {
  const parts = value.split(/\s+/);
  if (parts.length > 2) return;
  const pattern = percent ? /^\d+(?:\.\d+)?%$/ : /^(?:[1-9]\d{0,2}|1000)$/;
  if (!parts.every((part) => pattern.test(part))) return;
  const [start, end = start] = parts.map(parseFloat);
  if (start === undefined || end === undefined || start > end) return;
  if (!Number.isFinite(end) || (percent ? start <= 0 : start < 1 || end > 1000)) return;
  return parts.join(" ");
}

function validUnicodeRange(range: string) {
  const interval = /^U\+([0-9A-F]{1,6})(?:-([0-9A-F]{1,6}))?$/.exec(range);
  if (interval) {
    const start = parseInt(interval[1]!, 16);
    const end = interval[2] ? parseInt(interval[2], 16) : start;
    return start <= end && end <= 0x10ffff;
  }
  if (!/^U\+[0-9A-F]*\?+$/.test(range) || range.length > 8) return false;
  return parseInt(range.slice(2).replace(/\?/g, "F"), 16) <= 0x10ffff;
}

// The manifest uses CSS axis pairs. Rebuild them from validated values so
// equivalent strings and numeric maps share a key, regardless of tag order.
function variationSettings(input: EmbeddedFace["variationAxes"]) {
  if (!input) return;
  const axes = new Map<string, number>();
  if (typeof input === "string") {
    if (input.trim().toLowerCase() === "normal") return "normal";
    const pair = /^(["'])([A-Za-z0-9 ]{4})\1\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)$/i;
    for (const item of input.split(",")) {
      const match = pair.exec(item.trim());
      if (!match) return;
      const value = Number(match[3]);
      if (!Number.isFinite(value)) return;
      axes.set(match[2]!, value);
    }
  } else if (typeof input === "object" && !Array.isArray(input)) {
    for (const [tag, value] of Object.entries(input)) {
      if (/^[A-Za-z0-9 ]{4}$/.test(tag) && Number.isFinite(value)) axes.set(tag, value);
    }
  }
  return [...axes.keys()]
    .sort()
    .map((tag) => '"' + tag + '" ' + axes.get(tag))
    .join(", ");
}

export function parseFontDescriptor(input: unknown) {
  const result: FontFaceDescriptors & { variationSettings?: string } = {};
  if (!input || typeof input !== "object") return result;
  const { weight, style, stretch, unicodeRange, variationAxes } = input as Partial<EmbeddedFace>;
  if (typeof weight === "number" || typeof weight === "string") {
    const value = String(weight).trim().toLowerCase();
    const parsed = value === "normal" || value === "bold" ? value : numericRange(value, false);
    if (parsed) result.weight = parsed;
  }
  if (style === "normal" || style === "italic" || style === "oblique") result.style = style;
  if (typeof stretch === "string") {
    const value = stretch.trim().toLowerCase();
    const parsed = stretchKeyword.test(value) ? value : numericRange(value, true);
    if (parsed) result.stretch = parsed;
  }
  if (typeof unicodeRange === "string") {
    const ranges = unicodeRange
      .toUpperCase()
      .split(",")
      .map((range) => range.trim());
    if (ranges.every(validUnicodeRange)) result.unicodeRange = ranges.join(", ");
  }
  const settings = variationSettings(variationAxes);
  if (settings) result.variationSettings = settings;
  return result;
}

function prepareFace(font: EmbeddedFace) {
  const { family, url } = font;
  const urlRef = typeof url === "string" ? resource.exec(url)?.[1] : undefined;
  const id = font.fontRef ?? urlRef;
  const descriptors = parseFontDescriptor(font);
  const key = JSON.stringify([id, family, url, descriptors]);
  return { id, family, url, descriptors, key, valid: !!urlRef && id === urlRef };
}

export function fontFaceKey(font: EmbeddedFace) {
  return prepareFace(font).key;
}

interface DecodeQueue {
  slots: Promise<void>[];
  cursor: number;
  generation: number;
  hadFaces: boolean;
}

// stableFaces keeps the array stable within a chapter. Each new array gets its
// own registrations, while the two decode queues survive rapid mode switches.
function loadChapterFonts(
  track: RefObject<HTMLElement | null>,
  fonts: readonly EmbeddedFace[],
  queue: DecodeQueue,
) {
  const article = track.current;
  if (!article) return;
  const installed: FontFace[] = [];
  const generation = ++queue.generation;
  let frame: number | undefined;
  const current = () => generation === queue.generation && article === track.current;
  const fontSet = document.fonts;
  const seen = new Set<string>();
  const batch: { id: string; load: Promise<FontFace | undefined> }[] = [];
  for (const font of fonts) {
    const { id, family, url, descriptors, key, valid } = prepareFace(font);
    if (typeof id !== "string" || !fontRef.test(id) || seen.has(key)) continue;
    seen.add(key);
    const slot = queue.cursor++ % queue.slots.length;
    const load = queue.slots[slot]!.then(async () => {
      if (!current() || !valid || !fontSet || typeof FontFace === "undefined") return;
      try {
        return await new FontFace(family, 'url("' + url + '")', descriptors).load();
      } catch {
        // A bad descriptor or revoked resource affects just this face.
        return undefined;
      }
    });
    queue.slots[slot] = load.then(() => {});
    batch.push({ id, load });
  }

  // Removing the last face also changes metrics. Skip only empty-to-empty renders.
  const notify = batch.length > 0 || queue.hadFaces;
  queue.hadFaces = batch.length > 0;
  article.dataset.publisherFonts = notify ? "pending" : "settled";
  if (notify) {
    void Promise.all(batch.map(({ load }) => load)).then((faces) => {
      if (!current()) return;
      const loaded = new Set<string>();
      const failed = new Set<string>();
      for (const [index, face] of faces.entries()) {
        const { id } = batch[index]!;
        if (face) {
          try {
            fontSet.add(face);
            installed.push(face);
            loaded.add(id);
            continue;
          } catch {
            // Registration can fail independently of decoding.
          }
        }
        failed.add(id);
      }
      // useReaderLayout queues one metrics pass against the saved character
      // anchor and defers it during scrolls or page turns.
      const ready = () => {
        if (!current()) return;
        // The same font outcome across chapters can reuse measured pages.
        article.dataset.publisherFaceMetrics = batch.length
          ? JSON.stringify([[...loaded].sort(), [...failed].sort()])
          : "";
        article.dataset.publisherFonts = "settled";
        article.dispatchEvent(
          new CustomEvent("ps-publisher-ready", {
            detail: { loaded: [...loaded], failed: [...failed] },
          }),
        );
      };
      if (!batch.length || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) ready();
      else frame = requestAnimationFrame(ready);
    });
  }

  return () => {
    queue.generation++;
    if (frame !== undefined) cancelAnimationFrame(frame);
    for (const face of installed) fontSet.delete(face);
    delete article.dataset.publisherFonts;
    delete article.dataset.publisherFaceMetrics;
  };
}

export function PublisherFontFaces({
  fonts,
  cursive,
  track,
}: {
  fonts: readonly EmbeddedFace[];
  cursive: boolean;
  track: RefObject<HTMLElement | null>;
}) {
  const queue = useRef<DecodeQueue>({
    slots: [Promise.resolve(), Promise.resolve()],
    cursor: 0,
    generation: 0,
    hadFaces: false,
  });
  useLayoutEffect(() => {
    if (cursive) ensureOptionalReadingFontsLoaded();
  }, [cursive]);
  useLayoutEffect(() => {
    if (track.current) return loadChapterFonts(track, fonts, queue.current);
    // The article ref may attach after this layout effect.
    let cancelled = false;
    let dispose: (() => void) | undefined;
    queueMicrotask(() => {
      if (!cancelled) dispose = loadChapterFonts(track, fonts, queue.current);
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [fonts, track]);
  return null;
}

export function PublisherCanvas({
  width,
  height,
  children,
}: {
  width: number;
  height: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = ref.current;
    const frame = page?.closest<HTMLElement>(".reader-frame");
    if (!page || !frame) return;
    const measure = page.closest<HTMLElement>(".reader-measure");
    let previous = 0;
    const fit = () => {
      const box = measure?.getBoundingClientRect();
      const style = measure && getComputedStyle(measure);
      const innerHeight =
        (box?.height ?? 0) -
        (parseFloat(style?.paddingTop ?? "") || 0) -
        (parseFloat(style?.paddingBottom ?? "") || 0);
      const availableWidth = Math.min(
        box?.width || frame.clientWidth,
        page.getBoundingClientRect().width || frame.clientWidth,
      );
      const availableHeight =
        innerHeight > 0 ? Math.min(frame.clientHeight, innerHeight) : frame.clientHeight;
      const scale = Math.min(availableWidth / width, availableHeight / height);
      if (!Number.isFinite(scale) || scale <= 0) {
        delete page.dataset.publisherFit;
        previous = 0;
        return;
      }
      if (scale !== previous) {
        page.style.setProperty("--publisher-scale", String(scale));
        previous = scale;
        page.dataset.publisherFit = "ready";
        page.dispatchEvent(new Event("ps-publisher-ready", { bubbles: true }));
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    if (measure) observer.observe(measure);
    observer.observe(page);
    return () => {
      observer.disconnect();
      delete page.dataset.publisherFit;
    };
  }, [width, height]);
  return (
    <div ref={ref} className="publisher-page">
      <div className="publisher-canvas" style={{ width, height }}>
        {children}
      </div>
    </div>
  );
}
