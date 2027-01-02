import {
  clampExcerptQuote,
  excerptDate,
  excerptDisplayName,
  excerptMetadata,
  excerptPreferenceKey,
  formatExcerptDate,
  normalizeExcerptAuthor,
  readExcerptPreferences,
  safeExcerptText,
  type ExcerptPreferences,
  type ExcerptSourceBrandKind,
} from "@powlshaw/reader-core";
import {
  BOOKPLATE_REFLECTION_MAX_CHARS,
  SHARE_CARD_PALETTES,
  clampBookplateReflection,
  drawBookplateB1,
  drawExcerptCardE1,
  wrapKinsokuLines as wrapKinsokuCore,
  type ShareCardFonts,
  type ShareCardPaperKey,
  type ShareCoverImage,
} from "@powlshaw/reader-core/share-card";
import { ReaderDisplayName } from "./ReaderDisplayName";
import { isImageDoubleTap, withinTapSlop, type ImageTap } from "./readerGestures";
import { getFontCustomScale } from "../lib/local-fonts";
import { ensureOptionalReadingFontsLoaded, type ReadingFontPreset } from "../lib/v3-tokens";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Icon, SegmentTrack, WarmDialog } from "@/components/primitives";
import { getClientPort, isTauriRuntime, nativePlatform, useBackHandler } from "@/ports/client-port";
import type {
  ExportCoverAsset,
  PngSaveResult,
  ReaderHighlightMark,
  RevocationEvent,
} from "@/ports/types";

type ExcerptThemeKey = ShareCardPaperKey;

const EXCERPT_THEMES: readonly {
  readonly key: ExcerptThemeKey;
  readonly label: string;
  readonly bg: string;
}[] = [
  { key: "washi", label: "素白", bg: SHARE_CARD_PALETTES.washi.cardBg },
  { key: "vermilion", label: "暖纸", bg: SHARE_CARD_PALETTES.vermilion.cardBg },
  { key: "inkstone", label: "墨黑", bg: SHARE_CARD_PALETTES.inkstone.cardBg },
  { key: "celadon", label: "浅青", bg: SHARE_CARD_PALETTES.celadon.cardBg },
];

export interface ExcerptSourceAccess {
  readonly visibility:
    "public" | "circle" | "local" | "private_self" | "private" | "members_only" | "unknown";
  readonly available: boolean;
  readonly bookId?: string;
  readonly bookKey?: string;
  readonly bookSlug?: string;
  readonly bookScope?: string;
  readonly isVisible?: () => boolean;
  readonly revoked?: boolean;
  readonly heimuLocked?: boolean;
  readonly canShareNote?: boolean;
  /** Location metadata is optional for saved quotes that can no longer be located. */
  readonly mark?: Pick<ReaderHighlightMark, "exact" | "bookId" | "anchorState">;
}

const BUNDLED_SERIF = '"Source Han Serif SC"';
const SYSTEM_SERIF = '"Songti SC", "SimSun", serif';
const MONO_STACK = '"JetBrains Mono", ui-monospace, monospace';

async function loadCardSerif(text: string) {
  try {
    ensureOptionalReadingFontsLoaded();
    const sample = text + "《》·第章序完读纪念藏书票我的想法笔记共读文库展厅";
    const [, body, title] = await Promise.all([
      document.fonts.load('400 35px "Zhuque Fangsong"', sample).catch(() => []),
      document.fonts.load(`400 48px ${BUNDLED_SERIF}`, sample),
      document.fonts.load(`500 36px ${BUNDLED_SERIF}`, sample),
      document.fonts
        .load('500 36px "Newsreader"', "PowlShaw · EX LIBRIS 0123456789")
        .catch(() => []),
      document.fonts
        .load('400 28px "JetBrains Mono"', "POWLSHAW EX LIBRIS 2026-12-30")
        .catch(() => []),
    ]);
    if (body.length && title.length) return `${BUNDLED_SERIF}, ${SYSTEM_SERIF}`;
  } catch {
    // Keep measurement and drawing on the same fallback for this image.
  }
  return SYSTEM_SERIF;
}

/** Canvas has no element from which to inherit CSS variables. */
export async function loadExcerptFont(font: ReadingFontPreset | undefined, text: string) {
  if (!font || font.key === "default") return null;
  if (font.key === "system_sans")
    return (
      getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim() ||
      "system-ui, sans-serif"
    );
  if (font.key === "system_serif") return font.cssFamily;
  try {
    const family = font.cssFamily.replace(/,\s*var\(--font-body-serif\)$/, "");
    // Load the actual reading face, not just its punctuation or Latin fallback.
    const target =
      font.source === "bundled"
        ? family.split(",").find((part) => !/PS-CJK-Punct|Newsreader/.test(part))
        : family;
    if (!target) return null;
    const faces = await document.fonts.load(`400 48px ${target}`, text);
    if (!faces.some((face) => face.status === "loaded")) return null;
    return family;
  } catch {
    return null;
  }
}

