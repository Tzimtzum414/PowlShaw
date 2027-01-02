import {
  useCallback,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { getFontCustomScale } from "../lib/local-fonts";
import { READING_FONT_PRESETS } from "../lib/v3-tokens";
import {
  fontFingerprint,
  layoutFingerprint,
  measureBookPages,
  scrollLeaves,
  type BookPages,
} from "./book-pages";
import { clusterAnnotationDots } from "@powlshaw/reader-core";
import type { CoReadingBubbleItem, ReaderChapter, ReaderTypographyPrefs } from "@/ports/types";
import type { ReaderPosition, ReaderSettlement, ReaderViewport } from "./ReaderNavigation";
import { createPageMotion, turnSettled, type PageMotion } from "./pageMotion";
import {
  bindReaderFrame,
  findFullLineScrollTarget,
  measureColumnGeometry,
  normalizeCrossAxis,
  originForPage,
  measureReaderSpread,
  readerColumns,
  captureReadingAnchor,
  relocateReadingAnchor,
  placeReaderPosition,
} from "./readerAnchor";

/** Use the stationary frame, never the previous snapped height. The frame
 * already excludes the safe area and folio. Reserve a little ink clearance. */
export function pagedBoxMetrics(available: number, lineHeight: number, fontSize?: number) {
  const height = Number.isFinite(available) ? Math.max(0, available) : 0;
  const line = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 0;
  // Legacy callers without font metrics reserved 4px across both edges.
  const ink =
    fontSize === undefined
      ? line
        ? 2
        : 0
      : Math.max(4, Math.ceil((Number.isFinite(fontSize) ? fontSize : line) / 4));
  const pad = Math.min(ink, Math.max(0, height - line) / 2);
  const inner = height - pad * 2;
  const flowHeight = line && inner >= line ? Math.floor(inner / line) * line : inner;
  return { flowHeight, padTop: pad, padBottom: pad };
}

export function pagedHeight(available: number, lineHeight: number, fontSize?: number) {
  return pagedBoxMetrics(available, lineHeight, fontSize).flowHeight;
}

// The frame already starts below the safe area and running header. Size the
// remaining ink margin for the heading as well as the ordinary body font.
function textBoxMetrics(frame: HTMLElement, track: HTMLElement) {
  const style = getComputedStyle(track);
  const heading = track.querySelector(
    ".reader-chapter-title, [data-heading-level] > p, h1, h2, h3, h4, h5, h6",
  );
  const font = parseFloat(style.fontSize);
  const headingFont = heading ? parseFloat(getComputedStyle(heading).fontSize) : 0;
  return pagedBoxMetrics(
    frame.getBoundingClientRect().height,
    parseFloat(style.lineHeight),
    Math.max(font, headingFont || 0),
  );
}

export function readerScrollDelta(frame: HTMLElement, vertical: boolean, previous: number) {
  normalizeCrossAxis(frame, vertical ? "vertical" : "scroll");
  return vertical ? previous - frame.scrollLeft : frame.scrollTop - previous;
}

function bookPagesChanged(old: BookPages | null, next: BookPages) {
  return (
    old !== next &&
    (old?.before !== next.before ||
      old.bookTotal !== next.bookTotal ||
      old.chapterTotal !== next.chapterTotal ||
      old.estimated !== next.estimated ||
      old.chapterPages.length !== next.chapterPages.length ||
      old.chapterPages.some((count, i) => count !== next.chapterPages[i]))
  );
}

function jumpParagraph(position: ReaderPosition) {
  if (position.resumed || position.landing || position.atEnd) return;
  if (position.paragraphIndex !== undefined && position.paragraphIndex >= 0)
    return position.paragraphIndex;
}

type LayoutOptions = {
  prefs: ReaderTypographyPrefs;
  position: ReaderPosition;
  command: number;
  chapter: ReaderChapter;
  bookId: string;
  chapters: readonly ReaderChapter[];
  ordinal: number;
  viewport: Ref<ReaderViewport>;
  typography: string;
  preparing: boolean;
  obstructed: boolean;
  onPositionChange: () => void;
  onPrefetch: (delta: -1 | 1) => boolean | Promise<boolean>;
  onPlaced: () => void;
  onSettled: (snapshot: ReaderSettlement) => void;
  onVisibleParagraph?: ((paragraphIndex: number) => void) | undefined;
  sampleCue: () => string | null;
  dismissCue: () => void;
};

type Measurement = "resize" | "metrics" | "command" | "content";
// Page samples outlive a mounted track. Never reuse another mount's load ticket.
let nextFontGeneration = 0;

type Placement = {
  measure: (reason: Measurement) => void;
  commit: () => void;
  release: () => void;
  check: () => void;
};

export function useReaderLayout({
  prefs,
  position,
  command,
  chapter,
  bookId,
  chapters,
  ordinal,
  viewport,
  typography,
  preparing,
  obstructed,
  onPositionChange,
  onPrefetch,
  onPlaced,
  onSettled,
  onVisibleParagraph,
  sampleCue,
  dismissCue,
}: LayoutOptions) {
  const prefetch = useEffectEvent(onPrefetch);
  const notify = useEffectEvent(onPositionChange);
  const notifyPlaced = useEffectEvent(onPlaced);
  const publish = useEffectEvent(onSettled);
  const notifyVisibleParagraph = useEffectEvent((idx: number) => onVisibleParagraph?.(idx));
  const lastReportedPara = useRef<number | null>(null);
  const sample = useEffectEvent(sampleCue);
  const dismiss = useEffectEvent(dismissCue);
  const inputs = useEffectEvent(() => ({
    chapter,
    position,
    command,
    preparing,
    obstructed,
    columns,
    columnGap,
  }));
  const fontGeneration = useRef(0);
  const presetScale =
    READING_FONT_PRESETS.find((item) => item.key === prefs.fontKey)?.opticalScale ?? 1;
  const optical = Math.round(presetScale * getFontCustomScale(prefs.fontKey) * 1000) / 1000;
  const measurePages = useEffectEvent((el: HTMLElement, spread: boolean, leaves: number) => {
    const width = track.current?.getBoundingClientRect().width || el.clientWidth;
    const height =
      parseFloat(el.style.getPropertyValue("--reader-paged-height")) ||
      el.getBoundingClientRect().height ||
      el.clientHeight;
    const columnWidth = spread ? (width - columnGap) / 2 : width;
    return measureBookPages(
      bookId,
      chapters,
      ordinal,
      layoutFingerprint(el, prefs, spread, optical, {
        width,
        height,
        publisher: chapter.publisher,
        typography,
        fontGeneration: fontGeneration.current,
        publisherFaces: track.current?.dataset.publisherFaceMetrics ?? "",
        translationMode: el.querySelector(".reader-translation-inline")
          ? "translation_only"
          : (el.querySelector<HTMLElement>(".reader-translation-block")?.dataset.mode ?? "off"),
        annotationsVisible: !!el.querySelector(".reader-inline-bubble"),
      }),
      leaves,
      columnWidth > 0 && height > 0 ? columnWidth / height : 1,
    );
  });
  const frame = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLElement>(null);
  const inkPad = useRef(2);
  const columns = readerColumns(prefs);
  const columnGap = prefs.typographyV2?.layout?.columnGap ?? 56;
  const vertical = prefs.writingDirection === "vertical-rl";
  const paged = !vertical && prefs.pageTurnMode !== "scroll";
  const [layout, setLayout] = useState({
    spread: false,
    page: 0,
    total: 1,
    stride: 0,
    origins: [] as number[],
    leaves: 1,
    bookPages: null as BookPages | null,
  });
  // Several inputs can arrive before React commits the track transform.
  // Advance from the last accepted page and only capture text from a committed page.
  const latestLayout = useRef(layout);
  const motion = useRef<PageMotion | undefined>(undefined);
  const renderedLayout = useRef(layout);
  const applyLayout = useCallback((next: typeof layout) => {
    latestLayout.current = next;
    setLayout(next);
  }, []);
  const [atChapterEnd, setAtChapterEnd] = useState(false);
  const lastEnd = useRef(false);
  const syncChapterEnd = useEffectEvent(() => {
    const el = frame.current;
    const article = track.current;
    let next = false;
    if (el?.clientWidth && el.clientHeight && article && layout.stride > 0) {
      if (paged) {
        next = layout.page === layout.total - 1 && !article.dataset.turning;
      } else {
        const extent = vertical
          ? el.scrollWidth - el.clientWidth
          : el.scrollHeight - el.clientHeight;
        const offset = vertical ? Math.abs(el.scrollLeft) : el.scrollTop;
        next = extent <= 1 || offset >= extent - 2;
      }
    }
    if (lastEnd.current === next) return;
    lastEnd.current = next;
    setAtChapterEnd(next);
  });
  const [placed, setPlaced] = useState(false);
  const ready = useRef(false);
  const revision = useRef(0);
  const settled = useRef<ReaderSettlement | null>(null);
  const owner = useRef<Placement | null>(null);
  const anchor = useRef<ReaderPosition | null>(position);
  const direction = useRef<-1 | 1>(1);
  const lastCaptured = useRef<ReaderPosition | null>(null);
  const [jumpFocus, setJumpFocus] = useState<number>();
  useLayoutEffect(() => {
    if (jumpFocus === undefined) return;
    const timeout = window.setTimeout(() => setJumpFocus(undefined), 1200);
    return () => window.clearTimeout(timeout);
  }, [jumpFocus, command]);

  const metrics = JSON.stringify([
    typography,
    fontFingerprint(prefs, optical),
    columns,
    columnGap,
    prefs.lineHeight,
    prefs.marginPreset,
    prefs.usePublisherStyles,
    chapter.contentVersion,
    chapter.semanticGeneration,
    prefs.typographyV2?.paragraph,
    prefs.typographyV2?.layout,
  ]);
  const mode = prefs.pageTurnMode;
  const speed = prefs.typographyV2?.navigation?.motionSpeed;
  const { key, deferred, windowGeneration, windowInvalidated, paragraphs, html, publisher } =
    chapter;

  // Keep one observer and motion owner for this body. Replacement directory
  // snapshots, HUD updates and jumps must not tear down an in-flight turn.
  useLayoutEffect(() => {
    const el = frame.current;
    const node = track.current;
    if (!el || !node) return;
    const article = node;
    const windowBox = article.parentElement!;
    const axis = paged ? "paged" : vertical ? "vertical" : "scroll";
    const normalize = () => {
      normalizeCrossAxis(el, axis);
      if (paged) normalizeCrossAxis(windowBox, "paged");
    };
    normalize();
    const turns = paged ? createPageMotion(article, mode, () => latestLayout.current) : undefined;
    motion.current = turns;
    let disposed = false;
    let captureFrame = 0;
    let openingAnchor: ReaderPosition | null = null;
    let endFrame = 0;
    let scrollTimer: number | undefined;
    let scrolling = false;
    let scrollLeft = el.scrollLeft,
      scrollTop = el.scrollTop;
    let distance = 0;
    let measureFrame = 0;
    let measurementGeneration = 0;
    let dirty: Measurement | undefined;
    let quietFrame = 0;
    let preparationTimer: number | undefined;
    let useFallback = false;
    let geometry = "";
    let candidate: { command: number; offset: number; exact: boolean; revision: number } | null =
      null;
    const pendingPrefetch = new Set<-1 | 1>();
    const residentPrefetch = new Set<-1 | 1>();
    const alive = () =>
      !disposed && !deferred && !windowInvalidated?.aborted && article.isConnected;
    const busy = () => scrolling || turns?.isActive() || !!dirty || !!measureFrame;
    const offset = () =>
      paged
        ? -originForPage(
            latestLayout.current.origins,
            latestLayout.current.page,
            latestLayout.current.stride,
          )
        : vertical
          ? el.scrollLeft
          : el.scrollTop;
    const matches = () => {
      if (
        !candidate ||
        !alive() ||
        !el.clientWidth ||
        !el.clientHeight ||
        latestLayout.current !== renderedLayout.current ||
        turns?.isActive()
      )
        return false;
      // Computed matrix strings lose precision on long tracks. Compare the
      // actual translated border box to the stationary measure instead.
      const actual = paged
        ? article.getBoundingClientRect().left - article.parentElement!.getBoundingClientRect().left
        : offset();
      return Number.isFinite(actual) && Math.abs(actual - candidate.offset) <= 1;
    };
    const fingerprint = () => {
      const box = el.getBoundingClientRect();
      const width = article.getBoundingClientRect().width;
      return [
        box.left,
        box.top,
        el.clientWidth,
        el.clientHeight,
        width,
        article.scrollWidth,
        article.scrollHeight,
        paged ? 0 : el.scrollWidth,
        paged ? 0 : el.scrollHeight,
      ]
        .map((n) => Math.round(n * 64))
        .join("/");
    };
    // Use the measured page, never the initial one-page placeholder. Scroll
    // readers reach this check at rest, off the fling's hot path.
    const warmNeighbor = () => {
      const delta = direction.current;
      const { page, total, stride } = latestLayout.current;
      if (!stride || pendingPrefetch.has(delta) || residentPrefetch.has(delta)) return;
      if (paged) {
        const remaining = delta === 1 ? total - page - 1 : page;
        if (remaining > 2 && (total - remaining) / total < 0.85) return;
      } else {
        const extent = vertical
          ? el.scrollWidth - el.clientWidth
          : el.scrollHeight - el.clientHeight;
        const offset = vertical ? -el.scrollLeft : el.scrollTop;
        if (extent > 0 && (delta === 1 ? offset : extent - offset) / extent < 0.85) return;
      }
      const result = prefetch(delta);
      if (!result) return;
      pendingPrefetch.add(delta);
      void Promise.resolve(result)
        .then((ready) => {
          if (disposed) return;
          pendingPrefetch.delete(delta);
          if (ready) residentPrefetch.add(delta);
        })
        .catch(() => pendingPrefetch.delete(delta));
    };
    const remember = () => {
      // Keep the same character through resize bursts and late font loads. Never
      // replace an explicit jump with the first line of an intermediate page.
      if (
        anchor.current?.landing ||
        anchor.current?.atEnd ||
        (anchor.current?.paragraphIndex !== undefined && anchor.current.paragraphIndex >= 0)
      )
        return;
      if (!ready.current || busy() || latestLayout.current !== renderedLayout.current) return;
      const captured = captureReadingAnchor(
        el,
        inputs().chapter,
        paged
          ? {
              track: article,
              page: latestLayout.current.page,
              stride: latestLayout.current.stride,
              origins: latestLayout.current.origins,
            }
          : undefined,
        lastCaptured.current ?? undefined,
      );
      if (captured) {
        anchor.current = captured;
        lastCaptured.current = captured;
        openingAnchor = axis === "scroll" && el.scrollTop === 0 ? captured : null;
        if (
          typeof captured.paragraphIndex === "number" &&
          captured.paragraphIndex >= 0 &&
          captured.paragraphIndex !== lastReportedPara.current
        ) {
          lastReportedPara.current = captured.paragraphIndex;
          notifyVisibleParagraph(captured.paragraphIndex);
        }
      }
    };
    function queueCapture() {
      if (!ready.current || !alive() || busy() || captureFrame) return;
      captureFrame = requestAnimationFrame(() => {
        captureFrame = 0;
        if (!alive() || !ready.current || busy() || latestLayout.current !== renderedLayout.current)
          return;
        remember();
        warmNeighbor();
      });
    }
    const visibility = visibleParagraphs(el, queueCapture);
    function cancelQuiet() {
      cancelAnimationFrame(quietFrame);
      quietFrame = 0;
    }
    // A timeout makes the page usable, but only final metrics may consume
    // the resume cue or replace an explicit chapter-end landing with an anchor.
    const pendingMetrics = () => inputs().preparing || article.dataset.publisherFonts === "pending";
    const canSettle = () => !document.hidden && !inputs().obstructed && !pendingMetrics();
    function startQuiet() {
      cancelQuiet();
      const current = candidate;
      if (!current || settled.current || busy() || !ready.current || !canSettle()) return;
      let first: { time: number; geometry: string; line: string | null } | undefined;
      const check = (time: number) => {
        quietFrame = 0;
        if (!alive() || current !== candidate || busy() || !canSettle()) return;
        if (first && time - first.time < 120) {
          quietFrame = requestAnimationFrame(check);
          return;
        }
        if (!matches()) return;
        const stamp = fingerprint();
        const line = sample();
        if (!first || first.geometry !== stamp || first.line !== line) {
          first = { time, geometry: stamp, line };
          quietFrame = requestAnimationFrame(check);
          return;
        }
        const { page, total } = latestLayout.current;
        const snapshot: ReaderSettlement = {
          chapterKey: key,
          generation: windowGeneration,
          command: current.command,
          revision: current.revision,
          mode: paged ? "paged" : vertical ? "vertical" : "scroll",
          page,
          total,
          position: anchor.current,
          exact: current.exact,
          targetVisible: !!line,
        };
        settled.current = snapshot;
        if (
          anchor.current?.landing ||
          anchor.current?.atEnd ||
          (anchor.current?.chapterFraction !== undefined && anchor.current.startUtf16 === undefined)
        ) {
          anchor.current = null;
          remember();
        }
        article.dispatchEvent(new CustomEvent("ps-reader-settled", { detail: snapshot }));
        publish(snapshot);
      };
      quietFrame = requestAnimationFrame(check);
    }
    function tryPlaced() {
      if (!candidate || busy() || !matches()) return;
      const firstPlacement = !ready.current;
      ready.current = true;
      setPlaced(true);
      if (firstPlacement) notifyPlaced();
      syncChapterEnd();
      article.dispatchEvent(new Event("ps-reader-layout"));
      queueCapture();
      startQuiet();
    }
    function release() {
      cancelQuiet();
      candidate = null;
      settled.current = null;
      setJumpFocus(undefined);
      anchor.current = null;
      notify();
      queueCapture();
    }
    const rest = () => {
      normalize();
      if (!scrolling) return;
      scrolling = false;
      window.clearTimeout(scrollTimer);
      if (dirty) queueMeasure(dirty);
      else {
        queueCapture();
        startQuiet();
      }
    };
    const scrolled = () => {
      if (paged) return normalize();
      const delta = readerScrollDelta(el, vertical, vertical ? scrollLeft : scrollTop);
      if (!ready.current || !delta) return;
      direction.current = delta > 0 ? 1 : -1;
      distance += Math.abs(delta);
      scrollLeft = el.scrollLeft;
      scrollTop = el.scrollTop;
      scrolling = true;
      cancelQuiet();
      cancelAnimationFrame(captureFrame);
      captureFrame = 0;
      if (distance >= 2) dismiss();
      if (candidate) candidate.offset = offset();
      if (!endFrame)
        endFrame = requestAnimationFrame(() => {
          endFrame = 0;
          syncChapterEnd();
        });
      setJumpFocus(undefined);
      anchor.current = null;
      notify();
      window.clearTimeout(scrollTimer);
      scrollTimer = window.setTimeout(rest, 90);
    };
    const measure = (reason: Measurement) => {
      if (!alive()) return;
      normalize();
      const { columns, columnGap, command } = inputs();
      const force = reason !== "resize";
      if (!el.clientWidth || !el.clientHeight) {
        geometry = "";
        ready.current = false;
        cancelQuiet();
        return;
      }
      if (!force && geometry === fingerprint()) {
        if (!ready.current) tryPlaced();
        return;
      }
      if ((turns?.isActive() || scrolling) && reason !== "command") {
        dirty = force ? reason : (dirty ?? reason);
        return;
      }
      // A turn or scroll releases its old anchor. A font event can beat the
      // next capture frame, so recover the committed destination before sizing.
      if (reason !== "command" && !anchor.current) remember();
      if (!pendingMetrics()) useFallback = false;
      else if (!useFallback) {
        cancelQuiet();
        if (reason === "command") ready.current = false;
        preparationTimer ??= window.setTimeout(() => {
          useFallback = true;
          measure("metrics");
        }, 1500);
        return;
      }
      window.clearTimeout(preparationTimer);
      preparationTimer = undefined;
      const generation = ++measurementGeneration;
      cancelQuiet();
      // invalidate() dispatches turnSettled synchronously. Drop the old
      // request before that listener can re-enter this placement.
      dirty = undefined;
      cancelAnimationFrame(measureFrame);
      measureFrame = 0;
      if (reason === "command") {
        scrolling = false;
        window.clearTimeout(scrollTimer);
        if (turns?.isActive()) turns.invalidate();
      }
      if (settled.current && reason !== "content") dismiss();
      settled.current = null;
      const box =
        vertical || el.hasAttribute("data-full-image") ? null : textBoxMetrics(el, article);
      inkPad.current = box?.padTop ?? 2;
      if (!paged && box) article.style.paddingBlockStart = Math.max(4, box.padTop) + "px";
      else article.style.removeProperty("padding-block-start");
      if (paged && box) {
        const { flowHeight, padTop, padBottom } = box;
        el.style.setProperty("--reader-paged-height", flowHeight + "px");
        el.style.setProperty("--reader-ink-pad-top", padTop + "px");
        el.style.setProperty("--reader-ink-pad-bottom", padBottom + "px");
        // Let the track's 100% resolve against the content box. Only the
        // stationary clipping window includes the ink above/below the flow.
        windowBox.style.boxSizing = "content-box";
        windowBox.style.height = "var(--reader-paged-height)";
        windowBox.style.paddingBlock = "var(--reader-ink-pad-top) var(--reader-ink-pad-bottom)";
      } else {
        for (const name of [
          "--reader-paged-height",
          "--reader-ink-pad-top",
          "--reader-ink-pad-bottom",
        ])
          el.style.removeProperty(name);
        windowBox.style.removeProperty("box-sizing");
        windowBox.style.removeProperty("height");
        windowBox.style.removeProperty("padding-block");
      }
      const spread = measureReaderSpread(el, article, columns, paged, columnGap);
      const measured = paged ? measureColumnGeometry(el, article, spread, columnGap) : null;
      const stride =
        measured?.stride ?? (article.getBoundingClientRect().width || el.clientWidth) + columnGap;
      const origins = measured?.spreadOrigins ?? [0];
      if (!Number.isFinite(stride) || stride <= 0) return;
      const total = measured?.total ?? 1;
      if (spread && paged && total === 1) el.dataset.balanced = "true";
      const leaves = measured?.leaves ?? scrollLeaves(el, vertical);
      // At the chapter opening the first source paragraph may follow a
      // synthetic heading. Keeping that paragraph's old ratio would trim the
      // heading when it wraps after a font or orientation change.
      const target =
        reason !== "command" && anchor.current === openingAnchor ? null : anchor.current;
      const old = latestLayout.current;
      const reflow =
        reason !== "command" && ready.current
          ? { page: old.page, scrollOffset: vertical ? el.scrollLeft : el.scrollTop }
          : undefined;
      const requested = target
        ? placeReaderPosition(
            el,
            target,
            paged ? { track: article, stride, origins } : undefined,
            inkPad.current,
            reflow,
          )
        : undefined;
      normalize();
      if (!alive() || generation !== measurementGeneration) return;
      scrollLeft = el.scrollLeft;
      scrollTop = el.scrollTop;
      const targetPage = requested ?? old.page;
      const page = Number.isFinite(targetPage) ? Math.max(0, Math.min(total - 1, targetPage)) : 0;
      turns?.place(page, stride, origins);
      candidate = {
        command,
        revision: ++revision.current,
        offset: paged ? -originForPage(origins, page, stride) : offset(),
        exact: !paged || targetPage === page,
      };
      geometry = fingerprint();
      const bookPages = measurePages(el, spread, leaves);
      if (
        bookPagesChanged(old.bookPages, bookPages) ||
        old.spread !== spread ||
        old.total !== total ||
        old.leaves !== leaves ||
        old.page !== page ||
        old.stride !== stride ||
        origins.some((x, i) => x !== old.origins[i])
      ) {
        applyLayout({ spread, total, page, stride, origins, leaves, bookPages });
      } else tryPlaced();
    };
    function queueMeasure(reason: Measurement) {
      if (!alive()) return;
      if (reason !== "resize" || !dirty) dirty = reason;
      if (measureFrame || turns?.isActive() || scrolling) return;
      const generation = measurementGeneration;
      measureFrame = requestAnimationFrame(() => {
        if (!alive() || generation !== measurementGeneration) return;
        measureFrame = 0;
        const why = dirty;
        dirty = undefined;
        if (why) measure(why);
        if (!quietFrame) startQuiet();
      });
    }
    const resize = () => {
      if (!alive()) return;
      normalize();
      if (geometry && !turns?.isActive() && !scrolling && geometry === fingerprint()) return;
      queueMeasure("resize");
    };
    const changed = () => queueMeasure("metrics");
    const fontChanged = () => {
      if (!alive()) return;
      remember();
      fontGeneration.current = ++nextFontGeneration;
      queueMeasure("metrics");
    };
    const publisherReady = (event: Event) => {
      // PublisherCanvas also bubbles a ready event when its fit changes.
      if (event.target === article && alive()) remember();
      changed();
    };
    const visible = () => {
      if (document.hidden) cancelQuiet();
      else queueMeasure("resize");
    };
    const onTurnSettled = () => {
      normalize();
      const reason = dirty;
      dirty = undefined;
      if (reason) measure(reason);
      syncChapterEnd();
      queueCapture();
      if (!quietFrame) startQuiet();
    };
    const unbind = bindReaderFrame(
      el,
      (target) => {
        if (
          target.chapterKey
            ? target.chapterKey !== key
            : target.chapterIndex !== inputs().chapter.index
        )
          return false;
        dismiss();
        anchor.current = target;
        setJumpFocus(jumpParagraph(target));
        measure("command");
        return true;
      },
      remember,
    );
    owner.current = {
      measure,
      commit() {
        if (candidate) tryPlaced();
        else if (ready.current && renderedLayout.current === latestLayout.current) {
          syncChapterEnd();
          article.dispatchEvent(new Event("ps-reader-layout"));
          queueCapture();
        }
      },
      release,
      check: startQuiet,
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    if (!paged && el.firstElementChild) observer.observe(el.firstElementChild);
    // Column fragmentation can change without resizing the frame or the
    // article. Watch disclosure state and conditional endnote mounts, even
    // inside data-ps-skip, without reacting to marks, focus or track transforms.
    const notes = "section[data-ps-skip][data-reader-interactive], .reader-endnote-list, details";
    const beforeDisclosure = (event: Event) => {
      if (!ready.current || !alive() || busy() || !(event.target instanceof Element)) return;
      if (!event.target.closest("summary, [aria-expanded]")?.closest(notes)) return;
      // Expanding is user input, even during the quiet period of a jump to
      // the chapter end. Do not follow the old landing to a newly added page.
      const point = anchor.current;
      if (point?.landing || point?.atEnd || (point?.paragraphIndex ?? -1) < 0)
        anchor.current = null;
      remember();
    };
    article.addEventListener("click", beforeDisclosure, true);
    const noteChanges = new MutationObserver((records) => {
      for (const record of records) {
        const source =
          record.target instanceof Element ? record.target : record.target.parentElement;
        if (
          source?.closest(notes) ||
          [...record.addedNodes, ...record.removedNodes].some(
            (node) => node instanceof Element && (node.matches(notes) || node.querySelector(notes)),
          )
        ) {
          queueMeasure("content");
          break;
        }
      }
    });
    noteChanges.observe(article, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["open", "aria-expanded", "hidden"],
    });
    // A figure can shift a paragraph to the next column without changing the
    // frame or total scroll width. Reflow through the same anchored queue as
    // late fonts, including when a failed image is replaced by its fallback.
    const images = new ResizeObserver(changed);
    for (const image of article.querySelectorAll(
      ".reader-figure img, img.reader-inline-image, img.reader-inline-formula, img.reader-inline-ornament",
    ))
      images.observe(image);
    article.addEventListener("ps-publisher-ready", publisherReady);
    article.addEventListener("load", changed, true);
    article.addEventListener("error", changed, true);
    article.addEventListener(turnSettled, onTurnSettled);
    document.fonts?.addEventListener("loadingdone", fontChanged);
    document.fonts?.addEventListener("loadingerror", fontChanged);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("resize", resize);
    el.addEventListener("scroll", scrolled, { passive: true });
    if (paged) windowBox.addEventListener("scroll", normalize, { passive: true });
    el.addEventListener("scrollend", rest);
    return () => {
      disposed = true;
      ready.current = false;
      settled.current = null;
      owner.current = null;
      unbind();
      visibility.disconnect();
      window.clearTimeout(scrollTimer);
      window.clearTimeout(preparationTimer);
      cancelQuiet();
      cancelAnimationFrame(captureFrame);
      cancelAnimationFrame(endFrame);
      cancelAnimationFrame(measureFrame);
      observer.disconnect();
      noteChanges.disconnect();
      article.removeEventListener("click", beforeDisclosure, true);
      images.disconnect();
      article.removeEventListener("ps-publisher-ready", publisherReady);
      article.removeEventListener("load", changed, true);
      article.removeEventListener("error", changed, true);
      article.removeEventListener(turnSettled, onTurnSettled);
      turns?.dispose();
      motion.current = undefined;
      document.fonts?.removeEventListener("loadingdone", fontChanged);
      document.fonts?.removeEventListener("loadingerror", fontChanged);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("resize", resize);
      el.removeEventListener("scroll", scrolled);
      if (paged) windowBox.removeEventListener("scroll", normalize);
      el.removeEventListener("scrollend", rest);
    };
  }, [
    applyLayout,
    key,
    deferred,
    windowGeneration,
    windowInvalidated,
    paragraphs,
    html,
    publisher,
    paged,
    vertical,
    mode,
    speed,
  ]);

  // The command is independent of a request still loading behind this surface.
  const applied = useRef<{
    owner: Placement;
    chapters: readonly ReaderChapter[];
    paragraphs: ReaderChapter["paragraphs"];
    key: string;
    command: number;
    metrics: string;
    preparing: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const current = owner.current;
    if (!current) return;
    const prior = applied.current;
    const jump = prior?.command !== command;
    if (jump) {
      const target = inputs().position;
      anchor.current = target;
      lastCaptured.current = null;
      direction.current = target.landing || target.atEnd ? -1 : 1;
      setJumpFocus(jumpParagraph(target));
    }
    if (
      !jump &&
      prior?.key === key &&
      prior.paragraphs !== paragraphs &&
      prior.paragraphs.length &&
      anchor.current
    ) {
      anchor.current = relocateReadingAnchor(anchor.current, prior.paragraphs, paragraphs);
      lastCaptured.current = anchor.current;
    }
    applied.current = { owner: current, command, metrics, preparing, key, paragraphs, chapters };
    if (jump || prior?.owner !== current) current.measure(jump ? "command" : "content");
    else if (prior.metrics !== metrics || prior.preparing !== preparing) current.measure("metrics");
    else if (prior.chapters !== chapters && frame.current && ready.current) {
      // A changed directory can invalidate an earlier chapter's leaf sample
      // without changing this track. Keep the current page and motion owner.
      const old = latestLayout.current;
      const bookPages = measurePages(frame.current, old.spread, old.leaves);
      if (bookPagesChanged(old.bookPages, bookPages)) applyLayout({ ...old, bookPages });
    }
  }, [
    applyLayout,
    chapters,
    command,
    metrics,
    preparing,
    key,
    deferred,
    windowGeneration,
    windowInvalidated,
    paragraphs,
    html,
    publisher,
    paged,
    vertical,
    mode,
    speed,
  ]);

  useLayoutEffect(() => {
    renderedLayout.current = layout;
    owner.current?.commit();
  }, [layout]);
  useLayoutEffect(() => owner.current?.check(), [obstructed]);

  useImperativeHandle(
    viewport,
    () => ({
      chapterKey: key,
      get placed() {
        const el = frame.current;
        return !!(
          ready.current &&
          !windowInvalidated?.aborted &&
          el?.isConnected &&
          el.clientWidth &&
          el.clientHeight
        );
      },
      get settled() {
        return settled.current;
      },
      dismissCue,
      get motion() {
        return motion.current;
      },
      snapshot() {
        const el = frame.current;
        if (!el || !ready.current) return {};
        const current = latestLayout.current;
        const point =
          !anchor.current?.landing &&
          !anchor.current?.atEnd &&
          anchor.current?.paragraphIndex !== undefined &&
          anchor.current.paragraphIndex >= 0
            ? anchor.current
            : captureReadingAnchor(
                el,
                chapter,
                paged && track.current
                  ? {
                      track: track.current,
                      page: current.page,
                      stride: current.stride,
                      origins: current.origins,
                    }
                  : undefined,
                anchor.current ?? lastCaptured.current ?? undefined,
              );
        return {
          ...point,
          // A restored character may carry a page or offset from an older layout.
          ...(paged
            ? { page: current.page }
            : { scrollOffset: vertical ? el.scrollLeft : el.scrollTop }),
        };
      },
      fraction() {
        if (paged) return latestLayout.current.page / latestLayout.current.total;
        const el = frame.current;
        if (!el) return 0;
        const extent = vertical
          ? el.scrollWidth - el.clientWidth
          : el.scrollHeight - el.clientHeight;
        return extent > 0 ? (vertical ? -el.scrollLeft : el.scrollTop) / extent : 0;
      },
      turn(delta, hasNeighbor) {
        if (paged) {
          const current = latestLayout.current;
          const next = current.page + delta;
          if (next < 0 || next >= current.total) {
            if (hasNeighbor) motion.current?.invalidate();
            else motion.current?.turn(delta);
            return false;
          }
          const animation = motion.current?.turn(delta);
          direction.current = delta;
          owner.current?.release();
          applyLayout({ ...current, page: next });
          return animation ?? true;
        }
        const el = frame.current;
        if (!el?.clientWidth || !el.clientHeight) return false;
        const size = vertical ? el.clientWidth : el.clientHeight;
        if (!Number.isFinite(size) || size <= 0) return false;
        const current = vertical ? -el.scrollLeft : el.scrollTop;
        const limit = (vertical ? el.scrollWidth : el.scrollHeight) - size;
        if (delta === 1 ? current >= limit - 1 : current <= 1) return false;
        direction.current = delta;
        owner.current?.release();
        normalizeCrossAxis(el, vertical ? "vertical" : "scroll");
        const target = findFullLineScrollTarget(el, delta, inkPad.current);
        if (vertical) el.scrollLeft = -target;
        else el.scrollTop = target;
        return true;
      },
    }),
    [applyLayout, chapter, paged, vertical, key, windowInvalidated, dismissCue],
  );
  return { frame, track, vertical, paged, layout, jumpFocus, atChapterEnd, placed };
}

