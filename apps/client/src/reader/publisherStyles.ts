import {
  normalizePublisherMode,
  type PublisherChapter,
  type PublisherStyle,
  type ReaderTypographyV2,
  type TypographyOverride,
} from "@powlshaw/contracts";
import { isGraphemeRange } from "@powlshaw/reader-core";
import type { ReaderChapter, ReaderTypographyPrefs } from "@/ports/types";
import {
  dropCapRange,
  richChapter,
  type RichParagraph,
  type RichRole,
  type TextRange,
} from "./rich-text";
import {
  isBox,
  resolveChapterTypography as resolveBaseTypography,
  type PublisherParagraph as BaseParagraph,
  type ResolvedFlowGroup as BaseGroup,
} from "./typographyResolver";
export { publisherMessages } from "./publisherMessages";
export {
  embeddedFaceKey,
  headingScale,
  type EmbeddedFace,
  type PublisherRun,
} from "./typographyResolver";

export type PublisherMode = ReaderTypographyV2["font"]["publisherMode"];
export function publisherMode(
  prefs: Pick<ReaderTypographyPrefs, "typographyV2" | "fontKey" | "usePublisherStyles">,
) {
  return normalizePublisherMode(
    prefs.typographyV2?.font?.publisherMode ?? (prefs.usePublisherStyles ? "preserve" : "smart"),
  );
}

type ExtraGroup = "box" | "callout" | "aside" | "index" | "notes" | "dialogue";
type Role = NonNullable<BaseParagraph["role"]> | RichRole;
export type ResolvedFlowGroup = Omit<BaseGroup, "kind"> & {
  kind: BaseGroup["kind"] | ExtraGroup;
};
type Initial = NonNullable<RichParagraph["dropCap"]>;
export type PublisherParagraph = Omit<BaseParagraph, "role"> &
  Pick<RichParagraph, "smallCaps" | "dropCap" | "dropCapRange"> & {
    role?: Role;
    smallCapsRanges?: readonly TextRange[];
  };

const fangSong = '"Zhuque Fangsong", STFangsong, FangSong, serif';
const endings = new Set<Role>(["attribution", "signature", "byline", "date"]);

function dialogueGroup(value: unknown): boolean {
  return value === "dialogue";
}

function extraRole(value: unknown): RichRole | undefined {
  if (value === "index" || value === "index_entry") return "index_entry";
  if (value === "notes") return "footnote";
  if (value === "dialogue" || value === "box" || value === "callout" || value === "aside")
    return value;
  return undefined;
}

function initial(value: unknown): Initial | undefined {
  if (value === true) return { chars: 1, lines: 2 };
  if (!value || typeof value !== "object") return;
  const { chars, lines } = value as Partial<Initial>;
  if (
    typeof chars === "number" &&
    Number.isInteger(chars) &&
    chars >= 1 &&
    chars <= 4 &&
    typeof lines === "number" &&
    Number.isInteger(lines) &&
    lines >= 2 &&
    lines <= 4
  )
    return { chars, lines };
}

type Extras = { smallCaps?: unknown; dropCap?: unknown };
type Row = PublisherChapter["layout"]["paragraphs"][string];

function stripExtras<T extends Extras>(value: T): Omit<T, keyof Extras> {
  const base = { ...value };
  delete base.dropCap;
  delete base.smallCaps;
  return base;
}

// Let the native resolver own every contracted role and group. Only translate
// older field aliases and the dialogue group missing from the flow schema.
const projections = new WeakMap<ReaderChapter, ReaderChapter>();

