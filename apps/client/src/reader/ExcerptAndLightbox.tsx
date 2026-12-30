import {
  clampExcerptQuote,
  excerptCanvasScale,
  excerptMetadata,
  excerptDisplayName,
  safeExcerptText,
  excerptDate,
  excerptPreferenceKey,
  readExcerptPreferences,
  type ExcerptPreferences,
} from "@powlshaw/reader-core";
import { ReaderDisplayName } from "./ReaderDisplayName";
import { getFontCustomScale } from "../lib/local-fonts";
import type { ReadingFontPreset } from "../lib/v3-tokens";
import {
  useCallback,
  useEffect,
  useContext,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent,
} from "react";
import { Icon, SegmentTrack, WarmDialog } from "@/components/primitives";
import { getClientPort, isTauriRuntime, nativePlatform, useBackHandler } from "@/ports/client-port";
import type { PngSaveResult, ReaderHighlightMark, RevocationEvent } from "@/ports/types";

type ExcerptThemeKey = "washi" | "vermilion" | "inkstone" | "celadon";

const EXCERPT_THEMES: readonly {
  readonly key: ExcerptThemeKey;
  readonly label: string;
  readonly bg: string;
  readonly noteBg: string;
  readonly fg: string;
  readonly muted: string;
  readonly accent: string;
  readonly border: string;
}[] = [
  {
    key: "washi",
    label: "素白",
    bg: "#fffefa",
    noteBg: "#f5f3ed",
    fg: "#1e1c19",
    muted: "#64615d",
    accent: "#b2342c",
    border: "rgba(30,28,25,0.14)",
  },
  {
    key: "vermilion",
    label: "暖纸",
    bg: "#fbf3e5",
    noteBg: "#f4e9d7",
    fg: "#201d19",
    muted: "#66615b",
    accent: "#982820",
    border: "rgba(32,29,25,0.16)",
  },
  {
    key: "inkstone",
    label: "墨黑",
    bg: "#1c1a18",
    noteBg: "#292623",
    fg: "#edebea",
    muted: "#9f9d9c",
    accent: "#cc6258",
    border: "rgba(237,235,234,0.16)",
  },
  {
    key: "celadon",
    label: "浅青",
    bg: "#edf6f2",
    noteBg: "#e1efe9",
    fg: "#181f1d",
    muted: "#5e6764",
    accent: "#245a51",
    border: "rgba(36,90,81,0.20)",
  },
];

const KINSOKU_START = new Set("，。！？；：、·）】』」〉》”’".split(""));
const KINSOKU_END = new Set("（【『「〈《“‘".split(""));
const GRAPHEMES =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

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

async function loadCardSerif(text: string) {
  try {
    // Load the unicode-range subsets for the actual text before measuring.
    const [, body, title] = await Promise.all([
      document.fonts.load('400 31px "Zhuque Fangsong"', text).catch(() => []),
      document.fonts.load(`400 34px ${BUNDLED_SERIF}`, text),
      document.fonts.load(`500 24px ${BUNDLED_SERIF}`, text),
      document.fonts.load('500 42px "Newsreader"', "PowlShaw · EX LIBRIS").catch(() => []),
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
    const faces = await document.fonts.load(`400 42px ${target}`, text);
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
        timer = setTimeout(() => resolve([SYSTEM_SERIF, null]), 1200);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const excerptUnavailable = "这段引文暂时无法制作书摘图";
const HIDDEN_TEXT = /\[\/?黑幕\]|data-heimu|ps-block-heimu/iu;

type CardPaper = (typeof EXCERPT_THEMES)[number];

function initialExcerptTheme(): ExcerptThemeKey {
  if (typeof document === "undefined") return "washi";
  // Extra dim can force a night paper independently of the shell preference.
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
            className="size-3 shrink-0 rounded-[5px] border border-[var(--border-control)]"
            style={{ backgroundColor: paper.bg }}
          />
          {paper.label}
        </button>
      ))}
    </SegmentTrack>
  );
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
    byline: [author?.trim(), chapterTitle?.trim()].filter(Boolean).join(" · "),
  };
}