type FrameRef = ReturnType<typeof useReaderLayout>["frame"];
type Cluster = ReturnType<typeof clusterAnnotationDots>[number];

// Index the mounted chapter once. IntersectionObserver follows both scrolling
// and translated columns, including the clipping box inside a wide frame.
export function visibleParagraphs(
  frame: HTMLElement,
  queue: () => void,
  counts?: ReadonlyMap<number, number>,
  selector = ".reader-paragraph",
) {
  const visible = new Set<HTMLElement>();
  let disposed = false;
  const observer = new IntersectionObserver(
    (entries) => {
      if (disposed) return;
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const source = node.matches("[data-para-index]")
          ? node
          : node.querySelector<HTMLElement>("[data-para-index]");
        if (entry.isIntersecting) {
          visible.add(node);
          source?.setAttribute("data-ps-visible", "true");
        } else {
          visible.delete(node);
          source?.removeAttribute("data-ps-visible");
        }
      }
      queue();
    },
    { root: frame },
  );
  for (const node of frame.querySelectorAll<HTMLElement>(counts ? "[data-para-index]" : selector)) {
    if (!counts || counts.has(Number(node.dataset.paraIndex))) observer.observe(node);
  }
  return {
    visible,
    disconnect() {
      disposed = true;
      observer.disconnect();
      visible.clear();
    },
  };
}

