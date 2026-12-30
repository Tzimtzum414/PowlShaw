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
  let shellNeedsRetry = false;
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
    if (!session) shellNeedsRetry = false;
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
        if (current !== id) return;
        if (!session) restoreState = undefined;
        await check();
        // UIKit, Windows and macOS can acknowledge before their animation finishes.
        if (session && current === id && platform !== "browser")
          timer = setTimeout(() => void check(), 500);
      })
      .catch(() => {
        if (id !== current) return;
        if (session) session.report(null);
        else shellNeedsRetry = dirty = true;
      });
    return pending;
  }
  return {
    platform,
    shell(surfaceHex: string, isDarkIcons: boolean) {
      const changed =
        !shell || shell.surfaceHex !== surfaceHex || shell.isDarkIcons !== isDarkIcons;
      shell = { surfaceHex, isDarkIcons };
      if (!owner() && (changed || shellNeedsRetry)) return sync(true);
    },
    retryShell() {
      if (shell && !owner() && shellNeedsRetry) return sync(true);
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
    resume(root: HTMLElement, explicit = false) {
      if (owner() === root) return sync(explicit || platform === "android" || platform === "ios");
    },
    async inspect(root: HTMLElement) {
      const id = current;
      const actual = await read();
      if (owner() === root && id === current) sessions.get(root)?.report(actual);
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
  notify: (message: string) => void,
) {
  const browser = (controller?.platform ?? "browser") === "browser";
  const fullscreen = browser || controller?.platform === "desktop";
  // Older desktop builds used the mobile switch. Keep its value as a
  // migration default, but never sync window preferences to phones.
  const [windowMode, chooseMode] = useLocalChoice(
    fullscreen ? "ps_v3_reader_fullscreen" : "ps_v3_reader_hide_status",
    ["on", "off", "legacy"] as const,
    "legacy",
  );
  const preferred = windowMode === "legacy" ? hideStatusBar : windowMode === "on";
  // Migrate once. Later BYOS refreshes cannot change this device's window state.
  useLayoutEffect(() => {
    if (windowMode === "legacy") chooseMode(preferred ? "on" : "off");
  }, [windowMode, chooseMode, preferred]);
  const available = !browser || !!document.fullscreenEnabled;
  const [effective, report] = useState<boolean | null>(null);
  const [pending, setPending] = useState(!browser);
  useLayoutEffect(() => {
    const root = surface.current!;
    const changed = () => {
      if (browser) report(document.fullscreenElement === root);
    };
    let timer = 0;
    let background = false;
    const resume = () => {
      if (document.hidden) {
        background = true;
        return;
      }
      changed();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!controller?.owns(root) || document.hidden || browser) return;
        if (background) {
          background = false;
          void controller.resume(root);
        } else void controller.inspect(root);
      }, 150);
    };
    changed();
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("resize", resume);
    window.screen.orientation?.addEventListener?.("change", resume);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", resume);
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
    let alive = true;
    const acquired = controller?.acquire(surface.current!, {
      surfaceHex,
      isDarkIcons,
      preferred,
      report,
    });
    if (!browser && acquired)
      void acquired.finally(() => {
        if (alive) setPending(false);
      });
    return () => {
      alive = false;
    };
  }, [surface, controller, surfaceHex, isDarkIcons, preferred]);

  // This function is only called directly from a user activation. A system
  // Escape changes effective state without overwriting the saved preference.
  async function request(enable: boolean) {
    const root = surface.current;
    if (!root || (controller && !controller.owns(root))) return;
    if (!browser) {
      setPending(true);
      try {
        await controller?.resume(root, true);
      } finally {
        setPending(false);
      }
      return;
    }
    setPending(true);
    try {
      if (enable && document.fullscreenElement !== root) await root.requestFullscreen();
      if (!enable && document.fullscreenElement === root) await document.exitFullscreen();
    } catch {
      if (root.isConnected) notify(enable ? "无法进入全屏，请重试" : "无法退出全屏，请重试");
    } finally {
      setPending(false);
      if (root === surface.current) report(document.fullscreenElement === root);
    }
  }
  return {
    preferred,
    effective,
    pending,
    available,
    fullscreen,
    setPreferred(enable: boolean) {
      if (pending || !available) return;
      if (enable === preferred) {
        void request(enable);
        return;
      }
      setPending(true);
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
    retry: !pending && preferred !== effective && (preferred || effective === true),
  };
}

export type ReaderChrome = ReturnType<typeof useReaderChrome>;
