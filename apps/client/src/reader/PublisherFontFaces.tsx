import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ensureOptionalReadingFontsLoaded } from "@/lib/v3-tokens";
import { embeddedFaceKey, type EmbeddedFace } from "./publisherStyles";

interface FontEntry {
  load: Promise<FontFace | undefined>;
  installed?: FontFace;
  attempted?: boolean;
}

function createFontOwner(track: RefObject<HTMLElement | null>) {
  const entries = new Map<string, FontEntry>();
  let element: HTMLElement | null = null;
  let generation = 0;
  let frame: number | undefined;
  // Two serial decode queues bound concurrency even across rapid chapter changes.
  const loaders = [Promise.resolve(), Promise.resolve()];
  let cursor = 0;
  function enqueue(key: string, font: EmbeddedFace) {
    const index = cursor++ % loaders.length;
    const entry: FontEntry = {
      load: loaders[index]!.then(() => {
        if (entries.get(key) !== entry) return;
        return new FontFace(font.family, 'url("' + font.url + '")').load();
      }),
    };
    entries.set(key, entry);
    loaders[index] = entry.load.then(
      () => {},
      () => {},
    );
  }

  function remove(key: string, entry: FontEntry) {
    if (entry.installed) document.fonts.delete(entry.installed);
    entries.delete(key);
  }

  function invalidate() {
    generation++;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }

  function reconcile(fonts: readonly EmbeddedFace[]) {
    const article = track.current;
    if (!article) return;
    const changedTrack = article !== element;
    if (changedTrack && element) delete element.dataset.publisherFonts;
    element = article;
    if (typeof FontFace === "undefined" || !document.fonts) {
      article.dataset.publisherFonts = "settled";
      return;
    }
    const wanted = new Map(fonts.map((font) => [embeddedFaceKey(font), font]));
    if (entries.size === wanted.size && [...wanted.keys()].every((key) => entries.has(key))) {
      if (!changedTrack) return;
      if (!entries.size) {
        article.dataset.publisherFonts = "settled";
        return;
      }
    }
    invalidate();
    const ticket = generation;
    const current = () => ticket === generation && article === track.current;
    article.dataset.publisherFonts = "pending";
    for (const [key, entry] of entries) if (!wanted.has(key)) remove(key, entry);
    for (const [key, font] of wanted) if (!entries.has(key)) enqueue(key, font);

    const batch = [...entries].filter(([, entry]) => !entry.attempted);
    void Promise.allSettled(batch.map(([, entry]) => entry.load)).then((results) => {
      if (!current()) return;
      for (const [i, result] of results.entries()) {
        const [key, entry] = batch[i]!;
        if (entries.get(key) !== entry) continue;
        entry.attempted = true;
        if (result.status !== "fulfilled" || !result.value) continue;
        try {
          document.fonts.add(result.value);
          entry.installed = result.value;
        } catch {
          // Unsupported or revoked. Keep the category fallback for this key.
        }
      }
      frame = requestAnimationFrame(() => {
        if (!current()) return;
        frame = undefined;
        article.dataset.publisherFonts = "settled";
        article.dispatchEvent(new Event("ps-publisher-ready"));
      });
    });
  }
  return {
    reconcile,
    dispose() {
      invalidate();
      for (const [key, entry] of entries) remove(key, entry);
      if (element) delete element.dataset.publisherFonts;
      element = null;
    },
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
  const owner = useRef<ReturnType<typeof createFontOwner> | null>(null);
  useLayoutEffect(() => {
    if (cursive) ensureOptionalReadingFontsLoaded();
  }, [cursive]);
  useLayoutEffect(() => {
    const current = createFontOwner(track);
    owner.current = current;
    return () => {
      current.dispose();
      owner.current = null;
    };
  }, [track]);
  useLayoutEffect(() => {
    if (track.current) return owner.current?.reconcile(fonts);
    // The article is a later sibling. Its ref may attach after this layout effect.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) owner.current?.reconcile(fonts);
    });
    return () => {
      cancelled = true;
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
