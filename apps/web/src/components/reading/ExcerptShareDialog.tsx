"use client";

import {
  excerptDisplayName,
  safeExcerptText,
  excerptPreferenceKey,
  readExcerptPreferences,
  type ExcerptPreferences,
} from "@powlshaw/reader-core";
import { useAuthCookie, useAccountScope } from "@/lib/ui/auth-cookie";
import {
  useId,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ArictiaButton } from "@/components/primitives/ArictiaButton";
import { Icon, PaperDialog, StatusNotice } from "@/components/primitives";
import { formatSiteCopy } from "@/config/site-copy";
import { useAppearanceState } from "@/lib/ui/appearance";
import { useExtraCopy, useSiteCopy } from "@/lib/ui/site-copy-context";
import {
  canvasToPngBlob,
  EXCERPT_CARD_PALETTES,
  excerptFontReady,
  clampExcerptText,
  drawExcerptCardSync,
  ensureExcerptFontsReady,
  exportExcerptCardPngBlob,
  type ExcerptCardInput,
  type ExcerptCardStyle,
} from "@/lib/ui/excerpt-card-export";
import {
  extractCustomFontId,
  isBuiltinReadingFont,
  listCustomReadingFonts,
} from "@/lib/ui/reading-fonts";
import {
  copyImageBlobToClipboard,
  isCapacitorNative,
  shareOrSaveImageBlob,
} from "@/lib/ui/native-bridge";

const emptySubscribe = () => () => {};
const getIsNativeClient = () => isCapacitorNative();
const getIsNativeServer = () => false;
const getIsCoarseClient = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;
const getIsCoarseServer = () => false;

export interface ExcerptShareSeed {
  readonly quoteText: string;
  readonly privateNote?: boolean;
  readonly bookSlug?: string;
  readonly noteText?: string | null;
  readonly noteAuthor?: string | null;
  readonly sourceTitle: string;
  readonly sourceAuthor: string;
  readonly chapterTitle?: string | null;
  readonly sourceKind: "reading_book" | "work";
  readonly brandLabel?: string | null;
  readonly publicUrlLabel?: string | null;
  readonly dateLabel?: string | null;
}

export interface ExcerptShareDialogProps {
  readonly seed: ExcerptShareSeed | null;
  readonly onClose: () => void;
}

const STYLE_OPTIONS: ReadonlyArray<{
  readonly id: ExcerptCardStyle;
  readonly labelKey:
    | "shareCardStyleWashi"
    | "shareCardStyleVermilion"
    | "shareCardStyleInkstone"
    | "shareCardStyleCeladon";
}> = [
  { id: "washi", labelKey: "shareCardStyleWashi" },
  { id: "vermilion", labelKey: "shareCardStyleVermilion" },
  { id: "inkstone", labelKey: "shareCardStyleInkstone" },
  { id: "celadon", labelKey: "shareCardStyleCeladon" },
];

async function bookAvailable(slug: string) {
  try {
    return (
      (
        await fetch("/api/reading/" + encodeURIComponent(slug) + "/workbench", {
          method: "HEAD",
          cache: "no-store",
          credentials: "same-origin",
          redirect: "error",
        })
      ).status === 204
    );
  } catch {
    return false;
  }
}

/** PowlShaw excerpt editor.
 * - Renders live 2× DPR Canvas 2D card and exposes a real `<img>` preview (enabling native mobile
 *   long-press copy/share) plus an in-memory PNG Blob for synchronous-gesture clipboard copy.
 * - Uses native Android `FileProvider` `ClipData` / iOS `UIPasteboard` inside Capacitor APP so
 *   pasting directly into mobile QQ / WeChat works reliably.
 */
export function ExcerptShareDialog({ seed, onClose }: Readonly<ExcerptShareDialogProps>) {
  return seed ? <CheckedExcerpt seed={seed} onClose={onClose} /> : null;
}