async function loadCardFonts(text: string, font?: ReadingFontPreset) {
  const ready = Promise.all([loadCardSerif(text), loadExcerptFont(font, text)]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ready,
      new Promise<[string, null]>((resolve) => {
        timer = setTimeout(() => resolve([SYSTEM_SERIF, null]), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveCardFontStacks(
  serif: string,
  readingFamily?: string | null,
  follow?: ReadingFontPreset,
): ShareCardFonts {
  const rootStyle =
    typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
  const ui =
    rootStyle?.getPropertyValue("--font-ui").trim() ||
    'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif';
  const marginalia =
    rootStyle?.getPropertyValue("--font-marginalia").trim() || '"Zhuque Fangsong", "FangSong"';
  return {
    display: `"Newsreader", ${serif}`,
    ui,
    mono: MONO_STACK,
    note: `"Newsreader Italic", ${marginalia}, ${serif}`,
    ...(readingFamily
      ? {
          readingFont: `${readingFamily}, ${serif}`,
          readingFontOpticalScale: follow
            ? follow.opticalScale * getFontCustomScale(follow.key)
            : 1,
        }
      : {}),
  };
}

const excerptUnavailable = "这段引文暂时无法制作书摘图";
const bookplateUnavailable = "这本书暂时无法制作藏书票";
const HIDDEN_TEXT = /\[\/?黑幕\]|data-heimu|ps-block-heimu/iu;

type CardPaper = (typeof EXCERPT_THEMES)[number];

function initialExcerptTheme(): ExcerptThemeKey {
  if (typeof document === "undefined") return "washi";
  const sheet = document
    .querySelector<HTMLElement>('.ps-reader-root[data-reading-surface="true"]')
    ?.style.getPropertyValue("--bg-sheet")
    .trim();
  if (sheet && /^#[\da-f]{6}$/i.test(sheet)) {
    const rgb = [1, 3, 5].map((offset) => parseInt(sheet.slice(offset, offset + 2), 16));
    return Math.max(...rgb) < 128 ? "inkstone" : "washi";
  }
  const preference = document.documentElement.dataset.theme;
  if (preference === "dark") return "inkstone";
  if (preference === "light") return "washi";
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "inkstone"
    : "washi";
}

function initialCardPaper() {
  const key = initialExcerptTheme();
  return EXCERPT_THEMES.find((paper) => paper.key === key) ?? EXCERPT_THEMES[0]!;
}

function CardPaperSelector({
  theme,
  onChange,
  busy,
}: {
  theme: CardPaper;
  onChange: (paper: CardPaper) => void;
  busy: boolean;
}) {
  const n = EXCERPT_THEMES.length;
  const i = EXCERPT_THEMES.findIndex((paper) => paper.key === theme.key);
  return (
    <SegmentTrack role="group" aria-label="纸色" className="grid-cols-4" count={n} index={i}>
      {EXCERPT_THEMES.map((paper) => (
        <button
          key={paper.key}
          type="button"
          aria-pressed={paper.key === theme.key}
          disabled={busy}
          onClick={() => onChange(paper)}
          className="ps-choice min-h-[44px] min-w-[44px] disabled:cursor-wait"
        >
          <span
            aria-hidden="true"
            className="size-3.5 shrink-0 rounded-[5px] border border-[var(--border-control)]"
            style={{ backgroundColor: paper.bg }}
          />
          {paper.label}
        </button>
      ))}
    </SegmentTrack>
  );
}

/** Decode validated raster bytes into an origin-clean image that never taints Canvas 2D. */
async function decodeExportCover(
  asset: ExportCoverAsset,
  signal: AbortSignal,
): Promise<{ image: ShareCoverImage; dispose: () => void } | null> {
  try {
    const raw = atob(asset.base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const blob = new Blob([bytes], { type: asset.mime });
    signal.throwIfAborted();
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(blob);
        if (signal.aborted) {
          bitmap.close();
          return null;
        }
        return { image: bitmap, dispose: () => bitmap.close() };
      } catch {
        // Fall through to HTMLImageElement decoding.
      }
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try {
      await img.decode();
    } finally {
      URL.revokeObjectURL(url);
    }
    if (signal.aborted) return null;
    return { image: img, dispose: () => {} };
  } catch {
    return null;
  }
}

function useExportCover(
  bookId: string | undefined,
  purpose: "excerpt" | "bookplate",
  enabled: boolean,
) {
  const [coverImage, setCoverImage] = useState<ShareCoverImage | null>(null);
  const [loaded, setLoaded] = useState(!bookId || !enabled);
  useEffect(() => {
    if (!bookId || !enabled) {
      setCoverImage(null);
      setLoaded(true);
      return;
    }
    const controller = new AbortController();
    let dispose: (() => void) | null = null;
    setLoaded(false);
    void getClientPort()
      .getExportCover(bookId, purpose)
      .then((asset) =>
        asset && !controller.signal.aborted ? decodeExportCover(asset, controller.signal) : null,
      )
      .then((decoded) => {
        if (controller.signal.aborted) {
          decoded?.dispose();
          return;
        }
        dispose = decoded?.dispose ?? null;
        setCoverImage(decoded?.image ?? null);
        setLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCoverImage(null);
          setLoaded(true);
        }
      });
    return () => {
      controller.abort();
      dispose?.();
    };
  }, [bookId, purpose, enabled]);
  return { coverImage, loaded };
}

/** A null result means the full quote can be shown. Never shorten it for export. */
export function validateExcerptSource(
  source: ExcerptSourceAccess & { readonly quote: string },
): string | null {
  if (!source.quote.trim()) return "请选择引文";
  if (
    source.available !== true ||
    source.revoked ||
    source.isVisible?.() === false ||
    !["public", "circle", "local", "private"].includes(source.visibility) ||
    (source.bookId && source.mark?.bookId && source.mark.bookId !== source.bookId) ||
    source.heimuLocked ||
    HIDDEN_TEXT.test(source.quote)
  ) {
    return excerptUnavailable;
  }
  return null;
}

export function formatExcerptAttribution(
  bookTitle: string,
  author?: string,
  chapterTitle?: string,
) {
  return {
    title: bookTitle.trim() ? `《${bookTitle.trim()}》` : "",
    byline: [normalizeExcerptAuthor(author), chapterTitle?.trim()].filter(Boolean).join(" · "),
  };
}

/** Canvas-safe CJK wrapping that keeps punctuation with the preceding phrase. */
export function wrapKinsokuLines(
  text: string,
  measure: (value: string) => number,
  maxWidth: number,
): string[] {
  const lines = wrapKinsokuCore(measure, text, maxWidth).map((line) => line.text);
  return lines.length > 0 ? lines : [""];
}

type CardKind = "excerpt" | "finis";
type CardAction = "share" | "copy" | "save";
type DrawCard = (
  canvas: HTMLCanvasElement,
  serif: string,
  readingFamily?: string | null,
) => string | null;

interface ShareScope {
  readonly bookKey: string;
  readonly scopeKey: string;
  readonly signal: AbortSignal;
  readonly recheck: () => Promise<boolean>;
}

interface CardPng {
  readonly fontFallback: boolean;
  readonly filename: string;
  readonly base64: string;
  readonly blob: Blob;
}

async function renderCardPng(
  kind: CardKind,
  draw: DrawCard,
  signal: AbortSignal,
  text: string,
  font?: ReadingFontPreset,
): Promise<CardPng | string> {
  const [serif, family] = await loadCardFonts(text, font);
  const fontFallback = !!font && font.key !== "default" && !family;
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  try {
    const error = draw(canvas, serif, family);
    if (error) return error;
    const filename = `powlshaw-${kind}-${Date.now()}.png`;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    signal.throwIfAborted();
    if (!blob) {
      const base64 = canvas.toDataURL("image/png").split(",")[1];
      if (!base64) throw new Error("PNG encoding failed");
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      return { fontFallback, filename, base64, blob: new Blob([bytes], { type: "image/png" }) };
    }
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
      reader.onerror = reader.onabort = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    signal.throwIfAborted();
    if (!base64) throw new Error("PNG encoding failed");
    return { fontFallback, filename, base64, blob };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function downloadBase64(filename: string, base64: string) {
  const link = document.createElement("a");
  link.href = `data:image/png;base64,${base64}`;
  link.download = filename;
  link.click();
}

type PngResult = boolean | PngSaveResult | { readonly cancelled: true; readonly saved?: false };
type SavePng = (
  filename: string,
  base64Png: string,
  bookKey?: string,
  scopeKey?: string,
) => Promise<PngResult>;

export function resolvePngSave(result: PngResult | undefined, native: boolean) {
  if (typeof result === "object" && "cancelled" in result && result.cancelled) return "cancelled";
  if (result === true || (typeof result === "object" && result.saved)) return "saved";
  return native ? "unsaved" : "download";
}

async function saveCardPng(
  filename: string,
  base64: string,
  onSavePng?: SavePng,
  canExport?: () => boolean,
  scope?: ShareScope,
) {
  if (!base64) return "图片生成失败，请重试";
  if (canExport && !canExport()) return "图片未保存";
  const result = scope
    ? await onSavePng?.(filename, base64, scope.bookKey, scope.scopeKey)
    : await onSavePng?.(filename, base64);
  switch (resolvePngSave(result, isTauriRuntime())) {
    case "cancelled":
      return "已取消保存";
    case "saved":
      return "图片已保存";
    case "unsaved":
      return "图片未保存";
    case "download":
      if (canExport && !canExport()) return "图片未保存";
      downloadBase64(filename, base64);
      return "已开始下载";
  }
}

interface CardPngProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly bookTitle: string;
  readonly onSavePng?: SavePng;
  readonly onSharePng?: (
    filename: string,
    base64Png: string,
    bookKey?: string,
    scopeKey?: string,
  ) => Promise<
    | {
        readonly shared: boolean;
        readonly cancelled?: boolean;
        readonly opened?: boolean;
        readonly status?: "opened" | "completed" | "cancelled";
      }
    | { readonly opened: true; readonly shared?: false; readonly cancelled?: false }
    | { readonly cancelled: true; readonly shared?: false; readonly opened?: false }
  >;
  readonly onCopyPng?: (
    filename: string,
    base64Png: string,
    bookKey?: string,
    scopeKey?: string,
  ) => Promise<{ readonly copied: boolean }>;
}

const shareUnsupported = "当前设备不支持直接分享，可复制或保存图片";
const copyUnsupported = "当前设备不支持复制图片，请保存或分享";

function isShareCancelled(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (("name" in error && error.name === "AbortError") ||
      ("cancelled" in error && error.cancelled === true))
  );
}

function isUnsupportedAction(error: unknown) {
  const details =
    typeof error === "object" && error !== null
      ? [
          "name" in error && error.name,
          "code" in error && error.code,
          "message" in error && error.message,
        ]
      : [error];
  return details.some(
    (value) =>
      typeof value === "string" &&
      /(?:^|[\s_-])(?:unsupported|not[ _-]?supported(?:error)?|unimplemented|not[ _-]?implemented)(?:$|[\s_:-])/iu.test(
        value,
      ),
  );
}

async function exportCardPng(
  action: CardAction,
  { filename, base64, blob }: CardPng,
  { onSharePng, onCopyPng, onSavePng, bookTitle: title }: CardPngProps,
  canExport: () => boolean,
  scope?: ShareScope,
) {
  const expired = "图片已失效，请重新打开";
  if (!canExport() || (scope && (!(await scope.recheck()) || !canExport()))) return expired;
  if (action === "save") return saveCardPng(filename, base64, onSavePng, canExport, scope);

  if (action === "share") {
    if (onSharePng && nativePlatform() !== "desktop") {
      try {
        const result = scope
          ? await onSharePng(filename, base64, scope.bookKey, scope.scopeKey)
          : await onSharePng(filename, base64);
        const status = "status" in result ? result.status : undefined;
        if (result.cancelled || status === "cancelled") return "已取消分享";
        if (result.opened || status === "opened") return "已打开系统分享";
        if (result.shared) return "图片已分享";
      } catch (error) {
        if (isShareCancelled(error)) return "已取消分享";
        if (!isUnsupportedAction(error)) throw error;
      }
      if ((scope && !(await scope.recheck())) || !canExport()) return expired;
    }
    if (typeof File === "undefined" || !navigator.share) return shareUnsupported;
    const files = [new File([blob], filename, { type: "image/png" })];
    if (!navigator.canShare?.({ files })) return shareUnsupported;
    await navigator.share({ files, title });
    return "图片已分享";
  }

  const platform = nativePlatform();
  if (onCopyPng && (platform === "android" || platform === "ios")) {
    try {
      const result = scope
        ? await onCopyPng(filename, base64, scope.bookKey, scope.scopeKey)
        : await onCopyPng(filename, base64);
      if (result.copied) return "图片已复制";
    } catch (error) {
      if (!isUnsupportedAction(error)) throw error;
    }
    if ((scope && !(await scope.recheck())) || !canExport()) return expired;
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") return copyUnsupported;
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  return "图片已复制";
}

const pngButton =
  "ps-cta ps-cta--quiet ps-cta--compact ps-cta--export w-full lg:w-auto lg:min-w-[112px]";
const pngPrimaryButton = "ps-cta ps-cta--compact ps-cta--export w-full lg:w-auto lg:min-w-[116px]";
const lightboxControl =
  "ps-action-btn flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border border-[#807f86] bg-[#1d1d21] text-[#ebe6de] hover:bg-[#28282e] disabled:cursor-not-allowed disabled:opacity-45";

function useCardPng(
  kind: CardKind,
  props: CardPngProps,
  draw: DrawCard,
  text: string,
  scope?: ShareScope,
  allowed?: () => boolean,
  font?: ReadingFontPreset,
) {
  const [png, setPng] = useState<CardPng | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    setPng(null);
    setMessage("");
    setBusy(false);
    if (!props.open) return;
    const job = new AbortController();
    current.current = job;
    const abort = () => job.abort();
    if (scope?.signal.aborted) return;
    scope?.signal.addEventListener("abort", abort);
    void renderCardPng(kind, draw, job.signal, text, font)
      .then((result) => {
        if (job.signal.aborted) return;
        if (typeof result === "string") setMessage(result);
        else setPng(result);
      })
      .catch(() => {
        if (!job.signal.aborted) setMessage("图片生成失败，请重试");
      });
    return () => {
      scope?.signal.removeEventListener("abort", abort);
      job.abort();
    };
  }, [kind, draw, props.open, text, scope, font]);

  const close = () => {
    current.current?.abort();
    props.onClose();
  };

  const run = async (action: CardAction) => {
    const job = current.current;
    if (!png || busy || !job || job.signal.aborted) return;
    const canExport = () =>
      !job.signal.aborted && !scope?.signal.aborted && (!allowed || allowed());
    setBusy(true);
    setMessage("");
    try {
      const status = await exportCardPng(action, png, props, canExport, scope);
      if (!job.signal.aborted) setMessage(status);
    } catch (error) {
      if (job.signal.aborted) return;
      if (action === "share" && isShareCancelled(error)) {
        setMessage("已取消分享");
      } else if (action === "share") {
        setMessage(isUnsupportedAction(error) ? shareUnsupported : "图片分享失败，请重试");
      } else if (action === "copy") {
        setMessage(isUnsupportedAction(error) ? copyUnsupported : "图片复制失败，请重试");
      } else setMessage("图片保存失败，请重试");
    } finally {
      if (!job.signal.aborted) setBusy(false);
    }
  };

  const disabled = busy || !png;
  const actions = (
    <div className="flex flex-col gap-2">
      <div
        role="status"
        className="ps-ui-label empty:hidden text-[13px] text-[var(--ink-secondary)]"
      >
        {message ||
          (!png ? "正在生成图片…" : png.fontFallback ? "阅读字体不可用，已使用默认字体" : "")}
      </div>
      <div className="grid grid-cols-3 gap-2 lg:flex lg:justify-end lg:gap-2.5">
        <button
          type="button"
          className={`${pngPrimaryButton} lg:order-3`}
          disabled={disabled}
          onClick={() => void run("share")}
        >
          分享图片
        </button>
        <button
          type="button"
          className={`${pngButton} lg:order-1`}
          disabled={disabled}
          onClick={() => void run("copy")}
        >
          复制图片
        </button>
        <button
          type="button"
          className={`${pngButton} lg:order-2`}
          disabled={disabled}
          onClick={() => void run("save")}
        >
          保存图片
        </button>
      </div>
    </div>
  );
  return { actions, busy, close, png };
}

function useVerifiedCoReadingScope({
  enabled,
  bookId,
  bookKey,
  bookSlug,
  bookScope,
  requireCoReading,
}: {
  enabled: boolean;
  bookId?: string;
  bookKey?: string;
  bookSlug?: string;
  bookScope?: string;
  requireCoReading: boolean;
}) {
  const [access, setAccess] = useState<ShareScope | "local" | "denied" | undefined>(
    enabled ? undefined : "local",
  );
  useLayoutEffect(() => {
    if (!enabled) {
      setAccess("local");
      return;
    }
    const generation = new AbortController();
    const { signal } = generation;
    const port = getClientPort();
    const aliases = new Set([bookId, bookKey, bookSlug].filter(Boolean));
    let scopeKey: string | undefined;
    let remoteKey = bookKey;
    const deny = () => {
      if (signal.aborted) return;
      generation.abort();
      setAccess("denied");
      if (scopeKey && remoteKey) {
        void port.clearShareCacheForBook?.(remoteKey, scopeKey).catch(() => {});
      }
    };
    const subscribe = async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const track = (off: () => void) => {
        if (signal.aborted) off();
        else signal.addEventListener("abort", off, { once: true });
      };
      signal.throwIfAborted();
      track(
        await listen<RevocationEvent>("ps-revocation", ({ payload }) => {
          if (
            [payload.bookId, payload.bookRef, payload.bookSlug].some((id) => id && aliases.has(id))
          )
            deny();
        }),
      );
      signal.throwIfAborted();
      track(
        await listen<string>("ps-session-ended", ({ payload }) => {
          if (!scopeKey || !payload || scopeKey === payload) deny();
        }),
      );
    };
    const readBook = async () => {
      const books = await port.listShelfBooks();
      return books.find((book) => book.id === bookId && !book.coReadingTakenDown);
    };
    const prepare = async () => {
      if (!bookId) return deny();
      if (isTauriRuntime()) await subscribe();
      signal.throwIfAborted();
      const book = await readBook();
      if (signal.aborted) return;
      if (book?.origin === "local" && !requireCoReading) return setAccess("local");
      if (book?.origin !== "coreading") return deny();
      const currentScope = async (mounted?: string) =>
        mounted ?? (await port.getCachedSession())?.accountScope;
      scopeKey = await currentScope(book.coReadingScope);
      if (!scopeKey || (bookScope && scopeKey !== bookScope) || signal.aborted) return deny();
      const key = book.coReadingBookId || book.id;
      if (bookKey && bookKey !== key) return deny();
      remoteKey = key;
      aliases.add(key);
      if (book.coReadingSlug) aliases.add(book.coReadingSlug);
      setAccess({
        bookKey: key,
        scopeKey,
        signal,
        async recheck() {
          if (signal.aborted) return false;
          try {
            const current = await readBook();
            if (
              current?.origin === "coreading" &&
              (current.coReadingBookId || current.id) === key &&
              (await currentScope(current.coReadingScope)) === scopeKey &&
              !signal.aborted
            )
              return true;
          } catch {
            // Missing local permission information fails closed.
          }
          deny();
          return false;
        },
      });
    };
    void prepare().catch(deny);
    return () => generation.abort();
  }, [enabled, bookId, bookKey, bookSlug, bookScope, requireCoReading]);
  return access;
}

export interface ExcerptCardModalProps extends CardPngProps {
  readonly activeFont?: ReadingFontPreset;
  readonly quote: string;
  readonly source?: ExcerptSourceAccess;
  readonly brandKind?: ExcerptSourceBrandKind;
  readonly note?: string;
  readonly privateNote?: boolean;
  readonly personalNote?: boolean;
  readonly noteAuthor?: string;
  readonly author?: string;
  readonly chapterTitle?: string;
  readonly chapterNumber?: number | null;
}

export function ExcerptCardModal(props: ExcerptCardModalProps) {
  if (!props.open) return null;
  const { source } = props;
  const error = source
    ? validateExcerptSource({ ...source, quote: props.quote })
    : excerptUnavailable;
  if (!source || error !== null) {
    return (
      <WarmDialog
        open
        onClose={props.onClose}
        title="书摘图"
        widthClass="w-[min(460px,calc(100vw-24px))]"
      >
        <p role="alert" className="ps-ui-label text-[14px] text-[var(--ink-secondary)]">
          {error}
        </p>
      </WarmDialog>
    );
  }
  const note =
    source.canShareNote === true && props.note && !HIDDEN_TEXT.test(props.note)
      ? props.note.trim()
      : "";
  return (
    <ExcerptPreview
      key={JSON.stringify([
        source.visibility,
        source.bookId,
        source.bookKey,
        source.bookScope,
        source.bookSlug,
        source.mark?.bookId,
        props.brandKind,
        props.quote,
        props.bookTitle,
        props.author,
        props.chapterTitle,
        props.chapterNumber,
        props.privateNote,
        props.noteAuthor,
        props.personalNote,
        note,
      ])}
      {...props}
      source={source}
      note={note}
    />
  );
}

type PreviewProps = ExcerptCardModalProps & { source: ExcerptSourceAccess };

function ExcerptPreview(props: PreviewProps) {
  const { source } = props;
  const bookId = source.bookId ?? source.mark?.bookId;
  const verify =
    source.visibility === "circle" ||
    (source.visibility === "public" && !source.bookId && !!bookId && isTauriRuntime());
  const access = useVerifiedCoReadingScope({
    enabled: verify,
    ...(bookId ? { bookId } : {}),
    ...(source.bookKey ? { bookKey: source.bookKey } : {}),
    ...(source.bookSlug ? { bookSlug: source.bookSlug } : {}),
    ...(source.bookScope ? { bookScope: source.bookScope } : {}),
    requireCoReading: source.visibility === "circle",
  });
  if (verify && (!access || access === "denied")) {
    return (
      <WarmDialog open onClose={props.onClose} title="书摘图">
        <p role="status">{access === "denied" ? excerptUnavailable : "正在检查书目…"}</p>
      </WarmDialog>
    );
  }
  return (
    <ReadyExcerpt
      {...props}
      {...(access && access !== "local" && access !== "denied" ? { scope: access } : {})}
    />
  );
}

type ExcerptStudioTab = "style" | "content" | "thought";

const EXCERPT_COLUMNS = [
  ["auto", "自动"],
  ["single", "单栏"],
  ["double", "双栏"],
] as const;

function ReadyExcerpt(props: PreviewProps & { scope?: ShareScope }) {
  const {
    source,
    note: permittedNote,
    bookTitle,
    author,
    chapterTitle,
    chapterNumber,
    activeFont,
  } = props;
  const {
    text: quote,
    truncated,
    limit,
  } = useMemo(() => clampExcerptQuote(props.quote), [props.quote]);
  const readerDisplayName = useContext(ReaderDisplayName);
  const [theme, setTheme] = useState(initialCardPaper);
  const [tab, setTab] = useState<ExcerptStudioTab>("style");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [options, setOptions] = useState(() => {
    try {
      return readExcerptPreferences(localStorage.getItem(excerptPreferenceKey));
    } catch {
      return readExcerptPreferences(null);
    }
  });
  function change<K extends keyof ExcerptPreferences>(key: K, value: ExcerptPreferences[K]) {
    setOptions((current) => ({ ...current, [key]: value }));
  }
  useEffect(() => {
    try {
      localStorage.setItem(excerptPreferenceKey, JSON.stringify(options));
    } catch {
      /* Session only. */
    }
  }, [options]);

  const coverBookId = (source.bookId ?? source.mark?.bookId) || undefined;
  const { coverImage } = useExportCover(coverBookId, "excerpt", Boolean(coverBookId));

  const [dateLabel] = useState(() => excerptDate());
  const { source: attribution, chapter } = excerptMetadata({
    ...options,
    readerDisplayName,
    dateLabel,
    sourceTitle: bookTitle,
    sourceAuthor: author,
    chapterTitle,
    ...(chapterNumber != null ? { chapterNumber } : {}),
  });
  const [consent, setConsent] = useState(false);
  const [thought, setThought] = useState("");
  const attach = props.privateNote ? consent : options.includeNote;
  const attached = attach ? permittedNote : "";
  const peerName = excerptDisplayName(props.noteAuthor);
  const cleanReader = excerptDisplayName(readerDisplayName);
  const idea = safeExcerptText(thought);

  const entries = useMemo(() => {
    const list: { text: string; attribution?: string }[] = [];
    if (attached) {
      list.push({
        text: attached,
        attribution: props.personalNote
          ? options.includeReader && cleanReader
            ? cleanReader
            : "我的笔记"
          : peerName || "共读批注",
      });
    }
    if (idea) {
      list.push({
        text: idea,
        attribution: options.includeReader && cleanReader ? cleanReader : "我的想法",
      });
    }
    return list;
  }, [attached, idea, props.personalNote, options.includeReader, cleanReader, peerName]);

  const brandKind: ExcerptSourceBrandKind =
    props.brandKind ??
    (source.visibility === "circle"
      ? "coreading"
      : source.visibility === "local"
        ? "local"
        : "unknown");

  const follow = options.followReadingFont ? activeFont : undefined;
  const draw = useCallback(
    (canvas: HTMLCanvasElement, serif: string, readingFamily?: string | null) => {
      const fonts = resolveCardFontStacks(serif, readingFamily, follow);
      drawExcerptCardE1(
        canvas,
        {
          quoteText: quote,
          sourceTitle: bookTitle,
          sourceAuthor: author ?? null,
          chapterTitle: chapterTitle ?? null,
          chapterNumber: chapterNumber ?? null,
          entries,
          paper: theme.key,
          kind: brandKind,
          columns: options.columns,
          firstLineIndent: options.firstLineIndent,
          includeChapter: options.includeChapter,
          includeSource: options.includeSource,
          includeDate: options.includeDate,
          includeReader: options.includeReader,
          readerDisplayName,
          dateLabel,
          showCover: Boolean(options.includeCover && coverImage),
          coverImage,
        },
        fonts,
      );
      return null;
    },
    [
      quote,
      bookTitle,
      author,
      chapterTitle,
      chapterNumber,
      entries,
      theme.key,
      brandKind,
      options.columns,
      options.firstLineIndent,
      options.includeChapter,
      options.includeSource,
      options.includeDate,
      options.includeReader,
      options.includeCover,
      readerDisplayName,
      dateLabel,
      coverImage,
      follow,
    ],
  );

  const fontSample = [
    quote,
    ...entries.map((item) => item.text + (item.attribution ?? "")),
    attribution,
    chapter,
    cleanReader,
  ].join("");

  const { actions, busy, close, png } = useCardPng(
    "excerpt",
    { ...props, bookTitle: options.includeSource ? bookTitle : "书摘图" },
    draw,
    fontSample,
    props.scope,
    () => {
      const access = { ...source, quote: props.quote };
      return validateExcerptSource(access) === null && (!attached || access.canShareNote === true);
    },
    follow,
  );

  const contentSwitches = [
    ["includeSource", "出处", !!(bookTitle.trim() || normalizeExcerptAuthor(author))],
    ["includeChapter", "章节", !!chapterTitle?.trim()],
    ["includeDate", "日期", true],
    ["includeReader", "读者署名", !!cleanReader],
    ["includeNote", props.personalNote ? "笔记" : "批注", !!permittedNote],
  ] as const;
  const privacyId = useId();
  const chipClass = "ps-choice w-full justify-start min-h-[44px] disabled:cursor-wait";
  const tabList: readonly [ExcerptStudioTab, string][] = [
    ["style", "样式"],
    ["content", "内容"],
    ["thought", idea ? "想法 · 已填" : "想法"],
  ];
  const previewSrc = png ? `data:image/png;base64,${png.base64}` : null;

  return (
    <>
      <WarmDialog
        open
        onClose={close}
        title="书摘图"
        fullHeightMobile
        widthClass="w-[min(980px,calc(100vw-32px))]"
        footer={actions}
      >
        {truncated && (
          <p role="status" className="ps-ui-label mb-3 text-[13px] text-[var(--ink-secondary)]">
            引文较长，书摘图已缩至 {limit} 字以内，原文不变。
          </p>
        )}
        <div className="ps-share-studio-body">
          <div className="ps-share-studio-stage">
            {previewSrc ? (
              <>
                <button
                  type="button"
                  aria-label="全屏查看书摘图"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setZoomOpen(true);
                  }}
                  className="block w-full cursor-zoom-in border-0 bg-transparent p-0"
                >
                  <img className="mx-auto" src={previewSrc} alt={quote} />
                </button>
                <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                  点按图片可全屏查看
                </span>
              </>
            ) : (
              <div className="flex min-h-[200px] items-center justify-center text-[13px] text-[var(--ink-muted)]">
                正在生成预览…
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-4 font-[family-name:var(--font-ui)] text-[13px] font-medium text-[var(--ink-primary)]">
            <CardPaperSelector theme={theme} onChange={setTheme} busy={busy} />

            <div className="lg:hidden">
              <SegmentTrack
                role="tablist"
                aria-label="书摘图编辑分区"
                count={tabList.length}
                index={tabList.findIndex(([key]) => key === tab)}
              >
                {tabList.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    className="ps-choice min-h-[44px] whitespace-nowrap"
                    onClick={() => setTab(key)}
                  >
                    {label}
                  </button>
                ))}
              </SegmentTrack>
            </div>

            {/* Section 1: Style (Font + Columns + Indent + Optional Cover) */}
            <section
              aria-label="样式"
              className={
                tab === "style" ? "flex flex-col gap-3" : "hidden lg:flex lg:flex-col lg:gap-3"
              }
            >
              {activeFont && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[12px] text-[var(--ink-muted)]">引文字体</span>
                  <SegmentTrack
                    role="group"
                    aria-label="字体"
                    count={2}
                    index={Number(options.followReadingFont)}
                  >
                    {[false, true].map((value) => (
                      <button
                        key={String(value)}
                        type="button"
                        className="ps-choice min-h-[44px] whitespace-nowrap disabled:cursor-wait"
                        disabled={busy}
                        aria-pressed={options.followReadingFont === value}
                        onClick={() => change("followReadingFont", value)}
                      >
                        {value ? "跟随阅读" : "默认宋体"}
                      </button>
                    ))}
                  </SegmentTrack>
                  <p className="m-0 text-[12px] leading-relaxed text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                    当前阅读字体：{activeFont.label}
                  </p>
                </div>
              )}

              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-[12px] text-[var(--ink-muted)]">列数</span>
                <SegmentTrack
                  role="group"
                  aria-label="列数"
                  count={EXCERPT_COLUMNS.length}
                  index={EXCERPT_COLUMNS.findIndex(([value]) => value === options.columns)}
                >
                  {EXCERPT_COLUMNS.map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className="ps-choice min-h-[44px] min-w-[44px] whitespace-nowrap disabled:cursor-wait"
                      disabled={busy}
                      aria-pressed={options.columns === value}
                      onClick={() => change("columns", value)}
                    >
                      {label}
                    </button>
                  ))}
                </SegmentTrack>
              </div>

              <div className="grid grid-cols-2 gap-2" role="group" aria-label="排版样式">
                <button
                  type="button"
                  className={chipClass}
                  data-local=""
                  disabled={busy}
                  aria-pressed={options.firstLineIndent}
                  onClick={() => change("firstLineIndent", !options.firstLineIndent)}
                >
                  <Icon name={options.firstLineIndent ? "check" : "square"} size={14} />
                  首行缩进
                </button>
                {coverImage && (
                  <button
                    type="button"
                    className={chipClass}
                    data-local=""
                    disabled={busy || !options.includeSource}
                    aria-pressed={Boolean(options.includeCover && options.includeSource)}
                    onClick={() => change("includeCover", !options.includeCover)}
                  >
                    <Icon
                      name={options.includeCover && options.includeSource ? "check" : "square"}
                      size={14}
                    />
                    显示书封
                  </button>
                )}
              </div>
            </section>

            {/* Section 2: Content switches */}
            <section
              aria-label="显示内容"
              className={
                tab === "content"
                  ? "flex flex-col gap-2.5 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
                  : "hidden lg:flex lg:flex-col lg:gap-2.5 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
              }
            >
              <span className="hidden text-[12px] text-[var(--ink-muted)] lg:block">显示内容</span>
              <div className="grid grid-cols-2 gap-2" role="group" aria-label="显示选项">
                {contentSwitches.map(([key, label, visible]) => {
                  if (!visible) return null;
                  const isPrivate = key === "includeNote" && props.privateNote;
                  const checked = key === "includeNote" ? attach : options[key];
                  const button = (
                    <button
                      key={key}
                      type="button"
                      className={chipClass}
                      data-local=""
                      disabled={busy}
                      aria-pressed={checked}
                      aria-describedby={isPrivate ? privacyId : undefined}
                      onClick={() => (isPrivate ? setConsent(!consent) : change(key, !checked))}
                    >
                      <Icon name={checked ? "check" : "square"} size={14} />
                      {label}
                    </button>
                  );
                  return isPrivate ? (
                    <div key={key} className="col-span-2 flex flex-col gap-1.5">
                      {button}
                      <span
                        id={privacyId}
                        className="text-[12px] leading-relaxed text-[var(--ink-muted)]"
                      >
                        仅自己可见的批注，勾选后会出现在图片里。
                      </span>
                    </div>
                  ) : (
                    button
                  );
                })}
              </div>
            </section>

            {/* Section 3: Personal thought */}
            <section
              aria-label="补充想法"
              className={
                tab === "thought"
                  ? "flex flex-col gap-2 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
                  : "hidden lg:flex lg:flex-col lg:gap-2 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
              }
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`${privacyId}-thought`}
                  className="text-[12px] text-[var(--ink-muted)]"
                >
                  补充一句想法（选填）
                </label>
                <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                  {Array.from(thought).length} / 140
                </span>
              </div>
              <textarea
                id={`${privacyId}-thought`}
                rows={3}
                maxLength={140}
                className="block min-h-[84px] w-full resize-y rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 py-2.5 text-[16px] leading-relaxed text-[var(--ink-primary)] lg:text-[14px]"
                disabled={busy}
                placeholder="写一句关于这段引文的想法…"
                value={thought}
                onChange={(e) => setThought(e.target.value)}
              />
              {thought.trim() && !idea && (
                <p role="status" className="m-0 text-[12px] text-[var(--accent-vermilion-ink)]">
                  黑幕内容不会写入图片
                </p>
              )}
            </section>
          </div>
        </div>
      </WarmDialog>
      {zoomOpen && previewSrc && (
        <ImageLightbox src={previewSrc} alt={quote} onClose={() => setZoomOpen(false)} />
      )}
    </>
  );
}

