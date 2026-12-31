import { useCallback, useEffect, useRef, useState } from "react";
import { getClientPort } from "@/ports/client-port";
import type {
  ReaderChapter,
  ShelfBook,
  TranslationDisplayMode,
  TranslationProviderProfile,
  TranslationSettings,
} from "@/ports/types";

export interface ParagraphTranslationState {
  readonly text: string;
  readonly loading?: boolean;
  readonly error?: string | null;
}

interface BookTranslationPrefs {
  mode: TranslationDisplayMode;
  targetLang?: string;
}

const BOOK_PREF_PREFIX = "ps_v3_book_translation:";
const COREADING_ACK_PREFIX = "ps_v3_coreading_translation_ack:";
const WINDOW_AHEAD = 14;
const INITIAL_WINDOW = 24;

function loadBookTranslationPrefs(bookKey: string): BookTranslationPrefs {
  try {
    const raw = localStorage.getItem(BOOK_PREF_PREFIX + bookKey);
    if (!raw) return { mode: "off" };
    const parsed = JSON.parse(raw) as Partial<BookTranslationPrefs>;
    const mode =
      parsed.mode === "bilingual" || parsed.mode === "translation_only" ? parsed.mode : "off";
    return {
      mode,
      ...(typeof parsed.targetLang === "string" && parsed.targetLang
        ? { targetLang: parsed.targetLang }
        : {}),
    };
  } catch {
    return { mode: "off" };
  }
}

function saveBookTranslationPrefs(bookKey: string, prefs: BookTranslationPrefs) {
  try {
    localStorage.setItem(BOOK_PREF_PREFIX + bookKey, JSON.stringify(prefs));
  } catch {
    // Ignore storage failures.
  }
}

function coReadingAckKey(
  book: ShelfBook,
  provider: TranslationProviderProfile | undefined,
): string | null {
  if (!provider) return null;
  const scope = book.coReadingScope ?? "personal";
  return `${COREADING_ACK_PREFIX}${scope}:${provider.id}:${provider.baseUrl.trim()}`;
}

function hasCoReadingAck(
  book: ShelfBook,
  provider: TranslationProviderProfile | undefined,
): boolean {
  const key = coReadingAckKey(book, provider);
  if (!key) return false;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function saveCoReadingAck(book: ShelfBook, provider: TranslationProviderProfile | undefined) {
  const key = coReadingAckKey(book, provider);
  if (!key) return;
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Ignore storage failures.
  }
}

