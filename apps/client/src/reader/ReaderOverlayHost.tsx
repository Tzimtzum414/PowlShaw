import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { hasHandles, intersect, selectionGeometry } from "./selectionGeometry";

/** Dialogs live beside the stage, including the portalled inline note. Keep
 * the frame's scrollbar and column geometry intact while stopping momentum. */
export function useReaderOverlayLock(
  stage: RefObject<HTMLElement | null>,
  locked: boolean,
  trigger: HTMLElement | null,
) {
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root || !locked) return;
    const command = root.dataset.readerCommand;
    const opener =
      trigger ??
      root.querySelector<HTMLElement>('.inline-note-trigger[aria-expanded="true"]') ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const control = opener instanceof HTMLLabelElement ? opener.control : opener;
    const inert = root.inert;
    root.inert = true;
    const frames = Array.from(
      root.querySelectorAll<HTMLElement>(
        ".reader-frame, .reader-strip, .reader-spread[data-fit-width]",
      ),
      (node) => ({ node, left: node.scrollLeft, top: node.scrollTop }),
    );
    const hold = () => {
      for (const { node, left, top } of frames) {
        if (!node.isConnected || (node.scrollLeft === left && node.scrollTop === top)) continue;
        node.scrollTo({ left, top, behavior: "instant" });
      }
    };
    const block = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const capture = { capture: true, passive: false };
    root.addEventListener("scroll", hold, capture);
    root.addEventListener("wheel", block, capture);
    root.addEventListener("touchmove", block, capture);
    return () => {
      root.removeEventListener("scroll", hold, capture);
      root.removeEventListener("wheel", block, capture);
      root.removeEventListener("touchmove", block, capture);
      root.inert = inert;
      // Native dialog.close() can restore the previous focus during unmount.
      // Wait for that cleanup, and never focus a replaced book or another modal.
      queueMicrotask(() => {
        if (stage.current !== root || !root.isConnected || root.inert) return;
        if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
        if (root.dataset.readerCommand !== command) {
          root.focus({ preventScroll: true });
          return;
        }
        hold();
        const target = control && root.contains(control) ? control : root;
        if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
          target.tabIndex = -1;
          target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
        }
        target.focus({ preventScroll: true });
      });
    };
  }, [stage, locked, trigger]);
}

type Props = {
  anchor: DOMRect | { range: Range; backward: boolean };
  label: string;
  children: ReactNode;
  library?: boolean;
  coReading?: boolean;
};

export function ReaderOverlayHost(props: Props) {
  const marker = useRef<HTMLSpanElement>(null);
  const [scope, setScope] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = marker.current!.closest<HTMLElement>(".ps-library-surface, .ps-reader-root")!;
    const update = () => {
      const full = document.fullscreenElement;
      setScope(
        !full || full.contains(root)
          ? root
          : full instanceof HTMLElement && full.contains(marker.current)
            ? full
            : null,
      );
    };
    update();
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  return (
    <>
      <span hidden ref={marker} />
      {scope && createPortal(<Overlay {...props} scope={scope} />, scope)}
    </>
  );
}

