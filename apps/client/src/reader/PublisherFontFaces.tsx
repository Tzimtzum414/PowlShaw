import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ensureOptionalReadingFontsLoaded } from "@/lib/v3-tokens";
import type { EmbeddedFace } from "./publisherStyles";

// FontFace is the CSSOM equivalent of @font-face. Never concatenate book CSS.
// Install after decoding, while the old glyph metrics can still be anchored.
export function PublisherFontFaces({
  fonts,
  cursive,
  track,
}: {
  fonts: EmbeddedFace[];
  cursive: boolean;
  track: RefObject<HTMLElement | null>;
}) {
  useLayoutEffect(() => {
    if (cursive) ensureOptionalReadingFontsLoaded();
  }, [cursive]);
  useLayoutEffect(() => {
    if (typeof FontFace === "undefined" || !document.fonts) return;
    let active = true;
    const installed: FontFace[] = [];
    const queue = fonts.slice();
    async function load() {
      while (active && queue.length) {
        const next = queue.shift()!;
        try {
          const face = await new FontFace(next.family, 'url("' + next.url + '")').load();
          if (!active || !track.current) return;
          track.current.dispatchEvent(new Event("ps-publisher-ready"));
          document.fonts.add(face);
          installed.push(face);
        } catch {
          // Broken, unsupported or revoked. The category fallback stays visible.
        }
      }
    }
    void load();
    return () => {
      active = false;
      for (const face of installed) document.fonts.delete(face);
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
    const fit = () => {
      const scale = Math.min(page.clientWidth / width, frame.clientHeight / height);
      if (scale > 0) page.style.setProperty("--publisher-scale", String(scale));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    observer.observe(page);
    return () => observer.disconnect();
  }, [width, height]);
  return (
    <div ref={ref} className="publisher-page">
      <div className="publisher-canvas" style={{ width, height }}>
        {children}
      </div>
    </div>
  );
}