export interface FinisBookplateModalProps extends CardPngProps {
  readonly bookId?: string;
  readonly author: string;
  readonly stableIdentity?: string;
  readonly format?: string;
  readonly origin?: "local" | "coreading";
  readonly finished?: boolean;
  readonly coReadingBookId?: string;
  readonly coReadingSlug?: string;
  readonly coReadingScope?: string;
  readonly durationSeconds?: number;
  readonly completedAt?: string | null;
  readonly bookMemo?: string;
  readonly reflection?: string;
}

export function FinisBookplateModal(props: FinisBookplateModalProps) {
  if (!props.open) return null;
  const verify = props.origin === "coreading" && Boolean(props.bookId);
  return (
    <CheckedBookplate
      key={JSON.stringify([
        props.bookId,
        props.bookTitle,
        props.author,
        props.origin,
        props.finished,
        props.coReadingBookId,
        props.coReadingScope,
      ])}
      {...props}
      verify={verify}
    />
  );
}

function CheckedBookplate(props: FinisBookplateModalProps & { verify: boolean }) {
  const access = useVerifiedCoReadingScope({
    enabled: props.verify,
    ...(props.bookId ? { bookId: props.bookId } : {}),
    ...(props.coReadingBookId ? { bookKey: props.coReadingBookId } : {}),
    ...(props.coReadingSlug ? { bookSlug: props.coReadingSlug } : {}),
    ...(props.coReadingScope ? { bookScope: props.coReadingScope } : {}),
    requireCoReading: props.origin === "coreading",
  });
  if (props.verify && (!access || access === "denied")) {
    return (
      <WarmDialog open onClose={props.onClose} title="藏书票">
        <p role="status">{access === "denied" ? bookplateUnavailable : "正在检查书目…"}</p>
      </WarmDialog>
    );
  }
  return (
    <ReadyBookplate
      {...props}
      {...(access && access !== "local" && access !== "denied" ? { scope: access } : {})}
    />
  );
}

