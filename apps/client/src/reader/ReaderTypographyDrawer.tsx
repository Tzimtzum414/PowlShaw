import { LocalFontPicker } from "../components/reading/LocalFontPicker";
import { ensureFace, sampleSentence } from "../lib/local-fonts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusModes, type ReadingFocusMode } from "./useReadingFocus";
import { PreciseTypography, defaultFields } from "./PreciseTypography";
import { legacySize, marginWidths, typographyValue } from "../lib/typography";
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

export type TypographyPage = "main" | "fonts" | "layout" | "precision";

// Only these fields have a per-book representation. Paper, dimming and device
// controls always go through the original global writer, even in a mixed patch.
function updateTypography(reader: UnifiedReaderViewProps, patch: Partial<ReaderTypographyPrefs>) {
  const local = reader.bookTypographyOverride != null && reader.onUpdateBookTypography;
  const extra: TypographyOverride = { version: 2 };
  if (patch.fontKey)
    extra.font = {
      family: patch.fontKey,
      publisherMode: publisherMode(reader.prefs) === "uniform" ? "uniform" : "body",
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
        ? { ...patch, typographyV2: mergeTypographyOverrides(typographyValue(reader.prefs), edits) }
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
  if (Object.keys(book).length) void local(book);
  if (Object.keys(global).length) reader.onUpdatePrefs(global);
}

type Props = {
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
  ["slide", "平滑"],
  ["none", "无动画"],
  ["scroll", "上下滚动"],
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
    const frame = document.querySelector(".ps-work-frame, .reader-frame");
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
      {vertical ? (
        <p className="ps-ui-label">竖排时左右滚动</p>
      ) : (
        <div className={flatRowClass}>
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
        </div>
      )}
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
      <div>
        {!direction && (
          <>
            <WarmSwitch
              className={flatRowClass}
              label="竖排阅读（从右至左）"
              checked={vertical}
              onCheckedChange={(value) =>
                update({ writingDirection: value ? "vertical-rl" : "horizontal" })
              }
            />
            {!vertical && prefs.pageTurnMode !== "scroll" && (
              <>
                <div className={flatRowClass} role="group" aria-label="宽屏双栏">
                  {(
                    [
                      ["auto", "自动"],
                      ["single", "单栏"],
                      ["double", "双栏"],
                    ] as const
                  ).map(([columns, label]) => (
                    <button
                      type="button"
                      key={columns}
                      className={flatChoiceButton}
                      aria-pressed={readerColumns(prefs) === columns}
                      onClick={() =>
                        update({
                          twoColumnDesktop: columns !== "single",
                          typographyV2: { version: 2, layout: { columns } },
                        })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {narrow && <p className="ps-ui-label">当前可用宽度不足，暂时使用单栏。</p>}
              </>
            )}
            {reader.onUpdateBookTypography && <p className="ps-ui-label">所有书共用</p>}
            <WarmSwitch
              className={flatRowClass}
              label="显示章名和页码"
              checked={prefs.showHeaderFooterMeta}
              onCheckedChange={(showHeaderFooterMeta) => update({ showHeaderFooterMeta })}
            />
          </>
        )}
        <WarmSwitch
          className={flatRowClass}
          label="单手模式（点两侧都翻到下一页）"
          checked={prefs.oneHandNextOnly}
          onCheckedChange={(oneHandNextOnly) => update({ oneHandNextOnly })}
        />
        <WarmSwitch
          className={flatRowClass}
          label={reader.chrome?.fullscreen ? "全屏阅读" : "隐藏状态栏"}
          checked={reader.chrome?.preferred ?? prefs.immersiveHideStatusBar}
          onCheckedChange={
            reader.chrome?.setPreferred ??
            ((immersiveHideStatusBar) => update({ immersiveHideStatusBar }))
          }
        />
        {reader.chrome?.retry && (
          <button
            type="button"
            className={flatRowClass}
            disabled={!reader.chrome.available}
            onClick={() => void reader.chrome?.request(reader.chrome.preferred)}
          >
            {reader.chrome.retryLabel}
          </button>
        )}
        {isTauriRuntime() && /\bAndroid\b/i.test(navigator.userAgent) && (
          <WarmSwitch
            className={flatRowClass}
            label="音量键翻页"
            checked={prefs.volumeKeyTurn}
            onCheckedChange={(volumeKeyTurn) => update({ volumeKeyTurn })}
          />
        )}
      </div>
    </>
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
  const mode = publisherMode(reader.prefs);
  const reselect = reader.onReselectOriginal;
  return (
    <>
      <div className={flatRowClass}>
        <label className="ps-ui-label" htmlFor="reader-publisher-mode">
          原书排版
        </label>
        <select
          id="reader-publisher-mode"
          className="reader-action"
          value={mode}
          onChange={(e) => reader.onUpdatePrefs(modePatch(e.currentTarget.value as PublisherMode))}
        >
          <option value="preserve">保留原书样式</option>
          <option value="body">只替换正文字体</option>
          <option value="uniform">统一排版</option>
        </select>
      </div>
      {reader.chapters.some((ch) => ch.publisherUnavailable) && reselect && (
        <div className={flatRowClass}>
          <span role="status">原书排版暂不可用</span>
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
        </div>
      )}
    </>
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
  async function applyFont(font: ReadingFontPreset, weight?: number) {
    const id = ++revision.current;
    setImportStatus("");
    try {
      if (weight === undefined) await ensureFace(font);
    } catch {
      if (id === revision.current) setImportStatus("字体不可用或缺少常用中文字形，请换一款。");
      return;
    }
    if (id !== revision.current) return;
    setTrialKey(null);
    setImportStatus("");
    onUpdatePrefs({
      fontKey: font.key,
      usePublisherStyles: false,
      typographyV2: {
        version: 2,
        font: {
          family: font.key,
          publisherMode: publisherMode(prefs) === "uniform" ? "uniform" : "body",
          ...(weight && { weight: Math.max(300, Math.min(700, weight)) }),
        },
      },
    });
  }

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
              if (onImportCustomFont) void importFont(onImportCustomFont);
              else input.current?.click();
            }}
          >
            {pending === "import" ? "正在导入字体…" : "导入字体文件 ＋"}
          </button>
          {(onImportCustomFontFiles || onImportCustomFontFile) && (
            <>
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
              {onImportCustomFont && isTauriRuntime() && (
                <button
                  type="button"
                  className="reader-action"
                  disabled={busy}
                  onClick={() => input.current?.click()}
                >
                  从文件选择
                </button>
              )}
            </>
          )}
          <span className="ps-ui-label" role="status">
            {pending === "import" ? (
              <progress aria-label="正在导入字体" />
            ) : importStatus ? (
              importStatus
            ) : newFonts.length ? (
              `已导入 ${newFonts.length} 款字体`
            ) : (
              "TTF · OTF · WOFF · WOFF2 · TTC"
            )}
          </span>
        </div>
      )}
      {listed.map((font) => (
        <div key={font.key} className={flatRowClass + " font-option"}>
          <button
            type="button"
            className="reader-font"
            aria-pressed={(comparing ? trialKey : current?.key) === font.key}
            onClick={() => (comparing ? setTrialKey(font.key) : applyFont(font))}
          >
            <span className="ps-ui-label">{font.label}</span>
            <span style={{ fontFamily: font.cssFamily }} className="block truncate text-[17px]">
              {sample}
            </span>
          </button>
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
      ))}
    </>
  );
}

export function ReaderTypographyDrawer(props: Props) {
  useEffect(() => {
    ensureOptionalReadingFontsLoaded();
  }, []);

  const { reader, page, setPage, direction, close, activeFont } = props;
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
  const local = reader.bookTypographyOverride != null && !!onUpdateBookTypography;
  const update = (patch: Partial<ReaderTypographyPrefs>) => updateTypography(reader, patch);
  const controls = { ...reader, onUpdatePrefs: update };
  // reader-preview-sheet caps the main page at 54dvh and --ps-overlay-available.
  const main = !direction && page === "main";
  const title = direction
    ? "漫画显示设置"
    : page === "fonts"
      ? "选择阅读字体"
      : page === "precision"
        ? "详细排版"
        : page === "layout"
          ? "翻页与布局"
          : "排版与纸色";
  return (
    <WarmDrawer
      open
      onClose={close}
      title={title}
      mobileHeight="browse"
      scrimLight
      desktopFloating
      autoHeightDesktop
      maxHeightClass={
        main
          ? "reader-drawer reader-type-sheet reader-preview-sheet"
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
            <Icon name="chevron-left" size={18} />
          </button>
        )
      }
      headerRight={
        main &&
        !isEpub(reader) && (
          <button
            type="button"
            className="reader-action"
            aria-pressed={prefs.usePublisherStyles}
            onClick={() => update({ usePublisherStyles: !prefs.usePublisherStyles })}
          >
            默认衬线字体
          </button>
        )
      }
    >
      <div ref={panel} className="reader-type">
        {!direction && bookTypographyError && <p role="alert">{bookTypographyError}</p>}
        {direction || page === "layout" ? (
          <LayoutOptions {...props} reader={controls} />
        ) : page === "precision" ? (
          <PreciseTypography
            value={typographyValue(prefs)}
            local={local}
            apply={(typographyV2) => update({ typographyV2 })}
            reset={(fields) => {
              if (local) void onUpdateBookTypography({ resetFields: fields });
              else update({ typographyV2: defaultFields(fields) });
            }}
          />
        ) : page === "fonts" ? (
          <FontList {...props} reader={controls} local={local} />
        ) : (
          <>
            {isEpub(reader) && <PublisherOptions reader={controls} />}
            <div className={`${flatRowClass} reader-size`}>
              <span className="ps-ui-label reader-type-label">字号</span>
              <div role="group" aria-label="字号">
                <button
                  type="button"
                  className="reader-action"
                  aria-label="减小字号"
                  disabled={prefs.fontSizePx <= 12}
                  onClick={() => update({ fontSizePx: prefs.fontSizePx - 0.5 })}
                >
                  A−
                </button>
                <output className="ps-tabular">{prefs.fontSizePx}</output>
                <button
                  type="button"
                  className="reader-action"
                  aria-label="增大字号"
                  disabled={prefs.fontSizePx >= 48}
                  onClick={() => update({ fontSizePx: prefs.fontSizePx + 0.5 })}
                >
                  A+
                </button>
              </div>
              <button
                type="button"
                className="reader-action"
                aria-label={isDark ? "切换到日间模式" : "切换到夜间模式"}
                aria-pressed={isDark}
                onClick={() => {
                  if (isDark && prefs.extraDim !== 0) update({ extraDim: 0 });
                  onToggleDark();
                }}
              >
                <Icon name={isDark ? "sun" : "moon"} size={18} />
                <span className="ps-ui-label">{isDark ? "夜间" : "日间"}</span>
              </button>
            </div>
            <div className={flatRowClass}>
              <span className="ps-ui-label reader-type-label">行距</span>
              {(
                [
                  [1.65, "紧凑"],
                  [1.85, "标准"],
                  [prefs.lineHeight === 2.08 ? 2.08 : 2.1, "宽松"],
                ] as const
              ).map(([lineHeight, label]) => (
                <button
                  type="button"
                  key={lineHeight}
                  className={flatChoiceButton}
                  aria-pressed={prefs.lineHeight === lineHeight}
                  onClick={() => update({ lineHeight })}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className={flatRowClass}>
              <span className="ps-ui-label reader-type-label">边距</span>
              {(
                [
                  ["compact", "窄"],
                  ["standard", "适中"],
                  ["wide", "宽"],
                ] as const
              ).map(([marginPreset, label]) => (
                <button
                  type="button"
                  key={marginPreset}
                  className={flatChoiceButton}
                  aria-pressed={["left", "right"].every(
                    (side) =>
                      typographyValue(prefs).layout.margins[side as "left" | "right"] ===
                      marginWidths[marginPreset],
                  )}
                  onClick={() => update({ marginPreset })}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="reader-action reader-drill"
              onClick={() => setPage("precision")}
            >
              详细排版
              <Icon name="chevron-right" size={16} />
            </button>
            <section aria-label="纸色" className="border-b border-[var(--border-hair)] py-2.5">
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
                      <span className="ps-ui-label text-[var(--ink-secondary)]">阅读底色</span>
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
                            {isAppCurrent ? (
                              <span
                                aria-hidden="true"
                                className="reader-paper-sync-dot"
                                style={{
                                  backgroundColor: followingApp ? palette.redDisplay : palette.ink2,
                                }}
                              />
                            ) : null}
                            <span
                              aria-hidden="true"
                              className="reader-paper-sample"
                              style={{ color: selected ? palette.redDisplay : palette.ink1 }}
                            >
                              {selected ? <Icon name="check" size={16} /> : "文"}
                            </span>
                            <span>{paper.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </section>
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
            <button
              type="button"
              className="reader-action reader-drill"
              onClick={() => setPage("layout")}
            >
              翻页与布局
              <Icon name="chevron-right" size={16} />
            </button>
            {onUpdateBookTypography && (
              <div className="reader-type-scope">
                <WarmSwitch
                  label="只对本书生效"
                  checked={local}
                  onCheckedChange={(enabled) => void onUpdateBookTypography(enabled ? {} : null)}
                />
                {local && (
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="ps-ui-label">
                      字体、字号、行距、边距和翻页布局只对本书生效。纸色、亮度和操作习惯由所有书共用。
                    </span>
                    <button
                      type="button"
                      className="ps-action-btn"
                      onClick={() => void onUpdateBookTypography(null)}
                    >
                      恢复全局排版
                    </button>
                  </div>
                )}
              </div>
            )}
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
            )}
          </>
        )}
      </div>
    </WarmDrawer>
  );
}