function CheckedExcerpt({ seed, onClose }: { seed: ExcerptShareSeed; onClose: () => void }) {
  const loggedIn = useAuthCookie();
  const scope = useAccountScope();
  const p5 = useExtraCopy("p5").reading;
  const [owner] = useState(() => ({ scope, loggedIn }));
  const [checked, setChecked] = useState<{ seed: ExcerptShareSeed; ok: boolean } | null>(null);
  useEffect(() => {
    if (!seed?.bookSlug) return;
    let stale = false;
    void bookAvailable(seed.bookSlug).then((ok) => {
      if (!stale) setChecked({ seed, ok });
    });
    return () => {
      stale = true;
    };
  }, [seed, scope]);
  const pending = seed.bookSlug && checked?.seed !== seed;
  if (
    !safeExcerptText(seed.quoteText) ||
    pending ||
    (seed.bookSlug && !checked?.ok) ||
    (seed.privateNote && (!loggedIn || scope !== owner.scope || !owner.loggedIn))
  ) {
    return (
      <PaperDialog open onClose={onClose} title={p5.shareCardDialogTitle}>
        <p role="status">{pending ? p5.shareCardChecking : p5.shareCardUnavailable}</p>
      </PaperDialog>
    );
  }
  return (
    <ExcerptEditor
      key={JSON.stringify([
        loggedIn,
        scope,
        seed.privateNote,
        seed.noteText,
        seed.quoteText,
        seed.noteAuthor,
      ])}
      seed={seed}
      onClose={onClose}
      loggedIn={loggedIn}
    />
  );
}

