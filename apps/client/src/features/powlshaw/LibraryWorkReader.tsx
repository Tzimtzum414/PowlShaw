import { useReaderDisplay, useReaderIdle } from "@/reader/ReaderDisplay";
import { formatFolio } from "@/reader/book-pages";
import { ReaderFilament } from "@/reader/ReaderHud";
import { useCallback } from "react";
import { useLocalChoice } from "@/lib/use-local-choice";
import { getFontCustomScale, resolveFontAlias } from "@/lib/local-fonts";
import { formatWholeBookPercent, resolveOpticalFontSize } from "@powlshaw/reader-core";
import { rememberLibraryWorkMeta } from "@/features/profile/notesIndex";
import { focusModes, useReadingFocus } from "@/reader/useReadingFocus";
import { attachLocalMarks } from "@powlshaw/reader-core";
import { customMarkPaint, HIGHLIGHT_SWATCHES, markStrength } from "@/lib/v3-tokens";
import { sampleSentence, useReaderFont } from "../../lib/local-fonts";
import { typographyVars, resolveTypography } from "../../lib/typography";
import { ReaderOverlayHost } from "@/reader/ReaderOverlayHost";
import { useReaderChrome } from "@/reader/useReaderChrome";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
} from "react";
import { Icon, TopProgressThread, registerLibraryReaderActive } from "@/components/primitives";
import { getReadingSurfaceCssVars, resolveReadingPaperPalette } from "@/lib/v3-tokens";
import { getClientPort, useBackHandler } from "@/ports/client-port";
import type { LibraryWorkContent, ReaderTypographyPrefs } from "@/ports/types";
import { ExcerptCardModal } from "@/reader/ExcerptAndLightbox";
import {
  ReaderFontFaces,
  ReaderTypographyDrawer,
  readingFonts,
  type TypographyPage,
} from "@/reader/ReaderTypographyDrawer";
import {
  readerKeyBlocked,
  useReaderInputs,
  useRunningNotice,
  useTurnQueue,
  type ReaderSyncNotice,
} from "@/reader/ReaderNavigation";
import { useReaderSelectionMenu } from "@/reader/ReaderSelection";
import "@/reader/reader.css";
import { control, Feedback } from "../coreading/CommunityControls";
import type { PowlshawSpaceViewProps } from "./PowlshawSpaceView";
import {
  BookTitleBlock,
  ChapterEnd,
  LibraryReaderDrawers,
  neighbours,
  type FollowLink,
  type LibraryPanel,
} from "./LibraryReaderDrawers";
import { RichEditorialHtml, EditorialMediaOverlay, type EditorialMedia } from "./RichEditorialHtml";
import { chapterOf, readPlace, savePlace, type WorkTarget } from "./libraryHistory";
import {
  excludedExcerptContent,
  useLibraryPages,
  usePassage,
  visibleExcerpt,
} from "./useLibraryPages";

type Props = {
  readerSyncNotice?: ReaderSyncNotice | null;
  view: PowlshawSpaceViewProps & { readonly readerSyncNotice?: ReaderSyncNotice | null };
  target: WorkTarget;
  onRead: (target: WorkTarget) => void;
  onOpened: (slug: string) => void;
  onFollow: FollowLink;
  onClose: () => void;
};
type TypographyReader = ComponentProps<typeof ReaderTypographyDrawer>["reader"];
type TocOrigin = {
  workSlug: string;
  chapter: string;
  title: string;
  ratio: number;
};
type TocAction = { kind: "jump" | "return"; origin: TocOrigin };
type RequestPlace = {
  chapter?: string | undefined;
  ratio: number;
  restore?: boolean;
  fallback?: boolean;
  focusFrame?: HTMLDivElement | null;
  onArrive?: () => void;
  toc?: TocAction | undefined;
};

// Check the live range before dismissing the selection. A range can cross a
// concealed span even when both endpoints are in ordinary text.
function canQuotePassage(frame: HTMLElement | null, text: string) {
  const prose = frame?.querySelector(".ps-work-leaf");
  const selection = window.getSelection();
  if (!prose || selection?.rangeCount !== 1 || selection.toString().trim() !== text) return false;
  const range = selection.getRangeAt(0);
  if (!prose.contains(range.commonAncestorContainer)) return false;
  for (const hidden of prose.querySelectorAll(excludedExcerptContent)) {
    if (hidden.matches("rt, .ps-editorial-ref, .ps-editorial-link, .ps-editorial-image")) continue;
    if (range.intersectsNode(hidden)) return false;
  }
  return true;
}

