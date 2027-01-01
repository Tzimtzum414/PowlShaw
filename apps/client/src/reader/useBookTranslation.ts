import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { getClientPort } from "@/ports/client-port";
import type {
  JobSnapshot,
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

export interface TranslationSheetControls {
  reloadSettings: () => Promise<void>;
  clearBookCache: () => Promise<void>;
  providerModel: string | null;
  progress: { total: number; done: number; failed: number; error: string | null };
}

function diagnostic(code: unknown): string {
  const messages: Record<string, string> = {
    authentication_failed: "密钥无效，请检查翻译配置。",
    network_or_proxy_error: "连接失败，请检查网络和代理设置。",
    model_not_found: "找不到模型，请检查模型名称。",
    rate_limited: "请求过多，请稍后重试。",
    timeout: "翻译超时，请稍后重试。",
    invalid_endpoint: "请检查接口地址和内网访问设置。",
    book_taken_down: "该书已下架，无法翻译。",
    paragraph_too_long: "段落过长，请选取较短的文字。",
    cancelled: "翻译已取消。",
  };
  return messages[String(code)] ?? "翻译失败，请检查接口配置。";
}
function configured(profile: TranslationProviderProfile) {
  if (profile.hasApiKey || profile.allowLocal) return true;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(profile.baseUrl).hostname);
  } catch {
    return false;
  }
}
function authorized(key: string | null) {
  try {
    return !!key && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
let sequence = 0;
function nextGeneration() {
  sequence = Math.max(sequence + 1, Date.now() * 100);
  return sequence;
}

export function useBookTranslation(
  book: ShelfBook,
  chapter: ReaderChapter,
  onNotify: (message: string) => void,
) {
  const port = getClientPort();
  const { id: bookId, origin, coReadingScope, coReadingTakenDown } = book;
  const bookScopeKey = `${coReadingScope ?? "personal"}:${bookId}`;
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

  const [selection, setSelection] = useState<ParagraphTranslationState | null>(null);
  const [ack, setAck] = useState<string | null>(null);
  const [prefScope, setPrefScope] = useState(bookScopeKey);
  const generationRef = useRef(0);
  const selectionGen = useRef(0);
  const jobs = useRef(new Map<string, { indices: readonly number[]; selection: boolean }>());
  const settingsVersion = useRef(0);
  const requestedSetRef = useRef(new Set<number>());
  const streamBuffersRef = useRef(new Map<number, string>());
  const pendingUpdatesRef = useRef(new Map<number, ParagraphTranslationState>());
  const flushTimerRef = useRef<number | null>(null);
  const layoutTimerRef = useRef<number | null>(null);
  const hadTranslationsRef = useRef(false);

  useEffect(() => {
    setPrefScope(bookScopeKey);
    setPrefs(loadBookTranslationPrefs(bookScopeKey));
  }, [bookScopeKey]);

  const reloadSettings = useCallback(async () => {
    if (!port.getTranslationSettings) return;
    const version = ++settingsVersion.current;
    try {
      const loaded = await port.getTranslationSettings();
      if (settingsVersion.current === version)
        setSettings((old) => (JSON.stringify(old) === JSON.stringify(loaded) ? old : loaded));
    } catch {
      if (settingsVersion.current === version) setSettings(null);
    }
  }, [port]);
  useEffect(() => {
    void reloadSettings();
    return () => {
      settingsVersion.current++;
    };
  }, [reloadSettings]);
  const activeProvider = settings?.providers.find(
    (p) => p.id === settings.activeProviderId && configured(p),
  );
  const isConfigured = !!activeProvider;
  const targetLang = prefs.targetLang || settings?.targetLang || "zh-CN";
  const ackKey = activeProvider
    ? COREADING_ACK_PREFIX +
      (coReadingScope ?? "personal") +
      ":" +
      activeProvider.id +
      ":" +
      activeProvider.baseUrl.trim()
    : null;
  const coReadingAuthorized =
    origin !== "coreading" || (!!ackKey && (ack === ackKey || authorized(ackKey)));
  const profileKey = JSON.stringify(activeProvider);
  const byIndex = useMemo(
    () => new Map(chapter.paragraphs.map((p) => [p.index, p])),
    [chapter.paragraphs],
  );

  const scheduleLayoutVersionBump = useCallback((final = false) => {
    const bump = () => {
      layoutTimerRef.current = null;
      setTranslationVersion((v) => v + 1);
    };
    if (final) {
      if (layoutTimerRef.current !== null) window.clearTimeout(layoutTimerRef.current);
      bump();
    } else {
      // A continuous stream must not keep postponing its own reflow.
      layoutTimerRef.current ??= window.setTimeout(bump, 160);
    }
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
    scheduleLayoutVersionBump(anyCompleted && streamBuffersRef.current.size === 0);
  }, [scheduleLayoutVersionBump]);

  const cancelAllJobs = useCallback(() => {
    generationRef.current = nextGeneration();
    selectionGen.current = nextGeneration();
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
    const ids = Array.from(jobs.current.keys());
    jobs.current.clear();
    if (port.cancelJob) {
      for (const jobId of ids) {
        void port.cancelJob(jobId).catch(() => {});
      }
    }
  }, [port]);

  const finishJob = useCallback(
    (snap: JobSnapshot | null) => {
      if (!snap || !["done", "failed", "cancelled"].includes(snap.state)) return;
      const batch = jobs.current.get(snap.jobId);
      if (!batch) return;
      jobs.current.delete(snap.jobId);
      if (snap.state === "done") return;
      const error = diagnostic(snap.errorCode ?? snap.state);
      if (batch.selection) {
        setSelection((cur) => (cur?.loading ? { text: "", loading: false, error } : cur));
        return;
      }
      const unfinished = batch.indices.filter(
        (idx) => pendingUpdatesRef.current.get(idx)?.loading !== false,
      );
      for (const idx of unfinished) {
        streamBuffersRef.current.delete(idx);
        pendingUpdatesRef.current.delete(idx);
      }
      setTranslations((prev) => {
        const next = new Map(prev);
        for (const idx of unfinished) {
          if (prev.get(idx)?.loading) next.set(idx, { text: "", loading: false, error });
        }
        return next;
      });
      if (unfinished.length) scheduleLayoutVersionBump(true);
    },
    [scheduleLayoutVersionBump],
  );
  useEffect(() => port.onJobProgress?.(finishJob), [port, finishJob]);
  const track = useCallback(
    (jobId: string, indices: readonly number[], isSelection = false) => {
      jobs.current.set(jobId, { indices, selection: isSelection });
      // Cached jobs may finish before their IPC response arrives.
      void port
        .getJobStatus?.(jobId)
        .then(finishJob)
        .catch(() => {});
    },
    [port, finishJob],
  );

  useEffect(() => {
    if (!port.onTranslationDelta) return;
    return port.onTranslationDelta((event) => {
      if (event.bookId !== bookId || event.chapterKey !== chapter.key) return;
      if (event.mode === "selection") {
        if (event.generation !== selectionGen.current) return;
        setSelection((prev) => ({
          text: event.done ? event.text : (prev?.text ?? "") + event.text,
          loading: !event.done,
          error: event.error ? diagnostic(event.error) : null,
        }));
        return;
      }
      if (event.generation !== generationRef.current) return;
      const prev = pendingUpdatesRef.current.get(event.paragraphIndex);
      if (event.error) {
        streamBuffersRef.current.delete(event.paragraphIndex);
        pendingUpdatesRef.current.set(event.paragraphIndex, {
          text: prev?.text ?? "",
          loading: false,
          error: diagnostic(event.error),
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
  }, [bookId, chapter.key, flushPendingUpdates, port]);

  const requestParagraphs = useCallback(
    async (paragraphIndices: readonly number[], mode: "visible" | "retry" = "visible") => {
      if (coReadingTakenDown) {
        onNotify("该书已下架，无法翻译");
        return;
      }
      if (!activeProvider || !port.startTranslation) {
        if (mode === "retry") onNotify("请先在翻译设置中配置接口密钥。");
        return;
      }
      if (origin === "coreading" && !coReadingAuthorized) {
        return;
      }
      const indices = paragraphIndices.filter((idx) => {
        if (mode !== "retry" && requestedSetRef.current.has(idx)) return false;
        const para = byIndex.get(idx);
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
          bookId: bookId,
          chapterKey: chapter.key,
          providerId: activeProvider.id,
          targetLang,
          mode,
          paragraphs: indices,
          texts: indices.map((i) => byIndex.get(i)!.text),
          generation: gen,
        });
        if (generationRef.current === gen) {
          track(ref.jobId, indices);
        } else if (port.cancelJob) {
          // Stale job started before chapter/mode switched -> cancel immediately.
          void port.cancelJob(ref.jobId).catch(() => {});
        }
      } catch (error) {
        if (generationRef.current !== gen) return;
        setTranslations((prev) => {
          const next = new Map(prev);
          for (const idx of indices) {
            const cur = prev.get(idx);
            if (cur?.loading) {
              next.set(idx, { text: cur.text, loading: false, error: diagnostic(error) });
            }
          }
          return next;
        });
        scheduleLayoutVersionBump(true);
      }
    },
    [
      scheduleLayoutVersionBump,
      activeProvider,
      bookId,
      origin,
      coReadingTakenDown,
      coReadingAuthorized,
      chapter.key,
      byIndex,
      onNotify,
      port,
      targetLang,
      track,
    ],
  );

  /**
   * Viewport-driven on-demand window request: translates paragraphs around the
   * reader's active anchor (current visible + lookahead) so long 300+ paragraph
   * chapters work seamlessly without wiping already-translated paragraphs.
   */
  const ensureAroundParagraph = useCallback(
    (anchorParagraphIndex: number) => {
      if (
        prefScope !== bookScopeKey ||
        prefs.mode === "off" ||
        !activeProvider ||
        coReadingTakenDown ||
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
      prefScope,
      bookScopeKey,
      coReadingTakenDown,
      chapter.paragraphs,
      coReadingAuthorized,
      prefs.mode,
      requestParagraphs,
    ],
  );

  const beginChapter = useEffectEvent(() => {
    const ids = chapter.paragraphs
      .filter((p) => p.text.trim() && !p.hasHeimu)
      .slice(0, INITIAL_WINDOW)
      .map((p) => p.index);
    void requestParagraphs(ids);
  });
  useEffect(() => {
    cancelAllJobs();
    setSelection(null);
    setTranslations(new Map());
    setNeedsCoReadingConfirm(null);
    if (hadTranslationsRef.current) {
      hadTranslationsRef.current = false;
      setTranslationVersion((v) => v + 1);
    }
    if (prefScope === bookScopeKey && prefs.mode !== "off" && isConfigured && !coReadingTakenDown) {
      if (!coReadingAuthorized) setNeedsCoReadingConfirm(prefs.mode);
      else beginChapter();
    }
    return cancelAllJobs;
  }, [
    bookScopeKey,
    prefScope,
    origin,
    coReadingTakenDown,
    chapter.key,
    chapter.windowGeneration,
    profileKey,
    isConfigured,
    prefs.mode,
    coReadingAuthorized,
    targetLang,
    cancelAllJobs,
  ]);

  const applyMode = useCallback(
    (mode: TranslationDisplayMode) => {
      if (mode !== "off" && !isConfigured) {
        onNotify("请先配置翻译接口。");
        return;
      }
      if (mode !== "off" && !coReadingAuthorized) {
        setNeedsCoReadingConfirm(mode);
        return;
      }
      const next = { ...prefs, mode };
      setPrefs(next);
      saveBookTranslationPrefs(bookScopeKey, next);
    },
    [bookScopeKey, coReadingAuthorized, isConfigured, onNotify, prefs],
  );

  const confirmCoReadingTranslation = useCallback(() => {
    if (!ackKey) return;
    try {
      localStorage.setItem(ackKey, "1");
    } catch {
      /* Session-only consent. */
    }
    setAck(ackKey);
    const mode = needsCoReadingConfirm;
    setNeedsCoReadingConfirm(null);
    if (mode) {
      const next = { ...prefs, mode };
      setPrefs(next);
      saveBookTranslationPrefs(bookScopeKey, next);
    }
  }, [ackKey, needsCoReadingConfirm, prefs, bookScopeKey]);

  const cancelSelection = useCallback(() => {
    selectionGen.current = nextGeneration();
    setSelection(null);
    for (const [jobId, batch] of jobs.current) {
      if (batch.selection) {
        jobs.current.delete(jobId);
        void port.cancelJob?.(jobId).catch(() => {});
      }
    }
  }, [port]);

  const translateSelection = useCallback(
    async (paragraphIndex: number, startUtf16: number, endUtf16: number, selectedText: string) => {
      cancelSelection();
      if (!activeProvider || !port.startTranslation) {
        setSelection({ text: "", error: "当前设备无法使用翻译接口。" });
        return;
      }
      if (coReadingTakenDown) {
        setSelection({ text: "", error: "该书已下架，无法翻译。" });
        return;
      }
      if (!coReadingAuthorized) {
        setNeedsCoReadingConfirm(prefs.mode);
        return;
      }
      const p = byIndex.get(paragraphIndex);
      if (
        !p ||
        p.hasHeimu ||
        startUtf16 < 0 ||
        endUtf16 > p.text.length ||
        !selectedText.trim() ||
        p.text.slice(startUtf16, endUtf16) !== selectedText
      ) {
        setSelection({ text: "", error: "请在同一段内重新选择文字。" });
        return;
      }
      const generation = nextGeneration();
      selectionGen.current = generation;
      setSelection({ text: "", loading: true });
      try {
        const ref = await port.startTranslation({
          mode: "selection",
          bookId,
          chapterKey: chapter.key,
          providerId: activeProvider.id,
          targetLang,
          generation,
          selection: { paragraphIndex, startUtf16, endUtf16 },
          texts: [selectedText],
        });
        if (selectionGen.current === generation) track(ref.jobId, [paragraphIndex], true);
        else void port.cancelJob?.(ref.jobId).catch(() => {});
      } catch (e) {
        if (selectionGen.current === generation) setSelection({ text: "", error: diagnostic(e) });
      }
    },
    [
      activeProvider,
      port,
      cancelSelection,
      coReadingTakenDown,
      coReadingAuthorized,
      prefs.mode,
      byIndex,
      bookId,
      chapter.key,
      targetLang,
      track,
    ],
  );
  const clearBookCache = useCallback(async () => {
    if (!port.clearTranslationCache) return;
    cancelAllJobs();
    setSelection(null);
    setTranslations(new Map());
    setTranslationVersion((v) => v + 1);
    const next: BookTranslationPrefs = { ...prefs, mode: "off" };
    setPrefs(next);
    saveBookTranslationPrefs(bookScopeKey, next);
    try {
      const result = await port.clearTranslationCache(bookId);
      onNotify("已清理本书 " + result.removed + " 条译文。");
    } catch {
      onNotify("未能清理本书译文，请重试。");
    }
  }, [port, bookId, bookScopeKey, prefs, onNotify, cancelAllJobs]);
  const progress = useMemo(() => {
    const summary = { total: translations.size, done: 0, failed: 0, error: null as string | null };
    for (const value of translations.values()) {
      if (value.error) {
        summary.failed++;
        summary.error ??= value.error;
      } else if (!value.loading) summary.done++;
    }
    return summary;
  }, [translations]);
  const controls: TranslationSheetControls = {
    reloadSettings,
    clearBookCache,
    providerModel: activeProvider?.model ?? null,
    progress,
  };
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
    mode:
      coReadingAuthorized && isConfigured && !coReadingTakenDown
        ? prefs.mode
        : ("off" as TranslationDisplayMode),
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
    controls,
    cancelSelection,
    translateSelection,
    selection,
    reloadSettings,
    clearBookCache,
    progress,
    setTargetLang,
    retryParagraph,
  };
}