function compatibleChapter(chapter: ReaderChapter): ReaderChapter {
  const cached = projections.get(chapter);
  if (cached) return cached;
  const input = chapter.publisher;
  if (!input?.manifest?.styles || !input.layout?.paragraphs) return chapter;
  const { manifest, layout } = input;
  if (
    typeof manifest.styles !== "object" ||
    Array.isArray(manifest.styles) ||
    typeof layout.paragraphs !== "object" ||
    Array.isArray(layout.paragraphs) ||
    (layout.groups !== undefined && !Array.isArray(layout.groups))
  )
    return chapter;
  let changed = false;
  const styles = { ...manifest.styles };
  const paragraphs = { ...layout.paragraphs };
  for (const [id, style] of Object.entries(styles)) {
    if (!style || typeof style !== "object" || Array.isArray(style)) return chapter;
    const notes = (style.semanticRole as unknown) === "notes";
    if (!("dropCap" in style || "smallCaps" in style || notes)) continue;
    changed = true;
    const base = stripExtras(style as PublisherStyle & Extras);
    if (notes) base.semanticRole = "footnote";
    styles[id] = base;
  }
  for (const [id, row] of Object.entries(paragraphs)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return chapter;
    const notes = (row.role as unknown) === "notes";
    if (!("dropCap" in row || "smallCaps" in row || notes)) continue;
    changed = true;
    const base = stripExtras(row as Row & Extras);
    if (notes) base.role = "footnote";
    paragraphs[id] = base;
  }
  const groups = layout.groups?.map((group) => {
    if (!dialogueGroup(group?.kind)) return group;
    changed = true;
    return { ...group, kind: "figure" as const };
  });
  if (!changed) return chapter;
  const projected: ReaderChapter = {
    ...chapter,
    publisher: {
      ...input,
      manifest: { ...manifest, styles },
      layout: {
        ...layout,
        paragraphs,
        ...(groups && { groups }),
      },
    },
  };
  projections.set(chapter, projected);
  return projected;
}

// Only fill roles the core could not infer. Reapplying structural styling to
// native rows would override the uniform ink and explicit preserve-mode CSS.
function applyFallback(
  paragraph: PublisherParagraph,
  mode: ReturnType<typeof normalizePublisherMode>,
  style: PublisherStyle | undefined,
  group: ResolvedFlowGroup | undefined,
) {
  const { role, line, container } = paragraph;
  if (!role || role === "body") return;
  const source = mode === "preserve" ? style : undefined;
  paragraph.special = true;
  line.textIndent ??= "0em";
  if (endings.has(role) && !source?.textAlign) line.textAlign = "end";
  if (role === "index_entry") {
    if (source?.textIndent === undefined && source?.textIndentPercent === undefined)
      line.textIndent = "-1.5em";
    if (source?.paddingLeft === undefined) container.paddingInlineStart ??= "1.5em";
  }
  if (
    role === "dialogue" &&
    source?.textIndent === undefined &&
    source?.textIndentPercent === undefined
  )
    line.textIndent = "1em";
  if (isBox(role) && !isBox(group?.kind)) {
    if (!container.borderLeft) container.borderInlineStart ??= "1px solid currentColor";
    if (!container.paddingLeft) container.paddingInlineStart ??= "0.85em";
  }
  if (
    mode !== "uniform" &&
    (role === "index_entry" || endings.has(role)) &&
    !source?.fontRef &&
    !source?.fallbackFamily &&
    !group?.style.fontFamily
  )
    line.fontFamily = fangSong;
}