function useLibraryChapter({ target, view, onOpened }: Props) {
  const [request, load] = useState<RequestPlace>(() => {
    const place = readPlace(target.slug);
    return target.chapterSlug
      ? { chapter: target.chapterSlug, ratio: 0 }
      : { chapter: place.chapterSlug ?? undefined, ratio: place.scrollRatio, restore: true };
  });
  const [loaded, setLoaded] = useState<{
    work: LibraryWorkContent;
    ratio: number;
    toc: TocAction | undefined;
  } | null>(null);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(true);
  const fetchWork = useEffectEvent(async (slug: string, chapter?: string) =>
    view.onLoadLibraryWork(slug, chapter),
  );
  const didOpen = useEffectEvent(() => {
    if (!loaded) onOpened(target.slug);
  });
  useEffect(() => {
    let ignore = false;
    async function run() {
      const { chapter, restore } = request;
      let retryDefault = false;
      try {
        const content = await fetchWork(target.slug, chapter);
        if (ignore) return;
        if (restore && chapter && !content) {
          retryDefault = true;
          return;
        }
        if (
          !content ||
          content.slug !== target.slug ||
          (request.toc && request.toc.origin.workSlug !== content.slug) ||
          content.allowBookshelf !== false ||
          (!content.sanitizedHtml?.trim() && !content.paragraphs?.length)
        )
          throw new Error();
        const mismatch = !!chapter && chapterOf(content) !== chapter;
        if (!restore && mismatch) throw new Error();
        if (request.fallback || mismatch) savePlace(content, 0);
        didOpen();
        request.onArrive?.();
        // The keyed article is about to unmount. Keep focus on its persistent frame
        // only if the reader hasn't moved to another control while loading.
        const frame = request.focusFrame;
        if (frame?.contains(document.activeElement) && !frame.closest("[inert]")) {
          frame.focus({ preventScroll: true });
        }
        setLoaded({ work: content, ratio: mismatch ? 0 : request.ratio, toc: request.toc });
      } catch (error) {
        if (ignore) return;
        const code = error instanceof Error ? error.message : error;
        retryDefault = !!(restore && chapter && (code === "not_found" || code === "http_404"));
        if (request.toc?.kind === "return") setFailure("原章节暂时无法打开");
        else if (!retryDefault)
          setFailure(chapter ? "暂时无法打开这一章。" : "暂时无法打开这篇作品。");
      } finally {
        if (!ignore) {
          // Replace the request so a manual retry never replays the removed chapter.
          if (retryDefault) load({ ratio: 0, fallback: true });
          else setBusy(false);
        }
      }
    }
    void run();
    return () => {
      ignore = true;
    };
  }, [target.slug, request]);
  function navigate(next: RequestPlace) {
    setFailure("");
    setBusy(true);
    load(next);
  }
  return {
    work: loaded?.work ?? null,
    ratio: loaded?.ratio ?? 0,
    arrival: loaded?.toc,
    busy,
    failure,
    navigate,
    retry: () => navigate({ ...request }),
    clearError: () => setFailure(""),
  };
}

// Keep native changes ordered even when the next work replaces this dialog.
let volumeChange = Promise.resolve();
function useLibraryVolume(dialog: React.RefObject<HTMLDialogElement | null>, enabled: boolean) {
  const [foreground, setForeground] = useState(false);
  useLayoutEffect(() => {
    const reader = dialog.current;
    if (!enabled || !reader) return;
    let active = false;
    function intercept(next: boolean) {
      if (active === next) return;
      active = next;
      setForeground(next);
      volumeChange = volumeChange.then(() => getClientPort().setVolumeTurn(next)).catch(() => {});
    }
    // App lock, privacy curtain and global search are modal dialogs outside
    // the reader. A Salon drawer underneath the reader may still be open.
    function sync() {
      const focused = document.activeElement?.closest("dialog[open]");
      intercept(
        !!reader?.open &&
          !document.hidden &&
          document.hasFocus() &&
          (!focused || focused === reader),
      );
    }
    const release = () => intercept(false);
    sync();
    document.addEventListener("focusin", sync);
    document.addEventListener("toggle", sync, true);
    document.addEventListener("visibilitychange", sync);
    reader.addEventListener("close", release);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    window.addEventListener("pageshow", sync);
    return () => {
      document.removeEventListener("focusin", sync);
      document.removeEventListener("toggle", sync, true);
      document.removeEventListener("visibilitychange", sync);
      reader.removeEventListener("close", release);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", release);
      window.removeEventListener("pagehide", release);
      window.removeEventListener("pageshow", sync);
      release();
    };
  }, [dialog, enabled]);
  return enabled && foreground;
}

export function LibraryWorkReader(props: Props) {
  return <LibraryReaderSession key={props.target.slug} {...props} />;
}

