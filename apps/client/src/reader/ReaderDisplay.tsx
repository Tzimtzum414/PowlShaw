import { useEffect, useRef, useState, type RefObject } from "react";
import { folioModes, folioPreference } from "./book-pages";
import { WarmSwitch } from "@/components/primitives";
import { useLocalChoice } from "../lib/use-local-choice";
import { observeReadingVisibility } from "./readingClock";
import type { ReaderChrome } from "./useReaderChrome";

const options = ["on", "off"] as const;
function useFlag(key: string, initial: boolean) {
  const [value, choose] = useLocalChoice("ps_v3_reader_" + key, options, initial ? "on" : "off");
  return { enabled: value === "on", set: (on: boolean) => choose(on ? "on" : "off") };
}
export function useReaderDisplay(chrome: ReaderChrome) {
  const focus = useFlag("focus", false);
  const header = useFlag("header", false);
  const [savedFolio, setFolioMode] = useLocalChoice(
    "ps_v3_reader_folio",
    [...folioModes, "on"] as const,
    "book",
  );
  const folioMode = folioPreference(savedFolio);
  useEffect(() => {
    if (savedFolio === "on") setFolioMode(folioMode);
  }, [savedFolio, folioMode, setFolioMode]);
  const time = useFlag("time", false);
  const remainingTime = useFlag("remaining_time", false);
  const smartGlyph = useFlag("smart_glyph", true);
  const line = useFlag("line", false);
  const quickHighlight = useFlag("quick_highlight", false);
  const [zone, setZone] = useLocalChoice(
    "ps_v3_reader_zone",
    ["narrow", "normal", "wide"] as const,
    "normal",
  );
  const focused = focus.enabled;
  const mode = focused ? "专注" : "标准";
  return {
    mode,
    header,
    folioMode,
    setFolioMode,
    time,
    remainingTime,
    smartGlyph,
    line,
    quickHighlight,
    zone,
    setZone,
    chrome,
    showHeader: header.enabled && !focused,
    showTime: time.enabled && !focused,
    showRemainingTime: remainingTime.enabled && !focused,
    select(next: "标准" | "专注") {
      focus.set(next === "专注");
    },
  };
}
export type ReaderDisplay = ReturnType<typeof useReaderDisplay>;

export function DisplayOptions({ display }: { display: ReaderDisplay }) {
  const { chrome } = display;
  return (
    <div className="reader-display">
      <div role="group" aria-label="阅读模式" className="flex">
        {(["标准", "专注"] as const).map((mode) => (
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
      <div role="group" aria-label="页码显示" className="flex">
        <span className="ps-ui-label shrink-0 text-[13px] text-[var(--ink-primary)]">页码</span>
        {folioModes.map((mode) => (
          <button
            type="button"
            key={mode}
            className="reader-action reader-choice"
            aria-pressed={mode === display.folioMode}
            onClick={() => display.setFolioMode(mode)}
          >
            {{ book: "全书", chapter: "本章", off: "关" }[mode]}
          </button>
        ))}
      </div>
      <WarmSwitch label="时间" checked={display.time.enabled} onCheckedChange={display.time.set} />
      <WarmSwitch
        label="底角预计剩余时间"
        checked={display.remainingTime.enabled}
        onCheckedChange={display.remainingTime.set}
      />
      <WarmSwitch
        label="进度细线"
        checked={display.line.enabled}
        onCheckedChange={display.line.set}
      />
      <WarmSwitch
        label="生僻字图片随正文着色"
        checked={display.smartGlyph.enabled}
        onCheckedChange={display.smartGlyph.set}
      />
      <WarmSwitch
        label="快速划线（选字后立即按上次样式落笔）"
        checked={display.quickHighlight.enabled}
        onCheckedChange={display.quickHighlight.set}
      />
      <WarmSwitch
        label={chrome.fullscreen ? "全屏阅读" : "隐藏状态栏"}
        checked={chrome.effective === true}
        disabled={chrome.pending || !chrome.available}
        description={
          chrome.pending
            ? "正在切换…"
            : chrome.effective === null
              ? "暂时无法确认当前状态"
              : undefined
        }
        onCheckedChange={chrome.setPreferred}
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
      pressed = false;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    const busy = () =>
      pressed ||
      !!root.querySelector(
        ".reader-hud :focus, .ps-work-hud :focus, [role=toolbar] :focus, input:focus,select:focus,textarea:focus,dialog[open],[aria-modal=true]",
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
        arm();
      },
      options,
    );
    root.addEventListener(
      "pointerdown",
      (e) => {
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
    root.addEventListener(
      "pointermove",
      (event) => {
        if (
          pressed ||
          (event.target instanceof Element && event.target.closest(".reader-hud,.ps-work-hud"))
        )
          arm();
      },
      options,
    );
    root.addEventListener("focusin", arm, options);
    window.addEventListener("blur", end, options);
    root.addEventListener("focusout", arm, options);
    document.addEventListener("selectionchange", arm, options);
    arm();
    return () => {
      events.abort();
      clearTimeout(timer);
    };
  }, [surface, visible, paused, hide]);
}
