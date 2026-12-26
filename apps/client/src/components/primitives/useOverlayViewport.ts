import { useLayoutEffect } from "react";

/** Mounted once by App so nested overlays share the same viewport measurements. */
export function useOverlayViewport() {
  useLayoutEffect(() => {
    const visual = window.visualViewport;
    const { style } = document.documentElement;
    let frame: number | null = null;

    function publish(occlusion: number, top: number) {
      style.setProperty("--ps-viewport-occlusion", `${occlusion}px`);
      style.setProperty("--ps-viewport-top", `${top}px`);
    }

    function measure() {
      frame = null;
      if (!visual) return publish(0, 0);
      publish(
        Math.max(0, Math.round(window.innerHeight - visual.height - visual.offsetTop)),
        Math.max(0, Math.round(visual.offsetTop)),
      );
    }

    function schedule() {
      if (frame === null) frame = window.requestAnimationFrame(measure);
    }

    measure();
    visual?.addEventListener("resize", schedule);
    visual?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      visual?.removeEventListener("resize", schedule);
      visual?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
      publish(0, 0);
    };
  }, []);
}
