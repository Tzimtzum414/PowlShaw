import {
  SHARE_CARD_PALETTES,
  clampExcerptQuote,
  drawExcerptCardE1,
  excerptMetadata,
  excerptDisplayName,
  safeExcerptText,
  wrapKinsokuLines as wrapCardLines,
  type ExcerptColumnMode,
  type ShareCardPalette,
} from "@powlshaw/reader-core";
import type { ReadingFont } from "@powlshaw/contracts";
import {
  ensureReadingFontReadyForText,
  extractCustomFontId,
  resolveReadingFontStack,
} from "./reading-fonts";

export type { WrappedExcerptLine } from "@powlshaw/reader-core";

export type ExcerptCardStyle = "washi" | "vermilion" | "inkstone" | "celadon";

export interface ExcerptCardInput {
  readonly quoteText: string;
  readonly noteEntries?: readonly { text: string; attribution?: string }[];
  readonly noteLabel?: string;
  readonly noteText?: string | null;
  readonly noteAuthor?: string | null;
  readonly sourceTitle: string;
  readonly sourceAuthor: string;
  readonly chapterTitle?: string | null;
  readonly sourceKind: "reading_book" | "work";
  /** Optional custom colophon brand tag (e.g. `POWLSHAW · 随笔`). */
  readonly brandLabel?: string | null;
  /** Only provided for revealed, publicly published original works. */
  readonly publicUrlLabel?: string | null;
  readonly dateLabel?: string | null;
  readonly style: ExcerptCardStyle;
  readonly includeNote: boolean;
  readonly includeChapter: boolean;
  readonly includeMeta?: boolean;
  readonly includeSource?: boolean;
  readonly includeDate?: boolean;
  readonly includeReader?: boolean;
  readonly readerDisplayName?: string | null;
  readonly includePublicUrl: boolean;
  /** When true, render excerpt quote body using `readingFont` (including built-in OFL & local custom fonts). */
  readonly followReadingFont?: boolean;
  readonly readingFont?: ReadingFont | null;
  /** Optional 2-em first-line paragraph indentation for prose paragraphs. */
  readonly firstLineIndent?: boolean;
  readonly columns?: ExcerptColumnMode;
}

export const READING_BOOK_EXCERPT_MAX_CHARS = 900;
export const WORK_EXCERPT_MAX_CHARS = 1500;

export function getExcerptMaxChars(sourceKind: "reading_book" | "work"): number {
  return sourceKind === "reading_book" ? READING_BOOK_EXCERPT_MAX_CHARS : WORK_EXCERPT_MAX_CHARS;
}

export interface ExcerptCardRenderSummary {
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly truncated: boolean;
}

const FONT_DISPLAY =
  '"PS-CJK-Punct-Display", "Newsreader", "Source Han Serif SC", "Noto Serif SC", Georgia, serif';
const FONT_BODY =
  '"PS-CJK-Punct-Body", "Newsreader", "Source Han Serif SC", "Noto Serif SC", Georgia, serif';
const FONT_MARGINALIA =
  '"PS-CJK-Punct-Fangsong", "Newsreader Italic", "Zhuque Fangsong", "STFangsong", "FangSong", "Noto Serif SC", serif';
const FONT_UI =
  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
const FONT_MONO = '"JetBrains Mono", ui-monospace, monospace';

export type ExcerptCardPalette = Readonly<
  ShareCardPalette & {
    noteAuthorInk: string;
    borderStrong: string;
  }
>;

function webPalette(key: ExcerptCardStyle): ExcerptCardPalette {
  const palette = SHARE_CARD_PALETTES[key];
  return { ...palette, noteAuthorInk: palette.inkMuted, borderStrong: palette.accent };
}

export const EXCERPT_CARD_PALETTES: Readonly<Record<ExcerptCardStyle, ExcerptCardPalette>> = {
  washi: webPalette("washi"),
  vermilion: webPalette("vermilion"),
  inkstone: webPalette("inkstone"),
  celadon: webPalette("celadon"),
};

// Retain the old option type for callers that explicitly disable punctuation overhang.
export const wrapKinsokuLines: (
  measure: (text: string) => number,
  text: string,
  width: number,
  options?: { firstLineIndentPx?: number; hangTolerancePx?: number },
) => ReturnType<typeof wrapCardLines> = wrapCardLines;

export function clampExcerptText(
  raw: string,
  sourceKind: "reading_book" | "work",
): { readonly text: string; readonly truncated: boolean; readonly limit: number } {
  return clampExcerptQuote(raw, getExcerptMaxChars(sourceKind));
}

function clampByCodePoints(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  if (chars.length <= maxChars) return raw;
  return `${chars
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`;
}

