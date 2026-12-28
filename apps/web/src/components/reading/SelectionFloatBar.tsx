"use client";

import { useSiteCopy, useExtraCopy } from "@/lib/ui/site-copy-context";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "@/components/primitives";
import { formatSiteCopy } from "@/config/site-copy";
import {
  clipRangeToContainer,
  extractProseSelection,
  type CapturedProseSelection,
  type CapturedSelectionAnchor,
} from "@/lib/ui/bubble-anchors";

import { attachLocalMarks, markSwatches } from "@powlshaw/reader-core";
// Production CSS may shorten #ffffff to #fff. The solver needs six-digit sRGB.
function markTheme(root: HTMLElement) {
  const style = getComputedStyle(root);
  const hex = (key: string) =>
    style
      .getPropertyValue(key)
      .trim()
      .replace(/^#([a-f0-9])([a-f0-9])([a-f0-9])$/i, "#$1$1$2$2$3$3");
  const sheet = hex("--bg-sheet");
  const dark = parseInt(sheet.slice(1, 3), 16) < 128;
  return {
    sheet,
    dark,
    ink1: hex("--ink-primary"),
    ink2: hex("--ink-secondary"),
    strength: parseFloat(style.getPropertyValue("--local-mark-strength")) || (dark ? 10 : 16),
  };
}

export interface SelectionFloatBarProps {
  readonly markScope?: string | null;
  readonly revision?: string;
  readonly proseRef: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  /** Suppresses the top-layer popover while another modal/drawer is open so overlays never collide. */
  readonly suppressed?: boolean;
  readonly savingQuickPrivate?: boolean;
  readonly showBubbleActions?: boolean;
  readonly onDropBubble?: ((anchor: CapturedSelectionAnchor) => void) | undefined;
  readonly onQuickPrivateSave?: ((anchor: CapturedSelectionAnchor) => void) | undefined;
  readonly onShareExcerpt?: ((selection: CapturedProseSelection) => void) | undefined;
  /** Strictly provided ONLY for revealed, publicly published original works (`08 §3.2`, `D75`). */
  readonly onTransferToNotes?: ((selection: CapturedProseSelection) => void) | undefined;
  /** Notifies parent reader chrome whenever a latched selection exists (for safe topbar/drawer entry). */
  readonly onCaptureChange?: ((selection: CapturedProseSelection | null) => void) | undefined;
  /** Incrementing signal from parent to clear latched selection (e.g. when topbar quick-share triggers). */
  readonly clearSignal?: number;
}

const SELECTION_DEBOUNCE_MS = 90;

function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Top-Layer `popover="manual"` Safe-Area Selection Bar (`modern-web-guidance` `copy-button` §3):
 * - Renders inside the browser top layer (`showPopover()` / `hidePopover()`) so no ancestor
 *   `overflow`, `transform`, or `z-index` can bury the bar behind site chrome or hovercards.
 * - Continuously tracks multi-paragraph & HTML-rich selections via `selectionchange` + immediate
 *   `pointerup` / `touchend` / `keyup` flush so dragging across paragraphs never stalls on paragraph 1.
 * - Preserves live selection on bar `pointerdown` / `mousedown`, and latches on coarse-pointer
 *   devices when mobile OS overlays momentarily clear `window.getSelection()`.
 */
export function SelectionFloatBar({
  markScope,
  revision,
  proseRef,
  enabled,
  suppressed = false,
  savingQuickPrivate = false,
  showBubbleActions = true,
  onDropBubble,
  onQuickPrivateSave,
  onShareExcerpt,
  onTransferToNotes,
  onCaptureChange,
  clearSignal = 0,
}: Readonly<SelectionFloatBarProps>) {
  const catalog = useSiteCopy();
  const copy = useExtraCopy("readingPaper");
  const store = useRef<ReturnType<typeof attachLocalMarks>>(undefined);
  const selectionRange = useRef<Range | null>(null);
  const [palette, setPalette] = useState(false);
  const [custom, setCustom] = useState("#a5adba");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const root = proseRef.current;
    if (!enabled || !markScope || !root) return;
    const marks = attachLocalMarks(root, markScope, () => markTheme(root));
    store.current = marks;
    return () => {
      marks?.dispose();
      store.current = undefined;
      selectionRange.current = null;
    };
  }, [enabled, markScope, proseRef, revision]);
  function paint(color: string | { customColor: string } | null) {
    const range = selectionRange.current;
    if (!range || !store.current?.save(range, color)) {
      setFailed(true);
      return;
    }
    clearSelection();
  }
  const p5 = useExtraCopy("p5").reading;

  const [capturedState, setCapturedState] = useState<{
    readonly selection: CapturedProseSelection | null;
    readonly signal: number;
  }>({ selection: null, signal: clearSignal });
  const timerRef = useRef<number | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const pointerDownInBarRef = useRef(false);
  const onCaptureChangeRef = useRef(onCaptureChange);
  const suppressedRef = useRef(suppressed);

  useEffect(() => {
    onCaptureChangeRef.current = onCaptureChange;
  }, [onCaptureChange]);

  useEffect(() => {
    suppressedRef.current = suppressed;
  }, [suppressed]);

  const activeCapture =
    enabled && capturedState.signal === clearSignal ? capturedState.selection : null;

  useEffect(() => {
    onCaptureChangeRef.current?.(activeCapture);
  }, [activeCapture]);

  useEffect(() => {
    if (!enabled) return;

    const readSelectionNow = (allowEmptyClear: boolean) => {
      if (suppressedRef.current) return;
      const proseEl = proseRef.current;
      if (!proseEl) return;
      const extracted = extractProseSelection(proseEl);
      if (extracted) {
        const live = window.getSelection();
        const next = live?.rangeCount ? clipRangeToContainer(live.getRangeAt(0), proseEl) : null;
        const prev = selectionRange.current;
        if (
          next &&
          prev &&
          barRef.current?.dataset.open === "true" &&
          next.compareBoundaryPoints(Range.START_TO_START, prev) === 0 &&
          next.compareBoundaryPoints(Range.END_TO_END, prev) === 0
        )
          return;
        selectionRange.current = next;
        setPalette(false);
        setFailed(false);
        setCapturedState({ selection: extracted, signal: clearSignal });
        return;
      }

      if (!allowEmptyClear || pointerDownInBarRef.current) return;
      const barEl = barRef.current;
      if (barEl && document.activeElement && barEl.contains(document.activeElement)) return;

      const liveSel = window.getSelection();
      const collapsedOrEmpty = !liveSel || liveSel.isCollapsed || liveSel.rangeCount === 0;
      // On desktop (`pointer: fine`), clicking away collapses selection and dismisses the bar cleanly.
      // On touch (`pointer: coarse`), mobile OS copy/translate menus may momentarily collapse selection,
      // so keep the latch until explicit cancel, Esc, or tapping outside after selection ended.
      if (collapsedOrEmpty && !isCoarsePointerDevice()) {
        setCapturedState((prev) =>
          prev.selection === null ? prev : { selection: null, signal: clearSignal },
        );
      }
    };

    const scheduleRead = (allowEmptyClear: boolean) => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        readSelectionNow(allowEmptyClear);
      }, SELECTION_DEBOUNCE_MS);
    };

    const handleSelectionChange = () => {
      scheduleRead(true);
    };

    const handleGestureEnd = (event: Event) => {
      const target = event.target as Node | null;
      if (target && barRef.current?.contains(target)) {
        pointerDownInBarRef.current = false;
        return;
      }
      pointerDownInBarRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      // Flush on next frame so the browser finalizes the selection range after pointer/touch release.
      window.requestAnimationFrame(() => readSelectionNow(true));
    };

    const handlePointerCancel = () => {
      pointerDownInBarRef.current = false;
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      if (
        event.shiftKey ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "a" ||
        event.key === "A"
      ) {
        readSelectionNow(true);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !suppressedRef.current) {
        setCapturedState({ selection: null, signal: clearSignal });
      }
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("pointerup", handleGestureEnd, true);
    document.addEventListener("touchend", handleGestureEnd, true);
    document.addEventListener("pointercancel", handlePointerCancel, true);
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("pointerup", handleGestureEnd, true);
      document.removeEventListener("touchend", handleGestureEnd, true);
      document.removeEventListener("pointercancel", handlePointerCancel, true);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("keydown", handleKeyDown);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, [clearSignal, enabled, proseRef]);

  // Sync React latch state if external code (Android back button / route cleanup) calls `hidePopover()`.
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const onToggle = (event: Event) => {
      const nextState = (event as Event & { readonly newState?: string }).newState;
      if (el.hasAttribute("data-route-closing")) {
        el.removeAttribute("data-route-closing");
      }
      let popoverOpen = false;
      try {
        popoverOpen = el.matches(":popover-open");
      } catch {
        popoverOpen = false;
      }
      const isNowClosed = nextState === "closed" && !popoverOpen;
      if (isNowClosed && !suppressedRef.current) {
        setCapturedState((prev) => ({ selection: null, signal: prev.signal }));
      }
    };
    el.addEventListener("toggle", onToggle);
    return () => el.removeEventListener("toggle", onToggle);
  }, []);

  const shouldShow = Boolean(activeCapture) && !suppressed;

  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const canPopover = typeof el.showPopover === "function" && typeof el.hidePopover === "function";
    if (!canPopover) {
      el.style.display = shouldShow ? "flex" : "";
      return;
    }
    try {
      const isOpen = el.matches(":popover-open");
      if (shouldShow && !isOpen) {
        el.showPopover();
      } else if (!shouldShow && isOpen) {
        el.hidePopover();
      }
      el.style.display = "";
    } catch {
      // Gracefully fall back to fixed CSS positioning if engine rejects top-layer toggle.
      el.style.display = shouldShow ? "flex" : "";
    }
  }, [shouldShow]);

  useEffect(() => {
    const el = barRef.current;
    if (!el || !shouldShow) return;
    const viewport = window.visualViewport;
    const place = () => {
      const rect = selectionRange.current?.getBoundingClientRect();
      if (!rect) return;
      const top = viewport?.offsetTop ?? 0;
      const height = viewport?.height ?? window.innerHeight;
      const width = viewport?.width ?? window.innerWidth;
      const bottom = top + height;
      const header =
        document.querySelector(".ps-book-sticky-shell")?.getBoundingClientRect().bottom ?? 0;
      const upper = Math.max(top, header);
      el.style.setProperty("--selection-top", upper + "px");
      el.style.setProperty("--selection-bottom", Math.max(0, window.innerHeight - bottom) + "px");
      el.style.setProperty("--selection-center", (viewport?.offsetLeft ?? 0) + width / 2 + "px");
      el.style.setProperty("--selection-width", width + "px");
      el.style.setProperty("--selection-height", height + "px");
      const above = rect.top - upper;
      const below = bottom - rect.bottom;
      el.dataset.above = String(below < el.offsetHeight + 96 && above > below);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
      observer.disconnect();
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      delete el.dataset.above;
    };
  }, [activeCapture, shouldShow, palette]);
  const clearSelection = () => {
    selectionRange.current = null;
    setPalette(false);
    setFailed(false);
    pointerDownInBarRef.current = false;
    setCapturedState({ selection: null, signal: clearSignal });
    window.getSelection()?.removeAllRanges();
  };

  const previewText = activeCapture
    ? Array.from(activeCapture.previewText).length > 22
      ? `${Array.from(activeCapture.previewText).slice(0, 22).join("")}…`
      : activeCapture.previewText
    : "";

  const selectionSummaryLabel = activeCapture
    ? activeCapture.isMultiParagraph
      ? formatSiteCopy(p5.selectionSummaryMultiTemplate, {
          paragraphs: activeCapture.paragraphCount,
          chars: activeCapture.charCount,
        })
      : formatSiteCopy(p5.selectionSummarySingleTemplate, {
          chars: activeCapture.charCount,
        })
    : "";

  // Roving-tabindex keyboard fallback only when native `focusgroup` is absent (`modern-web-guidance` `toolbar`).
  useEffect(() => {
    const bar = barRef.current;
    if (palette && shouldShow)
      bar
        ?.querySelector<HTMLButtonElement>(".ps-mark-palette button")
        ?.focus({ preventScroll: true });
    if (!bar || typeof HTMLElement === "undefined" || "focusGroup" in HTMLElement.prototype) {
      return;
    }
    const getButtons = () =>
      Array.from(
        bar.querySelectorAll<HTMLElement>("button:not([disabled]), input[type=color]"),
      ).filter((btn) => btn.getClientRects().length > 0);
    const syncInitial = () => {
      const buttons = getButtons();
      if (buttons.length === 0) return;
      const focused = document.activeElement;
      if (focused && buttons.includes(focused as HTMLButtonElement)) return;
      buttons.forEach((btn, idx) => {
        btn.tabIndex = idx === 0 ? 0 : -1;
      });
    };
    syncInitial();
    const onResize = () => syncInitial();
    const onFocusIn = (event: FocusEvent) => {
      const buttons = getButtons();
      const target = event.target as HTMLButtonElement;
      if (!buttons.includes(target)) return;
      buttons.forEach((btn) => {
        btn.tabIndex = btn === target ? 0 : -1;
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const buttons = getButtons();
      if (buttons.length === 0) return;
      const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (currentIdx < 0) return;
      const isRtl = getComputedStyle(bar).direction === "rtl";
      let nextIdx = -1;
      if (event.key === "ArrowRight")
        nextIdx = (currentIdx + (isRtl ? -1 : 1) + buttons.length) % buttons.length;
      else if (event.key === "ArrowLeft")
        nextIdx = (currentIdx + (isRtl ? 1 : -1) + buttons.length) % buttons.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = buttons.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        buttons[nextIdx]?.focus();
      }
    };
    window.addEventListener("resize", onResize, { passive: true });
    bar.addEventListener("focusin", onFocusIn);
    bar.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      bar.removeEventListener("focusin", onFocusIn);
      bar.removeEventListener("keydown", onKeyDown);
    };
  }, [activeCapture, shouldShow, palette]);

  const activeBubbleAnchor = activeCapture?.bubbleAnchor ?? null;
  const hasActions =
    Boolean(showBubbleActions && onDropBubble && activeBubbleAnchor) ||
    Boolean(showBubbleActions && onQuickPrivateSave && activeBubbleAnchor) ||
    Boolean(onShareExcerpt) ||
    Boolean(onTransferToNotes) ||
    Boolean(markScope);

  return (
    <div
      ref={barRef}
      popover="manual"
      role="toolbar"
      {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
      aria-label={p5.selectionBarShareCard}
      data-selection-float-bar="true"
      data-open={shouldShow ? "true" : "false"}
      onPointerDown={(e) => {
        pointerDownInBarRef.current = true;
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
      onMouseDown={(e) => {
        pointerDownInBarRef.current = true;
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
      className="ps-selection-float-bar font-[family-name:var(--font-ui)] text-[12px] font-medium"
    >
      {activeCapture ? (
        <>
          <div className="ps-selection-float-bar__meta">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[12px] font-medium text-[var(--ink-secondary)] tabular-nums">
                {selectionSummaryLabel}
              </span>
              <span className="hidden min-w-0 truncate font-[family-name:var(--font-marginalia)] text-[12.5px] font-normal text-[var(--ink-muted)] lg:inline">
                「{previewText}」
              </span>
            </div>
            <button
              type="button"
              aria-label={p5.selectionBarCancel}
              onClick={clearSelection}
              className="ps-selection-float-bar__close-mobile inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-vermilion)] sm:hidden"
            >
              <Icon name="x" size={15} />
            </button>
          </div>

          {hasActions ? (
            <div className="ps-selection-float-bar__actions">
              {palette ? (
                <div className="ps-mark-palette">
                  {Object.entries(markSwatches).map(([key, color]) => (
                    <button
                      type="button"
                      key={key}
                      aria-label={copy.markColors[key as keyof typeof markSwatches]}
                      onClick={() => paint(key === "gray" ? "blue" : key)}
                    >
                      <span style={{ backgroundColor: color }} />
                    </button>
                  ))}
                  <label className="ps-mark-custom">
                    <span aria-hidden="true" style={{ backgroundColor: custom }}>
                      +
                    </span>
                    <input
                      type="color"
                      aria-label={copy.markCustom}
                      value={custom}
                      onChange={(e) => setCustom(e.currentTarget.value)}
                    />
                  </label>
                  <button type="button" onClick={() => paint({ customColor: custom })}>
                    {copy.markApply}
                  </button>
                  <button type="button" onClick={() => paint(null)} aria-label={copy.markRemove}>
                    {copy.markClear}
                  </button>
                </div>
              ) : (
                <>
                  {markScope && typeof Highlight !== "undefined" && (
                    <button
                      type="button"
                      className="ps-selection-float-bar__btn"
                      onClick={() => setPalette(true)}
                    >
                      <Icon name="bookmark" size={14} />
                      <span>{copy.markLabel}</span>
                    </button>
                  )}
                  {showBubbleActions && onDropBubble && activeBubbleAnchor ? (
                    <button
                      type="button"
                      onClick={() => {
                        const anchor = activeBubbleAnchor;
                        clearSelection();
                        onDropBubble(anchor);
                      }}
                      className="ps-selection-float-bar__btn ps-selection-float-bar__btn--primary"
                    >
                      <Icon name="message-square" size={14} />
                      <span>{p5.selectionBarDropBubble}</span>
                    </button>
                  ) : null}

                  {showBubbleActions && onQuickPrivateSave && activeBubbleAnchor ? (
                    <button
                      type="button"
                      disabled={savingQuickPrivate}
                      onClick={() => {
                        const anchor = activeBubbleAnchor;
                        clearSelection();
                        onQuickPrivateSave(anchor);
                      }}
                      className="ps-selection-float-bar__btn"
                    >
                      <Icon name="lock" size={13} />
                      <span>{p5.selectionBarPrivateSave}</span>
                    </button>
                  ) : null}

                  {onShareExcerpt ? (
                    <button
                      type="button"
                      onClick={() => {
                        const snapshot = activeCapture;
                        clearSelection();
                        onShareExcerpt(snapshot);
                      }}
                      className="ps-selection-float-bar__btn"
                    >
                      <Icon name="image" size={14} />
                      <span>{p5.selectionBarShareCard}</span>
                    </button>
                  ) : null}

                  {onTransferToNotes ? (
                    <button
                      type="button"
                      onClick={() => {
                        const snapshot = activeCapture;
                        clearSelection();
                        onTransferToNotes(snapshot);
                      }}
                      className="ps-selection-float-bar__btn ps-selection-float-bar__btn--salon"
                    >
                      <Icon name="send" size={13} />
                      <span>{catalog.pages.salon.sendHighlightToNotesAction}</span>
                    </button>
                  ) : null}
                </>
              )}{" "}
            </div>
          ) : null}
          {failed && <span role="alert">{copy.markError}</span>}
          <button
            type="button"
            aria-label={p5.selectionBarCancel}
            onClick={clearSelection}
            className="ps-selection-float-bar__close-desktop hidden min-h-[40px] min-w-[40px] shrink-0 cursor-pointer items-center justify-center border-0 border-l border-[var(--border-hair)] bg-transparent text-[var(--ink-muted)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-vermilion)] sm:inline-flex"
          >
            <Icon name="x" size={14} />
          </button>
        </>
      ) : null}
    </div>
  );
}