function Overlay({
  scope,
  anchor,
  children,
  label,
  library,
  coReading,
}: Props & { scope: HTMLElement }) {
  const bounds = useRef<HTMLDivElement>(null);
  const point = useRef<HTMLSpanElement>(null);
  const host = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const safe = bounds.current!;
    const toolbar = host.current!;
    const origin = point.current!;
    const stage =
      scope.querySelector<HTMLElement>(library ? ".ps-work-canvas" : ".reader-stage") ?? scope;
    const root = scope.closest<HTMLElement>(".ps-reader-root")!;
    const visual = window.visualViewport;
    const native = "range" in anchor;
    const pointer = native
      ? (root.dataset.selectionPointer ??
        (window.matchMedia?.("(pointer: coarse)").matches ? "touch" : "mouse"))
      : "mouse";
    let stable = !hasHandles(pointer);
    let naturalHeight = library ? 48 : 96;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const viewport = {
        left: visual?.offsetLeft ?? 0,
        top: visual?.offsetTop ?? 0,
        right: (visual?.offsetLeft ?? 0) + (visual?.width ?? innerWidth),
        bottom: (visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight),
      };
      const area = intersect(stage.getBoundingClientRect(), safe.getBoundingClientRect(), viewport);
      if (!toolbar.hasAttribute("data-edge-dock")) {
        naturalHeight = toolbar.getBoundingClientRect().height || naturalHeight;
      }
      const rects = native ? Array.from(anchor.range.getClientRects()) : [anchor];
      const layout = selectionGeometry(
        area,
        rects,
        native && anchor.backward,
        pointer,
        naturalHeight,
        library ? 260 : 332,
      );
      toolbar.style.visibility = layout && stable ? "visible" : "hidden";
      if (!layout) return;
      const { x, y, width, placement, arrowOffsetX, compact, maxHeight } = layout;
      toolbar.toggleAttribute("data-edge-dock", compact);
      toolbar.toggleAttribute("data-narrow-dock", !library && width < 266);
      toolbar.toggleAttribute("data-selection-bottom", y > innerHeight / 2);
      toolbar.dataset.placement = placement;
      toolbar.style.width = width + "px";
      toolbar.style.maxHeight = (compact ? Math.min(52, maxHeight) : maxHeight) + "px";
      toolbar.toggleAttribute("data-no-arrow", compact || placement === "side");
      toolbar.style.setProperty("--arrow-x", arrowOffsetX + "px");
      origin.style.left = x + "px";
      origin.style.top = y + "px";
      toolbar.style.setProperty("--dock-x", x + "px");
      toolbar.style.setProperty("--dock-y", y + "px");
      window.dispatchEvent(new Event("ps-selection-position"));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const promote = () => {
      if (typeof toolbar.showPopover === "function") {
        try {
          toolbar.setAttribute("popover", "manual");
          if (toolbar.matches(":popover-open")) toolbar.hidePopover();
          toolbar.showPopover();
        } catch {
          toolbar.removeAttribute("popover");
        }
      }
      measure();
    };
    promote();
    const settle = stable
      ? undefined
      : window.setTimeout(() => {
          stable = true;
          schedule();
        }, 160);
    const observer = new ResizeObserver(schedule);
    for (const el of [safe, stage, toolbar]) observer.observe(el);
    const content = stage.querySelector(".reader-track, .ps-work-leaf");
    if (content) observer.observe(content);
    let dpi: MediaQueryList | undefined;
    const watchDpi = () => {
      dpi = window.matchMedia?.("(resolution: " + window.devicePixelRatio + "dppx)");
      dpi?.addEventListener?.("change", watchDpi, { once: true });
      schedule();
    };
    watchDpi();
    window.addEventListener("resize", schedule);
    document.addEventListener("scroll", schedule, true);
    document.addEventListener("fullscreenchange", promote);
    document.fonts?.addEventListener("loadingdone", schedule);
    visual?.addEventListener("resize", schedule);
    visual?.addEventListener("scroll", schedule);
    return () => {
      observer.disconnect();
      window.clearTimeout(settle);
      cancelAnimationFrame(frame);
      dpi?.removeEventListener?.("change", watchDpi);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", schedule, true);
      document.removeEventListener("fullscreenchange", promote);
      document.fonts?.removeEventListener("loadingdone", schedule);
      visual?.removeEventListener("resize", schedule);
      visual?.removeEventListener("scroll", schedule);
      if (toolbar.hasAttribute("popover") && toolbar.matches(":popover-open"))
        toolbar.hidePopover();
    };
  }, [anchor, scope, library]);
  return (
    <>
      <div
        aria-hidden="true"
        ref={bounds}
        className="pointer-events-none invisible fixed"
        style={{
          top: "var(--ps-safe-top, 0px)",
          right: "var(--ps-safe-right, 0px)",
          left: "var(--ps-safe-left, 0px)",
          bottom:
            "max(var(--ps-safe-bottom, 0px),var(--ps-ime-bottom, 0px),var(--ps-viewport-occlusion, 0px))",
        }}
      />
      <span aria-hidden="true" ref={point} className="ps-selection-anchor" />
      <div
        ref={host}
        className="ps-selection-overlay"
        role="toolbar"
        aria-label={label}
        data-coreading-selection={coReading || undefined}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onMouseDown={(e) => e.preventDefault()}
        onFocus={() => {
          if (!("range" in anchor) || anchor.range.collapsed) return;
          const selection = window.getSelection();
          if (selection?.isCollapsed && scope.contains(anchor.range.commonAncestorContainer)) {
            const r = anchor.range;
            if (anchor.backward)
              selection.setBaseAndExtent(
                r.endContainer,
                r.endOffset,
                r.startContainer,
                r.startOffset,
              );
            else
              selection.setBaseAndExtent(
                r.startContainer,
                r.startOffset,
                r.endContainer,
                r.endOffset,
              );
          }
        }}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"),
          );
          if (!buttons.length) return;
          event.preventDefault();
          event.stopPropagation();
          const index = buttons.indexOf(event.target as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : index + (event.key === "ArrowLeft" ? -1 : 1);
          buttons[(next + buttons.length) % buttons.length]?.focus();
        }}
      >
        {children}
      </div>
    </>
  );
}
