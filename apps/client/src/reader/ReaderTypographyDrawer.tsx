import type { ComponentProps } from "react";
import { DisplayOptions, type ReaderDisplay } from "./ReaderDisplay";
import { clampCustomFontScale } from "@powlshaw/reader-core";
import {
  mergeTypographyOverrides,
  typographyScales,
  type TypographyField,
  type TypographyOverride,
} from "@powlshaw/contracts";
import { LocalFontPicker } from "../components/reading/LocalFontPicker";
import {
  ensureFace,
  faceFamily,
  findReadingFont,
  fontCoverage,
  formatFontVariantLabel,
  getFontCustomScale,
  hasManualFontScale,
  listFavoriteFontKeys,
  listRecentFontKeys,
  recordRecentFont,
  removeSavedLocalFamily,
  resolveFontAlias,
  resetFontCustomScale,
  sampleSentence,
  setFontCustomScale,
  toggleFavoriteFont,
} from "../lib/local-fonts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusModes, type ReadingFocusMode } from "./useReadingFocus";
import { PreciseTypography } from "./PreciseTypography";
import {
  bookFields,
  legacySize,
  resetReaderTypography,
  marginWidths,
  typographyValue,
  resolveTypography,
  quickMargins,
} from "../lib/typography";
import { activeBookTypography, applyBookTypographyPatch } from "../lib/bookTypography";
import { publisherMessages } from "./publisherStyles";
import { publisherMode, type PublisherMode } from "./publisherStyles";
import { Icon, SegmentTrack, WarmDrawer, WarmSwitch } from "@/components/primitives";
import { ConfirmDialog, useConfirmIntent } from "../components/ConfirmDialog";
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

import { fontVariantsOf } from "../components/reading/ReaderFontFaces";
export { ReaderFontFaces, readingFonts } from "../components/reading/ReaderFontFaces";

export type TypographyPage =
  "main" | "fonts" | "display" | "precision" | "publisher" | "margins" | "paragraph";

