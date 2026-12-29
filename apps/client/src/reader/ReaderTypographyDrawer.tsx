import type { ComponentProps } from "react";
import { DisplayOptions, type ReaderDisplay } from "./ReaderDisplay";
import { typographyScales, resetTypographyField, type TypographyField } from "@powlshaw/contracts";
import { LocalFontPicker } from "../components/reading/LocalFontPicker";
import {
  ensureFace,
  faceFamily,
  fontCoverage,
  getFontCustomScale,
  hasManualFontScale,
  listFavoriteFontKeys,
  listRecentFontKeys,
  recordRecentFont,
  removeSavedLocalFamily,
  resetFontCustomScale,
  sampleSentence,
  setFontCustomScale,
  toggleFavoriteFont,
} from "../lib/local-fonts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusModes, type ReadingFocusMode } from "./useReadingFocus";
import { PreciseTypography, defaultFields } from "./PreciseTypography";
import {
  legacySize,
  marginWidths,
  typographyValue,
  resolveTypography,
  quickMargins,
} from "../lib/typography";
import { activeBookTypography } from "../lib/bookTypography";
import { publisherMessages } from "./publisherStyles";
import { mergeTypographyOverrides, type TypographyOverride } from "@powlshaw/contracts";
import { publisherMode, type PublisherMode } from "./publisherStyles";
import { readerColumns } from "./readerAnchor";
import { Icon, WarmDrawer, WarmSwitch } from "@/components/primitives";
import { fontImportNotice, importFontFiles, isTauriRuntime } from "@/ports/client-port";
import {
  DAY_READING_PAPERS,
  ensureOptionalReadingFontsLoaded,
  isFollowingAppPaper,
  NIGHT_READING_PAPERS,
  resolveReadingPaperPalette,
  resolveReadingPaperSlot,
  type ReadingFontPreset,
} from "@/lib/v3-tokens";
import type { BookTypographyOverride, ReaderTypographyPrefs } from "@/ports/types";
import type { UnifiedReaderViewProps } from "./UnifiedReaderView";
import type { ComicDirection, ComicDisplay } from "./ReaderComicView";
import { FontComparison } from "./FontComparison";

export { ReaderFontFaces, readingFonts } from "../components/reading/ReaderFontFaces";

export type TypographyPage =
  "main" | "fonts" | "display" | "precision" | "publisher" | "margins" | "paragraph";

// Only these fields have a per-book representation. Paper, dimming and device
// controls always go through the original global writer, even in a mixed patch.
function updateTypography(
  reader: UnifiedReaderViewProps,
  patch: Partial<ReaderTypographyPrefs>,
  bookScope: boolean,
  reset: TypographyField[] = [],
) {
  const local = bookScope && reader.onUpdateBookTypography;
  const extra: TypographyOverride = { version: 2 };
  if (patch.fontKey)
    extra.font = {
      family: patch.fontKey,
      publisherMode: publisherMode(reader.prefs) === "uniform" ? "uniform" : "smart",
    };
  if (patch.fontSizePx !== undefined) extra.font = { ...extra.font, size: patch.fontSizePx };
  if (patch.lineHeight !== undefined) extra.paragraph = { lineHeight: patch.lineHeight };
  if (patch.marginPreset) {
    const width = marginWidths[patch.marginPreset];
    extra.layout = { margins: { left: width, right: width } };
  }
  if (patch.writingDirection)
    extra.layout = { ...extra.layout, writingDirection: patch.writingDirection };
  if (patch.pageTurnMode) extra.navigation = { turnMode: patch.pageTurnMode };
  const edits = mergeTypographyOverrides(extra, patch.typographyV2 ?? { version: 2 });
  if (Object.keys(edits).length > 1) {
    patch = {
      ...patch,
      typographyV2: edits,
      ...(edits.font?.size !== undefined && { fontSizePx: edits.font.size }),
      ...(edits.font?.family && { fontKey: edits.font.family, usePublisherStyles: false }),
      ...(edits.paragraph?.lineHeight && { lineHeight: edits.paragraph.lineHeight }),
      ...(edits.layout?.columns && { twoColumnDesktop: edits.layout.columns !== "single" }),
      ...(edits.layout?.writingDirection && {
        writingDirection:
          edits.layout.writingDirection === "vertical-rl" ? "vertical-rl" : "horizontal",
      }),
      ...(edits.navigation?.turnMode && { pageTurnMode: edits.navigation.turnMode }),
    };
  }
  if (!local) {
    reader.onUpdatePrefs(
      patch.typographyV2
        ? {
            ...patch,
            typographyV2: reset
              .filter((field) => field === "top" || field === "bottom")
              .reduce(
                (fields, field) => resetTypographyField(fields, field),
                mergeTypographyOverrides(
                  reader.globalPrefs?.typographyV2 ?? reader.prefs.typographyV2 ?? { version: 2 },
                  edits,
                ),
              ),
          }
        : patch,
    );
    return;
  }
  const {
    fontKey,
    usePublisherStyles,
    fontSizePx,
    lineHeight,
    marginPreset,
    writingDirection,
    pageTurnMode,
    twoColumnDesktop,
    typographyV2,
    ...global
  } = patch;
  const book: BookTypographyOverride = {
    ...(typographyV2 && { typographyV2 }),
    ...(fontKey !== undefined && { fontFamily: fontKey }),
    ...(usePublisherStyles !== undefined && { usePublisherStyles }),
    ...(fontSizePx !== undefined && { fontSizePx: legacySize(fontSizePx) }),
    ...(lineHeight !== undefined && { lineHeight }),
    ...(marginPreset !== undefined && { marginLevel: marginPreset }),
    ...(writingDirection !== undefined && { layoutMode: writingDirection }),
    ...(pageTurnMode !== undefined && { pageTurnAnimation: pageTurnMode }),
    ...(twoColumnDesktop !== undefined && { spreadColumns: twoColumnDesktop ? 2 : 1 }),
  };
  if (Object.keys(book).length) {
    // First edit under "仅本书" immediately activates and previews the per-book override.
    void local({ ...book, enabled: true });
  }
  if (Object.keys(global).length) reader.onUpdatePrefs(global);
}