/** Canvas-safe CJK wrapping that keeps punctuation with the preceding phrase. */
export function wrapKinsokuLines(
  text: string,
  measure: (value: string) => number,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  const safeWidth = Math.max(1, maxWidth);
  let parts: string[] = [];
  const flush = () => {
    lines.push(parts.join(""));
    parts = [];
  };
  const chars = GRAPHEMES
    ? Array.from(GRAPHEMES.segment(text.replace(/\r\n?/g, "\n")), (part) => part.segment)
    : Array.from(text.replace(/\r\n?/g, "\n"));
  for (const char of chars) {
    if (char === "\n") {
      flush();
      continue;
    }
    if (!parts.length) {
      parts = [char];
      continue;
    }
    const candidate = `${parts.join("")}${char}`;
    if (measure(candidate) <= safeWidth) {
      parts.push(char);
      continue;
    }

    const previous = parts[parts.length - 1]!;
    if (KINSOKU_START.has(char) || KINSOKU_END.has(previous)) {
      const before = parts.slice(0, -1).join("");
      const carry = previous + char;
      if (before) lines.push(before);
      if (measure(carry) <= safeWidth) {
        parts = [carry];
      } else {
        lines.push(previous);
        parts = [char];
      }
    } else {
      flush();
      parts = [char];
    }
  }
  if (parts.length) lines.push(parts.join(""));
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
type SavePng = (filename: string, base64Png: string) => Promise<PngResult>;

export function resolvePngSave(result: PngResult | undefined, native: boolean) {
  if (typeof result === "object" && "cancelled" in result && result.cancelled) return "cancelled";
  if (result === true || (typeof result === "object" && result.saved)) return "saved";
  // The web adapter returns saved:false. A native dialog can return the same
  // value on dismissal, so a second download is only safe in a browser.
  return native ? "unsaved" : "download";
}

async function saveCardPng(
  filename: string,
  base64: string,
  onSavePng?: SavePng,
  canExport?: () => boolean,
) {
  if (!base64) return "图片生成失败，请重试";
  if (canExport && !canExport()) return "图片未保存";
  const result = await onSavePng?.(filename, base64);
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
  if (action === "save") return saveCardPng(filename, base64, onSavePng, canExport);

  if (action === "share") {
    // Desktop returns shared:false. Keep the original activation for Web Share.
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

const pngButton = "ps-cta ps-cta--quiet ps-cta--compact w-full min-h-[44px]";
const pngPrimaryButton = "ps-cta ps-cta--compact w-full min-h-[44px]";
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

  // Encode before the tap so browser share and clipboard calls keep user activation.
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
    <div className="reader-export-actions sticky bottom-0 z-10 -mx-5 mt-4 border-t border-[var(--border-hair)] bg-[var(--bg-sheet)] px-5 pt-3 pb-[var(--ps-safe-bottom)]">
      <div
        role="status"
        className="ps-ui-label empty:hidden mb-2 min-h-5 text-[13px] text-[var(--ink-secondary)]"
      >
        {message ||
          (!png ? "正在生成图片…" : png.fontFallback ? "阅读字体不可用，已使用默认字体" : "")}
      </div>
      <div className={`grid gap-2 ${kind === "excerpt" ? "grid-cols-3" : "grid-cols-2"}`}>
        <button
          type="button"
          className={pngPrimaryButton}
          disabled={disabled}
          onClick={() => void run("share")}
        >
          分享图片
        </button>
        {kind === "excerpt" && (
          <button
            type="button"
            className={pngButton}
            disabled={disabled}
            onClick={() => void run("copy")}
          >
            复制图片
          </button>
        )}
        <button
          type="button"
          className={pngButton}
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

export interface ExcerptCardModalProps extends CardPngProps {
  readonly activeFont?: ReadingFontPreset;
  readonly quote: string;
  readonly source?: ExcerptSourceAccess;
  readonly note?: string;
  readonly privateNote?: boolean;
  readonly personalNote?: boolean;
  readonly noteAuthor?: string;
  readonly author?: string;
  readonly chapterTitle?: string;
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
        props.quote,
        props.bookTitle,
        props.author,
        props.chapterTitle,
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
  // The global notes sheet supplies a mark without the reader's origin.
  const verify =
    source.visibility === "circle" ||
    (source.visibility === "public" && !source.bookId && !!bookId && isTauriRuntime());
  if (!verify) return <ReadyExcerpt {...props} />;
  return <CheckedExcerpt {...props} bookId={bookId ?? ""} />;
}

function CheckedExcerpt({ bookId, ...props }: PreviewProps & { bookId: string }) {
  const { bookKey, bookSlug, bookScope, visibility } = props.source;
  const [access, setAccess] = useState<ShareScope | "local" | "denied">();
  useLayoutEffect(() => {
    // Each opening owns a single generation across theme and note changes.
    // A restore, account switch or remount cannot revive an old PNG.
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
      if (book?.origin === "local" && visibility !== "circle") return setAccess("local");
      if (book?.origin !== "coreading") return deny();
      // A downloaded book belongs to its mounted account partition. The network
      // token may have expired, but changing partitions must invalidate the PNG.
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
  }, [bookId, bookKey, bookSlug, bookScope, visibility]);

  if (!access || access === "denied") {
    return (
      <WarmDialog open onClose={props.onClose} title="书摘图">
        <p role="status">{access === "denied" ? excerptUnavailable : "正在检查书目…"}</p>
      </WarmDialog>
    );
  }
  return <ReadyExcerpt {...props} {...(access !== "local" && { scope: access })} />;
}

function ReadyExcerpt(props: PreviewProps & { scope?: ShareScope }) {
  const { source, note: permittedNote, bookTitle, author, chapterTitle, activeFont } = props;
  const {
    text: quote,
    truncated,
    limit,
  } = useMemo(() => clampExcerptQuote(props.quote), [props.quote]);
  const readerDisplayName = useContext(ReaderDisplayName);
  const [theme, setTheme] = useState(initialCardPaper);
  const [options, setOptions] = useState(() => {
    try {
      return readExcerptPreferences(localStorage.getItem(excerptPreferenceKey));
    } catch {
      return readExcerptPreferences(null);
    }
  });
  function change(key: keyof ExcerptPreferences, value: boolean) {
    setOptions((current) => ({ ...current, [key]: value }));
  }
  useEffect(() => {
    try {
      localStorage.setItem(excerptPreferenceKey, JSON.stringify(options));
    } catch {
      /* Session only. */
    }
  }, [options]);
  const [dateLabel] = useState(() => excerptDate());
  const {
    source: attribution,
    chapter,
    signature,
  } = excerptMetadata({
    ...options,
    readerDisplayName,
    dateLabel,
    sourceTitle: bookTitle,
    sourceAuthor: author,
    chapterTitle,
  });
  const [consent, setConsent] = useState(false);
  const [thought, setThought] = useState("");
  const attach = props.privateNote ? consent : options.includeNote;
  const attached = attach ? permittedNote : "";
  const name = excerptDisplayName(props.noteAuthor);
  const label = attached
    ? props.personalNote
      ? "笔记"
      : name
        ? "批注 · @" + name
        : "批注"
    : "想法";
  const idea = safeExcerptText(thought);
  const note = [attached, idea && attached ? "我的想法 · " + idea : idea]
    .filter(Boolean)
    .join("\n\n");
  const indent = options.firstLineIndent;
  const follow = options.followReadingFont ? activeFont : undefined;
  const draw = useCallback(
    (canvas: HTMLCanvasElement, serif: string, readingFamily?: string | null) => {
      const width = 1080;
      const margin = 96;
      const contentW = width - margin * 2;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error();
      const measure = (text: string) => ctx.measureText(text).width;
      const size = Math.round(
        (quote.length > 240 ? 36 : 42) *
          (readingFamily && follow ? follow.opticalScale * getFontCustomScale(follow.key) : 1),
      );
      const lineHeight = Math.round(size * 1.8);
      const bodyFont = `400 ${size}px ${readingFamily ? readingFamily + ", " : ""}${serif}`;
      ctx.font = bodyFont;
      const prose = indent ? quote.trim().replace(/^[^\S\r\n]*(?=\S)/gmu, "　　") : quote.trim();
      const lines = wrapKinsokuLines(prose, measure, contentW);
      const marginalia =
        getComputedStyle(document.documentElement).getPropertyValue("--font-marginalia").trim() ||
        '"Zhuque Fangsong", "FangSong"';
      const noteFont = `400 34px ${marginalia}, ${serif}`;
      ctx.font = noteFont;
      const noteLines = note ? wrapKinsokuLines(note, measure, contentW - 68) : [];
      const noteHeight = noteLines.length ? 104 + noteLines.length * 52 : 0;
      const titleFont = `500 32px ${serif}`;
      ctx.font = titleFont;
      const titleLines = attribution ? wrapKinsokuLines(attribution, measure, contentW) : [];
      const detailFont = "500 27px sans-serif";
      ctx.font = detailFont;
      const chapterLines = chapter ? wrapKinsokuLines(chapter, measure, contentW) : [];
      const footerH =
        (titleLines.length || chapterLines.length ? 88 : 0) +
        titleLines.length * 52 +
        chapterLines.length * 44 +
        88;
      const bodyH = lines.length * lineHeight;
      const height = 172 + bodyH + (noteHeight ? noteHeight + 44 : 0) + footerH + 80;
      const scale = excerptCanvasScale(width, height, window.devicePixelRatio || 1);
      canvas.width = Math.floor(width * scale);
      canvas.height = Math.floor(height * scale);
      ctx.scale(scale, scale);
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = theme.border;
      ctx.fillRect(margin, 82, contentW, 2);
      ctx.fillRect(margin, 90, contentW, 1);
      ctx.fillStyle = theme.accent;
      ctx.fillRect(margin, 78, 48, 16);
      ctx.textBaseline = "middle";
      let y = 172;
      function block(rows: string[], font: string, color: string, step: number, x = margin) {
        if (!ctx) return;
        ctx.fillStyle = color;
        ctx.font = font;
        for (const row of rows) {
          ctx.fillText(row, x, y + step / 2);
          y += step;
        }
      }
      block(lines, bodyFont, theme.fg, lineHeight);
      if (noteHeight) {
        y += 44;
        ctx.fillStyle = theme.noteBg;
        ctx.fillRect(margin, y, contentW, noteHeight);
        ctx.fillStyle = theme.accent;
        ctx.fillRect(margin, y, contentW, 2);
        ctx.font = detailFont;
        ctx.fillStyle = theme.muted;
        ctx.fillText(label, margin + 34, y + 42, contentW - 68);
        y += 76;
        block(noteLines, noteFont, theme.fg, 52, margin + 34);
        y += 28;
      }
      if (titleLines.length || chapterLines.length) {
        ctx.fillStyle = theme.border;
        ctx.fillRect(margin, y + 48, contentW, 2);
        y += 88;
        block(titleLines, titleFont, theme.fg, 52);
        block(chapterLines, detailFont, theme.muted, 44);
      }
      {
        ctx.fillStyle = theme.muted;
        ctx.font = detailFont;
        ctx.fillText(signature, margin, y + 68, contentW - 200);
        ctx.textAlign = "right";
        ctx.font = '500 30px "Newsreader", Georgia, serif';
        ctx.fillText("PowlShaw", width - margin, y + 68);
      }
      return null;
    },
    [quote, note, label, theme, attribution, chapter, signature, indent, follow],
  );
  const { actions, busy, close, png } = useCardPng(
    "excerpt",
    { ...props, bookTitle: options.includeSource ? bookTitle : "书摘图" },
    draw,
    [quote, note, label, attribution, chapter, signature].join(""),
    props.scope,
    () => {
      const access = { ...source, quote: props.quote };
      return validateExcerptSource(access) === null && (!attached || access.canShareNote === true);
    },
    follow,
  );
  const switches: [keyof ExcerptPreferences, string, boolean][] = [
    ["includeReader", "ID", !!readerDisplayName],
    ["includeDate", "时间", true],
    ["includeChapter", "章节", !!chapterTitle?.trim()],
    ["includeSource", "出处", !!(bookTitle.trim() || author?.trim())],
    ["includeNote", props.personalNote ? "笔记" : "批注", !!permittedNote],
    ["firstLineIndent", "首行缩进", true],
  ];
  const [editingThought, setEditingThought] = useState(false);
  const privacyId = useId();
  const fontLabel = activeFont && options.followReadingFont ? "跟随阅读" : "默认宋体";
  const summary = [
    fontLabel,
    attached && (props.personalNote ? "笔记" : "批注"),
    idea && "想法",
    attribution && "出处",
    options.includeDate && "时间",
    chapter && "章节",
    options.includeReader && readerDisplayName && "ID",
    options.firstLineIndent && "首行缩进",
  ]
    .filter(Boolean)
    .slice(0, 3)
    .join(" · ");
  const toggle = "ps-choice min-h-[44px] min-w-[44px] gap-1 px-2 disabled:cursor-wait";
  return (
    <WarmDialog open onClose={close} title="书摘图" widthClass="w-[min(864px,calc(100vw-24px))]">
      {truncated && (
        <p role="status" className="ps-ui-label">
          引文较长，书摘图已缩至 {limit} 字以内，原文不变。
        </p>
      )}
      <div className="flex max-h-[max(320px,calc(100dvh-240px))] min-w-0 flex-col gap-3 lg:grid lg:h-[min(58dvh,520px)] lg:grid-cols-[minmax(0,1fr)_minmax(0,38%)] lg:items-center lg:gap-6">
        <div className="min-h-24 min-w-0 overflow-y-auto overscroll-contain border border-[var(--border-hair)] bg-[var(--bg-whisper)] lg:max-h-full">
          {png && (
            <img
              className="block h-auto w-full"
              src={`data:image/png;base64,${png.base64}`}
              alt={quote}
            />
          )}
        </div>
        <div className="min-w-0 shrink-0 font-[family-name:var(--font-ui)] text-[13px] font-medium text-[var(--ink-primary)] lg:max-h-full lg:overflow-y-auto lg:overscroll-contain">
          <CardPaperSelector theme={theme} onChange={setTheme} busy={busy} />
          <details className="group mt-3 border-t border-[var(--border-hair)]">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
              <span className="shrink-0 text-[14px]">版式与内容</span>
              <span className="ml-auto truncate text-[12px] text-[var(--ink-muted)]">
                {summary}
              </span>
              <Icon
                name="chevron-down"
                size={14}
                className="shrink-0 text-[var(--ink-muted)] group-open:rotate-180"
              />
            </summary>
            <div className="max-h-[max(180px,calc(100dvh-480px))] overflow-y-auto overscroll-contain lg:max-h-none lg:overflow-visible">
              {activeFont && (
                <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-hair)]">
                  <SegmentTrack
                    role="group"
                    aria-label="字体"
                    className="flex-1 basis-36"
                    count={2}
                    index={Number(options.followReadingFont)}
                  >
                    {[false, true].map((value) => (
                      <button
                        key={String(value)}
                        type="button"
                        className={toggle}
                        disabled={busy}
                        aria-pressed={options.followReadingFont === value}
                        onClick={() => change("followReadingFont", value)}
                      >
                        {value ? "跟随阅读" : "默认宋体"}
                      </button>
                    ))}
                  </SegmentTrack>
                  <span
                    className="truncate text-[12px] text-[var(--ink-muted)]"
                    title={activeFont.label}
                  >
                    {activeFont.label}
                  </span>
                </div>
              )}
              <div
                className="flex flex-wrap items-center gap-x-3 py-1"
                role="group"
                aria-label="显示选项"
              >
                {switches.map(([key, label, visible]) => {
                  if (!visible) return null;
                  const isPrivate = key === "includeNote" && props.privateNote;
                  const checked = key === "includeNote" ? attach : options[key];
                  const button = (
                    <button
                      key={key}
                      type="button"
                      className={toggle}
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
                    <div key={key} className="flex w-full items-center gap-3">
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
              <div className="border-t border-[var(--border-hair)]">
                {editingThought ? (
                  <textarea
                    rows={2}
                    maxLength={140}
                    className="mt-2 block min-h-[44px] w-full resize-none rounded-none border border-[var(--border-control)] bg-transparent p-2 text-[16px] lg:text-[14px]"
                    disabled={busy}
                    placeholder="补充一句想法…"
                    aria-label="补充一句想法"
                    value={thought}
                    onChange={(e) => setThought(e.target.value)}
                    autoFocus
                  />
                ) : (
                  <button
                    type="button"
                    className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:cursor-wait"
                    disabled={busy}
                    onClick={() => setEditingThought(true)}
                  >
                    <Icon name="plus" size={15} />
                    补充一句想法
                  </button>
                )}
                {thought.trim() && !idea && <p role="status">黑幕内容不会写入图片</p>}
              </div>
            </div>
          </details>
        </div>
      </div>
      {actions}
    </WarmDialog>
  );
}

// The same silhouette as apps/web/public/brand-mark.svg and the launcher icon,
// positioned in the 1080 × 1440 print grid.
// Paper strokes knock the bird out of the crescent before the ink is laid down.
const SUN_BIRD =
  "M375 195.8C415.6 211.5 455.5 202.2 494.6 208.6C525.3 213.6 546.6 229.3 560.9 249.2C576.5 231.4 590.8 220.7 602.1 215.1C592.2 211.5 582.2 208.6 573 205.1C599.3 200.1 620.7 191.6 639.2 192.3C658.4 193 675.5 201.5 689.7 211.5C668.4 211.5 653.4 223.6 642.7 248.5C627.1 286.3 609.3 330.4 569.4 358.9C543.1 377.4 513.9 386.6 486.8 395.9C474 410.1 458.3 425.8 437.7 434.3C445.5 420.8 454.8 407.3 466.2 395.9C446.9 411.6 427.7 427.9 408.5 434.3C424.1 413 443.4 393.1 466.9 376.7C496.8 356 524.5 334.7 531.7 316.9C536.6 305.5 532.4 294.8 517.4 289.1C488.9 278.4 452.6 275.6 419.9 273.4C404.2 272 394.2 264.9 388.5 252.8C409.2 254.9 429.8 252.1 447.6 246.4C412.8 242.1 387.8 223.6 375 195.8Z";
const SUN_BIRD_WING =
  "M472.6 157.4C516.7 169.5 550.9 195.8 565.8 232.9C548.7 213.6 525.3 201.5 494.6 198C488.2 197.3 483.2 197.3 478.3 197.3C471.1 183.7 469.7 170.2 472.6 157.4Z";
const CRESCENT = "M604.4 158.4A148 148 0 1 1 415.8 347A136 136 0 1 0 604.4 158.4Z";

function bookplatePaths(theme: CardPaper) {
  return [
    {
      d: "M56 56H1024V1384H56Z M440 1168H640",
      stroke: theme.muted,
      strokeWidth: 2,
    },
    { d: CRESCENT, fill: theme.key === "inkstone" ? "#cc6258" : "#b2342c" },
    { d: SUN_BIRD, stroke: theme.bg, strokeWidth: 11.4 },
    { d: SUN_BIRD_WING, stroke: theme.bg, strokeWidth: 20 },
    { d: SUN_BIRD + SUN_BIRD_WING, fill: theme.fg },
  ];
}

interface BookplateLine {
  text: string;
  y: number;
  font: string;
  ink: "fg" | "muted";
}

function bookplateLines(
  ctx: CanvasRenderingContext2D,
  serif: string,
  bookTitle: string,
  author: string,
  reflection: string,
  footer: string,
) {
  const lines: BookplateLine[] = [];
  let height = 0;
  const addBlock = (
    text: string,
    size: number,
    limit: number,
    gap: number,
    ink: BookplateLine["ink"],
  ) => {
    if (!text.trim()) return;
    const font = `${ink === "fg" ? 500 : 400} ${size}px ${serif}`;
    ctx.font = font;
    // Reserve space for an ellipsis even on a full last line.
    const wrapped = wrapKinsokuLines(text.trim(), (value) => ctx.measureText(value).width, 800);
    if (lines.length) height += gap;
    for (const [index, line] of wrapped.slice(0, limit).entries()) {
      const truncated = index === limit - 1 && wrapped.length > limit;
      lines.push({ text: truncated ? `${line}…` : line, font, ink, y: height + size });
      height += Math.round(size * 1.3);
    }
  };
  addBlock(bookTitle, 64, 3, 0, "fg");
  addBlock(author, 42, 2, 18, "muted");
  addBlock(reflection, 40, 3, 32, "muted");
  for (const line of lines) line.y += 850 - height / 2;
  lines.unshift({
    text: "POWLSHAW · EX LIBRIS",
    y: 532,
    font: '500 42px "Newsreader", Georgia, serif',
    ink: "fg",
  });
  lines.push({ text: footer, y: 1264, font: "500 40px sans-serif", ink: "muted" });
  return lines;
}

function bookplateDuration(seconds: number) {
  if (seconds <= 0) return "阅读完成";
  if (seconds < 60) return "不到1分钟";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}小时${minutes}分` : `${minutes}分钟`;
}

export interface FinisBookplateModalProps extends CardPngProps {
  readonly author: string;
  readonly durationSeconds?: number;
  readonly completedAt?: string;
  readonly reflection?: string;
}

export function FinisBookplateModal(props: FinisBookplateModalProps) {
  return props.open ? <FinisBookplate {...props} /> : null;
}

function FinisBookplate(props: FinisBookplateModalProps) {
  const { bookTitle, author, durationSeconds = 0, completedAt, reflection = "" } = props;
  const [theme, setTheme] = useState(initialCardPaper);
  const paths = useMemo(() => bookplatePaths(theme), [theme]);
  const [lines, setLines] = useState<BookplateLine[]>([]);
  const date = (completedAt ? new Date(completedAt) : new Date()).toLocaleDateString("zh-CN");
  const footer = `${bookplateDuration(durationSeconds)} · ${date}`;
  const draw = useCallback(
    (canvas: HTMLCanvasElement, serif: string) => {
      canvas.width = 1080;
      canvas.height = 1440;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas-context");
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.lineJoin = "round";
      for (const { d, fill, stroke, strokeWidth } of paths) {
        const path = new Path2D(d);
        if (stroke !== undefined) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = strokeWidth;
          ctx.stroke(path);
        } else {
          ctx.fillStyle = fill;
          ctx.fill(path);
        }
      }
      // Measure only after the export fonts load. SVG uses the very same baselines and breaks.
      const measured = bookplateLines(ctx, serif, bookTitle, author, reflection, footer);
      ctx.textAlign = "center";
      for (const line of measured) {
        ctx.font = line.font;
        ctx.fillStyle = theme[line.ink];
        ctx.fillText(line.text, 540, line.y);
      }
      setLines(measured);
      return null;
    },
    [theme, paths, bookTitle, author, reflection, footer],
  );
  const { actions, busy, close } = useCardPng(
    "finis",
    props,
    draw,
    [bookTitle, author, reflection, footer].join(""),
  );
  return (
    <WarmDialog
      open
      onClose={close}
      title="读完藏书票"
      subtitle="竖版 3:4 · 1080 × 1440"
      widthClass="w-[min(460px,calc(100vw-24px))]"
    >
      <div className="flex flex-col gap-4">
        <svg
          role="img"
          aria-label={lines.map((line) => line.text).join(" ") || bookTitle}
          viewBox="0 0 1080 1440"
          className="reader-bookplate mx-auto block aspect-[3/4] w-full max-w-[clamp(260px,46dvh,336px)] rounded-[5px]"
          style={{ backgroundColor: theme.bg }}
        >
          {paths.map(({ d, fill, stroke, strokeWidth }) => (
            <path
              key={d}
              d={d}
              fill={fill ?? "none"}
              stroke={stroke}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
          ))}
          {lines.map((line, index) => (
            <text
              key={index}
              x={540}
              y={line.y}
              textAnchor="middle"
              fill={theme[line.ink]}
              style={{ font: line.font, whiteSpace: "pre" }}
            >
              {line.text}
            </text>
          ))}
        </svg>
        <CardPaperSelector theme={theme} onChange={setTheme} busy={busy} />
        {actions}
      </div>
    </WarmDialog>
  );
}

export function ImageLightbox({
  src,
  alt,
  initialScale = 1,
  gesture,
  onClose,
}: Readonly<{
  src: string | null;
  alt?: string;
  initialScale?: number;
  gesture?: import("./ReaderNavigation").ImagePinch;
  onClose: () => void;
}>) {
  const [scale, setScale] = useState(initialScale);
  useLayoutEffect(() => gesture?.subscribe(setScale), [gesture]);
  const tap = useRef<{ x: number; y: number; time: number } | null>(null);
  const down = useRef<{ x: number; y: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    ox: number;
    oy: number;
  } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  useBackHandler(Boolean(src), onClose);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!src || !dialog) return;
    const root = dialog.closest(".ps-reader-root");
    const opener = document.activeElement;
    const fallback = root?.querySelector<HTMLElement>(".reader-stage");
    dialog.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      const target =
        opener instanceof HTMLElement && opener.isConnected && root?.contains(opener)
          ? opener
          : fallback;
      target?.focus({ preventScroll: true });
    };
  }, [src]);
  useLayoutEffect(() => {
    if (!src) {
      pointers.current.clear();
      pinch.current = null;
      setScale(1);
      setOffset({ x: 0, y: 0 });
      dragRef.current = null;
    }
  }, [src]);
  if (!src) return null;
  const clampOffset = (value: { x: number; y: number }, nextScale: number) => {
    const viewport = viewportRef.current;
    const image = imageRef.current;
    if (!viewport || !image) return value;
    const imageWidth =
      image.offsetWidth || image.getBoundingClientRect().width / Math.max(scale, 1);
    const imageHeight =
      image.offsetHeight || image.getBoundingClientRect().height / Math.max(scale, 1);
    const maxX = Math.max(0, (imageWidth * nextScale - viewport.clientWidth) / 2);
    const maxY = Math.max(0, (imageHeight * nextScale - viewport.clientHeight) / 2);
    return {
      x: Math.min(maxX, Math.max(-maxX, value.x)),
      y: Math.min(maxY, Math.max(-maxY, value.y)),
    };
  };
  const updateScale = (next: number) => {
    const clamped = Math.max(1, Math.min(5, Number(next.toFixed(2))));
    setScale(clamped);
    if (clamped === 1) {
      setOffset({ x: 0, y: 0 });
      dragRef.current = null;
    } else setOffset((value) => clampOffset(value, clamped));
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    updateScale(scale - event.deltaY * 0.002);
  };
  function distance() {
    const [a, b] = pointers.current.values();
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    down.current = pointers.current.size ? null : { x: event.clientX, y: event.clientY };
    if (!down.current) tap.current = null;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2) {
      dragRef.current = null;
      pinch.current = { distance: Math.max(1, distance()), scale };
      return;
    }
    if (scale <= 1) return;
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      ox: offset.x,
      oy: offset.y,
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch.current) {
      updateScale((pinch.current.scale * distance()) / pinch.current.distance);
      return;
    }
    const start = dragRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    setOffset(
      clampOffset(
        { x: start.ox + event.clientX - start.x, y: start.oy + event.clientY - start.y },
        scale,
      ),
    );
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (
      down.current &&
      event.type === "pointerup" &&
      event.pointerType !== "mouse" &&
      Math.hypot(event.clientX - down.current.x, event.clientY - down.current.y) < 12
    ) {
      const last = tap.current;
      if (
        last &&
        event.timeStamp - last.time < 300 &&
        Math.hypot(last.x - event.clientX, last.y - event.clientY) < 24
      ) {
        tap.current = null;
        onClose();
      } else tap.current = { x: event.clientX, y: event.clientY, time: event.timeStamp };
    }
    down.current = null;
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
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
      <div className="flex items-center justify-between px-4 py-3">
        <span className="ps-ui-label truncate text-[13px] opacity-80">{alt || "插图预览"}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label="缩小"
            disabled={scale <= 1}
            onClick={() => updateScale(scale - 0.5)}
            className={lightboxControl}
          >
            <Icon name="zoom-out" size={17} />
          </button>
          <button
            type="button"
            aria-label="放大"
            disabled={scale >= 5}
            onClick={() => updateScale(scale + 0.5)}
            className={lightboxControl}
          >
            <Icon name="zoom-in" size={17} />
          </button>
          <a
            href={src}
            download="powlshaw-illustration.png"
            aria-label="保存原图"
            className={lightboxControl}
          >
            <Icon name="download" size={17} />
          </a>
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
        className="flex flex-1 touch-none items-center justify-center overflow-hidden p-4"
        onWheel={onWheel}
        onDoubleClick={onClose}
      >
        <img
          ref={imageRef}
          src={src}
          alt={alt || "插图"}
          draggable={false}
          onLoad={() => setOffset((value) => clampOffset(value, scale))}
          className="max-h-full max-w-full select-none object-contain"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
          }}
        />
      </div>
    </dialog>
  );
}
