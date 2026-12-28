import { useEffect, useRef, useState, type RefObject } from "react";
import { WarmSwitch } from "@/components/primitives";
import { useLocalChoice } from "../lib/use-local-choice";
import { observeReadingVisibility } from "./readingClock";
import type { ReaderChrome } from "./useReaderChrome";

const options = ["on", "off"] as const;
function useFlag(key: string, initial: boolean) {
  const [value, choose] = useLocalChoice("ps_v3_reader_" + key, options, initial ? "on" : "off");
  return { enabled: value === "on", set: (on: boolean) => choose(on ? "on" : "off") };
}
export function useReaderDisplay(chrome: ReaderChrome, legacyMeta: boolean) {
  const focus = useFlag("focus", false);
  const header = useFlag("header", legacyMeta);
  const folio = useFlag("folio", legacyMeta);
  const time = useFlag("time", true);
  const line = useFlag("line", true);
  const [zone, setZone] = useLocalChoice(
    "ps_v3_reader_zone",
    ["narrow", "normal", "wide"] as const,
    "normal",
  );
  const focused = focus.enabled || (chrome.fullscreen && chrome.preferred);
  const mode = focused ? (chrome.preferred ? "全屏" : "专注") : "标准";
  return {
    mode,
    header,
    folio,
    time,
    line,
    zone,
    setZone,
    chrome,
    showHeader: header.enabled && !focused,
    showTime: time.enabled && !focused,
    select(next: "标准" | "专注" | "全屏") {
      focus.set(next !== "标准");
      if (chrome.preferred !== (next === "全屏")) chrome.setPreferred(next === "全屏");
      else if (next === "全屏" && chrome.retry) void chrome.request(true);
    },
  };
}
export type ReaderDisplay = ReturnType<typeof useReaderDisplay>;

export function DisplayOptions({ display }: { display: ReaderDisplay }) {
  const { chrome } = display;
  return (
    <div className="reader-display">
      <div role="group" aria-label="阅读模式" className="flex">
        {(["标准", "专注", "全屏"] as const).map((mode) => (
          <button
            type="button"
            key={mode}
            className="reader-action reader-choice"
            aria-pressed={mode === display.mode}
            onClick={() => display.select(mode)}
          >
            {mode}
          </button>
        ))}
      </div>
      {display.mode !== "标准" && (
        <p className="ps-ui-label">已暂时隐藏页眉和时间，切回标准即可恢复。</p>
      )}
      <WarmSwitch
        label="页眉"
        checked={display.header.enabled}
        onCheckedChange={display.header.set}
      />
      <WarmSwitch
        label="页码"
        checked={display.folio.enabled}
        onCheckedChange={display.folio.set}
      />
      <WarmSwitch label="时间" checked={display.time.enabled} onCheckedChange={display.time.set} />
      <WarmSwitch
        label="进度细线"
        checked={display.line.enabled}
        onCheckedChange={display.line.set}
      />
      <WarmSwitch
        label={chrome.fullscreen ? "全屏阅读" : "隐藏状态栏"}
        checked={chrome.preferred}
        onCheckedChange={
          chrome.fullscreen
            ? (value) => display.select(value ? "全屏" : "标准")
            : chrome.setPreferred
        }
      />
      {chrome.retry && (
        <button
          className="reader-action"
          type="button"
          disabled={!chrome.available}
          onClick={() => void chrome.request(chrome.preferred)}
        >
          {chrome.retryLabel}
        </button>
      )}
    </div>
  );
}

// Count only foreground time. The clock itself mounts with the HUD.
export function useReadingMinutes() {
  const elapsed = useRef(0);
  const start = useRef<number | null>(null);
  useEffect(() => {
    const stop = () => {
      if (start.current !== null) elapsed.current += performance.now() - start.current;
      start.current = null;
    };
    const unsubscribe = observeReadingVisibility((visible) => {
      stop();
      if (visible) start.current = performance.now();
    });
    return () => {
      stop();
      unsubscribe();
    };
  }, []);
  return () =>
    Math.floor(
      (elapsed.current + (start.current === null ? 0 : performance.now() - start.current)) / 60000,
    );
}

export function HudStats({ minutes, compact }: { minutes: () => number; compact?: boolean }) {
  const [now, setNow] = useState(() => new Date());
  const [battery, setBattery] = useState<number>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setInterval(() => setNow(new Date()), 10000);
    const device = navigator as Navigator & {
      getBattery?: () => Promise<EventTarget & { level: number }>;
    };
    void device
      .getBattery?.()
      .then((b) => {
        if (controller.signal.aborted) return;
        const update = () => setBattery(Math.round(b.level * 100));
        update();
        b.addEventListener("levelchange", update, { signal: controller.signal });
      })
      .catch(() => {
        /* Optional on native webviews. */
      });
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);
  return (
    <span className="ps-tabular">
      {now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
      <span className={compact ? "hidden sm:inline" : undefined}>
        {" "}
        · 已读 {minutes()} 分钟{battery !== undefined && " · 电量 " + battery + "%"}
      </span>
    </span>
  );
}

export function useReaderIdle(
  surface: RefObject<HTMLElement | null>,
  visible: boolean,
  paused: boolean,
  hide: () => void,
) {
  useEffect(() => {
    const root = surface.current;
    if (!root) return;
    let fade = 0;
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const stage = root.querySelector(".reader-canvas, .ps-work-canvas");
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const edge = e.clientX - rect.left < 72 ? "prev" : rect.right - e.clientX < 72 ? "next" : "";
      if (!edge && !root.dataset.edge) return;
      if (root.dataset.edge !== edge) root.dataset.edge = edge;
      clearTimeout(fade);
      if (edge) fade = window.setTimeout(() => delete root.dataset.edge, 2000);
    };
    root.addEventListener("pointermove", move);
    return () => {
      root.removeEventListener("pointermove", move);
      clearTimeout(fade);
      delete root.dataset.edge;
    };
  }, [surface]);
  useEffect(() => {
    const root = surface.current;
    if (!root || !visible || paused) return;
    let timer = 0,
      keyboard = false,
      pressed = false;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    const busy = () =>
      keyboard ||
      pressed ||
      !!root.querySelector(
        ".reader-hud :focus, .ps-work-hud :focus, dialog[open], [aria-modal=true]",
      ) ||
      !!document.activeElement?.closest("dialog[open]:not(.ps-library-dialog)") ||
      document.getSelection()?.isCollapsed === false;
    const arm = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!busy()) hide();
        else arm();
      }, 3000);
    };
    const frame = root.querySelector(".reader-frame,.ps-work-frame,.reader-strip");
    const offset = () => (frame ? frame.scrollTop - frame.scrollLeft : 0);
    let origin = offset();
    frame?.addEventListener(
      "scroll",
      () => {
        const pos = offset();
        if (busy() || pos < origin) origin = pos;
        else if (pos - origin >= 64) hide();
      },
      options,
    );
    root.addEventListener(
      "keydown",
      () => {
        keyboard = true;
        arm();
      },
      options,
    );
    root.addEventListener(
      "pointerdown",
      (e) => {
        keyboard = false;
        pressed = e.target instanceof Element && !!e.target.closest(".reader-hud, .ps-work-hud");
        arm();
      },
      options,
    );
    const end = () => {
      pressed = false;
      arm();
    };
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("pointerup", end, options);
    root.addEventListener("pointermove", arm, options);
    root.addEventListener("focusout", arm, options);
    document.addEventListener("selectionchange", arm, options);
    arm();
    return () => {
      events.abort();
      clearTimeout(timer);
    };
  }, [surface, visible, paused, hide]);
}