function excerptEntries(input: ExcerptCardInput) {
  if (!input.includeNote) return [];
  const limit = input.sourceKind === "reading_book" ? 280 : 600;
  if (input.noteEntries) {
    return input.noteEntries
      .map(({ text, attribution }) => ({
        text: clampByCodePoints(safeExcerptText(text), limit),
        attribution: safeExcerptText(attribution),
      }))
      .filter((entry) => entry.text);
  }
  const trimmedNote = clampByCodePoints(safeExcerptText(input.noteText), limit);
  const noteAuthor = input.noteLabel ?? excerptDisplayName(input.noteAuthor);
  return trimmedNote ? [{ text: trimmedNote, attribution: noteAuthor }] : [];
}

const FONT_READY_TIMEOUT_MS = 1800;
const MAX_CONFIRMED_GLYPHS_PER_FAMILY = 2000;
const confirmedFontGlyphs = new Map<string, Set<string>>();

function getConfirmedSet(family: string): Set<string> {
  let set = confirmedFontGlyphs.get(family);
  if (!set) {
    set = new Set<string>();
    confirmedFontGlyphs.set(family, set);
  }
  return set;
}

function getMissingCharsForFamilies(
  families: readonly string[],
  rawText: string,
  weight = 400,
): string {
  if (families.length === 0 || !rawText) return "";
  const missing = new Set<string>();
  const sampleChars = Array.from(rawText).slice(0, 1600);
  for (const ch of sampleChars) {
    // Interior spaces select the Latin font shard even in an otherwise CJK quote.
    if (ch !== " " && /\s/.test(ch)) continue;
    for (const family of families) {
      if (!confirmedFontGlyphs.get(`${weight}:${family}`)?.has(ch)) {
        missing.add(ch);
        break;
      }
    }
  }
  return [...missing].join("");
}

function markCharsConfirmed(families: readonly string[], rawText: string): void {
  const sampleChars = Array.from(rawText).slice(0, 1600);
  for (const family of families) {
    const set = getConfirmedSet(family);
    for (const ch of sampleChars) {
      if (ch !== " " && /\s/.test(ch)) continue;
      if (set.size >= MAX_CONFIRMED_GLYPHS_PER_FAMILY && !set.has(ch)) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
      set.add(ch);
    }
  }
}

async function loadFamiliesStrict(
  families: readonly string[],
  sample: string,
  weight = 400,
): Promise<boolean> {
  if (typeof document === "undefined" || !document.fonts?.load || families.length === 0) {
    return false;
  }
  const uniqueSample = [...new Set(Array.from(sample))].slice(0, 1600).join("");
  if (!uniqueSample) return false;
  const results = await Promise.allSettled(
    families.map((fam) =>
      document.fonts.load(
        `${weight} 18px "${fam}"`,
        fam === "Newsreader Italic" ? " " + uniqueSample : uniqueSample,
      ),
    ),
  );
  let loadedAny = false;
  for (let i = 0; i < families.length; i += 1) {
    const r = results[i];
    if (r?.status === "fulfilled" && r.value.some((face) => face.status === "loaded")) {
      markCharsConfirmed([`${weight}:${families[i]!}`], uniqueSample);
      loadedAny = true;
    }
  }
  return loadedAny;
}