function ExcerptEditor({
  seed,
  onClose,
  loggedIn,
}: {
  seed: ExcerptShareSeed;
  onClose: () => void;
  loggedIn: boolean;
}) {
  const [readerDisplayName, setReaderDisplayName] = useState("");
  useEffect(() => {
    if (!loggedIn) return;
    const request = new AbortController();
    void fetch("/api/profile", {
      credentials: "same-origin",
      cache: "no-store",
      signal: request.signal,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const { profile } = await res.json();
        if (!request.signal.aborted && typeof profile?.nickname === "string")
          setReaderDisplayName(excerptDisplayName(profile.nickname));
      })
      .catch(() => {
        /* Offline and unpublished profiles have no signature. */
      });
    return () => request.abort();
  }, [loggedIn]);
  const p5 = useExtraCopy("p5").reading;
  const brandLabel = useSiteCopy().prologue.brandLatin;
  const mobileAppCopy = useExtraCopy("mobileApp");
  const readingPaperCopy = useExtraCopy("readingPaper");
  const { readingFont } = useAppearanceState();
  const isNative = useSyncExternalStore(emptySubscribe, getIsNativeClient, getIsNativeServer);
  const isCoarsePointer = useSyncExternalStore(
    emptySubscribe,
    getIsCoarseClient,
    getIsCoarseServer,
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cachedBlobRef = useRef<{ readonly seq: number; readonly blob: Blob } | null>(null);
  const renderSeqRef = useRef<number>(0);
  const previewUrlRef = useRef<string | null>(null);
  const lastStatusTextRef = useRef<string>("");
  const copyFeedbackTimerRef = useRef<number | null>(null);

  const [style, setStyle] = useState<ExcerptCardStyle>("washi");
  const [options, setOptions] = useState(() => {
    try {
      return readExcerptPreferences(localStorage.getItem(excerptPreferenceKey));
    } catch {
      return readExcerptPreferences(null);
    }
  });
  const [fallbackKey, setFallbackKey] = useState("");
  function change(key: keyof ExcerptPreferences, value: boolean) {
    setOptions((current) => ({ ...current, [key]: value }));
    setStatusMessage(null);
    setCopiedTick(false);
  }
  useEffect(() => {
    try {
      localStorage.setItem(excerptPreferenceKey, JSON.stringify(options));
    } catch {
      /* Session only. */
    }
  }, [options]);
  const [customFontMeta, setCustomFontMeta] = useState<{
    readonly id: string;
    readonly label: string;
  } | null>(null);
  const [previewState, setPreviewState] = useState<{
    readonly key: string;
    readonly url: string;
  } | null>(null);
  const [fontLoadingKey, setFontLoadingKey] = useState<string | null>(null);
  const [exporting, setExporting] = useState<boolean>(false);
  const [copiedTick, setCopiedTick] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{
    readonly variant: "success" | "info" | "error";
    readonly text: string;
  } | null>(null);

  const [consent, setConsent] = useState(false);
  const [thought, setThought] = useState("");
  const hasNote = !!safeExcerptText(seed.noteText);
  const attach = hasNote && (seed.privateNote ? consent : options.includeNote);
  const idea = safeExcerptText(thought);
  const noteText = [
    attach ? seed.noteText : null,
    idea && attach ? p5.shareCardThoughtLabel + " · " + idea : idea,
  ]
    .filter(Boolean)
    .join("\n\n");
  const noteAuthor = attach ? excerptDisplayName(seed.noteAuthor) : "";
  const noteLabel = attach
    ? p5.shareCardNoteTag + (noteAuthor ? " · @" + noteAuthor : "")
    : p5.shareCardThoughtLabel;
  const hasChapter = Boolean(seed.chapterTitle?.trim());
  const hasPublicUrl = Boolean(
    seed.sourceKind === "work" && seed.publicUrlLabel && seed.publicUrlLabel.trim().length > 0,
  );
  const clamped = clampExcerptText(seed.quoteText, seed.sourceKind);
  const customFontId = extractCustomFontId(readingFont);
  const payload: ExcerptCardInput = useMemo(
    () => ({
      ...seed,
      ...options,
      brandLabel: seed.brandLabel ?? brandLabel,
      noteText,
      noteAuthor,
      noteLabel,
      style,
      readingFont,
      readerDisplayName,
      includeReader: !!readerDisplayName && options.includeReader,
      includeNote: !!noteText,
      includeChapter: hasChapter && options.includeChapter,
      includePublicUrl: hasPublicUrl && options.includePublicUrl,
    }),
    [
      seed,
      brandLabel,
      options,
      style,
      readingFont,
      readerDisplayName,
      noteText,
      noteAuthor,
      noteLabel,
      hasChapter,
      hasPublicUrl,
    ],
  );
  const renderKey = JSON.stringify(payload);
  const previewUrl = previewState?.key === renderKey ? previewState.url : null;
  const previewReady = Boolean(previewUrl);
  const fontLoading = fontLoadingKey === renderKey;

  useEffect(() => {
    if (!customFontId) return;
    let active = true;
    void listCustomReadingFonts(readingPaperCopy.readingFontCustomSectionTitle).then((list) => {
      if (!active) return;
      const found = list.find((item) => item.id === customFontId);
      setCustomFontMeta({
        id: customFontId,
        label: found?.label ?? readingPaperCopy.readingFontCustomSectionTitle,
      });
    });
    return () => {
      active = false;
    };
  }, [customFontId, readingPaperCopy.readingFontCustomSectionTitle]);

  const activeReadingFontLabel = customFontId
    ? customFontMeta?.id === customFontId
      ? customFontMeta.label
      : readingPaperCopy.readingFontCustomSectionTitle
    : isBuiltinReadingFont(readingFont)
      ? readingPaperCopy.readingFontLabels[readingFont]
      : readingPaperCopy.readingFontLabels.default;

  const announceStatus = (variant: "success" | "info" | "error", rawText: string) => {
    // Append NBSP when repeating identical status text so VoiceOver re-announces (`modern-web-guidance`).
    const text = rawText === lastStatusTextRef.current ? `${rawText}\u00A0` : rawText;
    lastStatusTextRef.current = text;
    setStatusMessage({ variant, text });
  };

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  // Phase 1 (synchronous before paint): immediately repaint the visible `<canvas>` so every style
  // or checkbox change reflects on screen in `< 16ms` without waiting for webfonts or PNG encoding.
  // Phase 2 (background): load any cold font shards with a bounded timeout (repaint once if loaded),
  // then encode the latest PNG Blob for synchronous-gesture clipboard copy and mobile long-press `<img>`.
  useLayoutEffect(() => {
    const seq = ++renderSeqRef.current;
    cachedBlobRef.current = null;
    if (!canvasRef.current) {
      return;
    }

    const canvas = canvasRef.current;
    const activeKey = renderKey;
    try {
      drawExcerptCardSync(canvas, payload);
    } catch {
      window.setTimeout(() => {
        if (seq === renderSeqRef.current) {
          announceStatus("error", p5.shareCardCopyFallbackNotice);
        }
      }, 0);
      return;
    }

    let cancelled = false;
    let revision = 0;
    const encodeCurrent = async () => {
      const ticket = ++revision;
      const blob = await canvasToPngBlob(canvas);
      if (ticket !== revision || cancelled || seq !== renderSeqRef.current) return;
      cachedBlobRef.current = { seq, blob };
      const nextUrl = URL.createObjectURL(blob);
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = nextUrl;
      setPreviewState({ key: activeKey, url: nextUrl });
    };

    const fontTask = ensureExcerptFontsReady(payload, () => {
      if (cancelled || seq !== renderSeqRef.current) return;
      try {
        drawExcerptCardSync(canvas, payload);
        setFallbackKey(excerptFontReady(payload) ? "" : activeKey);
        void encodeCurrent().catch(() => undefined);
      } catch {
        // Non-fatal: canvas already displays the previous frame.
      }
    });
    const loadingTimer = window.setTimeout(() => {
      if (!cancelled && seq === renderSeqRef.current) {
        setFontLoadingKey(activeKey);
      }
    }, 120);

    void fontTask
      .then((didLoadNewFonts) => {
        window.clearTimeout(loadingTimer);
        if (cancelled || seq !== renderSeqRef.current) return;
        setFontLoadingKey((cur) => (cur === activeKey ? null : cur));
        setFallbackKey(excerptFontReady(payload) ? "" : activeKey);
        if (didLoadNewFonts) drawExcerptCardSync(canvas, payload);
        return encodeCurrent();
      })
      .catch(() => {
        window.clearTimeout(loadingTimer);
        if (!cancelled && seq === renderSeqRef.current) {
          setFontLoadingKey((cur) => (cur === activeKey ? null : cur));
          announceStatus("error", p5.shareCardCopyFallbackNotice);
        }
      });

    return () => {
      renderSeqRef.current = seq + 1;
      cancelled = true;
      window.clearTimeout(loadingTimer);
    };
  }, [payload, p5.shareCardCopyFallbackNotice, renderKey]);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);

  const buildFilename = (sourceTitle: string, activeStyle: ExcerptCardStyle) => {
    const safeTitle = sourceTitle.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 28) || "excerpt";
    return `powlshaw-${safeTitle}-${activeStyle}.png`;
  };

  const resolveLatestBlob = async () => {
    const expectedSeq = renderSeqRef.current;
    if (seed.bookSlug && !(await bookAvailable(seed.bookSlug))) {
      onClose();
      return null;
    }
    if (expectedSeq !== renderSeqRef.current) return null;
    if (cachedBlobRef.current && cachedBlobRef.current.seq === expectedSeq) {
      return cachedBlobRef.current.blob;
    }

    const { blob } = await exportExcerptCardPngBlob(payload);
    if (expectedSeq === renderSeqRef.current) {
      cachedBlobRef.current = { seq: expectedSeq, blob };
    }
    return expectedSeq === renderSeqRef.current ? blob : null;
  };

  const handleDownload = async (share: boolean) => {
    if (exporting) return;
    setExporting(true);
    setStatusMessage(null);
    try {
      const blob = await resolveLatestBlob();
      if (!blob) return;
      const filename = buildFilename(
        options.includeSource ? payload.sourceTitle : "excerpt",
        payload.style,
      );

      if (share || isNative) {
        const shareOutcome = await shareOrSaveImageBlob(blob, filename, title, true);
        if (shareOutcome === "shared") {
          announceStatus("success", mobileAppCopy.shareCardNativeSharedNotice);
          return;
        }
        if (shareOutcome === "cancelled") {
          announceStatus("info", mobileAppCopy.shareCardNativeCancelledNotice);
          return;
        }

        if (share) {
          announceStatus("info", p5.shareCardShareUnsupported);
          return;
        }
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      announceStatus("success", p5.shareCardDownloadedNotice);
    } catch {
      announceStatus("error", p5.shareCardCopyFallbackNotice);
    } finally {
      setExporting(false);
    }
  };

  const handleCopyImage = () => {
    setStatusMessage(null);
    const filename = buildFilename(
      options.includeSource ? payload.sourceTitle : "excerpt",
      payload.style,
    );
    const readyBlob =
      cachedBlobRef.current && cachedBlobRef.current.seq === renderSeqRef.current
        ? cachedBlobRef.current.blob
        : null;

    const finishCopy = (outcome: "copied_native" | "copied_web" | "unsupported") => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      if (outcome === "copied_native") {
        setCopiedTick(true);
        announceStatus("success", p5.shareCardCopiedNativeNotice);
        copyFeedbackTimerRef.current = window.setTimeout(() => setCopiedTick(false), 2200);
        return;
      }
      if (outcome === "copied_web") {
        setCopiedTick(true);
        announceStatus(
          "success",
          isCoarsePointer ? p5.shareCardCopiedMobileWebNotice : p5.shareCardCopiedNotice,
        );
        copyFeedbackTimerRef.current = window.setTimeout(() => setCopiedTick(false), 2200);
        return;
      }
      setCopiedTick(false);
      announceStatus(
        "info",
        isCoarsePointer || isNative
          ? p5.shareCardCopyMobileWebFallbackNotice
          : p5.shareCardCopyFallbackNotice,
      );
    };

    // Prefer already-encoded PNG Blob so `navigator.clipboard.write()` executes synchronously inside the click gesture.
    if (readyBlob && !seed.bookSlug) {
      void copyImageBlobToClipboard(readyBlob, filename).then(finishCopy);
      return;
    }

    // Fallback when user clicks before initial preview Blob finishes encoding.
    void resolveLatestBlob()
      .then((blob) => (blob ? copyImageBlobToClipboard(blob, filename) : ("unsupported" as const)))
      .then(finishCopy)
      .catch(() => finishCopy("unsupported"));
  };

  const showMobileLongPressHint = !isNative && isCoarsePointer && previewReady;

  const switches: [keyof ExcerptPreferences, string, boolean][] = [
    ["includeReader", p5.shareCardIncludeReaderLabel, !!readerDisplayName],
    ["includeDate", p5.shareCardIncludeDateLabel, true],
    ["includeChapter", p5.shareCardIncludeChapterLabel, hasChapter],
    [
      "includeSource",
      p5.shareCardIncludeSourceLabel,
      !!(seed.sourceTitle.trim() || seed.sourceAuthor.trim()),
    ],
    ["includeNote", p5.shareCardIncludeNoteLabel, hasNote],
    ["includePublicUrl", p5.shareCardIncludeLinkLabel, hasPublicUrl],
    ["firstLineIndent", p5.shareCardFirstLineIndentLabel, true],
  ];
  const [editingThought, setEditingThought] = useState(false);
  const privacyId = useId();
  const fontLabel = options.followReadingFont
    ? p5.shareCardFollowFontLabel
    : p5.shareCardDefaultFontLabel;
  const summary = [
    fontLabel,
    attach && p5.shareCardIncludeNoteLabel,
    idea && p5.shareCardThoughtLabel,
    options.includeSource &&
      (seed.sourceTitle.trim() || seed.sourceAuthor.trim()) &&
      p5.shareCardIncludeSourceLabel,
    options.includeDate && p5.shareCardIncludeDateLabel,
    hasChapter && options.includeChapter && p5.shareCardIncludeChapterLabel,
    options.includeReader && readerDisplayName && p5.shareCardIncludeReaderLabel,
    hasPublicUrl && options.includePublicUrl && p5.shareCardIncludeLinkLabel,
    options.firstLineIndent && p5.shareCardFirstLineIndentLabel,
  ]
    .filter(Boolean)
    .slice(0, 3)
    .join(" · ");
  const toggle =
    "inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1 text-[var(--ink-secondary)] underline-offset-[6px] hover:text-[var(--ink-primary)] aria-pressed:text-[var(--accent-vermilion-ink)] aria-pressed:underline disabled:cursor-wait";
  const action =
    "inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-none border border-[var(--border-control)] text-[14px] font-medium disabled:cursor-wait";
  const title = options.includeSource ? seed.sourceTitle : p5.shareCardDialogTitle;
  return (
    <PaperDialog
      open
      onClose={onClose}
      title={p5.shareCardDialogTitle}
      closedBy="any"
      maxWidthClass="max-w-[864px]"
      footer={
        <div className="ps-excerpt-actions grid w-full grid-cols-3 gap-2">
          <ArictiaButton
            className="min-h-[44px] min-w-0"
            type="button"
            disabled={exporting}
            onClick={() => void handleDownload(true)}
          >
            {p5.shareCardShareAction}
          </ArictiaButton>
          <button className={action} type="button" disabled={exporting} onClick={handleCopyImage}>
            {copiedTick && <Icon name="check" size={15} />}
            {p5.shareCardCopyImageAction}
          </button>
          <button
            className={action}
            type="button"
            disabled={exporting}
            onClick={() => void handleDownload(false)}
          >
            {p5.shareCardDownloadAction}
          </button>
        </div>
      }
    >
      <div className="flex max-h-[max(320px,calc(100dvh-240px))] min-w-0 flex-col gap-3 lg:grid lg:h-[min(58dvh,520px)] lg:grid-cols-[minmax(0,1fr)_minmax(0,38%)] lg:items-center lg:gap-6">
        <div className="min-h-24 min-w-0 overflow-y-auto overscroll-contain border border-[var(--border-hair)] bg-[var(--bg-whisper)] lg:max-h-full">
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={title}
            className={previewReady ? "hidden" : "block h-auto w-full"}
          />
          {previewUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={previewUrl} alt={title} className="block h-auto w-full select-none" />
          )}
        </div>
        <div className="min-w-0 shrink-0 font-[family-name:var(--font-ui)] text-[13px] font-medium text-[var(--ink-primary)] lg:max-h-full lg:overflow-y-auto lg:overscroll-contain">
          <div
            className="grid grid-cols-4 gap-1.5"
            role="group"
            aria-label={p5.shareCardStyleLabel}
          >
            {STYLE_OPTIONS.map((opt) => {
              const palette = EXCERPT_CARD_PALETTES[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="min-h-[44px] min-w-[44px] cursor-pointer border border-[var(--border-control)] aria-pressed:underline aria-pressed:underline-offset-4 disabled:cursor-wait"
                  style={{ backgroundColor: palette.cardBg, color: palette.inkPrimary }}
                  disabled={exporting}
                  aria-pressed={style === opt.id}
                  onClick={() => {
                    setStyle(opt.id);
                    setStatusMessage(null);
                    setCopiedTick(false);
                  }}
                >
                  {p5[opt.labelKey]}
                </button>
              );
            })}
          </div>
          <details className="group mt-3 border-t border-[var(--border-hair)]">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
              <span className="shrink-0 text-[14px]">{p5.shareCardLayoutLabel}</span>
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
              <div
                className="flex items-center gap-4 border-b border-[var(--border-hair)]"
                role="group"
                aria-label={p5.shareCardFontLabel}
              >
                {[false, true].map((value) => (
                  <button
                    key={String(value)}
                    type="button"
                    className={toggle + " shrink-0"}
                    disabled={exporting}
                    aria-pressed={options.followReadingFont === value}
                    onClick={() => change("followReadingFont", value)}
                  >
                    {value ? p5.shareCardFollowFontLabel : p5.shareCardDefaultFontLabel}
                  </button>
                ))}
                <span
                  className="truncate text-[12px] text-[var(--ink-muted)]"
                  title={activeReadingFontLabel}
                >
                  {activeReadingFontLabel}
                </span>
              </div>
              <div
                className="flex flex-wrap items-center gap-x-3 py-1"
                role="group"
                aria-label={p5.shareCardOptionsLabel}
              >
                {switches.map(([key, label, visible]) => {
                  if (!visible) return null;
                  const isPrivate = key === "includeNote" && seed.privateNote;
                  const checked = key === "includeNote" ? attach : options[key];
                  const button = (
                    <button
                      key={key}
                      type="button"
                      className={toggle}
                      disabled={exporting}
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
                        {p5.shareCardPrivateNotice}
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
                    disabled={exporting}
                    placeholder={p5.shareCardThought}
                    aria-label={p5.shareCardAddThought}
                    value={thought}
                    onChange={(e) => setThought(e.target.value)}
                    autoFocus
                  />
                ) : (
                  <button
                    type="button"
                    className={toggle}
                    disabled={exporting}
                    onClick={() => setEditingThought(true)}
                  >
                    <Icon name="plus" size={15} />
                    {p5.shareCardAddThought}
                  </button>
                )}
                {thought.trim() && !idea && <p role="status">{p5.shareCardHidden}</p>}
              </div>
              <div className="text-[12px] text-[var(--ink-muted)] empty:hidden" role="status">
                {fontLoading
                  ? readingPaperCopy.readingFontLoadingHint
                  : fallbackKey === renderKey
                    ? p5.shareCardFontFallback
                    : null}
                {showMobileLongPressHint && <p>{p5.shareCardLongPressHint}</p>}
                {clamped?.truncated && (
                  <p>{formatSiteCopy(p5.shareCardTruncatedHint, { limit: clamped.limit })}</p>
                )}
              </div>
            </div>
          </details>
          <div role="status" className="empty:hidden">
            {statusMessage && (
              <StatusNotice variant={statusMessage.variant}>{statusMessage.text}</StatusNotice>
            )}
          </div>
        </div>
      </div>
    </PaperDialog>
  );
}
