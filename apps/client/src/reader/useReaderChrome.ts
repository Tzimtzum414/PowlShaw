import { useLocalChoice } from "../lib/use-local-choice";
import { useLayoutEffect, useState, type RefObject } from "react";
import type { nativePlatform, ClientPort } from "../ports/client-port";

type Surface = { surfaceHex: string; isDarkIcons: boolean };
type Session = Surface & { preferred: boolean; report: (effective: boolean | null) => void };
type Bridge = Pick<ClientPort, "applySystemChrome" | "readSystemChrome">;

// A WebView reload restarts JS but may reuse the same native window/plugin.
let revision = 0;
function nextRevision() {
  revision = Math.max(
    revision + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  return revision;
}

export function createReaderChrome(port: Bridge, platform: ReturnType<typeof nativePlatform>) {
  const sessions = new Map<HTMLElement, Session>();
  const owner = () => Array.from(sessions.keys()).at(-1);
  let shell: Surface | undefined;
  let restoreState: boolean | null | undefined;
  let volumeTurnBlocked = false;
  let current = 0;
  let dirty = false;
  let pending = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async () => (await port.readSystemChrome().catch(() => null)) ?? null;

  function sync(reconcile: boolean) {
    dirty ||= reconcile;
    const id = (current = nextRevision());
    const root = owner();
    const session = root && sessions.get(root);
    const surface = session ?? shell;
    if (!surface) return;
    const check = async () => {
      if (!session || platform === "browser" || id !== current) return;
      const actual = await read();
      if (id === current) session.report(actual);
    };
    clearTimeout(timer);
    pending = pending
      .then(async () => {
        if (current !== id) return;
        if (session && restoreState === undefined && platform !== "browser") {
          restoreState = await read();
          if (current !== id) return;
        }
        const apply = dirty;
        dirty = false;
        await port.applySystemChrome({
          surfaceHex: surface.surfaceHex,
          isDarkIcons: surface.isDarkIcons,
          fullscreen: platform === "desktop" && !!session?.preferred,
          hideStatusBar:
            platform === "desktop" || platform === "browser"
              ? false
              : (session?.preferred ?? restoreState ?? false),
          reader: !!session,
          reconcile: apply,
          volumeTurnBlocked,
          revision: id,
        });
        if (!session) restoreState = undefined;
        if (current !== id) return;
        await check();
        // UIKit, Windows and macOS can acknowledge before their animation finishes.
        if (session && current === id && platform !== "browser")
          timer = setTimeout(() => void check(), 500);
      })
      .catch(() => {
        if (id === current) session?.report(null);
      });
    return pending;
  }
  return {
    platform,
    shell(surfaceHex: string, isDarkIcons: boolean) {
      const changed =
        !shell || shell.surfaceHex !== surfaceHex || shell.isDarkIcons !== isDarkIcons;
      shell = { surfaceHex, isDarkIcons };
      if (!owner() && changed) return sync(true);
    },
    block(blocked: boolean) {
      if (volumeTurnBlocked === blocked) return;
      volumeTurnBlocked = blocked;
      return sync(false);
    },
    acquire(root: HTMLElement, session: Session) {
      const prior = sessions.get(root);
      sessions.set(root, session);
      if (owner() === root) return sync(!prior || prior.preferred !== session.preferred);
    },
    release(root: HTMLElement) {
      const active = owner() === root;
      sessions.delete(root);
      if (active) return sync(true);
    },
    resume(root: HTMLElement) {
      if (owner() === root) return sync(true);
    },
    owns: (root: HTMLElement) => root === owner(),
  };
}
export type ReaderChromeController = ReturnType<typeof createReaderChrome>;

export function useReaderChrome(
  surface: RefObject<HTMLElement | null>,
  controller: ReaderChromeController | undefined,
  surfaceHex: string,
  isDarkIcons: boolean,
  hideStatusBar: boolean,
  saveStatusBar: (hidden: boolean) => void,
  notify: (message: string) => void,
) {
  const browser = (controller?.platform ?? "browser") === "browser";
  const fullscreen = browser || controller?.platform === "desktop";
  // Older desktop builds used the mobile switch. Keep its value as a
  // migration default, but never sync window preferences to phones.
  const [windowMode, chooseMode] = useLocalChoice(
    "ps_v3_reader_fullscreen",
    ["on", "off", "legacy"] as const,
    "legacy",
  );
  const preferred = fullscreen && windowMode !== "legacy" ? windowMode === "on" : hideStatusBar;
  const available = !browser || !!document.fullscreenEnabled;
  const [effective, report] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const root = surface.current!;
    const changed = () => {
      if (browser) report(document.fullscreenElement === root);
    };
    const resume = () => {
      if (document.hidden) return;
      changed();
      void controller?.resume(root);
    };
    changed();
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    window.screen.orientation?.addEventListener?.("change", resume);
    return () => {
      document.removeEventListener("fullscreenchange", changed);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", resume);
      window.screen.orientation?.removeEventListener?.("change", resume);
      if (browser && document.fullscreenElement === root)
        void document.exitFullscreen().catch(() => {});
      void controller?.release(root);
    };
  }, [browser, controller, surface]);
  useLayoutEffect(() => {
    void controller?.acquire(surface.current!, { surfaceHex, isDarkIcons, preferred, report });
  }, [surface, controller, surfaceHex, isDarkIcons, preferred]);

  // This function is only called directly from a user activation. A system
  // Escape changes effective state without overwriting the saved preference.
  async function request(enable: boolean) {
    const root = surface.current;
    if (!root || (controller && !controller.owns(root))) return;
    if (!browser) {
      void controller?.resume(root);
      return;
    }
    try {
      if (enable && document.fullscreenElement !== root) await root.requestFullscreen();
      if (!enable && document.fullscreenElement === root) await document.exitFullscreen();
    } catch {
      if (root.isConnected) notify(enable ? "无法进入全屏，请重试" : "无法退出全屏，请重试");
    } finally {
      if (root === surface.current) report(document.fullscreenElement === root);
    }
  }
  return {
    preferred,
    effective,
    available,
    fullscreen,
    setPreferred(enable: boolean) {
      if (!fullscreen) {
        saveStatusBar(enable);
        return;
      }
      chooseMode(enable ? "on" : "off");
      if (browser) void request(enable);
    },
    request,
    retryLabel: !available
      ? "当前设备不支持全屏"
      : fullscreen
        ? preferred
          ? "尚未全屏，点此重试"
          : "仍在全屏，点此退出"
        : "重新应用状态栏设置",
    retry: preferred !== effective && (preferred || effective === true),
  };
}

export type ReaderChrome = ReturnType<typeof useReaderChrome>;