export function excerptFontReady(input: ExcerptCardInput) {
  if (!input.followReadingFont) return true;
  if (!input.readingFont) return false;
  const { loadTarget } = resolveReadingFontStack(input.readingFont, "canvas");
  if (!loadTarget) return true; // Native system stacks have no downloadable face.
  if (typeof document === "undefined" || !document.fonts?.check) return false;
  try {
    if (!document.fonts.check(`400 18px "${loadTarget}"`, input.quoteText)) return false;
    // check() alone also succeeds for an entirely missing family.
    for (const face of document.fonts) {
      if (face.family.replace(/^["']|["']$/g, "") === loadTarget && face.status === "loaded")
        return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Synchronously draws the excerpt card onto `canvas` using already-loaded font faces so
 * style/toggle edits repaint visibly inside the current frame (`< 16ms`).
 */
export function drawExcerptCardSync(
  canvas: HTMLCanvasElement,
  input: ExcerptCardInput,
): ExcerptCardRenderSummary {
  if (!safeExcerptText(input.quoteText)) throw new Error("Invalid excerpt");
  const { text, truncated } = clampExcerptText(input.quoteText, input.sourceKind);
  const activeFont =
    input.followReadingFont && input.readingFont && excerptFontReady(input)
      ? resolveReadingFontStack(input.readingFont, "canvas")
      : null;
  const { logicalWidth, logicalHeight } = drawExcerptCardE1(
    canvas,
    {
      ...input,
      quoteText: text,
      columns: input.columns ?? "auto",
      entries: excerptEntries(input),
      paper: input.style,
      kind: input.sourceKind === "reading_book" ? "coreading" : "library_work",
      explicitBrandLabel: input.brandLabel ?? null,
      includeDate: input.includeDate ?? input.includeMeta ?? true,
      includePublicUrl: input.sourceKind === "work" && input.includePublicUrl,
      showCover: false,
    },
    {
      display: FONT_DISPLAY,
      readingFont: activeFont?.family ?? FONT_BODY,
      readingFontOpticalScale: activeFont?.opticalScale ?? 1,
      note: FONT_MARGINALIA,
      ui: FONT_UI,
      mono: FONT_MONO,
    },
  );
  return { logicalWidth, logicalHeight, truncated };
}

/**
 * Checks whether all fonts/shards required for `input` are already warm in memory.
 * Returns `false` synchronously (`0ms`) when warm; otherwise awaits only missing font shards
 * with a bounded timeout and returns `true` so callers can trigger a single crisp repaint.
 */
export async function ensureExcerptFontsReady(
  input: ExcerptCardInput,
  onLateReady?: () => void,
): Promise<boolean> {
  if (typeof document === "undefined" || !document.fonts) return false;
  const { text } = clampExcerptText(input.quoteText, input.sourceKind);
  const titleAndAuthor = excerptMetadata(input).source;
  const noteChars = excerptEntries(input)
    .map((entry) => entry.text)
    .join("");

  const displayFamilies = ["PS-CJK-Punct-Display", "Newsreader", "Source Han Serif SC"];
  const bodyFamilies = ["PS-CJK-Punct-Body", "Newsreader", "Source Han Serif SC"];
  const fangsongFamilies = ["PS-CJK-Punct-Fangsong", "Newsreader Italic", "Zhuque Fangsong"];

  const tasks: Promise<boolean>[] = [];
  const monoFamilies = ["JetBrains Mono"];
  const monoSample =
    "POWLSHAW 0123456789-" +
    (input.brandLabel ?? "") +
    (input.sourceKind === "work" && input.includePublicUrl ? (input.publicUrlLabel ?? "") : "");
  const missingMono = getMissingCharsForFamilies(monoFamilies, monoSample);
  if (missingMono) tasks.push(loadFamiliesStrict(monoFamilies, missingMono));
  // The two-line source may generate an ellipsis that isn't in the original title.
  const missingDisplay = getMissingCharsForFamilies(
    displayFamilies,
    titleAndAuthor ? "…" + titleAndAuthor : "",
    500,
  );
  if (missingDisplay.length > 0) {
    tasks.push(loadFamiliesStrict(displayFamilies, missingDisplay, 500));
  }

  if (input.followReadingFont && input.readingFont) {
    const customId = extractCustomFontId(input.readingFont);
    if (customId) {
      if (!excerptFontReady(input)) {
        tasks.push(
          ensureReadingFontReadyForText(input.readingFont, text).then(() =>
            excerptFontReady(input),
          ),
        );
      }
    } else {
      const { loadFamilies } = resolveReadingFontStack(input.readingFont, "canvas");
      if (loadFamilies.length > 0) {
        const missingCustomBuiltin = getMissingCharsForFamilies(loadFamilies, text);
        if (missingCustomBuiltin.length > 0) {
          tasks.push(loadFamiliesStrict(loadFamilies, missingCustomBuiltin));
        }
      }
    }
  }
  if (!input.followReadingFont || !excerptFontReady(input)) {
    const missingBody = getMissingCharsForFamilies(bodyFamilies, text);
    if (missingBody.length > 0) {
      tasks.push(loadFamiliesStrict(bodyFamilies, missingBody));
    }
  }

  if (noteChars.trim().length > 0) {
    const missingNote = getMissingCharsForFamilies(fangsongFamilies, noteChars);
    if (missingNote.length > 0) {
      tasks.push(loadFamiliesStrict(fangsongFamilies, missingNote));
    }
  }

  if (tasks.length === 0) return false;

  let timedOut = false;
  const allSettled = Promise.allSettled(tasks).then((list) =>
    list.some((item) => item.status === "fulfilled" && item.value),
  );
  if (onLateReady) {
    void allSettled.then((loadedAny) => {
      if (timedOut && loadedAny) {
        onLateReady();
      }
    });
  }
  const outcome = await Promise.race([
    allSettled,
    new Promise<boolean>((resolve) =>
      window.setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, FONT_READY_TIMEOUT_MS),
    ),
  ]);
  if (outcome && document.fonts.ready) {
    await Promise.race([
      document.fonts.ready.catch(() => undefined),
      new Promise<void>((resolve) => window.setTimeout(resolve, FONT_READY_TIMEOUT_MS)),
    ]);
  }
  return outcome;
}

export async function renderExcerptCardCanvas(
  canvas: HTMLCanvasElement,
  input: ExcerptCardInput,
): Promise<ExcerptCardRenderSummary> {
  await ensureExcerptFontsReady(input);
  return drawExcerptCardSync(canvas, input);
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

export async function exportExcerptCardPngBlob(
  input: ExcerptCardInput,
): Promise<{ readonly blob: Blob; readonly summary: ExcerptCardRenderSummary }> {
  const canvas = document.createElement("canvas");
  const summary = await renderExcerptCardCanvas(canvas, input);
  const blob = await canvasToPngBlob(canvas);
  return { blob, summary };
}