/** Same input and invalid-publisher fallback as the core canvas resolver. */
export function resolveChapterTypography(
  chapter: ReaderChapter,
  mode: PublisherMode,
  edits?: TypographyOverride,
  rich = richChapter(chapter),
) {
  const resolved = resolveBaseTypography(compatibleChapter(chapter), mode, edits, rich);
  const pub = resolved.invalidPublisher ? undefined : chapter.publisher;
  const declared = new Map(pub?.layout.groups?.map((group) => [group.id, group]));
  const groups: ResolvedFlowGroup[] = resolved.groups.map((group) => {
    const kind = declared.get(group.id)?.kind;
    return dialogueGroup(kind) ? { ...group, kind: "dialogue" } : group;
  });
  const owners = new Map(groups.map((g) => [g.id, g]));
  const paragraphs = new Map<number, PublisherParagraph>();
  for (const p of chapter.paragraphs) {
    const base = resolved.paragraphs.get(p.index)!;
    const hint = rich?.get(p.index);
    const row: (Row & Extras) | undefined = pub?.layout.paragraphs[p.index];
    const style: (PublisherStyle & Extras) | undefined = row?.styleId
      ? pub?.manifest.styles[row.styleId]
      : undefined;
    const group = base.groupId ? owners.get(base.groupId) : undefined;
    const groupStyle = group?.styleId ? pub?.manifest.styles[group.styleId] : undefined;
    let role: Role = base.role === "index" ? "index_entry" : (base.role ?? "body");
    if (!base.headingLevel && role !== "caption" && !p.hasHeimu) {
      const explicit = row?.role ?? style?.semanticRole;
      const fallback =
        extraRole(explicit) ??
        hint?.role ??
        extraRole(group?.kind) ??
        extraRole(pub?.layout.documentRole);
      if (
        fallback &&
        (resolved.canvas || !isBox(group?.kind) || !isBox(fallback)) &&
        (!explicit || explicit === "body" || extraRole(explicit)) &&
        (role === "body" || role === "quote" || role === "epigraph" || role === "attribution")
      )
        role = fallback;
    }

    let dropCap = initial(row?.dropCap ?? style?.dropCap);
    const smallCapsRanges: TextRange[] = [];
    let lastEnd = 0;
    if (Array.isArray(row?.runs)) {
      for (const run of row.runs) {
        if (
          !run ||
          typeof run.styleId !== "string" ||
          !Number.isInteger(run.start) ||
          !Number.isInteger(run.end) ||
          run.start < lastEnd ||
          run.end <= run.start ||
          run.end > p.text.length
        )
          continue;
        const inline: (PublisherStyle & Extras) | undefined = pub?.manifest.styles[run.styleId];
        if (!inline || !isGraphemeRange(p.text, run.start, run.end)) continue;
        lastEnd = run.end;
        if (inline.smallCaps === true) smallCapsRanges.push({ start: run.start, end: run.end });
        if (inline.dropCap && !dropCap && !p.text.slice(0, run.start).trim())
          dropCap = initial(inline.dropCap);
      }
    }
    dropCap ??= hint?.dropCap;
    const caps =
      row?.smallCaps ?? style?.smallCaps ?? (groupStyle as Extras | undefined)?.smallCaps;
    const smallCaps = typeof caps === "boolean" ? caps : hint?.smallCaps;
    const range =
      !p.hasHeimu && !base.headingLevel && dropCap && dropCapRange(p.text, dropCap.chars);
    const paragraph: PublisherParagraph = {
      ...base,
      role,
      ...(smallCapsRanges.length && { smallCapsRanges }),
      ...(smallCaps !== undefined && { smallCaps }),
      ...(dropCap && range && { dropCap, dropCapRange: range }),
    };
    if (smallCaps) paragraph.line.fontVariantCaps = "small-caps";
    if (range) paragraph.line.textIndent ??= "0em";
    if (role !== base.role) applyFallback(paragraph, resolved.mode, style, group);
    paragraphs.set(p.index, paragraph);
  }
  return { ...resolved, groups, paragraphs };
}

/**
 * @example
 * const chapter = { html: "", paragraphs: [{ index: 7, text: "A" }], publisher: {
 *   fonts: {}, manifest: { version: 2, fontRefs: [], styles: { s: { smallCaps: true } } },
 *   layout: { paragraphs: { 7: { styleId: "s" } },
 *     groups: [{ id: "g", kind: "index", start: 0, endExclusive: 1 }] } } };
 * const view = publisherPresentation(chapter, "uniform");
 * assert.deepEqual(view.paragraphs, uniformSemantics(chapter));
 * assert.equal(view.paragraphs.get(7).line.textIndent, "-1.5em");
 * assert.equal(view.paragraphs.get(7).line.fontVariantCaps, "small-caps");
 * assert.equal(publisherPresentation(chapter, "body").mode, "smart");
 * const native = { ...chapter, publisher: {
 *   fonts: {}, manifest: { version: 2, fontRefs: [], styles: { s: { textIndent: 0 } } },
 *   layout: { paragraphs: { 7: { role: "dialogue", styleId: "s" } } } } };
 * const line = mode => publisherPresentation(native, mode).paragraphs.get(7).line;
 * assert.equal(line("smart").textIndent, "1em");
 * assert.equal(line("preserve").textIndent, "0em");
 * assert.equal(line("uniform").color, "var(--ink-primary)");
 */
export function uniformSemantics(chapter: ReaderChapter) {
  return resolveChapterTypography(chapter, "uniform").paragraphs;
}

export function publisherPresentation(
  chapter: ReaderChapter,
  mode: PublisherMode,
  edits?: TypographyOverride,
) {
  const result = resolveChapterTypography(chapter, mode, edits);
  return result.invalidPublisher || result.mode === "uniform" ? null : result;
}
