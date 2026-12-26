import { useLayoutEffect, type RefObject } from "react";

export interface MotionSample {
  readonly at: number;
  readonly pos: number;
}

/** 松手前约 90 毫秒内的速度，单位 px/ms；手指停住后归零。 */
export function releaseVelocity(samples: readonly MotionSample[], now: number) {
  const recent = samples.filter((sample) => now - sample.at <= 90);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.at <= first.at) return 0;
  return (last.pos - first.pos) / Math.max(16, now - first.at);
}

/** 越过边界后阻力逐渐变大，永远不会拖出一整屏。 */
export function rubberband(distance: number, size: number) {
  return (distance * size * 0.55) / (size + 0.55 * Math.abs(distance));
}

/** 松手后剩下的路程：起步速度等于手指速度，拖动和动画之间没有接缝。 */
export function settle(distance: number, velocity: number) {
  const towards = Math.max(0, velocity);
  const ms = Math.round(
    Math.min(320, Math.max(160, towards > 0 ? (distance * 2.2) / towards : 280)),
  );
  const slope = distance > 0 ? (towards * ms) / distance : 0;
  return { ms, ease: `cubic-bezier(0.25, ${Math.min(1, slope * 0.25).toFixed(3)}, 0.3, 1)` };
}

export interface LeaveMotion {
  readonly to: Keyframe;
  readonly ms: number;
  readonly ease: string;
}

/**
 * 组件卸载时，把已脱离页面的原节点放回去播完离场动画再移除。
 * 期间节点不可点击、不可聚焦，也不出现在无障碍树里。阅读器整体关闭时不播。
 */
export function useLeaveMotion(
  ref: RefObject<HTMLElement | null>,
  motion: (node: HTMLElement) => LeaveMotion,
  zIndex: number,
) {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    return () => {
      if (!node.isConnected || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const parent = node.parentElement;
      const host = parent?.parentElement;
      const box = node.getBoundingClientRect();
      if (!parent || !box.width || !box.height) return;
      const opacity = getComputedStyle(node).opacity;
      const scrolled = [node, ...node.querySelectorAll<HTMLElement>("*")]
        .filter((element) => element.scrollTop > 0)
        .map((element) => [element, element.scrollTop] as const);
      const { to, ms, ease } = motion(node);
      queueMicrotask(() => {
        if (node.isConnected || document.hidden) return;
        const target = parent.isConnected ? parent : host;
        if (!target?.isConnected) return;
        node.inert = true;
        node.dataset.leaving = "true";
        node.setAttribute("aria-hidden", "true");
        Object.assign(node.style, {
          position: "fixed",
          inset: "auto",
          left: `${box.left}px`,
          top: `${box.top}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          maxWidth: "none",
          maxHeight: "none",
          margin: "0",
          transform: "none",
          transition: "none",
          pointerEvents: "none",
          zIndex: String(zIndex),
        });
        target.append(node);
        for (const [element, top] of scrolled) element.scrollTop = top;
        const remove = () => node.remove();
        node
          .animate([{ transform: "none", opacity }, to], {
            duration: ms,
            easing: ease,
            fill: "forwards",
          })
          .finished.then(remove, remove);
      });
    };
    // 只在挂载时登记一次；离场参数在卸载那一刻才读取。
  }, []);
}