function LibraryReaderSession(props: Props) {
  const { target, view, onClose, onRead, onFollow } = props;
  const {
    work,
    ratio: initial,
    arrival,
    busy,
    failure,
    navigate,
    retry,
    clearError,
  } = useLibraryChapter(props);
  const dialog = useRef<HTMLDialogElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  // Unify paper & dimming with the app-wide reader preferences (synced to APP paper by default).
  const [localPrefs, setLocalPrefs] = useState<ReaderTypographyPrefs>(() => ({
    ...view.readerPrefs,
  }));
  const [localDark, setLocalDark] = useState(view.isDark);
  const rawPrefs = resolveTypography(view.onUpdateReaderPrefs ? view.readerPrefs : localPrefs);
  const fontKey = useMemo(
    () => resolveFontAlias(view.customFonts ?? [], rawPrefs.fontKey),
    [view.customFonts, rawPrefs.fontKey],
  );
  const prefs = rawPrefs.fontKey === fontKey ? rawPrefs : { ...rawPrefs, fontKey };
  const dark = view.onToggleDark ? view.isDark : localDark;
  const [panel, setPanel] = useState<LibraryPanel | null>(null);
  const [origin, setOrigin] = useState<TocOrigin | null>(null);
  const [typePage, setTypePage] = useState<TypographyPage>("main");
  const [media, setMedia] = useState<EditorialMedia | null>(null);
  const [excerpt, setExcerpt] = useState<{ quote: string; work: LibraryWorkContent } | null>(null);
  const [notice, notify] = useState("");
  const [hud, setHud] = useState(true);
  const blocked = !!(panel || media || excerpt);
  const fonts = useMemo(
    () => readingFonts(view.customFonts, prefs.fontKey),
    [view.customFonts, prefs.fontKey],
  );
  const font = useReaderFont(prefs.fontKey, fonts, notify);
  const proseFamily = prefs.usePublisherStyles ? "var(--font-body-serif)" : font.cssFamily;
  const palette = useMemo(
    () =>
      resolveReadingPaperPalette({
        isDark: dark,
        dayPaper: prefs.dayPaper,
        nightPaper: prefs.nightPaper,
        extraDim: dark ? prefs.extraDim : 0,
        ...(view.interfacePaper ? { interfacePaper: view.interfacePaper } : {}),
      }),
    [dark, prefs.dayPaper, prefs.nightPaper, prefs.extraDim, view.interfacePaper],
  );
  const vars = {
    ...getReadingSurfaceCssVars(palette),
    ...typographyVars(prefs),
    "--local-mark-strength": markStrength(palette) + "%",
    "--ps-reader-font": proseFamily,
    "--leaf-size":
      resolveOpticalFontSize(prefs.fontSizePx, font.opticalScale, getFontCustomScale(font.key)) +
      "px",
    "--leaf-leading": prefs.lineHeight,
    "--leaf-margin": { compact: 16, standard: 26, wide: 40 }[prefs.marginPreset] + "px",
    colorScheme: dark ? "dark" : "light",
  } as CSSProperties;
  const pages = useLibraryPages(work, initial, prefs, proseFamily, () => {
    if (!arrival || !work || arrival.origin.workSlug !== work.slug) return;
    if (arrival.kind === "jump") setOrigin((saved) => saved ?? arrival.origin);
    else if (chapterOf(work) === arrival.origin.chapter)
      setOrigin((saved) => (saved === arrival.origin ? null : saved));
  });
  const { frame, article, layout, ratio } = pages;
  const { passage, dismiss } = usePassage(frame, blocked || !work);
  const [readingFocus, setReadingFocus] = useLocalChoice("ps_v3_reading_focus", focusModes, "off");
  useReadingFocus(
    frame,
    readingFocus,
    blocked || !!passage || busy || !!failure,
    layout.paged,
    layout.vertical,
    work,
  );
  const marks = useRef<ReturnType<typeof attachLocalMarks>>(undefined);
  const updateMarkPaint = useRef<() => void>(undefined);
  const [colorRange, setColorRange] = useState<Range | null>(null);
  const [custom, setCustom] = useState("#a5adba");
  if (!passage && colorRange) setColorRange(null);
  const strength = markStrength(palette);
  const { sheet, ink1, ink2 } = palette;
  useLayoutEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(".ps-editorial-html");
    if (!root || !work || (view.isLoggedIn && !view.accountScope)) return;
    rememberLibraryWorkMeta(
      work.slug,
      work.title,
      work.penNames?.filter(Boolean).join("、") || work.penName || "",
      chapterOf(work) ?? undefined,
      work.currentChapter?.title || work.toc.find((item) => item.isCurrent)?.title || "",
    );
    const store = attachLocalMarks(
      root,
      JSON.stringify(["library", view.accountScope ?? "guest", work.slug, chapterOf(work)]),
      () => ({ sheet, ink1, ink2, dark, strength }),
    );
    if (!store) return;
    marks.current = store;
    // reader-core registers each local hex as a named highlight. Scope the
    // V3 stroke override to this work, leaving stored colors and fills intact.
    const strokes = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, strokes];
    const repaint = () => {
      const rules: string[] = [];
      CSS.highlights.forEach((highlight, name) => {
        const match = /^ps-mark-\d+-([\da-f]{6})$/i.exec(name);
        if (!match) return;
        const first = highlight.values().next().value;
        if (!first || !root.contains(first.startContainer)) return;
        const { stroke } = customMarkPaint(`#${match[1]}`, palette);
        rules.push(
          `.ps-library-dialog .ps-editorial-html *::highlight(${name}),.ps-library-dialog .ps-editorial-html::highlight(${name}){text-decoration:underline ${stroke}}`,
        );
      });
      strokes.replaceSync(rules.join("\n"));
    };
    updateMarkPaint.current = repaint;
    repaint();
    window.addEventListener("storage", repaint);
    return () => {
      window.removeEventListener("storage", repaint);
      updateMarkPaint.current = undefined;
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== strokes);
      store?.dispose();
      marks.current = undefined;
    };
  }, [
    article,
    work,
    view.accountScope,
    view.isLoggedIn,
    sheet,
    ink1,
    ink2,
    dark,
    strength,
    palette,
  ]);
  function mark(color: Parameters<NonNullable<ReturnType<typeof attachLocalMarks>>["save"]>[1]) {
    if (!passage || !marks.current?.save(passage.anchor.range, color)) {
      notify("无法在本机保存标注");
      return;
    }
    updateMarkPaint.current?.();
    dismiss();
  }
  const { prev, next } = work ? neighbours(work) : { prev: null, next: null };
  const authors =
    work?.penNames
      ?.map((name) => name.trim())
      .filter(Boolean)
      .join("、") ||
    work?.penName?.trim() ||
    "";
  const current = work?.currentChapter?.title || work?.toc.find((item) => item.isCurrent)?.title;
  const title = current || work?.title || target.title;
  const count = work ? work.sidenotes.length + work.backlinks.length + work.comments.length : 0;
  const multi = (work?.toc.length ?? 0) > 1;

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const unregister = registerLibraryReaderActive(el);
    const onClose = () => {
      if (!el.open) unregister();
    };
    el.addEventListener("close", onClose);
    el.focus({ preventScroll: true });
    return () => {
      el.removeEventListener("close", onClose);
      unregister();
      el.close();
    };
  }, []);
  const chrome = useReaderChrome(
    surface,
    view.chromeController,
    palette.sheet,
    !dark,
    prefs.immersiveHideStatusBar,
    notify,
  );
  const display = useReaderDisplay(chrome);
  const hideHud = useCallback(() => setHud(false), []);
  useReaderIdle(surface, hud && !!work, blocked || !!passage || busy || !!failure, hideHud);
  const [atEnd, setAtEnd] = useState(false);
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el || layout.paged) return;
    const measure = () =>
      setAtEnd(
        layout.vertical
          ? el.scrollWidth - el.clientWidth + el.scrollLeft <= 1
          : el.scrollHeight - el.clientHeight - el.scrollTop <= 1,
      );
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (article.current) observer.observe(article.current);
    el.addEventListener("scroll", measure);
    measure();
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [frame, article, layout.paged, layout.vertical, work]);
  function update(patch: Partial<ReaderTypographyPrefs>) {
    pages.retain();
    setLocalPrefs((old) => ({ ...old, ...patch }));
    if (Object.keys(patch).length) view.onUpdateReaderPrefs?.(patch);
  }
  const controls = {
    book: { title: work?.title ?? target.title, author: authors },
    prefs,
    chrome,
    isDark: dark,
    ...(view.interfacePaper ? { interfacePaper: view.interfacePaper } : {}),
    onUpdatePrefs: update,
    onToggleDark: view.onToggleDark ?? (() => setLocalDark(!dark)),
    ...(view.onImportCustomFont ? { onImportCustomFont: view.onImportCustomFont } : {}),
    ...(view.onImportCustomFontFiles
      ? { onImportCustomFontFiles: view.onImportCustomFontFiles }
      : {}),
    ...(view.onImportCustomFontFile ? { onImportCustomFontFile: view.onImportCustomFontFile } : {}),
    ...(view.onRemoveCustomFont ? { onRemoveCustomFont: view.onRemoveCustomFont } : {}),
    ...(view.onRemoveCustomFonts && { onRemoveCustomFonts: view.onRemoveCustomFonts }),
    onNotify: (message: string) => notify(message),
  } satisfies Pick<
    TypographyReader,
    | "prefs"
    | "chrome"
    | "isDark"
    | "interfacePaper"
    | "onUpdatePrefs"
    | "onToggleDark"
    | "onImportCustomFont"
    | "onImportCustomFontFiles"
    | "onImportCustomFontFile"
    | "onRemoveCustomFont"
    | "onRemoveCustomFonts"
    | "onNotify"
  > & { book: Pick<TypographyReader["book"], "title" | "author"> };

  useReaderSelectionMenu(dialog, view.onSelectionMenuSuppressed, blocked || !work);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => notify(""), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function openPanel(value: LibraryPanel | null) {
    dismiss();
    setTypePage("main");
    setPanel(value);
  }
  function chapter(slug: string, direction?: -1 | 1, toc?: TocAction, targetRatio?: number) {
    if (!work || busy) return;
    openPanel(null);
    const ratio =
      targetRatio !== undefined
        ? Math.max(0, Math.min(1, targetRatio))
        : toc?.kind === "return"
          ? toc.origin.ratio
          : direction === -1
            ? 1
            : 0;
    const prose = frame.current;
    if (chapterOf(work) === slug) {
      if (!pages.seek(ratio)) {
        if (toc?.kind === "return") notify("原章节暂时无法打开");
        return;
      }
      clearError();
      hideHud();
      if (toc) setOrigin(toc.kind === "jump" ? toc.origin : null);
    } else {
      navigate({
        chapter: slug,
        ratio,
        toc,
        onArrive: hideHud,
        focusFrame: prose?.contains(document.activeElement) ? prose : null,
      });
    }
  }
  function selectFromToc(slug: string) {
    if (!work || busy) return;
    const from = chapterOf(work);
    if (origin || !from) return chapter(slug);
    const ratio = pages.getRatio();
    if (from === slug && ratio === 0) return openPanel(null);
    chapter(slug, undefined, {
      kind: "jump",
      origin: {
        workSlug: work.slug,
        chapter: from,
        title: work.toc.find((item) => item.slug === from)?.title || title,
        ratio,
      },
    });
  }
  const queue = useTurnQueue(
    (delta) => {
      if (!work || busy || blocked || failure || passage) return;
      const modal = document.activeElement?.closest('dialog[open], [aria-modal="true"]');
      if (modal && modal !== dialog.current) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && frame.current?.contains(selection.anchorNode))
        return;
      const slug = delta > 0 ? next : prev;
      const result = pages.step(delta, !!slug);
      if (result) {
        hideHud();
        return result === true ? undefined : result;
      }
      if (!slug) return;
      chapter(slug, delta);
      return "chapter";
    },
    work,
    blocked || !!failure || !!passage,
  );
  const turn = (delta: -1 | 1) => {
    if (!work || busy || blocked || failure || passage) return false;
    queue.push(delta);
    return true;
  };
  function back() {
    if (media) setMedia(null);
    else if (excerpt) setExcerpt(null);
    else if (panel === "type" && typePage !== "main") setTypePage("main");
    else if (panel) openPanel(null);
    else if (dismiss()) return;
    else if (hud && work) setHud(false);
    else onClose();
  }
  useBackHandler(true, back);
  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" && !["+", "=", "-"].includes(event.key)) return;
    if (readerKeyBlocked(event, dialog)) return;
    if (event.key === "Escape") {
      if (media) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      back();
      return;
    }
    if (blocked || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    update({
      typographyV2: {
        version: 2,
        ...prefs.typographyV2,
        font: {
          ...prefs.typographyV2?.font,
          size: Math.min(48, Math.max(12, prefs.fontSizePx + (event.key === "-" ? -0.5 : 0.5))),
        },
      },
    });
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => handleKey(event);
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  const volume = useLibraryVolume(
    dialog,
    !!work && prefs.volumeKeyTurn && !blocked && !busy && !failure && !passage,
  );
  const libraryWheel = useEffectEvent((event: WheelEvent) => {
    pages.onWheel(event, turn);
  });
  useEffect(() => {
    const el = frame.current;
    if (!el || !layout.paged || blocked) return;
    const listener = (event: WheelEvent) => libraryWheel(event);
    el.addEventListener("wheel", listener, { passive: false });
    return () => el.removeEventListener("wheel", listener);
  }, [frame, layout.paged, blocked, work]);

  const inputs = useReaderInputs({
    zoomImage: (src, alt, gesture) =>
      setMedia({ src, alt, ...(gesture ? { gesture } : { initialScale: 2 }) }),
    ownerDialog: dialog,
    ownerKey: work ? (chapterOf(work) ?? work.slug) : "",
    rtl: layout.vertical,
    blocked: blocked || busy,
    swipe: layout.paged,
    volume,
    oneHand: prefs.oneHandNextOnly,
    zone: display.zone,
    turn,
    queue,
    motion: () => pages.motion.current,
    back,
    toggle: () => setHud((value) => !value),
    dismissSelection: dismiss,
  });
  function generate() {
    if (!work || busy || failure) {
      notify("正文暂时无法制作书摘图");
      return;
    }
    if (passage && !canQuotePassage(frame.current, passage.text)) {
      dismiss();
      notify("请重新选择可见的正文");
      return;
    }
    const text = passage?.text ?? visibleExcerpt(frame.current);
    openPanel(null);
    if (text) setExcerpt({ quote: text, work });
    else notify("请先选中一段正文");
  }
  async function copyOrLookup(text: string, lookup: boolean) {
    dismiss();
    try {
      if (lookup) {
        if (!(await view.onOpenSystemLookup?.(text))) notify("暂时无法查词");
      } else {
        await navigator.clipboard.writeText(text);
        notify("已复制");
      }
    } catch {
      notify(lookup ? "暂时无法查词" : "复制失败，请重试");
    }
  }
  const workPct = pages.snapshot?.percent ?? Math.round(ratio * 1000) / 10;
  const scrubValue = Math.round(workPct * 10);
  const pct = workPct;
  const pctText = formatWholeBookPercent(pct);
  const lastPage = layout.paged ? pages.pages === 1 || ratio >= 1 : atEnd;
  const shown = (hud || !work) && !passage && !blocked;
  const { title: runningTitle, warning } = useRunningNotice(
    props.readerSyncNotice === undefined ? view.readerSyncNotice : props.readerSyncNotice,
    frame,
    !!work && display.showHeader && !hud && !blocked && !passage && !busy && !failure,
    dialog,
  );
  const actions = [
    { key: "toc", label: "目录", icon: "list" },
    { key: "search", label: "搜索", icon: "search" },
    { key: "type", label: "排版", icon: "type" },
    { key: "related", label: "边注与关联", icon: "message-circle" },
    { key: "excerpt", label: "书摘图", icon: "image" },
  ] as const;
  return (
    <dialog
      ref={dialog}
      data-ps-library-reader="true"
      aria-label={target.title}
      data-reading-surface="true"
      className="ps-library-dialog ps-reader-root"
      style={vars}
      onCancel={(event) => {
        event.preventDefault();
        back();
      }}
    >
      <div
        className="ps-library-surface motion-safe:animate-[ps-panel-enter_180ms_ease-out]"
        ref={surface}
      >
        {!!view.customFonts?.length && <ReaderFontFaces fonts={view.customFonts} />}
        <div className="ps-work-loading">
          <TopProgressThread active={busy} />
        </div>
        {work && (
          <>
            <div
              {...inputs}
              className="ps-work-canvas"
              inert={blocked}
              data-mode={layout.vertical ? "vertical" : layout.paged ? "paged" : "scroll"}
              data-folio-visible={display.folioMode !== "off" ? "true" : "false"}
              data-chrome-hidden={chrome.effective === true ? "true" : "false"}
              data-meta-visible={display.showHeader ? "true" : "false"}
              style={{ "--leaf-gap": pages.gap + "px" } as CSSProperties}
            >
              <div
                className="ps-work-frame"
                data-mode={layout.vertical ? "vertical" : layout.paged ? "paged" : "scroll"}
                ref={frame}
                onScroll={pages.onScroll}
                tabIndex={0}
                aria-label="作品正文"
              >
                <article
                  key={chapterOf(work)}
                  ref={article}
                  className="ps-work-leaf"
                  data-reading-focus={readingFocus}
                >
                  <BookTitleBlock work={work} authors={authors} />
                  <RichEditorialHtml
                    html={work.sanitizedHtml}
                    paragraphs={work.paragraphs}
                    sidenotes={work.sidenotes}
                    onMedia={setMedia}
                    onRead={onRead}
                  />
                  <ChapterEnd work={work} onRead={onRead} />
                </article>
              </div>
              {layout.paged && !shown && !blocked && (
                <>
                  <button
                    type="button"
                    aria-label="上一页"
                    data-reader-interactive="true"
                    className="reader-edge-nav reader-edge-nav--prev"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (event.detail > 0) {
                        event.currentTarget.blur();
                        frame.current?.focus({ preventScroll: true });
                      }
                      turn(-1);
                    }}
                  >
                    <Icon name="chevron-left" size={20} />
                  </button>
                  <button
                    type="button"
                    aria-label="下一页"
                    data-reader-interactive="true"
                    className="reader-edge-nav reader-edge-nav--next"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (event.detail > 0) {
                        event.currentTarget.blur();
                        frame.current?.focus({ preventScroll: true });
                      }
                      turn(1);
                    }}
                  >
                    <Icon name="chevron-right" size={20} />
                  </button>
                </>
              )}
            </div>
            {!shown && !blocked && (
              <>
                {display.line.enabled && <ReaderFilament overallPercent={pct} quiet />}
                {display.showHeader && (
                  <div ref={runningTitle} className="reader-running ps-ui-label">
                    {warning ? (
                      <span className="reader-sync-warning" data-kind={warning.kind}>
                        {warning.text}
                      </span>
                    ) : (
                      <span className="truncate">{title}</span>
                    )}
                  </div>
                )}
                {!lastPage && pages.folio && display.folioMode !== "off" && (
                  <div className="reader-running reader-folio ps-ui-label ps-tabular">
                    {formatFolio(display.folioMode, pages.folio, layout.paged ? undefined : pct)}
                  </div>
                )}
                {lastPage && (
                  <div className="reader-finis" data-visible="true">
                    <button
                      type="button"
                      disabled={busy}
                      title={
                        next ? work.toc.find((item) => item.slug === next)?.title : "读完并返回"
                      }
                      onClick={() => (next ? chapter(next) : onClose())}
                    >
                      <span className="reader-finis-title">{next ? "下一章" : "读完"}</span>
                      <Icon name={next ? "arrow-right" : "check"} size={20} />
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        )}
        <div className="ps-work-hud" data-visible={shown} inert={!shown}>
          <header className="ps-work-top gap-2">
            <button type="button" className={control} onClick={onClose} aria-label="返回">
              <Icon name="arrow-left" size={20} />
            </button>
            <span className="ps-ui-label min-w-0 flex-1 truncate text-center">{title}</span>
            {work && (
              <button
                type="button"
                className={control}
                aria-label="更多"
                onClick={() => openPanel("more")}
              >
                <Icon name="more-horizontal" size={20} />
              </button>
            )}
          </header>
          {work && (
            <footer className="ps-work-bottom">
              <div className="mx-auto flex min-h-12 max-w-[760px] items-center gap-2">
                {multi && (
                  <button
                    className={control}
                    type="button"
                    onClick={() => prev && chapter(prev)}
                    disabled={!prev || busy}
                  >
                    上一章
                  </button>
                )}
                <input
                  type="range"
                  className="ps-range min-w-[44px] flex-1"
                  aria-label="阅读进度"
                  style={{ "--range-pct": pct + "%" } as CSSProperties}
                  min={0}
                  max={1000}
                  value={scrubValue}
                  aria-valuetext={pctText}
                  onChange={(e) => {
                    const targetFrac = e.currentTarget.valueAsNumber / 1000;
                    if (multi && pages.snapshot && work.toc.length > 1) {
                      const resolved = pages.resolveWholeWork(targetFrac);
                      if (resolved && resolved.slug !== chapterOf(work)) {
                        chapter(resolved.slug, undefined, undefined, resolved.chapterFraction);
                        return;
                      }
                      if (resolved) {
                        pages.seek(resolved.chapterFraction);
                        return;
                      }
                    }
                    pages.seek(targetFrac);
                  }}
                />
                <span className="ps-ui-label ps-tabular w-[6ch] shrink-0 text-right">
                  {pctText}
                </span>
                {multi && (
                  <button
                    className={control}
                    type="button"
                    onClick={() => next && chapter(next)}
                    disabled={!next || busy}
                  >
                    下一章
                  </button>
                )}
              </div>
              <div className="mx-auto flex max-w-[760px]">
                {actions.map((action) =>
                  action.key === "toc" && !work.toc.length && !origin ? null : (
                    <button
                      type="button"
                      key={action.key}
                      className="ps-ui-label ps-pressable flex-1"
                      onClick={() =>
                        action.key === "excerpt" ? generate() : openPanel(action.key)
                      }
                    >
                      <span className="relative">
                        <Icon name={action.icon} size={20} />
                        {action.key === "related" && count > 0 && (
                          <span className="ps-work-count translate-x-full">
                            {count > 99 ? "99+" : count}
                          </span>
                        )}
                      </span>
                      {action.label}
                    </button>
                  ),
                )}
              </div>
            </footer>
          )}
        </div>
        {!work && busy && (
          <div className="ps-work-message rounded-[2px]!">
            <Feedback>正在打开作品…</Feedback>
          </div>
        )}
        {failure && (
          <div className="ps-work-message rounded-[2px]!">
            <Feedback error={failure} />
            <button type="button" className="ps-cta ps-cta--compact" onClick={retry}>
              重试
            </button>
            {work && (
              <button type="button" className={control} onClick={clearError}>
                继续阅读
              </button>
            )}
          </div>
        )}
        {passage && !blocked && (
          <ReaderOverlayHost label="选中文字操作" anchor={passage.anchor} library>
            <div className="ps-passage ps-ui-label touch-manipulation">
              {colorRange === passage.anchor.range ? (
                <>
                  {HIGHLIGHT_SWATCHES.map((item) => (
                    <button
                      key={item.color}
                      type="button"
                      aria-label={item.label}
                      onClick={() => mark({ color: item.color === "gray" ? "blue" : item.color })}
                    >
                      <span
                        className="size-5 rounded-full border border-[var(--border-control)]"
                        style={{ backgroundColor: dark ? item.nightHex : item.dayHex }}
                      />
                    </button>
                  ))}
                  <label className="ps-custom-dot">
                    <span style={{ backgroundColor: custom }} aria-hidden="true">
                      +
                    </span>
                    <input
                      type="color"
                      aria-label="自选颜色"
                      value={custom}
                      onChange={(e) => setCustom(e.currentTarget.value)}
                    />
                  </label>
                  <button type="button" onClick={() => mark({ customColor: custom })}>
                    应用
                  </button>
                  <button type="button" onClick={() => mark(null)}>
                    清除
                  </button>
                </>
              ) : (
                <>
                  {passage.canMark &&
                    (!view.isLoggedIn || !!view.accountScope) &&
                    typeof Highlight !== "undefined" && (
                      <button type="button" onClick={() => setColorRange(passage.anchor.range)}>
                        本机标注
                      </button>
                    )}
                  <button type="button" onClick={() => void copyOrLookup(passage.text, false)}>
                    复制
                  </button>
                  <button type="button" onClick={generate}>
                    生成书摘图
                  </button>
                  {view.onOpenSystemLookup && (
                    <button type="button" onClick={() => void copyOrLookup(passage.text, true)}>
                      查词
                    </button>
                  )}
                </>
              )}{" "}
            </div>
          </ReaderOverlayHost>
        )}
        {/* The shared drawer only reads title and author from its book preview. */}
        {work && panel === "type" && (
          <ReaderTypographyDrawer
            {...(view.onRemoveCustomFonts && { onRemoveCustomFonts: view.onRemoveCustomFonts })}
            display={display}
            readingFocus={readingFocus}
            onReadingFocusChange={setReadingFocus}
            reader={controls as TypographyReader}
            page={typePage}
            setPage={setTypePage}
            fonts={fonts}
            sample={sampleSentence(work.paragraphs)}
            activeFont={font}
            direction={null}
            setDirection={() => {}}
            close={() => (typePage === "main" ? openPanel(null) : setTypePage("main"))}
          />
        )}
        {work && panel && panel !== "type" && (
          <LibraryReaderDrawers
            panel={panel}
            work={work}
            onClose={() => openPanel(null)}
            onChapter={selectFromToc}
            article={article}
            onMatch={(range) => {
              openPanel(null);
              pages.jump(range);
              hideHud();
            }}
            returnPoint={
              origin && {
                title: origin.title,
                ratio: origin.ratio,
                busy,
                onReturn: () => chapter(origin.chapter, undefined, { kind: "return", origin }),
                onDiscard: () => {
                  setOrigin(null);
                  clearError();
                },
              }
            }
            onFollow={onFollow}
            onExcerpt={generate}
            display={display}
          />
        )}
        {media && <EditorialMediaOverlay media={media} onClose={() => setMedia(null)} />}
        {work && excerpt && (
          <ExcerptCardModal
            activeFont={font}
            open
            onClose={() => setExcerpt(null)}
            brandKind="library_work"
            quote={excerpt.quote}
            source={{
              // The library endpoint returns published works to the public audience.
              visibility: "public",
              available: !busy && !failure && work === excerpt.work && work.slug === target.slug,
              canShareNote: false,
            }}
            bookTitle={work.title}
            author={authors}
            {...(current ? { chapterTitle: current } : {})}
            {...(view.onSavePng ? { onSavePng: view.onSavePng } : {})}
            {...(view.onSharePng ? { onSharePng: view.onSharePng } : {})}
            {...(view.onCopyPng ? { onCopyPng: view.onCopyPng } : {})}
          />
        )}
        {notice && (
          <div className="ps-work-message ps-ui-label rounded-[2px]!" role="status">
            {notice}
          </div>
        )}
      </div>
    </dialog>
  );
}