export function useMarginBubbles(
  frame: FrameRef,
  bubbles: readonly CoReadingBubbleItem[],
  layout: ReturnType<typeof useReaderLayout>["layout"],
  vertical: boolean,
  paged = false,
) {
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const refresh = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const el = frame.current;
    const measureElement = el?.firstElementChild;
    if (!el || !measureElement) return;
    const counts = new Map<number, number>();
    for (const b of bubbles) {
      if (b.visibility === "public" && b.paragraphIndex >= 0)
        counts.set(b.paragraphIndex, (counts.get(b.paragraphIndex) ?? 0) + 1);
    }
    if (!counts.size) {
      setClusters([]);
      return;
    }
    let raf = 0;
    const queue = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };
    refresh.current = queue;
    const anchors = visibleParagraphs(el, queue, counts);
    const place = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const measure = measureElement.getBoundingClientRect();
      const clip = paged
        ? {
            top: Math.max(box.top, measure.top),
            bottom: Math.min(box.bottom, measure.bottom),
            left: Math.max(box.left, measure.left),
            right: Math.min(box.right, measure.right),
          }
        : box;
      const dots = [];
      for (const element of anchors.visible) {
        const paragraphIndex = Number(element.dataset.paraIndex);
        const count = counts.get(paragraphIndex)!;
        const rect = Array.from(element.getClientRects()).find(
          (r) =>
            r.bottom > clip.top &&
            r.top < clip.bottom &&
            r.right > clip.left + 1 &&
            r.left < clip.right - 1,
        );
        if (!rect) continue;
        const left = el.dataset.spread === "true" && rect.left < box.left + box.width / 2;
        const x = vertical
          ? Math.min(box.right - 22, Math.max(box.left + 22, rect.right - 14))
          : left
            ? measure.left - 22
            : measure.right + 22;
        const y = vertical
          ? box.bottom + 22
          : Math.max(box.top + 22, Math.min(box.bottom - 22, rect.top + 16));
        dots.push({ x, y, paragraphIndex, column: left ? 0 : 1, count });
      }
      // Nodes re-enter the set in reverse order when scrolling backwards.
      dots.sort((a, b) => a.paragraphIndex - b.paragraphIndex);
      const next = clusterAnnotationDots(dots);
      setClusters((current) => (!current.length && !next.length ? current : next));
    };
    const observer = new ResizeObserver(queue);
    observer.observe(el);
    el.addEventListener("scroll", queue, { passive: true });
    el.addEventListener("load", queue, true);
    el.addEventListener(turnSettled, queue);
    document.fonts?.addEventListener("loadingdone", queue);
    return () => {
      refresh.current = null;
      anchors.disconnect();
      observer.disconnect();
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", queue);
      el.removeEventListener("load", queue, true);
      el.removeEventListener(turnSettled, queue);
      document.fonts?.removeEventListener("loadingdone", queue);
    };
  }, [frame, bubbles, vertical, paged]);
  // A fragment spanning several pages may remain intersecting after a turn.
  useLayoutEffect(() => refresh.current?.(), [layout]);
  return clusters;
}