export function useBookTranslation(
  book: ShelfBook,
  chapter: ReaderChapter,
  onNotify: (message: string) => void,
) {
  const port = getClientPort();
  const bookScopeKey = `${book.coReadingScope ?? "personal"}:${book.id}`;
  const [settings, setSettings] = useState<TranslationSettings | null>(null);
  const [prefs, setPrefs] = useState<BookTranslationPrefs>(() =>
    loadBookTranslationPrefs(bookScopeKey),
  );
  const [translations, setTranslations] = useState<ReadonlyMap<number, ParagraphTranslationState>>(
    () => new Map(),
  );
  const [translationVersion, setTranslationVersion] = useState(0);
  const [needsCoReadingConfirm, setNeedsCoReadingConfirm] = useState<TranslationDisplayMode | null>(
    null,
  );

  const generationRef = useRef(Date.now() * 100);
  const activeJobsRef = useRef(new Set<string>());
  const requestedSetRef = useRef(new Set<number>());
  const streamBuffersRef = useRef(new Map<number, string>());
  const pendingUpdatesRef = useRef(new Map<number, ParagraphTranslationState>());
  const flushTimerRef = useRef<number | null>(null);
  const layoutTimerRef = useRef<number | null>(null);
  const hadTranslationsRef = useRef(false);

  useEffect(() => {
    setPrefs(loadBookTranslationPrefs(bookScopeKey));
  }, [bookScopeKey]);

  useEffect(() => {
    if (!port.getTranslationSettings) return;
    let active = true;
    void port
      .getTranslationSettings()
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [port]);

  const activeProvider = settings?.providers.find(
    (p) => p.id === settings.activeProviderId && p.hasApiKey,
  );
  const isConfigured = Boolean(activeProvider);
  const targetLang = prefs.targetLang || settings?.targetLang || "zh-CN";
  const coReadingAuthorized = book.origin !== "coreading" || hasCoReadingAck(book, activeProvider);

  const scheduleLayoutVersionBump = useCallback(() => {
    if (layoutTimerRef.current !== null) window.clearTimeout(layoutTimerRef.current);
    layoutTimerRef.current = window.setTimeout(() => {
      layoutTimerRef.current = null;
      setTranslationVersion((v) => v + 1);
    }, 240);
  }, []);

  const flushPendingUpdates = useCallback(() => {
    flushTimerRef.current = null;
    if (pendingUpdatesRef.current.size === 0) return;
    const batch = new Map(pendingUpdatesRef.current);
    pendingUpdatesRef.current.clear();
    let anyCompleted = false;
    for (const state of batch.values()) {
      if (!state.loading) {
        anyCompleted = true;
        break;
      }
    }
    hadTranslationsRef.current = true;
    setTranslations((prev) => {
      const next = new Map(prev);
      for (const [idx, state] of batch) {
        next.set(idx, state);
      }
      return next;
    });
    if (anyCompleted) {
      scheduleLayoutVersionBump();
    }
  }, [scheduleLayoutVersionBump]);

  const cancelAllJobs = useCallback(() => {
    generationRef.current += 1;
    requestedSetRef.current.clear();
    streamBuffersRef.current.clear();
    pendingUpdatesRef.current.clear();
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (layoutTimerRef.current !== null) {
      window.clearTimeout(layoutTimerRef.current);
      layoutTimerRef.current = null;
    }
    const jobs = Array.from(activeJobsRef.current);
    activeJobsRef.current.clear();
    if (port.cancelJob) {
      for (const jobId of jobs) {
        void port.cancelJob(jobId).catch(() => {});
      }
    }
  }, [port]);

  useEffect(() => {
    if (!port.onJobProgress) return;
    return port.onJobProgress((snap) => {
      if (!activeJobsRef.current.has(snap.jobId)) return;
      if (snap.state === "done" || snap.state === "failed" || snap.state === "cancelled") {
        activeJobsRef.current.delete(snap.jobId);
        if (snap.state === "failed" || snap.state === "cancelled") {
          setTranslations((prev) => {
            let changed = false;
            const next = new Map(prev);
            for (const [idx, cur] of prev) {
              if (cur.loading) {
                requestedSetRef.current.delete(idx);
                streamBuffersRef.current.delete(idx);
                next.set(idx, {
                  text: cur.text,
                  loading: false,
                  error: snap.state === "failed" ? (snap.errorCode ?? "翻译请求失败") : null,
                });
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      }
    });
  }, [port]);

  useEffect(() => {
    if (!port.onTranslationDelta) return;
    return port.onTranslationDelta((event) => {
      if (
        event.bookId !== book.id ||
        event.chapterKey !== chapter.key ||
        event.generation !== generationRef.current
      ) {
        return;
      }
      const prev = pendingUpdatesRef.current.get(event.paragraphIndex);
      if (event.error) {
        requestedSetRef.current.delete(event.paragraphIndex);
        streamBuffersRef.current.delete(event.paragraphIndex);
        pendingUpdatesRef.current.set(event.paragraphIndex, {
          text: prev?.text ?? "",
          loading: false,
          error: event.error,
        });
      } else {
        const nextText = event.done
          ? event.text
          : (streamBuffersRef.current.get(event.paragraphIndex) ?? "") + event.text;
        if (event.done) {
          streamBuffersRef.current.delete(event.paragraphIndex);
        } else {
          streamBuffersRef.current.set(event.paragraphIndex, nextText);
        }
        pendingUpdatesRef.current.set(event.paragraphIndex, {
          text: nextText,
          loading: !event.done,
          error: null,
        });
      }
      if (flushTimerRef.current === null) {
        flushTimerRef.current = window.setTimeout(flushPendingUpdates, 80);
      }
    });
  }, [book.id, chapter.key, flushPendingUpdates, port]);

  const requestParagraphs = useCallback(
    async (paragraphIndices: readonly number[], mode: "visible" | "retry" = "visible") => {
      if (book.coReadingTakenDown) {
        onNotify("该书已下架，无法翻译");
        return;
      }
      if (!activeProvider || !port.startTranslation) {
        if (mode === "retry") onNotify("请先在「设置 → 沉浸式翻译接口」配置接口密钥");
        return;
      }
      if (book.origin === "coreading" && !hasCoReadingAck(book, activeProvider)) {
        return;
      }
      const indices = paragraphIndices.filter((idx) => {
        if (mode !== "retry" && requestedSetRef.current.has(idx)) return false;
        const para = chapter.paragraphs.find((p) => p.index === idx);
        return Boolean(para && para.text.trim() && !para.hasHeimu);
      });
      if (indices.length === 0) return;

      const gen = generationRef.current;
      for (const idx of indices) {
        requestedSetRef.current.add(idx);
        streamBuffersRef.current.delete(idx);
      }
      setTranslations((prev) => {
        const next = new Map(prev);
        for (const idx of indices) {
          const existing = prev.get(idx);
          if (mode === "retry" || !existing?.text) {
            next.set(idx, { text: existing?.text ?? "", loading: true, error: null });
          }
        }
        return next;
      });

      try {
        const ref = await port.startTranslation({
          bookId: book.id,
          chapterKey: chapter.key,
          providerId: activeProvider.id,
          targetLang,
          mode,
          paragraphs: indices,
          generation: gen,
        });
        if (generationRef.current === gen) {
          activeJobsRef.current.add(ref.jobId);
        } else if (port.cancelJob) {
          // Stale job started before chapter/mode switched -> cancel immediately.
          void port.cancelJob(ref.jobId).catch(() => {});
        }
      } catch {
        if (generationRef.current !== gen) return;
        for (const idx of indices) requestedSetRef.current.delete(idx);
        setTranslations((prev) => {
          const next = new Map(prev);
          for (const idx of indices) {
            const cur = prev.get(idx);
            if (cur?.loading) {
              next.set(idx, { text: cur.text, loading: false, error: "翻译请求失败" });
            }
          }
          return next;
        });
      }
    },
    [activeProvider, book, chapter.key, chapter.paragraphs, onNotify, port, targetLang],
  );

  /**
   * Viewport-driven on-demand window request: translates paragraphs around the
   * reader's active anchor (current visible + lookahead) so long 300+ paragraph
   * chapters work seamlessly without wiping already-translated paragraphs.
   */
  const ensureAroundParagraph = useCallback(
    (anchorParagraphIndex: number) => {
      if (
        prefs.mode === "off" ||
        !activeProvider ||
        book.coReadingTakenDown ||
        !coReadingAuthorized
      ) {
        return;
      }
      const pos = chapter.paragraphs.findIndex((p) => p.index >= anchorParagraphIndex);
      const startPos = Math.max(0, pos < 0 ? 0 : pos - 2);
      const slice = chapter.paragraphs
        .slice(startPos, startPos + WINDOW_AHEAD + 4)
        .filter((p) => p.text.trim().length > 0 && !p.hasHeimu)
        .map((p) => p.index);
      if (slice.length > 0) {
        void requestParagraphs(slice, "visible");
      }
    },
    [
      activeProvider,
      book.coReadingTakenDown,
      chapter.paragraphs,
      coReadingAuthorized,
      prefs.mode,
      requestParagraphs,
    ],
  );

  // Reset only when chapter, targetLang, activeProvider, or mode changes.
  useEffect(() => {
    cancelAllJobs();
    if (hadTranslationsRef.current) {
      hadTranslationsRef.current = false;
      setTranslations(new Map());
      setTranslationVersion((v) => v + 1);
    }
    if (prefs.mode === "off" || !activeProvider || book.coReadingTakenDown) return;
    if (book.origin === "coreading" && !hasCoReadingAck(book, activeProvider)) {
      // Provider or account changed since prior consent -> pause & ask fresh consent.
      setNeedsCoReadingConfirm(prefs.mode);
      return;
    }
    const initialIndices = chapter.paragraphs
      .filter((p) => p.text.trim().length > 0 && !p.hasHeimu)
      .slice(0, INITIAL_WINDOW)
      .map((p) => p.index);
    if (initialIndices.length > 0) {
      void requestParagraphs(initialIndices, "visible");
    }
    return cancelAllJobs;
  }, [
    activeProvider,
    book,
    cancelAllJobs,
    chapter.key,
    chapter.paragraphs,
    prefs.mode,
    requestParagraphs,
    targetLang,
  ]);

  const applyMode = useCallback(
    (nextMode: TranslationDisplayMode) => {
      if (
        nextMode !== "off" &&
        book.origin === "coreading" &&
        !hasCoReadingAck(book, activeProvider)
      ) {
        setNeedsCoReadingConfirm(nextMode);
        return;
      }
      const next: BookTranslationPrefs = { ...prefs, mode: nextMode };
      setPrefs(next);
      saveBookTranslationPrefs(bookScopeKey, next);
    },
    [activeProvider, book, bookScopeKey, prefs],
  );

  const confirmCoReadingTranslation = useCallback(() => {
    saveCoReadingAck(book, activeProvider);
    const pendingMode = needsCoReadingConfirm;
    setNeedsCoReadingConfirm(null);
    if (pendingMode) {
      const next: BookTranslationPrefs = { ...prefs, mode: pendingMode };
      setPrefs(next);
      saveBookTranslationPrefs(bookScopeKey, next);
    }
  }, [activeProvider, book, bookScopeKey, needsCoReadingConfirm, prefs]);

  const setTargetLang = useCallback(
    (lang: string) => {
      const next: BookTranslationPrefs = { ...prefs, targetLang: lang };
      setPrefs(next);
      saveBookTranslationPrefs(bookScopeKey, next);
    },
    [bookScopeKey, prefs],
  );

  const retryParagraph = useCallback(
    (paragraphIndex: number) => {
      void requestParagraphs([paragraphIndex], "retry");
    },
    [requestParagraphs],
  );

  return {
    mode: coReadingAuthorized ? prefs.mode : ("off" as TranslationDisplayMode),
    targetLang,
    isConfigured,
    providerName: activeProvider?.name ?? null,
    providerUrl: activeProvider?.baseUrl ?? null,
    translations,
    translationVersion,
    ensureAroundParagraph,
    needsCoReadingConfirm,
    dismissCoReadingConfirm: () => {
      setNeedsCoReadingConfirm(null);
      if (prefs.mode !== "off") {
        const next: BookTranslationPrefs = { ...prefs, mode: "off" };
        setPrefs(next);
        saveBookTranslationPrefs(bookScopeKey, next);
      }
    },
    confirmCoReadingTranslation,
    setMode: applyMode,
    setTargetLang,
    retryParagraph,
  };
}