type Pin = { active: boolean; toggle: () => void; blocked: boolean };
type Props = {
  pin?: Pin | undefined;
  display: ReaderDisplay;
  reader: UnifiedReaderViewProps;
  page: TypographyPage;
  setPage: (page: TypographyPage) => void;
  fonts: readonly ReadingFontPreset[];
  activeFont: ReadingFontPreset;
  sample?: string;
  direction: ComicDirection | null;
  setDirection: (value: ComicDirection) => void;
  comicDisplay?: ComicDisplay;
  readingFocus?: ReadingFocusMode;
  onReadingFocusChange?: (mode: ReadingFocusMode) => void;
  resumeCue?: boolean;
  onResumeCueChange?: (enabled: boolean) => void;
  close: () => void;
};

const modes = [
  ["cover", "覆盖"],
  ["slide", "平移"],
  ["none", "无动画"],
  ["scroll", "滚动"],
] as const;

const flatRowClass = "flex min-h-11 items-center gap-1 border-b border-[var(--border-hair)]";
const flatChoiceButton = "reader-action reader-choice";
function LayoutOptions({
  reader,
  direction,
  setDirection,
  comicDisplay,
}: Pick<Props, "reader" | "direction" | "setDirection" | "comicDisplay">) {
  const { prefs, onUpdatePrefs: update } = reader;
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (direction) return;
    const frame =
      document.querySelector(".ps-work-frame") ?? document.querySelector(".reader-frame");
    if (!frame) return;
    const read = () => setNarrow(frame.hasAttribute("data-columns-narrow"));
    read();
    const observer = new MutationObserver(read);
    observer.observe(frame, { attributes: true, attributeFilter: ["data-columns-narrow"] });
    return () => observer.disconnect();
  }, [direction]);
  const vertical = !direction && prefs.writingDirection === "vertical-rl";
  return (
    <>
      <div
        className="reader-quick-row"
        role="group"
        aria-label={direction ? "漫画方向" : "翻页方式"}
      >
        {!direction && <span>翻页</span>}
        {direction
          ? (
              [
                ["rtl", "从右向左"],
                ["ltr", "从左向右"],
                ["strip", "条漫长卷"],
              ] as const
            ).map(([key, label]) => (
              <button
                type="button"
                key={key}
                className={flatChoiceButton}
                aria-pressed={direction === key}
                onClick={() => setDirection(key)}
              >
                {label}
              </button>
            ))
          : modes.map(([key, label]) => (
              <button
                type="button"
                key={key}
                className={flatChoiceButton}
                aria-pressed={prefs.pageTurnMode === key}
                onClick={() => update({ pageTurnMode: key })}
              >
                {label}
              </button>
            ))}
      </div>{" "}
      {direction && direction !== "strip" && comicDisplay && (
        <>
          <div className={flatRowClass} role="group" aria-label="每屏页数">
            {(
              [
                ["auto", "自动"],
                ["single", "单页"],
                ["spread", "双页"],
              ] as const
            ).map(([mode, label]) => (
              <button
                type="button"
                key={mode}
                className={flatChoiceButton}
                aria-pressed={comicDisplay.mode === mode}
                onClick={() => comicDisplay.setMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>
          {comicDisplay.single && (
            <div className={flatRowClass} role="group" aria-label="单页显示">
              {(
                [
                  ["fit-page", "整页"],
                  ["fit-width", "适合宽度"],
                ] as const
              ).map(([fit, label]) => (
                <button
                  type="button"
                  key={fit}
                  className={flatChoiceButton}
                  aria-pressed={comicDisplay.fit === fit}
                  onClick={() => comicDisplay.setFit(fit)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {!direction && (
        <>
          <div role="group" aria-label="布局" className="reader-quick-row">
            <span>布局</span>
            {(
              [
                ["auto", "自动"],
                ["single", "单栏"],
                ["double", "双栏"],
              ] as const
            ).map(([columns, label]) => (
              <button
                type="button"
                className={flatChoiceButton}
                aria-label={label}
                key={columns}
                aria-pressed={readerColumns(prefs) === columns}
                onClick={() => update({ typographyV2: { version: 2, layout: { columns } } })}
              >
                <span>
                  {label}
                  {columns === "double" &&
                    narrow &&
                    !vertical &&
                    prefs.pageTurnMode !== "scroll" && (
                      <span className="ps-ui-label block text-[12px] sm:hidden">宽度不足</span>
                    )}
                </span>
              </button>
            ))}
            <button
              type="button"
              className={flatChoiceButton}
              aria-pressed={vertical}
              onClick={() => update({ writingDirection: vertical ? "horizontal" : "vertical-rl" })}
            >
              竖排
            </button>
          </div>
          {vertical || prefs.pageTurnMode === "scroll" ? (
            <p className="ps-ui-label reader-layout-note" role="status">
              {vertical ? "竖排时左右滚动" : "滚动时使用单栏"}，保留栏数设置。
            </p>
          ) : (
            narrow && (
              <p className="ps-ui-label reader-layout-note hidden sm:block" role="status">
                当前可用宽度不足，暂时使用单栏。
              </p>
            )
          )}
        </>
      )}
    </>
  );
}

function Stepper({
  name,
  value,
  change,
}: {
  name: "size" | "lineHeight" | "left";
  value: number;
  change: (n: number) => void;
}) {
  const [min, max, step] = typographyScales[name];
  const label = { size: "字号", lineHeight: "行距", left: "边距" }[name];
  const size = name === "size";
  const adjust = (by: number) =>
    change(Number(Math.max(min, Math.min(max, (Math.round(value / step) + by) * step)).toFixed(2)));
  return (
    <div className="reader-step" role="group" aria-label={label}>
      <span className={size ? "reader-size-label" : ""}>{label}</span>
      <button
        type="button"
        className="reader-action"
        aria-label={"减小" + label}
        disabled={value <= min}
        onClick={() => adjust(-1)}
      >
        {size ? "A−" : "−"}
      </button>
      <output className="ps-tabular">{value}</output>
      <button
        type="button"
        className="reader-action"
        aria-label={"增大" + label}
        disabled={value >= max}
        onClick={() => adjust(1)}
      >
        {size ? "A＋" : "＋"}
      </button>
    </div>
  );
}

function isEpub(reader: UnifiedReaderViewProps) {
  return reader.book.format === "EPUB" || reader.book.format === "FIXED_EPUB";
}
function modePatch(mode: PublisherMode) {
  return {
    usePublisherStyles: mode === "preserve",
    typographyV2: { version: 2 as const, font: { publisherMode: mode } },
  };
}

function PublisherOptions({ reader }: { reader: UnifiedReaderViewProps }) {
  const [pending, setPending] = useState(false);
  const rawMode = publisherMode(reader.prefs);
  const mode = rawMode === "body" ? "smart" : rawMode;
  const reselect = reader.onReselectOriginal;
  const status =
    reader.publisherStatus ??
    reader.chapters.find((ch) => ch.publisherStatus)?.publisherStatus ??
    (reader.chapters.some((ch) => ch.publisherUnavailable) ? "reselect_required" : undefined);
  const options: readonly {
    value: "smart" | "preserve" | "uniform";
    title: string;
    hint: string;
  }[] = [
    {
      value: "smart",
      title: "智能排版（推荐）",
      hint: "正文与引文统一采用你的字体与字号，自动协调标题、诗歌、注音与固定版式。",
    },
    {
      value: "preserve",
      title: "保留原书样式",
      hint: "优先还原书籍原始字体、字号与段距设置。",
    },
    {
      value: "uniform",
      title: "强制统一排版",
      hint: "最大程度清除杂乱的原书字体与字号差异（固定版式除外）。",
    },
  ];
  return (
    <div className="space-y-3 py-1">
      <div role="radiogroup" aria-label="原书排版模式" className="grid gap-2">
        {options.map((opt) => {
          const active = mode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              className="flex min-h-[52px] w-full cursor-pointer flex-col items-start gap-0.5 rounded-[var(--ps-radius-control)] border px-3 py-2.5 text-left transition-colors"
              style={{
                borderColor: active ? "var(--accent-vermilion)" : "var(--border-hair)",
                backgroundColor: active ? "var(--bg-whisper)" : "transparent",
              }}
              onClick={() => reader.onUpdatePrefs(modePatch(opt.value))}
            >
              <span className="ps-ui-label text-[14px] font-medium text-[var(--ink-primary)]">
                {opt.title}
              </span>
              <span className="ps-ui-label text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                {opt.hint}
              </span>
            </button>
          );
        })}
      </div>
      {status && (
        <div className={flatRowClass}>
          <span role="status" className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">
            {publisherMessages[status]}
          </span>
          {reselect && status !== "restored" && status !== "no_styles" && (
            <button
              className="reader-action"
              type="button"
              disabled={pending}
              onClick={() => {
                setPending(true);
                void reselect().finally(() => setPending(false));
              }}
            >
              {pending ? "正在核对原书…" : "重新选择原书文件"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FontList({
  reader,
  fonts,
  activeFont,
  local,
  sample = sampleSentence(),
}: Pick<Props, "reader" | "fonts" | "activeFont" | "sample"> & { local: boolean }) {
  const {
    onImportCustomFont,
    onImportCustomFontFiles,
    onImportCustomFontFile,
    onRemoveCustomFont,
    onUpdatePrefs,
    prefs,
    onNotify,
  } = reader;
  const input = useRef<HTMLInputElement>(null);
  const [importStatus, setImportStatus] = useState("");
  const [pending, setPending] = useState<"import" | "remove" | null>(null);
  const busy = pending !== null;
  // A refreshed list can arrive before or after the picker resolves.
  const [initialKeys] = useState(() => new Set(fonts.map((font) => font.key)));
  const newFonts = fonts.filter((font) => !initialKeys.has(font.key));
  const listed = [...newFonts, ...fonts.filter((font) => initialKeys.has(font.key))];
  const [trialKey, setTrialKey] = useState<string | null>(null);
  const comparing = trialKey !== null;
  const current = (isEpub(reader) ? publisherMode(prefs) === "preserve" : prefs.usePublisherStyles)
    ? null
    : activeFont;
  const trial = comparing ? fonts.find((font) => font.key === trialKey) : undefined;

  async function importFont(run: () => Promise<Parameters<typeof fontImportNotice>[0] | void>) {
    if (busy) return;
    setPending("import");
    try {
      // Both routes refresh the host's customFonts, including the live reader.
      const result = await run();
      setImportStatus(result ? fontImportNotice(result) : "");
    } catch {
      setImportStatus("字体导入失败，请重试");
      onNotify("字体导入失败，请重试", "error");
    } finally {
      setPending(null);
    }
  }

  const revision = useRef(0);
  useEffect(
    () => () => {
      revision.current++;
    },
    [],
  );
  const [warning, setWarning] = useState<ReadingFontPreset>();
  async function applyFont(font: ReadingFontPreset, weight?: number, allow = false) {
    const id = ++revision.current;
    setImportStatus("");
    try {
      setWarning(undefined);
      if (weight === undefined) {
        await ensureFace(font);
        if (
          !allow &&
          font.source === "custom" &&
          (await fontCoverage(document, faceFamily(font), sample)) !== "full"
        ) {
          if (id === revision.current) {
            setWarning(font);
            setImportStatus("部分文字可能需要其他字体补齐。");
          }
          return;
        }
      }
    } catch {
      if (id === revision.current) setImportStatus("字体无法载入，请换一款。");
      return;
    }
    if (id !== revision.current) return;
    recordRecentFont(font.key);
    setRecentKeys(listRecentFontKeys());
    setTrialKey(null);
    setImportStatus("");
    const availableWeights = font.weights?.length ? font.weights : [400];
    const requestedWeight = weight ?? typographyValue(prefs).font.weight;
    const clampedWeight = font.isVariable
      ? Math.max(font.weightMin ?? 300, Math.min(font.weightMax ?? 700, requestedWeight))
      : availableWeights.reduce((best, w) =>
          Math.abs(w - requestedWeight) < Math.abs(best - requestedWeight) ? w : best,
        );
    onUpdatePrefs({
      fontKey: font.key,
      usePublisherStyles: false,
      typographyV2: {
        version: 2,
        font: {
          family: font.key,
          publisherMode: publisherMode(prefs) === "uniform" ? "uniform" : "smart",
          weight: Math.max(300, Math.min(700, clampedWeight)),
        },
      },
    });
  }

  const [favoriteKeys, setFavoriteKeys] = useState<string[]>(() => listFavoriteFontKeys());
  const [recentKeys, setRecentKeys] = useState<string[]>(() => listRecentFontKeys());
  const [scaleEpoch, setScaleEpoch] = useState(0);
  const activeScale = current ? getFontCustomScale(current.key) : 1;
  const activeManualScale = current ? hasManualFontScale(current.key) : false;
  void scaleEpoch;

  const favoriteFonts = listed.filter((f) => favoriteKeys.includes(f.key));
  const recentFonts = recentKeys
    .map((k) => listed.find((f) => f.key === k))
    .filter((f): f is ReadingFontPreset => Boolean(f && !favoriteKeys.includes(f.key)));
  const bundledFonts = listed.filter((f) => f.source === "bundled");
  const customFonts = listed.filter((f) => f.source === "custom");
  const savedSystemFonts = listed.filter((f) => f.source === "system");

  const renderFontRow = (font: ReadingFontPreset) => {
    const isFav = favoriteKeys.includes(font.key);
    const weightSummary = font.isVariable
      ? "可变字重"
      : (font.weights?.length ?? 1) > 1
        ? `${font.weights!.length} 字重`
        : "常规";
    return (
      <div key={font.key} className={flatRowClass + " font-option"}>
        <button
          type="button"
          className="reader-font"
          aria-pressed={(comparing ? trialKey : current?.key) === font.key}
          onClick={() => (comparing ? setTrialKey(font.key) : applyFont(font))}
        >
          <span className="ps-ui-label flex items-baseline justify-between gap-2">
            <span className="truncate">{font.label}</span>
            <span className="shrink-0 text-[12px] text-[var(--ink-muted)]">{weightSummary}</span>
          </span>
          <span style={{ fontFamily: font.cssFamily }} className="block truncate text-[17px]">
            {sample}
          </span>
        </button>
        {!comparing && (
          <button
            type="button"
            className="ps-action-btn min-h-11 min-w-11 border-0! bg-transparent! px-2! text-[var(--ink-secondary)]"
            aria-label={isFav ? `取消收藏「${font.label}」` : `收藏字体「${font.label}」`}
            aria-pressed={isFav}
            onClick={() => setFavoriteKeys(toggleFavoriteFont(font.key))}
          >
            <Icon
              name="star"
              size={16}
              className={isFav ? "text-[var(--accent-vermilion-ink)]" : ""}
            />
          </button>
        )}
        {!comparing && font.source === "system" && /^[a-f0-9]{32}$/.test(font.key) && (
          <button
            type="button"
            className="ps-action-btn min-h-11 min-w-11 border-0! bg-transparent! px-2! text-[var(--ink-secondary)]"
            aria-label={`从本机库移除「${font.label}」`}
            disabled={busy}
            onClick={() => {
              removeSavedLocalFamily(font.key);
              setRecentKeys(listRecentFontKeys());
              setScaleEpoch((n) => n + 1);
            }}
          >
            移除
          </button>
        )}
        {!comparing && font.source === "custom" && onRemoveCustomFont && (
          <button
            type="button"
            className="ps-action-btn min-h-11 min-w-11 border-0! bg-transparent! px-2! text-[var(--ink-secondary)]"
            aria-label={`移除字体「${font.label}」`}
            disabled={busy}
            onClick={async () => {
              if (!window.confirm(`移除字体「${font.label}」？`)) return;
              setPending("remove");
              try {
                await onRemoveCustomFont(font.key);
              } catch {
                onNotify("字体移除失败，请重试", "error");
              } finally {
                setPending(null);
              }
            }}
          >
            移除
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <button
        type="button"
        className="reader-action w-full"
        disabled={busy}
        onClick={() => {
          const first = listed.find((font) => font.key !== current?.key);
          setTrialKey(comparing ? null : (first?.key ?? activeFont.key));
        }}
      >
        {comparing ? "退出对比" : "对比字体"}
      </button>
      {comparing && !trial && <p role="status">试用字体已移除，请重新选择</p>}
      {trial && (
        <FontComparison
          key={JSON.stringify([
            current?.key,
            current?.cssFamily,
            trial.key,
            trial.cssFamily,
            prefs.fontSizePx,
          ])}
          current={current}
          trial={trial}
          prefs={prefs}
          isDark={reader.isDark}
          {...(reader.interfacePaper ? { interfacePaper: reader.interfacePaper } : {})}
          scope={local ? "仅本书" : "全局排版"}
          sample={sample}
          onApply={applyFont}
        />
      )}
      {warning && (
        <div className={flatRowClass}>
          <span role="status">部分文字可能需要其他字体补齐。</span>
          <button
            type="button"
            className="reader-action"
            onClick={() => void applyFont(warning, undefined, true)}
          >
            仍然使用
          </button>
        </div>
      )}
      {!comparing && (
        <LocalFontPicker
          onStart={() => {
            const id = ++revision.current;
            return () => id === revision.current;
          }}
          text={sample}
          current={current}
          onSelect={(font, weight) => void applyFont(font, weight)}
        />
      )}
      {!comparing && (onImportCustomFont || onImportCustomFontFiles || onImportCustomFontFile) && (
        <div className="reader-font-import">
          <button
            type="button"
            className="reader-action"
            disabled={busy}
            aria-busy={pending === "import"}
            onClick={() => {
              if (onImportCustomFont && isTauriRuntime()) void importFont(onImportCustomFont);
              else input.current?.click();
            }}
          >
            {pending === "import" ? "正在导入字体…" : "导入字体文件 ＋"}
          </button>
          {(onImportCustomFontFiles || onImportCustomFontFile) && (
            <input
              ref={input}
              type="file"
              multiple
              hidden
              aria-label="选择字体文件"
              accept=".ttf,.otf,.woff,.woff2,.ttc,font/*,application/octet-stream"
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (!files.length) return;
                if (onImportCustomFontFiles) void importFont(() => onImportCustomFontFiles(files));
                else if (onImportCustomFontFile)
                  void importFont(() => importFontFiles(files, onImportCustomFontFile));
              }}
            />
          )}
          <span className="ps-ui-label" role="status">
            {pending === "import" ? (
              <progress aria-label="正在导入字体" />
            ) : importStatus ? (
              importStatus
            ) : newFonts.length ? (
              `已导入 ${newFonts.length} 款字体`
            ) : (
              "支持 TTF · OTF · WOFF · WOFF2 · TTC，同族自动聚合"
            )}
          </span>
        </div>
      )}
      {!comparing && current && (
        <div className="my-2 space-y-2 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/35 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">
              当前字体视觉比例（{current.label}）
            </span>
            <span className="ps-ui-label ps-tabular text-[12px] text-[var(--ink-primary)]">
              {Math.round(activeScale * 100)}%
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="range"
              aria-label="字体视觉比例微调"
              className="ps-range flex-1"
              min={0.88}
              max={1.15}
              step={0.01}
              value={activeScale}
              onChange={(e) => {
                setFontCustomScale(current.key, e.currentTarget.valueAsNumber);
                setScaleEpoch((n) => n + 1);
                onUpdatePrefs({ fontSizePx: prefs.fontSizePx });
              }}
            />
            {activeManualScale && (
              <button
                type="button"
                className="reader-action min-h-[36px] px-2 text-[12px]"
                onClick={() => {
                  resetFontCustomScale(current.key);
                  setScaleEpoch((n) => n + 1);
                  onUpdatePrefs({ fontSizePx: prefs.fontSizePx });
                }}
              >
                自动
              </button>
            )}
          </div>
        </div>
      )}
      {favoriteFonts.length > 0 && (
        <div className="mt-2">
          <p className="ps-ui-label mb-1 text-[12px] text-[var(--ink-muted)]">收藏字体</p>
          {favoriteFonts.map(renderFontRow)}
        </div>
      )}
      {recentFonts.length > 0 && (
        <div className="mt-2">
          <p className="ps-ui-label mb-1 text-[12px] text-[var(--ink-muted)]">最近使用</p>
          {recentFonts.map(renderFontRow)}
        </div>
      )}
      {customFonts.length > 0 && (
        <div className="mt-2">
          <p className="ps-ui-label mb-1 text-[12px] text-[var(--ink-muted)]">
            已导入字体（{customFonts.length}）
          </p>
          {customFonts.map(renderFontRow)}
        </div>
      )}
      {savedSystemFonts.length > 0 && (
        <div className="mt-2">
          <p className="ps-ui-label mb-1 text-[12px] text-[var(--ink-muted)]">
            本机与系统字体（{savedSystemFonts.length}）
          </p>
          {savedSystemFonts.map(renderFontRow)}
        </div>
      )}
      <div className="mt-2">
        <p className="ps-ui-label mb-1 text-[12px] text-[var(--ink-muted)]">
          内置阅读字体（{bundledFonts.length}）
        </p>
        {bundledFonts.map(renderFontRow)}
      </div>
    </>
  );
}

function TypographySurface({
  pin,
  ...props
}: ComponentProps<typeof WarmDrawer> & { pin: Pin | undefined }) {
  const { title, headerRight, headerLeft, onClose, children, maxHeightClass } = props;
  const toggle = pin && (
    <button type="button" className="reader-action" aria-pressed={pin.active} onClick={pin.toggle}>
      {pin.active ? "取消固定" : "固定"}
    </button>
  );
  const aside = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (pin?.active) aside.current?.focus({ preventScroll: true });
  }, [pin?.active, title]);
  if (!pin?.active)
    return (
      <WarmDrawer
        {...props}
        headerRight={
          <>
            {toggle}
            {headerRight}
          </>
        }
      />
    );
  return (
    <aside
      ref={aside}
      className={"reader-pinned-pane reader-type-pinned " + maxHeightClass}
      aria-label={title}
      tabIndex={-1}
      inert={pin.blocked}
      data-reader-interactive="true"
    >
      <header>
        {headerLeft}
        <h2 className="ps-display-title truncate">{title}</h2>
        {toggle}
        {headerRight}
        <button
          className="reader-action"
          aria-label={"关闭" + title}
          type="button"
          onClick={onClose}
        >
          <Icon name="x" size={20} />
        </button>
      </header>
      <div className="ps-drawer-scroll px-4">{children}</div>
    </aside>
  );
}

export function ReaderTypographyDrawer(props: Props) {
  useEffect(() => {
    ensureOptionalReadingFontsLoaded();
  }, []);

  const { reader: source, page, setPage, direction, close } = props;
  const stored = source.bookTypographyOverride ?? null;
  const enabled = !!activeBookTypography(stored);
  const [bookScope, setBookScope] = useState(enabled);
  const [linked, setLinked] = useState(false);
  const local = bookScope && !!source.onUpdateBookTypography;
  const reader = source.globalPrefs
    ? {
        ...source,
        prefs: local
          ? enabled
            ? source.prefs
            : resolveTypography(source.globalPrefs, stored ? { ...stored, enabled: true } : null)
          : enabled
            ? source.globalPrefs
            : { ...source.globalPrefs, writingDirection: source.prefs.writingDirection },
      }
    : source;
  const activeFont = props.fonts.find((f) => f.key === reader.prefs.fontKey) ?? props.activeFont;
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () => () => {
      window.dispatchEvent(new Event("ps-typography-flush"));
    },
    [page],
  );
  useLayoutEffect(() => {
    // WarmDrawer keeps its scroll container across drill-downs.
    const scroll = panel.current?.closest(".ps-drawer-scroll");
    if (scroll) scroll.scrollTop = 0;
  }, [page]);
  const { isDark, prefs, onToggleDark, onUpdateBookTypography, bookTypographyError } = reader;
  const update = (patch: Partial<ReaderTypographyPrefs>) => updateTypography(reader, patch, local);
  const controls = { ...reader, onUpdatePrefs: update };
  const main = !direction && page === "main";
  const title = direction
    ? "漫画显示设置"
    : {
        main: "排版与纸色",
        precision: "详细排版",
        fonts: "选择阅读字体",
        publisher: "原书样式",
        display: "阅读显示与操作",
        paragraph: "字体与段落",
        margins: "页边距与栏距",
      }[page];
  const value = typographyValue(prefs);
  const { display } = props;
  const drill = (target: TypographyPage, label: string, variant = "") => (
    <button
      type="button"
      className={"reader-action reader-drill " + variant}
      onClick={() => setPage(target)}
    >
      {label}
      <Icon name="chevron-right" size={20} />
    </button>
  );
  return (
    <TypographySurface
      pin={props.pin}
      open
      onClose={close}
      title={title}
      mobileHeight="browse"
      scrimLight
      desktopFloating
      autoHeightDesktop
      maxHeightClass={
        main
          ? "reader-drawer reader-type-sheet reader-quick-sheet"
          : "reader-drawer reader-type-sheet max-h-[85dvh]"
      }
      headerLeft={
        page !== "main" && (
          <button
            className="reader-action"
            type="button"
            aria-label="返回排版与纸色"
            onClick={() => setPage("main")}
          >
            <Icon name="chevron-left" size={20} />
          </button>
        )
      }
      headerRight={
        main &&
        onUpdateBookTypography && (
          <button
            type="button"
            aria-label={
              local ? "编辑范围为仅本书，切换到本机默认" : "编辑范围为本机默认，切换到仅本书"
            }
            aria-pressed={local}
            className="reader-action reader-scope"
            title="字号、边距与分栏按设备独立保存，纸色与操作习惯由所有书共用"
            onClick={() => setBookScope(!bookScope)}
          >
            {local ? "仅本书" : "本机默认"}
            <Icon name={local ? "check" : "chevron-right"} size={20} />
          </button>
        )
      }
    >
      <div ref={panel} className="reader-type">
        {main && onUpdateBookTypography && (local || stored) && (
          <div className="reader-book-settings">
            <WarmSwitch
              label="启用本书独立排版"
              checked={enabled}
              onCheckedChange={(value) => void onUpdateBookTypography({ enabled: value })}
            />
            {stored && (
              <button
                className="reader-action"
                type="button"
                onClick={() => {
                  source.onResetBookTypography?.();
                  setBookScope(false);
                }}
              >
                恢复本机默认
              </button>
            )}
            {local && !enabled && (
              <span className="ps-ui-label">调整任意参数后自动启用本书排版</span>
            )}
          </div>
        )}
        {!direction && bookTypographyError && <p role="alert">{bookTypographyError}</p>}
        {direction || page === "display" ? (
          <>
            {direction && <LayoutOptions {...props} reader={controls} />}
            <DisplayOptions display={display} />
            {props.onReadingFocusChange && (
              <div className={flatRowClass} role="group" aria-label="当前段引导">
                <span className="ps-ui-label reader-type-label">当前段引导</span>
                {focusModes.map((mode) => (
                  <button
                    type="button"
                    key={mode}
                    className={flatChoiceButton}
                    aria-pressed={mode === props.readingFocus}
                    onClick={() => props.onReadingFocusChange?.(mode)}
                  >
                    {{ off: "关闭", hint: "轻提示", soft: "柔和高亮" }[mode]}
                  </button>
                ))}
              </div>
            )}
            {props.onResumeCueChange && !direction && (
              <WarmSwitch
                label="打开书时标出上次读到的那句"
                checked={!!props.resumeCue}
                onCheckedChange={props.onResumeCueChange}
              />
            )}{" "}
            <WarmSwitch
              className={flatRowClass}
              label="单手模式（点两侧都翻到下一页）"
              checked={prefs.oneHandNextOnly}
              onCheckedChange={(oneHandNextOnly) => update({ oneHandNextOnly })}
            />{" "}
            {isTauriRuntime() && /\bAndroid\b/i.test(navigator.userAgent) && (
              <WarmSwitch
                className={flatRowClass}
                label="音量键翻页"
                checked={prefs.volumeKeyTurn}
                onCheckedChange={(volumeKeyTurn) => update({ volumeKeyTurn })}
              />
            )}
            <label className="reader-rest-setting">
              两侧翻页区域
              <select
                value={display.zone}
                onChange={(e) => display.setZone(e.target.value as typeof display.zone)}
              >
                <option value="narrow">窄</option>
                <option value="normal">标准</option>
                <option value="wide">宽</option>
              </select>
            </label>
            {!direction && (
              <label className="reader-rest-setting">
                翻页速度
                <select
                  value={value.navigation.motionSpeed}
                  onChange={(e) =>
                    update({
                      typographyV2: {
                        version: 2,
                        navigation: {
                          motionSpeed: e.target.value as typeof value.navigation.motionSpeed,
                        },
                      },
                    })
                  }
                >
                  <option value="fast">快</option>
                  <option value="standard">标准</option>
                  <option value="slow">慢</option>
                </select>
              </label>
            )}
            {isDark && (
              <div className={flatRowClass}>
                <span className="ps-ui-label reader-type-label">极暗夜读</span>
                {([0, 15, 30, 45] as const).map((level) => (
                  <button
                    type="button"
                    key={level}
                    aria-label={level === 0 ? "关闭极暗夜读" : `极暗夜读 ${level}%`}
                    className={flatChoiceButton}
                    aria-pressed={prefs.extraDim === level}
                    onClick={() => update({ extraDim: level })}
                  >
                    {level === 0 ? "关" : `${level}%`}
                  </button>
                ))}
              </div>
            )}
          </>
        ) : page === "publisher" ? (
          <PublisherOptions reader={controls} />
        ) : page === "fonts" ? (
          <>
            {!isEpub(reader) && (
              <WarmSwitch
                label="默认衬线字体"
                checked={prefs.usePublisherStyles}
                onCheckedChange={(usePublisherStyles) => update({ usePublisherStyles })}
              />
            )}
            <FontList {...props} activeFont={activeFont} reader={controls} local={local} />
          </>
        ) : page !== "main" ? (
          <PreciseTypography
            linked={linked}
            setLinked={setLinked}
            section={page}
            margins={prefs.typographyV2?.layout?.margins}
            value={value}
            local={local}
            activeFont={activeFont}
            apply={(typographyV2) => update({ typographyV2 })}
            reset={(fields) => {
              if (local) {
                if (stored) void onUpdateBookTypography?.({ resetFields: fields });
              } else
                updateTypography(reader, { typographyV2: defaultFields(fields) }, false, fields);
            }}
          />
        ) : (
          <>
            <div className="reader-quick-pair">
              <button
                type="button"
                className="reader-action reader-drill"
                onClick={() => setPage("fonts")}
              >
                字体
                <span className="ps-ui-label min-w-0 truncate">
                  {isEpub(reader)
                    ? publisherMode(prefs) === "preserve"
                      ? "原书字体"
                      : activeFont.label
                    : prefs.usePublisherStyles
                      ? "默认衬线字体"
                      : activeFont.label}
                </span>
                <Icon name="chevron-right" size={16} />
              </button>
              <Stepper
                name="size"
                value={value.font.size}
                change={(fontSizePx) => update({ fontSizePx })}
              />
            </div>
            <LayoutOptions {...props} reader={controls} />
            <div className="reader-quick-pair reader-spacing">
              <Stepper
                name="lineHeight"
                value={value.paragraph.lineHeight}
                change={(lineHeight) => update({ lineHeight })}
              />
              <Stepper
                name="left"
                value={value.layout.margins.left}
                change={(n) =>
                  update({
                    typographyV2: {
                      version: 2,
                      layout: { margins: quickMargins(value.layout.margins, n, linked) },
                    },
                  })
                }
              />
            </div>
            {isEpub(reader) && (
              <div className={flatRowClass} role="group" aria-label="原书样式">
                <span className="ps-ui-label reader-type-label">原书样式</span>
                {(
                  [
                    ["smart", "智能"],
                    ["preserve", "原书"],
                    ["uniform", "统一"],
                  ] as const
                ).map(([m, label]) => {
                  const activeMode =
                    publisherMode(prefs) === "body" ? "smart" : publisherMode(prefs);
                  return (
                    <button
                      key={m}
                      type="button"
                      className={flatChoiceButton}
                      aria-pressed={activeMode === m}
                      onClick={() => update(modePatch(m))}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
            <section aria-label="纸色">
              {(() => {
                const appPaper = reader.interfacePaper ?? "washi";
                const followingApp = isFollowingAppPaper(isDark, prefs.dayPaper, prefs.nightPaper);
                const activeSlot = resolveReadingPaperSlot(
                  isDark,
                  prefs.dayPaper,
                  prefs.nightPaper,
                  appPaper,
                );
                const papers = isDark ? NIGHT_READING_PAPERS : DAY_READING_PAPERS;
                return (
                  <>
                    <div className="reader-papers-header">
                      <span className="ps-ui-label text-[var(--ink-secondary)]">纸色</span>
                      <div className="flex" role="group" aria-label="日夜模式">
                        {[false, true].map((dark) => (
                          <button
                            type="button"
                            key={String(dark)}
                            className="reader-action reader-choice"
                            aria-pressed={dark === isDark}
                            onClick={() => {
                              if (isDark === dark) return;
                              if (!dark && prefs.extraDim !== 0) update({ extraDim: 0 });
                              onToggleDark();
                            }}
                          >
                            {dark ? "夜间" : "日间"}
                          </button>
                        ))}
                      </div>
                      {followingApp ? (
                        <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">
                          已同步应用底色
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end border-0 bg-transparent px-1 text-[12px] text-[var(--accent-vermilion-ink)] underline underline-offset-4"
                          onClick={() =>
                            update(isDark ? { nightPaper: "app" } : { dayPaper: "app" })
                          }
                        >
                          恢复跟随应用
                        </button>
                      )}
                    </div>
                    <div className="reader-papers" role="group" aria-label="纸色选项">
                      {papers.map((paper) => {
                        const isAppCurrent = paper.key === appPaper;
                        const selected = activeSlot === paper.key;
                        const palette = resolveReadingPaperPalette({
                          isDark,
                          dayPaper: isDark
                            ? prefs.dayPaper
                            : (paper.key as ReaderTypographyPrefs["dayPaper"]),
                          nightPaper: isDark
                            ? (paper.key as ReaderTypographyPrefs["nightPaper"])
                            : prefs.nightPaper,
                          extraDim: isDark ? prefs.extraDim : 0,
                          interfacePaper: appPaper,
                        });
                        return (
                          <button
                            type="button"
                            key={paper.key}
                            className="reader-paper"
                            aria-label={isAppCurrent ? `${paper.label}（应用底色）` : paper.label}
                            aria-pressed={selected}
                            style={{
                              backgroundColor: palette.sheet,
                              color: palette.ink1,
                              borderColor: selected ? palette.redDisplay : palette.borderControl,
                              boxShadow: selected
                                ? `inset 0 0 0 1px ${palette.redDisplay}`
                                : undefined,
                            }}
                            onClick={() =>
                              update(
                                isDark
                                  ? {
                                      nightPaper: paper.key as ReaderTypographyPrefs["nightPaper"],
                                    }
                                  : {
                                      dayPaper: paper.key as ReaderTypographyPrefs["dayPaper"],
                                    },
                              )
                            }
                          >
                            {selected && <Icon name="check" size={16} />}
                            <span>{paper.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </section>
            <nav className="reader-more-type">
              {drill("precision", "详细排版", "reader-mobile-only")}
              {drill("paragraph", "字体与段落", "reader-desktop-only")}
              {drill("margins", "页边距与栏距", "reader-desktop-only")}
              {isEpub(reader) && drill("publisher", "原书样式")}
              {drill("display", "阅读显示与操作")}
            </nav>
          </>
        )}
      </div>
    </TypographySurface>
  );
}