type BookplateStudioTab = "style" | "content" | "reflection";

function ReadyBookplate(props: FinisBookplateModalProps & { scope?: ShareScope }) {
  const {
    bookId,
    bookTitle,
    author,
    stableIdentity,
    format,
    origin = "local",
    finished = true,
  } = props;
  const readerDisplayName = useContext(ReaderDisplayName);
  const cleanReader = excerptDisplayName(readerDisplayName);
  const [theme, setTheme] = useState(initialCardPaper);
  const [tab, setTab] = useState<BookplateStudioTab>("style");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [coverStyle, setCoverStyle] = useState<"real" | "typographic">("real");
  const [includeDuration, setIncludeDuration] = useState(true);
  const [includeDate, setIncludeDate] = useState(finished);
  const [includeReader, setIncludeReader] = useState(false);
  const [reflection, setReflection] = useState("");
  const [journeyDuration, setJourneyDuration] = useState<number | null>(null);
  const [customDate, setCustomDate] = useState<string>(() =>
    formatExcerptDate(props.completedAt ?? ""),
  );

  // Load authoritative cumulative reading duration & true completion date from BookJourneySummary.
  useEffect(() => {
    if (!bookId) return;
    let active = true;
    void getClientPort()
      .getBookJourney(bookId)
      .then((journey) => {
        if (!active) return;
        setJourneyDuration(Math.max(0, journey.totalCreditedSeconds ?? 0));
        const storedDate = formatExcerptDate(journey.completedAt ?? "");
        if (storedDate) {
          setCustomDate((prev) => prev || storedDate);
          setIncludeDate(true);
        }
      })
      .catch(() => {
        if (active) setJourneyDuration(0);
      });
    return () => {
      active = false;
    };
  }, [bookId]);

  const { coverImage } = useExportCover(bookId, "bookplate", Boolean(bookId));
  const memoSource = safeExcerptText(props.bookMemo ?? props.reflection);
  const cleanReflection = safeExcerptText(reflection);
  const clampedReflection = useMemo(
    () => clampBookplateReflection(cleanReflection),
    [cleanReflection],
  );
  const effectiveDuration = bookId
    ? (journeyDuration ?? 0)
    : Math.max(0, props.durationSeconds ?? 0);
  const effectiveDate = customDate || formatExcerptDate(props.completedAt ?? "");
  const effectiveCoverStyle: "real" | "typographic" =
    coverImage && coverStyle === "real" ? "real" : "typographic";

  const draw = useCallback(
    (canvas: HTMLCanvasElement, serif: string) => {
      const fonts = resolveCardFontStacks(serif);
      drawBookplateB1(
        canvas,
        {
          title: bookTitle,
          author,
          ...(stableIdentity ? { stableIdentity } : {}),
          ...(format ? { format } : {}),
          kind: origin === "coreading" ? "coreading" : "local",
          paper: theme.key,
          finished,
          coverStyle: effectiveCoverStyle,
          coverImage,
          reflection: clampedReflection.text,
          includeDuration: includeDuration && effectiveDuration > 0,
          durationSeconds: effectiveDuration,
          includeDate: includeDate && Boolean(effectiveDate),
          dateLabel: effectiveDate || null,
          includeReader: includeReader && Boolean(cleanReader),
          readerDisplayName: cleanReader || null,
        },
        fonts,
      );
      return null;
    },
    [
      bookTitle,
      author,
      stableIdentity,
      format,
      origin,
      theme.key,
      finished,
      effectiveCoverStyle,
      coverImage,
      clampedReflection.text,
      includeDuration,
      effectiveDuration,
      includeDate,
      effectiveDate,
      includeReader,
      cleanReader,
    ],
  );

  const fontSample = [bookTitle, author, clampedReflection.text, cleanReader, effectiveDate].join(
    "",
  );
  const { actions, busy, close, png } = useCardPng("finis", props, draw, fontSample, props.scope);
  const previewSrc = png ? `data:image/png;base64,${png.base64}` : null;
  const reflectionId = useId();
  const dateId = useId();
  const chipClass = "ps-choice w-full justify-start min-h-[44px] disabled:cursor-wait";
  const tabList: readonly [BookplateStudioTab, string][] = [
    ["style", "样式"],
    ["content", "内容"],
    ["reflection", cleanReflection ? "读后感 · 已填" : "读后感"],
  ];

  return (
    <>
      <WarmDialog
        open
        onClose={close}
        title={finished ? "读完藏书票" : "藏书票"}
        subtitle="竖版 3:4 · 1080 × 1440"
        fullHeightMobile
        widthClass="w-[min(980px,calc(100vw-32px))]"
        footer={actions}
      >
        <div className="ps-share-studio-body">
          <div className="ps-share-studio-stage">
            {previewSrc ? (
              <>
                <button
                  type="button"
                  aria-label="全屏查看藏书票"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setZoomOpen(true);
                  }}
                  className="block w-full cursor-zoom-in border-0 bg-transparent p-0"
                >
                  <img
                    className="reader-bookplate mx-auto"
                    src={previewSrc}
                    alt={`${bookTitle} 藏书票`}
                  />
                </button>
                <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                  点按图片可全屏查看
                </span>
              </>
            ) : (
              <div className="flex min-h-[240px] items-center justify-center text-[13px] text-[var(--ink-muted)]">
                正在生成藏书票…
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-4 font-[family-name:var(--font-ui)] text-[13px] font-medium text-[var(--ink-primary)]">
            <CardPaperSelector theme={theme} onChange={setTheme} busy={busy} />

            <div className="lg:hidden">
              <SegmentTrack
                role="tablist"
                aria-label="藏书票编辑分区"
                count={tabList.length}
                index={tabList.findIndex(([key]) => key === tab)}
              >
                {tabList.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    className="ps-choice min-h-[44px] whitespace-nowrap"
                    onClick={() => setTab(key)}
                  >
                    {label}
                  </button>
                ))}
              </SegmentTrack>
            </div>

            {/* Section 1: Cover Style */}
            <section
              aria-label="封面样式"
              className={
                tab === "style" ? "flex flex-col gap-2.5" : "hidden lg:flex lg:flex-col lg:gap-2.5"
              }
            >
              <span className="text-[12px] text-[var(--ink-muted)]">封面样式</span>
              {coverImage ? (
                <SegmentTrack
                  role="group"
                  aria-label="封面样式"
                  count={2}
                  index={coverStyle === "real" ? 0 : 1}
                >
                  {(
                    [
                      ["real", "原书封面"],
                      ["typographic", "排版封面"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className="ps-choice min-h-[44px] whitespace-nowrap disabled:cursor-wait"
                      disabled={busy}
                      aria-pressed={coverStyle === value}
                      onClick={() => setCoverStyle(value)}
                    >
                      {label}
                    </button>
                  ))}
                </SegmentTrack>
              ) : (
                <p className="m-0 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-3 py-2.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                  此书暂无可导出的原书封面，已自动使用精装排版封面。
                </p>
              )}
            </section>

            {/* Section 2: Ledger metadata toggles */}
            <section
              aria-label="显示内容"
              className={
                tab === "content"
                  ? "flex flex-col gap-3 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
                  : "hidden lg:flex lg:flex-col lg:gap-3 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
              }
            >
              <span className="hidden text-[12px] text-[var(--ink-muted)] lg:block">显示内容</span>
              <div className="grid grid-cols-2 gap-2" role="group" aria-label="藏书票显示项">
                <button
                  type="button"
                  className={chipClass}
                  data-local=""
                  disabled={busy || effectiveDuration <= 0}
                  aria-pressed={includeDuration && effectiveDuration > 0}
                  onClick={() => setIncludeDuration(!includeDuration)}
                >
                  <Icon
                    name={includeDuration && effectiveDuration > 0 ? "check" : "square"}
                    size={14}
                  />
                  阅读时长
                </button>
                <button
                  type="button"
                  className={chipClass}
                  data-local=""
                  disabled={busy}
                  aria-pressed={includeDate}
                  onClick={() => setIncludeDate(!includeDate)}
                >
                  <Icon name={includeDate ? "check" : "square"} size={14} />
                  {finished ? "完读日期" : "日期"}
                </button>
                {cleanReader && (
                  <button
                    type="button"
                    className={chipClass}
                    data-local=""
                    disabled={busy}
                    aria-pressed={includeReader}
                    onClick={() => setIncludeReader(!includeReader)}
                  >
                    <Icon name={includeReader ? "check" : "square"} size={14} />
                    读者署名
                  </button>
                )}
              </div>
              {includeDate && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor={dateId} className="text-[12.5px] text-[var(--ink-secondary)]">
                      {finished ? "完读日期" : "记录日期"}
                    </label>
                    <input
                      id={dateId}
                      type="date"
                      disabled={busy}
                      value={effectiveDate}
                      onChange={(e) => setCustomDate(formatExcerptDate(e.target.value))}
                      className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[14px] text-[var(--ink-primary)]"
                    />
                  </div>
                  {!effectiveDate && (
                    <p className="m-0 text-[12px] text-[var(--ink-muted)]">
                      暂无记录日期，请选择实际日期后显示在藏书票上。
                    </p>
                  )}
                </div>
              )}
            </section>

            {/* Section 3: Editable Reflection */}
            <section
              aria-label="读后感"
              className={
                tab === "reflection"
                  ? "flex flex-col gap-2 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
                  : "hidden lg:flex lg:flex-col lg:gap-2 lg:border-t lg:border-[var(--border-hair)] lg:pt-3.5"
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={reflectionId} className="text-[12px] text-[var(--ink-muted)]">
                  读后感（选填，仅用于本次出图）
                </label>
                <div className="flex items-center gap-3">
                  {memoSource && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setReflection(clampBookplateReflection(memoSource).text)}
                      className="min-h-[44px] cursor-pointer border-0 bg-transparent px-1 text-[12.5px] font-medium text-[var(--accent-vermilion-ink)] underline-offset-4 hover:underline"
                    >
                      从本书备注导入
                    </button>
                  )}
                  <span className="ps-tabular text-[12px] text-[var(--ink-muted)]">
                    {Array.from(reflection).length} / {BOOKPLATE_REFLECTION_MAX_CHARS}
                  </span>
                </div>
              </div>
              <textarea
                id={reflectionId}
                rows={3}
                maxLength={BOOKPLATE_REFLECTION_MAX_CHARS}
                className="block min-h-[88px] w-full resize-y rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 py-2.5 text-[16px] leading-relaxed text-[var(--ink-primary)] lg:text-[14px]"
                disabled={busy}
                placeholder="写几句读完这本书的感受…"
                value={reflection}
                onChange={(e) => setReflection(e.target.value)}
              />
              {reflection.trim() && !cleanReflection && (
                <p role="status" className="m-0 text-[12px] text-[var(--accent-vermilion-ink)]">
                  黑幕内容不会写入图片
                </p>
              )}
            </section>
          </div>
        </div>
      </WarmDialog>
      {zoomOpen && previewSrc && (
        <ImageLightbox
          src={previewSrc}
          alt={`${bookTitle} 藏书票`}
          onClose={() => setZoomOpen(false)}
        />
      )}
    </>
  );
}