// Only these fields have a per-book representation. Paper, dimming and device
// controls always go through the original global writer, even in a mixed patch.
function updateTypography(
  reader: UnifiedReaderViewProps,
  patch: Partial<ReaderTypographyPrefs>,
  bookScope: boolean,
) {
  const local = bookScope && reader.onUpdateBookTypography;
  const extra: TypographyOverride = { version: 2 };
  // Family and mode inherit independently. Only an explicit mode change should pin the mode.
  if (patch.fontKey) extra.font = { family: patch.fontKey };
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
      ...(edits.font?.family && { fontKey: edits.font.family }),
      ...(edits.font?.publisherMode && {
        usePublisherStyles: edits.font.publisherMode === "preserve",
      }),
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
            typographyV2: mergeTypographyOverrides(
              (reader.globalPrefs ?? reader.prefs).typographyV2 ?? { version: 2 },
              edits,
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
    // These two built-ins are valid V2 families but absent from the legacy book whitelist.
    ...(fontKey && fontKey !== "sans" && fontKey !== "rounded" && { fontFamily: fontKey }),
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
type FontRemovalProps = {
  onRemoveCustomFonts?: (ids: readonly string[]) => Promise<void>;
};
type Props = FontRemovalProps & {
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
const directions = [
  ["rtl", "从右向左"],
  ["ltr", "从左向右"],
  ["strip", "条漫长卷"],
] as const;
const comicModes = [
  ["auto", "自动"],
  ["single", "单页"],
  ["spread", "双页"],
] as const;
const comicFits = [
  ["fit-page", "整页"],
  ["fit-width", "适合宽度"],
] as const;
const dimLevels = [0, 15, 30, 45] as const;

function TypographyChoices<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <SegmentTrack
      role="group"
      aria-label={label}
      className="min-w-0 flex-1 basis-48"
      count={options.length}
      index={options.findIndex(([key]) => key === value)}
    >
      {options.map(([key, title]) => (
        <button
          type="button"
          key={key}
          className="ps-choice min-h-[44px] min-w-[44px]"
          aria-pressed={key === value}
          onClick={() => onChange(key)}
        >
          {title}
        </button>
      ))}
    </SegmentTrack>
  );
}

function LayoutOptions({
  reader,
  direction,
  setDirection,
  comicDisplay,
}: Pick<Props, "reader" | "direction" | "setDirection" | "comicDisplay">) {
  const { prefs, onUpdatePrefs: update } = reader;
  return (
    <>
      <div className="reader-quick-row flex-wrap">
        {direction ? (
          <TypographyChoices
            label="漫画方向"
            options={directions}
            value={direction}
            onChange={setDirection}
          />
        ) : (
          <>
            <span>翻页</span>
            <TypographyChoices
              label="翻页方式"
              options={modes}
              value={prefs.pageTurnMode}
              onChange={(pageTurnMode) => update({ pageTurnMode })}
            />
          </>
        )}
      </div>
      {direction && direction !== "strip" && comicDisplay && (
        <>
          <div className={flatRowClass}>
            <TypographyChoices
              label="每屏页数"
              options={comicModes}
              value={comicDisplay.mode}
              onChange={comicDisplay.setMode}
            />
          </div>
          {comicDisplay.single && (
            <div className={flatRowClass}>
              <TypographyChoices
                label="单页显示"
                options={comicFits}
                value={comicDisplay.fit}
                onChange={comicDisplay.setFit}
              />
            </div>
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

function PublisherOptions({
  reader,
  local,
  resetFont,
}: {
  reader: UnifiedReaderViewProps;
  local: boolean;
  resetFont?: (() => void) | undefined;
}) {
  const [pending, setPending] = useState(false);
  const mode = publisherMode(reader.prefs);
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
      title: "智能排版",
      hint: "正文使用所选字体，自动优化引文、标题、诗歌和题词。",
    },
    {
      value: "preserve",
      title: "原文排版（保留原书样式）",
      hint: "优先使用原书字体、版式和装饰。",
    },
    {
      value: "uniform",
      title: "强制统一排版",
      hint: "统一字体、颜色和基础字号，保留文体结构与标题层级。",
    },
  ];
  return (
    <div className="space-y-3 py-1">
      <div role="radiogroup" aria-label="原书排版模式" className="grid gap-2">
        {options.map((opt, index) => {
          const active = mode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.metaKey ||
                  event.shiftKey
                )
                  return;
                const count = options.length;
                const next = (
                  {
                    ArrowDown: (index + 1) % count,
                    ArrowRight: (index + 1) % count,
                    ArrowUp: (index + count - 1) % count,
                    ArrowLeft: (index + count - 1) % count,
                    Home: 0,
                    End: count - 1,
                  } as Record<string, number>
                )[event.key];
                if (typeof next !== "number") return;
                event.preventDefault();
                event.stopPropagation();
                const button =
                  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                    '[role="radio"]',
                  )[next];
                button?.focus();
                button?.click();
              }}
              className="flex min-h-[52px] w-full cursor-pointer flex-col items-start gap-0.5 rounded-[var(--ps-radius-control)] border px-3 py-2.5 text-left motion-safe:transition-colors"
              style={{
                borderColor: active ? "var(--accent-vermilion)" : "var(--border-hair)",
                backgroundColor: active ? "var(--bg-whisper)" : "transparent",
              }}
                onClick={() => {
                  if (!active) reader.onUpdatePrefs(modePatch(opt.value));
                }}
            >
              <span className="ps-ui-label text-[14px] font-medium text-[var(--ink-primary)]">
                {opt.title} {active && <Icon name="check" size={16} />}
              </span>
              <span className="ps-ui-label text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                {opt.hint}
              </span>
            </button>
          );
        })}
      </div>
      {mode === "preserve" && (
        <div className="ps-ui-label text-[12px] leading-relaxed text-[var(--ink-primary)]">
          <p role="status">
            优先使用原书内嵌字体和出版社样式。手动指定的字体和字重可能覆盖原书设置。
          </p>
          {resetFont && (
            <button type="button" className="reader-action" onClick={resetFont}>
              {local ? "重置本书字体和字重" : "重置全局字体和字重"}
            </button>
          )}
          {local && (
            <p className="text-[var(--ink-secondary)]">
              本书未指定的字体和字重会沿用全局设置。
            </p>
          )}
        </div>
      )}
      {reader.book.format === "FIXED_EPUB" && (
        <p className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">
          固定版式页面始终保留原书布局。
        </p>
      )}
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

type FontRemovalIntent = {
  familyKey: string;
  family: string;
  fileId: string;
  fileName: string | undefined;
  variant: string;
  ids: readonly string[];
  revision: number;
};

// The font store owns this multiplier. Older reader cores clamp it to a narrower range.
const scaleMin = clampCustomFontScale(0.7);
const scaleMax = clampCustomFontScale(1.5);
const scaleStep = scaleMin === 0.7 && scaleMax === 1.5 ? 0.05 : 0.01;

function FontList({
  reader,
  local,
  refreshScale,
  fonts,
  activeFont,
  pin,
  onRemoveCustomFonts = reader.onRemoveCustomFonts,
  sample = sampleSentence(),
}: Pick<Props, "reader" | "fonts" | "activeFont" | "sample" | "pin" | "onRemoveCustomFonts"> & {
  local: boolean;
  refreshScale: () => void;
}) {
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
  const picker = useRef<HTMLDivElement>(null);
  const restoreFamily = useRef<string | null>(null);
  const [importStatus, setImportStatus] = useState("");
  const [pending, setPending] = useState<"import" | "remove" | null>(null);
  const writing = useRef(false);
  const {
    pending: removal,
    request,
    take,
    dismiss,
    invalidate,
  } = useConfirmIntent<FontRemovalIntent>();
  const [scaleOpen, setScaleOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const busy = pending !== null;
  useLayoutEffect(() => {
    if (busy || removal || !restoreFamily.current) return;
    const familyKey = restoreFamily.current;
    restoreFamily.current = null;
    const root = picker.current;
    if (!root) return;
    const active = root.ownerDocument.activeElement;
    if (active && active !== root.ownerDocument.body && active !== root.closest("dialog")) return;
    const row = Array.from(root.querySelectorAll<HTMLElement>(".reader-font-row")).find(
      (item) => item.dataset.familyKey === familyKey,
    );
    const target =
      row?.querySelector<HTMLButtonElement>(".reader-font-row-main") ??
      root.querySelector<HTMLButtonElement>(".reader-font-toolbar button, .reader-font-row-main");
    target?.focus({ preventScroll: true });
  }, [busy, removal]);
  const [initialKeys] = useState(() => new Set(fonts.map((font) => font.key)));
  const families = [...new Map(fonts.map((font) => [font.key, font])).values()];
  const listed = [
    ...families.filter((font) => !initialKeys.has(font.key)),
    ...families.filter((font) => initialKeys.has(font.key)),
  ];
  const current = (isEpub(reader) ? publisherMode(prefs) === "preserve" : prefs.usePublisherStyles)
    ? null
    : activeFont;
  const activeWeight = typographyValue(prefs).font.weight;

  async function importFont(run: () => Promise<Parameters<typeof fontImportNotice>[0] | void>) {
    if (busy || writing.current || removal) return;
    writing.current = true;
    setPending("import");
    try {
      const result = await run();
      setImportStatus(result ? fontImportNotice(result) : "");
    } catch {
      setImportStatus("字体导入失败，请重试");
      onNotify("字体导入失败，请重试", "error");
    } finally {
      writing.current = false;
      setPending(null);
    }
  }

  const revision = useRef(0);
  useLayoutEffect(() => {
    invalidate();
    return () => {
      revision.current++;
    };
  }, [reader.book.id, reader.isLoggedIn, reader.book.coReadingTakenDown, pin?.blocked, invalidate]);
  const [warning, setWarning] = useState<{
    font: ReadingFontPreset;
    weight?: number | undefined;
    fontKey?: string | undefined;
  }>();

  async function applyFont(
    font: ReadingFontPreset,
    weight?: number,
    allow = false,
    explicitFontKey?: string,
  ) {
    if (writing.current || removal) return;
    const id = ++revision.current;
    setImportStatus("");
    const targetKey = explicitFontKey ?? font.key;
    const resolvedTarget =
      (explicitFontKey && font.variants?.find((v) => v.fontKey === explicitFontKey)) || null;
    const targetPreset: ReadingFontPreset = resolvedTarget
      ? { ...font, key: resolvedTarget.fontKey, cssFamily: resolvedTarget.cssFamily }
      : font;
    try {
      setWarning(undefined);
      if (weight === undefined && !explicitFontKey) {
        await ensureFace(targetPreset);
        if (
          !allow &&
          targetPreset.source === "custom" &&
          (await fontCoverage(document, faceFamily(targetPreset), sample)) !== "full"
        ) {
          if (id === revision.current) {
            setWarning({ font, weight, fontKey: explicitFontKey });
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
    setRecentKeys(recordRecentFont(font.key));
    setImportStatus("");
    const [min, max, step] = typographyScales.weight;
    // A family click must not save the displayed face's nearest weight as a preference.
    onUpdatePrefs({
      typographyV2: {
        version: 2,
        font: {
          family: targetKey,
          ...(!current && { publisherMode: "smart" as const }),
          ...(weight !== undefined &&
            Number.isFinite(weight) && {
              weight: Math.max(min, Math.min(max, Math.round(weight / step) * step)),
            }),
        },
      },
    });
  }

  const [favoriteKeys, setFavoriteKeys] = useState(listFavoriteFontKeys);
  const [recentKeys, setRecentKeys] = useState(listRecentFontKeys);
  const [, setScaleEpoch] = useState(0);
  const activeFamilyPreset =
    listed.find(
      (f) => f.key === current?.key || f.variants?.some((v) => v.fontKey === current?.key),
    ) ?? current;
  // ReaderCanvas and the layout fingerprint read by the selected face key, including siblings.
  const scaleKey = current?.key;
  const activeScale = scaleKey ? getFontCustomScale(scaleKey) : 1;
  const activeManualScale = scaleKey ? hasManualFontScale(scaleKey) : false;

  function changeScale(scale?: number) {
    if (!scaleKey) return;
    if (scale === undefined) resetFontCustomScale(scaleKey);
    else if (Number.isFinite(scale)) setFontCustomScale(scaleKey, scale);
    else return;
    setScaleEpoch((n) => n + 1);
    // Refresh the canvas without creating a same-value device size or book override.
    refreshScale();
  }

  const showSearch = listed.length > 10 || searchQuery.length > 0;
  const queryTerms = searchQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matchesQuery = (font: ReadingFontPreset) => {
    if (!queryTerms.length) return true;
    const haystack = [
      font.label,
      font.subtitle ?? "",
      ...(font.variants?.map((v) => `${v.code} ${v.label}`) ?? []),
    ]
      .join(" ")
      .toLocaleLowerCase();
    return queryTerms.every((term) => haystack.includes(term));
  };

  // Deduplicated family lists: each family appears ONCE across the entire picker.
  const filtered = listed.filter(matchesQuery);
  const favSet = new Set(favoriteKeys);
  const recentSet = new Set(recentKeys);
  const favoriteFonts = filtered.filter((f) => favSet.has(f.key));
  const nonFavorite = filtered.filter((f) => !favSet.has(f.key));
  const customFonts = nonFavorite.filter((f) => f.source === "custom");
  const savedSystemFonts = nonFavorite.filter((f) => f.source === "system");
  const bundledFonts = nonFavorite.filter((f) => f.source === "bundled");

  const specimenFont = current ?? activeFont;
  const activeVariants = activeFamilyPreset ? fontVariantsOf(activeFamilyPreset) : null;
  const activeVariantLabel =
    activeVariants?.find(
      (v) =>
        v.fontKey === current?.key &&
        (activeFamilyPreset?.source === "custom" || v.weight === activeWeight),
    )?.label ?? formatFontVariantLabel(activeWeight);

  // Pre-register saved local system fonts (PSLocal_*) when opening the picker so
  // every row renders its own font name in its real typeface instead of falling back.
  useEffect(() => {
    const locals = fonts.filter((f) => f.source === "system" && /^[a-f0-9]{32}$/.test(f.key));
    if (!locals.length) return;
    for (const font of locals) {
      void ensureFace(font).catch(() => undefined);
    }
  }, [fonts]);

  function rowSelection(font: ReadingFontPreset) {
    const variants = fontVariantsOf(font);
    const isActive =
      current !== null &&
      (current.key === font.key || Boolean(variants?.some((v) => v.fontKey === current.key)));
    if (!variants) return { isActive, variants, selectedVariant: null };
    if (font.source === "custom") {
      // Equal weights can identify different files. Match the displayed file, including aliases.
      const key = isActive ? current.key : font.key;
      const selectedVariant = variants.find((v) => v.fontKey === key) ?? variants[0]!;
      return { isActive, variants, selectedVariant };
    }
    const selectedVariant = isActive
      ? (variants.find((v) => v.fontKey === current.key && v.weight === activeWeight) ??
        variants.reduce((best, v) =>
          Math.abs(v.weight - activeWeight) < Math.abs(best.weight - activeWeight) ? v : best,
        ))
      : (variants.find((v) => v.weight === 400) ?? variants[0]!);
    return { isActive, variants, selectedVariant };
  }

  function removalIntent(font: ReadingFontPreset): FontRemovalIntent | null {
    const { selectedVariant } = rowSelection(font);
    const files = font.fileIds?.length
      ? font.fileIds
      : font.variants?.map((v) => v.fileId ?? v.fontKey);
    const ids = [...new Set(files?.length ? files : [font.key])];
    const fileId =
      ids.length === 1 ? ids[0] : (selectedVariant?.fileId ?? selectedVariant?.fontKey);
    if (!fileId || !ids.includes(fileId)) return null;
    const catalog =
      reader.customFonts && new Map(reader.customFonts.map((file) => [file.id, file]));
    if (catalog && !ids.every((id) => catalog.has(id))) return null;
    return {
      familyKey: font.key,
      family: font.label,
      fileId,
      fileName: catalog?.get(fileId)?.fileName,
      variant: selectedVariant?.label ?? font.label,
      ids,
      revision: revision.current,
    };
  }

  async function removeFont(id: number, scope: "file" | "family") {
    const intent = take(id);
    if (!intent || writing.current || busy || pin?.blocked || reader.book.coReadingTakenDown)
      return;
    const font = fonts.find((item) => item.source === "custom" && item.key === intent.familyKey);
    const live = font && removalIntent(font);
    const members = new Set(intent.ids);
    if (
      !live ||
      live.revision !== intent.revision ||
      live.fileId !== intent.fileId ||
      live.fileName !== intent.fileName ||
      live.family !== intent.family ||
      live.variant !== intent.variant ||
      live.ids.length !== intent.ids.length ||
      !live.ids.every((file) => members.has(file))
    ) {
      setImportStatus("字体列表已更新，请重新选择。");
      return;
    }
    const ids = scope === "file" ? [intent.fileId] : intent.ids;
    if (!onRemoveCustomFonts && (scope === "family" || !onRemoveCustomFont)) {
      setImportStatus("请更新客户端后再移除字体。");
      return;
    }
    writing.current = true;
    restoreFamily.current = intent.familyKey;
    revision.current++;
    setWarning(undefined);
    setImportStatus("");
    setPending("remove");
    try {
      if (onRemoveCustomFonts) await onRemoveCustomFonts(ids);
      else if (onRemoveCustomFont) await onRemoveCustomFont(intent.fileId);
    } catch {
      onNotify("字体移除失败，请重试", "error");
    } finally {
      writing.current = false;
      setPending(null);
    }
  }

  const renderFontRow = (font: ReadingFontPreset) => {
    const recent = recentSet.has(font.key) || font.variants?.some((v) => recentSet.has(v.fontKey));
    const isFav = favSet.has(font.key);
    const { isActive, variants, selectedVariant } = rowSelection(font);
    const faceCssFamily = selectedVariant?.cssFamily ?? font.cssFamily;
    const faceWeight = selectedVariant?.weight ?? font.weights?.[0] ?? 400;
    const nameSizePx = Math.max(
      17,
      Math.min(18.5, Number((17.5 * (font.opticalScale || 1)).toFixed(2))),
    );

    return (
      <div
        key={font.key}
        className="reader-font-row"
        data-family-key={font.key}
        data-active={isActive ? "true" : undefined}
      >
        <button
          type="button"
          className="reader-font-row-main"
          style={{ minWidth: 88 }}
          aria-pressed={isActive}
          onClick={() => {
            if (!isActive) void applyFont(font);
          }}
        >
          <span className="reader-font-row-names">
            <span
              className="reader-font-row-title"
              style={{
                fontFamily: faceCssFamily,
                fontWeight: faceWeight,
                fontSize: `${nameSizePx}px`,
              }}
            >
              {font.label}
            </span>
            {recent && (
              <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">最近使用</span>
            )}
            {font.subtitle && (
              <span
                className="reader-font-row-sub"
                style={{ fontSize: 12, color: "var(--ink-secondary)" }}
              >
                {font.subtitle}
              </span>
            )}
          </span>
        </button>
        {variants ? (
          <select
            aria-label={`选择「${font.label}」字重`}
            className="reader-font-variant-select"
            value={selectedVariant?.key ?? variants[0]!.key}
            onChange={(e) => {
              const picked = variants.find((v) => v.key === e.currentTarget.value);
              if (picked) void applyFont(font, picked.weight, false, picked.fontKey);
            }}
          >
            {variants.map((v) => (
              <option key={v.key} value={v.key}>
                {v.label}
              </option>
            ))}
          </select>
        ) : font.isVariable ? (
          <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">可变</span>
        ) : null}
        <button
          type="button"
          className="ps-action-btn reader-font-row-action text-[var(--ink-secondary)]"
          aria-label={isFav ? `取消收藏「${font.label}」` : `收藏字体「${font.label}」`}
          aria-pressed={isFav}
          onClick={() => setFavoriteKeys(toggleFavoriteFont(font.key))}
        >
          <Icon
            name="star"
            size={15}
            className={isFav ? "text-[var(--accent-vermilion-ink)]" : ""}
          />
        </button>
        {font.source === "system" && /^[a-f0-9]{32}$/.test(font.key) && (
          <button
            type="button"
            className="ps-action-btn reader-font-row-action text-[12px] text-[var(--ink-secondary)]"
            aria-label={`从本机库移除「${font.label}」`}
            disabled={busy}
            onClick={() => {
              removeSavedLocalFamily(font.key);
              setScaleEpoch((n) => n + 1);
            }}
          >
            移除
          </button>
        )}
        {font.source === "custom" && (onRemoveCustomFont || onRemoveCustomFonts) && (
          <button
            type="button"
            className="ps-action-btn reader-font-row-action text-[12px] text-[var(--ink-secondary)]"
            aria-label={`移除字体「${font.label}」`}
            disabled={busy}
            onClick={() => {
              if (writing.current || pin?.blocked || reader.book.coReadingTakenDown) return;
              const intent = removalIntent(font);
              if (intent) request(intent);
              else setImportStatus("字体列表已更新，请重新选择。");
            }}
          >
            移除
          </button>
        )}
      </div>
    );
  };

  const family = removal && removal.value.ids.length > 1;
  return (
    <div className="reader-font-picker" ref={picker}>
      <div className="ps-ui-label space-y-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
        <p>{local ? "仅本书" : "全局默认"} · 字体按字族分组，所有书共用收藏和视觉比例。</p>
        <p>
          字体同步包括字体选择、字重、视觉比例、收藏和分组。本机字体需要在其他设备上匹配。
        </p>
        {!current && isEpub(reader) && (
          <p role="status" className="text-[var(--ink-primary)]">
            原文排版优先使用原书内嵌字体。选择下方字体将切换到智能排版。
          </p>
        )}
      </div>
      <section className="reader-font-specimen" aria-label="当前字体实时预览">
        <div className="reader-font-specimen-meta">
          <span className="ps-ui-label truncate font-medium text-[var(--ink-primary)]">
            {specimenFont.label}
          </span>
          <span className="ps-ui-label shrink-0 text-[12px] text-[var(--ink-secondary)]">
            {activeVariantLabel}
          </span>
        </div>
        <p
          className="reader-font-specimen-text"
          style={{
            fontFamily: specimenFont.cssFamily,
            fontWeight: activeWeight,
            fontSize: `${16.5 * activeScale}px`,
          }}
        >
          {sample}
        </p>
      </section>

      {/* Compact single-row utility bar */}
      <div className="reader-font-toolbar flex-wrap">
        {(onImportCustomFont || onImportCustomFontFiles || onImportCustomFontFile) && (
          <>
            <button
              type="button"
              className="reader-action min-h-[44px] px-2 text-[13px]"
              disabled={busy}
              aria-busy={pending === "import"}
              onClick={() => {
                if (onImportCustomFont && isTauriRuntime()) void importFont(onImportCustomFont);
                else input.current?.click();
              }}
            >
              {pending === "import" ? "正在导入…" : "导入字体 ＋"}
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
                  if (onImportCustomFontFiles)
                    void importFont(() => onImportCustomFontFiles(files));
                  else if (onImportCustomFontFile)
                    void importFont(() => importFontFiles(files, onImportCustomFontFile));
                }}
              />
            )}
          </>
        )}
        {activeFamilyPreset && (
          <button
            type="button"
            className="reader-action ml-auto min-h-[44px] px-2 text-[12px] text-[var(--ink-secondary)]"
            aria-expanded={scaleOpen}
            onClick={() => setScaleOpen((v) => !v)}
          >
            视觉比例 {Math.round(activeScale * 100)}%
            <Icon name={scaleOpen ? "chevron-down" : "chevron-right"} size={14} />
          </button>
        )}
      </div>

      {(importStatus || pending === "remove") && (
        <p
          className="ps-ui-label m-0 whitespace-pre-wrap py-1 text-[12px] text-[var(--ink-secondary)]"
          role="status"
        >
          {pending === "remove" ? "正在移除字体…" : importStatus}
        </p>
      )}
      {warning && (
        <div className={flatRowClass}>
          <span role="status" className="ps-ui-label text-[12px]">
            部分文字可能需要其他字体补齐。
          </span>
          <button
            type="button"
            className="reader-action ml-auto"
            onClick={() => void applyFont(warning.font, warning.weight, true, warning.fontKey)}
          >
            仍然使用
          </button>
        </div>
      )}

      {/* Collapsible optical scale slider (collapsed by default) */}
      {scaleOpen && activeFamilyPreset && (
        <div className="my-1.5 space-y-2 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">
              调整「{activeFamilyPreset.label}」视觉大小
            </span>
            <span className="ps-ui-label ps-tabular text-[12px] text-[var(--ink-primary)]">
              {Math.round(activeScale * 100)}%
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="range"
              aria-label="字体视觉比例微调"
              className="ps-range min-h-[44px] min-w-[44px] flex-1"
              min={scaleMin}
              max={scaleMax}
              step={scaleStep}
              value={activeScale}
              aria-valuetext={`${Math.round(activeScale * 100)}%`}
              onChange={(e) => changeScale(e.currentTarget.valueAsNumber)}
            />
            {activeManualScale && (
              <button
                type="button"
                className="reader-action min-h-[44px] min-w-[44px] px-2 text-[12px]"
                aria-label="恢复该字体的自动视觉比例"
                onClick={() => changeScale()}
              >
                自动
              </button>
            )}
          </div>
        </div>
      )}

      <LocalFontPicker
        onStart={() => {
          const id = ++revision.current;
          return () => id === revision.current;
        }}
        text={sample}
        current={current}
        onSelect={(font, weight) => void applyFont(font, weight)}
      />

      {/* Search bar appears ONLY when more than 10 font families exist */}
      {showSearch && (
        <div className="py-1.5">
          <input
            type="search"
            aria-label="搜索阅读字体"
            placeholder="搜索字体名称（中文或英文）"
            className="reader-field min-h-[44px] py-1.5 text-[14px]"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.currentTarget.value)}
          />
        </div>
      )}

      {!filtered.length && (
        <p
          className="ps-ui-label py-6 text-center text-[13px] text-[var(--ink-secondary)]"
          role="status"
        >
          没有匹配的字体
        </p>
      )}
      {[
        { title: "收藏", items: favoriteFonts },
        { title: "已导入", items: customFonts },
        { title: "系统字体", items: savedSystemFonts },
        { title: "内置字体", items: bundledFonts },
      ].map(({ title, items }) =>
        items.length ? (
          <div key={title} className="reader-font-group">
            <p className="reader-font-group-title" style={{ color: "var(--ink-secondary)" }}>
              {title}（{items.length}）
            </p>
            {items.map(renderFontRow)}
          </div>
        ) : null,
      )}
      {removal && (
        <ConfirmDialog<"file" | "family">
          key={removal.id}
          title={`移除字体「${removal.value.family}」？`}
          message={
            <>
              {removal.value.fileName && <p>当前文件：{removal.value.fileName}</p>}
              <p>移除后会改用同字族的其他字重或默认字体，原始文件不受影响。</p>
              <p>移除 TTC 或可变字体时，会一并移除该文件内的所有字体和字重。</p>
              {family && !onRemoveCustomFonts && <p>请更新客户端后再移除整个字族。</p>}
            </>
          }
          actions={[
            {
              value: "file",
              label: family ? `仅移除当前字重（${removal.value.variant}）` : "移除",
              tone: "danger",
            },
            ...(family && onRemoveCustomFonts
              ? [
                  {
                    value: "family" as const,
                    label: `移除整个字族（共 ${removal.value.ids.length} 个文件）`,
                    tone: "danger" as const,
                  },
                ]
              : []),
          ]}
          onDismiss={() => dismiss(removal.id)}
          onChoose={(scope) => void removeFont(removal.id, scope)}
        />
      )}
    </div>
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
  return <TypographyEditor key={props.reader.book.id} {...props} />;
}

function TypographyEditor(props: Props) {
  useEffect(() => {
    ensureOptionalReadingFontsLoaded();
  }, []);

  const { reader: source, page, setPage, direction, close } = props;
  const stored = source.bookTypographyOverride ?? null;
  const enabled = !!activeBookTypography(stored);
  const [bookScope, setBookScope] = useState<boolean | null>(null);
  const [linked, setLinked] = useState(false);
  const local = (bookScope ?? enabled) && !!source.onUpdateBookTypography;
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
  const activeFont =
    findReadingFont(props.fonts, resolveFontAlias(props.fonts, reader.prefs.fontKey)) ??
    props.activeFont;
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
  const global = source.globalPrefs ?? source.prefs;
  // Inspect sparse edits, never a projection with inherited family and weight filled in.
  const fontEdits = local ? (stored && bookFields(stored).font) : global.typographyV2?.font;
  const hasFontEdits =
    fontEdits?.family !== undefined ||
    fontEdits?.weight !== undefined ||
    (!local && global.fontKey !== "default");

  function resetBook() {
    // Follow the stored switch after the owner confirms or cancels a reset.
    setBookScope(null);
    if (source.onResetBookTypography) source.onResetBookTypography();
    else void onUpdateBookTypography?.(null);
  }

  function reset(fields: TypographyField[]) {
    if (!local) {
      source.onUpdatePrefs(resetReaderTypography(global, fields));
      return;
    }
    if (!stored || !onUpdateBookTypography) return;
    const patch = { resetFields: fields };
    const remaining = applyBookTypographyPatch(stored, patch);
    // An enabled, version-only record would still opt the book into independent settings.
    if (!remaining || Object.keys(bookFields(remaining)).length === 1) {
      if (fields.includes("publisherMode")) {
        resetBook();
      } else {
        // Removing the last field must not redirect the next edit to global preferences.
        setBookScope(true);
        void onUpdateBookTypography(null);
      }
      return;
    }
    void onUpdateBookTypography(patch);
  }

  const publisherOptions = (
    <PublisherOptions
      reader={controls}
      local={local}
      resetFont={hasFontEdits ? () => reset(["family", "weight"]) : undefined}
    />
  );
  const main = !direction && page === "main";
  const title = direction
    ? "漫画显示设置"
    : {
        main: "排版",
        precision: "更多排版",
        fonts: "选择阅读字体",
        publisher: "排版模式",
        display: "阅读显示与操作",
        paragraph: "更多排版",
        margins: "更多排版",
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
      <Icon name="chevron-right" size={18} />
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
            aria-label="返回排版"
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
                local ? "编辑范围为仅本书，切换到全局默认" : "编辑范围为全局默认，切换到仅本书"
            }
            aria-pressed={local}
            className="reader-action reader-scope"
              title="切换编辑范围。字号、边距、栏数、行宽和翻页方式仅保存在本机"
              onClick={() => setBookScope(!local)}
            >
              {local ? "仅本书" : "全局默认"}
            <Icon name={local ? "check" : "chevron-right"} size={16} />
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
              onCheckedChange={(value) => {
                setBookScope(value);
                void onUpdateBookTypography({ enabled: value });
              }}
            />
            {stored && (
              <button
                className="reader-action"
                type="button"
                onClick={resetBook}
              >
                恢复全局默认
              </button>
            )}
            {local && !enabled && (
              <span className="ps-ui-label text-[12px]">修改本书参数后自动启用独立排版</span>
            )}
            {!local && enabled && (
              <span className="ps-ui-label text-[12px]">本书已单独设置的项目不受全局修改影响</span>
            )}
          </div>
        )}
        {!direction && bookTypographyError && <p role="alert">{bookTypographyError}</p>}
        {direction || page === "display" ? (
          <>
            {direction && <LayoutOptions {...props} reader={controls} />}
            <DisplayOptions display={display} />
            {props.onReadingFocusChange && (
              <div className={flatRowClass + " flex-wrap"}>
                <span className="ps-ui-label reader-type-label">当前段引导</span>
                <SegmentTrack
                  role="group"
                  aria-label="当前段引导"
                  className="min-w-0 flex-1 basis-48"
                  count={focusModes.length}
                  index={focusModes.findIndex((mode) => mode === props.readingFocus)}
                >
                  {focusModes.map((mode) => (
                    <button
                      type="button"
                      key={mode}
                      className="ps-choice min-h-[44px] min-w-[44px]"
                      aria-pressed={mode === props.readingFocus}
                      onClick={() => props.onReadingFocusChange?.(mode)}
                    >
                      {{ off: "关闭", hint: "轻提示", soft: "柔和高亮" }[mode]}
                    </button>
                  ))}
                </SegmentTrack>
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
              <div className={flatRowClass + " flex-wrap"}>
                <span className="ps-ui-label reader-type-label">极暗夜读</span>
                <SegmentTrack
                  role="group"
                  aria-label="极暗夜读"
                  className="min-w-0 flex-1 basis-44"
                  count={dimLevels.length}
                  index={dimLevels.indexOf(prefs.extraDim)}
                >
                  {dimLevels.map((level) => (
                    <button
                      type="button"
                      key={level}
                      aria-label={level === 0 ? "关闭极暗夜读" : `极暗夜读 ${level}%`}
                      className="ps-choice min-h-[44px] min-w-[44px]"
                      aria-pressed={prefs.extraDim === level}
                      onClick={() => update({ extraDim: level })}
                    >
                      {level === 0 ? "关" : `${level}%`}
                    </button>
                  ))}
                </SegmentTrack>
              </div>
            )}
          </>
        ) : page === "publisher" ? (
          publisherOptions
        ) : page === "fonts" ? (
          <>
            {!isEpub(reader) && (
              <WarmSwitch
                label="默认衬线字体"
                checked={prefs.usePublisherStyles}
                onCheckedChange={(checked) => update(modePatch(checked ? "preserve" : "smart"))}
              />
            )}
            <FontList
              key={local ? "book" : "global"}
              {...props}
              activeFont={activeFont}
              reader={controls}
              local={local}
              refreshScale={() => source.onUpdatePrefs({})}
            />
          </>
        ) : page !== "main" ? (
          <>
            {isEpub(reader) && (
              <section className="border-b border-[var(--border-hair)] pb-3">
                <h3 className="ps-ui-label mb-2 text-[13px] text-[var(--ink-secondary)]">
                  排版模式 · {local ? "仅本书" : "全局默认"}
                </h3>
                {publisherOptions}
              </section>
            )}
            <PreciseTypography
              linked={linked}
              setLinked={setLinked}
              section="precision"
              margins={prefs.typographyV2?.layout?.margins}
              value={value}
              local={local}
              activeFont={activeFont}
              apply={(typographyV2) => update({ typographyV2 })}
              reset={reset}
            />
          </>
        ) : (
          <>
            {/* Block 1: 字体 + 字号 */}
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

            {/* Block 2: 纸色 + 轻量日间/夜间 */}
            <section className="reader-quick-papers" aria-label="纸色">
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
                    <div
                      className="reader-papers-header flex-wrap"
                      style={{ justifyContent: "flex-start" }}
                    >
                      <span className="ps-ui-label text-[var(--ink-secondary)]">纸色</span>
                      <SegmentTrack
                        role="group"
                        aria-label="日夜模式"
                        className="basis-28"
                        count={2}
                        index={Number(isDark)}
                      >
                        {[false, true].map((dark) => (
                          <button
                            type="button"
                            key={String(dark)}
                            className="ps-choice min-h-[44px] min-w-[44px]"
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
                      </SegmentTrack>
                      {!followingApp && (
                        <button
                          type="button"
                          style={{ marginInlineStart: "auto" }}
                          className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end border-0 bg-transparent px-1 text-[12px] text-[var(--ink-secondary)]"
                          onClick={() =>
                            update(isDark ? { nightPaper: "app" } : { dayPaper: "app" })
                          }
                        >
                          跟随应用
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
                            {selected && <Icon name="check" size={14} />}
                            <span>{paper.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </section>

            {/* Block 3: 翻页方式 */}
            <LayoutOptions {...props} reader={controls} />

            {/* Block 4: 行距 + 边距 */}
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

            {/* Only 2 clean drill-downs */}
            <nav className="reader-more-type" aria-label="更多设置">
              {drill("precision", "更多排版")}
              {drill("display", "阅读显示与操作")}
            </nav>
          </>
        )}
      </div>
    </TypographySurface>
  );
}