type LightboxProps = Readonly<{
  src: string | null;
  alt?: string;
  initialScale?: number;
  trigger?: HTMLElement | null;
  gesture?: import("./ReaderNavigation").ImagePinch;
  canSave?: boolean;
  onSavePng?:
    | ((
        filename: string,
        base64Png: string,
      ) => Promise<boolean | { saved: boolean; path?: string }>)
    | undefined;
  onNotify?: ((message: string, tone?: "neutral" | "success" | "error") => void) | undefined;
  onClose: () => void;
}>;

type Point = { x: number; y: number };
type ImageView = Point & { scale: number };

function pointerPair(points: Map<number, Point>) {
  const [a, b] = points.values();
  if (!a || !b) return;
  return {
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

// Keep the image point beneath the fingers fixed as their midpoint moves.
// Offsets are in viewport pixels, independent of the image's CSS scale.
function transformImage(
  view: ImageView,
  zoom: (scale: number) => number,
  viewport: DOMRect,
  width: number,
  height: number,
  maxScale: number,
  from?: Point,
  to = from,
): ImageView {
  const scale = Math.max(1, Math.min(maxScale, zoom(view.scale)));
  if (scale === 1) return { scale, x: 0, y: 0 };
  function axis(key: "x" | "y", size: number, available: number) {
    const center = viewport[key] + available / 2;
    const start = from ? from[key] - center : 0;
    const end = to ? to[key] - center : 0;
    const offset = end + (view[key] - start) * (scale / view.scale);
    const limit = Math.max(0, (size * scale - available) / 2);
    return Math.min(limit, Math.max(-limit, offset));
  }
  return {
    scale,
    x: axis("x", width, viewport.width),
    y: axis("y", height, viewport.height),
  };
}

export function ImageLightbox(props: LightboxProps) {
  // A source change also ends the pointer sequence and the reader pinch subscription.
  return props.src ? <LightboxSession key={props.src} {...props} src={props.src} /> : null;
}

function LightboxSession({
  src,
  alt,
  initialScale = 1,
  trigger,
  gesture,
  canSave = true,
  onSavePng,
  onNotify,
  onClose,
}: LightboxProps & { src: string }) {
  const [view, setView] = useState<ImageView>(() => ({
    scale: Math.max(1, Math.min(5, initialScale)),
    x: 0,
    y: 0,
  }));
  const { scale, x, y } = view;
  const [originalScale, setOriginalScale] = useState(1);
  const tap = useRef<ImageTap | null>(null);
  const down = useRef<ImageTap | null>(null);
  const lastTouch = useRef(-Infinity);
  const pointers = useRef(new Map<number, Point>());
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  useBackHandler(true, onClose);
  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const root = dialog.closest(".ps-reader-root");
    const opener = document.activeElement;
    const stage = root?.querySelector<HTMLElement>(".reader-stage");
    dialog.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      // Restore the exact occurrence, even when several images share one URL.
      const target = [trigger, opener, stage].find(
        (node): node is HTMLElement =>
          node instanceof HTMLElement &&
          node !== document.body &&
          node.isConnected &&
          (!root || root.contains(node)),
      );
      if (target?.isConnected && document.activeElement !== target) {
        const temporary = target.tabIndex < 0 && !target.hasAttribute("tabindex");
        if (temporary) target.tabIndex = -1;
        target.focus({ preventScroll: true });
        if (temporary) target.removeAttribute("tabindex");
      }
    };
  }, [trigger]);

  const updateView = useCallback((zoom: (value: number) => number, from?: Point, to?: Point) => {
    const viewport = viewportRef.current;
    const image = imageRef.current;
    if (!viewport || !image) return;
    const rect = viewport.getBoundingClientRect();
    const width = image.offsetWidth;
    const height = image.offsetHeight;
    const original = Math.max(
      1,
      Math.max(image.naturalWidth, image.naturalHeight) / Math.max(1, width, height),
    );
    setOriginalScale(original);
    setView((current) =>
      transformImage(current, zoom, rect, width, height, Math.max(5, original), from, to),
    );
  }, []);
  const fitBounds = useCallback(() => updateView((value) => value), [updateView]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current!;
    const resize = new ResizeObserver(fitBounds);
    resize.observe(viewport);
    resize.observe(imageRef.current!);
    // React's delegated wheel listener is passive. Keep zoom local to this dialog.
    function wheel(event: WheelEvent) {
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      updateView((value) => value - delta * 0.002, { x: event.clientX, y: event.clientY });
    }
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize.disconnect();
      viewport.removeEventListener("wheel", wheel);
    };
  }, [fitBounds, updateView]);
  useLayoutEffect(
    () => gesture?.subscribe((value) => updateView(() => value)),
    [gesture, updateView],
  );

  function toggleZoom(point: Point) {
    updateView((value) => (value > 1 ? 1 : 2), point);
  }
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const points = pointers.current;
    if (event.button !== 0 || points.size >= 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    down.current = points.size
      ? null
      : {
          ...point,
          image: event.currentTarget,
          pointerType: event.pointerType,
          time: event.timeStamp,
        };
    if (points.size || event.pointerType === "mouse") tap.current = null;
    points.set(event.pointerId, point);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const points = pointers.current;
    const previous = points.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    const start = down.current;
    if (start && !withinTapSlop(next.x - start.x, next.y - start.y)) {
      down.current = null;
      tap.current = null;
    }
    const before = pointerPair(points);
    points.set(event.pointerId, next);
    const after = pointerPair(points);
    if (before && after) {
      updateView(
        (value) => (value * after.distance) / before.distance,
        before.center,
        after.center,
      );
    } else {
      // Continue panning immediately with the finger left after a pinch.
      updateView((value) => value, previous, next);
    }
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Ignore lostpointercapture following pointerup and any untracked third finger.
    if (!pointers.current.delete(event.pointerId)) return;
    const start = down.current;
    down.current = null;
    if (event.pointerType === "mouse") return;
    lastTouch.current = event.timeStamp;
    if (
      !start ||
      event.type !== "pointerup" ||
      !withinTapSlop(event.clientX - start.x, event.clientY - start.y)
    ) {
      tap.current = null;
      return;
    }
    if (isImageDoubleTap(tap.current, start)) {
      tap.current = null;
      toggleZoom(start);
    } else tap.current = { ...start, time: event.timeStamp };
  };
  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      aria-label="插图灯箱"
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none flex-col overflow-hidden border-0 bg-[rgba(11,11,12,0.92)] p-0 text-[#ebe6de] open:flex"
      style={{ paddingTop: "var(--ps-safe-top)", paddingBottom: "var(--ps-safe-bottom)" }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex items-center justify-between px-2 py-2 sm:px-4">
        <span className="ps-ui-label min-w-0 truncate text-[13px] opacity-80">
          {alt || "插图预览"}
        </span>
        <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
          <button
            type="button"
            aria-label="缩小"
            disabled={scale <= 1}
            onClick={() => updateView((value) => value - 0.5)}
            className={lightboxControl}
          >
            <Icon name="zoom-out" size={17} />
          </button>
          <button
            type="button"
            aria-label="放大"
            disabled={scale >= Math.max(5, originalScale)}
            onClick={() => updateView((value) => value + 0.5)}
            className={lightboxControl}
          >
            <Icon name="zoom-in" size={17} />
          </button>
          <button
            type="button"
            aria-label="还原尺寸"
            title="还原尺寸（适应窗口）"
            disabled={scale === 1}
            onClick={() => updateView(() => 1)}
            className={`${lightboxControl} ps-ui-label text-[13px]`}
          >
            还原
          </button>
          {originalScale > 1 && (
            <button
              type="button"
              aria-label="原图尺寸"
              title="原图尺寸"
              onClick={() => updateView(() => originalScale)}
              className={`${lightboxControl} ps-ui-label text-[13px]`}
            >
              1:1
            </button>
          )}
          {canSave && (
            <button
              type="button"
              aria-label="保存原图"
              className={lightboxControl}
              onClick={async () => {
                const img = imageRef.current;
                if (isTauriRuntime() && onSavePng && img && img.naturalWidth > 0) {
                  try {
                    const canvas = document.createElement("canvas");
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    const ctx = canvas.getContext("2d");
                    if (ctx) {
                      ctx.drawImage(img, 0, 0);
                      const base64 = canvas.toDataURL("image/png").split(",")[1];
                      if (base64) {
                        const res = await onSavePng("powlshaw-illustration.png", base64);
                        const ok = typeof res === "boolean" ? res : res.saved;
                        if (ok) onNotify?.("已保存插图", "success");
                        return;
                      }
                    }
                  } catch {
                    onNotify?.("保存插图失败，请稍后重试", "error");
                    return;
                  }
                }
                const link = document.createElement("a");
                link.href = src;
                link.download = "powlshaw-illustration.png";
                link.click();
              }}
            >
              <Icon name="download" size={17} />
            </button>
          )}
          <button
            ref={closeRef}
            type="button"
            aria-label="关闭灯箱"
            onClick={onClose}
            className={lightboxControl}
            style={{ borderColor: "#9e9da5" }}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
      </div>
      <div
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={onPointerUp}
        className="flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden"
        onDoubleClick={(event) => {
          // A touch double tap can also synthesize a mouse double click.
          if (event.timeStamp - lastTouch.current < 500) return;
          toggleZoom({ x: event.clientX, y: event.clientY });
        }}
      >
        <img
          ref={imageRef}
          src={src}
          alt={alt || "插图"}
          draggable={false}
          onLoad={fitBounds}
          referrerPolicy="no-referrer"
          className="max-h-full max-w-full flex-none select-none object-contain"
          style={{
            filter: "none",
            mixBlendMode: "normal",
            opacity: 1,
            transform: `translate3d(${x}px, ${y}px, 0) scale(${scale})`,
          }}
        />
      </div>
    </dialog>
  );
}
